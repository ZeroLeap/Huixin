/* 彗心（Huixin）· 通用侧栏扩展宿主 UI：管理右侧栏可停靠的桌面小工具与网页扩展。 */
(function () {
  'use strict';
  const MH = window.MH;
  if (!MH || MH.embed) return;
  const esc = MH.esc || ((s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])));

  const WIDTH_KEY = 'mh-v05-ext-width';
  const MIN_W = 360;
  const MAX_W = 760;
  const DEFAULT_W = 440;
  const MIN_MAIN_STAGE = 460;
  const BROWSER_SHORTCUTS = new Set(['B', 'I', 'T']);

  const EXT_ICONS = {
    calculator: '<rect x="5" y="3" width="14" height="18" rx="2.4"/><path d="M8.5 7h7M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01M8.5 15h.01M12 15h.01M15.5 15h.01M8.5 18h4M15.5 18h.01"/>',
    activity: '<path d="M3 12h4l2.5-6.5L14 18l2.5-6H21"/>',
    puzzle: '<path d="M10.5 4.5a2 2 0 113 0V7h3a2 2 0 012 2v3h-1.5a2 2 0 100 4H18.5v2a2 2 0 01-2 2H13v-1.5a2 2 0 10-4 0V20H6.5a2 2 0 01-2-2v-3H6a2 2 0 100-4H4.5V9a2 2 0 012-2H9V4.5"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 010 18M12 3a14 14 0 000 18"/>',
    plug: '<path d="M9 3v5M15 3v5M7 8h10v3.5a5 5 0 01-10 0V8zM12 16.5V21"/>',
    restart: '<path d="M13 3L4 14h7l-1 7 9-11h-7l1-7z"/>',
    sliders: '<path d="M4 6.5h4.5M12.5 6.5H20M4 12h9.5M17.5 12H20M4 17.5h3.5M11.5 17.5H20"/><circle cx="10.5" cy="6.5" r="2"/><circle cx="15.5" cy="12" r="2"/><circle cx="9.5" cy="17.5" r="2"/>',
    'close-window': '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 9.5l5 5M14.5 9.5l-5 5"/>',
    'arrow-up-right': '<path d="M7.5 16.5l9-9M8.5 7.5h8v8"/>',
    search: '<circle cx="10.8" cy="10.8" r="6.5"/><path d="M15.8 15.8L20.5 20.5"/>',
    folder: '<path d="M3.75 7.25A2.25 2.25 0 016 5h3.17a2 2 0 011.42.59l1.07 1.07a2 2 0 001.42.59H18a2.25 2.25 0 012.25 2.25v7.25A2.25 2.25 0 0118 19H6a2.25 2.25 0 01-2.25-2.25z"/>',
    layers: '<path d="M12 3.5l8.5 4.5-8.5 4.5L3.5 8z"/><path d="M3.5 12.5l8.5 4.5 8.5-4.5M3.5 16.5l8.5 4.5 8.5-4.5"/>',
  };

  function extIcon(name, cls) {
    const c = cls ? 'ic ' + cls : 'ic';
    const body = EXT_ICONS[name];
    if (body) {
      return '<svg class="' + c + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + body + '</svg>';
    }
    return typeof MH.icon === 'function' ? MH.icon(name || 'plug', cls || '') : '';
  }

  function loadSavedWidth() {
    try {
      const n = Math.round(Number(localStorage.getItem(WIDTH_KEY)));
      if (Number.isFinite(n) && n >= MIN_W && n <= MAX_W) return n;
    } catch {}
    return DEFAULT_W;
  }
  function saveWidth(w) {
    try { localStorage.setItem(WIDTH_KEY, String(Math.round(w))); } catch {}
  }

  const S = {
    list: [],
    meta: { bundledDir: '', huixinExtensionsDir: '', antigravityPluginsDir: '', scanDirs: [] },
    loaded: false,
    loading: null,
    open: false,
    activeId: '',
    width: loadSavedWidth(),
    mode: 'dock',
    slot: null,
    pane: null,
    tabsEl: null,
    bodyEl: null,
    frames: new Map(), // id -> { wrap, iframe, loadingEl, src, ready }
  };

  async function apiReq(method, path, body) {
    const opts = {
      method,
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const err = new Error((data && data.error) || ('请求失败 (' + res.status + ')'));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function enabledList() {
    return S.list.filter((x) => x && x.id && x.enabled === true && !x.missing);
  }

  // Only an explicitly declared, unique chord may appear in the menu or run.
  // Leave the browser's bookmark bar, feedback and toolbar shortcuts alone.
  function shortcutOwners(enabled) {
    const owners = new Map();
    for (const ext of enabled) {
      const keys = ext.shortcut;
      if (!Array.isArray(keys) || keys.length !== 3 || keys[0] !== 'Alt' || keys[1] !== 'Shift') continue;
      const letter = keys[2];
      if (typeof letter !== 'string' || !/^[A-Z]$/.test(letter) || BROWSER_SHORTCUTS.has(letter)) continue;
      owners.set(letter, owners.has(letter) ? null : ext);
    }
    return owners;
  }

  function findExt(id) {
    return S.list.find((x) => x && x.id === id) || null;
  }

  async function refresh() {
    if (S.loading) return S.loading;
    S.loading = apiReq('GET', '/api/extensions')
      .then((data) => {
        S.list = Array.isArray(data && data.extensions) ? data.extensions : [];
        S.meta = {
          bundledDir: (data && data.bundledDir) || '',
          huixinExtensionsDir: (data && data.huixinExtensionsDir) || '',
          antigravityPluginsDir: (data && data.antigravityPluginsDir) || '',
          scanDirs: Array.isArray(data && data.scanDirs) ? data.scanDirs : [],
        };
        S.loaded = true;
        const enabled = new Set(enabledList().map(ext => ext.id));
        for (const id of S.frames.keys()) if (!enabled.has(id)) removeFrame(id);
        if (S.activeId && !enabled.has(S.activeId)) {
          S.activeId = '';
          close();
        }
        renderTabs();
        syncMenuIndicator();
        return S.list;
      })
      .catch(() => S.list)
      .finally(() => {
        S.loading = null;
      });
    return S.loading;
  }

  function currentThemeVars() {
    const isDark = document.documentElement.dataset.theme === 'dark';
    const bg = isDark ? '#141418' : '#f4f5f7';
    return {
      isDark,
      cssVariables: {
        '--bg-primary': bg,
        '--vscode-sideBar-background': bg,
        '--vscode-editor-background': bg,
        '--background': bg,
      },
    };
  }

  const EXT_IFRAME_SANDBOX = 'allow-scripts allow-forms allow-downloads allow-popups';

  function pushThemeToIframe(iframe, isSidecar) {
    if (!iframe || !iframe.contentWindow || !isSidecar) return;
    try {
      const { cssVariables } = currentThemeVars();
      // Sandboxed extension iframes intentionally omit `allow-same-origin` (opaque origin),
      // so targetOrigin must be '*' to deliver non-sensitive theme variables.
      iframe.contentWindow.postMessage({ type: 'theme-change', payload: { cssVariables } }, '*');
    } catch {}
  }

  function pushThemeToAll() {
    for (const [id, entry] of S.frames.entries()) {
      const ext = findExt(id);
      pushThemeToIframe(entry.iframe, !ext || ext.kind === 'sidecar');
    }
  }

  function computeLayout() {
    const railW = (document.getElementById('rail') || {}).offsetWidth || 52;
    const sideOpen = document.documentElement.dataset.sidebar !== 'hidden' && window.innerWidth > 960;
    const sideW = sideOpen ? ((document.getElementById('sidebar') || {}).offsetWidth || 264) : 0;
    const room = window.innerWidth - railW - sideW;
    const clamped = Math.max(MIN_W, Math.min(S.width, MAX_W, Math.max(MIN_W, room - 32)));
    const mode = room - clamped >= MIN_MAIN_STAGE ? 'dock' : 'overlay';
    S.mode = mode;
    return { width: clamped, mode };
  }

  function applyLayout(notifyPeers) {
    const appEl = document.getElementById('app');
    if (!appEl) return;
    const { width, mode } = computeLayout();
    appEl.style.setProperty('--ext-w', width + 'px');
    appEl.dataset.ext = S.open ? 'open' : 'closed';
    appEl.dataset.extMode = mode;
    if (S.slot) {
      S.slot.setAttribute('aria-hidden', S.open ? 'false' : 'true');
      S.slot.inert = !S.open;
    }
    syncMenuIndicator();
    if (notifyPeers) {
      try { MH.emit && MH.emit('extensions:layout', { open: S.open, width: S.open && mode === 'dock' ? width : 0, activeId: S.activeId }); } catch {}
      // Let right-hand task panel & native browser view recalculate bounds cleanly
      if (typeof window.dispatchEvent === 'function') {
        try { window.dispatchEvent(new Event('resize')); } catch {}
      }
    }
  }

  function syncMenuIndicator() {
    const btns = document.querySelectorAll('[data-dk="extensions"], [data-ext-menu-btn]');
    btns.forEach((b) => {
      b.classList.toggle('is-ext-active', Boolean(S.open && S.activeId));
    });
  }

  function ensureShellMounted() {
    if (S.pane && S.slot && S.slot.contains(S.pane)) return;
    let slot = document.getElementById('ext-slot');
    if (!slot) {
      const body = document.querySelector('#app > .body');
      if (!body) return;
      slot = document.createElement('div');
      slot.className = 'ext-slot';
      slot.id = 'ext-slot';
      slot.setAttribute('aria-hidden', 'true');
      body.appendChild(slot);
    }
    S.slot = slot;
    slot.innerHTML =
      '<aside class="ext-pane" aria-label="拓展插件面板">' +
        '<div class="ext-resizer" data-ext-resize title="拖动调整拓展插件宽度"></div>' +
        '<header class="ext-head">' +
          '<div class="ext-tabs" role="tablist" aria-label="已启用的拓展插件"></div>' +
          '<div class="ext-head-acts">' +
            '<button class="ext-act-btn" type="button" data-ext-act="reload" title="刷新当前插件界面">' + extIcon('refresh') + '</button>' +
            '<button class="ext-act-btn" type="button" data-ext-act="restart" title="重启当前插件后台服务">' + extIcon('restart') + '</button>' +
            '<button class="ext-act-btn" type="button" data-ext-act="manage" title="管理侧栏扩展">' + extIcon('sliders') + '</button>' +
            '<button class="ext-act-btn" type="button" data-ext-act="close" title="收起拓展插件栏">' + extIcon('x') + '</button>' +
          '</div>' +
        '</header>' +
        '<div class="ext-body"></div>' +
      '</aside>';

    S.pane = slot.querySelector('.ext-pane');
    S.tabsEl = slot.querySelector('.ext-tabs');
    S.bodyEl = slot.querySelector('.ext-body');

    S.tabsEl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ext-tab]');
      if (!btn) return;
      open(btn.dataset.extTab);
    });

    S.pane.querySelector('.ext-head-acts').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ext-act]');
      if (!btn) return;
      const act = btn.dataset.extAct;
      if (act === 'close') close();
      else if (act === 'manage') openManager();
      else if (act === 'reload') reloadActiveFrame();
      else if (act === 'restart') restartActiveExtension();
    });

    // Drag left edge to resize smoothly
    const resizer = S.pane.querySelector('[data-ext-resize]');
    resizer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const appEl = document.getElementById('app');
      const startX = e.clientX;
      const startW = S.slot.getBoundingClientRect().width || S.width;
      resizer.classList.add('is-dragging');
      if (appEl) appEl.classList.add('is-ext-resizing');
      const onMove = (ev) => {
        const nextW = Math.max(MIN_W, Math.min(MAX_W, Math.round(startW + (startX - ev.clientX))));
        S.width = nextW;
        applyLayout(false);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        resizer.classList.remove('is-dragging');
        if (appEl) appEl.classList.remove('is-ext-resizing');
        saveWidth(S.width);
        applyLayout(true);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  function renderTabs() {
    if (!S.tabsEl) return;
    const items = enabledList();
    if (!items.length) {
      S.tabsEl.innerHTML = '<span style="font-size:12px;color:var(--text-3);padding:0 6px;">暂无已启用插件</span>';
      return;
    }
    S.tabsEl.innerHTML = items.map((ext) => {
      const active = ext.id === S.activeId;
      const dotCls = ext.status === 'running' || ext.status === 'ready'
        ? ''
        : ext.status === 'starting'
          ? ' is-starting'
          : ext.status === 'error'
            ? ' is-error'
            : ' is-stopped';
      return '<button class="ext-tab' + (active ? ' is-active' : '') + '" type="button" role="tab" aria-selected="' + active + '" data-ext-tab="' + esc(ext.id) + '" title="' + esc(ext.displayName) + '">' +
        extIcon(ext.icon) +
        '<span>' + esc(ext.shortTitle || ext.displayName) + '</span>' +
        '<span class="ext-tab-dot' + dotCls + '"></span>' +
      '</button>';
    }).join('');
  }

  function removeFrame(id) {
    const entry = S.frames.get(id);
    if (!entry) return;
    try { entry.wrap.remove(); } catch {}
    S.frames.delete(id);
  }

  function mountFrame(ext, forceReload) {
    ensureShellMounted();
    if (!S.bodyEl) return;

    for (const [k, entry] of S.frames.entries()) {
      entry.wrap.classList.toggle('is-active', k === ext.id);
    }

    let entry = S.frames.get(ext.id);
    if (entry && forceReload) {
      removeFrame(ext.id);
      entry = null;
    }

    if (!entry) {
      const wrap = document.createElement('div');
      wrap.className = 'ext-frame-wrap is-active';
      const loadingEl = document.createElement('div');
      loadingEl.className = 'ext-loading';
      loadingEl.innerHTML = '<div class="ext-spinner"></div><div>正在启动「' + esc(ext.displayName) + '」…</div>';
      const iframe = document.createElement('iframe');
      iframe.className = 'ext-iframe';
      iframe.setAttribute('title', ext.displayName);
      // Isolate third-party extensions from parent window.MH / window.mhDesktop / DOM / localStorage
      // by intentionally omitting `allow-same-origin`.
      iframe.setAttribute('sandbox', EXT_IFRAME_SANDBOX);
      if (ext.kind === 'sidecar') {
        iframe.setAttribute('allow', 'clipboard-read; clipboard-write');
      } else {
        iframe.setAttribute('referrerpolicy', 'no-referrer');
      }
      wrap.appendChild(loadingEl);
      wrap.appendChild(iframe);
      S.bodyEl.appendChild(wrap);

      entry = { wrap, iframe, loadingEl, src: '', ready: false };
      S.frames.set(ext.id, entry);

      iframe.addEventListener('load', () => {
        entry.ready = true;
        entry.loadingEl.classList.add('is-hidden');
        pushThemeToIframe(iframe, ext.kind === 'sidecar');
      });
    } else {
      entry.wrap.classList.add('is-active');
      if (entry.ready) {
        entry.loadingEl.classList.add('is-hidden');
        pushThemeToIframe(entry.iframe, ext.kind === 'sidecar');
      }
    }

    const targetUrl = ext.entryUrl || ('/ext/' + encodeURIComponent(ext.id) + '/');
    if (entry.src === targetUrl && entry.ready) return;

    const loadNow = () => {
      if (S.frames.get(ext.id) !== entry) return;
      entry.src = targetUrl;
      entry.iframe.src = targetUrl;
    };

    if (ext.kind === 'sidecar' && ext.status !== 'running') {
      entry.loadingEl.classList.remove('is-hidden');
      entry.loadingEl.innerHTML = '<div class="ext-spinner"></div><div>正在启动「' + esc(ext.displayName) + '」…</div>';
      apiReq('POST', '/api/extensions/' + encodeURIComponent(ext.id) + '/start', {})
        .then((res) => {
          if (res && res.extension) {
            const idx = S.list.findIndex((x) => x.id === ext.id);
            if (idx >= 0) S.list[idx] = res.extension;
            renderTabs();
          }
          loadNow();
        })
        .catch((err) => {
          if (S.frames.get(ext.id) !== entry) return;
          entry.loadingEl.innerHTML =
            '<div style="color:var(--err, #ef4444);font-weight:600;">启动失败</div>' +
            '<div style="font-size:12px;opacity:.82;max-width:280px;">' + esc(err.message || '未知错误') + '</div>' +
            '<button class="btn btn-secondary btn-sm" type="button" data-ext-retry="' + esc(ext.id) + '">重试启动</button>';
          const retryBtn = entry.loadingEl.querySelector('[data-ext-retry]');
          if (retryBtn) retryBtn.addEventListener('click', () => mountFrame(ext, true));
        });
    } else {
      loadNow();
    }
  }

  async function open(id) {
    ensureShellMounted();
    if (!S.loaded) await refresh();
    let enabled = enabledList();
    let target = id ? enabled.find(ext => ext.id === id) : enabled[0];
    if (id && !target) {
      await refresh();
      enabled = enabledList();
      target = enabled.find(ext => ext.id === id);
    }
    if (!target) {
      if (!id) openManager();
      return;
    }
    S.open = true;
    S.activeId = target.id;
    renderTabs();
    applyLayout(true);
    mountFrame(target, false);
  }

  function close() {
    if (!S.open) return;
    S.open = false;
    applyLayout(true);
  }

  function toggle(id) {
    if (S.open && (!id || S.activeId === id)) {
      close();
      return;
    }
    open(id);
  }

  function reloadActiveFrame() {
    const ext = findExt(S.activeId);
    if (!ext) return;
    mountFrame(ext, true);
    if (typeof MH.toast === 'function') MH.toast('已重新载入「' + ext.shortTitle + '」');
  }

  async function restartActiveExtension() {
    const ext = findExt(S.activeId);
    if (!ext) return;
    if (ext.kind !== 'sidecar') {
      reloadActiveFrame();
      return;
    }
    removeFrame(ext.id);
    if (typeof MH.toast === 'function') MH.toast('正在重启「' + ext.shortTitle + '」…');
    try {
      const res = await apiReq('POST', '/api/extensions/' + encodeURIComponent(ext.id) + '/restart', {});
      if (res && res.extension) {
        const idx = S.list.findIndex((x) => x.id === ext.id);
        if (idx >= 0) S.list[idx] = res.extension;
      }
      renderTabs();
      mountFrame(findExt(ext.id) || ext, true);
      if (typeof MH.toast === 'function') MH.toast('「' + ext.shortTitle + '」已重启');
    } catch (err) {
      if (typeof MH.toast === 'function') MH.toast('重启失败：' + (err.message || '未知错误'));
    }
  }

  function getMenuItems(iconFn) {
    const ic = (name) => (typeof iconFn === 'function' ? iconFn(name) : extIcon(name, 'dk-mi-ic'));
    const enabled = enabledList();
    const owners = shortcutOwners(enabled);
    const items = enabled.map(ext => ({
      id: 'ext-' + ext.id,
      title: ext.displayName,
      icon: ic(ext.icon || 'plug'),
      kbd: owners.get(ext.shortcut?.[2]) === ext ? ext.shortcut : undefined,
      checked: Boolean(S.open && S.activeId === ext.id),
      run: () => toggle(ext.id),
    }));
    if (items.length) items.push({ type: 'sep' });
    if (enabled.length && S.open) {
      items.push({
        id: 'ext-close',
        title: '收起侧栏扩展面板',
        icon: ic('close-window'),
        run: () => close(),
      });
    }
    items.push({
      id: 'ext-market',
      title: '前往插件与生态市场…',
      icon: ic('puzzle'),
      run: () => { if (typeof MH.go === 'function') MH.go('#/integrations'); },
    });
    items.push({
      id: 'ext-manage',
      title: '管理侧栏扩展…',
      icon: ic('sliders'),
      run: () => openManager(),
    });
    return items;
  }

  // Fallback top-bar menu trigger when running in a standard browser (outside Electron desktop.js)
  function ensureBrowserMenuButton() {
    if (window.mhDesktop) return;
    const nav = document.querySelector('.chrome-nav');
    if (!nav || nav.querySelector('[data-ext-menu-btn]')) return;
    const wrap = document.createElement('div');
    wrap.className = 'ext-chrome-wrap';
    wrap.innerHTML = '<button class="dk-menu" type="button" aria-haspopup="menu" aria-expanded="false" data-ext-menu-btn>拓展插件</button>';
    nav.appendChild(wrap);
    const btn = wrap.querySelector('[data-ext-menu-btn]');
    btn.addEventListener('click', () => {
      if (!MH.menu || typeof MH.menu.open !== 'function') {
        open();
        return;
      }
      MH.menu.open(btn, {
        items: getMenuItems(),
        width: 286,
        gap: 5,
        className: 'mh-compact dk-pop',
        label: '拓展插件',
        reopen: MH.menu.anchor() !== btn,
        onSelect: (it) => { if (it.run) setTimeout(it.run, 0); },
      });
    });
    syncMenuIndicator();
  }

  function sourceLabel(src) {
    switch (src) {
      case 'bundled': return '内置工具';
      case 'huixin': return '彗心扩展';
      case 'huixin-plugin': return '彗心插件';
      case 'custom-sidecar': return '本地扩展';
      case 'custom-web': return '网页工具';
      case 'antigravity': return 'Antigravity';
      case 'claude': return 'Claude';
      case 'codex': return 'Codex';
      default: return '本地扩展';
    }
  }

  function sourceBadgeClass(src) {
    if (src === 'huixin' || src === 'huixin-plugin') return 'ext-mgr-badge is-huixin';
    if (src === 'bundled') return 'ext-mgr-badge is-bundled';
    return 'ext-mgr-badge is-source';
  }

  // ==================== 侧栏扩展管理弹窗 ====================
  function openManager() {
    if (typeof MH.modal !== 'function') return;
    let addMode = 'sidecar'; // 'sidecar' | 'web'
    let scanned = null;
    let scanning = false;

    MH.modal({
      title: '侧栏扩展管理',
      desc: '此处管理右侧栏可停靠的桌面小工具与网页扩展；支持多平台目录扫描、本地扩展导入与网页工具接入。',
      width: 640,
      body: '<div class="ext-mgr" id="extMgrRoot"><div class="ext-mgr-hint">正在读取侧栏扩展列表…</div></div>',
      foot: '<button class="btn btn-secondary" type="button" data-ext-scan>' + extIcon('search') + '<span>扫描本机扩展</span></button>' +
            '<button class="btn btn-primary" type="button" data-close>完成</button>',
      onMount: (dlg) => {
        const rootEl = dlg.querySelector('#extMgrRoot');
        const scanBtn = dlg.querySelector('[data-ext-scan]');

        const paint = () => {
          const huixinDirText = S.meta.huixinExtensionsDir || '~/.huixin/extensions';

          const statusBadge = (ext) => {
            if (!ext.enabled) return '<span class="ext-mgr-badge">已停用</span>';
            if (ext.status === 'running') return '<span class="ext-mgr-badge is-live"><span class="ext-badge-dot"></span>运行中</span>';
            if (ext.status === 'ready') return '<span class="ext-mgr-badge is-live"><span class="ext-badge-dot"></span>就绪</span>';
            if (ext.status === 'error') return '<span class="ext-mgr-badge is-err">异常</span>';
            if (ext.status === 'missing') return '<span class="ext-mgr-badge is-err">目录缺失</span>';
            return '<span class="ext-mgr-badge">待机</span>';
          };

          const ecoBannerHtml =
            '<div class="ext-mgr-banner">' +
              '<div class="ext-mgr-banner-top">' +
                '<div class="ext-mgr-banner-ic">' + extIcon('layers') + '</div>' +
                '<div class="ext-mgr-banner-body">' +
                  '<div class="ext-mgr-banner-title">右侧栏可停靠工具与网页扩展</div>' +
                  '<div class="ext-mgr-banner-desc">此处仅管理右侧停靠面板内的桌面小工具与网页扩展。需要安装 Skill 技能、MCP 服务或浏览开源精选，请前往统一插件与生态市场。</div>' +
                '</div>' +
              '</div>' +
              '<div class="ext-mgr-banner-foot">' +
                '<button class="btn btn-secondary btn-sm ext-mgr-market-btn" type="button" data-m-go-market>' +
                  '<span>前往插件与生态市场（Skill / MCP / 市场）</span>' +
                  extIcon('arrow-up-right') +
                '</button>' +
              '</div>' +
            '</div>';

          const cardsHtml = S.list.length
            ? S.list.map((ext) =>
                '<div class="ext-mgr-card' + (ext.enabled ? '' : ' is-disabled') + '">' +
                  '<div class="ext-mgr-ic">' + extIcon(ext.icon || (ext.kind === 'web' ? 'globe' : 'plug')) + '</div>' +
                  '<div class="ext-mgr-info">' +
                    '<div class="ext-mgr-title-row">' +
                      '<span class="ext-mgr-name">' + esc(ext.displayName) + '</span>' +
                      '<span class="' + sourceBadgeClass(ext.source) + '">' + esc(sourceLabel(ext.source)) + '</span>' +
                      (ext.version && ext.version !== 'web' ? '<span class="ext-mgr-badge">v' + esc(ext.version) + '</span>' : '') +
                      statusBadge(ext) +
                    '</div>' +
                    '<div class="ext-mgr-desc" title="' + esc(ext.description || ext.dir || ext.url || '') + '">' + esc(ext.description || ext.dir || ext.url || '') + '</div>' +
                  '</div>' +
                  '<div class="ext-mgr-acts">' +
                    (ext.enabled && !ext.missing ? '<button class="btn btn-secondary btn-xs" type="button" data-m-open="' + esc(ext.id) + '">打开</button>' : '') +
                    (ext.enabled && ext.kind === 'sidecar' && ext.running ? '<button class="btn btn-ghost btn-xs" type="button" data-m-restart="' + esc(ext.id) + '">重启</button>' : '') +
                    '<button class="btn btn-ghost btn-xs" type="button" data-m-toggle="' + esc(ext.id) + '" data-next="' + (ext.enabled ? '0' : '1') + '">' + (ext.enabled ? '停用' : '启用') + '</button>' +
                    (ext.removable ? '<button class="btn btn-ghost btn-danger btn-xs" type="button" data-m-del="' + esc(ext.id) + '">移除</button>' : '') +
                  '</div>' +
                '</div>'
              ).join('')
            : '<div class="ext-mgr-empty">' +
                '<div class="ext-mgr-empty-ic">' + extIcon('plug') + '</div>' +
                '<div class="ext-mgr-empty-text">尚未接入侧栏扩展。点击左下角「扫描本机扩展」发现多平台目录，或将含 <code>huixin-ext.json</code> 的工具放入 <code>' + esc(huixinDirText) + '</code> 自动加载。</div>' +
              '</div>';

          let scanHtml = '';
          if (scanned) {
            const avail = Array.isArray(scanned.plugins) ? scanned.plugins : [];
            const dirs = Array.isArray(scanned.dirs) ? scanned.dirs : [];
            const dirListHtml = dirs.length
              ? '<div class="ext-dir-list">' + dirs.map((d) =>
                  '<div class="ext-dir-row">' +
                    '<span class="ext-dir-ic">' + extIcon('folder') + '</span>' +
                    '<span class="ext-dir-label">' + esc(d.label || sourceLabel(d.source)) + '</span>' +
                    '<code class="ext-dir-path" title="' + esc(d.dir || '') + '">' + esc(d.dir || '') + '</code>' +
                    '<span class="ext-mgr-badge' + (d.exists ? ' is-live' : '') + '">' + (d.exists ? '已就绪' : '未创建') + '</span>' +
                  '</div>'
                ).join('') + '</div>'
              : '';

            scanHtml = '<div class="ext-mgr-sec">' +
              '<div class="ext-mgr-sec-head">' +
                '<span class="ext-mgr-sec-title">本机多平台扩展扫描</span>' +
                '<span class="ext-mgr-sec-meta">共扫描 ' + dirs.length + ' 个目录 · 发现 ' + avail.length + ' 项</span>' +
              '</div>' +
              (avail.length
                ? '<div class="ext-scan-list">' + avail.map((p) =>
                    '<div class="ext-scan-row">' +
                      '<div class="ext-scan-main">' +
                        '<div class="ext-scan-head">' +
                          '<strong class="ext-scan-name">' + esc(p.displayName) + '</strong>' +
                          '<span class="' + sourceBadgeClass(p.source) + '">' + esc(p.sourceLabel || sourceLabel(p.source)) + '</span>' +
                          (p.kind === 'web' ? '<span class="ext-mgr-badge">网页</span>' : '') +
                          (p.version ? '<span class="ext-mgr-badge">v' + esc(p.version) + '</span>' : '') +
                        '</div>' +
                        '<div class="ext-scan-sub" title="' + esc(p.dir || '') + '">' + esc(p.description || p.dir || '') + '</div>' +
                      '</div>' +
                      (p.alreadyInstalled
                        ? '<span class="ext-mgr-badge is-live">' + (p.autoLoaded ? '自动加载' : '已接入') + '</span>'
                        : '<button class="btn btn-secondary btn-xs" type="button" data-m-import-dir="' + esc(p.dir) + '">一键导入</button>') +
                    '</div>'
                  ).join('') + '</div>'
                : '<div class="ext-mgr-hint">已扫描全部支持目录，暂未发现带 Web 界面的可导入扩展。</div>') +
              dirListHtml +
              '<div class="ext-mgr-hint">提示：把包含 <code>huixin-ext.json</code> 或 <code>sidecar.json</code> 的自定义侧栏工具放入 <code>' + esc(scanned.dir || huixinDirText) + '</code>，彗心会自动发现并加载。</div>' +
            '</div>';
          }

          const addFormHtml = addMode === 'sidecar'
            ? '<div class="ext-form-row">' +
                '<input class="ext-input" id="extDirInput" placeholder="输入本地扩展绝对路径（含 huixin-ext.json 或 sidecar.json）">' +
                '<button class="btn btn-secondary btn-sm" type="button" data-m-pick-dir>浏览…</button>' +
              '</div>' +
              '<div class="ext-form-row">' +
                '<input class="ext-input" id="extDirTitle" placeholder="自定义显示名称（留空则自动读取扩展清单）">' +
                '<button class="btn btn-primary btn-sm" type="button" data-m-add-sidecar>导入扩展</button>' +
              '</div>' +
              '<div class="ext-mgr-hint">兼容彗心轻量声明 <code>huixin-ext.json</code>（支持本地 Sidecar 服务或安全网页入口）及通用 <code>sidecar.json</code>（<code>has_web_ui: true</code>）；也可直接放入 <code>' + esc(huixinDirText) + '</code> 自动发现。</div>'
            : '<div class="ext-form-row">' +
                '<input class="ext-input" id="extWebTitle" placeholder="工具显示名称（如 文档 / 看板 / 白板）">' +
                '<input class="ext-input" id="extWebUrl" placeholder="https:// 或 http://127.0.0.1:端口">' +
                '<button class="btn btn-primary btn-sm" type="button" data-m-add-web>添加工具</button>' +
              '</div>' +
              '<div class="ext-mgr-hint">支持安全的 <code>http://</code> 或 <code>https://</code> 入口地址（不含内嵌凭据），将在隔离沙箱中停靠显示于右侧栏。</div>';

          rootEl.innerHTML =
            ecoBannerHtml +
            '<div class="ext-mgr-sec">' +
              '<div class="ext-mgr-sec-head">' +
                '<span class="ext-mgr-sec-title">已接入侧栏扩展</span>' +
                '<span class="ext-mgr-sec-meta">与顶部「拓展插件」菜单实时同步</span>' +
              '</div>' +
              '<div class="ext-mgr-list">' + cardsHtml + '</div>' +
            '</div>' +
            scanHtml +
            '<div class="ext-mgr-sec">' +
              '<div class="ext-mgr-sec-head"><span class="ext-mgr-sec-title">新增侧栏扩展</span></div>' +
              '<div class="ext-add-box">' +
                '<div class="ext-add-tabs" role="tablist">' +
                  '<button class="ext-add-tab' + (addMode === 'sidecar' ? ' is-active' : '') + '" type="button" role="tab" aria-selected="' + (addMode === 'sidecar') + '" data-m-mode="sidecar">导入本地扩展目录</button>' +
                  '<button class="ext-add-tab' + (addMode === 'web' ? ' is-active' : '') + '" type="button" role="tab" aria-selected="' + (addMode === 'web') + '" data-m-mode="web">添加网页工具</button>' +
                '</div>' +
                addFormHtml +
              '</div>' +
            '</div>';
        };

        const refreshAndPaint = () => refresh().then(paint);
        refreshAndPaint();

        scanBtn.addEventListener('click', async () => {
          if (scanning) return;
          scanning = true;
          scanBtn.disabled = true;
          const labelSpan = scanBtn.querySelector('span');
          if (labelSpan) labelSpan.textContent = '正在扫描…';
          try {
            scanned = await apiReq('GET', '/api/extensions/scan');
            paint();
          } catch (err) {
            if (typeof MH.toast === 'function') MH.toast(err.message || '扫描失败');
          } finally {
            scanning = false;
            scanBtn.disabled = false;
            if (labelSpan) labelSpan.textContent = '扫描本机扩展';
          }
        });

        rootEl.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' || e.isComposing) return;
          const inp = e.target;
          if (!inp || !inp.classList || !inp.classList.contains('ext-input')) return;
          e.preventDefault();
          const submitBtn = addMode === 'sidecar'
            ? rootEl.querySelector('[data-m-add-sidecar]')
            : rootEl.querySelector('[data-m-add-web]');
          if (submitBtn) submitBtn.click();
        });

        rootEl.addEventListener('click', async (e) => {
          if (e.target.closest('[data-m-go-market]')) {
            const closeBtn = dlg.querySelector('[data-close]');
            if (closeBtn) closeBtn.click();
            if (typeof MH.go === 'function') MH.go('#/integrations');
            return;
          }
          const modeBtn = e.target.closest('[data-m-mode]');
          if (modeBtn) {
            addMode = modeBtn.dataset.mMode;
            paint();
            return;
          }
          const openBtn = e.target.closest('[data-m-open]');
          if (openBtn) {
            const id = openBtn.dataset.mOpen;
            const closeBtn = dlg.querySelector('[data-close]');
            if (closeBtn) closeBtn.click();
            open(id);
            return;
          }
          const restartBtn = e.target.closest('[data-m-restart]');
          if (restartBtn) {
            const id = restartBtn.dataset.mRestart;
            try {
              removeFrame(id);
              await apiReq('POST', '/api/extensions/' + encodeURIComponent(id) + '/restart', {});
              if (typeof MH.toast === 'function') MH.toast('扩展服务已重启');
              await refreshAndPaint();
            } catch (err) {
              if (typeof MH.toast === 'function') MH.toast(err.message || '重启失败');
            }
            return;
          }
          const togBtn = e.target.closest('[data-m-toggle]');
          if (togBtn) {
            const id = togBtn.dataset.mToggle;
            const enabled = togBtn.dataset.next === '1';
            try {
              await apiReq('PATCH', '/api/extensions/' + encodeURIComponent(id), { enabled });
              if (!enabled) {
                removeFrame(id);
                if (S.activeId === id) {
                  const remaining = S.list.filter((x) => x.id !== id && x.enabled && !x.missing);
                  if (remaining.length) S.activeId = remaining[0].id;
                  else close();
                }
              }
              await refreshAndPaint();
            } catch (err) {
              if (typeof MH.toast === 'function') MH.toast(err.message || '操作失败');
            }
            return;
          }
          const delBtn = e.target.closest('[data-m-del]');
          if (delBtn) {
            const id = delBtn.dataset.mDel;
            try {
              await apiReq('DELETE', '/api/extensions/' + encodeURIComponent(id));
              removeFrame(id);
              if (S.activeId === id) close();
              if (typeof MH.toast === 'function') MH.toast('已移除侧栏扩展');
              await refreshAndPaint();
            } catch (err) {
              if (typeof MH.toast === 'function') MH.toast(err.message || '移除失败');
            }
            return;
          }
          const importBtn = e.target.closest('[data-m-import-dir]');
          if (importBtn) {
            const dir = importBtn.dataset.mImportDir;
            try {
              const res = await apiReq('POST', '/api/extensions/register', { kind: 'sidecar', dir });
              if (typeof MH.toast === 'function') MH.toast('已导入「' + (res.extension?.displayName || '扩展') + '」');
              scanned = await apiReq('GET', '/api/extensions/scan').catch(() => scanned);
              await refreshAndPaint();
            } catch (err) {
              if (typeof MH.toast === 'function') MH.toast(err.message || '导入失败');
            }
            return;
          }
          if (e.target.closest('[data-m-pick-dir]')) {
            try {
              let chosen = '';
              if (window.mhDesktop && typeof window.mhDesktop.pickFolder === 'function') {
                const res = await window.mhDesktop.pickFolder({ title: '选择本地扩展目录' });
                chosen = (res && res.path) || '';
              } else {
                const res = await apiReq('POST', '/api/system/browse-folder', {});
                chosen = (res && res.path) || '';
              }
              const inp = rootEl.querySelector('#extDirInput');
              if (chosen && inp) inp.value = chosen;
            } catch {}
            return;
          }
          if (e.target.closest('[data-m-add-sidecar]')) {
            const dir = (rootEl.querySelector('#extDirInput')?.value || '').trim();
            const displayName = (rootEl.querySelector('#extDirTitle')?.value || '').trim();
            if (!dir) {
              if (typeof MH.toast === 'function') MH.toast('请先选择或填写本地扩展目录路径');
              return;
            }
            try {
              const res = await apiReq('POST', '/api/extensions/register', { kind: 'sidecar', dir, displayName });
              if (typeof MH.toast === 'function') MH.toast('已导入「' + (res.extension?.displayName || '扩展') + '」');
              await refreshAndPaint();
            } catch (err) {
              if (typeof MH.toast === 'function') MH.toast(err.message || '导入失败');
            }
            return;
          }
          if (e.target.closest('[data-m-add-web]')) {
            const displayName = (rootEl.querySelector('#extWebTitle')?.value || '').trim();
            const url = (rootEl.querySelector('#extWebUrl')?.value || '').trim();
            if (!displayName || !url) {
              if (typeof MH.toast === 'function') MH.toast('请填写工具名称与有效网址');
              return;
            }
            try {
              const res = await apiReq('POST', '/api/extensions/register', { kind: 'web', displayName, url });
              if (typeof MH.toast === 'function') MH.toast('已添加「' + (res.extension?.displayName || displayName) + '」');
              await refreshAndPaint();
            } catch (err) {
              if (typeof MH.toast === 'function') MH.toast(err.message || '添加失败');
            }
          }
        });
      },
    });
  }

  // Listen to host theme changes and sync into mounted sidecar iframes
  new MutationObserver(() => pushThemeToAll()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });

  // Listen to messages posted from embedded sidecar iframes
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'toggle-conversation') {
      const cid = msg.payload && msg.payload.conversationId;
      if (!cid) return;
      const hit = MH.model && typeof MH.model.session === 'function' ? MH.model.session(cid) : null;
      if (hit && typeof MH.go === 'function') {
        MH.go('#/task/' + encodeURIComponent(cid));
      } else if (typeof MH.toast === 'function') {
        MH.toast('该会话属于 Antigravity（ID: ' + String(cid).slice(0, 8) + '）');
      }
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.repeat || e.isComposing || e.keyCode === 229 ||
        !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || !/^[A-Za-z]$/.test(e.key)) return;
    const ext = shortcutOwners(enabledList()).get(e.key.toUpperCase());
    if (!ext || MH.isTyping?.(e.target) || MH.menu?.isOpen?.() ||
        document.querySelector('[role="dialog"]:not([hidden]), .palette-layer, .imga-overlay')) return;
    e.preventDefault();
    toggle(ext.id);
  });

  window.addEventListener('resize', () => {
    if (S.open) applyLayout(false);
  });

  MH.extensions = {
    list: () => S.list.slice(),
    refresh,
    open,
    close,
    toggle,
    openManager,
    getMenuItems,
    sourceLabel,
    icon: extIcon,
    isOpen: () => Boolean(S.open),
    activeId: () => S.activeId,
    dockWidth: () => (S.open && S.mode === 'dock' ? ((S.slot && S.slot.offsetWidth) || S.width) : 0),
  };

  function boot() {
    ensureShellMounted();
    ensureBrowserMenuButton();
    refresh();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  if (typeof MH.on === 'function') {
    MH.on('route', () => setTimeout(ensureBrowserMenuButton, 0));
    MH.on('integrations:changed', () => refresh());
    MH.on('library:changed', () => refresh());
  }
})();
