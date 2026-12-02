(() => {
  'use strict';

  const timeline = document.querySelector('[data-boot-timeline]');
  if (timeline) {
    const list = timeline.querySelector('ol');
    const phases = [...list.children];
    const navigation = document.createElement('div');
    const actions = document.createElement('div');
    const previous = document.createElement('button');
    const next = document.createElement('button');
    const position = document.createElement('span');
    let current = 0;

    navigation.className = 'boot-phase-nav';
    navigation.setAttribute('role', 'group');
    navigation.setAttribute('aria-label', '查看启动阶段');
    actions.className = 'boot-phase-actions';
    position.setAttribute('role', 'status');
    previous.type = next.type = 'button';
    previous.textContent = '上一阶段';
    next.textContent = '下一阶段';

    const buttons = phases.map((phase, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      phase.id = `boot-phase-${index + 1}`;
      button.textContent = `${index + 1} · ${phase.dataset.label}`;
      button.setAttribute('aria-controls', phase.id);
      button.addEventListener('click', () => showPhase(index));
      navigation.append(button);
      return button;
    });

    function showPhase(index) {
      current = index;
      phases.forEach((phase, phaseIndex) => {
        const selected = phaseIndex === index;
        phase.hidden = !selected;
        if (selected) buttons[phaseIndex].setAttribute('aria-current', 'step');
        else buttons[phaseIndex].removeAttribute('aria-current');
      });
      previous.disabled = index === 0;
      next.disabled = index === phases.length - 1;
      position.textContent = `第 ${index + 1} / ${phases.length} 阶段 · ${phases[index].dataset.label}`;
    }

    previous.addEventListener('click', () => showPhase(current - 1));
    next.addEventListener('click', () => showPhase(current + 1));
    actions.append(previous, position, next);
    list.before(navigation);
    list.after(actions);
    timeline.classList.add('boot-timeline-active');
    showPhase(0);
  }

  const power = document.querySelector('[data-boot-power]');
  if (power) {
    const controls = power.querySelector('.boot-controls');
    const inputs = [...power.querySelectorAll('[data-power-input]')];
    const result = power.querySelector('[data-boot-result]');

    function checkPower() {
      const missing = inputs.filter(input => !input.checked).map(input => input.dataset.powerInput);
      result.dataset.state = missing.length ? 'blocked' : 'ready';
      result.textContent = missing.length
        ? `启动核还不能取指。待满足的条件包括 ${missing.join('、')}。`
        : '三个条件均满足。启动核可以退出复位并取指。';
    }

    controls.addEventListener('change', checkPower);
    controls.hidden = false;
    checkPower();
  }

  const memory = document.querySelector('[data-boot-memory]');
  if (memory) {
    const picker = memory.querySelector('[data-memory-phase]');
    const regions = [...memory.querySelectorAll('[data-memory-region]')];
    const result = memory.querySelector('[data-boot-result]');
    const stages = {
      rom: {
        rom: '正在提供 BootROM 指令',
        sram: '早期栈、映像头与临时缓冲区',
        dram: '尚不能作为运行内存',
        storage: '保存早期固件与 Android 映像',
        active: ['rom', 'sram'],
        pending: ['dram'],
        summary: '此刻 CPU 从 ROM 取指，使用已可访问的片上 RAM 存储工作数据。'
      },
      early: {
        rom: '仍保持固化的初始固件',
        sram: '当前指令、栈与 DDR 初始化代码',
        dram: '控制器、PHY 和颗粒正在配置与训练',
        storage: '后期 Bootloader 还保存在这里',
        active: ['sram', 'dram'],
        pending: [],
        summary: '以 SPL 路径为例，启动核已经跳到 SRAM 里的小固件，先让 DRAM 可用。'
      },
      dram: {
        rom: '保留着最初的固件',
        sram: '早期栈和缓冲区陆续完成任务',
        dram: '容纳后期固件、栈和后续装载区',
        storage: '后期固件和 Android 映像的来源',
        active: ['dram', 'storage'],
        pending: [],
        summary: 'DRAM 可以读写。早期固件开始读入更大的映像，随后把执行权转交给后期固件。'
      },
      kernel: {
        rom: '保留着最初的固件',
        sram: '是否继续使用取决于平台',
        dram: 'Linux Image、DTB、ramdisk 与保留区',
        storage: '系统分区与用户数据仍保存在这里',
        active: ['dram'],
        pending: [],
        summary: 'CPU 正在执行 DRAM 中的 Linux 入口，x0 指定同在 DRAM 中的 DTB。'
      }
    };

    function showMemory() {
      const stage = stages[picker.value];
      for (const region of regions) {
        const name = region.dataset.memoryRegion;
        region.textContent = stage[name];
        region.parentElement.dataset.state = stage.active.includes(name) ? 'active'
          : stage.pending.includes(name) ? 'blocked' : 'idle';
      }
      result.textContent = stage.summary;
    }

    picker.addEventListener('change', showMemory);
    picker.parentElement.hidden = false;
    showMemory();
  }

  const slots = document.querySelector('[data-boot-slots]');
  if (slots) {
    const invalid = slots.querySelector('[data-slot-invalid]');
    const attempt = slots.querySelector('[data-slot-attempt]');
    const confirm = slots.querySelector('[data-slot-success]');
    const reset = slots.querySelector('[data-slot-reset]');
    const slotB = slots.querySelector('[data-slot-b]');
    const result = slots.querySelector('[data-boot-result]');
    const initialTries = 2;
    let remaining = initialTries;
    let pendingSuccess = false;
    let successful = false;
    let available = true;

    function renderSlot(message, outcome) {
      slotB.textContent = !available ? '已标记不可启动' : successful ? '已确认成功' :
        `${pendingSuccess ? '已交给内核，尚待确认' : '待确认'}，剩 ${remaining} 次`;
      slotB.parentElement.dataset.state = !available ? 'blocked' : successful ? 'ready' : 'idle';
      confirm.disabled = !pendingSuccess;
      result.dataset.state = outcome;
      result.textContent = message;
    }

    attempt.addEventListener('click', () => {
      pendingSuccess = false;
      if (!available || (!successful && remaining === 0)) {
        available = false;
        renderSlot('B 已不可尝试。固件选择仍可启动的 A 槽。', 'blocked');
      } else if (invalid.checked) {
        available = false;
        successful = false;
        renderSlot('B 的 AVB 验证失败。本演练标记 B 不可启动，并选择 A 槽。', 'blocked');
      } else if (successful) {
        renderSlot('B 已标记成功，验证通过后继续启动 B。', 'ready');
      } else {
        remaining -= 1;
        pendingSuccess = true;
        const nextBoot = remaining ? `还剩 ${remaining} 次试启动。` : '若未上报成功，下次重启将回退 A。';
        renderSlot(`B 验证通过，固件记下本次尝试并跳到 B 的内核。${nextBoot}`, 'ready');
      }
    });

    confirm.addEventListener('click', () => {
      if (!pendingSuccess) return;
      successful = true;
      pendingSuccess = false;
      renderSlot('Android 用户空间上报成功，B 被标记为已成功的槽位。', 'ready');
    });

    reset.addEventListener('click', () => {
      remaining = initialTries;
      pendingSuccess = false;
      successful = false;
      available = true;
      invalid.checked = false;
      renderSlot('已回到更新后的首次重启，优先尝试 B。', 'idle');
    });

    slots.querySelector('.boot-controls').hidden = false;
  }

  const handoff = document.querySelector('[data-boot-handoff]');
  if (handoff) {
    const controls = handoff.querySelector('.boot-controls');
    const inputs = [...handoff.querySelectorAll('[data-handoff-check]')];
    const result = handoff.querySelector('[data-boot-result]');
    const outcomes = {
      dtb: 'DTB 地址无效，内核可能读不到硬件描述与启动参数。',
      region: '装载区域重叠时，写入某个映像可能覆盖另一个映像或保留区。',
      mmu: 'MMU 仍开启时，入口收到不符合协议的地址转换状态。',
      dma: 'DMA 仍在运行时，设备可能改写已经准备好的内存。'
    };

    function checkHandoff() {
      const failures = inputs.filter(input => !input.checked).map(input => outcomes[input.dataset.handoffCheck]);
      result.dataset.state = failures.length ? 'blocked' : 'ready';
      result.textContent = failures.length ? failures.join(' ') : '本演练列出的四项均满足。实际交接还要核对上表其余条件。';
    }

    controls.addEventListener('change', checkHandoff);
    controls.hidden = false;
    checkHandoff();
  }
})();
