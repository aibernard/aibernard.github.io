---
title: 深入字节码与 OS 调度看透 Python 并发与死锁
permalink: posts/python-concurrency-and-deadlocks/
redirect_from:
  - posts/Python-并发编程笔记：从字节码竞争、互斥锁粒度到死锁避免算法实现/
date: 2026-11-10 13:44:45
updated: 2026-12-02 00:00:00
tags: [Python, 并发, 多线程, GIL, 死锁, 银行家算法, asyncio]
categories: [Python]
description: 从操作系统线程调度讲起，对照 Java 与 C/C++ 理解 Python 的 GIL、竞态、锁、线程池和死锁，并用可运行的示例验证。
cover: /img/covers/aurora.svg
top_img: false
toc_number: false
---

一个订单服务需要依次查询库存、调用支付网关、发送短信。如果所有工作都塞进一条执行流，线程会在网络等待时停住，后面的请求只能排队。很自然地，我们会想：

> 能不能让程序“同时做几件事”？

这个问题的答案并不是简单地在代码里多开几个 `Thread`。并发一旦进入程序，就会同时带来三个新问题：

1. 操作系统如何安排多个执行流？
2. 多个执行流共享数据时，如何保证结果正确？
3. 为了避免竞争而加锁之后，多把锁又如何避免彼此等待？

全文沿着同一个订单服务展开。先看内核怎样调度等待网络的线程，再用共享计数器复现一次丢失更新，用互斥锁保护业务不变量，最后处理多锁等待和线程池中的任务依赖。Java 和 C/C++ 的对照贯穿其中，便于区分操作系统机制、语言运行时和应用自己的同步约定。

{% mermaid %}
flowchart TD
    A["单执行流被 I/O 阻塞"] --> B["并发 vs 并行<br/>进程 vs 线程"]
    B --> C["线程创建与 start()<br/>进入内核"]
    C --> D["共享内存<br/>用屏障复现丢失更新"]
    D --> E["GIL 与字节码<br/>加载—计算—写回"]
    E --> F["互斥锁<br/>保护临界区与锁粒度"]
    F --> G["双锁 AB-BA<br/>死锁危机"]
    G --> H["工程预防：锁排序/超时<br/>理论避免：银行家算法"]
    H --> I["多进程绕过 GIL<br/>协程削减 I/O 调度成本"]
{% endmermaid %}

先记住贯穿全文的一句话：

> **并发不是“自动变快”，而是用调度、共享和同步规则，换取吞吐量、响应性或资源利用率。**

## 1. 并发到底解决了什么

### 1.1 从 I/O 空转到并发与并行

假设一个脚本下载 20 个远程文件。每次请求需要 200 ms，其中 CPU 真正处理数据只有 5 ms，其余时间都在等待网络。顺序执行时，线程向内核发起 I/O 后进入阻塞态，CPU 无法让同一条执行流继续算下一个文件。

在常见的抢占式内核里，一个原生线程可以处于**正在运行、可运行、阻塞**三种状态，这里省略了创建和退出等状态。以阻塞式 TCP 读取为例，内核发现接收缓冲区里暂时无数据，就让线程 A 在相应的等待队列上睡眠。调度器可以把当前逻辑 CPU 交给已就绪的线程 B。数据到达后，内核唤醒 A，使它重新具备被调度的资格。A 何时真正接着执行，仍取决于调度策略和当前负载。

阻塞会主动腾出 CPU，抢占则会把仍可运行的线程暂时换下。切换时，内核会保存当前线程的程序计数器、栈指针等执行上下文，并恢复另一个线程的上下文。线程还可能迁移到另一个逻辑 CPU，导致缓存局部性下降。时间片是理解抢占的一种模型，具体的就绪队列与调度策略由操作系统决定。CPython 的 GIL 切换和 Java 虚拟线程的调度都发生在运行时这一层，内核依旧调度底层原生线程。可对照 [Linux 调度器设计文档](https://www.kernel.org/doc/html/latest/scheduler/sched-design-CFS.html) 和 [Oracle 虚拟线程文档](https://docs.oracle.com/en/java/javase/25/core/virtual-threads.html)。

因此需要严格区分两个词：

- **并发（Concurrency）**：多个任务在重叠的时间段内推进，单核也能通过交替执行实现。
- **并行（Parallelism）**：多个任务在同一物理时刻分别占用多个 CPU 核心执行。

{% mermaid %}
flowchart LR
    subgraph S["单核并发：交替推进"]
        direction LR
        SA["任务 A"] --> SB["任务 B"] --> SC["任务 A"] --> SD["任务 B"]
    end
    subgraph P["双核并行：物理同时"]
        direction TB
        P0["Core 0：任务 A ━━━━━▶"]
        P1["Core 1：任务 B ━━━━━▶"]
    end
{% endmermaid %}

在启用 GIL 的 CPython 中，即使内核能把八个原生线程分配给八个逻辑 CPU，同一解释器里执行 Python 代码仍需要持有 GIL。线程等待常见阻塞 I/O 时，其他线程可以拿到 GIL 继续推进。第 3 节会把这两个调度层次和共享数据的正确性联系起来。

所以，多任务的第一层价值不是“所有任务都更快”，而是**不把 CPU 浪费在可等待事件上**。下一层问题随之出现：多任务应该交给独立进程，还是同一进程内的线程？

### 1.2 进程与线程：独立地址空间和共享堆的边界

进程是操作系统分配资源的基本单位。每个进程有自己的虚拟地址空间和页表，一个进程不能直接解引用另一个进程的普通指针。线程是 CPU 调度的基本单位，同一进程中的线程共享大部分内存资源。

| 资源或状态 | 进程内各线程 | 两个独立进程 |
| --- | --- | --- |
| 代码段 | 共享 | 各自映射 |
| 全局变量、模块状态 | 共享 | 各自一份 |
| 堆对象 | 共享 | 不直接共享 |
| 调用栈、寄存器、程序计数器 | 各线程拥有独立执行上下文 | 各自独立 |
| 页表与虚拟地址空间 | 同一进程内共享 | 相互隔离 |
| 通信方式 | 直接访问共享对象 | IPC、队列、共享内存等 |
| 创建与切换成本 | 通常较低 | 通常较高 |

{% mermaid %}
flowchart TB
    Process["进程：独立虚拟地址空间"]
    Process --> Shared["共享：代码段 / 数据段 / 堆对象"]
    Process --> T1["线程 1<br/>私有栈 + 寄存器 + PC"]
    Process --> T2["线程 2<br/>私有栈 + 寄存器 + PC"]
    Process --> T3["线程 3<br/>私有栈 + 寄存器 + PC"]
    T1 -. 直接读写 .-> Shared
    T2 -. 直接读写 .-> Shared
    T3 -. 直接读写 .-> Shared
{% endmermaid %}

同进程切换一般可以继续使用同一地址空间。Python 的局部变量可以指向共享列表，Java 的方法局部变量可以持有共享堆对象的引用，C/C++ 也可以把对象地址传给其他线程。这里的“各有调用栈”描述的是执行上下文。对象一旦被另一个线程引用，就要考虑它的访问顺序和生命周期。独立进程也可以显式映射共享内存，此时同样需要同步。

## 2. 从 API 到内核：Python 线程是怎么跑起来的

### 2.1 创建、启动与等待线程

线程最直接的创建方式是传入一个可调用对象：

```python
import threading
import time


def download(name: str) -> None:
    print(f"{name}: start")
    time.sleep(0.2)  # 模拟阻塞等待
    print(f"{name}: done")


threads = [
    threading.Thread(target=download, args=(f"file-{i}",), name=f"worker-{i}")
    for i in range(3)
]

for thread in threads:
    thread.start()

for thread in threads:
    thread.join()

print("main: all workers finished")
```

如果业务逻辑需要封装自己的状态，也可以继承 `threading.Thread` 并实现 `run()`：

```python
class DownloadThread(threading.Thread):
    def __init__(self, url: str) -> None:
        super().__init__(name=f"download-{url}")
        self.url = url

    def run(self) -> None:
        print(f"GET {self.url}")


worker = DownloadThread("https://example.com/report.csv")
worker.start()
worker.join()
```

`start()` 负责启动新执行流，`run()` 是新线程真正执行的入口。不要自己直接调用 `run()`，否则它只会在当前线程中当普通函数执行，完全不会创建新线程。

`join()` 让调用者等待目标线程结束。带 `timeout` 时，返回后用 `is_alive()` 判断线程是否仍在运行。子线程未捕获的异常交给 `threading.excepthook`，需要在调用端收集返回值和异常时，可以使用后文的 `Future.result()`。常见错误是启动第一个后立刻 `join()`，导致下一个线程只能在它结束后再启动。

```python
for thread in threads:
    thread.start()
    thread.join()  # 错误：这里把并发变成了串行
```

先启动全部线程，再统一等待，就可以让几个下载请求重叠执行。需要让工作线程提前结束时，可以通过 `threading.Event` 传递停止信号，并给阻塞操作配置超时，使线程有机会检查信号。Java 的 `interrupt()` 也依赖任务和所用 API 响应中断，例如 `sleep()` 可以抛出 `InterruptedException`。

### 2.2 为什么 `Thread()` 不创建线程，`start()` 才创建

`threading.Thread(...)` 在堆上构造对象，记录任务和参数。调用 `start()` 时，CPython 才通过底层线程接口请求创建原生线程。以 CPython 3.14 为例，Python 层使用 `_thread.start_joinable_thread`，由平台代码完成后续创建。在 Linux/POSIX 实现上会经过 `pthread_create()`，由运行库和内核共同建立线程所需的栈、线程本地存储和可调度实体。新线程开始后，CPython 建立解释器线程状态并调用 `run()`。可对照 [CPython 3.14 的 `threading.py`](https://github.com/python/cpython/blob/v3.14.0/Lib/threading.py) 和 [POSIX `pthread_create`](https://pubs.opengroup.org/onlinepubs/9799919799/functions/pthread_create.html)。

```text
调用线程  Thread(target=task) → start() → 继续执行 → join() 等待 → 继续执行
原生线程                         创建 → 初始化 → run() → task() → 结束
```

`start()` 后两个执行流的具体先后顺序由调度决定。每个 Python `Thread` 实例只能启动一次。Java 的 `new Thread(task)` 和 `start()` 有相同的生命周期划分，而 C 的 `pthread_create()`、C++ 的 `std::thread(task)` 在创建时就启动执行。C++20 的 `std::jthread` 析构时会对仍可连接的线程请求停止并等待结束，实际停止仍依赖任务配合。

| 目的 | CPython | Java | C / C++ |
| --- | --- | --- | --- |
| 启动原生线程 | `Thread(target=task).start()` | `new Thread(task).start()` 创建平台线程 | `pthread_create()` / `std::thread(task)` |
| 等待结束 | `thread.join()` | `thread.join()` | `pthread_join()` / `thread.join()` |
| 在线程转储中定位 | 线程名和 `thread.native_id` | `jcmd <pid> Thread.print -l` 查看平台线程及锁 | `ps -L -p <pid>` 或调试器查看 OS 线程 |

在 Python 中可用 `threading.get_native_id()` 记录由内核分配的线程 ID，与 Linux `ps -L` 打印的 LWP 对照。`threading.get_ident()` 返回的是 Python 层用于标识线程的值，两类 ID 都可能在线程结束后被复用。

现在线程已经能跑了。最诱人的下一步，是让它们直接读写同一个全局变量。

## 3. 第一个冲突：共享内存

### 3.1 共享全局变量与可变对象引用

线程可以直接读取模块级全局变量；要赋值修改，需要在函数内声明 `global`：

```python
import threading

g_num = 0
g_nums = [11, 22]


def update_shared_state() -> None:
    global g_num
    g_num += 1
    g_nums.append(33)


worker = threading.Thread(target=update_shared_state)
worker.start()
worker.join()

print(g_num)    # 1
print(g_nums)   # [11, 22, 33]
```

可变对象也可以作为参数传入。传入列表时，传的是对象引用，所以线程对列表的原地修改会被主线程看到：

```python
def append_ready(ready: list[str]) -> None:
    ready.append("worker-ready")


ready = []
worker = threading.Thread(target=append_ready, args=(ready,))
worker.start()
worker.join()
print(ready)  # ['worker-ready']
```

`args=(ready,)` 末尾的逗号不能省略。`(ready)` 只是带括号的表达式，`(ready,)` 才是一个单元素元组；如果传成 `args=ready`，`Thread` 还会把列表本身当作参数序列展开。

### 3.2 用屏障复现一次丢失更新

让两个线程各给计数器加一次。用 `Barrier` 把写回推迟到两个线程都读完之后，每次运行都会观察到相同的结果。

```python
import threading

counter = 0
both_read = threading.Barrier(2)


def increment() -> None:
    global counter
    value = counter
    both_read.wait()  # 两个线程都读到 0 后才继续
    counter = value + 1


threads = [threading.Thread(target=increment) for _ in range(2)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()

print(f"expected=2, actual={counter}")
```

```text
expected=2, actual=1
```

无论谁先写回，两个线程都根据同一个旧值算出 `1`，其中一次更新就丢失了。Java 可以用 `CyclicBarrier` 排出同样的顺序。这里的屏障用于控制实验时序，第 4 节会用锁覆盖完整的读、改、写。

{% mermaid %}
sequenceDiagram
    participant T1 as 线程 1
    participant M as 共享计数器
    participant T2 as 线程 2
    T1->>M: 读到 0
    T2->>M: 也读到 0
    Note over T1,T2: 两个线程都到达屏障，允许继续
    T2->>M: 根据旧值写回 1
    T1->>M: 也根据旧值写回 1
    Note over M: 最终结果为 1
{% endmermaid %}

### 3.3 CPython 的字节码与 GIL

把上面的三步写成一行，再看 CPython 为它生成了哪些指令。

```python
import dis

counter = 0


def add_one() -> None:
    global counter
    counter += 1


dis.dis(add_one)
```

CPython 3.15 的核心指令如下，省略偏移量和指令参数。

```text
LOAD_GLOBAL     (counter)
LOAD_SMALL_INT  (1)
BINARY_OP       (+=)
STORE_GLOBAL    (counter)
```

指令名称会随版本变化，仍然可以按四个步骤读这段代码：取出旧值、加载常量、算出新值、重新绑定全局变量。反汇编展示的是这些步骤之间的数据依赖。要判断某个版本会在哪里交接线程，还要看它的求值循环和具体执行路径。直接运行一个裸整数 `+=` 循环，在某些版本里可能每次都得到预期结果。屏障实验显式安排了读和写之间的交错，展示了复合操作怎样丢失更新。

在启用 GIL 的 CPython 中，线程要持有它才能在同一解释器中执行 Python 代码。内核可以把一个仍持有 GIL 的线程抢占下来，此时其他线程即使被内核调度上 CPU，也要等待 GIL 才能执行 Python 代码。标准库的阻塞 I/O 常会暂时释放 GIL，部分扩展也会在原生计算中主动释放它。可以用 `sys.getswitchinterval()` 查看解释器期望的线程切换间隔，实际交接还取决于解释器检查点、执行路径和内核调度。参见 [CPython 线程状态与 GIL 文档](https://docs.python.org/3/c-api/threads.html)。

CPython 3.13 提供了实验性的自由线程构建，3.14 将它转为受支持的可选构建。导入未声明兼容的扩展时，GIL 可能重新启用，可以在导入依赖后用 `sys._is_gil_enabled()` 检查。内置容器的内部同步负责容器自身的一致性，应用仍需同步复合操作。例如库存扣减需要把读取余量、检查余量和写回一起保护起来。参见 [PEP 779](https://peps.python.org/pep-0779/) 和 [CPython 自由线程指南](https://docs.python.org/3/howto/free-threading-python.html)。

### 3.4 用 Java 区分可见性与原子性

从一个 CPU 上执行过写入，到另一个线程能够按代码所需的顺序观察到写入，中间还有编译器和处理器重排序等因素。Java 内存模型用 *happens-before* 定义顺序和可见性保证。例如，对某个监视器的解锁先行发生于随后对同一监视器的加锁。`Thread.start()` 之前的操作对新线程可见，成功等待线程结束的 `join()` 也建立了从该线程到等待者的顺序。即使主线程最后成功等到了两个工作线程，它们在各自结束前仍可能互相覆盖计数。参见 [JLS §17.4.5](https://docs.oracle.com/javase/specs/jls/se25/html/jls-17.html#jls-17.4.5)。

Java 对 `volatile` 字段的一次写入先行发生于随后对该字段的读取，但 `volatile int count` 上的 `count++` 仍包含独立的读和写。对于独立计数器，可用 `AtomicInteger.incrementAndGet()` 把读、改、写合成原子操作。C11 有 `atomic_fetch_add`，C++ 有 `std::atomic<int>::fetch_add()`。在 C/C++ 里，无同步地并发访问同一个普通整数且至少有一次写入，数据竞争会导致未定义行为。涉及库存和预留记录等多字段状态时，用同一把锁保护完整的不变量更直接。参见 [Java `AtomicInteger`](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/util/concurrent/atomic/AtomicInteger.html) 和 [C++ 数据竞争条款](https://eel.is/c++draft/intro.races)。

## 4. 用锁和同步工具保护共享状态

### 4.1 互斥锁怎样让线程等待

互斥锁让同一时刻只有一个线程执行受保护的临界区。以 Linux 上基于 futex 的锁为例，锁空闲时可以在用户态通过原子指令尝试取得锁。有竞争时，实现可能先短暂重试，再用内核等待机制让线程睡眠。释放锁可以唤醒等待者，唤醒后的线程还要等调度器给它 CPU，才能再次争取锁。Linux futex 是这一类机制的例子，具体路径取决于平台和锁实现。参见 [Linux futex 文档](https://man7.org/linux/man-pages/man2/futex.2.html)。

{% mermaid %}
stateDiagram-v2
    [*] --> Running
    Running --> Critical: acquire 成功
    Critical --> Running: release
    Running --> Blocked: 竞争时进入睡眠
    Blocked --> Ready: 被唤醒
    Ready --> Running: 调度器选中
{% endmermaid %}

Python 的 `Lock` 对多个等待者的唤醒顺序没有规定。Java 的 `ReentrantLock` 提供可配置的公平策略，实际运行顺序仍会受线程调度影响。Java 的 `synchronized` 和 `ReentrantLock` 都允许持有者重入，Python 需要重入时用 `RLock`，每次成功加锁都要配对解锁。参见 [Python `Lock` 与 `RLock`](https://docs.python.org/3/library/threading.html#lock-objects) 和 [Java `ReentrantLock`](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/util/concurrent/locks/ReentrantLock.html)。

### 4.2 临界区要覆盖完整的读、改、写

去掉实验屏障，把共享计数器的自增放入 `with mutex:`。读旧值和写回之间，另一个遵守同一加锁约定的线程只能等待。

```python
import threading

counter = 0
ITERATIONS = 100_000
mutex = threading.Lock()


def safe_increment() -> None:
    global counter
    for _ in range(ITERATIONS):
        with mutex:
            counter += 1


threads = [threading.Thread(target=safe_increment) for _ in range(2)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()

assert counter == 200_000, counter
print(counter)
```

`with` 把释放锁绑定到作用域退出，正常返回或抛出异常都会释放锁。Java 的 `synchronized` 和 C++ 的 `std::lock_guard` 同样把锁的生命周期交给代码块。用 Python 的 `acquire()` 或 Java 的 `ReentrantLock.lock()` 手动获得锁时，应在 `finally` 中释放。用 C 的 `pthread_mutex_lock()` 时，调用者要让成功加锁后的各条退出路径都经过 `pthread_mutex_unlock()`。

Java 中可以把加锁约定封装在对象内。下面两个方法通过同一个对象监视器保护计数器，读取方也遵守同样的约定。

```java
final class Counter {
    private int value;

    synchronized void increment() {
        value++;
    }

    synchronized int get() {
        return value;
    }
}
```

如果订单状态由库存和预留记录共同决定，也应把两个字段放进同一个锁保护的更新操作。需要跨数据库或跨进程维持这条约束时，应在数据所在的系统中使用事务或原子更新，进程内的互斥锁作用域只覆盖本进程。

### 4.3 锁粒度与同步工具

对两个线程各做十万次自增的例子，有三种划分临界区的方法。

| 写法 | 加解锁次数 | 持锁期间执行的工作 |
| --- | --- | --- |
| 每次加一都加锁 | 200,000 次 | 一次共享计数更新 |
| 每个线程持锁完成整个循环 | 2 次 | 该线程整个循环，两个循环轮流运行 |
| 在线程内部累加，最后持锁合并 | 2 次 | 一次合并，内部计算在锁外执行 |

前两种在所有线程结束后结果一样，但运行期间可观察到的中间状态不同。第三种适用于允许批量提交的计数场景。订单调用支付服务等外部 I/O 时，可以在锁内建立预留记录，在锁外等待支付，再根据结果重新取得锁、检查预留是否仍有效并提交或撤销。检查和提交应在同一个临界区内完成。

有些需求可以由更贴近业务语义的同步工具直接表达。

| 需求 | Python | Java | C / C++ |
| --- | --- | --- | --- |
| 等待一个状态成立 | `Condition.wait_for(predicate)` | `Condition.await()`，返回后循环检查条件 | `pthread_cond_wait()` / `std::condition_variable` |
| 限制同时使用资源的任务数 | `BoundedSemaphore` | `Semaphore` | `sem_t` / C++20 `std::counting_semaphore` |
| 在线程间移交任务 | `queue.Queue(maxsize=n)` | `ArrayBlockingQueue` | 用互斥锁和条件变量实现有界队列 |

条件变量的等待动作会释放关联的锁，返回时重新取得锁。以订单队列为例，生产者持锁入队，再发通知。消费者醒来后仍要检查队列是否有货，因为别的消费者可能先取走了元素。Python 的 `wait_for()` 封装了这个检查循环。有界队列在装满时可以让生产者等待，为处理能力有限的下游提供背压。

## 5. 两把锁的循环等待与死锁避免

### 5.1 用屏障复现 AB-BA 死锁

把计数器换成转账服务，操作要同时保护转出账户和转入账户。两个方向的转账各锁住转出账户，再去等待对方的锁，就形成了 AB-BA。用屏障确保两个线程都拿到第一把锁，再让它们同时请求第二把。

```python
import threading

mutex_a = threading.Lock()
mutex_b = threading.Lock()
first_lock_held = threading.Barrier(2)


def acquire_both(first, second) -> None:
    with first:
        first_lock_held.wait()
        with second:
            print("acquired both locks")


threads = [
    threading.Thread(
        name="A-to-B", target=acquire_both, args=(mutex_a, mutex_b), daemon=True
    ),
    threading.Thread(
        name="B-to-A", target=acquire_both, args=(mutex_b, mutex_a), daemon=True
    ),
]

for thread in threads:
    thread.start()
for thread in threads:
    thread.join(timeout=0.2)

print([thread.name for thread in threads if thread.is_alive()])
# ['A-to-B', 'B-to-A']
```

示例用守护线程和带超时的 `join()` 让演示进程能退出。两个工作线程仍然各持有一把锁，等待对方释放。在线上排查时，先记录业务请求、线程名和锁的资源标识，再抓取线程栈。启用 GIL 的 CPython 可以用 `faulthandler.dump_traceback(all_threads=True)` 查看 Python 线程停在哪一行，锁持有关系要结合日志判断。Java 平台线程可用 `jcmd <pid> Thread.print -l`，或用 `ThreadMXBean.findDeadlockedThreads()` 检测涉及平台线程的监视器或可拥有同步器死锁。参见 [Python `faulthandler`](https://docs.python.org/3/library/faulthandler.html) 和 [Java `ThreadMXBean`](https://docs.oracle.com/en/java/javase/25/docs/api/java.management/java/lang/management/ThreadMXBean.html)。

{% mermaid %}
flowchart LR
    A["锁 A"] -->|由其持有| T1["线程 A-to-B"]
    T1 -->|等待| B["锁 B"]
    B -->|由其持有| T2["线程 B-to-A"]
    T2 -->|等待| A
{% endmermaid %}

图里四个条件同时成立。锁具有**互斥性**，线程可以**持有资源并等待**新的资源，锁按协议由持有者释放而具有**不可抢占性**，两条等待边最终组成**循环等待**。打破其中一个必要条件，就能预防这类死锁。

### 5.2 固定加锁顺序与超时回退

给每个账户分配唯一且稳定的 ID，让任何转账方向都先获取 ID 较小的账户锁。如果每条路径都按这个顺序获取锁，等待链上的 ID 只能递增，无法绕回起点。

```python
from dataclasses import dataclass, field
from threading import Lock


@dataclass
class Account:
    account_id: str
    balance: int
    lock: Lock = field(default_factory=Lock, init=False, repr=False)


def transfer(source: Account, target: Account, amount: int) -> bool:
    if source.account_id == target.account_id or amount <= 0:
        raise ValueError("转账需要不同账户和正数金额")

    first, second = sorted((source, target), key=lambda account: account.account_id)
    with first.lock, second.lock:
        if source.balance < amount:
            return False
        source.balance -= amount
        target.balance += amount
        return True
```

这里假定账户 ID 在对象生命周期中保持不变，同一个账户由唯一对象代表。读取转账相关状态的其他代码也要遵守同一加锁约定。Java 可以按 ID 排序后进入两层 `synchronized`。C++17 的 `std::scoped_lock` 可以一次接收多把不同的 mutex，使用标准库的多锁避死锁算法。

如果调用方无法统一资源顺序，可以给整次尝试设置截止时间。Python 的 `acquire(timeout=...)` 或 Java 的 `tryLock(timeout, unit)` 超时后，由调用方释放已经获得的锁，并撤销还未提交的变更。持续重试的线程可能彼此同时放手、同时重试，因此重试还要有次数上限和退避策略。锁排序是对获取路径的约束，接下来介绍的银行家算法则在每一次资源分配前检查未来能否完成。

### 5.3 银行家算法与安全状态

假设银行家知道每个客户最多会借多少，也知道当前已借出多少和剩余现金。客户提出请求时，银行家不会只看“现在有钱就借”，而会先做一次沙盘推演：

> 如果这次借出去，未来是否还存在至少一种顺序，能让所有客户都完成借款并归还？

这就是死锁避免（Deadlock Avoidance）的核心。Dijkstra 的银行家算法在分配前做试分配，只批准能保持系统处于**安全状态**的请求。如果没有安全序列，就拒绝请求并回滚。参见 [Dijkstra 的银行家算法手稿 EWD108](https://www.cs.utexas.edu/~EWD/transcriptions/EWD01xx/EWD108.html)。

先定义四个账本。设有 `n` 个执行者、`m` 类资源：

| 数据结构 | 形状 | 含义 |
| --- | --- | --- |
| `Available` | 长度 `m` 的向量 | 当前每类资源还剩多少 |
| `Max[i][j]` | `n × m` 矩阵 | 进程 `i` 对资源 `j` 的最大需求 |
| `Allocation[i][j]` | `n × m` 矩阵 | 进程 `i` 当前已占用多少 |
| `Need[i][j]` | `n × m` 矩阵 | 进程 `i` 完成前还缺多少 |

核心恒等式是：

$$
\text{Need}[i, j] = \text{Max}[i, j] - \text{Allocation}[i, j]
$$

这里的关键词是“执行者”，而不一定是 Python `threading.Thread`。银行家算法假设每个申请者事先给出最大需求，资源请求可被拒绝，并且系统能够追踪每类资源的账本。普通 `threading.Lock` 只有“锁空闲或占用”，不会自动维护 `Max`、`Need` 和请求向量。因此它更适合被理解为一种资源调度协议，可用于专门的锁管理器、资源池或教学模拟，不应直接说成“给 Python 加一把锁就自动有了死锁防治”。

### 5.4 试分配与安全性检查

当执行者 `P_i` 发出请求 `Request_i` 时，算法走两个阶段。

{% mermaid %}
flowchart TD
    R["Pi 发出 Request_i"] --> A{"Request_i ≤ Need_i ?"}
    A -- 否 --> X["拒绝：请求超过最大需求"]
    A -- 是 --> B{"Request_i ≤ Available ?"}
    B -- 否 --> Y["等待：当前可用资源不足"]
    B -- 是 --> C["试分配：Available -= Request<br/>Allocation += Request<br/>Need -= Request"]
    C --> D["安全性扫描：Work = Available<br/>Finish 全为 False"]
    D --> E{"找到可执行进程？"}
    E -- 是 --> F["Work += Allocation[Pi]<br/>Finish[Pi] = True<br/>加入安全序列"]
    F --> E
    E -- 否 --> G{"所有进程都 Finish ?"}
    G -- 是 --> H["批准请求，提交新账本"]
    G -- 否 --> I["不安全：回滚账本，等待或拒绝"]
{% endmermaid %}

安全性扫描的思想非常像“能不能找到一个执行顺序，让每个尚未完成者都获得它当前需要的资源”：

1. 令 `Work = Available`，所有 `Finish[i] = False`；
2. 找到一个尚未完成、且 `Need[i] <= Work` 的进程；
3. 假设它执行完成，把已经占用的 `Allocation[i]` 归还给 `Work`，并标记 `Finish[i] = True`；
4. 重复上述过程。

实现时最常见的问题，是在 `while` 循环里反复扫描却没有任何新进展，最终无法退出。解决方法是每轮记录 `progressed`：如果一整轮扫描没有把任何一个 `Finish[i]` 从 `False` 改成 `True`，说明剩下的每个进程都至少缺一种资源，所以试分配后的状态不安全。安全序列要按各进程声明的最大需求来判断，不安全状态下进程也可能因实际需求更小而继续执行。

### 5.5 在 Python 中验证试分配与回滚

下面用五进程、三资源数据实现一个单线程模拟器，假定初始账本的维度匹配且每项已分配量不超过最大需求。若多个线程可以同时提交请求，要保证请求检查、试分配、安全性扫描和回滚对其他请求整体可见。

```python
class BankerAllocator:
    def __init__(self, available, max_demand, allocation):
        self.available = list(available)
        self.allocation = [row[:] for row in allocation]
        self.need = [
            [maximum - held for maximum, held in zip(max_row, alloc_row)]
            for max_row, alloc_row in zip(max_demand, allocation)
        ]

    def _is_safe(self):
        work = self.available[:]
        finish = [False] * len(self.need)
        sequence = []
        while len(sequence) < len(self.need):
            progressed = False
            for pid in range(len(self.need)):
                if finish[pid]:
                    continue
                if all(need <= available for need, available in zip(self.need[pid], work)):
                    work = [used + held for used, held in zip(work, self.allocation[pid])]
                    finish[pid] = True
                    sequence.append(pid)
                    progressed = True
            if not progressed:
                return False, []
        return True, sequence

    def request_resources(self, pid, request):
        if not 0 <= pid < len(self.need):
            raise IndexError("进程编号超出范围")
        if len(request) != len(self.available) or any(type(amount) is not int or amount < 0 for amount in request):
            raise ValueError("请求应为与资源种类等长的非负整数向量")
        if any(req > need for req, need in zip(request, self.need[pid])):
            return False, "请求超过最大尚需量", []
        if any(req > available for req, available in zip(request, self.available)):
            return False, "可用资源不足，当前只能等待", []

        snapshot = (
            self.available[:],
            [row[:] for row in self.allocation],
            [row[:] for row in self.need],
        )
        for resource, req in enumerate(request):
            self.available[resource] -= req
            self.allocation[pid][resource] += req
            self.need[pid][resource] -= req

        safe, sequence = self._is_safe()
        if safe:
            return True, "试分配安全，已提交", sequence

        self.available, self.allocation, self.need = snapshot
        return False, "试分配后不存在安全序列，账本已回滚", []


available = [3, 3, 2]
max_demand = [
    [7, 5, 3],
    [3, 2, 2],
    [9, 0, 2],
    [2, 2, 2],
    [4, 3, 3],
]
allocation = [
    [0, 1, 0],
    [2, 0, 0],
    [3, 0, 2],
    [2, 1, 1],
    [0, 0, 2],
]

banker = BankerAllocator(available, max_demand, allocation)
print("初始安全序列:", " -> ".join(f"P{pid}" for pid in banker._is_safe()[1]))

for pid, request in [(1, [1, 0, 2]), (0, [0, 2, 0])]:
    ok, reason, sequence = banker.request_resources(pid, request)
    print(f"P{pid} 请求 {request}: {'批准' if ok else '拒绝'}；{reason}")
    if ok:
        print("当前安全序列:", " -> ".join(f"P{pid}" for pid in sequence))
```

输出：

```text
初始安全序列: P1 -> P3 -> P4 -> P0 -> P2
P1 请求 [1, 0, 2]: 批准；试分配安全，已提交
当前安全序列: P1 -> P3 -> P4 -> P0 -> P2
P0 请求 [0, 2, 0]: 拒绝；试分配后不存在安全序列，账本已回滚
```

`P0` 的请求没有超过 `Need`，也没有超过当前的 `Available = [2, 3, 0]`，单看“现在钱够不够”似乎可以借；但试分配后可用资源只剩 `[2, 1, 0]`，没有任何进程能完成，因此系统进入不安全状态。试分配只是沙盘，回滚后真实账本保持不变。

<iframe class="python-demo-frame banker-demo" src="/img/python-concurrency/banker-lab.html?v=1" title="银行家算法试分配与安全序列互动实验" loading="lazy" scrolling="no"></iframe>

在实验里先点击“申请 P1”，再点击“申请 P0 [0, 2, 0]”：前者提交新的安全状态；后者在当前 `Available` 下资源足够，但试分配后没有任何进程能完成，因而被回滚。重点观察 `Available`、`Allocation`、`Need` 三张账本和安全性扫描结果，而不是只背一个输出序列。

<details>
<summary>为什么安全性扫描找到一条序列就足够？</summary>

银行家算法要求的不是“任意执行顺序都安全”，而是“至少存在一条能释放全部资源的顺序”。一条安全序列存在，系统就可以选择一个可行调度；如果找不到任何顺序，系统才被判定为不安全。
</details>

银行家算法也不是工程银弹。它依赖执行者事先声明最大需求，增加了请求跟踪和扫描成本，而且对等待、超时、故障恢复的假设比真实分布式系统更理想化。它最有价值的地方，是让我们把“加锁”从局部代码习惯提升为**系统级资源协议**：每次分配前都要考虑未来的可完成性。

## 6. 从管理线程到管理任务

### 6.1 Python 与 Java 线程池

前面的实验直接创建线程，以便观察启动、等待和锁。订单服务通常还要反复处理请求。线程池让多个任务复用固定数量的工作线程，`Future` 则代表某一个任务的结果。下面同时发出三次查询，先完成的结果先处理。

```python
import time
from concurrent.futures import ThreadPoolExecutor, as_completed


def fetch_stock(sku: str) -> str:
    time.sleep(0.05)  # 模拟带超时的同步库存客户端
    return f"{sku}: in stock"


with ThreadPoolExecutor(max_workers=3, thread_name_prefix="stock") as pool:
    pending = {
        pool.submit(fetch_stock, sku): sku
        for sku in ("A100", "B200", "C300")
    }
    for future in as_completed(pending):
        sku = pending[future]
        try:
            print(future.result())
        except Exception as exc:
            print(f"{sku}: {exc}")
```

Java 的平台线程池也可以分为提交任务、接回结果两步。下面用 `ExecutorCompletionService` 按完成顺序取结果，对应 Python 的 `as_completed()`。Java 示例使用 JDK 21 或更新版本。

```java
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.Executors;

class StockLookup {
    public static void main(String[] args) throws InterruptedException {
        var skus = List.of("A100", "B200", "C300");
        try (var pool = Executors.newFixedThreadPool(3)) {
            var completed = new ExecutorCompletionService<String>(pool);
            for (String sku : skus) {
                completed.submit(() -> {
                    Thread.sleep(50);
                    return sku + ": in stock";
                });
            }
            for (int i = 0; i < skus.size(); i++) {
                try {
                    System.out.println(completed.take().get());
                } catch (ExecutionException e) {
                    System.err.println(e.getCause());
                }
            }
        }
    }
}
```

两个例子都在离开作用域时关闭线程池并等待任务结束。Python 的 `result()` 会重新抛出任务异常，Java 的 `get()` 一般将异常包装在 `ExecutionException` 中。生产环境应给库存客户端配置网络超时。`Future.result(timeout=...)` 只限制调用者等待结果的时间，Python 的 `Future.cancel()` 只能取消还未开始运行的任务。已经运行的任务可通过停止信号和 I/O 超时退出。

工作线程数限制的是同时执行的任务数。传入无限增长的任务流时，还应限制排队任务数。例如 Python 3.14 起可用 `Executor.map(..., buffersize=n)` 控制尚未产出结果的任务数量，此时结果按输入顺序消费。Java 的 `newFixedThreadPool()` 使用无界队列。需要背压时，可显式构造 `ThreadPoolExecutor`，为它提供有界队列，再定义队列满时如何拒绝或节流。参见 [Python `concurrent.futures`](https://docs.python.org/3/library/concurrent.futures.html) 和 [Java `Executors`](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/util/concurrent/Executors.html)。

### 6.2 线程池死锁与 Java 虚拟线程

假设一个只有一个工作线程的池正在运行“处理订单”。处理函数向同一池提交“查询库存”，接着调用它的 `result()`。处理订单占着唯一的工作线程，查询库存只能在队列里等，形成了循环等待。池中有多个工作线程时，如果它们都在等排在各自后面的任务，也会出现同样的问题。可以让线程池外的调用者汇总结果，或者在同一工作线程直接调用同步子步骤，避免把依赖任务排到被自己占满的池里。参见 [Python 线程池死锁示例](https://docs.python.org/3/library/concurrent.futures.html#threadpoolexecutor)。

Java 21 提供虚拟线程，可用 `Thread.ofVirtual().start(task)` 或 `Executors.newVirtualThreadPerTaskExecutor()`。JVM 将大量虚拟线程调度到底层的平台线程，也称为载体线程。遇到受支持的阻塞 I/O 时，虚拟线程可以让出载体，代码仍能使用普通阻塞调用的写法。它适合大量主要在等待的任务，下游连接数仍可用 `Semaphore` 限制。虚拟线程本身不会增加 CPU 核心数。诊断它们时，可以用 `jcmd <pid> Thread.dump_to_file -format=text threads.txt` 生成包含虚拟线程的转储。参见 [Oracle 虚拟线程与诊断工具文档](https://docs.oracle.com/en/java/javase/25/core/virtual-threads.html)。

## 7. 多进程、协程与工具选型

### 7.1 用进程池分担纯 Python 计算

启用 GIL 的 CPython 里，纯 Python 计算可以按较大的数据块交给多个进程。每个工作进程有自己的解释器，操作系统可以把它们调度到不同逻辑 CPU 上。

```python
import os
from concurrent.futures import ProcessPoolExecutor


def sum_squares(size: int) -> int:
    return sum(value * value for value in range(size))


if __name__ == "__main__":
    workers = min(4, os.process_cpu_count() or 1)
    batches = [500_000] * workers

    with ProcessPoolExecutor(max_workers=workers) as pool:
        print(list(pool.map(sum_squares, batches)))
```

将示例保存成脚本运行。入口保护让 Windows 的 `spawn` 等启动方式可以导入该模块，避免子进程重复创建进程池。参数和返回值要能被序列化，提交粒度要能分摊启动、传输和结果汇总的成本。如果耗时主要发生在主动释放 GIL 的原生扩展中，或部署使用的是实际关闭 GIL 的构建，也可以测量线程方案。参见 [Python 进程池文档](https://docs.python.org/3/library/concurrent.futures.html#processpoolexecutor) 和 [多进程启动方式](https://docs.python.org/3/library/multiprocessing.html#contexts-and-start-methods)。

### 7.2 用事件循环组织高并发 I/O

`asyncio` 通常让一个 OS 线程运行事件循环。任务执行到需要等待的 `await` 时，事件循环可以在同一个线程推进别的任务。底层可以借助操作系统的 I/O 就绪或完成通知，例如 Linux 的 epoll 或 Windows 的 IOCP。Java 虚拟线程也能把大量等待中的任务复用到底层原生线程上，Java 代码保留阻塞式写法，`asyncio` 则用 `await` 标出可能挂起的调用边界。

```python
import asyncio


async def call_api(request_id: int, semaphore: asyncio.Semaphore) -> int:
    async with semaphore:
        await asyncio.sleep(0.05)  # 替换为异步 HTTP 客户端
        return request_id


async def main() -> None:
    semaphore = asyncio.Semaphore(10)
    results = await asyncio.gather(
        *(call_api(request_id, semaphore) for request_id in range(40))
    )
    print(len(results))


asyncio.run(main())
```

信号量限制同时进入请求区的协程数。`gather()` 仍会为这批输入安排所有任务，持续流入的请求可通过有界 `asyncio.Queue` 和固定数量的消费者接收。若服务只有同步 I/O 客户端，可以用 `asyncio.to_thread()` 把阻塞调用交给线程。协程也有竞态，例如读余额后 `await` 外部响应，再用旧余额写回，期间别的任务就可能已更新余额。可以让单一任务拥有这份状态，或用与状态作用域匹配的锁或事务保护更新。参见 [Python `asyncio` 任务文档](https://docs.python.org/3/library/asyncio-task.html)。

### 7.3 回到订单服务

| 已知条件 | 可从这里开始 | 需要明确的限制 |
| --- | --- | --- |
| 已有同步库存或支付 SDK | `ThreadPoolExecutor` | 工作线程、待处理请求、网络超时 |
| 客户端支持异步 I/O，请求多且大部分时间在等待 | `asyncio` 加有界队列或信号量 | 事件循环中的阻塞调用、下游容量 |
| 纯 Python 的批量计算占用 CPU | `ProcessPoolExecutor` | 数据分块与序列化开销 |
| 同一进程内需要更新共享订单状态 | 锁住完整的状态更新，或通过队列交给单一所有者 | 临界区、固定加锁顺序、失败回退 |
| 跨进程或跨服务更新库存与预留记录 | 数据库事务、原子更新或由状态所有者串行提交 | 幂等键、事务边界、超时后的重试结果 |

一次订单请求可以先在线程池中查询库存，获得预留后调用支付服务，最后提交订单。在评审这段流程时，沿着每一次等待问三个问题：谁被挂起、谁还能推进、失败后谁释放资源。这样就能区分是内核在等待 I/O、线程池里没有可用的工作线程，还是业务锁让请求互相等住。
