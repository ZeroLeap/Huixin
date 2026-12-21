/* 彗心 v05 · 桌面壳标题栏、托盘状态同步与关闭确认（配合 desktop/main.cjs）：
   Windows 顶栏兼作窗口标题栏，右侧留出窗口控件位置。
   macOS 使用系统标题栏和菜单栏，工作台内仅保留动态插件菜单。 */
(function () {
  'use strict';
  const D = window.mhDesktop;
  if (!D) return;
  const MH = window.MH;
  const root = document.documentElement;
  const isMac = D.platform === 'darwin';
  const isPackaged = D.isPackaged === true;
  if (!isMac) root.classList.add('is-desktop');

  const cmd = (name) => () => D.cmd(name);
  // 桌面菜单专用 24x24 精细矢量图标（与 MH.icon 完全一致的 1.8 描边圆角规范，确保所有菜单项左缘像素级对齐）
  const DK_ICONS = {
    redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/>',
    cut: '<circle cx="6.5" cy="6.5" r="2.5"/><circle cx="6.5" cy="17.5" r="2.5"/><path d="M8.6 8.6L19.5 19.5M14.5 14.5l5-5M8.6 15.4l3.5-3.5"/>',
    paste: '<rect x="5" y="5.5" width="14" height="15" rx="2.2"/><path d="M9 5.5v-1a1.5 1.5 0 011.5-1.5h3A1.5 1.5 0 0115 4.5v1a1.2 1.2 0 01-1.2 1.2h-3.6A1.2 1.2 0 019 5.5z"/><path d="M9 12h6M9 15.5h4"/>',
    'select-all': '<path d="M4.5 8V6.5a2 2 0 012-2H8M16 4.5h1.5a2 2 0 012 2V8M19.5 16v1.5a2 2 0 01-2 2H16M8 19.5H6.5a2 2 0 01-2-2V16"/><rect x="8.5" y="8.5" width="7" height="7" rx="1.4"/>',
    'tray-down': '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M12 8.2v5.6M9.5 11.4L12 13.9l2.5-2.5M7.2 16.8h9.6"/>',
    'close-window': '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 9.5l5 5M14.5 9.5l-5 5"/>',
    'zoom-in': '<circle cx="10.8" cy="10.8" r="6.5"/><path d="M15.8 15.8L20.5 20.5M10.8 8.1v5.4M8.1 10.8h5.4"/>',
    'zoom-out': '<circle cx="10.8" cy="10.8" r="6.5"/><path d="M15.8 15.8L20.5 20.5M8.1 10.8h5.4"/>',
    'zoom-reset': '<path d="M4.5 8.5V6.5a2 2 0 012-2h2M15.5 4.5h2a2 2 0 012 2v2M19.5 15.5v2a2 2 0 01-2 2h-2M8.5 19.5h-2a2 2 0 01-2-2v-2"/><circle cx="12" cy="12" r="2.2"/>',
    keyboard: '<rect x="3" y="6" width="18" height="12" rx="2.4"/><path d="M6.5 10h1.6M11.2 10h1.6M15.9 10h1.6M8.2 14h7.6"/>',
    devtools: '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 6l-3 12"/>',
    calculator: '<rect x="5" y="3" width="14" height="18" rx="2.4"/><path d="M8.5 7h7M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01M8.5 15h.01M12 15h.01M15.5 15h.01M8.5 18h4M15.5 18h.01"/>',
    activity: '<path d="M3 12h4l2.5-6.5L14 18l2.5-6H21"/>',
    puzzle: '<path d="M10.5 4.5a2 2 0 113 0V7h3a2 2 0 012 2v3h-1.5a2 2 0 100 4H18.5v2a2 2 0 01-2 2H13v-1.5a2 2 0 10-4 0V20H6.5a2 2 0 01-2-2v-3H6a2 2 0 100-4H4.5V9a2 2 0 012-2H9V4.5"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 010 18M12 3a14 14 0 000 18"/>'
  };
  const dkIcon = (name) => (DK_ICONS[name]
    ? '<svg class="ic dk-mi-ic" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + DK_ICONS[name] + '</svg>'
    : MH.icon(name, 'dk-mi-ic'));

  // 原生菜单和工作台菜单共用同一组动作。桌面消息不能调用任意 MH.actions 或窗口命令。
  const appAction = (name) => () => {
    if (typeof MH.actions?.[name] === 'function') MH.actions[name]();
  };
  const menuActions = {
    'new-task': appAction('new-task'),
    'new-project': appAction('new-project'),
    'toggle-sidebar': appAction('toggle-sidebar'),
    settings: () => MH.go('#/settings/general'),
    palette: () => MH.palette.open(),
    shortcuts: () => MH.go('#/settings/shortcuts'),
    environment: () => MH.go('#/settings/environment'),
    about: () => MH.go('#/settings/about'),
    'theme-light': () => MH.setTheme('light'),
    'theme-dark': () => MH.setTheme('dark'),
    'theme-system': () => MH.setTheme('system')
  };
  const MENUS = {
    file: { title: '文件', items: () => [
      { id: 'new-task', title: '新对话', icon: dkIcon('compose'), kbd: ['Ctrl', 'N'], run: menuActions['new-task'] },
      { id: 'new-project', title: '新建项目…', icon: dkIcon('folder-plus'), run: menuActions['new-project'] },
      { type: 'sep' },
      { id: 'settings', title: '设置', icon: dkIcon('gear'), kbd: ['Ctrl', ','], run: menuActions.settings },
      { type: 'sep' },
      { id: 'tray', title: '最小化到托盘', icon: dkIcon('tray-down'), run: cmd('hideToTray') },
      { id: 'close', title: '关闭窗口', icon: dkIcon('close-window'), kbd: ['Alt', 'F4'], run: cmd('close') },
      { id: 'quit', title: isPackaged ? '退出桌面端' : '完全退出彗心', icon: dkIcon('power'), run: cmd('quit') }
    ] },
    edit: { title: '编辑', items: () => [
      { id: 'undo', title: '撤销', icon: dkIcon('undo'), kbd: ['Ctrl', 'Z'], run: cmd('undo') },
      { id: 'redo', title: '重做', icon: dkIcon('redo'), kbd: ['Ctrl', 'Y'], run: cmd('redo') },
      { type: 'sep' },
      { id: 'cut', title: '剪切', icon: dkIcon('cut'), kbd: ['Ctrl', 'X'], run: cmd('cut') },
      { id: 'copy', title: '复制', icon: dkIcon('copy'), kbd: ['Ctrl', 'C'], run: cmd('copy') },
      { id: 'paste', title: '粘贴', icon: dkIcon('paste'), kbd: ['Ctrl', 'V'], run: cmd('paste') },
      { id: 'all', title: '全选', icon: dkIcon('select-all'), kbd: ['Ctrl', 'A'], run: cmd('selectAll') },
      { type: 'sep' },
      { id: 'find', title: '搜索对话与命令', icon: dkIcon('search'), kbd: ['Ctrl', 'K'], run: menuActions.palette }
    ] },
    view: { title: '视图', items: () => {
      const t = MH.state.theme;
      return [
        { id: 'sidebar', title: '显示或隐藏侧栏', icon: dkIcon('sidebar'), kbd: ['Ctrl', 'B'], run: menuActions['toggle-sidebar'] },
        { type: 'sep' },
        { id: 'light', title: '浅色模式', icon: dkIcon('sun'), checked: t === 'light', run: menuActions['theme-light'] },
        { id: 'dark', title: '深色模式', icon: dkIcon('moon'), checked: t === 'dark', run: menuActions['theme-dark'] },
        { id: 'system', title: '跟随系统', icon: dkIcon('monitor'), checked: t === 'system', run: menuActions['theme-system'] },
        { type: 'sep' },
        { id: 'zin', title: '放大界面', icon: dkIcon('zoom-in'), kbd: ['Ctrl', '='], run: cmd('zoomIn') },
        { id: 'zout', title: '缩小界面', icon: dkIcon('zoom-out'), kbd: ['Ctrl', '-'], run: cmd('zoomOut') },
        { id: 'z0', title: '实际大小', icon: dkIcon('zoom-reset'), kbd: ['Ctrl', '0'], run: cmd('zoomReset') },
        { id: 'full', title: '切换全屏', icon: dkIcon('expand'), kbd: ['F11'], run: cmd('fullscreen') },
        { type: 'sep' },
        { id: 'reload', title: '重新载入界面', icon: dkIcon('refresh'), kbd: ['Ctrl', 'R'], run: cmd('reload') },
        { id: 'dev', title: '开发者工具', icon: dkIcon('devtools'), kbd: ['Ctrl', 'Shift', 'I'], run: cmd('devtools') }
      ];
    } },
    extensions: { title: '拓展插件', items: () => (MH.extensions && typeof MH.extensions.getMenuItems === 'function'
      ? MH.extensions.getMenuItems(dkIcon)
      : [{ id: 'ext-unready', title: '拓展插件初始化中…', icon: dkIcon('puzzle') }]) },
    help: { title: '帮助', items: () => [
      { id: 'keys', title: '键盘快捷键', icon: dkIcon('keyboard'), run: menuActions.shortcuts },
      { id: 'palette', title: '命令面板', icon: dkIcon('search'), kbd: ['Ctrl', 'K'], run: menuActions.palette },
      { id: 'env', title: '运行环境与诊断', icon: dkIcon('terminal'), run: menuActions.environment },
      { type: 'sep' },
      { id: 'reload-hard', title: '强制刷新界面', icon: dkIcon('refresh'), kbd: ['Ctrl', 'Shift', 'R'], run: cmd('reloadHard') },
      { type: 'sep' },
      { id: 'about', title: '关于彗心', icon: dkIcon('info'), run: menuActions.about }
    ] }
  };

  function menuBar() {
    const nav = document.querySelector('.chrome-nav');
    if (!nav || nav.querySelector('.dk-menus')) return;
    const bar = document.createElement('div');
    bar.className = 'dk-menus';
    bar.setAttribute('role', 'menubar');
    const visibleMenus = isMac ? ['extensions'] : Object.keys(MENUS);
    bar.innerHTML = visibleMenus.map((k) => '<button class="dk-menu" type="button" role="menuitem" aria-haspopup="menu" aria-expanded="false" data-dk="' + k + '">' + MENUS[k].title + '</button>').join('');
    nav.appendChild(bar);
    let hoverOpenedBtn = null;
    let hoverOpenedAt = 0;
    const stepBar = (cur, dir) => {
      const btns = Array.from(bar.querySelectorAll('[data-dk]'));
      const idx = btns.indexOf(cur);
      if (idx < 0 || btns.length < 2) return null;
      return btns[(idx + dir + btns.length) % btns.length];
    };
    bar.addEventListener('click', (e) => {
      const b = e.target.closest('[data-dk]');
      if (!b) return;
      // 鼠标从相邻菜单项滑过来时 pointerover 已立即切换打开；紧接着落下的 click 不应把刚切换开的菜单立刻关掉
      if (hoverOpenedBtn === b && Date.now() - hoverOpenedAt < 450 && MH.menu.isOpen() && MH.menu.anchor() === b) {
        hoverOpenedBtn = null;
        const activeItem = document.querySelector('.menu.dk-pop:not(.is-leaving) .menu-item.is-active, .menu.dk-pop:not(.is-leaving) .menu-item');
        if (activeItem) activeItem.focus({ preventScroll: true });
        return;
      }
      hoverOpenedBtn = null;
      open(b);
    });
    bar.addEventListener('keydown', (e) => {
      const b = e.target.closest('[data-dk]');
      if (!b) return;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const next = stepBar(b, e.key === 'ArrowRight' ? 1 : -1);
        if (!next) return;
        e.preventDefault();
        if (MH.menu.isOpen() && MH.menu.anchor() && MH.menu.anchor().closest && MH.menu.anchor().closest('.dk-menus')) {
          open(next);
        } else {
          next.focus();
        }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        open(b);
      }
    });
    // 已经打开一个菜单时，鼠标移到相邻的菜单名上直接切换，和系统菜单栏一样
    bar.addEventListener('pointerover', (e) => {
      const b = e.target.closest('[data-dk]');
      const a = MH.menu.isOpen() && MH.menu.anchor();
      if (b && a && a !== b && a.closest && a.closest('.dk-menus')) {
        hoverOpenedBtn = b;
        hoverOpenedAt = Date.now();
        open(b);
      }
    });
  }
  function open(b) {
    const m = MENUS[b.dataset.dk];
    const items = m.items();
    MH.menu.open(b, {
      items, width: b.dataset.dk === 'extensions' ? 316 : 258, gap: 5, className: 'mh-compact dk-pop', label: m.title, reopen: MH.menu.anchor() !== b,
      onOpen: (menuEl) => {
        menuEl.addEventListener('keydown', (e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          const bar = b.closest && b.closest('.dk-menus');
          if (!bar) return;
          const btns = Array.from(bar.querySelectorAll('[data-dk]'));
          const idx = btns.indexOf(b);
          if (idx < 0 || btns.length < 2) return;
          e.preventDefault();
          e.stopPropagation();
          const next = btns[(idx + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length];
          if (next) open(next);
        });
      },
      onSelect: (it) => { if (it.run) setTimeout(it.run, 0); }
    });
  }

  // 托盘任务状态同步（同帧合批 + 变更去重，避免多会话高频推送反复跨 IPC）
  let lastTrayRunning = -1, lastTrayWaiting = -1, traySyncQueued = false;
  function flushTrayStatus() {
    traySyncQueued = false;
    if (typeof D.setTrayStatus !== 'function' || !MH.model || !MH.model.ready) return;
    const M = MH.model;
    const tasks = M.tasks || [];
    let running = 0;
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      if (t && (t.status === 'running' || t.status === 'starting' || t.status === 'stopping')) running++;
    }
    const sessions = M.sessions || [];
    let waiting = 0;
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i];
      if (!s || s.archived) continue;
      const st = typeof M.sessionStatus === 'function' ? M.sessionStatus(s) : null;
      if (st && st.key === 'waiting') waiting++;
    }
    if (running === lastTrayRunning && waiting === lastTrayWaiting) return;
    lastTrayRunning = running;
    lastTrayWaiting = waiting;
    D.setTrayStatus({ running, waiting });
  }
  function syncTrayStatus() {
    if (MH.embed) return;
    if (traySyncQueued) return;
    if (typeof MH.typingActive === 'function' && MH.typingActive() && typeof MH.afterTyping === 'function') {
      traySyncQueued = true;
      MH.afterTyping(() => { traySyncQueued = false; syncTrayStatus(); });
      return;
    }
    traySyncQueued = true;
    Promise.resolve().then(flushTrayStatus);
  }
  MH.on('model:ready', syncTrayStatus);
  MH.on('tasks', syncTrayStatus);
  MH.on('sessions', syncTrayStatus);

  // Windows 托盘和 macOS 系统菜单
  if (typeof D.onAction === 'function') {
    D.onAction((action) => {
      if (!isMac && action !== 'new-task') return;
      if (typeof action === 'string' && Object.hasOwn(menuActions, action)) menuActions[action]();
    });
  }

  // 独立版退出桌面端时，后台服务只在空闲时关闭。
  let closeDialogOpen = false;
  if (typeof D.onClosePrompt === 'function') {
    D.onClosePrompt(() => {
      if (typeof D.ackClosePrompt === 'function') D.ackClosePrompt();
      if (closeDialogOpen) return;
      closeDialogOpen = true;
      const M = MH.model;
      const busyStates = ['running', 'starting', 'stopping'];
      if (isPackaged) busyStates.push('queued');
      const busyCount = M && Array.isArray(M.tasks)
        ? M.tasks.filter((t) => t && busyStates.includes(t.status)).length
        : 0;
      let replied = false;
      const reply = (payload) => {
        if (replied) return;
        replied = true;
        if (typeof D.respondClosePrompt === 'function') D.respondClosePrompt(payload);
      };
      let warnHtml = '';
      if (busyCount > 0) {
        const message = isPackaged
          ? ' 个任务正在执行或排队。退出桌面端后，这些任务会继续在后台运行。'
          : ' 个任务正在后台执行。建议最小化到系统托盘，任务会继续完成，随时可从右下角托盘图标恢复窗口。';
        warnHtml = '<div class="dk-close-warn" role="status">' + MH.icon('alert-circle', 'ic-sm') +
          '<span>当前有 <b>' + busyCount + '</b>' + message + '</span></div>';
        if (!isPackaged) {
          warnHtml += '<label class="dk-close-opt dk-close-stop"><input type="checkbox" data-stop-backend><span>完全退出时同时停止本机后台服务并结束当前任务</span></label>';
        }
      }
      MH.modal({
        title: '关闭彗心窗口',
        desc: isPackaged
          ? '可将彗心最小化到系统托盘，也可退出桌面端。退出时仅关闭空闲的后台服务。'
          : '选择将彗心最小化到系统托盘在后台继续运行，或完全退出应用。',
        width: 460,
        className: 'dk-close-modal',
        body: warnHtml +
          '<label class="dk-close-opt"><input type="checkbox" data-remember><span>记住我的选择（之后可在「设置 → 通用」或托盘菜单中修改）</span></label>',
        foot: '<button class="btn btn-plain" type="button" data-close>取消</button>' +
          '<button class="btn btn-secondary dk-btn-quit" type="button" data-quit>' + (isPackaged ? '退出桌面端' : '完全退出') + '</button>' +
          '<button class="btn btn-primary" type="button" data-tray>后台运行</button>',
        onClose: () => {
          closeDialogOpen = false;
          reply({ action: 'cancel' });
        },
        onMount: (dlg, close) => {
          const rememberEl = dlg.querySelector('[data-remember]');
          const stopEl = dlg.querySelector('[data-stop-backend]');
          const trayBtn = dlg.querySelector('[data-tray]');
          const quitBtn = dlg.querySelector('[data-quit]');
          trayBtn.addEventListener('click', () => {
            reply({ action: 'tray', remember: Boolean(rememberEl && rememberEl.checked) });
            close();
          });
          quitBtn.addEventListener('click', () => {
            const stopBackend = !isPackaged && busyCount > 0
              ? (stopEl && stopEl.checked ? 'force' : 'none')
              : 'if-idle';
            reply({ action: 'quit', remember: Boolean(rememberEl && rememberEl.checked), stopBackend });
            close();
          });
          trayBtn.focus();
        }
      });
    });
  }

  // 标题栏按钮配色与高度精确同步当前主题/质感/密度及所有弹窗遮罩，避免深浅色切换或打开弹窗/命令面板时右上角出现色块断层
  function parseCssRgba(val) {
    const s = String(val || '').trim();
    const h = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(s);
    if (h) return { r: parseInt(h[1], 16), g: parseInt(h[2], 16), b: parseInt(h[3], 16), a: 1 };
    const m = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(s);
    if (m) {
      const a = m[4] === undefined ? 1 : Number(m[4]);
      return { r: Number(m[1]) || 0, g: Number(m[2]) || 0, b: Number(m[3]) || 0, a: Math.max(0, Math.min(1, Number.isFinite(a) ? a : 1)) };
    }
    const m4 = /^rgba?\(\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+%?))?\s*\)$/i.exec(s);
    if (m4) {
      const rawA = m4[4];
      const a = rawA === undefined ? 1 : (rawA.endsWith('%') ? parseFloat(rawA) / 100 : parseFloat(rawA));
      return { r: Number(m4[1]) || 0, g: Number(m4[2]) || 0, b: Number(m4[3]) || 0, a: Math.max(0, Math.min(1, Number.isFinite(a) ? a : 1)) };
    }
    return null;
  }
  function rgbToHex(c) {
    const toHex = (n) => Math.max(0, Math.min(255, Math.round(Number(n) || 0))).toString(16).padStart(2, '0');
    return '#' + toHex(c.r) + toHex(c.g) + toHex(c.b);
  }
  function blendOver(baseRgb, fgRgba) {
    if (!fgRgba || fgRgba.a <= 0) return baseRgb;
    if (fgRgba.a >= 0.999) return { r: fgRgba.r, g: fgRgba.g, b: fgRgba.b };
    const a = fgRgba.a;
    return {
      r: fgRgba.r * a + baseRgb.r * (1 - a),
      g: fgRgba.g * a + baseRgb.g * (1 - a),
      b: fgRgba.b * a + baseRgb.b * (1 - a),
    };
  }
  function isDarkRgb(c) {
    return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255 < 0.45;
  }
  function cssColorToHex(val) {
    const parsed = parseCssRgba(val);
    if (!parsed || parsed.a < 0.99) return null;
    return rgbToHex(parsed);
  }
  let lastOverlaySig = '';
  let overlayRaf = 0;
  const overlayOverrides = [];
  function sendOverlay(force) {
    const dark = root.dataset.theme === 'dark';
    const themePref = (MH.state && MH.state.theme === 'system')
      ? 'system'
      : (dark ? 'dark' : 'light');
    const chromeEl = document.getElementById('chrome');
    let color = dark ? '#0b0b0d' : '#dedfe3';
    let height = root.dataset.density === 'compact' ? 40 : 44;
    if (chromeEl && typeof window.getComputedStyle === 'function') {
      const cs = window.getComputedStyle(chromeEl);
      const parsed = cssColorToHex(cs.backgroundColor);
      if (parsed) color = parsed;
      else {
        const chromeRgba = parseCssRgba(cs.backgroundColor);
        const bodyBg = document.body ? cssColorToHex(window.getComputedStyle(document.body).backgroundColor) : null;
        const baseRgb = parseCssRgba(bodyBg || color);
        if (chromeRgba && baseRgb) color = rgbToHex(blendOver(baseRgb, chromeRgba));
      }
      const rectH = chromeEl.getBoundingClientRect ? Math.round(chromeEl.getBoundingClientRect().height) : 0;
      const cssH = Math.round(parseFloat(cs.height) || 0);
      const measured = rectH || cssH;
      if (measured >= 28 && measured <= 64) height = measured;
    }
    // 清理已从 DOM 移除的幽灵遮罩记录，防止意外跳过 pop 时标题栏一直停留在变暗色
    for (let i = overlayOverrides.length - 1; i >= 0; i--) {
      const ov = overlayOverrides[i];
      if (ov && ov.backdropEl && ov.backdropEl.isConnected === false) overlayOverrides.splice(i, 1);
    }
    if (overlayOverrides.length) {
      let layerRgb = parseCssRgba(color) || { r: 222, g: 223, b: 227 };
      let ovHeight = height;
      let explicitDark = null;
      let explicitSymbol = null;
      for (let i = 0; i < overlayOverrides.length; i++) {
        const ov = overlayOverrides[i];
        if (!ov) continue;
        if (Number.isFinite(Number(ov.height)) && Number(ov.height) >= 28 && Number(ov.height) <= 64) {
          ovHeight = Math.round(Number(ov.height));
        }
        if (typeof ov.color === 'string' && /^#[0-9a-f]{6}$/i.test(ov.color)) {
          layerRgb = parseCssRgba(ov.color) || layerRgb;
          explicitDark = typeof ov.dark === 'boolean' ? ov.dark : null;
          explicitSymbol = typeof ov.symbolColor === 'string' && /^#[0-9a-f]{6}$/i.test(ov.symbolColor)
            ? ov.symbolColor.toLowerCase() : null;
          continue;
        }
        let scrimRgba = null;
        if (ov.backdropEl && typeof window.getComputedStyle === 'function') {
          scrimRgba = parseCssRgba(window.getComputedStyle(ov.backdropEl).backgroundColor);
        }
        if (!scrimRgba && typeof ov.scrim === 'string') scrimRgba = parseCssRgba(ov.scrim);
        if (scrimRgba) {
          layerRgb = blendOver(layerRgb, scrimRgba);
          explicitDark = typeof ov.dark === 'boolean' ? ov.dark : null;
          explicitSymbol = typeof ov.symbolColor === 'string' && /^#[0-9a-f]{6}$/i.test(ov.symbolColor)
            ? ov.symbolColor.toLowerCase() : null;
        }
      }
      const ovColor = rgbToHex(layerRgb);
      const ovDark = explicitDark !== null ? explicitDark : isDarkRgb(layerRgb);
      const ovSymbol = explicitSymbol || (ovDark ? '#e4e4e8' : '#1c1d20');
      const sig = ['transient', ovDark, ovColor, ovSymbol, ovHeight].join('|');
      if (!force && sig === lastOverlaySig) return;
      lastOverlaySig = sig;
      if (typeof D.setOverlay === 'function') {
        D.setOverlay({ transient: true, dark: ovDark, color: ovColor, symbolColor: ovSymbol, height: ovHeight });
      } else if (typeof D.setDark === 'function') {
        D.setDark(ovDark);
      }
      return;
    }
    const symbolColor = dark ? '#e4e4e8' : '#1c1d20';
    const sig = [dark, themePref, color, symbolColor, height].join('|');
    if (!force && sig === lastOverlaySig) return;
    lastOverlaySig = sig;
    if (typeof D.setOverlay === 'function') {
      D.setOverlay({ dark, themePref, color, symbolColor, height });
    } else if (typeof D.setDark === 'function') {
      D.setDark(dark);
    }
  }
  function scheduleOverlay(force) {
    if (typeof requestAnimationFrame !== 'function') {
      sendOverlay(Boolean(force));
      return;
    }
    if (overlayRaf) cancelAnimationFrame(overlayRaf);
    overlayRaf = requestAnimationFrame(() => {
      overlayRaf = 0;
      sendOverlay(Boolean(force));
    });
  }
  MH.desktopOverlay = {
    push(id, spec) {
      if (MH.embed) return;
      const key = String(id || 'overlay');
      const idx = overlayOverrides.findIndex((x) => x.id === key);
      if (idx >= 0) overlayOverrides.splice(idx, 1);
      overlayOverrides.push({ id: key, ...(spec || {}) });
      scheduleOverlay(true);
    },
    pop(id) {
      if (MH.embed) return;
      const key = String(id || 'overlay');
      const idx = overlayOverrides.findIndex((x) => x.id === key);
      if (idx >= 0) overlayOverrides.splice(idx, 1);
      scheduleOverlay(true);
    },
  };
  new MutationObserver(() => scheduleOverlay(false)).observe(root, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-surface', 'data-density'],
  });
  MH.on('theme', () => scheduleOverlay(true));
  if (typeof D.onState === 'function') D.onState(() => scheduleOverlay(true));
  window.addEventListener('load', () => scheduleOverlay(true));
  window.addEventListener('focus', () => scheduleOverlay(true));
  sendOverlay(true);
  scheduleOverlay(true);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', menuBar); else menuBar();
  // 快捷按钮会重建标题栏左侧，重建后补回菜单
  MH.on('route', () => setTimeout(menuBar, 0));
  if (typeof D.ready === 'function') {
    const appEl = document.getElementById('app');
    if (appEl && appEl.classList.contains('is-ready')) D.ready();
  }
})();
