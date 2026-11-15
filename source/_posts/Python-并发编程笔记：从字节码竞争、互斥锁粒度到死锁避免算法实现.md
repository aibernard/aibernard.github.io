---
title: 深入字节码与 OS 调度看透 Python 并发与死锁
date: 2026-11-10 13:44:45
updated: 2026-11-15 12:00:00
tags: [Python, 并发, 多线程, GIL, 死锁, 银行家算法, asyncio]
categories: [Python]
description: 从一次丢数据的累加实验出发，沿着操作系统调度、CPython 字节码、互斥锁、死锁防治与银行家算法，建立 Python 并发编程的工程决策体系。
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

本文沿着一条连续的追问链展开：先建立并发与并行的坐标系，再创建线程；从共享全局变量制造一次数据错误，深入 CPython 字节码解释原因；随后用互斥锁恢复原子性，分析锁粒度，再进入双锁死锁和银行家算法；最后跳出线程，比较多进程与协程的适用边界。

{% mermaid %}
flowchart TD
    A["单执行流被 I/O 阻塞"] --> B["并发 vs 并行<br/>进程 vs 线程"]
    B --> C["线程创建与 start()<br/>进入内核"]
    C --> D["共享内存<br/>10 万次自增丢数据"]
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

操作系统可以通过时间片轮转（Time Slicing）运行其他任务：任务 A 等待网络时，调度器切换到任务 B；A 的数据到达后，再把 A 放回可运行队列。宏观上像“同时进行”，微观上仍然只有一个任务占用当前 CPU 核。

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

这张图解释了一个常见误区：在 Python 中创建 8 个线程，不代表 8 个 CPU 核会同时执行 Python 字节码。线程 CPU 密集型任务的真实并行度还受解释器实现和 GIL 限制；I/O 密集型任务则可以在等待期间调度其他线程。

所以，多任务的第一层价值不是“所有任务都更快”，而是**不把 CPU 浪费在可等待事件上**。下一层问题随之出现：多任务应该交给独立进程，还是同一进程内的线程？

### 1.2 进程与线程：独立地址空间和共享堆的边界

进程是操作系统分配资源的基本单位。每个进程有自己的虚拟地址空间和页表，一个进程不能直接解引用另一个进程的普通指针。线程是 CPU 调度的基本单位，同一进程中的线程共享大部分内存资源。

| 资源或状态 | 进程内各线程 | 两个独立进程 |
| --- | --- | --- |
| 代码段 | 共享 | 各自映射 |
| 全局变量、模块状态 | 共享 | 各自一份 |
| 堆对象 | 共享 | 不直接共享 |
| 栈帧、寄存器、程序计数器 | 每个线程独享 | 各自独享 |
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

线程间通信之所以便宜，是因为一个线程把列表放进堆里，另一个线程拿到的是同一对象的引用，不必序列化后跨越进程边界。但“便宜”也意味着没有硬件页表隔离来兜底：两个线程同时修改一个 `dict`、列表或全局整数，可能互相覆盖。

这就是后文的冲突来源。记住这条结论：

> **共享让通信变便宜，也让正确性从操作系统自动隔离变成了程序员必须主动维护的不变量。**

## 2. 从 API 到内核：Python 线程是怎么跑起来的

### 2.1 两种线程写法，以及为什么必须 `join()`

线程最直接的创建方式是传入一个可调用对象：

```python
import threading
import time


def download(name: str) -> None:
    print(f"{name}: start")
    time.sleep(0.2)  # 模拟网络 I/O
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

`join()` 的意思是“调用者等待目标线程结束”，并不负责启动线程。常见错误写法是启动第一个后立刻 `join()`，再启动第二个：

```python
for thread in threads:
    thread.start()
    thread.join()  # 错误：这里把并发变成了串行
```

正确顺序是先启动全部线程，再统一汇聚。工程中也不应使用 `time.sleep(3)` 猜子线程是否跑完：网络抖动、机器负载都会让“3 秒应该够了”失效。`join()`、`Future.result()` 或任务队列的完成事件才是可验证的结束信号。

### 2.2 为什么 `Thread()` 不创建线程，`start()` 才创建

`threading.Thread(...)` 首先只是在 Python 堆中构造一个普通 `Thread` 对象。构造函数会保存 `target`、`args`、`name`、`daemon` 等属性，并初始化同步事件和内部状态。此时还没有向操作系统申请新的执行实体。

简化后的源码流程可以这样理解：

```python
class Thread:
    def __init__(self, *, target=None, args=(), name=None):
        self._target = target
        self._args = args
        self._name = name
        self._started = Event()
        self._tstate_lock = None

    def start(self):
        with self._started._cond:
            if self._started.is_set():
                raise RuntimeError("threads can only be started once")
            self._started.set()

        # 真实 CPython 会进入 _bootstrap，再调用底层 C 扩展
        _thread.start_new_thread(self._bootstrap, ())
```

`start()` 最终调用 CPython 的 `_thread.start_new_thread()`。在主流 CPython 构建中，它会创建真实操作系统线程，通常经过 `pthread_create()`；Glibc 等 Linux 运行库内部再利用 `clone` 一类系统调用分配内核调度实体和线程控制块（TCB）。新线程随后进入 `_bootstrap_inner()`，最终回调 `self.run()`。

因此可以把整个时间线写成：

```text
Thread(...)  →  创建 Python 对象，登记任务参数
start()      →  Python 状态切换 → _thread.start_new_thread()
             →  OS 线程创建（pthread/TCB）
             →  新线程执行 _bootstrap()
             →  调用 run() → target(args)
```

这也意味着一个 `Thread` 实例通常只能 `start()` 一次。线程结束后不能把同一个对象再次“点火”；需要重跑任务时，应创建新对象或改用线程池复用工作线程。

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

### 3.2 10 万次自增为什么丢数据

现在让两个线程各把同一个计数器加 100,000 次。直觉答案应该是 200,000：

```python
import threading
import time

counter = 0
ITERATIONS = 100_000


def increment_with_checkpoint() -> None:
    global counter
    for _ in range(ITERATIONS):
        value = counter       # 1. 读取旧值
        time.sleep(0)         # 2. 放大切换窗口
        counter = value + 1   # 3. 写回新值


threads = [
    threading.Thread(target=increment_with_checkpoint),
    threading.Thread(target=increment_with_checkpoint),
]

for thread in threads:
    thread.start()
for thread in threads:
    thread.join()

print(f"expected={ITERATIONS * 2}, actual={counter}")
```

本机一次运行输出：

```text
expected=200000, actual=100015
```

实际数字会随机器和调度变化，但关键现象是 `actual < 200000`。`time.sleep(0)` 只是把原本很短的交错窗口放大，方便稳定观察；它不是在暗示生产代码里只有调用 `sleep()` 才会出问题。

也可以直接测试 `g_num += 1`。在较新的 CPython 上，这个循环有时能完整跑完，甚至连续多次得到正确结果。这不是安全证明，而是“错误依赖时序”：负载、解释器版本、时间片和线程启动顺序都可能改变结果。并发 bug 最危险的地方，恰恰是你无法用“今天没复现”证明代码正确。

### 3.3 高潮：GIL 为什么挡不住数据覆盖

先看 CPython 在执行 `g_num += 1` 时到底做了什么。定义函数并反汇编：

```python
import dis

g_num = 0


def add_one() -> None:
    global g_num
    g_num += 1


dis.dis(add_one)
```

Python 3.15 本机的核心输出：

```text
LOAD_GLOBAL      0 (g_num)
LOAD_SMALL_INT   1
BINARY_OP       13 (+=)
STORE_GLOBAL     0 (g_num)
```

在其他 CPython 版本中，常量加载或返回指令会略有不同，但语义始终包含四个阶段：

1. `LOAD`：按名字读取当前值 `0`，压入线程私有的求值栈；
2. `LOAD_CONST`：加载常量 `1`；
3. `BINARY_OP`：计算 `0 + 1`；
4. `STORE`：把结果写回全局变量。

一个 Python 源代码行不是一个不可分割的原子操作。GIL 保证的是“同一进程同一时刻通常只有一个线程执行 Python 字节码”，并没有规定“一个 `+=` 的四条字节码之间不能换人”。默认切换间隔可这样查看：

```python
import sys

print(sys.getswitchinterval())  # 通常为 0.005，即约 5 ms
```

当前线程运行一段时间、进行阻塞 I/O、调用 `time.sleep()` 等操作时，解释器有机会释放 GIL。另一个线程获得 GIL 后就可以继续写同一个全局变量。

{% mermaid %}
sequenceDiagram
    autonumber
    participant M as 全局内存 g_num
    participant T1 as 线程 T1
    participant G as CPython GIL
    participant T2 as 线程 T2
    T1->>M: LOAD_GLOBAL，读到 0
    Note over T1: 0 暂存在 T1 私有求值栈
    T1-->>G: 到达切换窗口，释放 GIL
    G-->>T2: T2 获得 GIL
    T2->>M: 读取 0，计算 1，STORE_GLOBAL
    Note over M: 内存现在是 1
    G-->>T1: T1 重新获得 GIL
    T1->>T1: 使用旧栈值计算 0 + 1
    T1->>M: STORE_GLOBAL 写回 1
    Note over M: T2 的更新被覆盖，仍然是 1
{% endmermaid %}

更准确地说，这个时序图展示的是“读—算—写”非原子组合；切换发生在字节码之间还是某个显式阻塞点并不改变结论。GIL 保护解释器内部状态和引用计数的一致性，但不会替你保护业务层的复合不变量。

还有一个当代补充：CPython 3.13 起已有实验性的 free-threaded 构建，未来也可能让“没有 GIL”变得常见。但无论有没有 GIL，跨线程的复合读写照样需要同步。不要把可移植程序的正确性建立在某个解释器的全局锁上。

<details>
<summary>先停 20 秒：既然只用一把锁能解决，为什么还会有人写错？</summary>

因为锁保护的是“同一段协议”，不是某个变量天生带盾。只要有一次读取或写入绕过了锁，临界区就已经被破坏。后文会把这一点落到代码结构上。
</details>

## 4. 解决第一个冲突：用互斥锁保障原子性

### 4.1 同步与临界区：按顺序访问共享资源

线程同步（Synchronization）不是“所有线程动作完全一致地同时发生”，而是让多个执行流按照约定的先后次序协同访问共享资源。被竞争访问的那段代码叫作**临界区（Critical Section）**。

互斥锁（Mutex）有两个核心状态：未锁定和已锁定。线程调用 `acquire()` 时：

- 如果锁空闲，原子地获得锁并继续执行；
- 如果锁已被其他线程持有，线程进入阻塞等待队列，释放 CPU；
- 持有者调用 `release()` 后，等待线程才有机会再次竞争。

{% mermaid %}
stateDiagram-v2
    [*] --> Running
    Running --> Critical: acquire 成功
    Critical --> Running: release
    Running --> Blocked: acquire 时锁被占用
    Blocked --> Ready: 锁释放，进入可运行队列
    Ready --> Running: 调度器选中
{% endmermaid %}

锁通常不承诺严格的先来先得。操作系统和 Python 运行时只保证互斥，调度顺序仍可能受线程优先级、负载和实现细节影响。业务协议不应依赖“谁先等谁先拿”。

### 4.2 从手动 `acquire()` 到 `with mutex`

把刚才的自增改写成锁保护版本：

```python
import threading
import time

counter = 0
ITERATIONS = 100_000
mutex = threading.Lock()


def safe_increment() -> None:
    global counter
    for _ in range(ITERATIONS):
        with mutex:
            value = counter
            time.sleep(0)
            counter = value + 1


threads = [
    threading.Thread(target=safe_increment),
    threading.Thread(target=safe_increment),
]

for thread in threads:
    thread.start()
for thread in threads:
    thread.join()

print(counter)  # 200000
```

手动写法看起来也能工作：

```python
mutex.acquire()
counter += 1
mutex.release()
```

但如果临界区内抛出异常，后面的 `release()` 就被跳过，锁会永久保持占用。其他线程随后都在 `acquire()` 上等待，表现为程序“假死”。如果一定要手动管理，至少使用 `try/finally`：

```python
mutex.acquire()
try:
    update_shared_state()
finally:
    mutex.release()  # 无论是否异常都尝试释放
```

更推荐直接使用 `with mutex:`。它依赖上下文管理器：进入时加锁，离开时无论正常返回还是抛出异常都释放锁，思路上与 C++ 的 `std::lock_guard` 类似。锁的所有权范围越清楚，越不容易出现漏解锁。

### 4.3 锁放循环外还是循环内：同样的结果，完全不同的代价

一个常被忽略的问题是：把锁放在 `for` 循环外还是循环内，结果一样吗？

**计算结果的答案是完全一样。** 只要每次 `counter += 1` 都在同一把锁内，两个线程各做 100,000 次，最终都是 200,000。两种写法的主要差别不在正确性，而在锁粒度、并发度和吞吐量。

```python
def coarse_grained() -> None:
    global counter
    with mutex:
        for _ in range(ITERATIONS):
            counter += 1


def fine_grained() -> None:
    global counter
    for _ in range(ITERATIONS):
        with mutex:
            counter += 1
```

| 维度 | 锁在循环外（粗粒度） | 锁在循环内（细粒度） |
| --- | --- | --- |
| 最终结果 | 正确 | 正确 |
| 加解锁次数 | 每个线程 1 次 | 总计 200,000 次进入/退出 |
| 线程交替 | 一个线程几乎独占整个循环 | 每次加一都有机会换线程 |
| 锁开销 | 很低 | 每次循环都承担调用和竞争成本 |
| 实际并发 | 这段任务退化为串行 | 临界区变短，但锁调用频繁 |
| 适用场景 | 一段短小的完整事务，必须整体完成 | 临界区极短、竞争较低，且有其他真实工作可交错 |

本机用两个线程各循环 100,000 次做一次不计严谨统计的观察：粗粒度约 `7.2 ms`，细粒度约 `13.5 ms`。具体数字没有跨机器意义，趋势很明确：锁把一个复合操作变成串行点，而过细的锁又在每轮重复支付同步成本。

这就是系统设计里的基本权衡：**锁粒度过粗伤并发，过细伤吞吐**。真正应该问的不是“锁放在哪一行”，而是：

1. 这段操作必须保持为不可分割的业务事务吗？
2. 临界区里有没有网络、磁盘、日志 I/O 等慢操作？
3. 如果减小锁，是否只是把一次锁开销换成多次锁开销，却没有增加有效并行？

一个重要的工程提醒是：为了让两个线程“更平均地交替”，不要在持有锁时调用慢 I/O。锁应该保护状态变更，而不是保护对整个外部世界的等待。

<details>
<summary>互动判断：把 `time.sleep(1)` 放进 `with mutex:`，会得到什么？</summary>

它会保证线程安全，却会严重降低吞吐量。因为所有等待 I/O 的线程都被堵在锁外，原本可以并行等待的工作被强制串行化。常见做法是先在锁外完成 I/O，再把结果的提交放进短临界区。
</details>

## 5. 第二个冲突：一把锁变成两把锁

### 5.1 AB-BA 死锁现场与四个必要条件

单把锁解决了计数器竞争，真实系统却经常要同时修改两个对象。例如转账需要同时锁定转出账户 A 和转入账户 B。如果两个线程以相反顺序申请锁，就可能形成交叉等待。

```python
import threading
import time

mutex_a = threading.Lock()
mutex_b = threading.Lock()


def move_a_to_b() -> None:
    print("A→B: acquire A")
    mutex_a.acquire()
    time.sleep(0.1)
    print("A→B: wait for B")
    mutex_b.acquire()


def move_b_to_a() -> None:
    print("B→A: acquire B")
    mutex_b.acquire()
    time.sleep(0.1)
    print("B→A: wait for A")
    mutex_a.acquire()


threads = [
    threading.Thread(target=move_a_to_b, daemon=True),
    threading.Thread(target=move_b_to_a, daemon=True),
]

for thread in threads:
    thread.start()
for thread in threads:
    thread.join(timeout=0.5)

print(all(thread.is_alive() for thread in threads))  # True：两个线程都在等待
```

终端通常停在两个“开始等待”的位置，随后永远不会继续。`daemon=True` 和 `join(timeout=...)` 只是为了让演示进程能退出，不代表业务代码应该接受永久等待。

{% mermaid %}
flowchart LR
    T1["线程 1"] -->|持有| A["锁 A"]
    T1 -->|等待| B["锁 B"]
    T2["线程 2"] -->|持有| B
    T2 -->|等待| A
{% endmermaid %}

操作系统教材总结了死锁的四个必要条件，必须同时满足才可能发生：

1. **互斥**：资源一次只能被一个执行者占用；
2. **占有且等待**：持有已获得资源，同时等待其他资源；
3. **不可抢占**：资源不能被强制从持有者手中夺走；
4. **循环等待**：存在一个资源等待环路。

工程并不需要为了“消灭全部四个条件”而彻底取消锁。常见策略是只破坏其中一个或两个：固定资源顺序破坏循环等待，超时回滚减少无限期占有和等待，减少锁嵌套以缩小环路的可能。

### 5.2 第一道防线：固定加锁顺序与超时退避

最稳定、最容易评审的工程方案是**全局一致的锁排序**。把资源赋予稳定编号，所有线程都以同一顺序申请：

```python
from dataclasses import dataclass, field
from threading import Lock


@dataclass
class Account:
    account_id: str
    lock: Lock = field(default_factory=Lock)


def transfer(source: Account, target: Account, amount: int) -> None:
    first, second = sorted(
        (source, target),
        key=lambda account: account.account_id,
    )

    with first.lock:
        with second.lock:
            # 这里只做一个可快速完成的账本更新
            print(f"transfer {amount}: {source.account_id} -> {target.account_id}")
```

只要所有转账路径都复用这个函数，就不可能出现 T1 先锁 A 再等 B、T2 先锁 B 再等 A 的环路。这个方案的代价是调用者不能随意嵌套锁，因此需要把“资源获取顺序”固定成项目级约束，而不是散落在每个业务函数里。

当无法预知资源顺序，或外部依赖本身不支持排序时，可以使用带超时的尝试获取，并在失败时释放已经持有的锁：

```python
def transfer_with_retry(source: Account, target: Account, amount: int) -> bool:
    if not source.lock.acquire(timeout=0.5):
        return False
    try:
        if not target.lock.acquire(timeout=0.5):
            return False  # finally 会先释放 source
        try:
            print(f"transfer {amount}: {source.account_id} -> {target.account_id}")
            return True
        finally:
            target.lock.release()
    finally:
        source.lock.release()
```

超时本身不是万能药。拿到第一把锁后超时失败而不回滚，仍然会留下半完成风险和持续争抢；正确协议必须是“失败就释放、返回或退避重试”。在生产环境还应加入抖动，避免所有线程同时重试再次撞在一起。

当资源类型、数量和需求都动态变化时，固定顺序会变得越来越难。例如一个调度器要管理多种资源，只靠 `mutexA`、`mutexB` 已经无法表达全局面。此时，工程上通常会升级为资源管理器或专用调度器；而操作系统理论中的下一步，是**在分配前判断未来是否安全**。

### 5.3 第二道防线：银行家算法在决定什么

假设银行家知道每个客户最多会借多少，也知道当前已借出多少和剩余现金。客户提出请求时，银行家不会只看“现在有钱就借”，而会先做一次沙盘推演：

> 如果这次借出去，未来是否还存在至少一种顺序，能让所有客户都完成借款并归还？

这就是死锁避免（Deadlock Avoidance）的核心。Dijkstra 的银行家算法在分配前做试分配，只批准能保持系统处于**安全状态**的请求；如果没有安全序列，就拒绝请求并回滚。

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

### 5.4 试分配与安全性检定：从请求到 commit/rollback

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

实现时最常见的问题，是在 `while` 循环里反复扫描却没有任何新进展，最终无法退出。解决方法是每轮记录 `progressed`：如果一整轮扫描没有把任何一个 `Finish[i]` 从 `False` 改成 `True`，说明剩下所有进程的需求都大于当前 `Work`，系统陷入僵局，立刻返回不安全。

### 5.5 闭环验证：40 行 Python 银行家算法模拟器

下面用经典的五进程、三资源数据实现一个最小模拟器。代码的关键是：请求检查、账本试分配、安全性扫描和失败回滚必须放在同一个事务式流程里。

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

## 6. 跳出线程：补齐多进程与协程

### 6.1 CPU 密集任务：用多进程获得真正的多核

回到第三幕：如果有两个纯 Python 数学计算任务，给它们加两把锁能让 8 核 CPU 同时跑满吗？不能。CPython 的 GIL 仍然限制同一解释器内 Python 字节码的并行执行；锁在这里只会让两个已经互相等待的线程更慢。

CPU 密集型任务应交给多个进程。每个 Python 进程有自己的解释器实例和 GIL，因此可以在不同核心上真正并行：

```python
import os
from concurrent.futures import ProcessPoolExecutor


def cpu_bound(number: int) -> int:
    total = 0
    for value in range(number):
        total += value * value
    return total


if __name__ == "__main__":
    workers = min(8, os.cpu_count() or 1)
    print(f"workers={workers}")

    with ProcessPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(cpu_bound, [10_000_000] * workers))

    print(len(results), results[0])
```

`if __name__ == "__main__":` 在 Windows 的 `spawn` 启动模型下尤其重要：子进程导入模块时不能再次执行创建进程池的逻辑。在 Linux 上也要根据起始方式和部署环境理解 `fork`、`spawn`、`forkserver` 的行为差异。

多进程不是免费的并行。进程启动更贵，参数和返回值需要序列化，频繁传递大对象会产生显著 IPC 成本；共享状态也不再是“直接访问同一个列表”，而需要队列、`Manager`、`shared_memory` 或外部存储。适合进程池的是可以切成较大块、计算量显著高于通信成本的 CPU 任务。

### 6.2 大量网络 I/O：用协程削减线程和锁的开销

如果同时要调用 10,000 次高延迟的大模型 API、抓取网页或轮询状态，创建 10,000 个操作系统线程会带来内存、内核切换和锁竞争压力。此时更适合使用用户态轻量级任务：协程。

协程运行在事件循环中，通过 `await` 主动让出控制权。它不需要每个任务都拥有一个原生线程，也不会在任意两条字节码之间被“强行抢占”；事件循环在 I/O 就绪、定时器到期或显式让出点时切换任务。

```python
import asyncio


async def call_api(request_id: int, semaphore: asyncio.Semaphore) -> int:
    async with semaphore:  # 限制同时压到下游的请求数
        await asyncio.sleep(0.1)  # 替换成真实的 async HTTP 客户端
        return request_id


async def main() -> None:
    semaphore = asyncio.Semaphore(50)
    results = await asyncio.gather(
        *(call_api(request_id, semaphore) for request_id in range(1_000))
    )
    print(len(results))


asyncio.run(main())
```

协程的关键不只是“轻”，还有**协作式调度边界**。单线程中两个协程不会在同一段同步代码里被任意抢占，因此操作局部状态时通常不需要传统互斥锁；但 `await` 会让点在任务之间形成交错。比如“先读余额、`await` 请求外部服务、再写余额”仍然可能产生竞态，需要重新设计事务边界。

协程也不能修复阻塞世界。一个在事件循环里执行 500 ms 的阻塞调用，会让所有协程一起停顿。CPU 密集代码、同步数据库驱动和同步 HTTP SDK 应该放到 executor 或独立进程里；跨事件循环、跨进程共享数据仍然需要真正的同步机制。

### 6.3 工程选型表：把正确工具放到正确边界

{% mermaid %}
flowchart TD
    A["任务主要瓶颈是什么？"] --> B{"CPU 计算？"}
    B -- 是 --> C["多进程 / ProcessPoolExecutor"]
    B -- 否 --> D{"I/O 并发量很高？"}
    D -- 是 --> E["asyncio 协程 + 限流/超时"]
    D -- 否 --> F{"需要调用现有同步 SDK？"}
    F -- 是 --> G["线程池，必要时 run_in_executor"]
    F -- 否 --> H["线程或异步任务二选一<br/>以团队维护成本为准"]
    C --> I["注意序列化、进程启动与内存复制"]
    E --> J["注意事件循环中的阻塞调用"]
    G --> K["注意锁范围与线程池容量"]
{% endmermaid %}

| 场景 | 首选方案 | 核心原因 | 主要代价 |
| --- | --- | --- | --- |
| 少量阻塞网络请求，已有同步客户端 | `ThreadPoolExecutor` | 上手快，等待期间可调度其他线程 | 线程内存与上下文切换 |
| 大量网络 I/O、Web 服务、Agent 工具调用 | `asyncio` | 单线程调度大量等待任务，开销低 | 必须使用异步生态，不能阻塞循环 |
| 纯 Python CPU 计算、批量图像/AST 处理 | `multiprocessing` / 进程池 | 绕开解释器级 GIL，真正利用多核 | 进程启动、序列化、内存复制 |
| 多线程共享复杂状态 | 线程 + 最小临界区 | 共享内存通信直接 | 死锁、竞态和锁粒度管理 |
| 多进程共享大数据 | 队列、共享内存或外部存储 | 隔离进程地址空间 | 数据复制、生命周期与一致性 |
| 混合型流水线 | 进程池做 CPU，协程/队列负责 I/O 编排 | 让不同瓶颈使用不同调度模型 | 架构复杂度和背压管理 |

把这套选择落到工程评审里，可以用四个问题快速筛查：

1. **瓶颈在哪里？** 先测量 CPU 时间、I/O 等待和锁等待，不要仅凭“看起来慢”就加线程。
2. **共享的不变量是什么？** 如果用锁，锁必须覆盖完整读写协议，而不是只包住某一行赋值。
3. **锁的获取顺序能否固定？** 多锁路径优先统一排序；无法排序时必须有超时、回滚和可观测日志。
4. **失败如何退出？** 每个等待都要考虑超时、取消、重试上限和降级路径；“永远不会醒”的线程是事故，不是等待。

## 最后收束：用一条因果链理解并发

回看全文，主线并不复杂：

```text
I/O 阻塞
  → 引入多任务并发
  → 线程共享地址空间，通信便宜
  → 复合操作被调度器切开，产生数据竞争
  → GIL 保护解释器，却保护不了业务不变量
  → 用互斥锁重造原子性
  → 锁粒度和锁顺序成为新的系统成本
  → 多把锁形成循环等待，出现死锁
  → 工程上用排序和超时预防/回退
  → 理论上用银行家算法做安全性试分配
  → CPU 任务换多进程，海量 I/O 换协程
```

真正成熟的并发设计，不是背出所有 API，而是每次写下 `Thread`、`Lock`、`asyncio.gather()` 或 `ProcessPoolExecutor` 时，都能同时回答三个问题：

> 谁在等待？谁在共享？失败后如何恢复？

把这三个问题回答清楚，线程、进程、协程和死锁算法就不再是散落的知识点，而会自然拼成一张工程决策图。

## 参考资料

- [CPython `threading` 文档](https://docs.python.org/3/library/threading.html)
- [CPython `asyncio` 文档](https://docs.python.org/3/library/asyncio.html)
- [CPython `multiprocessing` 文档](https://docs.python.org/3/library/multiprocessing.html)
- [Python 3.13 free-threaded build 说明](https://docs.python.org/3/howto/free-threading-python.html)
- [Dijkstra 的银行家算法原始论文](https://doi.org/10.1145/321105.321109)
