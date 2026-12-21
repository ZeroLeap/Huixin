/* Huixin（彗心）· 核心：工具函数、状态、路由、动作委托、菜单、提示、通知、弹窗、快捷键 */
(function () {
  const MH = (window.MH = window.Huixin = window.Huixin || window.MH || {});

  /* ================= 工具 ================= */
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
  MH.esc = esc;
  MH.cx = (...a) => a.filter(Boolean).join(' ');
  MH.$ = (sel, root) => (root || document).querySelector(sel);
  MH.$$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  MH.isMac = /Mac|iPhone|iPad/.test(navigator.platform || '');
  MH.modKey = MH.isMac ? '⌘' : 'Ctrl';
  MH.kbd = (keys) => '<span class="kbd-group">' + keys.map((k) => '<kbd class="kbd">' + esc(k === 'Ctrl' ? MH.modKey : k) + '</kbd>').join('') + '</span>';
  MH.wait = (ms) => new Promise((r) => setTimeout(r, ms));
  MH.uid = (p) => (p || 'id') + '-' + Math.random().toString(36).slice(2, 8);
  /** 统一复制按钮微动效：零抖动切换到 .is-copied/.is-done，到期自动恢复原始文案与提示 */
  const copiedTimers = typeof WeakMap === 'function' ? new WeakMap() : null;
  MH.flashCopied = function (btn, opts) {
    if (!btn || !btn.classList) return;
    opts = opts || {};
    const ms = Number.isFinite(opts.duration) ? opts.duration : 1600;
    const ok = opts.ok !== false;
    const doneLabel = opts.doneLabel || '已复制';
    const failLabel = opts.failLabel || '复制失败';
    if (copiedTimers) clearTimeout(copiedTimers.get(btn));
    if (btn.dataset && btn.dataset.copyOrigAria === undefined) {
      btn.dataset.copyOrigAria = btn.getAttribute('aria-label') || '';
      btn.dataset.copyOrigTip = btn.getAttribute('data-tip') || '';
    }
    btn.classList.remove('is-copied', 'is-done', 'is-failed');
    if (ok) {
      btn.classList.add('is-copied', 'is-done');
      btn.setAttribute('aria-label', doneLabel);
      if (btn.dataset && btn.dataset.copyOrigTip) btn.setAttribute('data-tip', doneLabel);
    } else {
      btn.classList.add('is-failed');
      btn.setAttribute('aria-label', failLabel);
      if (btn.dataset && btn.dataset.copyOrigTip) btn.setAttribute('data-tip', failLabel);
    }
    const labelEl = opts.labelSelector && btn.querySelector ? btn.querySelector(opts.labelSelector) : null;
    if (labelEl) {
      if (labelEl.dataset && labelEl.dataset.copyOrigText === undefined) labelEl.dataset.copyOrigText = labelEl.textContent || '';
      labelEl.textContent = ok ? doneLabel : failLabel;
    }
    const timer = setTimeout(() => {
      btn.classList.remove('is-copied', 'is-done', 'is-failed');
      if (btn.dataset && btn.dataset.copyOrigAria !== undefined) {
        if (btn.dataset.copyOrigAria) btn.setAttribute('aria-label', btn.dataset.copyOrigAria);
        else btn.removeAttribute('aria-label');
      }
      if (btn.dataset && btn.dataset.copyOrigTip) btn.setAttribute('data-tip', btn.dataset.copyOrigTip);
      if (labelEl && labelEl.dataset && labelEl.dataset.copyOrigText !== undefined) labelEl.textContent = labelEl.dataset.copyOrigText;
    }, ms);
    if (copiedTimers) copiedTimers.set(btn, timer);
  };

  /** 行内：转义后把 `代码` 变成行内代码 */
  MH.inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code class="code-inline">$1</code>');
  /** 段落与列表 */
  MH.rich = function (text) {
    return String(text || '').split(/\n{2,}/).map((block) => {
      const lines = block.split('\n');
      let out = '', list = [];
      const flush = () => { if (list.length) { out += '<ul class="md-list">' + list.map((l) => '<li>' + MH.inline(l) + '</li>').join('') + '</ul>'; list = []; } };
      lines.forEach((l) => {
        if (/^- /.test(l)) list.push(l.slice(2));
        else { flush(); if (l.trim()) out += '<p>' + MH.inline(l) + '</p>'; }
      });
      flush();
      return out;
    }).join('');
  };

  /** 状态标签：status 为 MH.model.sessionStatus() 的结果或状态键 */
  MH.statusPill = function (status, opts) {
    const s = typeof status === 'string' ? Object.assign({ key: status }, (MH.model && MH.model.STATUS[status]) || { label: status, tone: '' }) : status;
    const live = s.key === 'running' || s.key === 'stopping';
    const inner = live ? '<span class="spinner"></span>' : s.key === 'waiting' ? '<span class="dot dot-wait"></span>' : '';
    return '<span class="pill' + (s.tone ? ' pill-' + s.tone : '') + (opts && opts.cls ? ' ' + opts.cls : '') + '">' + inner + esc(s.label) + '</span>';
  };

  /* ================= 界面偏好（只存本机界面状态，业务数据全部来自后端） ================= */
  const STORE_KEY = 'mh-v05-prefs';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch (e) { saved = {}; }
  function sanitizeLastChatBySpace(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    const entries = Object.entries(raw).filter(([k, v]) =>
      typeof k === 'string' && k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype' &&
      typeof v === 'string' && v
    );
    for (const [k, v] of entries.slice(-32)) out[k] = v;
    return out;
  }

  MH.state = {
    theme: saved.theme || 'system',
    surface: /^(cupertino|editorial|classic)$/.test(saved.surface) ? saved.surface : 'cupertino',
    accent: /^(ember|copper|solar)$/.test(saved.accent) ? saved.accent : 'ember',
    density: saved.density || 'comfortable',
    motion: saved.motion || 'system',
    sidebar: saved.sidebar === 'hidden' ? 'hidden' : 'open',
    panelW: saved.panelW || 520,
    route: { name: 'home', params: {} },
    panel: { open: !!saved.panelOpen, tab: saved.panelTab || 'changes', file: null },
    projOpen: saved.projOpen || {},
    tabs: Array.isArray(saved.tabs) ? saved.tabs : [],
    activeTab: saved.activeTab || null,
    compose: saved.compose || {},
    // 当前所在的空间（null = 个人空间）。只是界面选择；空间本身只来自后端 /api/spaces
    space: typeof saved.space === 'string' ? saved.space : null,
    // 上次进入的团队（只是指针）：从对话模式切回团队模式时回到它
    lastSpace: typeof saved.lastSpace === 'string' ? saved.lastSpace : null,
    // 从侧栏团队列表隐藏的团队 id（只影响列表显示，不删除团队；在团队管理页恢复）
    hiddenSpaces: Array.isArray(saved.hiddenSpaces) ? saved.hiddenSpaces.filter((x) => typeof x === 'string') : [],
    // 对话栏「消息」区记住的近期在对话会话 id（按最近访问倒序）
    recentChatIds: Array.isArray(saved.recentChatIds) ? saved.recentChatIds.filter((x) => typeof x === 'string').slice(0, 8) : [],
    // 每个工作区（'personal' 或团队 spaceId）最近访问的会话 id，跨模式/跨团队切换及刷新后恢复
    lastChatBySpace: sanitizeLastChatBySpace(saved.lastChatBySpace),
    // 对话栏当前视图：'projects'（默认正常对话与项目栏）| 'messages'（切换后的纯消息视图）
    sidebarView: saved.sidebarView === 'messages' ? 'messages' : 'projects',
    // 项目下对话默认按不同 Agent 归类排序；可一键切回按时间混排
    projGroupByAgent: saved.projGroupByAgent !== false,
    // 输入框底栏是否常驻 SSH 快捷按钮（默认关闭，按需从「+」或 /ssh 触发）
    showComposerSshButton: saved.showComposerSshButton === true,
    // 输入框底栏是否显示权限切换按钮（默认关闭，沿用全局默认访问权限，按需从「+」或 /permissions 切换）
    showComposerPermButton: saved.showComposerPermButton === true
  };
  // Older clients saved one home draft alongside the last selected space.
  const compose = MH.state.compose;
  if (!compose.draftsBySpace) {
    compose.draftsBySpace = {};
    if (MH.state.space && compose.draft) {
      compose.draftsBySpace[MH.state.space] = { draft: compose.draft };
      delete compose.draft;
    }
  }
  /** 各路由的滚动位置（切换标签页后回来时恢复） */
  MH.scrollMemo = {};
  MH.embed = new URLSearchParams(location.search).get('embed') === '1';
  if (MH.embed) document.documentElement.classList.add('is-embed');
  let lastSavedStateJson = null;
  MH.save = function () {
    if (MH.embed) return;
    const s = MH.state;
    try {
      const json = JSON.stringify({
        theme: s.theme, surface: s.surface, accent: s.accent, density: s.density, motion: s.motion, sidebar: s.sidebar, panelW: s.panelW,
        panelOpen: s.panel.open, panelTab: s.panel.tab, projOpen: s.projOpen, tabs: s.tabs, activeTab: s.activeTab, compose: s.compose, space: s.space || null, lastSpace: s.lastSpace || null, hiddenSpaces: s.hiddenSpaces || [], recentChatIds: (s.recentChatIds || []).slice(0, 8), lastChatBySpace: sanitizeLastChatBySpace(s.lastChatBySpace), sidebarView: s.sidebarView === 'messages' ? 'messages' : 'projects', projGroupByAgent: s.projGroupByAgent !== false, showComposerSshButton: s.showComposerSshButton === true, showComposerPermButton: s.showComposerPermButton === true
      });
      if (json === lastSavedStateJson) return;
      localStorage.setItem(STORE_KEY, json);
      lastSavedStateJson = json;
    } catch (e) { /* 隐私模式下忽略 */ }
  };

  /* ================= 事件 ================= */
  const bus = {};
  MH.on = (evt, fn) => {
    const list = bus[evt] || (bus[evt] = []);
    list.push(fn);
    return () => {
      const cur = bus[evt];
      if (!cur) return;
      const idx = cur.indexOf(fn);
      if (idx >= 0) cur.splice(idx, 1);
    };
  };
  MH.emit = (evt, data) => {
    const list = bus[evt];
    if (!list || !list.length) return;
    if (list.length === 1) { try { list[0](data); } catch (err) { console.error(err); } return; }
    const snap = list.slice();
    for (let i = 0; i < snap.length; i++) { try { snap[i](data); } catch (err) { console.error(err); } }
  };

  /* ================= 主题 ================= */
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  MH.applyTheme = function () {
    const root = document.documentElement;
    const t = MH.state.theme === 'system' ? (media && media.matches ? 'dark' : 'light') : MH.state.theme;
    const surf = /^(cupertino|editorial|classic)$/.test(MH.state.surface) ? MH.state.surface : 'cupertino';
    const acc = /^(ember|copper|solar)$/.test(MH.state.accent) ? MH.state.accent : 'ember';
    const switched = (root.dataset.theme && root.dataset.theme !== t)
      || (root.dataset.surface && root.dataset.surface !== surf)
      || (root.dataset.accent && root.dataset.accent !== acc);
    if (switched) root.classList.add('is-theme-switching');
    root.dataset.theme = t;
    root.dataset.surface = surf;
    root.dataset.accent = acc;
    root.dataset.density = MH.state.density;
    if (MH.state.motion === 'system') delete root.dataset.motion; else root.dataset.motion = MH.state.motion;
    if (switched) {
      void root.offsetWidth;
      root.classList.remove('is-theme-switching');
    }
  };
  /** 切换主题：本机立即生效，同时写回后端设置（与旧版界面共用） */
  MH.setTheme = function (theme) {
    MH.state.theme = theme;
    MH.save();
    MH.applyTheme();
    MH.emit('theme', theme);
    if (MH.model && MH.model.ready && MH.model.settings.theme !== theme) MH.model.patchSettings({ theme }).catch(() => {});
  };
  /** 切换界面质感风格（润瓷微光 / 素纸画廊 / 经典中性），本机即时生效 */
  MH.setSurface = function (surface) {
    const next = /^(cupertino|editorial|classic)$/.test(surface) ? surface : 'cupertino';
    MH.state.surface = next;
    MH.save();
    MH.applyTheme();
    MH.emit('theme', MH.state.theme);
  };
  /** 切换暖橙色阶变体（熔岩琥珀 / 赤铜暖橙 / 鎏金落日），本机即时生效 */
  MH.setAccent = function (accent) {
    const next = /^(ember|copper|solar)$/.test(accent) ? accent : 'ember';
    MH.state.accent = next;
    MH.save();
    MH.applyTheme();
    MH.emit('theme', MH.state.theme);
  };
  /** 切换输入框常驻 SSH 快捷按钮偏好（默认关闭），本机即时生效并广播给输入框 */
  MH.setShowComposerSshButton = function (enabled) {
    const next = Boolean(enabled);
    if (MH.state.showComposerSshButton === next) return;
    MH.state.showComposerSshButton = next;
    MH.save();
    MH.emit('prefs:composer-ssh', next);
    MH.emit('settings');
  };
  /** 切换输入框显示权限切换按钮偏好（默认关闭），本机即时生效并广播给输入框 */
  MH.setShowComposerPermButton = function (enabled) {
    const next = Boolean(enabled);
    if (MH.state.showComposerPermButton === next) return;
    MH.state.showComposerPermButton = next;
    MH.save();
    MH.emit('prefs:composer-perm', next);
    MH.emit('settings');
  };
  if (media && media.addEventListener) media.addEventListener('change', () => { if (MH.state.theme === 'system') MH.applyTheme(); });

  /* 卡片柔光随动（rAF 合批 + 缓存包围盒，避免高频 pointermove 触发同步回流；减少动效时静默跳过） */
  (function () {
    const GLOW_SEL = '.glow-card, .home-idea, .us-card, .pw-card, .ssh-host';
    let raf = 0, pendingCard = null, pendingX = 0, pendingY = 0;
    let cachedCard = null, cachedRect = null, cachedAt = 0;
    const clearRect = () => { cachedCard = null; cachedRect = null; cachedAt = 0; };
    window.addEventListener('resize', clearRect, { passive: true });
    window.addEventListener('scroll', clearRect, { passive: true, capture: true });
    document.addEventListener('pointermove', (e) => {
      if (MH.motion && MH.motion.reduced()) return;
      const t = e.target;
      const card = t && t.closest ? t.closest(GLOW_SEL) : null;
      if (!card) return;
      pendingCard = card;
      pendingX = e.clientX;
      pendingY = e.clientY;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const c = pendingCard;
        pendingCard = null;
        if (!c || !c.isConnected) return;
        const now = performance.now ? performance.now() : Date.now();
        if (c !== cachedCard || !cachedRect || now - cachedAt > 250) {
          cachedCard = c;
          cachedRect = c.getBoundingClientRect();
          cachedAt = now;
        }
        c.style.setProperty('--mx', (pendingX - cachedRect.left).toFixed(0) + 'px');
        c.style.setProperty('--my', (pendingY - cachedRect.top).toFixed(0) + 'px');
      });
    }, { passive: true });
  })();

  /* ================= 动作委托 =================
     任意元素加 data-action="名称"，在 MH.actions 中注册同名函数 (el, event)。 */
  MH.actions = {};
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el || el.getAttribute('aria-disabled') === 'true' || el.disabled) return;
    const fn = MH.actions[el.dataset.action];
    if (fn) fn(el, e);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target;
    if (!el || !el.matches || !el.matches('[data-action][role="button"], [data-action][role="option"], [data-action][role="link"]')) return;
    e.preventDefault();
    el.click();
  });

  /* ================= 路由 =================
     #/home  #/task/:id（一个任务 = 后端的一个会话）  #/teams(/:id)  #/prompts(/:id)  #/settings/:section */
  MH.views = {};
  MH.parseHash = function (hash) {
    // 地址里出现孤立的 % 时 decodeURIComponent 会抛错；原样保留，避免路由和标签页恢复卡死
    const parts = (hash || '').replace(/^#\/?/, '').split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch (e) { return x; } });
    const rawName = parts[0] || 'home';
    const name = rawName === 'plugins' ? 'integrations' : rawName;
    const params = {};
    if (name === 'settings') params.section = parts[1] || 'general';
    else if (parts[1]) params.id = parts[1];
    if (parts[2]) params.sub = parts[2];
    return { name, params };
  };
  /** 站内跳转：交给标签页管理（opts.newTab 新标签页，opts.replace 不记入后退） */
  MH.go = function (href, opts) {
    if (MH.tabs) return MH.tabs.navigate(href, opts);
    if (location.hash === href) MH.route(); else location.hash = href;
  };
  let current = null;
  let leaveGhostTimer = 0;
  const VIEW_GHOST_MAX_NODES = 650;
  const VIEW_GHOST_SCROLL_SEL = '.th-scroll, .thread-scroll, .th-lane-scroll, .page-scroll, .st-main, .st-scroll, .st-nav-list';
  function clearLeaveGhosts(stage) {
    if (leaveGhostTimer) { clearTimeout(leaveGhostTimer); leaveGhostTimer = 0; }
    if (stage && typeof stage.querySelectorAll === 'function') {
      stage.querySelectorAll(':scope > .view-leave-ghost').forEach((g) => g.remove());
    }
  }
  function captureLeaveGhost(viewEl, stage) {
    if (!viewEl || !stage || !viewEl.children || !viewEl.children.length) return null;
    if (typeof viewEl.querySelectorAll !== 'function' || viewEl.querySelectorAll('*').length > VIEW_GHOST_MAX_NODES) return null;
    const srcScrollers = viewEl.querySelectorAll(VIEW_GHOST_SCROLL_SEL);
    const scrollOffsets = [];
    for (let i = 0; i < srcScrollers.length; i++) {
      const sc = srcScrollers[i];
      if (sc.scrollTop || sc.scrollLeft) scrollOffsets.push([i, sc.scrollTop, sc.scrollLeft]);
    }
    const srcCanvases = viewEl.querySelectorAll('canvas');
    const ghost = viewEl.cloneNode(true);
    ghost.removeAttribute('id');
    ghost.removeAttribute('tabindex');
    ghost.removeAttribute('data-view');
    ghost.removeAttribute('data-enter-flip');
    ghost.removeAttribute('data-switch-kind');
    ghost.className = 'view-leave-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    try { ghost.inert = true; } catch (_) {}
    if (stage.classList && stage.classList.contains('is-split')) {
      ghost.style.inset = 'auto';
      ghost.style.left = viewEl.style.left;
      ghost.style.top = viewEl.style.top;
      ghost.style.width = viewEl.style.width;
      ghost.style.height = viewEl.style.height;
    }
    const allNodes = ghost.querySelectorAll('*');
    let canvasIdx = 0;
    for (let i = 0; i < allNodes.length; i++) {
      const n = allNodes[i];
      if (n.hasAttribute('id')) n.removeAttribute('id');
      if (n.hasAttribute('name')) n.removeAttribute('name');
      if (n.hasAttribute('autofocus')) n.removeAttribute('autofocus');
      if (n.hasAttribute('tabindex')) n.removeAttribute('tabindex');
      if (n.hasAttribute('role')) n.removeAttribute('role');
      if (n.hasAttribute('aria-live')) n.removeAttribute('aria-live');
      if (n.hasAttribute('data-action')) n.removeAttribute('data-action');
      if (n.hasAttribute('data-block')) n.removeAttribute('data-block');
      if (n.hasAttribute('data-tip')) n.removeAttribute('data-tip');
      if (n.hasAttribute('data-key')) n.removeAttribute('data-key');
      if (n.hasAttribute('for')) n.removeAttribute('for');
      const tag = n.tagName;
      if (tag === 'VIDEO' || tag === 'AUDIO') {
        try { if (typeof n.pause === 'function') n.pause(); } catch (_) {}
        n.removeAttribute('autoplay');
        n.muted = true;
      } else if (tag === 'IFRAME') {
        n.removeAttribute('src');
        n.removeAttribute('srcdoc');
      } else if (tag === 'CANVAS') {
        const srcC = srcCanvases[canvasIdx++];
        if (srcC && srcC.width > 0 && srcC.height > 0) {
          try {
            n.width = srcC.width;
            n.height = srcC.height;
            const ctx2d = n.getContext && n.getContext('2d');
            if (ctx2d) ctx2d.drawImage(srcC, 0, 0);
          } catch (_) {}
        }
      }
    }
    return { el: ghost, scrollOffsets };
  }
  function mountLeaveGhost(captured, stage) {
    if (!captured || !captured.el || !stage) return;
    const ghost = captured.el;
    stage.appendChild(ghost);
    if (captured.scrollOffsets && captured.scrollOffsets.length) {
      const ghostScrollers = ghost.querySelectorAll(VIEW_GHOST_SCROLL_SEL);
      for (let i = 0; i < captured.scrollOffsets.length; i++) {
        const [idx, top, left] = captured.scrollOffsets[i];
        const gsc = ghostScrollers[idx];
        if (gsc) { gsc.scrollTop = top; gsc.scrollLeft = left; }
      }
    }
    leaveGhostTimer = setTimeout(() => {
      leaveGhostTimer = 0;
      if (ghost.isConnected) ghost.remove();
    }, 160);
  }
  MH.route = function () {
    if (!MH.model || !MH.model.ready) return;
    const r = MH.parseHash(location.hash);
    if (r.name === 'inbox' || r.name === 'board') { MH.go('#/home', { replace: true }); return; }
    let view = MH.views[r.name];
    if (!view) { r.name = 'home'; r.params = {}; view = MH.views.home; }
    if (r.name === 'task' && r.params.sub === 'flow') { MH.go('#/task/' + encodeURIComponent(r.params.id), { replace: true }); return; }
    if (r.name === 'task' && !(MH.model && MH.model.session(r.params.id))) { MH.go('#/home', { replace: true }); return; }
    const prev = MH.state.route;
    const sameView = current && current.name === r.name && JSON.stringify(prev.params) === JSON.stringify(r.params);
    if (sameView) { if (current.view.update) current.view.update(r.params); MH.emit('route', r); return; }
    const reuseShell = current && current.name === r.name && typeof current.view.canUpdate === 'function' && current.view.canUpdate(prev.params, r.params);
    if (reuseShell) {
      MH.menu.close(true);
      MH.state.route = r;
      try { if (typeof current.view.update === 'function') current.view.update(r.params, prev.params); } catch (err) { console.error(err); }
      MH.emit('route', r);
      return;
    }
    const host = MH.$('#view');
    const stage = host && host.parentNode;
    const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
    const prevName = current ? current.name : null;
    clearLeaveGhosts(stage);
    const ghostSnap = !reduced && current && host && stage ? captureLeaveGhost(host, stage) : null;
    if (current && current.view.unmount) { try { current.view.unmount(); } catch (err) { console.error(err); } }
    MH.menu.close(true);
    MH.state.route = r;
    host.innerHTML = view.render(r.params) || '';
    const enterFlip = host.dataset.enterFlip === 'a' ? 'b' : 'a';
    host.dataset.enterFlip = enterFlip;
    host.dataset.switchKind = prevName === 'task' && r.name === 'task' ? 'thread' : 'view';
    host.classList.remove('view-enter', 'view-enter-a', 'view-enter-b');
    if (!reduced) {
      host.classList.add('view-enter', 'view-enter-' + enterFlip);
      if (ghostSnap) mountLeaveGhost(ghostSnap, stage);
    }
    host.dataset.view = r.name;
    current = { name: r.name, view };
    if (view.mount) { try { view.mount(host, r.params); } catch (err) { console.error(err); } }
    MH.emit('route', r);
  };
  window.addEventListener('hashchange', () => MH.route());

  /* 站内链接（href="#/…"）交给标签页：普通点击在当前标签页打开，Ctrl/⌘ 或中键在新标签页打开 */
  function linkTarget(e) {
    if (e.defaultPrevented) return null;
    const a = e.target.closest && e.target.closest('a[href^="#/"]');
    if (!a || a.target === '_blank') return null;
    const act = e.target.closest('[data-action]');
    if (act && act !== a && a.contains(act)) return null;
    return a;
  }
  document.addEventListener('click', (e) => {
    if (e.button !== 0) return;
    const a = linkTarget(e);
    if (!a) return;
    e.preventDefault();
    const newTab = e.ctrlKey || e.metaKey;
    MH.go(a.getAttribute('href'), { newTab, background: newTab });
  });
  document.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const a = linkTarget(e);
    if (!a) return;
    e.preventDefault();
    MH.go(a.getAttribute('href'), { newTab: true, background: true });
  });

  /* ================= 菜单 ================= */
  /** 共享浮层定位：贴着触发元素，支持 top/bottom/left/right 四个方向；空间不够且对侧更宽才翻转；
   *  max-height = min(maxH, 可用空间 - 边距)，内部滚动；align start/end/center；精确计算锚点 --origin 与方向位移 --pop-x/--pop-y */
  MH.placePopover = function (el, anchor, o) {
    o = o || {};
    const rawA = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : anchor;
    const aW = rawA.width != null ? rawA.width : Math.max(0, (rawA.right || 0) - (rawA.left || 0));
    const aH = rawA.height != null ? rawA.height : Math.max(0, (rawA.bottom || 0) - (rawA.top || 0));
    const a = {
      left: rawA.left || 0,
      top: rawA.top || 0,
      right: rawA.right != null ? rawA.right : (rawA.left || 0) + aW,
      bottom: rawA.bottom != null ? rawA.bottom : (rawA.top || 0) + aH,
      width: aW,
      height: aH
    };
    const vw = document.documentElement.clientWidth || window.innerWidth, vh = document.documentElement.clientHeight || window.innerHeight, gap = o.gap != null ? o.gap : 6, pad = o.pad != null ? o.pad : 8;
    const cap = o.maxH || 520;
    const travel = o.travel != null ? o.travel : 12;
    const maxWCap = Math.max(160, vw - pad * 2);
    const cs = getComputedStyle(el);
    if (cs.overflow === 'visible' || cs.overflowY === 'visible') el.style.overflowY = 'auto';
    let side = o.side || 'bottom';
    if (side === 'left' || side === 'right') {
      const capH = Math.max(100, Math.min(cap, vh - pad * 2));
      el.style.maxHeight = Math.floor(capH) + 'px';
      el.style.maxWidth = Math.floor(o.maxW != null ? Math.min(o.maxW, maxWCap) : maxWCap) + 'px';
      el.style.left = '0px';
      void el.offsetHeight;
      let mw = el.offsetWidth, mh = el.offsetHeight;
      const spaceLeft = Math.max(0, a.left - gap - pad), spaceRight = Math.max(0, vw - a.right - gap - pad);
      if (side === 'right' && mw > spaceRight && spaceLeft > spaceRight) side = 'left';
      else if (side === 'left' && mw > spaceLeft && spaceRight > spaceLeft) side = 'right';
      if (side === 'right' && spaceRight < 96 && spaceLeft > spaceRight) side = 'left';
      else if (side === 'left' && spaceLeft < 96 && spaceRight > spaceLeft) side = 'right';
      const roomW = side === 'right' ? spaceRight : spaceLeft;
      const maxFitW = roomW >= 140 ? roomW : Math.max(120, vw - pad * 2);
      if (mw > maxFitW) {
        el.style.maxWidth = Math.floor(maxFitW) + 'px';
        void el.offsetHeight;
        mw = el.offsetWidth;
        mh = el.offsetHeight;
      }
      let left = side === 'right' ? a.right + gap : a.left - gap - mw;
      left = Math.max(pad, Math.min(left, vw - mw - pad));
      let top = o.align === 'end' ? a.bottom - mh : o.align === 'center' ? a.top + a.height / 2 - mh / 2 : a.top;
      top = Math.max(pad, Math.min(top, vh - mh - pad));
      el.style.left = Math.round(left) + 'px';
      el.style.top = Math.round(top) + 'px';
      const anchorCy = a.top + a.height / 2;
      const oy = mh > 0 && Number.isFinite(anchorCy)
        ? Math.max(12, Math.min(Math.max(12, mh - 12), Math.round(anchorCy - top))) + 'px'
        : (o.align === 'end' ? '100%' : o.align === 'center' ? '50%' : '0%');
      el.style.setProperty('--origin', (side === 'right' ? '0% ' : '100% ') + oy);
      el.style.setProperty('--anchor-y', oy);
      el.style.removeProperty('--anchor-x');
      el.style.setProperty('--pop-x', (side === 'right' ? -travel : travel) + 'px');
      el.style.setProperty('--pop-y', '0px');
      el.dataset.side = side;
      return side;
    }
    el.style.maxWidth = Math.floor(o.maxW != null ? Math.min(o.maxW, maxWCap) : maxWCap) + 'px';
    el.style.left = '0px';
    const prevScrollTop = el.scrollTop || 0;
    const prevMaxH = el.style.maxHeight;
    if (prevMaxH && prevMaxH !== 'none') el.style.maxHeight = 'none';
    const natural = Math.max(el.scrollHeight, el.offsetHeight);
    const above = Math.max(0, a.top - gap - pad), below = Math.max(0, vh - a.bottom - gap - pad);
    const want = Math.min(natural, cap);
    /* Prefer the requested side; flip only when it cannot fit and the other side has more room. */
    if (side === 'top' && want > above && below > above) side = 'bottom';
    else if (side === 'bottom' && want > below && above > below) side = 'top';
    /* Tiny preferred side (short stacked panes): flip to the larger side. */
    if (side === 'top' && above < 96 && below > above) side = 'bottom';
    else if (side === 'bottom' && below < 96 && above > below) side = 'top';
    let room = Math.floor(Math.max(100, Math.min(cap, side === 'top' ? above : below)));
    let mh = Math.min(natural || room, room);
    let top;
    if (side === 'top') {
      top = a.top - gap - mh;
      if (top < pad) {
        room = Math.floor(Math.max(100, a.top - gap - pad));
        mh = Math.min(natural || room, room);
        top = Math.max(pad, a.top - gap - mh);
      }
      /* Never cover the trigger row: keep menu bottom at or above a.top - gap. */
      if (top + mh > a.top - gap) {
        room = Math.floor(Math.max(100, a.top - gap - Math.max(pad, top)));
        mh = Math.min(natural || room, room);
        top = a.top - gap - mh;
        if (top < pad) top = pad;
      }
    } else {
      top = a.bottom + gap;
      if (top + mh > vh - pad) {
        room = Math.floor(Math.max(100, vh - pad - top));
        mh = Math.min(natural || room, room);
      }
      /* Never cover the trigger row from below. */
      if (top < a.bottom + gap) top = a.bottom + gap;
    }
    el.style.maxHeight = room + 'px';
    if (prevScrollTop > 0) {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.min(prevScrollTop, maxScroll);
    }
    const mw = el.offsetWidth;
    let left = o.align === 'end' ? a.right - mw : o.align === 'center' ? a.left + a.width / 2 - mw / 2 : a.left;
    left = Math.max(pad, Math.min(left, vw - mw - pad));
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
    const anchorCx = a.left + a.width / 2;
    const ox = mw > 0 && Number.isFinite(anchorCx)
      ? Math.max(12, Math.min(Math.max(12, mw - 12), Math.round(anchorCx - left))) + 'px'
      : (o.align === 'end' ? 'right' : 'left');
    el.style.setProperty('--origin', ox + ' ' + (side === 'bottom' ? '0%' : '100%'));
    el.style.setProperty('--anchor-x', ox);
    el.style.removeProperty('--anchor-y');
    el.style.setProperty('--pop-x', '0px');
    el.style.setProperty('--pop-y', (side === 'top' ? travel : -travel) + 'px');
    el.dataset.side = side;
    return side;
  };

  MH.menu = (function () {
    let st = null, sub = null, subCloseTimer = null, subOpenTimer = null, docTimer = null, openingFromHover = false;

    function itemHtml(it, i, state) {
      state = state || st;
      if (it.type === 'label') return '<div class="menu-label">' + esc(it.title) + '</div>';
      if (it.type === 'sep') return '<div class="menu-sep" role="separator"></div>';
      if (it.type === 'html') return it.html;
      // listbox：焦点留在输入框里的联想列表（@ / 提示词），用 aria-activedescendant 指向当前项
      const lb = !!state.opts.listbox;
      const role = lb ? 'option' : it.checked != null ? 'menuitemradio' : 'menuitem';
      return '<div class="menu-item' + (it.danger ? ' btn-danger' : '') + '" role="' + role + '" id="' + state.el.id + '-' + i + '" tabindex="-1" data-mi="' + i + '"' +
        (lb ? ' aria-selected="false"' + (it.checked ? ' data-checked="true"' : '') : it.checked != null ? ' aria-checked="' + !!it.checked + '"' : '') + (it.disabled ? ' aria-disabled="true"' : '') +
        (!lb && typeof it.submenu === 'function' ? ' aria-haspopup="menu" aria-expanded="false"' : '') +
        (it.tip ? ' data-tip="' + esc(it.tip) + '"' : '') + '>' +
        (it.icon || '') +
        '<span class="mi-main"><span class="mi-title">' + esc(it.title) + '</span>' + (it.desc ? '<span class="mi-desc">' + esc(it.desc) + '</span>' : '') + '</span>' +
        (it.meta ? '<span class="mi-meta">' + it.meta + '</span>' : '') +
        (it.kbd ? MH.kbd(it.kbd) : '') +
        (it.checked != null ? MH.icon('check', 'mi-check') : '') +
        (!lb && typeof it.submenu === 'function' ? MH.icon('chevron-right', 'mi-submenu-arrow') : '') +
        '</div>';
    }

    function render(state) {
      state = state || st;
      if (state === st) closeSubmenu();
      const q = state.query.trim().toLowerCase();
      const pinned = state.opts.pinnedFooter && !state.opts.listbox && state.pinned;
      const items = [], pinnedItems = [];
      let listHtml = '', pinnedHtml = '';
      for (let i = 0; i < state.items.length; i++) {
        const it = state.items[i];
        if (pinned && it.pinned === true) {
          pinnedItems.push(it);
          pinnedHtml += itemHtml(it, i, state);
          continue;
        }
        if (q && (it.type || !(it.title + ' ' + (it.desc || '') + ' ' + (it.keywords || '')).toLowerCase().includes(q))) continue;
        items.push(it);
        listHtml += itemHtml(it, i, state);
      }
      state.visible = pinnedItems.length ? items.concat(pinnedItems) : items;
      state.list.innerHTML = listHtml || '<div class="menu-empty">' + esc(state.opts.empty || '没有匹配的结果') + '</div>';
      if (pinned) {
        state.pinned.innerHTML = pinnedHtml;
        state.pinned.hidden = !pinnedItems.length;
      }
      state._activeEl = null;
      const els = (state._selectable = MH.$$('.menu-item:not([aria-disabled="true"])', state.opts.pinnedFooter && !state.opts.listbox && state.pinned ? state.el : state.list));
      state.active = -1;
      if (els.length && (q || state.opts.autoActive !== false)) {
        const checked = els.findIndex((el) => el.getAttribute('aria-checked') === 'true' || el.dataset.checked === 'true');
        const initialIdx = !q && checked >= 0 ? checked : 0;
        setActive(initialIdx, state, initialIdx === 0);
      } else markActive(null, state);
    }

    function selectable(state) {
      state = state || st;
      if (state._selectable) return state._selectable;
      return MH.$$('.menu-item:not([aria-disabled="true"])', state.opts.pinnedFooter && !state.opts.listbox && state.pinned ? state.el : state.list);
    }
    function markActive(el, state) {
      state = state || st;
      const prev = state._activeEl;
      if (prev && prev !== el) {
        prev.classList.toggle('is-active', false);
        if (state.opts.listbox) prev.setAttribute('aria-selected', 'false');
      }
      if (el) {
        el.classList.toggle('is-active', true);
        if (state.opts.listbox) el.setAttribute('aria-selected', 'true');
      }
      state._activeEl = el || null;
      if (state.opts.onActive) state.opts.onActive(el);
    }
    function setActive(i, state, skipScroll) {
      state = state || st;
      const els = selectable(state);
      if (!els.length) { state.active = -1; markActive(null, state); return; }
      state.active = (i + els.length) % els.length;
      const el = els[state.active];
      markActive(el, state);
      if (!skipScroll) el.scrollIntoView({ block: 'nearest' });
      const focusedRow = document.activeElement && document.activeElement.closest && document.activeElement.closest('.menu-item');
      if (state.opts.focus !== false && (!state.search || focusedRow && state.el.contains(focusedRow))) el.focus({ preventScroll: true });
    }
    function choose(el, state) {
      state = state || st;
      if (!el) el = selectable(state)[state.active];
      if (!el) return;
      const it = state.items[+el.dataset.mi];
      if (!it || it.disabled) return;
      if (state === st && !state.opts.listbox && typeof it.submenu === 'function') { requestSubmenu(el, it); return; }
      const root = st;
      const keep = state.opts.onSelect && state.opts.onSelect(it, el) === false;
      if (!keep && st === root && (state === st || state === sub)) close();
    }

    function clearSubTimers() { clearTimeout(subCloseTimer); clearTimeout(subOpenTimer); subCloseTimer = subOpenTimer = null; }
    function closeSubmenu(focusParent) {
      clearSubTimers();
      if (!sub) return;
      const s = sub; sub = null;
      const returnFocus = focusParent === true || focusParent !== false && s.el.contains(document.activeElement);
      s.anchor.setAttribute('aria-expanded', 'false'); s.anchor.removeAttribute('aria-controls');
      s.bridge.remove();
      if (MH.motion && MH.motion.leavePopover) MH.motion.leavePopover(s.el, 150);
      else {
        const leaveMs = (MH.motion && MH.motion.reduced && MH.motion.reduced()) ? 0 : 150;
        if (leaveMs) { s.el.classList.add('is-leaving'); s.el.style.pointerEvents = 'none'; setTimeout(() => s.el.remove(), leaveMs); }
        else s.el.remove();
      }
      if (s.opts.onClose) s.opts.onClose();
      if (returnFocus && st === s.root && s.anchor.isConnected) s.anchor.focus({ preventScroll: true });
    }
    function delaySubClose() {
      clearTimeout(subOpenTimer); clearTimeout(subCloseTimer);
      const expected = sub;
      if (expected) subCloseTimer = setTimeout(() => { if (sub === expected) closeSubmenu(); }, 220);
    }
    function requestSubmenu(row, item, hover) {
      clearSubTimers();
      if (!st || st.opts.listbox || !st.el.contains(row) || item.disabled || typeof item.submenu !== 'function') return;
      if (sub && sub.anchor === row) {
        if (!hover && sub.opts.focus !== false) (selectable(sub)[sub.active] || sub.el).focus({preventScroll:true});
        return;
      }
      const root = st;
      closeSubmenu(); if (st !== root) return;
      openingFromHover = !!hover;
      try { item.submenu(row); } finally { openingFromHover = false; }
    }
    function positionSubmenu(s) {
      if (!s.anchor.isConnected || st !== s.root) { closeSubmenu(); return; }
      const margin = 12, gap = 4, vw = document.documentElement.clientWidth || window.innerWidth, vh = document.documentElement.clientHeight || window.innerHeight;
      const parentEl = s.root.el, parentVisual = parentEl.getBoundingClientRect();
      // 使用布局外框，并还原父菜单入场缩放，快速点击也不留下动画中的偏移。
      const parent = {left:parseFloat(parentEl.style.left), top:parseFloat(parentEl.style.top),
        width:parentEl.offsetWidth || parentVisual.width, height:parentEl.offsetHeight || parentVisual.height};
      const scaleY = parentVisual.height / parent.height || 1;
      const rowVisual = s.anchor.getBoundingClientRect();
      const row = {top:parent.top + (rowVisual.top - parentVisual.top) / scaleY,
        bottom:parent.top + (rowVisual.bottom - parentVisual.top) / scaleY};
      const upward = parentEl.dataset.side === 'top';
      const alignRowTop = !!s.opts.alignRowTop;
      s.el.style.maxWidth = Math.max(0, vw - margin * 2) + 'px';
      s.el.style.maxHeight = Math.max(0, Math.min(vh - margin * 2, alignRowTop ? vh - margin * 2 : (upward ? row.bottom - margin : vh - row.top - margin))) + 'px';
      const visual = s.el.getBoundingClientRect();
      // 入场缩放不改变布局尺寸，避免动画结束后越过视口边缘。
      const box = {width:s.el.offsetWidth || visual.width, height:s.el.offsetHeight || visual.height};
      let left = parent.left + parent.width + gap;
      const rightSpace = vw - margin - left;
      const flipped = s.opts.preferRight
        ? rightSpace < Math.min(box.width, 136)
        : left + box.width > vw - margin;
      if (flipped) left = parent.left - box.width - gap;
      left = Math.max(margin, Math.min(left, vw - box.width - margin));
      const wantTop = alignRowTop ? row.top - 6 : (upward ? row.bottom - box.height : row.top);
      const top = Math.max(margin, Math.min(wantTop, vh - box.height - margin));
      s.el.style.left = Math.round(left) + 'px'; s.el.style.top = Math.round(top) + 'px';
      const rowCy = (row.top + row.bottom) / 2;
      const soy = box.height > 0 && Number.isFinite(rowCy)
        ? Math.max(12, Math.min(Math.max(12, box.height - 12), Math.round(rowCy - top))) + 'px'
        : (alignRowTop ? '0%' : (upward ? '100%' : '0%'));
      s.el.style.setProperty('--origin', (flipped ? '100% ' : '0% ') + soy);
      s.el.style.setProperty('--anchor-y', soy);
      s.el.style.setProperty('--pop-x', flipped ? '8px' : '-8px');
      s.el.style.setProperty('--pop-y', '0px');
      s.el.dataset.side = flipped ? 'left' : 'right';
      const bridgeLeft = flipped ? left + box.width - 1 : parent.left + parent.width - 1;
      const bridgeRight = flipped ? parent.left + 1 : left + 1;
      const separated = flipped ? left + box.width <= parent.left : left >= parent.left + parent.width;
      Object.assign(s.bridge.style, {left:Math.min(bridgeLeft, bridgeRight) + 'px', top:Math.min(top, row.top) + 'px',
        width:(separated ? Math.max(2, Math.abs(bridgeRight - bridgeLeft)) : 0) + 'px', height:Math.max(top + box.height, row.bottom) - Math.min(top, row.top) + 'px'});
    }
    function openSubmenu(row, opts) {
      if (!st || st.opts.listbox || !row || !st.el.contains(row) || row.getAttribute('aria-disabled') === 'true') return null;
      if (sub && sub.anchor === row && !opts.reopen) { clearSubTimers(); return api; }
      const root = st;
      closeSubmenu(); if (st !== root) return null;
      const hover = openingFromHover;
      const el = document.createElement('div'), bridge = document.createElement('div');
      el.className = 'menu menu-submenu' + (opts.className ? ' ' + opts.className : ''); el.id = MH.uid('submenu'); el.tabIndex = -1;
      el.setAttribute('role', 'menu'); if (opts.label) el.setAttribute('aria-label', opts.label);
      if (opts.width) el.style.width = opts.width + 'px';
      el.innerHTML = (opts.header || '') + '<div class="menu-list"></div>' + (opts.footer || '');
      bridge.className = 'menu-submenu-gap'; bridge.setAttribute('aria-hidden', 'true');
      document.body.appendChild(bridge); document.body.appendChild(el);
      const s = sub = {el, bridge, root:st, anchor:row, opts:{...opts}, items:opts.items || [], query:'', active:-1, list:el.querySelector('.menu-list'), search:null};
      row.setAttribute('aria-haspopup', 'menu'); row.setAttribute('aria-expanded', 'true'); row.setAttribute('aria-controls', el.id);
      const allowFocus = s.opts.focus;
      if (hover) s.opts.focus = false;
      try { render(s); } finally { s.opts.focus = allowFocus; }
      positionSubmenu(s);
      el.addEventListener('mousemove', e => {
        const item = e.target.closest('.menu-item:not([aria-disabled="true"])');
        if (sub !== s || !item) return;
        const idx = selectable(s).indexOf(item);
        if (idx !== s.active) { s.active = idx; markActive(item, s); }
      });
      el.addEventListener('click', e => { e.stopPropagation(); if (sub !== s) return; const item = e.target.closest('.menu-item:not([aria-disabled="true"])'); if (item) choose(item, s); });
      el.addEventListener('keydown', e => { if (sub === s && onKey(e)) e.stopPropagation(); });
      [el, bridge].forEach(node => { node.addEventListener('mouseenter', () => { if (sub === s) clearSubTimers(); }); node.addEventListener('mouseleave', () => { if (sub === s) delaySubClose(); }); });
      if (!hover && opts.focus !== false) (selectable(s)[s.active] || el).focus({preventScroll:true});
      if (opts.onOpen) opts.onOpen(el);
      return api;
    }
    function onAncestorScroll(e) { if (sub && !(e.target && e.target.nodeType && sub.el.contains(e.target))) closeSubmenu(); }

    function position() {
      MH.placePopover(st.el, st.anchor, { side: st.opts.side, align: st.opts.align, gap: st.opts.gap, maxH: st.opts.maxHeight });
    }

    function onKey(e) {
      if (!st) return false;
      const state = sub && sub.el.contains(e.target) ? sub : st;
      if (sub && (e.key === 'Escape' || state === sub && e.key === 'ArrowLeft')) { e.preventDefault(); e.stopPropagation(); closeSubmenu(true); return true; }
      if (e.key === 'ArrowRight' && state === st && !st.opts.listbox) {
        const targetRow = e.target && e.target.closest && e.target.closest('.menu-item');
        const row = targetRow && st.el.contains(targetRow) ? targetRow : selectable()[st.active];
        const item = row && st.items[+row.dataset.mi];
        if (item && !item.disabled && typeof item.submenu === 'function') { e.preventDefault(); e.stopPropagation(); requestSubmenu(row, item); return true; }
      }
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(state.active + 1, state); return true; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setActive(state.active < 0 ? -1 : state.active - 1, state); return true; }
      if (e.key === 'Enter' || (e.key === 'Tab' && state.opts.tabSelects)) {
        if (e.isComposing || e.keyCode === 229) return false;
        const targetRow = e.target && e.target.closest && e.target.closest('.menu-item');
        if (targetRow && state.el.contains(targetRow)) {
          e.preventDefault();
          if (targetRow.getAttribute('aria-disabled') !== 'true' && !targetRow.disabled) choose(targetRow, state);
          return true;
        }
        if (state.active < 0) return false;
        e.preventDefault(); choose(null, state); return true;
      }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return true; }
      if (e.key === 'Tab') { close(true); return false; }
      return false;
    }

    function onDocDown(e) {
      if (!st) return;
      if (st.el.contains(e.target)) return;
      if (sub && (sub.el.contains(e.target) || sub.bridge.contains(e.target))) return;
      if (st.anchor.contains && st.anchor.contains(e.target)) return;
      close(true);
    }

    function open(anchor, opts) {
      if (st && st.anchor === anchor && !opts.reopen) { close(); return null; }
      close(true);
      const el = document.createElement('div');
      el.className = 'menu' + (opts.className ? ' ' + opts.className : '');
      el.id = MH.uid('menu');
      el.setAttribute('role', opts.listbox ? 'listbox' : 'menu');
      if (opts.label) el.setAttribute('aria-label', opts.label);
      if (opts.width) el.style.width = opts.width + 'px';
      el.innerHTML = (opts.header != null ? '<div class="menu-head-slot">' + opts.header + '</div>' : '') + (opts.search ? '<div class="menu-search"><div class="search-field">' + MH.icon('search') + '<input class="input" type="text" placeholder="' + esc(opts.placeholder || '搜索') + '" aria-label="' + esc(opts.placeholder || '搜索') + '"></div></div>' : '') +
        '<div class="menu-list"></div>' + (opts.pinnedFooter && !opts.listbox ? '<div class="menu-pinned"></div>' : '') + (opts.footer != null ? '<div class="menu-foot-slot">' + opts.footer + '</div>' : '');
      document.body.appendChild(el);
      st = { el, anchor, opts, items: opts.items || [], query: '', active: -1, head: el.querySelector('.menu-head-slot'), foot: el.querySelector('.menu-foot-slot'), list: el.querySelector('.menu-list'), pinned:el.querySelector('.menu-pinned'), search: el.querySelector('.menu-search input') };
      const root = st;
      if (anchor.setAttribute && opts.expand !== false) anchor.setAttribute('aria-expanded', 'true');
      render();
      position();
      el.addEventListener('mousemove', (e) => {
        if (st !== root) return;
        const it = e.target.closest('.menu-item');
        if (!it || it.getAttribute('aria-disabled') === 'true') { clearTimeout(subOpenTimer); if (it) closeSubmenu(); return; }
        clearTimeout(subCloseTimer);
        const i = selectable().indexOf(it);
        if (i !== st.active) { st.active = i; markActive(it); }
        const item = st.items[+it.dataset.mi];
        if (item && !st.opts.listbox && typeof item.submenu === 'function') {
          if (!sub || sub.anchor !== it) { clearTimeout(subOpenTimer); subOpenTimer = setTimeout(() => { if (st === root && it.isConnected) requestSubmenu(it, item, true); }, 120); }
        } else closeSubmenu();
      });
      el.addEventListener('mouseenter', () => { if (st === root) clearTimeout(subCloseTimer); });
      el.addEventListener('mouseleave', () => { if (st === root) delaySubClose(); });
      el.addEventListener('click', (e) => {
        if (st !== root) return;
        const it = e.target.closest('.menu-item');
        if (it && it.getAttribute('aria-disabled') !== 'true') choose(it);
      });
      el.addEventListener('keydown', (e) => { if (st === root) onKey(e); });
      if (st.search) {
        st.search.addEventListener('input', () => { if (st !== root) return; st.query = st.search.value; render(); position(); });
        if (opts.focus !== false) st.search.focus();
      } else if (opts.focus !== false) {
        const els = selectable();
        (els[st.active] || els[0] || el).focus({ preventScroll: true });
      }
      docTimer = setTimeout(() => { if (st === root) document.addEventListener('pointerdown', onDocDown, true); }, 0);
      window.addEventListener('scroll', onAncestorScroll, true);
      if (opts.onOpen) opts.onOpen(el);
      return api;
    }

    function close(silent) {
      if (!st) return;
      const s = st;
      const prevActive = document.activeElement;
      const wasInMenu = !!(prevActive && (s.el.contains(prevActive) || (sub && sub.el.contains(prevActive))));
      closeSubmenu(false); clearTimeout(docTimer); docTimer = null;
      st = null;
      document.removeEventListener('pointerdown', onDocDown, true);
      window.removeEventListener('scroll', onAncestorScroll, true);
      if (s.anchor.setAttribute && s.opts.expand !== false) s.anchor.setAttribute('aria-expanded', 'false');
      if (MH.motion && MH.motion.leavePopover) MH.motion.leavePopover(s.el, 150);
      else {
        const leaveMs = (MH.motion && MH.motion.reduced && MH.motion.reduced()) ? 0 : 150;
        if (leaveMs) { s.el.classList.add('is-leaving'); s.el.style.pointerEvents = 'none'; setTimeout(() => s.el.remove(), leaveMs); }
        else s.el.remove();
      }
      if (s.opts.onClose) s.opts.onClose();
      // 选中后焦点已被移到别处（例如预填输入框）就不再拉回触发按钮
      const a = document.activeElement;
      const movedByClose = !!(a && a !== prevActive && a !== document.body && !s.el.contains(a));
      const lost = !movedByClose && (wasInMenu || !a || a === document.body || s.el.contains(a));
      if (!silent && lost && s.opts.focus !== false && s.anchor.focus && s.anchor.isConnected !== false) s.anchor.focus({ preventScroll: true });
    }

    function setQuery(q) { if (!st) return; st.query = q; render(); position(); }
    function update(items, options) {
      options = options || {};
      if (!st || !Array.isArray(items) || options.expectedAnchor && st.anchor !== options.expectedAnchor || options.expectedElement && st.el !== options.expectedElement) return false;
      closeSubmenu();
      const focused = document.activeElement;
      const focusedRow = focused && focused.closest && focused.closest('.menu-item');
      const hadRowFocus = !!(focusedRow && st.el.contains(focusedRow));
      const activeRow = hadRowFocus ? focusedRow : selectable()[st.active];
      const activeItem = activeRow && st.items[+activeRow.dataset.mi];
      const activeKey = activeRow && activeRow.dataset.menuKey;
      const scrollTop = st.list.scrollTop, rootScrollTop = st.el.scrollTop, allowFocus = st.opts.focus;
      if (options.empty != null) st.opts.empty = options.empty;
      if (options.width && st.opts.width !== options.width) {
        st.opts.width = options.width;
        st.el.style.width = options.width + 'px';
      }
      if (options.header !== undefined && st.head && st.head.innerHTML !== options.header) st.head.innerHTML = options.header;
      if (options.footer !== undefined && st.foot && st.foot.innerHTML !== options.footer) st.foot.innerHTML = options.footer;
      if (options.anchor && options.anchor !== st.anchor) {
        if (st.anchor.setAttribute && st.opts.expand !== false) st.anchor.setAttribute('aria-expanded', 'false');
        st.anchor = options.anchor;
        if (st.anchor.setAttribute && st.opts.expand !== false) st.anchor.setAttribute('aria-expanded', 'true');
      }
      if (items === st.items) { position(); return true; }
      st.items = items;
      // Keep the existing menu/search node and query. Updating metadata must not take focus.
      st.opts.focus = false;
      try { render(); } finally { st.opts.focus = allowFocus; }
      const rows = selectable();
      const matching = (activeKey && rows.find(row => row.dataset.menuKey === activeKey)) || (activeItem && rows.find((row) => {
        const item = st.items[+row.dataset.mi];
        return item && item.id != null && item.id === activeItem.id;
      }));
      if (matching) { st.active = rows.indexOf(matching); markActive(matching); }
      st.list.scrollTop = scrollTop;
      if (hadRowFocus && (matching || rows[st.active])) (matching || rows[st.active]).focus({ preventScroll: true });
      position();
      st.el.scrollTop = rootScrollTop;
      return true;
    }
    const api = { open, openSubmenu, closeSubmenu, close, update, onKey, setQuery, isOpen: () => !!st, anchor: () => st && st.anchor, reposition: () => st && position() };
    // 跟着输入框走的联想列表在窗口缩放时只重新定位，其他菜单照旧收起
    window.addEventListener('resize', () => { if (st && st.opts.listbox) position(); else close(true); });
    return api;
  })();

  /* ================= 提示 =================
     data-tip="文字"，可选 data-kbd="Ctrl K"。悬停 450ms 出现，相邻元素间连续浏览时立即出现。 */
  (function () {
    let tipEl = null, timer = null, target = null, lastHide = 0;
    function show(el) {
      hide();
      target = el;
      tipEl = document.createElement('div');
      tipEl.className = 'tooltip';
      tipEl.setAttribute('role', 'tooltip');
      const keys = el.dataset.kbd ? MH.kbd(el.dataset.kbd.split(' ')) : '';
      tipEl.innerHTML = '<span>' + esc(el.dataset.tip) + '</span>' + keys;
      document.body.appendChild(tipEl);
      const r = el.getBoundingClientRect(), tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
      const nativeSlot = window.mhDesktop && typeof window.mhDesktop.browserLayout === 'function'
        ? document.querySelector('.br-native-slot[data-native-browser-slot="true"]')
        : null;
      const sr = nativeSlot && typeof nativeSlot.getBoundingClientRect === 'function' ? nativeSlot.getBoundingClientRect() : null;
      const hasNative = !!(sr && sr.width > 16 && sr.height > 16);
      let place = el.dataset.tipSide || (r.bottom + th + 10 > window.innerHeight ? 'top' : 'bottom');
      if (hasNative && !el.dataset.tipSide && place === 'bottom' && r.bottom <= sr.top + 12 && r.bottom + th + 10 > sr.top) {
        place = 'top';
      }
      let top = place === 'top' ? r.top - th - 6 : (place === 'right' || place === 'left') ? r.top + r.height / 2 - th / 2 : r.bottom + 6;
      let left = place === 'right' ? r.right + 8 : place === 'left' ? r.left - tw - 8 : r.left + r.width / 2 - tw / 2;
      left = Math.max(6, Math.min(left, window.innerWidth - tw - 6));
      top = Math.max(6, Math.min(top, window.innerHeight - th - 6));
      if (hasNative && left < sr.right && left + tw > sr.left && top < sr.bottom && top + th > sr.top) {
        if (r.bottom <= sr.top + 12 && sr.top - th - 4 >= 4) {
          top = Math.max(4, Math.min(r.top - th - 6, sr.top - th - 4));
          place = 'top';
        } else if (r.left >= sr.right - 4 && sr.right + 4 + tw <= window.innerWidth - 4) {
          left = sr.right + 4;
        } else if (r.right <= sr.left + 4 && sr.left - 4 - tw >= 4) {
          left = sr.left - tw - 4;
        }
      }
      tipEl.style.top = Math.round(top) + 'px';
      tipEl.style.left = Math.round(left) + 'px';
      tipEl.style.setProperty('--origin', place === 'top' ? '50% 100%' : place === 'right' ? '0% 50%' : place === 'left' ? '100% 50%' : '50% 0%');
      tipEl.style.setProperty('--pop-x', place === 'right' ? '-5px' : place === 'left' ? '5px' : '0px');
      tipEl.style.setProperty('--pop-y', place === 'top' ? '5px' : place === 'bottom' ? '-5px' : '0px');
    }
    function hide(immediate) {
      if (!tipEl && !timer && !target) return;
      if (timer) { clearTimeout(timer); timer = null; }
      if (tipEl) {
        const prev = tipEl;
        tipEl = null;
        lastHide = Date.now();
        if (immediate || (MH.motion && MH.motion.reduced())) prev.remove();
        else {
          prev.removeAttribute('role');
          prev.setAttribute('aria-hidden', 'true');
          prev.classList.add('is-leaving');
          setTimeout(() => prev.remove(), 130);
        }
      }
      target = null;
    }
    document.addEventListener('pointerover', (e) => {
      const el = e.target.closest('[data-tip]');
      if (!el || el === target) return;
      if (MH.menu.isOpen() && MH.menu.anchor() === el) return;
      clearTimeout(timer);
      if (tipEl) hide(true);
      const delay = Date.now() - lastHide < 400 ? 0 : 450;
      timer = setTimeout(() => { if (el.isConnected && el.matches(':hover')) show(el); }, delay);
    });
    document.addEventListener('pointerout', (e) => {
      const el = e.target.closest('[data-tip]');
      if (el && (!e.relatedTarget || !el.contains(e.relatedTarget))) hide();
    });
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('keydown', hide, true);
    document.addEventListener('scroll', hide, { capture: true, passive: true });
    document.addEventListener('focusin', (e) => {
      const el = e.target.closest && e.target.closest('[data-tip]');
      if (el && el.matches(':focus-visible')) { clearTimeout(timer); timer = setTimeout(() => show(el), 300); }
    });
    document.addEventListener('focusout', hide);
    MH.hideTip = hide;
  })();

  /* ================= 通知 ================= */
  MH.toast = function (text, opts) {
    opts = opts || {};
    const top = opts.position !== 'bottom';
    const sel = top ? '.toast-region.is-top' : '.toast-region:not(.is-top)';
    let region = MH.$(sel);
    if (!region) {
      region = document.createElement('div');
      region.className = top ? 'toast-region is-top' : 'toast-region';
      region.setAttribute('aria-live', 'polite');
      document.body.appendChild(region);
    }
    const strText = String(text == null ? '' : text);
    const validTone = opts.tone === 'ok' || opts.tone === 'warn' || opts.tone === 'err' || opts.tone === 'info' ? opts.tone : '';
    const tone = validTone
      || (opts.icon === 'check-circle' || opts.icon === 'check' ? 'ok'
        : opts.icon === 'alert-triangle' ? 'warn'
        : opts.icon === 'alert-circle' || opts.icon === 'x-circle' ? 'err'
        : opts.icon === 'info' ? 'info'
        : /失败|错误|无法|没能|不可用/.test(strText) ? 'err'
        : /^已(?:复制|保存|完成|清理|恢复|撤销|发送|取消|删除|更新)/.test(strText) ? 'ok'
        : 'info');
    const duration = Number.isFinite(opts.duration) ? opts.duration : 3600;
    if (opts.key) {
      const existing = [...region.children].find((node) => node.dataset && node.dataset.toastKey === String(opts.key));
      if (existing) {
        if (typeof existing._mhToastCleanup === 'function') existing._mhToastCleanup();
        existing.remove();
      }
    } else if (!opts.action) {
      // 连续触发同文案轻提示时直接原地续期，不叠加也不闪烁
      const dup = [...region.children].find((node) => node.dataset
        && !node.dataset.toastKey
        && !node.dataset.toastHasAction
        && node.dataset.toastText === strText
        && node.dataset.tone === tone
        && !(node.classList && node.classList.contains('is-leaving'))
        && typeof node._mhToastReset === 'function');
      if (dup) {
        dup._mhToastReset(duration);
        return dup._mhToastKill || (() => {});
      }
    }
    const initialMultiline = Boolean(opts.multiline || strText.length > 42 || strText.indexOf('\n') >= 0);
    const closable = opts.closable !== undefined
      ? Boolean(opts.closable)
      : Boolean(initialMultiline || duration >= 5000 || (tone === 'err' && strText.length > 42));
    const el = document.createElement('div');
    el.className = 'toast is-' + tone + (initialMultiline ? ' is-multiline' : '') + (closable ? ' has-close' : '');
    el.dataset.tone = tone;
    el.dataset.toastText = strText;
    if (opts.key) el.dataset.toastKey = String(opts.key);
    if (opts.action) el.dataset.toastHasAction = '1';
    el.setAttribute('role', 'status');
    const iconName = opts.icon || (tone === 'ok' ? 'check-circle' : tone === 'warn' ? 'alert-triangle' : tone === 'err' ? 'alert-circle' : '');
    const closeIcon = typeof MH.icon === 'function' ? MH.icon('x', 'ic-xs') : '×';
    el.innerHTML = (iconName ? MH.icon(iconName, 'is-' + tone) : '') + '<span class="toast-msg">' + esc(strText) + '</span>' +
      (opts.action ? '<button class="toast-action" type="button">' + esc(opts.action.label) + '</button>' : '') +
      (closable ? '<button class="toast-close" type="button" aria-label="关闭通知" title="关闭">' + closeIcon + '</button>' : '');
    region.appendChild(el);
    let dead = false;
    let t = null;
    const onOutside = (e) => {
      if (dead) return;
      if (!el.contains(e.target)) kill();
    };
    const onKey = (e) => {
      if (!dead && e.key === 'Escape') kill();
    };
    const cleanup = () => {
      clearTimeout(t);
      if (opts.dismissOnOutsideClick) {
        document.removeEventListener('pointerdown', onOutside, true);
        document.removeEventListener('keydown', onKey, true);
      }
    };
    el._mhToastCleanup = cleanup;
    const kill = () => {
      if (dead) return;
      dead = true;
      cleanup();
      const ms = (MH.motion && MH.motion.reduced && MH.motion.reduced()) ? 0 : 180;
      if (ms) {
        el.classList.add('is-leaving');
        setTimeout(() => el.remove(), ms);
      } else {
        el.remove();
      }
    };
    el._mhToastKill = kill;
    el._mhToastReset = (ms) => {
      if (dead) return;
      clearTimeout(t);
      t = setTimeout(kill, Number.isFinite(ms) ? ms : duration);
    };
    if (!initialMultiline && typeof el.offsetHeight === 'number' && el.offsetHeight > 44) {
      if (el.classList) el.classList.add('is-multiline');
      if (opts.closable !== false && !closable && typeof document.createElement === 'function') {
        const cb = document.createElement('button');
        cb.className = 'toast-close';
        cb.type = 'button';
        cb.setAttribute('aria-label', '关闭通知');
        cb.title = '关闭';
        cb.innerHTML = closeIcon;
        cb.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); kill(); });
        el.appendChild(cb);
        if (el.classList) el.classList.add('has-close');
      }
    }
    const closeBtn = el.querySelector && el.querySelector('.toast-close');
    if (closeBtn && closable) closeBtn.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); kill(); });
    if (opts.action) el.querySelector('.toast-action').addEventListener('click', () => { opts.action.run(); kill(); });
    else if (opts.dismissOnOutsideClick) el.addEventListener('click', kill);
    t = setTimeout(kill, duration);
    el.addEventListener('mouseenter', () => clearTimeout(t));
    el.addEventListener('mouseleave', () => { if (!dead) t = setTimeout(kill, Math.min(duration, 1400)); });
    if (opts.dismissOnOutsideClick) {
      document.addEventListener('pointerdown', onOutside, true);
      document.addEventListener('keydown', onKey, true);
    }
    while (region.children.length > 3) {
      const oldest = region.firstElementChild;
      if (typeof oldest._mhToastCleanup === 'function') oldest._mhToastCleanup();
      oldest.remove();
    }
    return kill;
  };

  /* ================= 弹窗 ================= */
  MH.modal = function (o) {
    const prevFocus = document.activeElement;
    const back = document.createElement('div');
    back.className = 'backdrop';
    const dlg = document.createElement('div');
    dlg.className = 'modal' + (o.className ? ' ' + o.className : '');
    dlg.setAttribute('role', 'dialog');
    dlg.setAttribute('aria-modal', 'true');
    const tid = MH.uid('mt');
    dlg.setAttribute('aria-labelledby', tid);
    if (o.width) dlg.style.width = 'min(' + o.width + 'px, calc(100vw - 32px))';
    dlg.innerHTML = '<div class="modal-head"><div class="grow"><div class="modal-title" id="' + tid + '">' + esc(o.title) + '</div>' +
      (o.desc ? '<div class="modal-desc">' + esc(o.desc) + '</div>' : '') + '</div>' +
      '<button class="icon-btn icon-btn-sm" type="button" data-close aria-label="关闭">' + MH.icon('x') + '</button></div>' +
      '<div class="modal-body">' + (o.body || '') + '</div>' + (o.foot ? '<div class="modal-foot">' + o.foot + '</div>' : '');
    document.body.appendChild(back);
    document.body.appendChild(dlg);
    MH.menu.close(true);
    const isDarkImageLightbox = /\b(?:cmp-image-modal|message-image-modal|pf-video-modal)\b/.test(String(o.className || ''));
    const overlayToken = 'modal:' + tid;
    if (MH.desktopOverlay && typeof MH.desktopOverlay.push === 'function') {
      MH.desktopOverlay.push(overlayToken, {
        backdropEl: back,
        scrim: isDarkImageLightbox ? 'rgba(8, 9, 13, 0.78)' : 'rgba(18, 20, 24, 0.28)',
      });
    }
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (overlayToken && MH.desktopOverlay && typeof MH.desktopOverlay.pop === 'function') {
        MH.desktopOverlay.pop(overlayToken);
      }
      // 真弹窗立即移除（调用方靠 isConnected 判断是否已关），留一个不可交互的影子播退场动画；
      // 含图片时迁移已有子节点而非深克隆，避免对 no-store 原生图片在关闭瞬间多触发一次 HTTP 请求。
      if (!(MH.motion && MH.motion.reduced())) [back, dlg].forEach((node) => {
        if (!node.isConnected) return;
        const moveChildren = node === dlg && typeof node.querySelector === 'function' && !!node.querySelector('img, video');
        const ghost = node.cloneNode(!moveChildren);
        if (moveChildren) {
          while (node.firstChild) ghost.appendChild(node.firstChild);
        }
        ghost.removeAttribute('id'); ghost.removeAttribute('role'); ghost.removeAttribute('aria-modal'); ghost.removeAttribute('aria-labelledby');
        ghost.setAttribute('aria-hidden', 'true'); ghost.inert = true;
        ghost.querySelectorAll('[id]').forEach((x) => x.removeAttribute('id'));
        ghost.classList.add('is-leaving');
        node.after(ghost);
        setTimeout(() => ghost.remove(), 220);
      });
      back.remove(); dlg.remove();
      document.removeEventListener('keydown', onKey, true);
      if (o.onClose) o.onClose();
      if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true });
    };
    const onKey = (e) => {
      if (e.key === 'Escape' && !MH.menu.isOpen()) { e.preventDefault(); e.stopPropagation(); close(); }
      if (e.key === 'Tab') {
        const f = MH.$$('button:not([disabled]), input, textarea, select, [tabindex="0"]', dlg).filter((x) => x.offsetParent !== null);
        if (!f.length) return;
        if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    back.addEventListener('click', close);
    dlg.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) close(); });
    const first = dlg.querySelector('[autofocus], .modal-body input, .modal-body textarea, .modal-foot .btn-primary');
    (first || dlg.querySelector('[data-close]')).focus({ preventScroll: true });
    if (o.onMount) o.onMount(dlg, close);
    return close;
  };

  /** 确认对话框 */
  MH.confirm = function (o) {
    MH.modal({
      title: o.title, desc: o.desc, width: 420,
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
        '<button class="btn ' + (o.danger ? 'btn-danger btn-secondary' : 'btn-primary') + '" type="button" data-ok>' + esc(o.ok || '确定') + '</button>',
      onMount: (dlg, close) => {
        dlg.querySelector('[data-ok]').addEventListener('click', () => { close(); o.onOk && o.onOk(); });
        (o.danger ? dlg.querySelector('.modal-foot [data-close]') : dlg.querySelector('[data-ok]')).focus();
      }
    });
  };

  /* ================= 动效 =================
     列表按 key 增量更新：新行弹入（首次渲染时依次错开），消失的行收起高度后再移除，内容变了的行原地替换不闪动。
     用户选择减少动态效果时直接增删。 */
  MH.motion = (function () {
    const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    function reduced() {
      const m = document.documentElement.dataset.motion;
      return m === 'reduced' || (m !== 'full' && !!(mq && mq.matches));
    }
    let toElTpl = null;
    function toEl(html) {
      if (!toElTpl) toElTpl = document.createElement('template');
      toElTpl.innerHTML = String(html).trim();
      return toElTpl.content.firstElementChild;
    }
    const LEAVE_TRANSITION = 'height var(--dur-snappy) var(--spring-snappy), padding var(--dur-snappy) var(--spring-snappy), margin var(--dur-snappy) var(--spring-snappy), opacity 180ms ease, transform var(--dur-snappy) var(--spring-snappy)';
    function leaveBatch(els) {
      if (!els.length) return;
      if (reduced()) { for (let i = 0; i < els.length; i++) els[i].remove(); return; }
      const live = [], heights = [];
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (!el.isConnected) { el.remove(); continue; }
        live.push(el);
        heights.push(el.getBoundingClientRect().height);
      }
      if (!live.length) return;
      for (let i = 0; i < live.length; i++) {
        const el = live[i];
        el.style.height = heights[i] + 'px';
        el.classList.add('mh-leaving');
        // 写在行内：组件自己的 transition 规则（例如只过渡背景色）会盖掉样式表里的收起过渡
        el.style.transition = LEAVE_TRANSITION;
        el.style.overflow = 'hidden';
      }
      void live[0].offsetHeight;
      for (let i = 0; i < live.length; i++) {
        const el = live[i];
        el.style.opacity = '0';
        el.style.transform = 'scale(.98)';
        el.style.height = '0px';
        el.style.paddingTop = '0px';
        el.style.paddingBottom = '0px';
        el.style.marginTop = '0px';
        el.style.marginBottom = '0px';
        const done = () => el.remove();
        el.addEventListener('transitionend', (e) => { if (e.propertyName === 'height') done(); });
        setTimeout(done, 700);
      }
    }
    function leave(el) {
      if (!el) return;
      leaveBatch([el]);
    }
    function enter(el, i) {
      if (reduced()) return;
      el.style.setProperty('--i', i || 0);
      el.classList.add('mh-enter');
      el.addEventListener('animationend', () => { el.classList.remove('mh-enter'); el.style.removeProperty('--i'); }, { once: true });
    }
    /** items: [{ key, sig, html }]；返回是否有增删 */
    function keyed(box, items, opts) {
      opts = opts || {};
      const first = !box.hasAttribute('data-keyed');
      box.setAttribute('data-keyed', '');
      const old = new Map();
      const children = box.children;
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        if (el.dataset.key != null && !el.classList.contains('mh-leaving')) old.set(el.dataset.key, el);
      }
      const want = new Set();
      for (let i = 0; i < items.length; i++) want.add(items[i].key);
      let changed = false, n = 0;
      const leaving = [];
      old.forEach((el, k) => { if (!want.has(k)) { leaving.push(el); changed = true; } });
      if (leaving.length) leaveBatch(leaving);
      let prev = null;
      items.forEach((x) => {
        let el = old.get(x.key);
        const sig = x.sig == null ? x.html : String(x.sig);
        if (el && el.dataset.sig !== sig) {
          const fresh = toEl(x.html);
          fresh.dataset.key = x.key; fresh.dataset.sig = sig;
          // 状态徽标没变就不重播弹入动画，只有状态真的变了才弹一下
          const ob = el.querySelector('.tile-badge'), nb = fresh.querySelector('.tile-badge');
          if (ob && nb && ob.className === nb.className) nb.style.animation = 'none';
          el.replaceWith(fresh);
          el = fresh;
        } else if (!el) {
          el = toEl(x.html);
          el.dataset.key = x.key; el.dataset.sig = sig;
          if (!(first && opts.animateFirst === false)) enter(el, first ? n + (opts.offset || 0) : 0);
          n++;
          changed = true;
        }
        let next = prev ? prev.nextElementSibling : box.firstElementChild;
        while (next && next.classList.contains('mh-leaving') && next !== el) next = next.nextElementSibling;
        if (next !== el) box.insertBefore(el, next);
        prev = el;
      });
      return changed;
    }
    /** 取弹簧曲线（CSS 变量），给 Web Animations 用 */
    const easeCache = {};
    function ease(name) {
      if (!easeCache[name]) easeCache[name] = getComputedStyle(document.documentElement).getPropertyValue('--spring-' + name).trim() || 'cubic-bezier(.22, 1, .36, 1)';
      return easeCache[name];
    }
    /** 高度从 fromH 弹到当前高度（展开、收起、内容替换后不跳动） */
    function height(el, fromH, opts) {
      if (reduced() || !el || !el.isConnected || !el.animate) return null;
      const toH = el.getBoundingClientRect().height;
      if (Math.abs(toH - fromH) < 2) return null;
      const prev = el.style.overflow;
      el.style.overflow = 'hidden';
      const a = el.animate([{ height: fromH + 'px' }, { height: toH + 'px' }], { duration: (opts && opts.duration) || 420, easing: ease((opts && opts.spring) || 'snappy') });
      const done = () => { el.style.overflow = prev; };
      a.onfinish = done; a.oncancel = done;
      return a;
    }
    /** 展开箭头转到新角度（元素被重绘时也能看到转动） */
    function turn(el, fromDeg, toDeg) {
      if (reduced() || !el || !el.animate) return;
      el.animate([{ transform: 'rotate(' + fromDeg + 'deg)' }, { transform: 'rotate(' + toDeg + 'deg)' }], { duration: 360, easing: ease('snappy') });
    }
    /** 新出现的内容轻轻落下（不跌到完全透明，杜绝白闪） */
    function reveal(el) {
      if (reduced() || !el || !el.animate) return;
      el.animate([{ opacity: 0.55, transform: 'translate3d(0, -3px, 0)' }, { opacity: 1, transform: 'none' }], { duration: 170, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
    }
    /** 浮层/菜单方向性收起退场：标记 .is-leaving、禁止交互，动画结束后移除；减少动效时立即移除 */
    function leavePopover(el, ms) {
      if (!el) return null;
      const dur = reduced() || !el.isConnected ? 0 : (ms != null ? Math.max(0, ms) : 180);
      if (el._mhLeaveTimer) { clearTimeout(el._mhLeaveTimer); el._mhLeaveTimer = null; }
      if (!dur) {
        if (el.isConnected) el.remove();
        return null;
      }
      el.removeAttribute('role');
      el.setAttribute('aria-hidden', 'true');
      try { el.inert = true; } catch (_) {}
      el.style.pointerEvents = 'none';
      el.classList.add('is-leaving');
      el._mhLeaveTimer = setTimeout(() => {
        el._mhLeaveTimer = null;
        if (el.isConnected) el.remove();
      }, dur);
      return el._mhLeaveTimer;
    }
    /** 通用平滑展开/收起（WAAPI 高度 + 透明度 + 方向轻滑；减少动效或不支持 WAAPI 时立即切换） */
    function toggleSlide(bodyEl, collapsing, opts) {
      opts = opts || {};
      if (!bodyEl) { if (opts.onDone) opts.onDone(); return null; }
      if (bodyEl._mhSlideAnim) {
        try { bodyEl._mhSlideAnim.cancel(); } catch (_) {}
        bodyEl._mhSlideAnim = null;
      }
      const hide = opts.hideOnCollapse !== false;
      const slideY = opts.slideY != null ? opts.slideY : -6;
      const clearStyle = () => {
        bodyEl.style.overflow = '';
        bodyEl.style.height = '';
        bodyEl.style.paddingTop = '';
        bodyEl.style.paddingBottom = '';
        bodyEl.style.marginTop = '';
        bodyEl.style.marginBottom = '';
      };
      if (reduced() || !bodyEl.isConnected || !bodyEl.animate) {
        clearStyle();
        if (hide) bodyEl.hidden = !!collapsing;
        if (opts.onDone) opts.onDone();
        return null;
      }
      if (collapsing) {
        const h = bodyEl.getBoundingClientRect().height;
        if (h <= 1) {
          clearStyle();
          if (hide) bodyEl.hidden = true;
          if (opts.onDone) opts.onDone();
          return null;
        }
        const cs = getComputedStyle(bodyEl);
        bodyEl.style.overflow = 'hidden';
        const anim = bodyEl.animate([
          { height: h + 'px', paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginTop: cs.marginTop, marginBottom: cs.marginBottom, opacity: 1, transform: 'none' },
          { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px', opacity: 0, transform: 'translate3d(0, ' + slideY + 'px, 0)' }
        ], { duration: opts.duration || 195, easing: 'cubic-bezier(0.32, 0, 0.2, 1)' });
        bodyEl._mhSlideAnim = anim;
        anim.onfinish = () => {
          if (bodyEl._mhSlideAnim !== anim) return;
          bodyEl._mhSlideAnim = null;
          clearStyle();
          if (hide) bodyEl.hidden = true;
          if (opts.onDone) opts.onDone();
        };
        anim.oncancel = () => {
          if (bodyEl._mhSlideAnim !== anim) return;
          bodyEl._mhSlideAnim = null;
          clearStyle();
        };
        return anim;
      }
      if (hide) bodyEl.hidden = false;
      clearStyle();
      const cs = getComputedStyle(bodyEl);
      const h = bodyEl.getBoundingClientRect().height;
      if (h <= 1) {
        if (opts.onDone) opts.onDone();
        return null;
      }
      bodyEl.style.overflow = 'hidden';
      const anim = bodyEl.animate([
        { height: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px', opacity: 0, transform: 'translate3d(0, ' + slideY + 'px, 0)' },
        { height: h + 'px', paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, marginTop: cs.marginTop, marginBottom: cs.marginBottom, opacity: 1, transform: 'none' }
      ], { duration: opts.duration || 245, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      bodyEl._mhSlideAnim = anim;
      anim.onfinish = () => {
        if (bodyEl._mhSlideAnim !== anim) return;
        bodyEl._mhSlideAnim = null;
        clearStyle();
        if (opts.onDone) opts.onDone();
      };
      anim.oncancel = () => {
        if (bodyEl._mhSlideAnim !== anim) return;
        bodyEl._mhSlideAnim = null;
        clearStyle();
      };
      return anim;
    }
    /** 全局平滑 <details> 展开/收起动画（带方向位移、柔淡入淡出，并在底部锚定浮层内逐帧保持锚点稳定） */
    function animateDetails(details, summary, wantOpen) {
      if (!details || !summary || !details.animate || reduced() || details.dataset.noAnim === '1') return false;
      if (details._mhAnim) { try { details._mhAnim.cancel(); } catch (_) {} details._mhAnim = null; }
      if (details._mhBodyAnims) { details._mhBodyAnims.forEach((a) => { try { a.cancel(); } catch (_) {} }); details._mhBodyAnims = null; }
      if (details._mhTrackRaf) { cancelAnimationFrame(details._mhTrackRaf); details._mhTrackRaf = 0; }
      const bodies = Array.from(details.children).filter((node) => node !== summary);
      const notify = () => details.dispatchEvent(new CustomEvent('mh-details-frame', { bubbles: true }));
      const inPop = !!(details.closest && details.closest('.cm-card[data-side="top"], .popover[data-side="top"], .menu[data-side="top"], .qpop[data-side="top"]'));
      const startTrack = () => {
        if (!inPop) return;
        const step = () => {
          if (!details._mhAnim) { details._mhTrackRaf = 0; return; }
          notify();
          details._mhTrackRaf = requestAnimationFrame(step);
        };
        details._mhTrackRaf = requestAnimationFrame(step);
      };
      const stopTrack = () => {
        if (details._mhTrackRaf) { cancelAnimationFrame(details._mhTrackRaf); details._mhTrackRaf = 0; }
      };
      if (wantOpen) {
        const startH = details.getBoundingClientRect().height;
        details.dataset.anim = 'opening';
        details.open = true;
        const endH = details.getBoundingClientRect().height;
        if (endH <= startH + 1) {
          delete details.dataset.anim;
          notify();
          return true;
        }
        details.style.overflow = 'hidden';
        const anim = details.animate([{ height: startH + 'px' }, { height: endH + 'px' }], { duration: 250, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
        details._mhAnim = anim;
        details._mhBodyAnims = bodies.map((b) => b.animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }));
        startTrack();
        const done = () => {
          if (details._mhAnim !== anim) return;
          details._mhAnim = null; details._mhBodyAnims = null; stopTrack();
          details.style.overflow = '';
          delete details.dataset.anim;
          notify();
        };
        anim.onfinish = done; anim.oncancel = done;
        return true;
      }
      const startH = details.getBoundingClientRect().height;
      const cs = getComputedStyle(details);
      const padH = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
      const endH = summary.getBoundingClientRect().height + padH;
      if (startH <= endH + 1) {
        details.open = false;
        notify();
        return true;
      }
      details.dataset.anim = 'closing';
      details.style.overflow = 'hidden';
      const anim = details.animate([{ height: startH + 'px' }, { height: endH + 'px' }], { duration: 195, easing: 'cubic-bezier(0.32, 0, 0.2, 1)' });
      details._mhAnim = anim;
      details._mhBodyAnims = bodies.map((b) => b.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-5px)' }], { duration: 150, easing: 'cubic-bezier(0.4, 0, 1, 1)' }));
      startTrack();
      anim.onfinish = () => {
        if (details._mhAnim !== anim) return;
        details._mhAnim = null; details._mhBodyAnims = null; stopTrack();
        details.open = false;
        details.style.overflow = '';
        delete details.dataset.anim;
        notify();
      };
      anim.oncancel = () => {
        if (details._mhAnim !== anim) return;
        details._mhAnim = null; details._mhBodyAnims = null; stopTrack();
        details.style.overflow = '';
        delete details.dataset.anim;
      };
      return true;
    }
    document.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const summary = e.target && e.target.closest && e.target.closest('details > summary');
      if (!summary) return;
      if (e.target !== summary && e.target.closest && e.target.closest('a, button, input, select')) return;
      const details = summary.parentElement;
      if (!details || details.tagName !== 'DETAILS') return;
      const wantOpen = !details.open || details.dataset.anim === 'closing';
      if (animateDetails(details, summary, wantOpen)) e.preventDefault();
    });
    /* ---------- 全局 FLIP 弹簧滑动指示器（pill / line / nav）与方向性面板过渡 ---------- */
    const GLIDE_PILL_CLASSES = [
      'ag-source-bar', 'pn-tabs', 'sw-filter-bar', 'np-tabs', 'us-tabs',
      'plg-tabs', 'plg-mode-tabs', 'mem-mode', 'mem-layers', 'th-mr-tabs',
      'agy-mode-tabs', 'agy-tier-filters', 'br-members-pills', 'cmp-slash-tabs', 'segmented'
    ];
    const GLIDE_LINE_CLASSES = ['wb-tabs'];
    const GLIDE_NAV_CLASSES = ['st-nav-list'];
    const GLIDE_ALL_CLASSES = GLIDE_PILL_CLASSES.concat(GLIDE_LINE_CLASSES, GLIDE_NAV_CLASSES);
    const GLIDE_SELECTOR = '[data-glide],' + GLIDE_ALL_CLASSES.map((c) => '.' + c).join(',');
    const GLIDE_ACTIVE_DIRECT = ':scope > [aria-selected="true"], :scope > [aria-current="page"], :scope > [aria-pressed="true"], :scope > [aria-checked="true"], :scope > .is-on, :scope > .selected, :scope > .is-active';
    const GLIDE_ACTIVE_DESC = '[aria-selected="true"], [aria-current="page"], [aria-pressed="true"], [aria-checked="true"], .is-on, .selected, .is-active';
    const GLIDE_SKIP_MUTATION_SEL = '.composer, .cmp, .th-list, .am, .am-body, .am-head, .am-foot, .um, .th-bar, .th-live-float, .th-outline, .msg-body, .md, textarea, input, .cm-editor, .sh-term, .mh-glide-indicator';
    const glideCache = new Map(); // glideKey -> { x, y, w, h, r, idx, mode, at }
    let glideRaf = 0;
    let glideRafInstant = false;
    let glideMo = null;
    let glideAutoIdx = 0;
    const glideElKey = new WeakMap();

    function isGlideDisabled(bar) {
      if (!bar || bar.nodeType !== 1) return true;
      const g = bar.dataset && bar.dataset.glide;
      if (g === 'off' || g === 'none' || g === 'false') return true;
      if (bar.dataset && bar.dataset.noGlide === '1') return true;
      return false;
    }

    function glideModeOf(bar) {
      const explicit = bar && bar.dataset && bar.dataset.glide;
      if (explicit === 'pill' || explicit === 'line' || explicit === 'nav') return explicit;
      if (bar && bar.classList) {
        if (bar.classList.contains('wb-tabs')) return 'line';
        if (bar.classList.contains('st-nav-list')) return 'nav';
      }
      return 'pill';
    }

    function glideKeyOf(bar) {
      if (!bar) return '';
      if (bar.dataset && bar.dataset.glideKey) return 'k:' + bar.dataset.glideKey;
      if (bar.id) return 'id:' + bar.id;
      const matched = GLIDE_ALL_CLASSES.find((c) => bar.classList && bar.classList.contains(c));
      const aria = bar.getAttribute && bar.getAttribute('aria-label');
      if (matched && aria) return 'ca:' + matched + '|' + aria;
      if (matched) {
        const parent = bar.parentElement;
        const pId = parent && (parent.id || (parent.dataset && (parent.dataset.agentEngine || parent.dataset.sid || parent.dataset.panel)) || '');
        return 'c:' + matched + (pId ? '|' + pId : '');
      }
      let k = glideElKey.get(bar);
      if (!k) { k = 'auto:' + (++glideAutoIdx); glideElKey.set(bar, k); }
      return k;
    }

    function findGlideItems(bar, mode) {
      if (!bar) return [];
      if (mode === 'nav') {
        return Array.from(bar.querySelectorAll('.st-nav-item, a, button')).filter((el) => !el.classList.contains('mh-glide-indicator'));
      }
      return Array.from(bar.children).filter((el) => el.nodeType === 1 && !el.classList.contains('mh-glide-indicator'));
    }

    function findGlideActive(bar, mode) {
      if (!bar) return null;
      if (bar.classList && bar.classList.contains('pn-tabs')) {
        return bar.querySelector(':scope > .pn-doc.is-on') || bar.querySelector(':scope > .pn-tab[aria-selected="true"]');
      }
      if (mode === 'nav') {
        return bar.querySelector('.st-nav-item[aria-current="page"], .st-nav-item.is-on, .st-nav-item.is-active')
          || bar.querySelector(GLIDE_ACTIVE_DESC);
      }
      try {
        return bar.querySelector(GLIDE_ACTIVE_DIRECT);
      } catch (_) {
        const kids = findGlideItems(bar, mode);
        return kids.find((c) =>
          c.getAttribute('aria-selected') === 'true' ||
          c.getAttribute('aria-current') === 'page' ||
          c.getAttribute('aria-pressed') === 'true' ||
          c.getAttribute('aria-checked') === 'true' ||
          c.classList.contains('is-on') ||
          c.classList.contains('selected') ||
          c.classList.contains('is-active')
        ) || null;
      }
    }

    function measureInBar(bar, item) {
      if (!bar || !item) return null;
      if (item.offsetParent === bar) {
        return { left: item.offsetLeft, top: item.offsetTop, width: item.offsetWidth, height: item.offsetHeight };
      }
      const br = bar.getBoundingClientRect();
      const ir = item.getBoundingClientRect();
      return {
        left: (ir.left - br.left) + (bar.scrollLeft || 0) - (bar.clientLeft || 0),
        top: (ir.top - br.top) + (bar.scrollTop || 0) - (bar.clientTop || 0),
        width: ir.width,
        height: ir.height,
      };
    }

    function targetRectOf(bar, item, mode) {
      const m = measureInBar(bar, item);
      if (!m || m.width <= 0.5 || m.height <= 0.5) return null;
      const items = findGlideItems(bar, mode);
      const idx = items.indexOf(item);
      if (mode === 'line') {
        const h = 2;
        return { x: m.left, y: Math.max(0, m.top + m.height - h), w: m.width, h, r: '99px', idx, mode };
      }
      let radius = '8px';
      try {
        const refEl = (item.classList && item.classList.contains('pn-doc') && item.querySelector('.pn-tab')) || item;
        const br = getComputedStyle(refEl).borderRadius;
        if (br && br !== '0px') radius = br;
      } catch (_) {}
      return { x: m.left, y: m.top, w: m.width, h: m.height, r: radius, idx, mode };
    }

    function captureGlide(el) {
      if (!el || el.nodeType !== 1) return null;
      const bar = el.matches && el.matches(GLIDE_SELECTOR) ? el : (el.closest && el.closest(GLIDE_SELECTOR));
      if (!bar || isGlideDisabled(bar)) return null;
      const mode = glideModeOf(bar);
      const active = findGlideActive(bar, mode);
      if (!active) return null;
      const rect = targetRectOf(bar, active, mode);
      if (!rect) return null;
      const key = glideKeyOf(bar);
      if (!key) return null;
      rect.at = Date.now();
      glideCache.set(key, rect);
      return rect;
    }

    function glideDirection(glideKey, nextIdx) {
      if (!glideKey || !Number.isFinite(nextIdx)) return 0;
      const rec = glideCache.get(glideKey) || glideCache.get('k:' + glideKey);
      if (!rec || !Number.isFinite(rec.idx) || rec.idx < 0 || nextIdx < 0 || rec.idx === nextIdx) return 0;
      return nextIdx > rec.idx ? 1 : -1;
    }

    function syncGlideBar(bar, opts) {
      if (!bar || !bar.isConnected || isGlideDisabled(bar)) return;
      const o = opts || {};
      const mode = glideModeOf(bar);
      if (!bar.classList.contains('has-mh-glide')) bar.classList.add('has-mh-glide');
      if (bar.dataset.glideMode !== mode) bar.dataset.glideMode = mode;
      let ind = null;
      const first = bar.firstElementChild;
      if (first && first.classList && first.classList.contains('mh-glide-indicator')) {
        ind = first;
      } else {
        ind = bar.querySelector(':scope > .mh-glide-indicator');
        if (!ind) {
          ind = document.createElement('span');
          ind.setAttribute('aria-hidden', 'true');
        }
        bar.insertBefore(ind, bar.firstChild);
      }
      const indCls = 'mh-glide-indicator is-' + mode;
      if (ind.className !== indCls) ind.className = indCls;

      const active = findGlideActive(bar, mode);
      const rect = active ? targetRectOf(bar, active, mode) : null;
      if (!rect) {
        ind.style.opacity = '0';
        return;
      }
      const key = glideKeyOf(bar);
      const prev = key ? glideCache.get(key) : null;
      const curTarget = ind._mhGlideTarget;
      const sameTarget = Boolean(
        curTarget &&
        curTarget.mode === mode &&
        Math.abs(curTarget.x - rect.x) <= 0.5 &&
        Math.abs(curTarget.y - rect.y) <= 0.5 &&
        Math.abs(curTarget.w - rect.w) <= 0.5 &&
        Math.abs(curTarget.h - rect.h) <= 0.5
      );
      if (sameTarget && ind._mhGlideAnim && !o.instant && !reduced()) {
        return;
      }

      const moved = Boolean(
        prev &&
        prev.mode === mode &&
        (Math.abs(prev.x - rect.x) > 0.5 || Math.abs(prev.y - rect.y) > 0.5 || Math.abs(prev.w - rect.w) > 0.5 || Math.abs(prev.h - rect.h) > 0.5)
      );

      if (ind._mhGlideAnim) {
        try { ind._mhGlideAnim.cancel(); } catch (_) {}
        ind._mhGlideAnim = null;
      }
      ind.style.opacity = '1';
      ind.style.borderRadius = rect.r;
      ind.style.width = rect.w + 'px';
      ind.style.height = rect.h + 'px';
      ind.style.transform = 'translate3d(' + rect.x + 'px, ' + rect.y + 'px, 0)';
      ind._mhGlideTarget = { x: rect.x, y: rect.y, w: rect.w, h: rect.h, r: rect.r, mode };

      if (moved && !o.instant && !reduced() && typeof ind.animate === 'function') {
        const anim = ind.animate([
          {
            transform: 'translate3d(' + prev.x + 'px, ' + prev.y + 'px, 0)',
            width: prev.w + 'px',
            height: prev.h + 'px',
            borderRadius: prev.r || rect.r,
          },
          {
            transform: 'translate3d(' + rect.x + 'px, ' + rect.y + 'px, 0)',
            width: rect.w + 'px',
            height: rect.h + 'px',
            borderRadius: rect.r,
          }
        ], { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
        ind._mhGlideAnim = anim;
        const done = () => { if (ind._mhGlideAnim === anim) ind._mhGlideAnim = null; };
        anim.onfinish = done;
        anim.oncancel = done;
      }
      if (key) {
        rect.at = Date.now();
        glideCache.set(key, rect);
      }
    }

    function syncGliders(root, opts) {
      const scope = root && root.nodeType === 1 ? root : document;
      if (!scope || !scope.querySelectorAll) return;
      const bars = [];
      if (scope !== document && scope.matches && scope.matches(GLIDE_SELECTOR)) bars.push(scope);
      const found = scope.querySelectorAll(GLIDE_SELECTOR);
      for (let i = 0; i < found.length; i++) bars.push(found[i]);
      for (let i = 0; i < bars.length; i++) syncGlideBar(bars[i], opts);
    }

    function scheduleGlideSync(instant) {
      if (instant) glideRafInstant = true;
      if (glideRaf) return;
      glideRaf = requestAnimationFrame(() => {
        const useInstant = glideRafInstant;
        glideRaf = 0;
        glideRafInstant = false;
        syncGliders(document, useInstant ? { instant: true } : undefined);
        if (glideMo) glideMo.takeRecords();
      });
    }

    function swapPane(el, dir) {
      if (reduced() || !el || !el.isConnected || !el.animate) return null;
      if (el._mhSwapAnim) {
        try { el._mhSwapAnim.cancel(); } catch (_) {}
        el._mhSwapAnim = null;
      }
      const d = dir === 1 || dir === -1 ? dir : 0;
      const fromTransform = d ? ('translate3d(' + (d * 10) + 'px, 0, 0)') : 'translate3d(0, 5px, 0)';
      const anim = el.animate([
        { opacity: 0.42, transform: fromTransform },
        { opacity: 1, transform: 'none' }
      ], { duration: 195, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
      el._mhSwapAnim = anim;
      const done = () => { if (el._mhSwapAnim === anim) el._mhSwapAnim = null; };
      anim.onfinish = done;
      anim.oncancel = done;
      return anim;
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', (e) => {
        const t = e.target;
        if (!t || t.nodeType !== 1 || !t.closest) return;
        const bar = t.closest(GLIDE_SELECTOR);
        if (bar && !isGlideDisabled(bar)) captureGlide(bar);
      }, true);
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        const t = e.target;
        if (!t || t.nodeType !== 1 || !t.closest) return;
        const bar = t.closest(GLIDE_SELECTOR);
        if (bar && !isGlideDisabled(bar)) captureGlide(bar);
      }, true);
      document.addEventListener('click', (e) => {
        const t = e.target;
        if (!t || t.nodeType !== 1 || !t.closest) return;
        if (t.closest(GLIDE_SELECTOR)) scheduleGlideSync(false);
      });
      window.addEventListener('resize', () => scheduleGlideSync(true), { passive: true });
      const attachGlideObserver = () => {
        if (!document.body || typeof MutationObserver !== 'function') return;
        syncGliders(document, { instant: true });
        const mo = glideMo = new MutationObserver((mutations) => {
          for (let i = 0; i < mutations.length; i++) {
            const m = mutations[i];
            const tgt = m.target;
            if (!tgt || tgt.nodeType !== 1) continue;
            if (tgt.closest && tgt.closest(GLIDE_SKIP_MUTATION_SEL)) continue;
            if (m.type === 'attributes') {
              if (tgt.closest && tgt.closest(GLIDE_SELECTOR)) { scheduleGlideSync(false); return; }
              continue;
            }
            if (m.addedNodes && m.addedNodes.length) {
              if (tgt.closest && tgt.closest(GLIDE_SELECTOR)) { scheduleGlideSync(false); return; }
              for (let j = 0; j < m.addedNodes.length; j++) {
                const n = m.addedNodes[j];
                if (!n || n.nodeType !== 1) continue;
                if (n.classList && n.classList.contains('mh-glide-indicator')) continue;
                if ((n.matches && n.matches(GLIDE_SELECTOR)) || (n.querySelector && n.querySelector(GLIDE_SELECTOR))) {
                  scheduleGlideSync(false);
                  return;
                }
              }
            }
          }
        });
        mo.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['aria-selected', 'aria-current', 'aria-pressed', 'aria-checked', 'class'],
        });
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attachGlideObserver, { once: true });
      else attachGlideObserver();
    }

    return {
      reduced, keyed, enter, leave, leavePopover, toggleSlide, toEl, ease, height, turn, reveal, animateDetails,
      captureGlide, syncGliders, glideDirection, swapPane,
    };
  })();

  /* ================= 快捷键 ================= */
  MH.keymap = [];
  function parseCombo(combo) {
    const parts = String(combo || '').split('+');
    return { want: parts[parts.length - 1], needMod: parts.includes('mod'), needShift: parts.includes('shift') };
  }
  MH.bindKey = (combo, fn, opts) => MH.keymap.push(Object.assign({ combo, fn, opts: opts || {} }, parseCombo(combo)));
  /* ================= 输入优先调度：键入与 IME 组合期间让位后台重绘 ================= */
  const isTypingEl = (el) => !!(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable || el.tagName === 'SELECT'));
  let typingUntil = 0, composing = false, composingUntil = 0, typingTimer = 0, flushRaf = 0;
  const afterTypingQueue = new Set();
  const AFTER_TYPING_BUDGET_MS = 6;
  function typingActive() {
    const now = Date.now();
    if (composing) {
      if (now < composingUntil) return true;
      composing = false;
    }
    return now < typingUntil;
  }
  function drainAfterTypingSlice() {
    flushRaf = 0;
    if (typingActive()) {
      armTypingTimer();
      return;
    }
    if (!afterTypingQueue.size) return;
    const fns = Array.from(afterTypingQueue);
    afterTypingQueue.clear();
    const t0 = typeof performance === 'object' && performance && typeof performance.now === 'function' ? performance.now() : Date.now();
    for (let i = 0; i < fns.length; i++) {
      if (typingActive()) {
        for (let j = i; j < fns.length; j++) afterTypingQueue.add(fns[j]);
        armTypingTimer();
        return;
      }
      try { fns[i](); } catch (err) { console.error(err); }
      if (i + 1 < fns.length) {
        const now = typeof performance === 'object' && performance && typeof performance.now === 'function' ? performance.now() : Date.now();
        if (now - t0 >= AFTER_TYPING_BUDGET_MS) {
          for (let j = i + 1; j < fns.length; j++) afterTypingQueue.add(fns[j]);
          const useRaf = typeof requestAnimationFrame === 'function' && !(typeof document !== 'undefined' && document.hidden);
          if (useRaf) flushRaf = requestAnimationFrame(drainAfterTypingSlice);
          else typingTimer = setTimeout(flushAfterTyping, 16);
          return;
        }
      }
    }
  }
  function flushAfterTyping() {
    typingTimer = 0;
    if (typingActive()) {
      armTypingTimer();
      return;
    }
    if (!afterTypingQueue.size || flushRaf) return;
    const useRaf = typeof requestAnimationFrame === 'function' && !(typeof document !== 'undefined' && document.hidden);
    if (useRaf) flushRaf = requestAnimationFrame(drainAfterTypingSlice);
    else drainAfterTypingSlice();
  }
  function armTypingTimer() {
    if (typingTimer) { clearTimeout(typingTimer); typingTimer = 0; }
    if (flushRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(flushRaf); flushRaf = 0; }
    const now = Date.now();
    const target = composing ? Math.max(typingUntil, composingUntil) : typingUntil;
    const wait = Math.max(16, target - now + 4);
    typingTimer = setTimeout(flushAfterTyping, wait);
  }
  function markTyping(ms) {
    const dur = Number.isFinite(ms) && ms > 0 ? Math.min(ms, 2000) : 320;
    const next = Date.now() + dur;
    if (next > typingUntil) typingUntil = next;
    if (flushRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(flushRaf); flushRaf = 0; }
    // Reuse any already-armed timer during continuous typing bursts instead of
    // clearing and recreating 4 timers per keystroke; flushAfterTyping re-arms once if still active.
    if (!typingTimer) armTypingTimer();
  }
  function setComposing(active) {
    composing = !!active;
    if (composing) {
      composingUntil = Date.now() + 15000;
      armTypingTimer();
    } else {
      composingUntil = 0;
      const next = Date.now() + 380;
      if (next > typingUntil) typingUntil = next;
      // Always re-arm when leaving composition to replace the 15s composing safety timer.
      armTypingTimer();
    }
  }
  function clearTyping() {
    composing = false;
    composingUntil = 0;
    typingUntil = 0;
    if (typingTimer) { clearTimeout(typingTimer); typingTimer = 0; }
    if (flushRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(flushRaf); flushRaf = 0; }
    if (!afterTypingQueue.size) return;
    const fns = Array.from(afterTypingQueue);
    afterTypingQueue.clear();
    for (let i = 0; i < fns.length; i++) {
      try { fns[i](); } catch (err) { console.error(err); }
    }
  }
  function afterTyping(fn) {
    if (typeof fn !== 'function') return;
    if (!typingActive()) { fn(); return; }
    afterTypingQueue.add(fn);
    if (!typingTimer) armTypingTimer();
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const isComposerEditable = (el) => {
      if (!el) return false;
      if (el.classList && (el.classList.contains('cmp-input') || el.classList.contains('pw-chat-input'))) return true;
      return el.tagName === 'TEXTAREA' && !!(el.closest && el.closest('.cmp'));
    };
    document.addEventListener('keydown', (e) => {
      if (!isComposerEditable(e && e.target)) return;
      const imeKey = !!(e.isComposing || e.keyCode === 229 || e.key === 'Process');
      if (imeKey) {
        markTyping(600);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key !== 'Enter' && e.key !== 'Escape' && e.key !== 'Tab') {
        markTyping(320);
      }
    }, true);
    document.addEventListener('compositionstart', (e) => { if (isComposerEditable(e && e.target)) setComposing(true); }, true);
    document.addEventListener('compositionupdate', (e) => { if (isComposerEditable(e && e.target)) { composing = true; composingUntil = Date.now() + 15000; } }, true);
    document.addEventListener('compositionend', (e) => { if (isComposerEditable(e && e.target)) setComposing(false); }, true);
    document.addEventListener('input', (e) => { if (isComposerEditable(e && e.target)) markTyping(e.isComposing ? 480 : 340); }, true);
    document.addEventListener('blur', (e) => { if (composing && isComposerEditable(e && e.target)) setComposing(false); }, true);
  }

  document.addEventListener('keydown', (e) => {
    const list = MH.keymap;
    if (!list.length) return;
    const mod = MH.isMac ? e.metaKey : e.ctrlKey;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    for (let i = 0; i < list.length; i++) {
      const k = list[i];
      const want = k.want !== undefined ? k.want : parseCombo(k.combo).want;
      const needMod = k.needMod !== undefined ? k.needMod : k.combo.includes('mod');
      const needShift = k.needShift !== undefined ? k.needShift : k.combo.includes('shift');
      if (needMod !== mod || needShift !== e.shiftKey || key !== want) continue;
      if (!needMod && isTypingEl(e.target) && !k.opts.whileTyping) continue;
      if (k.opts.when && !k.opts.when(e)) continue;
      e.preventDefault();
      k.fn(e);
      return;
    }
  });
  MH.markTyping = markTyping;
  MH.setComposing = setComposing;
  MH.clearTyping = clearTyping;
  MH.typingActive = typingActive;
  MH.afterTyping = afterTyping;
  MH.isTyping = function (el) {
    return arguments.length > 0 ? isTypingEl(el) : typingActive();
  };

  /* ================= 全局文本 / 编辑右键上下文菜单 ================= */
  MH.formatQuoteBlock = function (text, opts) {
    opts = opts || {};
    let clean = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
    if (!clean) return '';
    if (Number.isFinite(opts.maxChars) && opts.maxChars > 0 && clean.length > opts.maxChars) {
      clean = clean.slice(0, opts.maxChars).trimEnd() + '…';
    }
    const lines = clean.split('\n');
    const out = [];
    const author = String(opts.author || '').trim();
    if (author) out.push('> 引用 ' + author + '：');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/\s+$/g, '');
      out.push(line ? '> ' + line : '>');
    }
    return out.join('\n');
  };

  function findVisibleComposerInput() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return null;
    const inputs = MH.$$('.cmp-input');
    for (let i = 0; i < inputs.length; i++) {
      const el = inputs[i];
      if (!el || !el.isConnected || el.disabled || el.readOnly) continue;
      if (el.closest && el.closest('[hidden], [aria-hidden="true"]')) continue;
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if ((r && (r.width > 0 || r.height > 0)) || el.offsetParent !== null) return el;
    }
    return null;
  }

  MH.quoteTextToComposerFallback = function (text, opts) {
    const inputEl = findVisibleComposerInput();
    if (!inputEl) return false;
    const quote = MH.formatQuoteBlock(text, opts);
    if (!quote) return false;
    const existing = String(inputEl.value || '');
    const next = existing.trim()
      ? (existing.trimEnd() + '\n\n' + quote + '\n\n')
      : (quote + '\n\n');
    inputEl.value = next;
    try { inputEl.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
    try {
      inputEl.focus({ preventScroll: true });
      if (typeof inputEl.setSelectionRange === 'function') inputEl.setSelectionRange(next.length, next.length);
    } catch (_) {}
    return true;
  };
  if (typeof MH.quoteTextToComposer !== 'function') {
    MH.quoteTextToComposer = MH.quoteTextToComposerFallback;
  }

  MH.fillComposerTextFallback = function (text) {
    const inputEl = findVisibleComposerInput();
    const clean = String(text == null ? '' : text);
    if (!inputEl || !clean) return false;
    inputEl.value = clean;
    try { inputEl.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
    try {
      inputEl.focus({ preventScroll: true });
      if (typeof inputEl.setSelectionRange === 'function') inputEl.setSelectionRange(clean.length, clean.length);
    } catch (_) {}
    return true;
  };
  if (typeof MH.fillComposerText !== 'function') {
    MH.fillComposerText = MH.fillComposerTextFallback;
  }

  MH.textContextMenu = (function () {
    const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'email', 'tel', 'number', 'password']);
    const EXTRA_ICONS = {
      cut: '<circle cx="6.5" cy="6.5" r="2.5"/><circle cx="6.5" cy="17.5" r="2.5"/><path d="M8.6 8.6L19.5 19.5M14.5 14.5l5-5M8.6 15.4l3.5-3.5"/>',
      paste: '<rect x="5" y="5.5" width="14" height="15" rx="2.2"/><path d="M9 5.5v-1a1.5 1.5 0 011.5-1.5h3A1.5 1.5 0 0115 4.5v1a1.2 1.2 0 01-1.2 1.2h-3.6A1.2 1.2 0 019 5.5z"/><path d="M9 12h6M9 15.5h4"/>',
      'select-all': '<path d="M4.5 8V6.5a2 2 0 012-2H8M16 4.5h1.5a2 2 0 012 2V8M19.5 16v1.5a2 2 0 01-2 2H16M8 19.5H6.5a2 2 0 01-2-2V16"/><rect x="8.5" y="8.5" width="7" height="7" rx="1.4"/>'
    };
    const OWN_CTX_SEL = '#sidebar [data-session], #sidebar .sb-proj, #rail [data-ctx-action="space-menu"], #sidebar .sp-team[data-ctx-action="space-menu"], .panel .pn-tree-row[data-kind="file"], .panel .pf-crumb.is-last, .panel .pv-stage.is-image .art-img, .panel .pn-img';
    const SKIP_ZONE_SEL = '.menu, .menu-submenu, .xterm, .pn-term';
    const PREVIEW_SEL = '.pn-md, .pn-code, .pn-text, .art-md, .art-code';
    const EXCLUDE_TEXT_SEL = '.code-head, .code-clamp-bar, .md-table-acts, .am-foot, .um-foot, .um-expand, .um-delivery, .um-brief, .sr-only';

    function ctxIcon(name) {
      if (EXTRA_ICONS[name]) {
        return '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + EXTRA_ICONS[name] + '</svg>';
      }
      return typeof MH.icon === 'function' ? MH.icon(name) : '';
    }

    function formatShortcut(action) {
      const mac = !!MH.isMac;
      const mod = mac ? '⌘' : 'Ctrl+';
      if (action === 'cut') return mod + 'X';
      if (action === 'copy') return mod + 'C';
      if (action === 'paste') return mod + 'V';
      if (action === 'selectAll') return mod + 'A';
      if (action === 'undo') return mod + 'Z';
      if (action === 'redo') return mac ? '⇧⌘Z' : 'Ctrl+Y';
      if (action === 'del') return mac ? '⌫' : 'Del';
      return '';
    }

    function shortMeta(action) {
      const label = formatShortcut(action);
      return label ? '<span class="mi-short">' + esc(label) + '</span>' : '';
    }

    function fallbackCopyText(text) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
        document.body.appendChild(ta);
        ta.focus({ preventScroll: true });
        ta.select();
        const ok = !!(document.execCommand && document.execCommand('copy'));
        ta.remove();
        return ok;
      } catch (_) {
        return false;
      }
    }

    async function copyPlainText(text, successMsg) {
      const str = String(text == null ? '' : text);
      let ok = false;
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(str);
          ok = true;
        }
      } catch (_) {
        ok = false;
      }
      if (!ok) ok = fallbackCopyText(str);
      if (ok) {
        if (successMsg && MH.toast) MH.toast(successMsg, { icon: 'check-circle', tone: 'ok' });
      } else if (MH.toast) {
        MH.toast('复制失败，请使用 ' + formatShortcut('copy') + ' 手动复制', { icon: 'alert-circle', tone: 'err' });
      }
      return ok;
    }

    async function readPlainText() {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
          const text = await navigator.clipboard.readText();
          return { ok: true, text: String(text == null ? '' : text) };
        }
      } catch (_) {}
      if (MH.toast) {
        MH.toast('请使用 ' + formatShortcut('paste') + ' 粘贴（当前环境未授予剪贴板读取权限）', { icon: 'info', tone: 'info' });
      }
      return { ok: false, text: '' };
    }

    function isEditableEl(el) {
      if (!el || el.nodeType !== 1) return false;
      if (el.tagName === 'TEXTAREA') return true;
      if (el.tagName === 'INPUT') {
        const t = String(el.getAttribute('type') || el.type || 'text').trim().toLowerCase();
        return TEXT_INPUT_TYPES.has(t);
      }
      if (el.isContentEditable) return true;
      const ce = el.getAttribute && el.getAttribute('contenteditable');
      return ce === '' || ce === 'true' || ce === 'plaintext-only';
    }

    function resolveEditable(targetEl) {
      if (!targetEl || targetEl.nodeType !== 1) return null;
      if (isEditableEl(targetEl)) {
        if (targetEl.tagName === 'INPUT' || targetEl.tagName === 'TEXTAREA') return targetEl;
        const root = targetEl.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]');
        return root || targetEl;
      }
      const ce = targetEl.closest && targetEl.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]');
      if (ce && ce.isContentEditable) return ce;
      return null;
    }

    function snapshotEditable(el) {
      const isField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
      const isPassword = el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'password';
      const isReadOnly = isField ? !!(el.readOnly || el.disabled) : !el.isContentEditable;
      if (isField) {
        const val = String(el.value || '');
        let supportsRange = false;
        let selStart = val.length;
        let selEnd = val.length;
        try {
          if (typeof el.setRangeText === 'function' && el.selectionStart !== null && el.selectionEnd !== null) {
            supportsRange = true;
            selStart = el.selectionStart;
            selEnd = el.selectionEnd;
          }
        } catch (_) {
          supportsRange = false;
        }
        const selectedText = supportsRange && selEnd > selStart ? val.slice(selStart, selEnd) : '';
        return {
          el,
          isField: true,
          isEditable: !isReadOnly,
          isPassword,
          isReadOnly,
          supportsRange,
          selStart,
          selEnd,
          selectedText,
          valueLen: val.length,
          range: null
        };
      }
      const sel = window.getSelection && window.getSelection();
      let range = null;
      let selectedText = '';
      if (sel && sel.rangeCount) {
        try {
          const r = sel.getRangeAt(0);
          if (el.contains(r.commonAncestorContainer)) {
            range = r.cloneRange();
            selectedText = sel.isCollapsed ? '' : sel.toString();
          }
        } catch (_) {}
      }
      const valueLen = String(el.textContent || '').length;
      return {
        el,
        isField: false,
        isEditable: !isReadOnly,
        isPassword: false,
        isReadOnly,
        supportsRange: false,
        selStart: 0,
        selEnd: 0,
        selectedText,
        valueLen,
        range
      };
    }

    function restoreEditableSelection(snap) {
      const el = snap && snap.el;
      if (!el || !el.isConnected) return false;
      try { el.focus({ preventScroll: true }); } catch (_) {}
      if (snap.isField) {
        if (snap.supportsRange && typeof el.setSelectionRange === 'function') {
          try { el.setSelectionRange(snap.selStart, snap.selEnd); } catch (_) {}
        }
        return true;
      }
      if (snap.range && window.getSelection) {
        try {
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(snap.range.cloneRange());
        } catch (_) {}
      }
      return true;
    }

    function dispatchInputEvent(el) {
      try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
    }

    function deleteEditableRange(snap) {
      if (!snap || !snap.el || !snap.el.isConnected || snap.isReadOnly) return false;
      restoreEditableSelection(snap);
      if (snap.isField) {
        if (snap.supportsRange && typeof snap.el.setRangeText === 'function') {
          snap.el.setRangeText('', snap.selStart, snap.selEnd, 'end');
        } else {
          snap.el.value = '';
        }
        dispatchInputEvent(snap.el);
        return true;
      }
      let ok = false;
      try { ok = !!(document.execCommand && document.execCommand('delete')); } catch (_) { ok = false; }
      if (!ok && snap.range) {
        try {
          const sel = window.getSelection && window.getSelection();
          if (sel && sel.rangeCount) {
            const r = sel.getRangeAt(0);
            r.deleteContents();
            r.collapse(true);
          }
        } catch (_) {}
      }
      dispatchInputEvent(snap.el);
      return true;
    }

    function insertEditableText(snap, text) {
      if (!snap || !snap.el || !snap.el.isConnected || snap.isReadOnly) return false;
      const str = String(text == null ? '' : text);
      restoreEditableSelection(snap);
      if (snap.isField) {
        if (snap.supportsRange && typeof snap.el.setRangeText === 'function') {
          snap.el.setRangeText(str, snap.selStart, snap.selEnd, 'end');
        } else {
          snap.el.value = String(snap.el.value || '') + str;
        }
        dispatchInputEvent(snap.el);
        return true;
      }
      let ok = false;
      try { ok = !!(document.execCommand && document.execCommand('insertText', false, str)); } catch (_) { ok = false; }
      if (!ok && window.getSelection) {
        try {
          const sel = window.getSelection();
          if (sel && sel.rangeCount) {
            const r = sel.getRangeAt(0);
            r.deleteContents();
            const node = document.createTextNode(str);
            r.insertNode(node);
            r.setStartAfter(node);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
          }
        } catch (_) {}
      }
      dispatchInputEvent(snap.el);
      return true;
    }

    function selectAllEditable(snap) {
      if (!snap || !snap.el || !snap.el.isConnected) return false;
      try { snap.el.focus({ preventScroll: true }); } catch (_) {}
      if (snap.isField) {
        if (typeof snap.el.select === 'function') {
          snap.el.select();
        } else if (typeof snap.el.setSelectionRange === 'function') {
          snap.el.setSelectionRange(0, String(snap.el.value || '').length);
        }
        return true;
      }
      return selectElementContents(snap.el);
    }

    function runUndoRedo(snap, cmd) {
      if (!snap || !snap.el || !snap.el.isConnected || snap.isReadOnly) return false;
      try { snap.el.focus({ preventScroll: true }); } catch (_) {}
      try { if (document.execCommand) document.execCommand(cmd); } catch (_) {}
      dispatchInputEvent(snap.el);
      return true;
    }

    function selectElementContents(el) {
      if (!el || !el.isConnected || !window.getSelection || !document.createRange) return false;
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        return true;
      } catch (_) {
        return false;
      }
    }

    function resolveLink(targetEl) {
      const a = targetEl && targetEl.closest ? targetEl.closest('a[href]') : null;
      if (!a) return null;
      if (a.closest('#sidebar [data-session], #rail, .sb-row')) return null;
      const raw = String(a.getAttribute('href') || '').trim();
      if (!raw || raw === '#') return null;
      if (/^https?:\/\//i.test(raw)) {
        return { el: a, raw, copyValue: raw, openUrl: a.href, isHash: false };
      }
      if (raw.startsWith('#/')) {
        return { el: a, raw, copyValue: raw, openUrl: raw, isHash: true };
      }
      return null;
    }

    function openLink(link) {
      if (!link) return;
      if (link.isHash) {
        if (typeof MH.go === 'function') MH.go(link.openUrl);
        else location.hash = link.openUrl;
        return;
      }
      try { window.open(link.openUrl, '_blank', 'noopener,noreferrer'); } catch (_) {}
    }

    function resolveCodeBlock(targetEl) {
      if (!targetEl || !targetEl.closest) return null;
      const block = targetEl.closest('.code-block');
      if (block) return { container: block, codeEl: block.querySelector('pre code') || block.querySelector('code') || block };
      if (targetEl.closest('.pn-code, .art-code')) return null;
      const preCode = targetEl.closest('pre > code') || (targetEl.tagName === 'PRE' ? targetEl.querySelector(':scope > code') : null);
      if (preCode) return { container: preCode.parentElement || preCode, codeEl: preCode };
      return null;
    }

    function extractCodeText(codeInfo) {
      if (!codeInfo) return '';
      const el = codeInfo.codeEl || codeInfo.container;
      return String((el && el.textContent) || '').replace(/\r\n/g, '\n').replace(/\n$/, '');
    }

    function extractCleanDomText(root) {
      if (!root) return '';
      if (root.matches && root.matches('.code-block')) {
        const code = root.querySelector('pre code') || root.querySelector('code');
        return String((code || root).textContent || '').replace(/\r\n/g, '\n').trim();
      }
      if (root.matches && root.matches('.pn-code, .art-code')) {
        const code = root.querySelector('code') || root;
        return String(code.textContent || '').replace(/\r\n/g, '\n').replace(/\n$/, '');
      }
      if (!root.querySelector || !root.querySelector(EXCLUDE_TEXT_SEL)) {
        return String(root.innerText != null ? root.innerText : (root.textContent || '')).replace(/\r\n/g, '\n').trim();
      }
      const parts = [];
      function walk(node) {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = String(node.nodeValue || '');
          if (t.trim()) parts.push(t);
          return;
        }
        if (node.nodeType !== 1) return;
        if (node.matches && node.matches(EXCLUDE_TEXT_SEL)) return;
        if (node.matches && node.matches('.code-block')) {
          const code = node.querySelector('pre code') || node.querySelector('code');
          const txt = String((code || node).textContent || '').replace(/\r\n/g, '\n').replace(/\n$/, '');
          if (txt) parts.push(txt);
          return;
        }
        if (!node.querySelector || !node.querySelector(EXCLUDE_TEXT_SEL)) {
          const txt = String(node.innerText != null ? node.innerText : (node.textContent || '')).replace(/\r\n/g, '\n').trim();
          if (txt) parts.push(txt);
          return;
        }
        const kids = node.childNodes;
        for (let i = 0; i < kids.length; i++) walk(kids[i]);
      }
      walk(root);
      return parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    function extractAgentReplyText(amEl) {
      if (!amEl) return '';
      const mid = amEl.dataset && amEl.dataset.mid;
      if (mid && typeof MH.getMessageCopyText === 'function') {
        const exact = MH.getMessageCopyText(mid);
        if (typeof exact === 'string' && exact.trim()) return exact;
      }
      const textHost = amEl.querySelector('.am-text') || amEl.querySelector('.am-body') || amEl;
      return extractCleanDomText(textHost);
    }

    function extractUserMessageText(umEl) {
      if (!umEl) return '';
      const mid = umEl.dataset && umEl.dataset.mid;
      if (mid && typeof MH.getMessageCopyText === 'function') {
        const exact = MH.getMessageCopyText(mid);
        if (typeof exact === 'string' && exact.trim()) return exact;
      }
      const host = umEl.querySelector('.um-body') || umEl.querySelector('.um-bubble .um-text') || umEl.querySelector('.um-bubble') || umEl;
      return extractCleanDomText(host);
    }

    function detectAuthorMeta(nodeEl) {
      if (!nodeEl || !nodeEl.closest) return { author: '', role: '', mid: '' };
      const amEl = nodeEl.closest('.am[data-mid], .am');
      if (amEl) {
        const nameEl = amEl.querySelector('.am-head .am-name, .am-name');
        return {
          author: nameEl ? String(nameEl.textContent || '').trim() : '',
          role: 'agent',
          mid: (amEl.dataset && amEl.dataset.mid) || ''
        };
      }
      const umEl = nodeEl.closest('.um');
      if (umEl) {
        return {
          author: '',
          role: 'user',
          mid: (umEl.dataset && umEl.dataset.mid) || ''
        };
      }
      return { author: '', role: '', mid: '' };
    }

    function canQuoteToComposer() {
      return !!findVisibleComposerInput();
    }

    function quoteText(text, meta) {
      const fn = typeof MH.quoteTextToComposer === 'function' ? MH.quoteTextToComposer : MH.quoteTextToComposerFallback;
      const ok = !!(fn && fn(text, meta || {}));
      if (ok && MH.toast) MH.toast('已引用到输入框', { icon: 'quote', tone: 'ok' });
      return ok;
    }

    function fillUserTextToComposer(text) {
      const fn = typeof MH.fillComposerText === 'function' ? MH.fillComposerText : MH.fillComposerTextFallback;
      const ok = !!(fn && fn(text));
      if (ok && MH.toast) MH.toast('已填入输入框', { icon: 'check-circle', tone: 'ok' });
      return ok;
    }

    function isSelectionNearTarget(sel, targetEl) {
      if (!sel || sel.isCollapsed || !sel.rangeCount || !targetEl) return false;
      try {
        const range = sel.getRangeAt(0);
        if (range.intersectsNode(targetEl)) return true;
        const anc = range.commonAncestorContainer;
        const ancEl = anc && anc.nodeType === 1 ? anc : anc && anc.parentElement;
        if (!ancEl) return false;
        if (ancEl.contains(targetEl) || targetEl.contains(ancEl)) return true;
        const boxSel = '.am, .um, .code-block, .pn-md, .pn-code, .pn-text, .art-md, .art-code, .page-wrap, .modal';
        const aBox = ancEl.closest && ancEl.closest(boxSel);
        const tBox = targetEl.closest && targetEl.closest(boxSel);
        if (aBox && tBox && aBox === tBox) return true;
      } catch (_) {}
      return false;
    }

    function findReadableBlock(targetEl, sel) {
      let ref = targetEl;
      if (sel && sel.rangeCount) {
        try {
          const anc = sel.getRangeAt(0).commonAncestorContainer;
          const ancEl = anc && anc.nodeType === 1 ? anc : anc && anc.parentElement;
          if (ancEl && ancEl.closest) ref = ancEl;
        } catch (_) {}
      }
      const probe = (selStr) => (targetEl && targetEl.closest && targetEl.closest(selStr)) || (ref && ref.closest && ref.closest(selStr)) || null;
      const codeBlock = probe('.code-block');
      if (codeBlock) return codeBlock.querySelector('pre code') || codeBlock.querySelector('code') || codeBlock;
      const preview = probe(PREVIEW_SEL);
      if (preview) {
        if (preview.matches('.pn-code, .art-code')) return preview.querySelector('code') || preview;
        return preview;
      }
      const preCode = probe('pre > code');
      if (preCode) return preCode;
      const amBody = probe('.am-body');
      if (amBody) {
        const amText = probe('.am-text') || amBody.querySelector('.am-text');
        if (amText && String(amText.textContent || '').trim()) return amText;
        return amBody;
      }
      const am = probe('.am');
      if (am) {
        return am.querySelector('.am-text') || am.querySelector('.am-body') || am;
      }
      const um = probe('.um');
      if (um) {
        return um.querySelector('.um-body') || um.querySelector('.um-bubble .um-text') || um.querySelector('.um-bubble') || um;
      }
      const pageWrap = probe('.page-wrap');
      if (pageWrap) return pageWrap;
      const modalBody = probe('.modal-body');
      if (modalBody) return modalBody;
      return probe('article, section, .card, .group') || targetEl;
    }

    function normalizeItems(raw) {
      const out = [];
      for (let i = 0; i < raw.length; i++) {
        const it = raw[i];
        if (!it) continue;
        if (it.type === 'sep') {
          if (!out.length || out[out.length - 1].type === 'sep') continue;
        }
        out.push(it);
      }
      while (out.length && out[out.length - 1].type === 'sep') out.pop();
      return out;
    }

    function makeCursorAnchor(x, y) {
      const vw = document.documentElement.clientWidth || window.innerWidth || 1280;
      const vh = document.documentElement.clientHeight || window.innerHeight || 720;
      const pad = 8;
      const cx = Math.max(pad, Math.min(Number.isFinite(x) ? x : Math.round(vw / 2), Math.max(pad, vw - pad)));
      const cy = Math.max(pad, Math.min(Number.isFinite(y) ? y : Math.round(vh / 2), Math.max(pad, vh - pad)));
      return {
        getBoundingClientRect() {
          return { left: cx, right: cx, top: cy, bottom: cy, width: 0, height: 0 };
        }
      };
    }

    function openMenu(e, items, label, onSelect) {
      if (!MH.menu || typeof MH.menu.open !== 'function') return false;
      const clean = normalizeItems(items);
      if (!clean.length) return false;
      e.preventDefault();
      let keyHandler = null;
      const detachKey = () => {
        if (keyHandler) {
          document.removeEventListener('keydown', keyHandler, true);
          keyHandler = null;
        }
      };
      MH.menu.open(makeCursorAnchor(e.clientX, e.clientY), {
        items: clean,
        width: 224,
        side: 'bottom',
        align: 'start',
        gap: 2,
        focus: false,
        autoActive: false,
        reopen: true,
        className: 'mh-compact mh-text-ctx-menu',
        label: label || '编辑与文本操作',
        onOpen: (menuEl) => {
          menuEl.addEventListener('mousedown', (ev) => ev.preventDefault());
          keyHandler = (ev) => {
            if (!menuEl.isConnected) { detachKey(); return; }
            if (ev.key === 'Escape') {
              ev.preventDefault();
              ev.stopPropagation();
              MH.menu.close(true);
              return;
            }
            if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
              if (MH.menu.onKey(ev)) ev.stopPropagation();
              return;
            }
            if (ev.key === 'Enter') {
              if (menuEl.querySelector('.menu-item.is-active') && MH.menu.onKey(ev)) {
                ev.stopPropagation();
              } else {
                MH.menu.close(true);
              }
              return;
            }
            if (ev.key === 'Tab') {
              MH.menu.close(true);
              return;
            }
            if (!ev.altKey && (ev.ctrlKey || ev.metaKey || ev.key.length === 1)) {
              MH.menu.close(true);
            }
          };
          document.addEventListener('keydown', keyHandler, true);
        },
        onClose: detachKey,
        onSelect
      });
      return true;
    }

    function openTextContextMenu(e) {
      if (!e || e.defaultPrevented || e.shiftKey) return false;
      const rawTarget = e.target;
      const targetEl = rawTarget && rawTarget.nodeType === 1 ? rawTarget : (rawTarget && rawTarget.parentElement);
      if (!targetEl || !targetEl.closest) return false;
      if (targetEl.closest(SKIP_ZONE_SEL)) return false;

      // Mode A — Editable input / textarea / contenteditable
      const editableEl = resolveEditable(targetEl);
      if (editableEl) {
        const snap = snapshotEditable(editableEl);
        const hasSel = snap.selectedText.length > 0;
        const items = [
          { id: 'cut', title: '剪切', icon: ctxIcon('cut'), meta: shortMeta('cut'), disabled: !hasSel || snap.isReadOnly || snap.isPassword },
          { id: 'copy', title: '复制', icon: ctxIcon('copy'), meta: shortMeta('copy'), disabled: !hasSel || snap.isPassword },
          { id: 'paste', title: '粘贴', icon: ctxIcon('paste'), meta: shortMeta('paste'), disabled: snap.isReadOnly },
          { id: 'del', title: '删除', icon: ctxIcon('trash'), meta: shortMeta('del'), disabled: !hasSel || snap.isReadOnly },
          { type: 'sep' },
          { id: 'select-all', title: '全选', icon: ctxIcon('select-all'), meta: shortMeta('selectAll'), disabled: snap.valueLen === 0 },
          { id: 'undo', title: '撤销', icon: ctxIcon('undo'), meta: shortMeta('undo'), disabled: snap.isReadOnly },
          { id: 'redo', title: '重做', icon: ctxIcon('redo'), meta: shortMeta('redo'), disabled: snap.isReadOnly }
        ];
        return openMenu(e, items, '编辑操作', (it) => {
          if (it.id === 'cut') {
            deleteEditableRange(snap);
            copyPlainText(snap.selectedText, '已剪切').then(() => {
              if (snap.el && snap.el.isConnected && document.activeElement !== snap.el) {
                try { snap.el.focus({ preventScroll: true }); } catch (_) {}
              }
            });
          } else if (it.id === 'copy') {
            copyPlainText(snap.selectedText, '已复制').then(() => {
              if (snap.el && snap.el.isConnected && document.activeElement !== snap.el) {
                restoreEditableSelection(snap);
              }
            });
          } else if (it.id === 'paste') {
            readPlainText().then((res) => {
              if (res && res.ok) insertEditableText(snap, res.text);
              else restoreEditableSelection(snap);
            });
          } else if (it.id === 'del') {
            deleteEditableRange(snap);
          } else if (it.id === 'select-all') {
            selectAllEditable(snap);
          } else if (it.id === 'undo') {
            runUndoRedo(snap, 'undo');
          } else if (it.id === 'redo') {
            runUndoRedo(snap, 'redo');
          }
        });
      }

      // Check active document text selection
      const sel = window.getSelection && window.getSelection();
      const rawSelected = sel && !sel.isCollapsed && isSelectionNearTarget(sel, targetEl) ? sel.toString() : '';
      const hasDocSelection = rawSelected.trim().length > 0;

      // Non-interference for media & dedicated component menus when no active selection
      if (!hasDocSelection) {
        if (targetEl.tagName === 'IMG' || targetEl.tagName === 'CANVAS' || targetEl.tagName === 'VIDEO' || targetEl.closest('img, canvas, video')) return false;
        if (targetEl.closest(OWN_CTX_SEL)) return false;
      }

      // Mode B — Selected text anywhere
      if (hasDocSelection) {
        const selectedText = rawSelected;
        const canQuote = canQuoteToComposer();
        const link = resolveLink(targetEl);
        const codeInfo = resolveCodeBlock(targetEl);
        const codeText = codeInfo ? extractCodeText(codeInfo) : '';
        const amEl = targetEl.closest('.am[data-mid], .am');
        const fullReplyText = amEl ? extractAgentReplyText(amEl) : '';
        const normSel = selectedText.replace(/\s+/g, ' ').trim();
        const normFull = fullReplyText.replace(/\s+/g, ' ').trim();
        const showFullReply = Boolean(amEl && fullReplyText && normSel !== normFull);
        const authorMeta = detectAuthorMeta(targetEl);
        const blockEl = findReadableBlock(targetEl, sel);

        const items = [
          { id: 'copy-sel', title: '复制', icon: ctxIcon('copy'), meta: shortMeta('copy') },
          canQuote ? { id: 'quote-sel', title: '引用到输入框', icon: ctxIcon('quote') } : null,
          link ? { id: 'copy-link', title: '复制链接', icon: ctxIcon('link') } : null,
          link ? { id: 'open-link', title: '打开链接', icon: ctxIcon('external') } : null,
          { type: 'sep' },
          codeText ? { id: 'copy-code', title: '复制整段代码', icon: ctxIcon('file-code') } : null,
          showFullReply ? { id: 'copy-reply', title: '复制整条回复', icon: ctxIcon('copy') } : null,
          blockEl ? { id: 'select-block', title: '全选当前块', icon: ctxIcon('select-all'), meta: shortMeta('selectAll') } : null
        ];
        return openMenu(e, items, '文本操作', (it) => {
          if (it.id === 'copy-sel') {
            copyPlainText(selectedText, '已复制选中内容');
          } else if (it.id === 'quote-sel') {
            quoteText(selectedText, authorMeta);
          } else if (it.id === 'copy-link' && link) {
            copyPlainText(link.copyValue, '已复制链接');
          } else if (it.id === 'open-link' && link) {
            openLink(link);
          } else if (it.id === 'copy-code' && codeText) {
            copyPlainText(codeText, '已复制代码');
          } else if (it.id === 'copy-reply' && fullReplyText) {
            copyPlainText(fullReplyText, '已复制整条回复');
          } else if (it.id === 'select-block' && blockEl) {
            selectElementContents(blockEl);
          }
        });
      }

      // Mode C — No text selected: Links, Code Blocks, Right-Panel Previews, Chat Messages
      const link = resolveLink(targetEl);
      if (link) {
        const amEl = targetEl.closest('.am[data-mid], .am');
        const replyText = amEl ? extractAgentReplyText(amEl) : '';
        const items = [
          { id: 'open-link', title: '打开链接', icon: ctxIcon('external') },
          { id: 'copy-link', title: '复制链接', icon: ctxIcon('link') },
          replyText ? { type: 'sep' } : null,
          replyText ? { id: 'copy-reply', title: '复制整条回复', icon: ctxIcon('copy') } : null
        ];
        return openMenu(e, items, '链接操作', (it) => {
          if (it.id === 'open-link') openLink(link);
          else if (it.id === 'copy-link') copyPlainText(link.copyValue, '已复制链接');
          else if (it.id === 'copy-reply' && replyText) copyPlainText(replyText, '已复制整条回复');
        });
      }

      // Skip action buttons / chrome toolbars when nothing is selected
      if (targetEl.closest('button, [role="button"], .am-foot, .um-foot, .code-head, .code-clamp-bar, .md-table-acts')) {
        return false;
      }

      // Code block (inline markdown .code-block or standalone pre > code)
      const codeInfo = resolveCodeBlock(targetEl);
      if (codeInfo) {
        const codeText = extractCodeText(codeInfo);
        if (!codeText) return false;
        const amEl = targetEl.closest('.am[data-mid], .am');
        const replyText = amEl ? extractAgentReplyText(amEl) : '';
        const canQuote = Boolean(amEl && canQuoteToComposer());
        const items = [
          { id: 'copy-code', title: '复制整段代码', icon: ctxIcon('file-code') },
          { id: 'select-code', title: '全选代码', icon: ctxIcon('select-all') },
          replyText ? { type: 'sep' } : null,
          replyText ? { id: 'copy-reply', title: '复制整条回复', icon: ctxIcon('copy') } : null,
          canQuote && replyText ? { id: 'quote-reply', title: '引用追问', icon: ctxIcon('quote') } : null
        ];
        return openMenu(e, items, '代码块操作', (it) => {
          if (it.id === 'copy-code') copyPlainText(codeText, '已复制代码');
          else if (it.id === 'select-code') selectElementContents(codeInfo.codeEl || codeInfo.container);
          else if (it.id === 'copy-reply' && replyText) copyPlainText(replyText, '已复制整条回复');
          else if (it.id === 'quote-reply' && amEl) {
            const qBtn = amEl.querySelector('[data-action="th-quote"]');
            if (qBtn && MH.actions && typeof MH.actions['th-quote'] === 'function') MH.actions['th-quote'](qBtn);
            else quoteText(replyText, Object.assign(detectAuthorMeta(amEl), { maxChars: 240 }));
          }
        });
      }

      // Right-panel document / code / text preview
      const previewEl = targetEl.closest(PREVIEW_SEL);
      if (previewEl) {
        const previewText = extractCleanDomText(previewEl);
        if (!previewText) return false;
        const selectTarget = previewEl.matches('.pn-code, .art-code') ? (previewEl.querySelector('code') || previewEl) : previewEl;
        const items = [
          { id: 'copy-all', title: '复制全文', icon: ctxIcon('copy') },
          { id: 'select-all', title: '全选内容', icon: ctxIcon('select-all') }
        ];
        return openMenu(e, items, '预览内容操作', (it) => {
          if (it.id === 'copy-all') copyPlainText(previewText, '已复制全文');
          else if (it.id === 'select-all') selectElementContents(selectTarget);
        });
      }

      // Agent reply (.am[data-mid], .am)
      const amEl = targetEl.closest('.am[data-mid], .am');
      if (amEl) {
        const replyText = extractAgentReplyText(amEl);
        if (!replyText) return false;
        const canQuote = canQuoteToComposer();
        const selectTarget = amEl.querySelector('.am-text') || amEl.querySelector('.am-body') || amEl;
        const items = [
          { id: 'copy-reply', title: '复制整条回复', icon: ctxIcon('copy') },
          canQuote ? { id: 'quote-reply', title: '引用追问', icon: ctxIcon('quote') } : null,
          { id: 'select-msg', title: '全选消息内容', icon: ctxIcon('select-all') }
        ];
        return openMenu(e, items, '回复操作', (it) => {
          if (it.id === 'copy-reply') {
            copyPlainText(replyText, '已复制整条回复');
          } else if (it.id === 'quote-reply') {
            const qBtn = amEl.querySelector('[data-action="th-quote"]');
            if (qBtn && MH.actions && typeof MH.actions['th-quote'] === 'function') MH.actions['th-quote'](qBtn);
            else quoteText(replyText, Object.assign(detectAuthorMeta(amEl), { maxChars: 240 }));
          } else if (it.id === 'select-msg') {
            selectElementContents(selectTarget);
          }
        });
      }

      // User bubble (.um)
      const umEl = targetEl.closest('.um');
      if (umEl) {
        const userText = extractUserMessageText(umEl);
        if (!userText) return false;
        const canFill = canQuoteToComposer();
        const selectTarget = umEl.querySelector('.um-body') || umEl.querySelector('.um-bubble .um-text') || umEl.querySelector('.um-bubble') || umEl;
        const items = [
          { id: 'copy-msg', title: '复制消息', icon: ctxIcon('copy') },
          canFill ? { id: 'fill-composer', title: '填入输入框', icon: ctxIcon('compose') } : null,
          { id: 'select-msg', title: '全选消息内容', icon: ctxIcon('select-all') }
        ];
        return openMenu(e, items, '消息操作', (it) => {
          if (it.id === 'copy-msg') copyPlainText(userText, '已复制消息');
          else if (it.id === 'fill-composer') fillUserTextToComposer(userText);
          else if (it.id === 'select-msg') selectElementContents(selectTarget);
        });
      }

      return false;
    }

    let bound = false;
    function attachListener() {
      if (bound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
      bound = true;
      document.addEventListener('contextmenu', openTextContextMenu);
    }
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading' || document.readyState === 'interactive') {
        document.addEventListener('DOMContentLoaded', attachListener, { once: true });
      } else {
        attachListener();
      }
    }

    return {
      open: openTextContextMenu,
      copyPlainText,
      readPlainText,
      formatShortcut,
      isEditable: isEditableEl
    };
  })();
})();
