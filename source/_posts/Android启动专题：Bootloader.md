---
title: Android启动专题：Bootloader
permalink: posts/android-bootloader/
redirect_from:
  - posts/Android启动专题：Bootloader/
date: 2026-11-15 17:49:11
updated: 2026-12-02 10:47:12
tags: [Android, Linux, Bootloader, ARM64]
categories: Android
description: 从按下电源键到 Linux 内核接手，逐段理解 BootROM、SRAM、DDR 训练、Android A/B 与 AVB，以及 ARM64 启动交接。
toc_number: false
---

<link rel="stylesheet" href="/css/android-bootloader.css">

手机启动时，Android 应用还没有进程可运行，连 Linux 也尚未开始执行。按下电源键之后，硬件先让 CPU 能取到第一条指令。随后，每级固件只准备下一段代码所需的环境，直到最后一级把 Linux 内核、设备树和启动参数放好。

**每一次启动交接都像调用一个有前置条件的入口。** 第一级的入口由 SoC 硬件规定，后续入口由映像格式或启动协议规定。读每一个阶段时，可以问**谁在执行、它能用哪块内存、它把什么交给下一阶段**。

本文以 **ARM64 Android 设备的冷启动、正常进入系统**为主线。SoC 指把 CPU、控制器等组件集成在一起的片上系统。表中的阶段按职责划分，厂商可以合并职责、增加固件或并行完成部分硬件准备。NXP i.MX 和 U-Boot 用来说明其中两种实现。热重启与休眠恢复有自己的路径，可能利用平台保留下来的状态。

<!-- more -->

## 启动全景

下方按时间排列九个关口。先沿着时间轴走一遍，再去正文查每一关的细节。

<section class="boot-lab" data-boot-timeline aria-label="启动时间轴">
  <ol class="boot-timeline">
    <li data-label="电源"><strong>电源轨稳定</strong><p>PMIC 和电源控制逻辑提供最早启动所需的电压。应用 CPU 还没有开始执行固件。</p><a href="#boot-power">供电细节</a></li>
    <li data-label="时钟与复位"><strong>CPU 退出复位</strong><p>可用的初始时钟送到相关模块，复位逻辑允许启动核从约定的入口取指。</p><a href="#boot-reset">时钟与复位细节</a></li>
    <li data-label="BootROM"><strong>片上固件开始运行</strong><p>CPU 从 ROM 取指，先使用寄存器和可用的片上 RAM，外部 DRAM 还没准备好。</p><a href="#boot-rom">第一条指令与临时空间</a></li>
    <li data-label="早期映像"><strong>定位、读取和交接早期固件</strong><p>BootROM 建立最小读盘能力，按平台策略解析和认证早期映像，再进入能初始化外部内存的路径。</p><a href="#boot-stage">启动介质与映像头</a></li>
    <li data-label="DRAM"><strong>外部内存开始可读写</strong><p>DDR 控制器、PHY 和 DRAM 按板级参数初始化并训练。完整固件有了可以装入的大空间。</p><a href="#boot-dram">DDR 初始化细节</a></li>
    <li data-label="完整固件"><strong>后期 Bootloader 接手</strong><p>必要的安全运行时和板级设备陆续就绪。后期 Bootloader 可以访问分区、分配缓冲区。</p><a href="#boot-firmware">固件分工与重定位</a></li>
    <li data-label="Android 映像"><strong>选模式、选槽位并准备 Android 映像</strong><p>固件按设备策略决定启动路径，用 AVB 检查选定映像，再组装内核、ramdisk、设备树和参数。</p><a href="#boot-android">A/B、AVB 与分区</a></li>
    <li data-label="内核交接"><strong>满足 ARM64 启动协议，进入内核</strong><p>Bootloader 停止会干扰内存的设备访问，设置寄存器与 CPU 状态，跳转到 Linux 映像入口。</p><a href="#boot-handoff">ARM64 交接约定</a></li>
    <li data-label="Linux 接手"><strong>Linux 初始化并启动用户空间</strong><p>内核入口汇编搭建 Linux 自己的环境，进入 start_kernel()，其后才运行 Android 的 init 与系统服务。</p><a href="#boot-linux">进入 Android 用户空间</a></li>
  </ol>
</section>

这张图把九个关口归并成四段。硬件先让 CPU 能取指，早期固件再让外部内存可用，后期固件准备 Android 映像，最后由内核接手。

{% mermaid %}
flowchart TD
  A["硬件准备 · ① 供电、② 时钟与复位"]
  A --> B["早期固件 · ③ ROM 取指、④ 读取早期映像、⑤ DRAM 可用"]
  B --> C["后期固件 · ⑥ 完整启动固件、⑦ Android 映像准备"]
  C --> D["控制权交接 · ⑧ 跳到内核入口、⑨ Linux 与用户空间"]
{% endmermaid %}

<a id="boot-power"></a>

## 1. 供电先满足最小启动条件

电源键通常由 PMIC 或常供电逻辑感知。PMIC（电源管理芯片）将电池或外部输入转换成多路电压。SoC 内的 **PMU** 等电源管理单元通常参与打开电源域、隔离未上电模块以及后续的电源管理。有些平台会把部分控制交给独立的管理控制器或固件。

**电源轨**是提供某种电压的物理供电网络。**电源域**是一组能按设计统一控制电源状态的逻辑。CPU 核心、片上 SRAM、DDR PHY、外设和常供电逻辑的依赖不同，板级时序规定哪些条件必须先成立。某些域此时还可以保持关闭，等后续固件需要它再开启。

{% mermaid %}
flowchart LR
  Key["电源事件"] --> Seq["PMIC 与电源时序"]
  Seq --> Aon["常供电 / 管理逻辑"]
  Seq --> Rails["启动所需电源轨稳定"]
  Aon --> Gate["复位控制逻辑"]
  Rails --> Gate
  Clock["有效的初始时钟"] --> Gate
  Gate --> CPU["允许启动核退出复位"]
{% endmermaid %}

**交接给下一关**是符合 SoC 规定的电气条件。硬件可以同时准备参考时钟。电压稳定之后，CPU 仍需时钟和复位条件才能开始执行。

<a id="boot-reset"></a>

## 2. 有时钟并释放复位后，CPU 才能取指

晶振、片内振荡器或外部时钟输入可以提供参考频率。**PLL（锁相环）**可以从参考时钟生成其他频率。时钟树随后借助分频器、时钟选择器（mux）和门控（gating），把需要的频率送给各个模块。mux 决定使用哪个时钟源，gating 决定某处是否收到时钟脉冲。

系统可能先在可用的低速时钟上运行，再由固件配置 PLL、等它锁定并按芯片要求切换。CPU 退出复位之前应满足的是**当前所需的初始时钟可用**。复位使硬件处于架构和 SoC 定义的初始状态，具体寄存器的值要查对应文档。某些寄存器的复位值可能是未知或实现定义的。

<section class="boot-lab" data-boot-power aria-label="模拟 CPU 退出复位">
  <h3>CPU 什么时候开始取指？</h3>
  <p>改变三个条件，观察这个简化模型里启动核能否从复位入口取指。</p>
  <div class="boot-controls" hidden>
    <label><input type="checkbox" data-power-input="启动所需电源轨稳定" checked> 电源轨稳定</label>
    <label><input type="checkbox" data-power-input="初始 CPU 时钟可用" checked> 初始时钟可用</label>
    <label><input type="checkbox" data-power-input="复位控制逻辑允许释放" checked> 允许释放复位</label>
  </div>
  <p class="boot-result" data-boot-result role="status">三个条件均满足。启动核可以退出复位并取指。</p>
</section>

<details>
<summary>进阶 · 自检、多核与复位顺序</summary>

- SoC 可以在主 CPU 运行前让管理控制器先做工作。本文追踪的是运行 Android 的应用处理器。
- BIST 是硬件内建自检。它可能由硬件、固件或诊断模式触发，是否出现以及检查范围取决于芯片。
- 常见设计会先让一个启动核推进主线，其他核可以保持复位、停在等待代码中，或由后续固件与内核按约定启动。运行时的 PSCI 可以提供 CPU 上下电服务。[TF-A 固件设计](https://tf-a.docs.trustedfirmware.org/en/latest/design/firmware-design.html)

</details>

**交接给下一关**是有能力按复位入口地址取指的启动核。此时最先执行什么，由芯片的复位入口和地址映射决定。

<a id="boot-rom"></a>

## 3. 第一条指令从 BootROM 取出

一颗 SoC 可以把固化的启动程序映射到复位入口能访问的地址。CPU 用程序计数器（PC）指向该入口，从片上 ROM 取指。这里的关键是，**取指位置和可写数据位置可以不同**。指令可以一直留在 ROM，变量和栈则需要可写的空间。

{% asset_img image-20261115192938126-1794742188057-1.png "早期启动可访问的 ROM、片上 SRAM、CPU 寄存器和外部 DRAM" %}

| 资源 | 最早阶段怎么用 | 什么时候接到下一棒 |
| --- | --- | --- |
| CPU 寄存器 | 存当前执行状态和少量中间值 | 复位后按架构约定使用 |
| 片上 ROM | 保存掉电后仍在的第一段代码 | CPU 能访问复位映射时可以取指 |
| 片上 SRAM / OCRAM | 保存早期栈、映像头和读盘或校验缓冲区 | 该内存域和互连可访问后使用 |
| 外部 DRAM | 保存完整固件、内核、设备树及后续内存数据 | DDR 控制器、PHY 和 DRAM 就绪后使用 |
| eMMC、UFS 或其他 Flash | 掉电后保留启动映像和系统数据 | 固件建立对应控制器的读取能力后分块读取 |

CPU 初始可以用少量寄存器运行入口汇编。固件随后在一块已知可用的 RAM 中建立栈指针（SP），再执行依赖栈的函数调用。早期代码使用的 SRAM 容量有限，所以会留出互不覆盖的栈、映像缓冲区和临时计算区。

<details>
<summary>进阶 · 从入口汇编到 C 函数，需要做什么？</summary>

{% asset_img image-20261115194421750-1794743064542-3.png "示例 SRAM 布局，包含栈、临时数据、映像缓冲与下一阶段代码" %}

以链接脚本规定的栈顶为例，入口汇编可以设置 `sp`。AArch64 普通栈向低地址生长。使用 AAPCS64 栈约定时要维持对齐，`__stack_top` 来自具体工程的链接脚本。

```asm
ldr x0, =__stack_top
mov sp, x0
```

| 链接段 | 装载或初始化时关心什么 |
| --- | --- |
| `.text`、`.rodata` | 指令与常量可以从 ROM 取用，取决于链接与映射 |
| `.data` | 有初值的可写对象，需要在其运行位置拥有正确的初值 |
| `.bss` | 在依赖这些变量前清零相应范围 |
| 栈与临时区 | 划出范围，避免与被读取的下一阶段固件覆盖 |

在一段由 ROM 执行的固件中，`.data` 的初值可能存于 ROM，运行时需复制到 SRAM。若装载器已把带初值的数据放进运行位置，就不必重复复制。异常向量、看门狗、缓存策略以及是否允许某些 C 全局变量，也取决于该阶段的实现。片上 SRAM 并非唯一可能的临时资源，某些体系可以配置 Cache-as-RAM。

</details>

**交接给下一关**是能执行早期操作、能保存少量数据的固件环境。BootROM 现在能尝试读取比自己更适合具体板子的启动映像。

<a id="boot-stage"></a>

## 4. BootROM 怎样找到下一段固件

把这一步当成最小版的加载器。BootROM 按芯片设计读取启动配置，来源可能是采样引脚、熔丝或其他硬件状态。它启用所需的时钟、引脚和控制器，从有限的介质与位置中找映像。eMMC 的硬件 Boot Area 与用户区里由分区表命名的 Android `boot` 分区位于不同抽象层。ROM 所读的位置由 SoC 和板级配置决定。

ROM 通常先读一段小数据，识别映像头、尺寸、装载位置或入口。映像头有点像包清单。它告诉加载器怎样解释后续字节，是否认可这些字节还要由平台的校验或信任策略决定。安全启动产品通常从硬件保护的可信材料出发，在执行下一阶段前认证它。找不到映像或认证失败时，后续行为由产品策略规定，可以尝试其他介质、进入厂商维护路径或停止。

{% mermaid %}
flowchart TD
  A["读取硬件启动配置"] --> B["初始化一个受支持的读取路径"]
  B --> C["读取并解析映像头"]
  C --> D["按平台规则装载早期映像"]
  D --> E{"映像满足启动与信任策略？"}
  E -->|是| F["跳转到下一阶段"]
  E -->|否| G["备用介质 / 维护路径 / 停止"]
  F --> H["下一阶段初始化 DRAM 或继续更晚的固件"]
{% endmermaid %}

如果完整 Bootloader 超过早期内存容量，可以先装入一段小固件。U-Boot 把这类可选阶段称为 xPL，例如 SPL。SPL 常承担 DRAM 初始化与加载更大程序的工作。某些平台还会先用 TPL 或 VPL，是否使用以及先后取决于构建与平台。[U-Boot xPL 文档](https://docs.u-boot.org/en/stable/develop/spl.html)

<details>
<summary>进阶 · NXP i.MX6 的另一条路径</summary>

NXP AN4581 的 HABv4 示例使用了采用 32 位 Arm 核的 i.MX6 一代芯片。借这个案例可以看到，BootROM 也能承担板级 DDR 配置。它从介质读取初始映像数据到 OCRAM，再根据映像中的信息定位后续内容。文档中的初次读取有 1、2 或 4 KiB 的例子，具体取决于介质和启动方式。

{% asset_img image-20261115195047623-1794743449917-5.png "NXP i.MX HABv4 映像头的逻辑组成，包含 IVT、DCD、Boot Data 与 CSF" %}

| 结构 | 此路径中的用途 |
| --- | --- |
| IVT（Image Vector Table） | 提供入口及其他映像结构的位置线索 |
| DCD（Device Configuration Data） | ROM 解释的设备配置命令表，可用于配置 SDRAM 相关寄存器 |
| Boot Data | 记录映像装载所需的地址及长度等信息 |
| CSF（Command Sequence File） | 为 HAB 的认证流程描述相关材料和操作 |

这是特定 i.MX HABv4 流程。图中“装入后再认证、通过后才能执行”的顺序应结合文档中的启动模式和安全配置阅读。[NXP AN4581，第 6 节与启动流程图](https://community.nxp.com/pwmxy87654/attachments/pwmxy87654/imx-processors/225997/1/AN4581.pdf)

</details>

**交接给下一关**是一条能执行 DDR 初始化的路径。在 SPL 型板子上，启动核此时跑的是 SRAM 中的小固件。在上述 NXP 的配置表路径中，执行者仍可以是 BootROM。

<a id="boot-dram"></a>

## 5. DDR 初始化把外部 DRAM 变成可用内存

外部 DRAM 是后续的大容量运行内存，手机常用低功耗的 LPDDR。内存接了电源，还需要 SoC 和内存芯片能按约定交换信号。**DDR 控制器**决定发什么读写命令，**DDR PHY**负责把控制器的数据和时钟转换成能通过线路收发的电气信号，**DRAM 芯片**保存数据。早期代码按板型与内存配置设置频率、时序和地址映射，再做该平台所需的初始化与训练。

{% mermaid %}
flowchart TD
  B["BootROM 找到早期映像"]
  B --> S["示例一 · 进入 SRAM 中的 SPL"]
  B --> C["示例二 · 由 i.MX BootROM 解释 DCD"]
  S --> D["配置 DDR 控制器、PHY 和内存"]
  C --> D
  D --> E["按板级要求训练并验证可用范围"]
  E --> F["后期映像可以装入 DRAM"]
{% endmermaid %}

| 操作 | 解决的问题 |
| --- | --- |
| 准备 DDR 电源、参考时钟和复位条件 | 控制器、PHY 和颗粒都能开始初始化 |
| 配置控制器、PHY 与 DRAM | 让各方知道拓扑、时序和传输方式 |
| 训练与验证 | 校准读写采样窗口，确认可稳定访问相应范围 |
| 确定可用范围与平台保留区 | 后续映像有可用的装载区，安全固件等资源保留自己的内存 |

具体训练步骤随 DDR 代际、板级走线和厂商实现变化。平台如果启用 ECC，可能还需要初始化相关内存或 ECC 状态。训练失败时，早期固件还可能在 SRAM 中运行，但通常不能依赖外部 DRAM 继续执行正常启动路径。

<section class="boot-lab" data-boot-memory aria-label="内存生命周期">
  <h3>切换阶段，观察代码和数据放在哪儿</h3>
  <label class="boot-memory-picker" hidden>观察时刻
    <select aria-controls="boot-memory-map" data-memory-phase>
      <option value="rom">BootROM 取指</option>
      <option value="early">早期固件在 SRAM 中执行</option>
      <option value="dram">DRAM 初始化通过</option>
      <option value="kernel">跳到 Linux 入口</option>
    </select>
  </label>
  <dl class="boot-memory-map" id="boot-memory-map">
    <div><dt>片上 ROM</dt><dd data-memory-region="rom">保存并提供 BootROM 指令</dd></div>
    <div><dt>片上 SRAM</dt><dd data-memory-region="sram">早期栈、映像头与临时缓冲区</dd></div>
    <div><dt>外部 DRAM</dt><dd data-memory-region="dram">尚不能作为运行内存</dd></div>
    <div><dt>非易失存储</dt><dd data-memory-region="storage">保存早期固件与 Android 映像</dd></div>
  </dl>
  <p class="boot-result" data-boot-result role="status">此刻 CPU 从 ROM 取指，使用已可访问的片上 RAM 存储工作数据。</p>
</section>

**交接给下一关**是确认可用的 DRAM 和继续加载的能力。有了这个前置条件，更大的固件可以进入 DRAM。早期 SRAM 可以继续作为某些阶段的固定工作区，也可能按平台约定交给其他用途。

<a id="boot-firmware"></a>

## 6. 完整 Bootloader 与安全固件接手

早期固件根据平台的镜像格式装入下一阶段。它可以把完整 Bootloader 放进 DRAM，同时准备平台要求的安全运行时。有些设计中，安全固件在普通世界 Bootloader 之前启动，并在 Linux 运行期间继续提供服务。

以下是两个并排的实现视角。**沿每一列单独读**，对应关系靠职责理解。

| 职责 | U-Boot 体系举例 | TF-A 参考启动流程举例 |
| --- | --- | --- |
| 更早期的机器准备 | ROM 后按需执行 TPL / SPL 等小固件 | BL1 准备较早执行环境，加载 BL2 |
| 载入后期映像 | SPL 可加载 U-Boot Proper，也可加载其他映像 | BL2 装入后续映像，具体路径随平台配置 |
| 建立安全运行时 | 平台可能整合 TF-A、OP-TEE 或厂商固件 | 在 AArch64 上，BL31 是 EL3 运行时。BL32 可承载可信 OS |
| 普通世界启动固件 | U-Boot Proper 可处理设备、分区和 OS 启动 | BL33 指普通世界固件，例如 U-Boot 或 UEFI |

手机的后期 Bootloader 常由厂商实现。用 U-Boot 源码学习通用职责时，可以看 `board_init_f()` 怎样准备进入 DRAM 所需的状态，再看 `board_init_r()` 怎样利用已具备的运行环境做后期初始化。在 U-Boot 的常见布局中，完整 U-Boot 会按平台规则重定位，为自身代码、栈、堆与载入的其他映像划出空间。重定位涉及新的执行地址及相应的地址修正，具体搬移、清零 BSS 和配置栈的时机要按架构和构建追踪。[U-Boot 板级初始化](https://docs.u-boot.org/en/stable/develop/init.html) · [TF-A 固件设计](https://tf-a.docs.trustedfirmware.org/en/latest/design/firmware-design.html)

<details>
<summary>进阶 · 从 Flash 到 DRAM，有哪几种“地址”？</summary>

| 名字 | 用途 |
| --- | --- |
| 介质位置，例如 LBA 或分区内偏移 | 告诉存储控制器去哪里读字节 |
| 装载物理地址 | 告诉固件把读来的字节写到哪块 RAM |
| 入口地址 | 告诉 CPU 从哪里开始取这段程序的指令 |

外设寄存器的 MMIO 地址用于控制硬件。早期代码通过 MMIO 控制存储设备，把读出的数据写进 DRAM。一个 eMMC 分区的磁盘偏移不能直接当作装载或执行地址。

{% asset_img image-20261115234502747-1794757506118-7.png "示意 DRAM 布局，完整 Bootloader、安全保留区、ramdisk、DTB 与内核映像各占独立区域" %}

固件还要考虑解压临时区、已保留的安全内存、DTB 和 ramdisk 的占用范围。ARM64 内核的摆放以映像头和启动协议为准。

</details>

**交接给下一关**的是可以读分区、处理较大映像并做启动决策的环境。现在才进入 Android 特有的一段。

<a id="boot-android"></a>

## 7. Android 的启动决策与映像组装

这一关要回答三个不同的问题。**启动模式**决定进正常系统、recovery 或设备支持的维护路径。**槽位**决定使用 A/B 中哪一组启动映像。**AVB**决定候选映像能否按设备信任策略使用。不同厂商可能交错安排这些操作，例如在选择候选槽位时，同时确认它的验证状态。

### 启动模式和 A/B 槽位

设备可能结合按键、上次重启请求、启动控制元数据、系统更新状态等输入决定模式。Recovery 的目的是运行恢复环境，映像布局随设备变化。Bootloader Fastboot 运行在固件侧。`fastbootd` 运行在用户空间，通常由 recovery 进入。[AOSP Bootloader 概述](https://source.android.com/docs/core/architecture/bootloader) · [AOSP fastbootd](https://source.android.com/docs/core/architecture/bootloader/fastbootd)

在支持 A/B 的设备上，更新可以先准备待尝试的 B 槽，同时保留一个已知可启动的 A 槽。启动控制记录可以包含槽位是否可启动、是否成功、剩余尝试次数等。Bootloader 在试启动前更新对应计数。真正完成启动后，Android 用户空间通过 Boot Control HAL 标记该槽位成功。尝试次数耗尽时，固件可选择仍可启动的另一槽。设备采用 Virtual A/B 时，系统分区更新还可能借助快照，不能据此推断所有分区都完整复制一份。[AOSP A/B 实现](https://source.android.com/docs/core/ota/ab/ab_implement) · [AOSP Virtual A/B](https://source.android.com/docs/core/ota/virtual_ab)

<section class="boot-lab" data-boot-slots aria-label="A/B 启动演练">
  <h3>演练 OTA 后的首次重启</h3>
  <p>教学场景中，A 已成功，B 更新后有两次尝试机会。点击每一次启动，也可以让 B 的验签失败，或模拟 Android 成功后上报。</p>
  <div class="boot-slot-grid">
    <div><strong>槽位 A</strong><span>成功过，可回退</span></div>
    <div><strong>槽位 B</strong><span data-slot-b>待确认，剩 2 次</span></div>
  </div>
  <div class="boot-controls" hidden>
    <label><input type="checkbox" data-slot-invalid> B 的 AVB 验证失败</label>
    <button type="button" data-slot-attempt>尝试启动</button>
    <button type="button" data-slot-success disabled>确认 B 启动成功</button>
    <button type="button" data-slot-reset>重置演练</button>
  </div>
  <p class="boot-result" data-boot-result role="status">当前优先尝试 B。只有进入 Android 并上报成功后，B 才成为已成功的槽位。</p>
</section>

演练把“启动失败未被上报”简化为下一次点击时再次重启。B 验证失败时禁用 B 并回退 A，也是这里选用的示例策略。实际失败路径、状态写入时机和告警由厂商约定。

### 两层信任检查怎样衔接

早期固件认证关注的是**下一段固件代码是否可信**。进入后期 Bootloader 后，Android Verified Boot（AVB）继续验证选定的 Android 映像。它使用由受信任密钥签名的 `vbmeta`，依据其中的描述符查验映像或哈希树。防回滚把映像中声明的回滚索引与受保护的记录对比。有些分区的数据块在后续读取时由内核的 dm-verity 检查。启动链上的阶段因此各自承担了验证工作。[AVB 2.0 设计与设备集成](https://android.googlesource.com/platform/external/avb/+/master/README.md)

{% mermaid %}
flowchart LR
  Root["硬件保护的信任起点"] --> First["认证早期固件"]
  First --> Loader["后期 Bootloader 获得控制权"]
  Loader --> Vbmeta["检查候选槽位的 vbmeta、密钥与回滚索引"]
  Vbmeta --> Boot["检查启动映像及相关元数据"]
  Vbmeta --> Later["提供后续分区完整性验证的信息"]
  Boot --> Kernel["满足策略的内核与启动数据"]
  Later --> Read["内核按配置验证后续数据块"]
{% endmermaid %}

### 把映像拆成内核入口需要的东西

Android Bootloader 按**设备实际使用的启动映像头版本**解析容器，再按构建约定选择、读取或组合下面的内容。像解析应用包一样，先确认格式版本，再用字段找到相应部分。表中的 GKI 指 Android 的通用内核映像（Generic Kernel Image）。[AOSP 启动映像头](https://source.android.com/docs/core/architecture/bootloader/boot-image-header) · [AOSP 通用启动分区](https://source.android.com/docs/core/architecture/partitions/generic-boot)

| 名字 | 在此阶段的角色 |
| --- | --- |
| `boot` | 承载内核。部分旧布局也将通用 ramdisk 放在这里 |
| `init_boot` | 采用这一布局时承载通用 ramdisk，例如以 Android 13 首发的 GKI 设备 |
| `vendor_boot` | 相应 GKI 设备用来提供厂商 ramdisk、DTB 和其他厂商启动数据。新版本可含多段 ramdisk 及选择信息 |
| `dtbo` | 部分设备用来给基准设备树叠加板型差异。常见结果是生成一份最终传给内核的 DTB |
| `recovery` | 有的设备独立存放恢复映像，有的把恢复所需内容放在相应 ramdisk 中 |
| `vbmeta` | AVB 的签名元数据和验证描述符，可链到其他 vbmeta |
| `system`、`vendor`、`userdata` | 留在存储上，由后续内核和用户空间按设备配置挂载或访问 |

**内核 Image**是一段将要执行的程序。**DTB**（编译后的设备树）描述板上硬件和启动信息。**ramdisk / initramfs** 提供最初运行的软件与文件，Android 的第一阶段 `init` 可由此开始。Bootloader 可以用设备树 `/chosen` 提供内核命令行和 ramdisk 位置。支持 Bootconfig 的 Android 构建还可以用它传递相应参数。[Linux 设备树用法](https://docs.kernel.org/devicetree/usage-model.html) · [AOSP Vendor Boot](https://source.android.com/docs/core/architecture/partitions/vendor-boot-partitions) · [AOSP Bootconfig](https://source.android.com/docs/core/architecture/bootloader/implementing-bootconfig)

{% mermaid %}
flowchart LR
  A["选定槽位的 boot"] --> I["内核 Image"]
  B["boot 或 init_boot"] --> R["通用 ramdisk"]
  C["vendor_boot"] --> R
  C --> T["基准 DTB"]
  D["设备支持时的 dtbo"] --> T
  E["槽位、启动原因等参数"] --> H["cmdline / Bootconfig"]
  I --> M["DRAM 中的交接数据"]
  R --> M
  T --> M
  H --> M
{% endmermaid %}

**交接给下一关**的是已经按设备布局找出并放好的映像及参数。固件还要让这些内容在内核开始执行时处于可访问、未被覆盖的一致状态。

<a id="boot-handoff"></a>

## 8. 最后一次交接：跳转到 ARM64 Linux 入口

把内核装进内存，与把控制权交给内核，是先后两件事。进入前，Bootloader 要对照 Linux AArch64 启动协议准备以下条件。表里的 EL1、EL2 是处理器异常级别，MMU 负责地址转换，DMA 让设备直接读写内存。这里采用直接进入内核 Image 的路径，UEFI 可经 EFI stub 汇入内核的早期入口。

| 要交接的条件 | 直接入口的关键约定 |
| --- | --- |
| 内核和 DRAM | 初始化内核要用的 RAM。按 Image 头的 `text_offset`、`image_size` 等要求安放内核；使用压缩的 `Image.gz` 等映像时，由 Bootloader 路径提供解压 |
| DTB 与启动寄存器 | DTB 在可访问的系统 RAM，按协议对齐与限制大小。`x0` 指向其物理地址，`x1–x3` 为零 |
| ramdisk 与保留区 | 如传入 ramdisk，使其位置和相关内存范围满足协议。设备树标记需要保留的内存，避免被 Linux 当成通用可分配内存 |
| CPU 状态 | 主核处于非安全态 EL2 或 EL1，屏蔽中断，MMU 关闭。定时器、系统寄存器与一致性状态按架构条件准备 |
| 缓存与外围设备 | 内核映像所在范围清理到一致点，指令缓存不能留有该范围的陈旧内容。停止可能继续向内存写入的 DMA 设备 |

因此，交接时 `x0` 就像调用入口时传入的第一个参数。区别在于这个参数是一处**物理内存地址**，Bootloader 和内核共享的是事先约定的数据布局与寄存器状态。[Linux AArch64 启动协议](https://docs.kernel.org/arch/arm64/booting.html)

{% mermaid %}
sequenceDiagram
  participant B as Bootloader
  participant M as 系统 RAM
  participant K as 内核入口
  B->>M: 放置 Image、最终 DTB、必要的 ramdisk
  B->>B: 准备寄存器和 CPU 状态，清理缓存、停 DMA
  B->>K: 跳转到 Image 入口，x0 传 DTB 物理地址
  K->>M: 读取启动数据并建立 Linux 早期环境
{% endmermaid %}

<section class="boot-lab" data-boot-handoff aria-label="内核交接校验">
  <h3>模拟四种内核交接故障</h3>
  <p>取消一项，观察它会给内核入口造成什么问题。</p>
  <div class="boot-controls" hidden>
    <label><input type="checkbox" data-handoff-check="dtb" checked> x0 指向有效的 DTB</label>
    <label><input type="checkbox" data-handoff-check="region" checked> 各映像区域互不覆盖</label>
    <label><input type="checkbox" data-handoff-check="mmu" checked> MMU 已关闭</label>
    <label><input type="checkbox" data-handoff-check="dma" checked> 干扰内存的 DMA 已停止</label>
  </div>
  <p class="boot-result" data-boot-result role="status">本演练列出的四项均满足。实际交接还要核对上表其余条件。</p>
</section>

**交接给下一关**的是正在执行 Linux 入口指令的主核。平台上驻留的安全固件可能仍提供运行时服务。

<a id="boot-linux"></a>

## 9. 接棒之后：Linux 和 Android 分别做什么

{% mermaid %}
flowchart LR
  A["Bootloader 跳入 Image"] --> B["head.S 处理早期入口"]
  B --> C["建立早期页表和内核执行环境"]
  C --> D["start_kernel()"]
  D --> E["初始化内核子系统"]
  E --> F["运行 Android 的 /init"]
  F --> G["启动服务和 Android Framework"]
{% endmermaid %}

内核入口汇编保存启动参数，并逐步建立自己的页表与运行环境，然后进入 C 入口 `start_kernel()`。内核初始化达到运行用户空间的条件后，Android 第一阶段 `init` 会按设备配置准备挂载所需的分区，再走到后续的 `init` 和系统服务。应用开发者熟悉的进程、日志与 Framework，此时才逐步出现。可以沿同系列的 `Android启动专题：start_kernel.md` 继续跟 `head.S` 与 `start_kernel()`。[AOSP init 源码说明](https://android.googlesource.com/platform/system/core/+/main/init/README.md)

### 用最后一个可靠的观察定位问题

| 你观察到的事 | 优先核对的交接 |
| --- | --- |
| 完全无早期日志 | 电源、初始时钟、复位和启动入口。串口可能尚未配置，单凭沉默无法定位 |
| 看到早期固件日志，停在 DDR 初始化 | 早期固件已执行，优先核对板型、内存参数、供电和训练结果 |
| 看到 Bootloader 菜单或 AVB 错误 | 已进入某条后期固件路径，检查启动模式、槽位、映像头或验证状态 |
| 固件说已跳转，仍没有内核日志 | 检查 ARM64 入口条件、映像位置、DTB、缓存或控制台设置 |
| 已有 kernel panic 或 first-stage init 日志 | 内核已获得控制权，故障范围转到内核或第一阶段用户空间 |

<details>
<summary>自测 · DDR 训练失败时，BootROM 为什么仍可能打印日志？</summary>

ROM 可以提供指令，早期 SRAM 可以放栈与临时数据。只要对应控制器和串口已经准备好，早期固件就可以输出日志。完整映像是否能进入 DRAM，是下一关的条件。

</details>

<details>
<summary>自测 · 看到 B 槽的内核开始打印，能判断这次 OTA 已经成功吗？</summary>

日志说明控制权已交给那个内核。槽位成功还需要系统达到设备要求的启动条件，并由用户空间把成功状态写回启动控制记录。

</details>

<script src="/js/android-bootloader.js" defer></script>
