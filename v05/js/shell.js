/* Huixin（彗心）· 外壳：顶部窗口栏（状态岛 / 搜索）、模块栏、任务侧栏、命令面板。
   数据全部来自 MH.model（彗心本机服务）；侧栏展开状态只存本机。顶栏多任务标签条已移除，导航靠侧栏 + 分屏。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;

  /* ================= 模块 ================= */
  MH.MODULES = [
    { id: 'workbench', icon: 'workbench', title: '工作台', href: '#/workbench', routes: ['workbench'] },
    { id: 'chat', icon: 'message', title: '对话', href: '#/home', routes: ['home', 'task'] },
    { id: 'teams', icon: 'users', title: '协作团队', href: '#/teams', routes: ['teams'] },
    { id: 'schedules', icon: 'clock-repeat', title: '定时任务', href: '#/schedules', routes: ['schedules'] },
    { id: 'ssh', icon: 'terminal', title: 'SSH 与隧道', href: '#/ssh', routes: ['ssh'] },
    { id: 'memory', icon: 'library', title: '记忆与知识库', href: '#/memory', routes: ['memory'] },
    { type: 'sep' },
    { id: 'integrations', icon: 'plug', title: '插件', href: '#/integrations', routes: ['integrations', 'plugins'] }
  ];
  const moduleOf = (routeName) => MH.MODULES.find((m) => m.routes && m.routes.includes(routeName)) || null;
  const PAGE_ICON = { workbench: 'workbench', home: 'compose', settings: 'gear', spaces: 'users' };

  /* 记住每个工作区（个人 / 各团队空间）最近访问的有效对话，点击左侧「对话」模块图标时返回而非跳空白首页 */
  const lastTaskBySpace = Object.create(null);
  if (MH.state && MH.state.lastChatBySpace && typeof MH.state.lastChatBySpace === 'object') {
    for (const [k, id] of Object.entries(MH.state.lastChatBySpace)) {
      if (typeof k === 'string' && k && typeof id === 'string' && id) {
        lastTaskBySpace[k] = '#/task/' + encodeURIComponent(id);
      }
    }
  }
  const curSpaceKey = () => (MH.spaces && MH.spaces.current && MH.spaces.current()?.id) || 'personal';
  function spaceKeyForSession(s) {
    if (!MH.spaces) return 'personal';
    if (typeof MH.spaces.known === 'function' && MH.spaces.known() && typeof MH.spaces.supported === 'function' && !MH.spaces.supported()) return 'personal';
    if (s) {
      const root = s.parentSessionId ? (M.session(s.parentSessionId) || s) : s;
      if (MH.spaces.state && !MH.spaces.state.loaded && root.spaceId) return root.spaceId;
      if (typeof MH.spaces.sessionSpaceId === 'function') {
        return MH.spaces.sessionSpaceId(root) || 'personal';
      }
      if (root.spaceId) return root.spaceId;
    }
    return curSpaceKey();
  }
  function persistLastChatForSpace(spaceKey, sessionId) {
    if (!spaceKey || !sessionId || !MH.state) return;
    const map = (MH.state.lastChatBySpace && typeof MH.state.lastChatBySpace === 'object' && !Array.isArray(MH.state.lastChatBySpace))
      ? MH.state.lastChatBySpace
      : (MH.state.lastChatBySpace = {});
    if (map[spaceKey] === sessionId) return;
    delete map[spaceKey];
    map[spaceKey] = sessionId;
    const keys = Object.keys(map);
    if (keys.length > 32) {
      for (let i = 0; i < keys.length - 32; i++) delete map[keys[i]];
    }
    if (!MH.embed && typeof MH.save === 'function') MH.save();
  }
  function normChatHash(hash) {
    return MH.tabs && typeof MH.tabs.norm === 'function' ? MH.tabs.norm(hash) : String(hash || '');
  }
  function isValidChatTaskHash(hash) {
    if (!hash || typeof hash !== 'string') return false;
    const h = normChatHash(hash);
    const r = MH.parseHash(h);
    if (!r || r.name !== 'task' || !r.params || !r.params.id) return false;
    if (!M.ready) return true;
    const s = M.session(r.params.id);
    return !!(s && !s.trashedAt && !s.purgedAt && (!MH.spaces || MH.spaces.inHere(s)));
  }
  function rememberTaskHash(hash) {
    if (!hash || typeof hash !== 'string') return;
    const h = normChatHash(hash);
    const r = MH.parseHash(h);
    if (!r || r.name !== 'task' || !r.params || !r.params.id) return;
    if (M.ready) {
      const s = M.session(r.params.id);
      if (!s || s.trashedAt || s.purgedAt) return;
      const spaceKey = spaceKeyForSession(s);
      lastTaskBySpace[spaceKey] = h;
      const root = s.parentSessionId ? (M.session(s.parentSessionId) || s) : s;
      if (root && root.id && !root.parentSessionId && !root.panelSideChatOf && !root.archived && !root.trashedAt && !root.purgedAt &&
          !(typeof M.isDraftSession === 'function' && M.isDraftSession(root))) {
        persistLastChatForSpace(spaceKey, root.id);
      }
    } else {
      lastTaskBySpace[curSpaceKey()] = h;
    }
  }
  function chatReturnHref() {
    const curHash = MH.tabs && typeof MH.tabs.current === 'function' ? MH.tabs.current()?.hash : null;
    if (curHash && isValidChatTaskHash(curHash)) return normChatHash(curHash);
    const key = curSpaceKey();
    const remembered = lastTaskBySpace[key];
    if (remembered && isValidChatTaskHash(remembered)) return remembered;
    const savedId = MH.state && MH.state.lastChatBySpace && MH.state.lastChatBySpace[key];
    if (typeof savedId === 'string' && savedId) {
      const savedHash = '#/task/' + encodeURIComponent(savedId);
      if (isValidChatTaskHash(savedHash)) return savedHash;
    }
    return '#/home';
  }

  /* ================= 标签页（内部状态，无顶栏 UI） =================
     仍用标签状态记路由与前进后退；工具页 exitUtil / 分屏挂起依赖它。
     顶栏标签条已删除，打开与切换任务走侧栏和分屏。 */
  MH.tabs = (function () {
    const MAX = 16;
    let list = [], active = null, root = null;
    // 全局浏览历史：每次路由变化记一条；后退 / 前进只在这条线上移动
    const hist = { stack: [], i: -1, moving: null };
    function record(hash) {
      if (hist.moving) { const target = hist.moving; hist.moving = null; if (target === hash) return; }
      if (hist.stack[hist.i] === hash) return;
      hist.stack = hist.stack.slice(0, hist.i + 1);
      hist.stack.push(hash);
      if (hist.stack.length > 100) hist.stack.shift();
      hist.i = hist.stack.length - 1;
    }
    function step(d) {
      const j = hist.i + d;
      if (j < 0 || j >= hist.stack.length) return;
      // 目标任务已被删除就跳过它
      let k = j;
      while (k >= 0 && k < hist.stack.length) {
        const r = MH.parseHash(hist.stack[k]);
        if (r.name !== 'task' || !M.ready || M.session(r.params.id)) break;
        hist.stack.splice(k, 1);
        if (d < 0) k--; else if (k >= hist.stack.length) return;
      }
      if (k < 0 || k >= hist.stack.length) { render(); return; }
      hist.i = k;
      hist.moving = hist.stack[k];
      navigate(hist.stack[k], { replace: true, fromHistory: true });
    }
    const norm = (h) => {
      const s = String(h || '').replace(/^#?\/?/, '').replace(/^task\/([^/]+)\/flow$/, 'task/$1');
      return '#/' + (s || 'home');
    };
    const newId = () => 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const cur = () => list.find((t) => t.id === active) || null;
    const find = (hash) => list.find((t) => t.hash === norm(hash)) || null;
    // 只有任务和新建任务占标签页；设置、用量、团队等有固定入口的页面直接在主区打开，不新增标签
    const tabbable = (hash) => { const n = MH.parseHash(norm(hash)).name; return n === 'task' || n === 'home'; };
    /** 工具页，或「分屏挂起时全宽打开的新任务」：地址是 home 但当前标签仍记着任务 */
    const onUtil = () => {
      const name = MH.parseHash(norm(location.hash)).name;
      if (name === 'task') return false;
      if (name === 'home') {
        const c = cur();
        return !!(c && norm(c.hash) !== '#/home');
      }
      return true;
    };

    function save() {
      MH.state.tabs = list.map((t) => ({ id: t.id, hash: t.hash, used: t.used || 0 }));
      MH.state.activeTab = active;
      MH.save();
    }
    function load() {
      const saved = Array.isArray(MH.state.tabs) ? MH.state.tabs : [];
      const seenHashes = new Set();
      list = saved.filter((t) => t && t.id && t.hash && tabbable(t.hash)).slice(0, MAX).map((t) => ({ id: t.id, hash: norm(t.hash), back: [], fwd: [], scroll: null, used: +t.used || 0 })).filter((t) => {
        if (seenHashes.has(t.hash)) return false;
        seenHashes.add(t.hash);
        return true;
      });
      active = list.some((t) => t.id === MH.state.activeTab) ? MH.state.activeTab : (list[0] && list[0].id) || null;
      let want = location.hash ? norm(location.hash) : null;
      const util = want && !tabbable(want) ? want : null;
      if (util) want = null;
      if (!list.length) { list.push({ id: newId(), hash: want || '#/home', back: [], fwd: [], scroll: null }); active = list[0].id; }
      else if (want && want !== cur().hash) {
        const ex = find(want);
        if (ex) active = ex.id; else { const t = { id: newId(), hash: want, back: [], fwd: [], scroll: null }; list.splice(list.indexOf(cur()) + 1, 0, t); active = t.id; }
      }
      cur().used = Date.now();
      save();
      if (cur()) rememberTaskHash(cur().hash);
      if (!util && norm(location.hash) !== cur().hash) location.replace(cur().hash);
    }
    function go(hash) {
      if (location.hash === hash) MH.route(); else location.replace(hash);
    }
    function navigate(hash, opts) {
      opts = opts || {};
      hash = norm(hash);
      if (!tabbable(hash)) { render(); go(hash); return; }
      /* 分屏已有多格时打开新任务：全宽挂起，不改当前任务标签、不进 rows */
      if (hash === '#/home' && !opts.newTab && MH.split && typeof MH.split.count === 'function' && MH.split.count() > 1) {
        render(); go(hash); return;
      }
      if (opts.newTab) return open(hash, opts.background);
      rememberTaskHash(hash);
      const c = cur();
      const ex = find(hash);
      if (ex && ex !== c) {
        // replace 表示当前页已失效（任务被删、记录不存在）：目标已在别的标签里开着，就关掉当前标签，不留下失效标签
        if (opts.replace && c) list.splice(list.indexOf(c), 1);
        activate(ex.id);
        return;
      }
      if (!c) { open(hash); return; }
      c.used = Date.now();
      if (c.hash !== hash) {
        if (!opts.replace) { c.back.push(c.hash); if (c.back.length > 60) c.back.shift(); c.fwd = []; }
        c.hash = hash;
        c.scroll = null;
        save();
      }
      render();
      go(hash);
    }
    function open(hash, background) {
      hash = norm(hash);
      if (!tabbable(hash)) { if (!background) { render(); go(hash); } return null; }
      if (hash === '#/home' && MH.split && typeof MH.split.count === 'function' && MH.split.count() > 1) {
        if (!background) { render(); go(hash); }
        return null;
      }
      const ex = find(hash);
      if (ex) { if (!background) activate(ex.id); return ex; }
      if (list.length >= MAX) {
        // 超出上限时关掉最久未用的非活动标签（后台打开、从没切过去的算最久未用）
        const victim = list.filter((t) => t.id !== active).reduce((a, b) => (!a || (b.used || 0) < (a.used || 0) ? b : a), null);
        if (victim) list.splice(list.indexOf(victim), 1);
      }
      const c = cur();
      const t = { id: newId(), hash, back: [], fwd: [], scroll: null, fresh: true, used: background ? 0 : Date.now(), opener: background && c ? c.id : null };
      // 和浏览器一样：从同一页连续在后台打开的标签按打开顺序排在它后面
      let at = c ? list.indexOf(c) + 1 : list.length;
      if (background && c) while (at < list.length && list[at].opener === c.id) at++;
      list.splice(at, 0, t);
      if (!background) {
        active = t.id;
        rememberTaskHash(hash);
      }
      save();
      render();
      if (!background) go(hash);
      else MH.toast('已打开');
      return t;
    }
    function activate(id) {
      const t = list.find((x) => x.id === id);
      if (!t) return;
      t.used = Date.now();
      rememberTaskHash(t.hash);
      if (id === active) { render(); go(t.hash); return; }
      active = id;
      // 切换标签后不再把新的后台标签接在旧页后面
      list.forEach((x) => { x.opener = null; });
      save();
      render();
      go(t.hash);
    }
    function close(id) {
      const i = list.findIndex((t) => t.id === id);
      if (i < 0) return;
      const wasActive = id === active;
      list.splice(i, 1);
      if (!list.length) list.push({ id: newId(), hash: '#/home', back: [], fwd: [], scroll: null });
      if (wasActive) {
        const next = list[Math.min(i, list.length - 1)];
        active = next.id;
        save();
        render();
        go(next.hash);
      } else { save(); render(); }
    }
    function closeOthers(id) { list = list.filter((t) => t.id === id); active = id; save(); render(); go(cur().hash); }
    function back() { step(-1); }
    function forward() { step(1); }
    /** 地址被外部改动（手动输入、重定向）时同步到当前标签页；同时记进全局历史 */
    function sync() {
      const hash = norm(location.hash);
      record(hash);
      const c = cur();
      if (!tabbable(hash)) { render(); return; }
      rememberTaskHash(hash);
      if (hash === '#/home' && c && norm(c.hash) !== '#/home' && MH.split && typeof MH.split.count === 'function' && MH.split.count() > 1) {
        render(); return;
      }
      if (!c) { open(hash); return; }
      if (c.hash === hash) { render(); return; }
      const ex = find(hash);
      if (ex) { active = ex.id; ex.used = Date.now(); }
      else { c.back.push(c.hash); c.hash = hash; c.fwd = []; }
      save();
      render();
    }
    /** 会话被删除后，指向它的后台标签自动关闭 */
    function prune() {
      if (!M.ready) return;
      let changed = false;
      list = list.filter((t) => {
        const r = MH.parseHash(t.hash);
        if (r.name !== 'task' || M.session(r.params.id) || t.id === active) return true;
        changed = true;
        return false;
      });
      if (changed) { save(); render(); }
    }

    /* ---------- 渲染 ---------- */
    function render() {
      // 顶栏多任务标签条已移除：只同步后退/前进按钮，不画标签 DOM
      const bb = MH.$('[data-action="tab-back"]'), fb = MH.$('[data-action="tab-forward"]');
      if (bb) bb.disabled = hist.i <= 0;
      if (fb) fb.disabled = hist.i >= hist.stack.length - 1;
    }
    function mount(el) {
      root = el;
      if (root) {
        root.hidden = true;
        root.setAttribute('aria-hidden', 'true');
        root.removeAttribute('role');
        root.innerHTML = '';
      }
      // 标签条 UI 已删除：导航改走侧栏 + 分屏；后退/前进/exitUtil 仍用内部标签状态
    }
    
    /** 离开工具页：回到当前标签记住的对话/主页，不改标签前进后退栈，分屏由 split.syncUtilPause 恢复 */
    function exitUtil() {
      if (!onUtil()) return false;
      const c = cur();
      render();
      go(c ? c.hash : '#/home');
      return true;
    }
    return {
      load, mount, render, navigate, open, activate, close, back, forward, sync, prune, exitUtil,
      current: cur, list: () => list.slice(), norm, isUtil: onUtil, tabbable
    };
  })();

  /* ================= 模块栏 ================= */
  function railItemData(m, routeName) {
    if (m.type === 'sep') return { sep: true };
    const on = m.routes.includes(routeName);
    let badge = '', href = m.id === 'chat' ? chatReturnHref() : m.href, tip = m.title;
    if (M.ready) {
      // 模块栏的提示都按当前工作区算；其他工作区的事由顶部工作区卡片角标提示
      const here = MH.spaces ? MH.spaces.inHere : () => true;
      const team = !!(MH.spaces && MH.spaces.current());
      if (m.id === 'chat') {
        const title = team ? '团队对话' : m.title;
        const waiting = M.pendingApprovals().concat(M.pendingUserInputs(), M.pendingInteractions()).filter((x) => here(x.session)).length;
        if (waiting) {
          badge = '<span class="rail-badge is-wait">' + (waiting > 99 ? '99+' : waiting) + '</span>';
          tip = title + ' · ' + waiting + ' 个待确认';
        } else {
          tip = title;
          if (M.sessions.some((s) => here(s) && M.sessionStatus(s).key === 'running')) badge = '<span class="rail-dot is-run" aria-hidden="true"></span>';
        }
      } else if (m.id === 'teams' && M.workflows.some((w) => w.status === 'running')) badge = '<span class="rail-dot is-run" aria-hidden="true"></span>';
      else if (m.id === 'schedules' && (M.schedules || []).some((x) => x.lastRun && x.lastRun.status === 'failed')) badge = '<span class="rail-dot is-err" aria-hidden="true"></span>';
    }
    if (m.id === 'memory') {
      const pending = Math.max(0, Math.floor(Number(M.memoryPendingCount) || 0));
      if (pending > 0) {
        badge = '<span class="rail-badge is-wait">' + (pending > 99 ? '99+' : pending) + '</span>';
        tip = m.title + ' · ' + pending + ' 条待审核';
      }
    }
    return { sep: false, id: m.id, icon: m.icon, on, href, tip, badge };
  }
  function railItemHtml(d) {
    if (d.sep) return '<div class="rail-sep" role="separator"></div>';
    return '<a class="rail-item" data-rail-id="' + esc(d.id) + '" href="' + esc(d.href) + '" data-tip="' + esc(d.tip) + '" data-tip-side="right"' + (d.on ? ' aria-current="page"' : '') + ' aria-label="' + esc(d.tip) + '">' +
      MH.icon(d.icon) + d.badge + '</a>';
  }
  function patchRailItem(a, d) {
    if (d.on) {
      if (a.getAttribute('aria-current') !== 'page') a.setAttribute('aria-current', 'page');
    } else if (a.hasAttribute('aria-current')) {
      a.removeAttribute('aria-current');
    }
    if (a.getAttribute('href') !== d.href) a.setAttribute('href', d.href);
    if (a.getAttribute('data-tip') !== d.tip) a.setAttribute('data-tip', d.tip);
    if (a.getAttribute('aria-label') !== d.tip) a.setAttribute('aria-label', d.tip);
    if (a._badgeHtml !== d.badge) {
      a.querySelectorAll(':scope > .rail-badge, :scope > .rail-dot').forEach((n) => n.remove());
      if (d.badge) a.insertAdjacentHTML('beforeend', d.badge);
      a._badgeHtml = d.badge;
    }
  }
  /** 侧栏左上角的模式标题（像 ChatGPT / Codex）：「对话 ∨」或「团队 ∨」，点开下拉在两种模式间切换（MH.spaces.openSwitcher）。
      另一种模式里有待处理、运行中或未读完成时，标题后面带紧凑状态指示（待确认数字或状态点）。后端还没报告能力时不显示。 */
  function wsTitle(cur) {
    const SP = MH.spaces;
    if (!SP || !SP.known()) return '';
    let act = { wait: 0, running: 0, queued: 0, busy: 0, failed: 0, unread: 0 };
    if (M.ready && SP.supported()) {
      if (cur) {
        if (typeof SP.personalActivity === 'function') act = SP.personalActivity();
        else act.wait = (M.sessions || []).filter((s) => !s.archived && !SP.sessionSpaceId(s) && M.sessionStatus(s).key === 'waiting').length;
      } else {
        if (typeof SP.teamsActivity === 'function') act = SP.teamsActivity(null);
        else (SP.list() || []).forEach((sp) => {
          const a = SP.spaceActivity(sp) || {};
          act.wait += a.wait || 0;
          act.running += a.running || (a.live ? 1 : 0);
          act.unread += a.unread || 0;
          act.failed += a.failed || 0;
        });
      }
    }
    const name = cur ? '团队' : '对话';
    const other = cur ? '对话' : '团队';
    const busyCount = (act.running || 0) + (act.queued || 0);
    const tips = [];
    if (act.wait) tips.push(act.wait + ' 项待审批');
    if (act.failed) tips.push(act.failed + ' 项失败');
    if (act.running) tips.push(act.running + ' 项运行中');
    else if (act.queued) tips.push(act.queued + ' 项排队中');
    if (act.unread) tips.push(act.unread + ' 条未读');
    const summary = tips.join(' · ');
    const label = '当前：' + name + '模式，切换到' + other + '模式' + (summary ? '（' + other + '里有 ' + summary + '）' : '');
    let dotHtml = '';
    if (act.wait) dotHtml = '<span class="ws-title-dot is-wait" aria-hidden="true"></span>';
    else if (act.failed || act.unread) dotHtml = '<span class="ws-title-dot is-unread" aria-hidden="true"></span>';
    else if (busyCount) dotHtml = '<span class="ws-title-dot is-run" aria-hidden="true"></span>';
    return '<button class="ws-title' + (dotHtml ? ' has-other-activity' : '') + '" type="button" data-action="space-switcher" aria-haspopup="menu" aria-expanded="false"' +
      (act.wait ? ' data-other-wait="' + act.wait + '"' : '') +
      (act.failed ? ' data-other-failed="' + act.failed + '"' : '') +
      (act.unread ? ' data-other-unread="' + act.unread + '"' : '') +
      (busyCount ? ' data-other-running="' + busyCount + '"' : '') +
      (summary ? ' data-tip="' + esc(other + ' · ' + summary) + '"' : '') +
      ' aria-label="' + esc(label) + '">' +
      '<b>' + name + '</b>' + MH.icon('chevron-down', 'ws-title-chev') + dotHtml + '</button>';
  }
  let lastRailPillTop = null;
  MH.renderRail = function () {
    if (MH.embed) return;
    const el = MH.$('#rail');
    if (!el) return;
    if (!el._railClickBound) {
      el._railClickBound = true;
      el.addEventListener('click', (e) => {
        if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        const a = e.target && e.target.closest && e.target.closest('a.rail-item[data-rail-id="chat"]');
        if (!a || !el.contains(a)) return;
        const targetHash = chatReturnHref();
        const curRouteHash = normChatHash(location.hash);
        if (curRouteHash === targetHash) {
          e.preventDefault();
          if (typeof closeOverlaySidebar === 'function') closeOverlaySidebar();
          return;
        }
        const curTab = MH.tabs && typeof MH.tabs.current === 'function' ? MH.tabs.current() : null;
        const curTabHash = curTab && curTab.hash ? normChatHash(curTab.hash) : null;
        if (MH.tabs && typeof MH.tabs.isUtil === 'function' && MH.tabs.isUtil() && curTabHash === targetHash && targetHash !== '#/home') {
          e.preventDefault();
          MH.tabs.exitUtil();
          return;
        }
        e.preventDefault();
        MH.go(targetHash);
      });
    }
    const r = MH.state.route.name;
    const agents = M.agents();
    const ready = agents.filter((a) => a.state === 'ok').length;
    const updates = agents.filter(a => a.versionInfo && a.versionInfo.updateAvailable && a.versionInfo.updateSupported === true && !a.versionInfo.error && !a.versionInfo.checkStale).length;
    let tone = '', tip;
    if (!M.online) { tone = 'is-err'; tip = '本机服务未连接'; }
    // 已经有可用的智能体时，后台刷新只在提示里说一句，不把状态点变成等待色（每分钟刷新一次，不该一直闪）
    else if (!M.connectionsLoaded || (M.connectionsScanning && !ready)) { tone = 'is-wait'; tip = '正在检测本机智能体'; }
    else if (!ready) { tone = 'is-err'; tip = '没有可用的智能体'; }
    else tip = '本机智能体：' + ready + ' 个可用' + (M.connectionsScanning ? '（正在刷新）' : '');
    if (updates) tip += '；' + updates + ' 个有新版本';
    const SP = MH.spaces, spacesOn = !!(SP && SP.supported());
    const mods = MH.MODULES.filter((m) => !(spacesOn && m.id === 'teams'));
    const items = mods.map((m) => railItemData(m, r));
    const modKey = mods.map((m) => (m.type === 'sep' ? 'sep' : m.id)).join(',');
    const needMount = el._railModKey !== modKey || !el.querySelector('.rail-items .rail-active-pill') || !el.querySelector('.rail-bottom .rail-agents');
    if (needMount) {
      el.innerHTML = '<div class="rail-items"><span class="rail-active-pill" aria-hidden="true"></span>' + items.map(railItemHtml).join('') + '</div>' +
        '<div class="rail-bottom">' +
        '<button class="rail-agents" type="button" data-action="agents-menu" data-tip="' + esc(tip) + '" data-tip-side="right" aria-label="' + esc(tip) + '" aria-haspopup="menu">' +
        MH.icon('bot', 'ic-lg') + '<span class="rail-dot' + (tone ? ' ' + tone : '') + '" aria-hidden="true"></span>' + (updates ? '<span class="rail-agent-update-badge" aria-hidden="true">' + (updates > 9 ? '9+' : updates) + '</span>' : '') + '</button>' +
        '<a class="rail-item" data-rail-id="trash" href="#/trash" data-tip="回收站" data-tip-side="right"' + (r === 'trash' ? ' aria-current="page"' : '') + ' aria-label="回收站">' + MH.icon('trash') + '</a>' +
        '<a class="rail-item" data-rail-id="settings" href="#/settings/general" data-tip="设置" data-kbd="Ctrl ," data-tip-side="right"' + (r === 'settings' ? ' aria-current="page"' : '') + ' aria-label="设置">' + MH.icon('gear') + '</a>' +
        '</div>';
      el._railModKey = modKey;
      el.querySelectorAll('.rail-items > .rail-item').forEach((a) => {
        const d = items.find((x) => !x.sep && x.id === a.dataset.railId);
        if (d) a._badgeHtml = d.badge;
      });
    } else {
      // 就地增量更新模块栏：不重建 .rail-active-pill 与图标节点，避免后台轮询触发胶囊与左侧橙条周期性重播闪烁
      const itemsBoxNow = el.querySelector('.rail-items');
      items.forEach((d) => {
        if (d.sep) return;
        const a = itemsBoxNow && itemsBoxNow.querySelector(':scope > .rail-item[data-rail-id="' + CSS.escape(d.id) + '"]');
        if (a) patchRailItem(a, d);
      });
      const bottomBox = el.querySelector('.rail-bottom');
      const agentsBtn = bottomBox && bottomBox.querySelector('.rail-agents');
      if (agentsBtn) {
        if (agentsBtn.getAttribute('data-tip') !== tip) agentsBtn.setAttribute('data-tip', tip);
        if (agentsBtn.getAttribute('aria-label') !== tip) agentsBtn.setAttribute('aria-label', tip);
        const dot = agentsBtn.querySelector(':scope > .rail-dot');
        const dotCls = 'rail-dot' + (tone ? ' ' + tone : '');
        if (dot && dot.className !== dotCls) dot.className = dotCls;
        const badgeText = updates ? (updates > 9 ? '9+' : String(updates)) : '';
        const oldBadge = agentsBtn.querySelector(':scope > .rail-agent-update-badge');
        if (badgeText) {
          if (oldBadge) { if (oldBadge.textContent !== badgeText) oldBadge.textContent = badgeText; }
          else agentsBtn.insertAdjacentHTML('beforeend', '<span class="rail-agent-update-badge" aria-hidden="true">' + badgeText + '</span>');
        } else if (oldBadge) {
          oldBadge.remove();
        }
      }
      ['trash', 'settings'].forEach((id) => {
        const a = bottomBox && bottomBox.querySelector(':scope > .rail-item[data-rail-id="' + id + '"]');
        if (!a) return;
        if (r === id) { if (a.getAttribute('aria-current') !== 'page') a.setAttribute('aria-current', 'page'); }
        else if (a.hasAttribute('aria-current')) a.removeAttribute('aria-current');
      });
    }
    const itemsBox = el.querySelector('.rail-items');
    const pill = itemsBox && itemsBox.querySelector('.rail-active-pill');
    const activeItem = itemsBox && itemsBox.querySelector('.rail-item[aria-current="page"]');
    if (pill && activeItem) {
      const nextTop = activeItem.offsetTop;
      const nextH = activeItem.offsetHeight;
      if (pill.classList.contains('is-ready') && lastRailPillTop === nextTop) {
        if (pill._h !== nextH) { pill.style.height = nextH + 'px'; pill._h = nextH; }
      } else if (lastRailPillTop !== null && lastRailPillTop !== nextTop && !(MH.motion && MH.motion.reduced())) {
        pill.classList.remove('is-instant');
        pill.style.height = nextH + 'px'; pill._h = nextH;
        if (!pill.classList.contains('is-ready')) {
          pill.classList.add('is-instant');
          pill.style.transform = 'translateY(' + lastRailPillTop + 'px)';
          pill.classList.add('is-ready');
          void pill.offsetHeight;
          pill.classList.remove('is-instant');
        }
        pill.style.transform = 'translateY(' + nextTop + 'px)';
        lastRailPillTop = nextTop;
      } else {
        pill.classList.add('is-instant');
        pill.style.height = nextH + 'px'; pill._h = nextH;
        pill.style.transform = 'translateY(' + nextTop + 'px)';
        pill.classList.add('is-ready');
        void pill.offsetHeight;
        pill.classList.remove('is-instant');
        lastRailPillTop = nextTop;
      }
    } else {
      if (pill) pill.classList.remove('is-ready');
      lastRailPillTop = null;
    }
  };

  /* ================= 任务侧栏 ================= */
  const ROW_LIMIT = 6;
  const showAll = {};
  let justPinnedId = null, justPinnedTimer = null, showMoreMessages = false;

  function sessionActivityIso(s) {
    if (!s) return '';
    if (typeof M.activityAt === 'function') return String(M.activityAt(s) || '');
    return String(s.lastActivityAt || s.createdAt || '');
  }
  function sessionSeenAt(id) {
    return (M.ui && M.ui.seen && M.ui.seen[id])
      || (MH.state && MH.state.seen && MH.state.seen[id])
      || null;
  }
  function isStatusAcknowledged(s) {
    if (!s) return true;
    if (s.unread === true) return false;
    const act = sessionActivityIso(s);
    if (act && M.ui && M.ui.dismissed && M.ui.dismissed[s.id + '@' + act]) return true;
    const seenAt = sessionSeenAt(s.id);
    if (!seenAt) return false;
    return !act || String(act) <= String(seenAt);
  }

  function rowMeta(s) {
    const st = M.sessionStatus(s);
    switch (st.key) {
      case 'running':
      case 'stopping': return '<span class="spinner spinner-sm" aria-label="' + st.label + '"></span>';
      case 'waiting': return '<span class="tag-wait sb-st-pill is-wait">' + esc(st.label) + '</span>';
      case 'queued': return '<span class="tag-dim sb-st-pill is-queue">排队中</span>';
      case 'paused':
        if (!isStatusAcknowledged(s)) return '<span class="tag-dim sb-st-pill is-paused">已暂停</span>';
        break;
      case 'failed':
        if (!isStatusAcknowledged(s)) return '<span class="tag-err sb-st-pill is-err">失败</span>';
        break;
      case 'interrupted':
        if (!isStatusAcknowledged(s)) return '<span class="tag-dim sb-st-pill is-interrupted">已中断</span>';
        break;
    }
    return (M.isUnread(s) ? '<span class="dot dot-new" aria-label="有新回复"></span>' : '') +
      '<span class="time">' + esc(M.sessionDisambig(s) || MH.ago(s.updatedAt)) + '</span>';
  }
  function groupSummary(list) {
    const keys = list.map((s) => M.sessionStatus(s).key);
    if (keys.includes('waiting')) return '<span class="dot dot-wait" aria-label="有任务等你处理"></span>';
    if (keys.includes('running') || keys.includes('stopping')) return '<span class="spinner spinner-sm" aria-label="有任务在执行"></span>';
    if (list.some((s) => M.isUnread(s))) return '<span class="dot dot-new" aria-label="有新回复"></span>';
    return '';
  }
  /** 项目树里的任务行：右侧只放状态记号——执行中转圈，等你处理 / 有新结果是橙点，未查看的失败是红点 */
  function treeMeta(s) {
    const st = M.sessionStatus(s);
    if (st.key === 'running' || st.key === 'stopping') return '<span class="spinner spinner-sm" aria-label="' + esc(st.label) + '"></span>';
    if (st.key === 'waiting') return '<span class="sb-dot" role="img" aria-label="等你处理"></span>';
    if (st.key === 'queued') return '<span class="sb-dot is-queue" role="img" aria-label="排队中" title="排队中"></span>';
    if (st.key === 'failed') return isStatusAcknowledged(s) ? '' : '<span class="sb-dot is-err" role="img" aria-label="失败"></span>';
    if (M.isUnread(s)) return '<span class="sb-dot is-new" role="img" aria-label="有新结果"></span>';
    return '';
  }
  function projSectionOpen() { return !(MH.state.projOpen && MH.state.projOpen.__section === false); }
  function sessionRow(s, activeId, opts) {
    opts = opts || {};
    const on = s.id === activeId;
    const twin = M.sessionDisambig(s);
    const engine = M.sessionEngine(s), native = M.nativeSessionFor(s);
    const displayTitle = s.title && s.title !== '新会话' ? s.title : (() => {
      const qt = typeof M.sessionTasks === 'function' ? M.sessionTasks(s.id).find((t) => t && t.status === 'queued' && t.input && t.input.text) : null;
      return (qt && String(qt.input.text).split('\n')[0].slice(0, 40).trim()) || s.title || '新任务';
    })();
    const stKey = M.sessionStatus(s).key;
    const liveCls = (stKey === 'running' || stKey === 'stopping') ? ' is-running' : stKey === 'waiting' ? ' is-waiting' : '';
    const pinCls = opts.pin ? ' is-pinned' + (s.id === justPinnedId ? ' is-just-pinned' : '') : '';
    return '<a class="sb-row' + pinCls + liveCls + '" draggable="true" href="#/task/' + esc(s.id) + '"' + (on ? ' aria-current="page"' : '') + ' data-session="' + esc(s.id) + '"' +
      (native ? ' data-action="native-session-open" data-native-id="' + esc(native.id) + '"' : '') + ' title="' + esc((opts.whoTitle || MH.engineName(engine)) + ' · ' + displayTitle + (twin ? ' · ' + twin : '')) + '">' +
      (opts.pin ? MH.icon('pin', 'sb-pin') : '') +
      (opts.who ? '<span class="sb-engine sp-who' + (opts.whoMulti ? ' is-multi' : '') + '"' + (opts.whoTitle ? ' title="' + esc(opts.whoTitle) + '"' : '') + '>' + opts.who + '</span>' : '<span class="sb-engine" title="' + esc(MH.engineName(engine)) + '">' + MH.tile(engine, 16) + '</span>') +
      '<span class="label">' + esc(displayTitle) + '</span>' +
      (opts.sub ? '<span class="sub">' + esc(M.projectLabel(s.project)) + '</span>' : '') +
      '<span class="meta has-more">' + (opts.tree ? treeMeta(s) : rowMeta(s)) +
      '<span class="icon-btn icon-btn-xs more-btn" role="button" tabindex="-1" data-action="session-menu" data-id="' + esc(s.id) + '" aria-label="更多操作" aria-haspopup="menu">' + MH.icon('more', 'ic-sm') + '</span>' +
      (s.archived
        ? '<span class="icon-btn icon-btn-xs more-btn restore-btn" role="button" tabindex="-1" data-action="session-unarchive" data-id="' + esc(s.id) + '" data-tip="恢复到列表" aria-label="恢复到列表">' + MH.icon('undo', 'ic-sm') + '</span>'
        : '<span class="icon-btn icon-btn-xs more-btn pin-btn' + (s.pinned ? ' is-pinned' : '') + '" role="button" tabindex="-1" data-action="session-pin" data-id="' + esc(s.id) + '" data-tip="' + (s.pinned ? '取消置顶' : '置顶') + '" aria-label="' + (s.pinned ? '取消置顶' : '置顶') + '" aria-pressed="' + !!s.pinned + '">' + MH.icon('pin', 'ic-sm') + '</span>') +
      '</span></a>';
  }

  /** 项目展开状态：手动展开/收起优先；否则当前任务所在项目与唯一项目默认展开 */
  function isOpen(key, activeKey, total) {
    const v = MH.state.projOpen && MH.state.projOpen[key];
    if (v != null) return v;
    return key === activeKey || total === 1;
  }

  /** 项目图标块：名称哈希取色相（一组精选色相，明度和饱和度统一）的小圆角色块，块里是同色的文件夹线条图标；
      展开 = 打开的文件夹，收起 = 闭合的文件夹；悬停时图标淡出、换成展开箭头。未归属文件夹用中性虚线框。 */
  const GLYPH_HUES = [18, 42, 68, 148, 172, 200, 228, 256, 284, 318, 342];
  function projGlyph(g, open) {
    let h = 0;
    for (const ch of String(g.path || g.label || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    const neutral = !g.path || g.key === '__unassigned';
    return '<span class="proj-ic' + (neutral ? ' is-neutral' : '') + '" aria-hidden="true"' + (neutral ? '' : ' style="--pg-h:' + GLYPH_HUES[h % GLYPH_HUES.length] + '"') + '>' +
      '<span class="proj-glyph">' + MH.icon(open ? 'folder-open' : 'folder', 'ic') + '</span>' +
      '<svg class="ic chev-r" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 6.5l5.5 5.5-5.5 5.5"/></svg></span>';
  }

  /** 项目下 Agent 子分组展开状态：手动切换优先；活跃对话所在组、唯一组或已载入组默认展开，未载入的其它 Agent 组默认收起带计数 */
  function isAgentGroupOpen(projKey, bucket, totalBuckets) {
    const agKey = '__ag:' + projKey + ':' + bucket.engine;
    const v = MH.state && MH.state.projOpen && MH.state.projOpen[agKey];
    if (v != null) return v;
    if (bucket.hasActive || totalBuckets === 1) return true;
    return bucket.rows.length > 0;
  }

  /** 这一次绘制里在展开的项目下已经出现的任务（「最近」里同一行不再重复高亮） */
  let shownInTree = new Set();
  function projectsHtml(activeId) {
    shownInTree = new Set();
    const groups = M.sidebarProjectGroups().filter((g) => g.sessions.length || g.project || g.nativeCount || g.nativePreview);
    if (!groups.length) {
      // 没有项目时只留一行灰字，入口在分区标题右边的「+」
      return nativeHistoryStatusHtml() + '<div class="sb-hint">还没有项目，点右上角 + 添加文件夹</div>';
    }
    const act = activeId ? M.session(activeId) : null;
    const activeKey = act ? (groups.find((g) => M.nativeFolderPath(g.path) === M.nativeFolderPath(act.project)) || {}).key : null;
    const groupByAgent = !MH.state || MH.state.projGroupByAgent !== false;
    const addRow = '<button class="sb-row sb-new-proj" type="button" data-action="new-project">' + MH.icon('folder-plus') + '<span class="label">新建项目</span></button>';
    let section = undefined;
    const showSections = groups.some((g) => g.section);
    return nativeHistoryStatusHtml() + groups.map((g) => {
      const sectionLabel = showSections && section !== (g.section || null) ? '<div class="sb-project-section" role="heading" aria-level="3">' + esc(g.section || '默认') + '</div>' : '';
      section = g.section || null;
      const open = isOpen(g.key, activeKey, groups.length);
      if (open && projSectionOpen() && g.nativeKey) M.loadNativeSessionGroup(g.nativeKey).catch(() => {});
      let rows = '', more = '', reading = '', failure = '', empty = '', elsewhere = '';
      if (open) {
        const page = g.nativeKey && M.nativeSessionPages[g.nativeKey];
        const list = M.sidebarProjectRows(g, activeId);
        const limit = showAll[g.key] || ROW_LIMIT;
        const renderRow = (row, visible) => {
          if (row.kind === 'native') return nativeSessionRow(row.native, activeId);
          if (visible) shownInTree.add(row.session.id);
          return sessionRow(row.session, activeId, { tree: true });
        };
        const buckets = groupByAgent && typeof M.sidebarProjectAgentGroups === 'function' ? M.sidebarProjectAgentGroups(g, activeId) : null;
        if (buckets && buckets.length) {
          const single = buckets.length === 1;
          rows = buckets.map((bucket) => {
            const agKey = '__ag:' + g.key + ':' + bucket.engine;
            const agOpen = isAgentGroupOpen(g.key, bucket, buckets.length);
            const agPage = g.nativeKey && M.nativeSessionEnginePages && M.nativeSessionEnginePages[g.nativeKey + ':' + bucket.engine];
            const needsEngineLoad = open && projSectionOpen() && agOpen && g.nativeKey && typeof M.loadNativeSessionGroupEngine === 'function' &&
              bucket.nativeCount > bucket.loadedNativeCount && !(agPage && (agPage.loaded || agPage.loading || agPage.error));
            if (needsEngineLoad) M.loadNativeSessionGroupEngine(g.nativeKey, bucket.engine).catch(() => {});
            const agLimit = single ? limit : (showAll[agKey] || ROW_LIMIT);
            const agRows = agOpen ? bucket.rows.slice(0, agLimit).map((row) => renderRow(row, open && projSectionOpen() && agOpen)).join('') : '';
            const agHasMore = agOpen && (single
              ? (list.length > limit || (page && page.cursor))
              : (bucket.rows.length > agLimit || (agPage && agPage.cursor) || (!(agPage && agPage.loaded) && bucket.nativeCount > bucket.loadedNativeCount)));
            const agReading = agOpen && agPage && agPage.loading ? '<div class="sb-more sb-ag-more is-static" role="status"><span class="spinner spinner-sm"></span> 正在读取…</div>' : '';
            const agMore = agHasMore
              ? (single
                ? '<button class="sb-more" type="button" data-action="project-more" data-key="' + esc(g.key) + '"' + (page && page.loading ? ' disabled' : '') + '>显示更多</button>'
                : '<button class="sb-more sb-ag-more" type="button" data-action="project-agent-more" data-key="' + esc(g.key) + '" data-engine="' + esc(bucket.engine) + '"' + (agPage && agPage.loading ? ' disabled' : '') + '>显示更多</button>')
              : '';
            const agEmpty = agOpen && !agRows && !agReading ? '<div class="sb-more sb-ag-more is-static">暂无可显示对话</div>' : '';
            return '<section class="sb-agent-group" data-agent-group="' + esc(g.key + ':' + bucket.engine) + '" data-engine="' + esc(bucket.engine) + '" data-open="' + agOpen + '">' +
              '<button class="sb-ag-head" type="button" data-action="toggle-proj-agent" data-key="' + esc(g.key) + '" data-engine="' + esc(bucket.engine) + '" aria-expanded="' + agOpen + '">' +
              '<svg class="ic sb-ag-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 6.5l5.5 5.5-5.5 5.5"/></svg>' +
              '<span class="sb-ag-ic">' + MH.tile(bucket.engine, 16) + '</span>' +
              '<span class="sb-ag-name">' + esc(bucket.label) + '</span>' +
              '<span class="sb-ag-count">' + esc(bucket.count) + '</span>' +
              '</button><div class="sb-ag-body"><div>' + agRows + agReading + agMore + agEmpty + '</div></div></section>';
          }).join('');
        } else {
          rows = list.slice(0, limit).map((row) => renderRow(row, open && projSectionOpen())).join('');
          const hasMore = list.length > limit || page && page.cursor;
          more = hasMore ? '<button class="sb-more" type="button" data-action="project-more" data-key="' + esc(g.key) + '"' + (page && page.loading ? ' disabled' : '') + '>显示更多</button>' : '';
        }
        reading = page && page.loading ? '<div class="sb-more is-static" role="status"><span class="spinner spinner-sm"></span> 正在读取会话…</div>' : '';
        failure = page && page.error ? '<div class="sb-hint" role="status">' + (page.changed ? '目录已变化，请重新读取。' : '此文件夹会话读取失败。') + '<button type="button" class="link-btn" data-action="project-native-refresh" data-key="' + esc(g.key) + '">重试</button></div>' : '';
        const hasContent = list.length || (buckets && buckets.length);
        empty = hasContent || reading || failure ? '' : '<div class="sb-more is-static">' + (g.nativePreview ? '上次目录，待核对后读取会话' : g.linkedHidden ? '已有记录已归档或在团队中' : '还没有任务') + '</div>';
        elsewhere = g.linkedElsewhere ? '<div class="sb-hint">已关联到其他文件夹的对话在对应文件夹中显示</div>' : '';
      }
      const git = M.git[g.key];
      const branch = git && git.isRepo && git.branch ? '<span class="branch-tag" title="' + esc('分支 ' + git.branch + (git.dirty ? '，有未提交的改动' : '')) + '">' + esc(git.branch) + (git.dirty ? ' •' : '') + '</span>' : '';
      const twins = g.path && groups.some((other) => other !== g && other.label === g.label);
      const parent = twins ? String(g.path).replace(/[\\/]+$/, '').split(/[\\/]/).slice(0, -1).pop() : '';
      const summaryHtml = open ? '' : groupSummary(g.sessions);
      const projHasRunning = g.sessions.some((s) => { const k = M.sessionStatus(s).key; return k === 'running' || k === 'stopping'; });
      const psig = open ? '' : ' data-psig="' + esc(g.label + '|' + (g.pinned ? 1 : 0) + '|' + (g.nativePreview ? 1 : 0) + '|' + parent + '|' + (g.key === activeKey ? 1 : 0) + '|' + (projHasRunning ? 1 : 0) + '|' + (git && git.isRepo ? (git.branch || '') + (git.dirty ? '*' : '') : '') + '|' + summaryHtml) + '"';
      return sectionLabel + '<div class="sb-project" data-folder-key="' + esc(g.key) + '"' + (g.nativeKey ? ' data-native-folder="' + esc(g.nativeKey) + '"' : '') + ' data-open="' + open + '"' + psig + '>' +
        '<div class="sb-row sb-proj' + (g.key === activeKey ? ' is-current' : '') + (projHasRunning ? ' has-running' : '') + '" role="button" tabindex="0" data-action="toggle-project" data-key="' + esc(g.key) + '" aria-expanded="' + open + '" title="' + esc(g.path) + '">' +
        projGlyph(g, open) +
        '<span class="label">' + esc(g.label) + '</span>' + (g.nativePreview ? '<span class="tag-dim">待核对</span>' : '') + (g.pinned ? '<span class="sb-project-pin" title="项目已置顶">' + MH.icon('pin', 'ic-sm') + '</span>' : '') + (parent ? '<span class="sb-folder-parent" title="' + esc(g.path) + '">' + esc(parent) + '</span>' : '') + branch +
        '<span class="meta">' + summaryHtml + '</span>' +
        (g.path ? '<span class="icon-btn icon-btn-xs proj-more" role="button" tabindex="0" data-action="project-menu" data-key="' + esc(g.key) + '" data-tip="项目操作" aria-label="' + esc(g.label) + ' 的更多操作" aria-haspopup="menu">' + MH.icon('more', 'ic-sm') + '</span>' : '') +
        (g.path ? '<span class="icon-btn icon-btn-xs proj-add" role="button" tabindex="-1" data-action="new-task-in" data-path="' + esc(g.path) + '" data-tip="在 ' + esc(g.label) + ' 中新建任务" aria-label="在 ' + esc(g.label) + ' 中新建任务">' + MH.icon('compose', 'ic-sm') + '</span>' : '') +
        '</div><div class="sb-sub"><div>' + rows + more + reading + failure + empty + elsewhere + '</div></div></div>';
    }).join('');
  }

  function recentHtml(recent, activeId) {
    const rows = recent.filter((s) => !shownInTree.has(s.id));
    return rows.length ? '<div class="sb-section"><div class="sb-label"><span>最近</span></div>' + rows.map((s) => sessionRow(s, activeId)).join('') + '</div>' : '';
  }

  function nativeSessionRow(row, activeId) {
      const linked = M.nativeSessionLink(row), engine = MH.engineName(row.engine);
      const pinned = !!(linked && linked.pinned);
      return '<div class="sb-row" role="button" tabindex="0" data-action="native-session-open" data-native-id="' + esc(row.id) + '"' +
        (linked && linked.id === activeId ? ' aria-current="page"' : '') + ' title="' + esc(engine + ' · ' + (row.project || '原生历史')) + '">' +
        '<span class="sb-engine" title="' + esc(engine) + '">' + MH.tile(row.engine, 16) + '</span><span class="label">' + esc(row.title || '未命名对话') + '</span>' +
        '<span class="meta has-more">' + (row.canResume === false ? '<span class="tag-dim sb-st-pill is-history">仅历史</span>' : '<span class="time">' + esc(MH.ago(row.updatedAt)) + '</span>') +
        '<span class="icon-btn icon-btn-xs more-btn pin-btn' + (pinned ? ' is-pinned' : '') + '" role="button" tabindex="-1" data-action="native-session-pin" data-pin-native="' + esc(row.id) + '" data-tip="' + (pinned ? '取消置顶' : '置顶') + '" aria-label="' + (pinned ? '取消置顶' : '置顶') + '" aria-pressed="' + pinned + '">' + MH.icon('pin', 'ic-sm') + '</span>' +
        '</span></div>';
  }
  function isMeaningfulPartialHistoryStatus(s) {
    if (!s || (s.status !== 'partial' && !s.truncated)) return false;
    const conn = Array.isArray(M.connections) ? M.connections.find((c) => c && c.id === s.engine) : null;
    if (conn && conn.found === false) return false;
    if (s.reason === 'dsh_history_owner_mismatch') return false;
    if (!s.truncated && Number(s.files) > 0 && Number(s.skipped) > 0 && Number(s.skipped) < Number(s.files)) return false;
    return true;
  }
  function nativeHistoryStatusHtml() {
    const loading = M.nativeSessionsLoading && (!M.nativeSessionGroupsLoaded || M.nativeSessionsForceLoading) ? '<div class="sb-hint" role="status"><span class="spinner spinner-sm"></span> 正在读取项目目录…</div>' : '';
    const error = M.nativeSessionsError ? '<div class="sb-hint" role="status">本机会话目录读取失败，保留已加载的记录。<button class="link-btn" type="button" data-action="native-sessions-refresh">重试</button></div>' : '';
    const partial = M.nativeSessionStatuses.some((s) => s.status === 'unsupported' || s.status === 'error') ? '<div class="sb-hint">部分智能体暂不支持读取本地历史</div>' : '';
    const limited = M.nativeSessionsTruncated || M.nativeSessionStatuses.some(isMeaningfulPartialHistoryStatus);
    return loading + error +
      (limited ? '<div class="sb-hint" data-native-history-partial>部分本机会话未载入</div>' : '') + partial;
  }

  const RESUME_RECENT_WINDOW_MS = 12 * 60 * 60 * 1000;
  const RESUME_BLOCKED_WINDOW_MS = 12 * 60 * 60 * 1000;
  const RESTART_RECOVER_STORAGE_KEY = 'mh_restart_recover_dismissed';
  const locallyResumedTaskIds = new Set();
  const resumingTaskIds = new Set();
  const bulkResumeState = { running: false, done: 0, total: 0 };

  const RESTART_BLOCKED_REASONS = {
    PROCESS_EXIT_UNVERIFIED: '上轮进程退出未核实，请进入对话核对',
    PROCESS_TREE_UNOBSERVED: '子进程退出未完整核实，请进入对话核对',
    TERMINAL_PROCESS_TREE_UNOBSERVED: '终端子进程未核实，请进入对话核对',
    RESTART_APPROVAL_REQUIRED: '原任务等待审批，请进入对话确认',
    RESTART_INPUT_REQUIRED: '原任务等待回答或确认',
    RESTART_STOP_REQUESTED: '原任务已请求停止，未自动续办',
    RESTART_PERMISSION_CHANGED: '执行权限已变化，请进入对话确认',
    NATIVE_BINDING_CHANGED: '会话模型或绑定已变化，请核对',
    MODEL_TOOL_BINDING_CHANGED: '模型或工具配置已变化，请核对',
    RESTART_GROUP_CHANGED: '群聊成员配置已变化，请核对',
    TEAM_SPACE_DELETED: '所属团队已删除',
    RESTART_MANAGED_TASK: '托管/工作流任务需在原页面继续',
    RESTART_SPECIAL_TASK: '特殊指令或跨引擎交接任务需手动确认',
    RESTART_INPUT_MISSING: '缺少原输入信息，需手动重发',
    RESTART_REVIEW_REQUIRED: '需进入对话手动核对后继续',
    MODEL_CALLS_DISABLED: '当前处于禁止模型调用模式',
    EARLIER_TASK_BLOCKED: '同会话前序任务待核对，已暂停后续续办'
  };
  const RESTART_BLOCKED_SHORT = {
    PROCESS_EXIT_UNVERIFIED: '进程退出未核实',
    PROCESS_TREE_UNOBSERVED: '子进程未核实',
    TERMINAL_PROCESS_TREE_UNOBSERVED: '终端子进程未核实',
    RESTART_APPROVAL_REQUIRED: '原任务待审批',
    RESTART_INPUT_REQUIRED: '原任务待回答',
    RESTART_PERMISSION_CHANGED: '执行权限已变化',
    NATIVE_BINDING_CHANGED: '会话绑定已变化',
    MODEL_TOOL_BINDING_CHANGED: '模型或工具已变化',
    RESTART_GROUP_CHANGED: '群聊成员已变化',
    RESTART_MANAGED_TASK: '托管任务需手动继续',
    RESTART_SPECIAL_TASK: '特殊指令或交接需确认',
    RESTART_INPUT_MISSING: '缺少原输入',
    RESTART_REVIEW_REQUIRED: '需进入对话核对',
    MODEL_CALLS_DISABLED: '禁止模型调用模式',
    EARLIER_TASK_BLOCKED: '前序任务待核对'
  };
  const SAFE_BULK_RETRY_REASONS = new Set([
    'RESTART_INTENT_MISSING',
    'RESTART_NOT_STAGED',
    'RESTART_STAGE_FAILED',
    'TASK_QUEUE_TIMEOUT',
    'RESTART_RESUME_FAILED'
  ]);
  const NON_RESUMABLE_REASONS = new Set([
    'RESTART_STOP_REQUESTED',
    'TEAM_SPACE_DELETED'
  ]);

  function restartBlockedCopy(code) {
    return RESTART_BLOCKED_REASONS[code] || '需进入对话手动核对后继续';
  }
  function restartBlockedShort(code) {
    return RESTART_BLOCKED_SHORT[code] || '需进入对话核对';
  }
  function classifyRestartSafety(t, s, root) {
    const code = t.restartBlockedReason ? String(t.restartBlockedReason) : '';
    if (code && !SAFE_BULK_RETRY_REASONS.has(code)) {
      return { safe: false, code, reason: restartBlockedCopy(code), shortReason: restartBlockedShort(code) };
    }
    if (M.noModelCalls === true) {
      return { safe: false, code: 'MODEL_CALLS_DISABLED', reason: restartBlockedCopy('MODEL_CALLS_DISABLED'), shortReason: restartBlockedShort('MODEL_CALLS_DISABLED') };
    }
    if ((s && s.unverifiedRestartRecovery) || (root && root.unverifiedRestartRecovery)) {
      return { safe: false, code: 'PROCESS_EXIT_UNVERIFIED', reason: restartBlockedCopy('PROCESS_EXIT_UNVERIFIED'), shortReason: restartBlockedShort('PROCESS_EXIT_UNVERIFIED') };
    }
    if ((s && s.stopState) || (root && root.stopState)) {
      return { safe: false, code: 'PROCESS_EXIT_UNVERIFIED', reason: restartBlockedCopy('PROCESS_EXIT_UNVERIFIED'), shortReason: restartBlockedShort('PROCESS_EXIT_UNVERIFIED') };
    }
    if (t.executionPhase === 'unconfirmed') {
      return { safe: false, code: 'PROCESS_EXIT_UNVERIFIED', reason: restartBlockedCopy('PROCESS_EXIT_UNVERIFIED'), shortReason: restartBlockedShort('PROCESS_EXIT_UNVERIFIED') };
    }
    if (t.executionPhase === 'waiting-for-user') {
      return { safe: false, code: 'RESTART_INPUT_REQUIRED', reason: restartBlockedCopy('RESTART_INPUT_REQUIRED'), shortReason: restartBlockedShort('RESTART_INPUT_REQUIRED') };
    }
    if (t.executionPhase === 'waiting-for-children') {
      return { safe: false, code: 'RESTART_REVIEW_REQUIRED', reason: restartBlockedCopy('RESTART_REVIEW_REQUIRED'), shortReason: restartBlockedShort('RESTART_REVIEW_REQUIRED') };
    }
    if (t.deliveryState === 'unknown') {
      return { safe: false, code: 'PROCESS_EXIT_UNVERIFIED', reason: restartBlockedCopy('PROCESS_EXIT_UNVERIFIED'), shortReason: restartBlockedShort('PROCESS_EXIT_UNVERIFIED') };
    }
    if (t.steerDelivery) {
      return { safe: false, code: 'RESTART_REVIEW_REQUIRED', reason: restartBlockedCopy('RESTART_REVIEW_REQUIRED'), shortReason: restartBlockedShort('RESTART_REVIEW_REQUIRED') };
    }
    if (t.status === 'interrupted' && t.executionEnded !== true) {
      return { safe: false, code: 'PROCESS_EXIT_UNVERIFIED', reason: restartBlockedCopy('PROCESS_EXIT_UNVERIFIED'), shortReason: restartBlockedShort('PROCESS_EXIT_UNVERIFIED') };
    }
    if (t.status === 'paused' && t.startedAt) {
      return { safe: false, code: 'PROCESS_EXIT_UNVERIFIED', reason: restartBlockedCopy('PROCESS_EXIT_UNVERIFIED'), shortReason: restartBlockedShort('PROCESS_EXIT_UNVERIFIED') };
    }
    if (t.workflowId || (s && (s.workflowId || s.managedOrigin)) || (root && (root.workflowId || root.managedOrigin))) {
      return { safe: false, code: 'RESTART_MANAGED_TASK', reason: restartBlockedCopy('RESTART_MANAGED_TASK'), shortReason: restartBlockedShort('RESTART_MANAGED_TASK') };
    }
    const cmd = t.input && t.input.command;
    const isSafeProposal = Boolean(cmd && cmd.type === 'team-proposal' && t.status === 'paused' && !t.startedAt);
    if (t.handoff || (cmd && !isSafeProposal)) {
      return { safe: false, code: 'RESTART_SPECIAL_TASK', reason: restartBlockedCopy('RESTART_SPECIAL_TASK'), shortReason: restartBlockedShort('RESTART_SPECIAL_TASK') };
    }
    return { safe: true, code: code || '', reason: '', shortReason: '' };
  }

  /** 收集重启后可继续的近期中断/暂停任务（不再拆分手动核对拦截，reviewRequired 恒为空）。 */
  function collectRestartRecoveryState() {
    const empty = { bulkSafe: [], reviewRequired: [], all: [] };
    if (M.noModelCalls === true) return empty;
    const tasks = Array.isArray(M.tasks) ? M.tasks : [];
    if (!tasks.length) return empty;
    const nowMs = Date.now();
    const resumedFromSet = new Set();
    const activeSessionIds = new Set();
    const latestCompletedBySession = new Map();
    for (let i = 0; i < tasks.length; i++) {
      const x = tasks[i];
      if (!x) continue;
      if (x.resumedFrom) resumedFromSet.add(x.resumedFrom);
      if (x.sessionId && (x.status === 'running' || x.status === 'queued' || x.status === 'stopping')) {
        activeSessionIds.add(x.sessionId);
      }
      if (x.sessionId && x.status === 'completed') {
        const xAt = String(x.finishedAt || x.updatedAt || x.startedAt || x.createdAt || '');
        const prevAt = latestCompletedBySession.get(x.sessionId) || '';
        if (xAt > prevAt) latestCompletedBySession.set(x.sessionId, xAt);
      }
    }
    const bySession = new Map();
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      if (!t || !t.id || !t.sessionId) continue;
      const isRestartPaused = t.status === 'paused' && (t.pausedReason === 'shutdown' || t.pausedReason === 'restart');
      if (t.status !== 'interrupted' && !isRestartPaused) continue;
      if (t.resumedBy || resumedFromSet.has(t.id) || locallyResumedTaskIds.has(t.id)) continue;
      if (t.failureKind === 'cancelled' || t.stopRequested || t.status === 'stopping' || t.revertedAt) continue;
      if (t.restartBlockedReason && NON_RESUMABLE_REASONS.has(String(t.restartBlockedReason))) continue;
      if (t.workflowId && !t.restartBlockedReason) continue;
      if (activeSessionIds.has(t.sessionId)) continue;
      const s = typeof M.session === 'function' ? M.session(t.sessionId) : null;
      if (!s || s.archived || s.panelSideChatOf || s.busy) continue;
      const root = s.parentSessionId && typeof M.session === 'function' ? M.session(s.parentSessionId) : s;
      if (!root || root.archived || root.panelSideChatOf) continue;
      const at = String(t.pausedAt || t.finishedAt || t.updatedAt || t.startedAt || t.createdAt || '');
      const newerDone = latestCompletedBySession.get(t.sessionId);
      if (newerDone && at && newerDone > at) continue;
      const maxAgeMs = t.restartBlockedReason ? RESUME_BLOCKED_WINDOW_MS : RESUME_RECENT_WINDOW_MS;
      const ms = Date.parse(at);
      if (!Number.isFinite(ms) || (nowMs - ms) > maxAgeMs) continue;
      const prev = bySession.get(t.sessionId);
      if (!prev || String(at).localeCompare(String(prev.at || '')) > 0) {
        bySession.set(t.sessionId, {
          task: t, session: s, root, at,
          orderAt: String(t.createdAt || t.startedAt || t.pausedAt || t.finishedAt || ''),
          safe: true, code: '', reason: '', shortReason: ''
        });
      }
    }
    if (!bySession.size) return empty;
    const bulkSafe = Array.from(bySession.values());
    bulkSafe.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    return { bulkSafe, reviewRequired: [], all: bulkSafe.slice() };
  }
  function collectResumableInterruptedTasks() {
    return collectRestartRecoveryState().bulkSafe;
  }
  MH.collectRestartRecoveryState = collectRestartRecoveryState;
  MH.collectResumableInterruptedTasks = collectResumableInterruptedTasks;

  function renderRestartRecoverBar() {
    const bar = typeof document !== 'undefined' ? document.getElementById('restart-recover-bar') : null;
    if (bar) bar.remove();
  }
  MH.renderRestartRecoverBar = renderRestartRecoverBar;

  /** 跨个人对话与全部团队空间聚合通知列表：
      优先级：1. 待审批 / 待回答 / 待确认 -> 2. 失败 / 已中断 / 已暂停 -> 3. 未读已完成 -> 4. 进行中 / 排队中 */
  function collectNotifyData(activeId) {
    const RECENT_NOTIFY_WINDOW_MS = 48 * 60 * 60 * 1000;
    const nowMs = Date.now();
    const recovery = collectRestartRecoveryState();
    const resumableByRoot = new Map();
    recovery.bulkSafe.forEach((entry) => {
      const rid = entry && entry.root && entry.root.id;
      if (rid && !resumableByRoot.has(rid)) resumableByRoot.set(rid, entry);
    });
    const timeOf = (s) => {
      if (typeof M.sidebarSessionOrder === 'function') return String(M.sidebarSessionOrder(s).updatedAt || '');
      if (typeof M.activityAt === 'function') return String(M.activityAt(s) || '');
      return String(s.updatedAt || '');
    };
    const activityOf = (s) => (typeof M.activityAt === 'function' ? String(M.activityAt(s) || '') : '') || String(s.lastActivityAt || s.createdAt || '');
    const isRecentActivity = (iso) => {
      const ms = Date.parse(String(iso || ''));
      return Number.isFinite(ms) && (nowMs - ms) <= RECENT_NOTIFY_WINDOW_MS;
    };
    const seenAtOf = (id) => (M.ui && M.ui.seen && M.ui.seen[id])
      || (MH.state && MH.state.seen && MH.state.seen[id])
      || null;
    const isUnreadRelevant = (s, act) => {
      if (s.unread === true) return true;
      if (s.id === activeId) return false;
      if (typeof M.isUnread !== 'function' || !M.isUnread(s)) return false;
      const seenAt = seenAtOf(s.id);
      if (seenAt && (!act || String(act) <= String(seenAt))) return false;
      return isRecentActivity(act);
    };
    const isFailureRelevant = (s, act) => {
      if (s.id === activeId && s.unread !== true) return false;
      const key = s.id + '@' + act;
      if (M.ui && M.ui.dismissed && M.ui.dismissed[key]) return false;
      if (s.unread === true) return true;
      const seenAt = seenAtOf(s.id);
      if (seenAt && (!act || String(act) <= String(seenAt))) return false;
      return isRecentActivity(act);
    };
    const items = [];
    let waitingCount = 0, failedCount = 0, unreadCount = 0, liveRunningCount = 0, queuedCount = 0;
    let teamCount = 0, personalCount = 0, dismissableCount = 0;
    const SP = MH.spaces;
    (M.sessions || []).forEach((s) => {
      if (!s || s.archived || s.parentSessionId || s.panelSideChatOf) return;
      if (typeof M.isDraftSession === 'function' && M.isDraftSession(s)) return;
      const st = M.sessionStatus(s);
      const key = st.key;
      const act = activityOf(s);
      const resumableEntry = resumableByRoot.get(s.id) || null;
      let rank = 0, kind = '', badgeLabel = '', badgeTone = '', detail = '', resumableTaskId = null;
      if (key === 'waiting') {
        rank = 5; kind = 'waiting'; badgeTone = 'is-wait';
        waitingCount++;
        if (st.kind === 'userInput') {
          badgeLabel = '待回答';
          if (typeof M.pendingUserInputs === 'function') {
            const members = [s].concat(typeof M.childrenOf === 'function' ? M.childrenOf(s.id) : []);
            const req = members.flatMap((m) => M.pendingUserInputs(m))[0];
            const q = req && req.request && (req.request.questions || [])[0];
            if (q && q.question) detail = String(q.question);
          }
        } else if (st.kind === 'interaction') {
          badgeLabel = '待确认';
          if (typeof M.pendingInteractions === 'function' && typeof M.interactionInfo === 'function') {
            const members = [s].concat(typeof M.childrenOf === 'function' ? M.childrenOf(s.id) : []);
            const req = members.flatMap((m) => M.pendingInteractions(m)).find((x) => x && x.request && x.request.isBlocking !== false);
            if (req) detail = M.interactionInfo(req.request).summary || '';
          }
        } else {
          badgeLabel = '待审批';
          if (typeof M.pendingApprovals === 'function') {
            const members = [s].concat(typeof M.childrenOf === 'function' ? M.childrenOf(s.id) : []);
            const ap = members.flatMap((m) => M.pendingApprovals(m))[0];
            if (ap && ap.approval) detail = (typeof MH.approvalSummary === 'function' ? MH.approvalSummary(ap.approval) : (ap.approval.command || ap.approval.reason || ''));
          }
        }
      } else if ((key === 'failed' || key === 'interrupted' || key === 'paused') && isFailureRelevant(s, act)) {
        rank = 4; kind = key;
        failedCount++;
        badgeLabel = key === 'failed' ? '失败' : key === 'paused' ? '已暂停' : '已中断';
        badgeTone = key === 'failed' ? 'is-err' : 'is-muted';
        if ((key === 'interrupted' || key === 'paused') && resumableEntry) {
          resumableTaskId = resumableEntry.task.id;
        }
      } else if (resumableEntry && key !== 'running' && key !== 'stopping' && key !== 'queued' && isFailureRelevant(s, resumableEntry.at || act)) {
        rank = 4;
        kind = resumableEntry.task.status === 'paused' ? 'paused' : 'interrupted';
        failedCount++;
        badgeLabel = kind === 'paused' ? '已暂停' : '已中断';
        badgeTone = 'is-muted';
        resumableTaskId = resumableEntry.task.id;
      } else if (isUnreadRelevant(s, act) && key !== 'running' && key !== 'stopping' && key !== 'queued') {
        rank = 3; kind = 'done';
        unreadCount++;
        badgeLabel = '已完成';
        badgeTone = 'is-done';
      } else if (key === 'running' || key === 'stopping') {
        rank = 2; kind = key;
        liveRunningCount++;
        badgeLabel = key === 'stopping' ? '停止中' : '进行中';
        badgeTone = 'is-run';
      } else if (key === 'queued') {
        rank = 1; kind = 'queued';
        queuedCount++;
        badgeLabel = '排队中';
        badgeTone = 'is-muted';
      }
      if (rank <= 0) return;
      const spObj = s.spaceId && SP && typeof SP.byId === 'function' ? SP.byId(s.spaceId) : null;
      const isTeam = Boolean(spObj);
      const isDismissable = kind === 'done' || kind === 'failed' || kind === 'interrupted' || kind === 'paused' || s.unread === true;
      if (isTeam) teamCount++; else personalCount++;
      if (isDismissable) dismissableCount++;
      items.push({
        session: s, st, rank, kind, badgeLabel, badgeTone, detail, resumableTaskId, reviewRequired: false,
        at: (resumableTaskId && resumableEntry && resumableEntry.at > act ? resumableEntry.at : act) || timeOf(s),
        space: spObj, isTeam,
        isAction: kind === 'waiting' || kind === 'failed' || kind === 'interrupted' || kind === 'paused',
        isUnread: kind === 'done' || s.unread === true,
        isDismissable
      });
    });
    items.sort((a, b) => (b.rank - a.rank) || String(b.at || '').localeCompare(String(a.at || '')));
    const attentionCount = waitingCount + failedCount + unreadCount;
    const actionCount = waitingCount + failedCount;
    const runningTotal = liveRunningCount + queuedCount;
    return {
      items, waitingCount, failedCount, unreadCount, liveRunningCount, queuedCount,
      runningTotal, attentionCount, actionCount, teamCount, personalCount, dismissableCount
    };
  }

  function notifyBellHtml(data, isOpen, safeEsc) {
    const e = safeEsc || esc;
    const parts = [];
    if (data.waitingCount) parts.push(data.waitingCount + ' 项待审批');
    if (data.failedCount) parts.push(data.failedCount + ' 项失败');
    if (data.unreadCount) parts.push(data.unreadCount + ' 条已完成');
    if (data.liveRunningCount) parts.push(data.liveRunningCount + ' 项运行中');
    else if (data.queuedCount) parts.push(data.queuedCount + ' 项排队中');
    const tip = isOpen
      ? '关闭通知'
      : (parts.length ? '通知 · ' + parts.join(' · ') : '通知 · 暂无新动态');
    let dotHtml = '';
    if (data.waitingCount > 0) {
      dotHtml = '<span class="sb-msg-dot is-wait" aria-hidden="true"></span>';
    } else if (data.attentionCount > 0) {
      dotHtml = '<span class="sb-msg-dot is-new" aria-hidden="true"></span>';
    } else if (data.runningTotal > 0) {
      dotHtml = '<span class="sb-msg-dot is-live" aria-hidden="true"></span>';
    }
    return '<button class="icon-btn sb-head-btn sb-msg-switch sb-notify-btn' + (isOpen ? ' is-on' : '') + (data.liveRunningCount || data.waitingCount ? ' is-live' : '') + '"' +
      ' type="button" data-action="toggle-notify" aria-haspopup="dialog" aria-expanded="' + (!!isOpen) + '"' +
      ' data-notify-count="' + data.attentionCount + '" data-notify-total="' + data.items.length + '"' +
      ' data-tip="' + e(tip) + '" data-kbd="Ctrl Alt U" aria-label="' + e(tip) + '">' +
      MH.icon('bell') + dotHtml + '</button>';
  }

  function sidebarApp() {
    const inSpace = (s) => !MH.spaces || MH.spaces.inCurrent(s);
    const route = MH.state.route;
    const activeId = route.name === 'task' ? route.params.id : null;
    const space = MH.spaces && MH.spaces.current();
    if (space) return sidebarSpace(space, activeId);
    const isMsgView = MH.state.sidebarView === 'messages';
    const safeEsc = typeof esc === 'function' ? esc : (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const timeOf = (s) => {
      if (typeof M.sidebarSessionOrder === 'function') return String(M.sidebarSessionOrder(s).updatedAt || '');
      if (typeof M.activityAt === 'function') return String(M.activityAt(s) || '');
      return String(s.updatedAt || '');
    };
    const notifyData = collectNotifyData(activeId);
    const msgEntries = notifyData.items;
    const liveRunningCount = notifyData.liveRunningCount;
    const waitingCount = notifyData.waitingCount;
    const notifyOpen = !!(MH.notify && typeof MH.notify.isOpen === 'function' && MH.notify.isOpen());

    // 侧栏顶部：左侧「对话 ∨」大气留白，右侧为统一铃铛消息图标（悬停显示详情与快捷键 Ctrl+Alt+U）+ 搜索图标
    const wsHtml = typeof wsTitle === 'function' ? wsTitle(null) : '';
    const headTitleHtml = isMsgView
      ? '<button class="ws-title is-dim" type="button" data-action="exit-sidebar-messages" data-tip="返回正常对话与项目栏" aria-label="返回正常对话与项目栏"><b>对话</b></button>'
      : (wsHtml || '<span class="ws-title is-static"><b>对话</b></span>');
    const msgSwitchHtml = notifyBellHtml(notifyData, notifyOpen || isMsgView, safeEsc);
    const headHtml = '<div class="sb-head">' +
      headTitleHtml +
      '<div class="sb-head-acts">' + msgSwitchHtml +
      '<button class="icon-btn sb-head-btn" type="button" data-action="open-palette" data-tip="搜索" data-kbd="Ctrl K" aria-label="搜索">' + MH.icon('search') + '</button>' +
      '</div></div>' +
      '<div class="sb-top"><button class="sb-row sb-new" type="button" data-action="new-task">' + MH.icon('compose') + '<span class="label">新任务</span>' + MH.kbd(['Ctrl', 'N']) + '</button></div>';

    if (isMsgView) {
      const expandedMsgs = typeof showMoreMessages === 'boolean' && showMoreMessages;
      // 运行中 / 待确认 / 排队中的对话必须全部直接展示，不被固定条数裁切隐藏
      const activePriorityCount = msgEntries.filter((e) => e.kind === 'waiting' || e.kind === 'running' || e.kind === 'stopping' || e.kind === 'queued').length;
      const collapsedLimit = Math.max(activePriorityCount, 6);
      const msgVisible = expandedMsgs ? msgEntries : msgEntries.slice(0, collapsedLimit);
      const renderMsgItem = (entry) => {
        const s = entry.session;
        const st = entry.st || M.sessionStatus(s);
        const on = s.id === activeId;
        const engine = typeof M.sessionEngine === 'function' ? M.sessionEngine(s) : (s.engine || 'mh');
        const engineName = typeof MH.engineName === 'function' ? MH.engineName(engine) : engine;
        const tileHtml = typeof MH.tile === 'function' ? MH.tile(engine, 14) : '';
        const nat = typeof M.nativeSessionFor === 'function' ? M.nativeSessionFor(s) : null;
        const projName = s.project && typeof M.projectLabel === 'function' ? M.projectLabel(s.project) : '';
        const spObj = s.spaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(s.spaceId) : null;
        const displayTitle = s.title && s.title !== '新会话' ? s.title : (() => {
          const qt = typeof M.sessionTasks === 'function' ? M.sessionTasks(s.id).find((t) => t && t.status === 'queued' && t.input && t.input.text) : null;
          return (qt && String(qt.input.text).split('\n')[0].slice(0, 40).trim()) || s.title || '新任务';
        })();
        let dotTone = 'is-dim', stateText = '';
        if (st.key === 'running' || st.key === 'stopping') { dotTone = 'is-run'; stateText = st.key === 'stopping' ? (st.label || '停止中') : '运行中'; }
        else if (st.key === 'waiting') { dotTone = 'is-wait'; stateText = st.label || '待确认'; }
        else if (st.key === 'queued') { dotTone = 'is-dim'; stateText = '排队中'; }
        else if (st.key === 'failed') { dotTone = 'is-err'; stateText = '运行失败'; }
        else if (s.unread || (typeof M.isUnread === 'function' && M.isUnread(s))) { dotTone = 'is-run'; stateText = '有新回复'; }
        else if (typeof MH.ago === 'function') { dotTone = 'is-dim'; stateText = MH.ago(entry.at || s.updatedAt); }
        const agoStr = typeof MH.ago === 'function' ? MH.ago(entry.at || s.updatedAt) : '';
        const contextLabel = projName || (spObj && spObj.name) || '';
        const subParts = [engineName || '对话', stateText, contextLabel, agoStr && agoStr !== stateText ? agoStr : ''].filter(Boolean);
        const fullTip = [spObj && spObj.name, projName, engineName, stateText, displayTitle].filter(Boolean).join(' · ');
        return '<a class="sb-row sb-msg-row sb-msg-item' + (st.key === 'running' || st.key === 'stopping' ? ' is-live is-running' : st.key === 'waiting' ? ' is-waiting' : '') + (s.pinned ? ' is-pinned-mark' : '') + '" href="#/task/' + safeEsc(s.id) + '"' + (on ? ' aria-current="page"' : '') + ' data-session="' + safeEsc(s.id) + '"' +
          (nat ? ' data-action="native-session-open" data-native-id="' + safeEsc(nat.id) + '"' : '') + ' title="' + safeEsc(fullTip) + '">' +
          '<div class="sb-msg-top"><span class="sb-msg-title">' + safeEsc(displayTitle) + '</span>' +
          '<span class="meta has-more"><span class="sb-msg-status-dot ' + dotTone + '" aria-label="' + safeEsc(stateText || '进行中') + '"></span>' +
          '<span class="icon-btn icon-btn-xs more-btn" role="button" tabindex="-1" data-action="session-menu" data-id="' + safeEsc(s.id) + '" aria-label="更多操作" aria-haspopup="menu">' + MH.icon('more', 'ic-sm') + '</span>' +
          '<span class="icon-btn icon-btn-xs more-btn pin-btn' + (s.pinned ? ' is-pinned' : '') + '" role="button" tabindex="-1" data-action="session-pin" data-id="' + safeEsc(s.id) + '" data-tip="' + (s.pinned ? '取消置顶' : '置顶') + '" aria-label="' + (s.pinned ? '取消置顶' : '置顶') + '" aria-pressed="' + !!s.pinned + '">' + MH.icon('pin', 'ic-sm') + '</span>' +
          '</span></div>' +
          '<div class="sb-msg-sub">' + (s.pinned ? MH.icon('pin', 'sb-pin') : '') + '<span class="sb-msg-eng">' + tileHtml + '</span><span>' + safeEsc(subParts.join(' · ')) + '</span></div>' +
          '</a>';
      };
      const msgWaitChip = waitingCount ? '<span class="sb-msg-live is-wait"><i></i>' + waitingCount + ' 待确认</span>' : '';
      const msgLiveChip = liveRunningCount ? '<span class="sb-msg-live"><i></i>' + liveRunningCount + ' 运行中</span>' : '';
      const msgMoreRow = msgEntries.length > collapsedLimit
        ? '<button class="sb-msg-more-row" type="button" data-action="toggle-messages-more">' + (expandedMsgs ? '收起其余对话' : '展开其余 ' + (msgEntries.length - collapsedLimit) + ' 个对话') + '</button>'
        : '';
      return headHtml +
        '<div class="sb-section sb-messages-pane"><div class="sb-label">' +
        '<span class="sb-label-main">优先对话' + msgWaitChip + msgLiveChip + '</span>' +
        '<button class="sb-msg-back" type="button" data-action="exit-sidebar-messages">返回项目</button></div>' +
        '<div class="sb-scroll sb-messages-scroll">' +
        (msgVisible.length
          ? '<div class="sb-msg-list">' + msgVisible.map(renderMsgItem).join('') + '</div>' + msgMoreRow
          : '<div class="sb-msg-empty-card">' + MH.icon('bell') + '<b>暂无进行中的对话</b><span>运行中、待确认、排队中或近 24 小时有新动态的对话会集中显示在这里</span></div>') +
        '</div></div>';
    }

    // 正常对话栏：置顶（有置顶时清晰展示）+ 完整项目列表
    const pinned = (M.sessions || []).filter((s) => s.pinned && !s.archived && inSpace(s))
      .sort((a, b) => timeOf(b).localeCompare(timeOf(a)));
    const pinnedHtml = pinned.length
      ? '<div class="sb-section sb-pinned has-items"><div class="sb-label">' +
        '<span class="sb-label-main">置顶<span class="sb-count">' + pinned.length + '</span></span></div>' +
        '<div class="sb-pinned-scroll">' + pinned.map((s) => sessionRow(s, activeId, { pin: true })).join('') + '</div></div>'
      : '';

    const byAgent = !MH.state || MH.state.projGroupByAgent !== false;
    return headHtml +
      pinnedHtml +
      '<div class="sb-section sb-projects" data-open="' + projSectionOpen() + '"><div class="sb-label">' +
      '<button class="sb-label-btn" type="button" data-action="toggle-proj-section" aria-expanded="' + projSectionOpen() + '" aria-controls="sb-proj-list">项目' + MH.icon('chevron-down') + '</button>' +
      '<span class="sb-label-actions">' +
      '<button class="sb-sort-btn' + (byAgent ? ' is-on' : '') + '" type="button" data-action="toggle-proj-group-mode" data-tip="' + (byAgent ? '当前：按 Agent 归类（点击切换按时间排序）' : '当前：按时间排序（点击切换按 Agent 归类）') + '" aria-label="切换项目下对话归类方式" aria-pressed="' + byAgent + '">' + (byAgent ? '按Agent' : '按时间') + '</button>' +
      '<button class="icon-btn icon-btn-xs" type="button" data-action="new-project-menu" data-tip="添加项目" aria-label="添加项目" aria-haspopup="menu">' + MH.icon('plus', 'ic-sm') + '</button></span></div>' +
      '<div class="sb-scroll sb-project-scroll"><div class="sb-collapse" id="sb-proj-list"' + (projSectionOpen() ? '' : ' inert') + '><div>' + projectsHtml(activeId) + '</div></div>' +
      // 「最近」只列标题：上面的项目树已经按项目分组，每行再挤一个项目名只会把标题截短
      archivedHtml(activeId) +
      '</div></div>';
  }
  /** 已归档的任务：放在侧栏最底部，默认收起；展开后可以打开、恢复或删除 */
  function archivedHtml(activeId, opts) {
    opts = opts || {};
    const list = (opts.list
      ? opts.list.slice()
      : M.sessions.filter((s) => s && s.archived && !s.parentSessionId && !s.panelSideChatOf && (!MH.spaces || MH.spaces.inCurrent(s))))
      .sort((a, b) => String((typeof M.activityAt === 'function' ? M.activityAt(b) : '') || b.updatedAt || '').localeCompare(String((typeof M.activityAt === 'function' ? M.activityAt(a) : '') || a.updatedAt || '')));
    if (!list.length) return '';
    const key = opts.key || '__archived';
    const stored = MH.state.projOpen && MH.state.projOpen[key];
    const open = stored != null ? !!stored : list.some((s) => s.id === activeId);
    const renderRow = opts.renderRow || ((s) => sessionRow(s, activeId));
    return '<div class="sb-section sb-archived' + (opts.space ? ' is-space' : '') + '"><div class="sb-project" data-open="' + open + '">' +
      '<div class="sb-row sb-arch-toggle" role="button" tabindex="0" data-action="toggle-archived" data-key="' + esc(key) + '" aria-expanded="' + open + '">' +
      MH.icon('archive') + '<span class="label">已归档</span><span class="meta"><span class="time">' + list.length + '</span></span>' + MH.icon('chevron-right', 'sb-arch-chev') + '</div>' +
      '<div class="sb-sub"><div>' + (open ? list.map(renderRow).join('') : '') + '</div></div></div></div>';
  }

  /** 团队空间的侧栏：团队名 + 上下文 chip（工作文件夹 / 可用模型数 / 协作方式）+ 成员名册 + 团队对话 */
  function sidebarSpace(sp, activeId) {
    const SP = MH.spaces;
    const sessions = M.sessions.filter((s) => s && s.spaceId === sp.id && !s.parentSessionId && !s.panelSideChatOf);
    const open = sessions.filter((s) => !s.archived && (s.id === activeId || !M.isDraftSession(s)))
      .sort((a, b) => (b.pinned - a.pinned) || String(M.activityAt(b)).localeCompare(String(M.activityAt(a))));
    const moreKey = '__space:' + sp.id;
    const limit = showAll[moreKey] || 12;
    const folders = sp.folders || [];
    const nModels = (sp.allowedModels || []).length;
    const mode = SP.MODES[sp.mode] || SP.MODES.mention;
    const relay = sp.mode === 'relay' && sp.relayTeamId ? M.teams().find((t) => t.id === sp.relayTeamId) : null;
    const chip = (icon, text, tip, extra) => '<span class="sp-chip' + (extra ? ' ' + extra : '') + '" data-tip="' + esc(tip) + '">' + MH.icon(icon, 'ic-sm') + '<span>' + esc(text) + '</span></span>';
    const uiOnly = (key) => SP.isEnforced(key) ? '' : '\n（仅界面限制）';
    const chips = chip('folder', folders.length === 1 ? SP.folderLabel(folders[0]) : folders.length + ' 个文件夹', '工作文件夹：\n' + folders.join('\n') + uiOnly('folders'), SP.isEnforced('folders') ? '' : 'is-uionly') +
      chip('layers', nModels ? nModels + ' 个模型' : '模型不限', (nModels ? (sp.allowedModels || []).map((b) => MH.engineName(b.engine) + ' · ' + (SP.modelLabel(b) || '默认模型')).join('\n') : '没有限制可用模型') + (nModels ? uiOnly('allowedModels') : ''), nModels && !SP.isEnforced('allowedModels') ? 'is-uionly' : '') +
      chip(mode.icon, mode.title + (relay ? ' · ' + relay.name : ''), mode.desc);
    const renderSpaceRow = (s) => {
      const members = typeof SP.sessionMembers === 'function' ? SP.sessionMembers(sp, s) : (SP.member(sp, s.memberId) ? [SP.member(sp, s.memberId)] : []);
      const multi = members.length > 1;
      const who = members.length
        ? members.slice(0, 3).map((m) => SP.avatar(m, multi ? 15 : 16)).join('') + (members.length > 3 ? '<span class="sp-who-more">+' + (members.length - 3) + '</span>' : '')
        : '';
      const whoTitle = members.length ? members.map((m) => m.name).join('、') : '';
      return sessionRow(s, activeId, { pin: !s.archived && s.pinned, who, whoMulti: multi, whoTitle });
    };
    const rows = open.slice(0, limit).map(renderSpaceRow).join('');
    const cfgOpen = !!(MH.state && MH.state.projOpen && MH.state.projOpen.__spaceCfg === true);
    const archivedList = sessions.filter((s) => s.archived);
    const notifyData = collectNotifyData(activeId);
    const notifyOpen = !!(MH.notify && typeof MH.notify.isOpen === 'function' && MH.notify.isOpen());
    const wsHtml = typeof wsTitle === 'function' ? wsTitle(sp) : '<span class="ws-title is-static"><b>团队</b></span>';
    return '<div class="sb-head sp-head">' +
      wsHtml +
      '<div class="sb-head-acts">' + notifyBellHtml(notifyData, notifyOpen, esc) +
      '<button class="icon-btn sb-head-btn" type="button" data-action="open-palette" data-tip="搜索" data-kbd="Ctrl K" aria-label="搜索">' + MH.icon('search') + '</button>' +
      '</div></div>' +
      '<div class="sb-top"><button class="sb-row sb-new" type="button" data-action="new-task">' + MH.icon('compose') + '<span class="label">新对话</span>' + MH.kbd(['Ctrl', 'N']) + '</button></div>' +
      '<div class="sb-scroll sp-scroll">' + (SP.teamListHtml ? SP.teamListHtml(sp) : '') +
      // 当前团队配置区默认收起：避免常驻占高；点标题展开/收起，右侧设置按钮直达团队详细设置
      '<div class="sp-cur" data-open="' + cfgOpen + '"><div class="sp-cur-head">' +
      '<button class="sb-label-btn sp-cur-toggle" type="button" data-action="toggle-space-cfg" aria-expanded="' + cfgOpen + '" aria-controls="sp-cur-ctx" data-tip="' + (cfgOpen ? '收起当前团队配置' : '展开查看当前团队配置') + '"><span>当前团队配置</span>' + MH.icon('chevron-down') + '</button>' +
      '<button class="icon-btn icon-btn-xs" type="button" data-action="space-settings" data-id="' + esc(sp.id) + '" data-tip="团队详细设置" aria-label="团队设置">' + MH.icon('sliders', 'ic-sm') + '</button></div>' +
      '<div class="sb-collapse sp-cur-collapse" id="sp-cur-ctx"' + (cfgOpen ? '' : ' inert') + '><div><div class="sp-ctx">' + chips + '</div></div></div></div>' +
      '<div class="sb-section sp-threads"><div class="sb-label"><span>团队对话</span>' +
      '<button class="icon-btn icon-btn-xs sp-label-btn" type="button" data-action="new-task" data-tip="新建团队对话" aria-label="新建团队对话">' + MH.icon('compose', 'ic-sm') + '</button></div>' +
      (rows || '<div class="sb-hint">还没有团队对话</div>') +
      (open.length > limit ? '<button class="sb-more" type="button" data-action="space-more" data-key="' + esc(moreKey) + '">显示更多</button>' : '') + '</div>' +
      archivedHtml(activeId, { list: archivedList, key: '__archived:' + sp.id, space: true, renderRow: renderSpaceRow }) +
      '</div>';
  }

  function sidebarSettings() {
    const sec = MH.state.route.params.section || 'general';
    const items = (MH.settingsSections || []).map((g) => {
      if (g.type === 'label') return '<div class="sb-label"><span>' + esc(g.title) + '</span></div>';
      return '<a class="sb-row" href="#/settings/' + g.id + '"' + (g.id === sec ? ' aria-current="page"' : '') + '>' + MH.icon(g.icon) + '<span class="label">' + esc(g.title) + '</span>' +
        (() => { const b = g.badge ? (typeof g.badge === 'function' ? g.badge() : g.badge) : ''; return b ? '<span class="meta"><span class="tag-wait">' + esc(b) + '</span></span>' : ''; })() + '</a>';
    }).join('');
    return '<div class="sb-settings-head"><a class="sb-brand" href="#/home" aria-label="彗心首页">' + MH.brandMark(24) + '</a><button class="sb-back" type="button" data-action="settings-back">' + MH.icon('chevron-left') + '返回工作台</button></div>' +
      '<div class="sb-settings-title">设置</div>' +
      '<div class="sb-scroll"><nav aria-label="设置分类">' + items + '</nav></div>';
  }

  function sidebarNodeKey(node) {
    if (node.nodeType !== 1) return null;
    if (node.id) return 'id:' + node.id;
    if (node.hasAttribute('data-folder-key')) return 'folder:' + node.dataset.folderKey;
    if (node.hasAttribute('data-agent-group')) return 'agent-group:' + node.dataset.agentGroup;
    if (node.hasAttribute('data-session')) return 'session:' + node.dataset.session;
    if (node.classList.contains('sb-row') && node.hasAttribute('data-native-id')) return 'native:' + node.dataset.nativeId;
    for (const name of ['sb-scroll', 'sb-messages-pane', 'sb-messages-scroll', 'sb-msg-list', 'sb-msg-empty-card', 'sb-head-acts', 'sb-msg-switch', 'sb-pinned-scroll', 'sb-pinned', 'sb-head', 'sb-top', 'sb-projects', 'sb-collapse', 'sb-sub', 'sb-ag-body', 'sb-archived', 'sb-settings-head', 'sb-settings-title', 'sp-teams', 'sp-team-collapse', 'sp-cur', 'sp-cur-head', 'sp-cur-collapse', 'sp-ctx', 'sp-roster', 'sp-threads']) {
      if (node.classList.contains(name)) return 'class:' + name;
    }
    if (node.dataset.action) return 'action:' + node.dataset.action + ':' + (node.dataset.key || node.dataset.id || node.dataset.path || '') + (node.dataset.engine ? ':' + node.dataset.engine : '');
    return null;
  }
  function patchSidebarNode(current, next) {
    if (current.nodeType === 1 && next.nodeType === 1 && current.dataset && next.dataset && current.dataset.psig && current.dataset.psig === next.dataset.psig && current.dataset.open === next.dataset.open) return current;
    if (current.isEqualNode(next)) return current;
    if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
      const replacement = next.cloneNode(true); current.replaceWith(replacement); return replacement;
    }
    if (current.nodeType !== 1) { current.nodeValue = next.nodeValue; return current; }
    for (const attr of Array.from(current.attributes)) if (!next.hasAttribute(attr.name)) current.removeAttribute(attr.name);
    for (const attr of Array.from(next.attributes)) if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
    patchSidebarChildren(current, next);
    return current;
  }
  function patchSidebarChildren(current, next) {
    const previous = Array.from(current.childNodes), used = new Set(), keyed = new Map();
    previous.forEach((node) => { const key = sidebarNodeKey(node); if (key) keyed.set(key, node); });
    let cursor = current.firstChild;
    for (const wanted of Array.from(next.childNodes)) {
      const key = sidebarNodeKey(wanted);
      let node = key ? keyed.get(key) : previous.find((candidate) => !used.has(candidate) && !sidebarNodeKey(candidate) && candidate.nodeType === wanted.nodeType && candidate.nodeName === wanted.nodeName);
      if (node && used.has(node)) node = null;
      if (node) {
        if (node !== cursor) current.insertBefore(node, cursor);
        used.add(node); node = patchSidebarNode(node, wanted);
      } else {
        node = wanted.cloneNode(true); current.insertBefore(node, cursor);
        // 增量绘制里新出现的行（展开项目、显示更多、新任务）轻轻淡入；整块重绘和减少动效时不加
        if (node.nodeType === 1 && node.matches('.sb-row, .sb-more, .sb-hint') && MH.motion && !MH.motion.reduced()) {
          node.classList.add('sb-enter');
          node.addEventListener('animationend', () => node.classList.remove('sb-enter'), { once: true });
        }
      }
      cursor = node.nextSibling;
    }
    previous.forEach((node) => { if (!used.has(node) && node.parentNode === current) node.remove(); });
  }
  function sidebarAnchorVisible(node) {
    return !node.closest('[inert]') && !(node.closest('.sb-sub') && node.closest('.sb-project[data-open="false"]')) &&
      !(node.closest('.sb-ag-body') && node.closest('.sb-agent-group[data-open="false"]')) &&
      !(node.closest('.sb-collapse') && node.closest('.sb-projects[data-open="false"]'));
  }
  function captureSidebarAnchors(scroll) {
    const viewport = scroll.getBoundingClientRect(), anchors = [];
    for (const node of scroll.querySelectorAll('.sb-row[data-session], .sb-row[data-native-id], .sb-proj[data-key], .sb-arch-toggle')) {
      if (!sidebarAnchorVisible(node)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.height && rect.bottom > viewport.top && rect.top < viewport.bottom) anchors.push({ node, top: rect.top - viewport.top });
      if (anchors.length === 4) break;
    }
    return anchors;
  }
  let sidebarRendered = { root: null, html: null, mode: null };
  MH.renderSidebar = function () {
    if (MH.embed) return;
    const el = MH.$('#sidebar');
    if (!el) return;
    const mode = 'app';
    const html = M.ready ? sidebarApp() : '';
    if (sidebarRendered.root === el && sidebarRendered.mode === mode && sidebarRendered.html === html) return;
    const scroll = el.querySelector('.sb-scroll');
    const top = scroll ? scroll.scrollTop : 0;
    const scrollStates = Array.from(el.querySelectorAll('.sb-scroll, .sb-pinned-scroll')).map((node) => ({
      node, pinned: node.classList.contains('sb-pinned-scroll'), top: node.scrollTop,
      anchors: el.dataset.mode === mode && node.scrollTop > 0 ? captureSidebarAnchors(node) : []
    }));
    const ae = document.activeElement;
    const focusKey = ae && el.contains(ae) ? (ae.dataset.session || ae.dataset.key || ae.getAttribute('href') || '') : '';
    if (scroll && el.dataset.mode === mode) {
      const template = document.createElement('template'); template.innerHTML = html;
      patchSidebarChildren(el, template.content);
    } else el.innerHTML = html;
    el.dataset.mode = mode;
    sidebarRendered = { root: el, html, mode };
    for (const ns of el.querySelectorAll('.sb-scroll, .sb-pinned-scroll')) {
      const state = scrollStates.find((entry) => entry.pinned === ns.classList.contains('sb-pinned-scroll'));
      const anchor = state && ns === state.node && state.anchors.find((entry) => ns.contains(entry.node) && sidebarAnchorVisible(entry.node));
      if (anchor) {
        const delta = anchor.node.getBoundingClientRect().top - ns.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) > .5) ns.scrollTop += delta;
      } else {
        const restoreTop = state ? state.top : (ns.classList.contains('sb-pinned-scroll') ? 0 : top);
        if (ns.scrollTop !== restoreTop) ns.scrollTop = restoreTop;
      }
    }
    if (focusKey && (!ae.isConnected || document.activeElement !== ae)) {
      const q = CSS.escape(focusKey);
      const f = el.querySelector('[data-session="' + q + '"], [data-key="' + q + '"], [href="' + q + '"]');
      if (f) f.focus({ preventScroll: true });
    }
  };

  /* 合并同一帧内的多次刷新；菜单锚点在侧栏或模块栏里时推迟，避免菜单失去锚点 */
  let shellQueued = false, shellMenuRetry = null, shellTypingDeferred = false, shellThrottleTimer = 0, lastShellPaintAt = 0;
  MH.refreshShell = function (urgent) {
    if (MH.embed) return;
    if (shellQueued) return;
    if (MH && typeof MH.isTyping === 'function' && MH.isTyping()) {
      if (shellTypingDeferred) return;
      shellTypingDeferred = true;
      const resume = () => { shellTypingDeferred = false; MH.refreshShell(true); };
      if (typeof MH.afterTyping === 'function') MH.afterTyping(resume);
      else setTimeout(resume, 220);
      return;
    }
    if (!urgent) {
      const elapsed = Date.now() - lastShellPaintAt;
      if (elapsed < 120) {
        if (!shellThrottleTimer) {
          shellThrottleTimer = setTimeout(() => { shellThrottleTimer = 0; MH.refreshShell(true); }, 120 - elapsed);
        }
        return;
      }
    }
    if (shellThrottleTimer) { clearTimeout(shellThrottleTimer); shellThrottleTimer = 0; }
    shellQueued = true;
    requestAnimationFrame(() => {
      shellQueued = false;
      if (MH && typeof MH.isTyping === 'function' && MH.isTyping()) {
        MH.refreshShell(true);
        return;
      }
      lastShellPaintAt = Date.now();
      const anchor = MH.menu.isOpen() && MH.menu.anchor();
      const inNav = anchor && anchor.closest && (anchor.closest('#sidebar') || anchor.closest('#rail'));
      if (inNav) {
        if (!shellMenuRetry) shellMenuRetry = setTimeout(() => { shellMenuRetry = null; MH.refreshShell(true); }, 120);
        return;
      }
      if (shellMenuRetry) { clearTimeout(shellMenuRetry); shellMenuRetry = null; }
      MH.renderSidebar();
      MH.renderRail();
      MH.tabs.render();
      renderRestartRecoverBar();
    });
  };
  /* ================= 顶栏右侧 ================= */
  function appUpdateButtonHtml() {
    const u = M.appUpdate;
    const legacyShell = typeof M.isLegacyDesktopShell === 'function' && M.isLegacyDesktopShell();
    if (!u || !u.supported) return '';
    if (!u.available && !u.restarting && !(legacyShell && u.canRelaunchDesktop)) return '';
    if (u.restarting) {
      return '<button class="app-update-btn is-busy" type="button" disabled aria-label="正在重启彗心"><span class="spinner spinner-sm" aria-hidden="true"></span><span>正在重启…</span></button>';
    }
    const parts = [];
    if (u.backendChanged) parts.push('后端');
    if (u.frontendChanged) parts.push('界面');
    if (u.desktopChanged || legacyShell) parts.push('桌面壳');
    const scope = parts.length ? parts.join('与') : '代码';
    const count = u.changedCount > 0 ? '（' + u.changedCount + ' 个文件）' : '';
    const tip = (!u.available && legacyShell)
      ? '当前窗口为旧版封装桌面壳（缺少原生浏览器），点击一键切换至最新桌面壳'
      : '检测到彗心' + scope + '有更新' + count + '；点击自动更新并重启打开最新版本';
    return '<button class="app-update-btn" type="button" data-action="app-restart-update" data-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
      '<span class="app-update-dot" aria-hidden="true"></span>' + MH.icon('refresh', 'ic-sm') + '<span>更新重启</span></button>';
  }
  MH.renderChromeRight = function () {
    if (MH.embed) return;
    const el = MH.$('#chrome-right');
    if (!el) return;
    const isDark = document.documentElement.dataset.theme === 'dark';
    const html = appUpdateButtonHtml() +
      (MH.releaseUpdates && typeof MH.releaseUpdates.chromeButtonHtml === 'function' ? MH.releaseUpdates.chromeButtonHtml() : '') +
      (M.noModelCalls ? '<span class="mode-pill" tabindex="0" data-tip="服务以 --no-model-calls 启动：可以浏览和编辑，但不会真的调用模型">' + MH.icon('eye', 'ic-sm') + '仅界面</span>' : '') +
      '<button class="usage-btn' + (MH.state.route && MH.state.route.name === 'usage' ? ' is-on' : '') + '" type="button" data-action="usage-peek" aria-label="用量" aria-haspopup="dialog" aria-expanded="false">' + MH.icon('chart') + '<span>用量</span></button>' +
      '<button class="chrome-theme" type="button" data-action="toggle-theme" data-tip="' + (isDark ? '切换晨瓷浅色模式' : '切换曜石深色模式') + '" aria-label="切换浅色或深色主题">' +
      MH.icon(isDark ? 'moon' : 'sun', 'ic-sm') + '<span>' + (isDark ? '曜石' : '晨瓷') + '</span></button>' +
      // 工作区菜单和搜索在侧栏顶部；侧栏收起时这里补一个搜索按钮，保证随时能用
      '<button class="chrome-btn chrome-search" type="button" data-action="open-palette" data-tip="搜索" data-kbd="Ctrl K" aria-label="搜索">' + MH.icon('search') + '</button>';
    if (el._lastHtml === html) return;
    el._lastHtml = html;
    el.innerHTML = html;
  };

  /* ================= 状态岛 =================
     概要：运行中 / 排队 / 待审批 / 新回复；点击展开进行中的工作；完成、失败、新审批时短暂展开为提醒。 */
  MH.island = (function () {
    let el = null, face, alertEl, pop = null, mode = 'face', timer = null, queue = [];
    const live = document.createElement('div');
    live.className = 'sr-only';
    live.setAttribute('aria-live', 'polite');

    function counts() {
      const current = MH.state.route.name === 'task' ? MH.state.route.params.id : null;
      const run = [], news = [];
      M.sessions.forEach((s) => {
        const k = M.sessionStatus(s).key;
        if (k === 'running' || k === 'stopping') run.push(s);
        else if (k === 'done' && M.isUnread(s) && s.id !== current) news.push(s);
      });
      // 待处理与看板「等你处理」同一口径：审批、提问、表单，以及暂停、失败、中断
      const seen = new Set(), wait = [];
      M.attentionItems().forEach((x) => { if (x.kind === 'done' || seen.has(x.session.id)) return; seen.add(x.session.id); wait.push(x.session); });
      return { run, wait, news: news.slice(0, 6), queued: M.queuedTasks().length };
    }
    function concurrencyNote() {
      const n = Number((M.settings || {}).maxConcurrentTasks) || 1;
      return n > 1 ? '最多同时执行 ' + n + ' 个任务，其余按顺序排队' : '同一时间执行一个任务，其余按顺序排队';
    }
    function faceHtml(c) {
      if (!M.online) return '<span class="island-idle is-off"><span class="dot"></span>本机服务未连接</span>';
      const segs = [];
      if (c.run.length) segs.push('<span class="island-seg is-run"><span class="spinner"></span><b>' + c.run.length + '</b> 运行中</span>');
      if (c.queued) segs.push('<span class="island-seg"><b>' + c.queued + '</b> 排队</span>');
      if (c.wait.length) segs.push('<span class="island-seg is-wait"><span class="dot"></span><b>' + c.wait.length + '</b> 待处理</span>');
      if (c.news.length) segs.push('<span class="island-seg is-new"><span class="dot"></span><b>' + c.news.length + '</b> 新回复</span>');
      if (!segs.length) return '<span class="island-idle"><span class="dot"></span>全部空闲</span>';
      return segs.join('<span class="island-div" aria-hidden="true"></span>');
    }
    function label(c) {
      return c.run.length + ' 个任务运行中，' + c.queued + ' 个排队，' + c.wait.length + ' 个等你处理，' + c.news.length + ' 条新回复。点击查看';
    }
    function setWidth(inner) {
      if (!el) return;
      el.style.width = Math.ceil(inner.scrollWidth) + 'px';
    }

    function refresh() {
      if (MH.embed || !el || !M.ready) return;
      const c = counts();
      if (mode === 'face') {
        const html = faceHtml(c);
        const htmlChanged = face.dataset.html !== html;
        if (htmlChanged) {
          // 只在内容真的变化时重绘：新出现的段淡入，数字变化的段从下（变多）或上（变少）滚进来
          const before = {};
          face.querySelectorAll('.island-seg, .island-idle').forEach((x) => { before[x.className.replace(/\s*is-in\b/, '')] = x.querySelector('b') ? Number(x.querySelector('b').textContent) : -1; });
          const firstPaint = face.dataset.html == null;
          face.innerHTML = html;
          face.dataset.html = html;
          if (!firstPaint && !MH.motion.reduced()) face.querySelectorAll('.island-seg, .island-idle').forEach((x) => {
            const b = x.querySelector('b'), was = before[x.className];
            if (was === undefined) x.classList.add('is-in');
            else if (b && Number(b.textContent) !== was) b.classList.add(Number(b.textContent) > was ? 'roll-up' : 'roll-down');
          });
        }
        el.dataset.tone = !M.online || c.run.length || c.wait.length || c.queued || c.news.length ? 'live' : 'idle';
        if (!M.online) el.dataset.tone = 'idle';
        el.classList.toggle('has-run', M.online !== false && c.run.length > 0);
        if (htmlChanged || !el.style.width) setWidth(face);
      }
      el.setAttribute('aria-label', label(c));
      if (pop) renderPop();
    }

    function rowHtml(s, kind) {
      const engine = M.sessionEngine(s);
      const prog = M.workflowProgress(s);
      let targetId = s.id;
      let sub = '', right = '';
      if (kind === 'run') {
        sub = M.liveText(M.lastAgent(s));
        if (prog) {
          right = '<span class="ip-progress"><i style="width:' + Math.round(((prog.index + 0.5) / prog.total) * 100) + '%"></i></span><span>' + (prog.index + 1) + '/' + prog.total + '</span>';
          sub = M.stepLabel(prog.step) + ' · ' + sub;
        }
      } else if (kind === 'wait') {
        const state = M.sessionStatus(s);
        const members = [s].concat(M.childrenOf(s.id));
        if (state.key !== 'waiting') {
          // 暂停、失败、中断：不是审批，告诉用户发生了什么，点进去处理
          const tag = { paused: '已暂停', failed: '失败', interrupted: '已中断' }[state.key] || state.label;
          sub = prog ? '第 ' + (prog.index + 1) + '/' + prog.total + ' 步「' + M.stepLabel(prog.step) + '」' : state.label;
          right = '<span class="ip-tag-wait">' + esc(tag) + '</span>';
        } else if (state.kind === 'interaction') {
          const pending = members.flatMap((member) => M.pendingInteractions(member)).find((x) => x.request.isBlocking !== false);
          const info = M.interactionInfo(pending && pending.request);
          sub = info.summary;
          if (pending) targetId = pending.session.id;
          right = '<span class="ip-tag-wait">' + esc(info.action) + '</span>';
        } else if (state.kind === 'userInput') {
          const pending = members.flatMap((member) => M.pendingUserInputs(member))[0];
          const question = pending && (pending.request.questions || [])[0];
          sub = (question && question.question) || state.label;
          if (pending) targetId = pending.session.id;
          right = '<span class="ip-tag-wait">去回答</span>';
        } else {
          const ap = members.flatMap((member) => M.pendingApprovals(member))[0];
          sub = ap ? MH.approvalSummary(ap.approval) : state.label;
          if (ap) targetId = ap.session.id;
          right = '<span class="ip-tag-wait">去审批</span>';
        }
      } else {
        const last = M.lastAgent(s);
        sub = MH.engineName(engine) + ' 已完成' + (last && last.durationMs ? ' · 用时 ' + MH.duration(last.durationMs) : '');
        right = '<span class="ip-tag-new">新</span>';
      }
      return '<button class="ip-row" type="button" data-action="island-go" data-id="' + esc(targetId) + '">' +
        MH.tile(engine, 28, kind === 'run' ? 'is-running' : '') +
        '<span class="ip-main"><span class="ip-title">' + esc(s.title || '新任务') + '</span><span class="ip-sub">' + esc(sub) + ' · ' + esc(M.projectLabel(s.project)) + '</span></span>' +
        '<span class="ip-right">' + right + '</span></button>';
    }
    function renderPop() {
      const c = counts();
      let rows = '';
      if (c.wait.length) rows += '<div class="ip-group">等你处理</div>' + c.wait.map((s) => rowHtml(s, 'wait')).join('');
      if (c.run.length) rows += '<div class="ip-group">运行中</div>' + c.run.map((s) => rowHtml(s, 'run')).join('');
      if (c.news.length) rows += '<div class="ip-group">新回复</div>' + c.news.map((s) => rowHtml(s, 'new')).join('');
      if (!rows) rows = '<div class="ip-empty">没有运行中或等你处理的任务</div>';
      const html = '<div class="ip-head"><b>进行中的工作</b><span>' + c.run.length + ' 运行 · ' + c.queued + ' 排队 · ' + c.wait.length + ' 待处理</span></div>' +
        '<div class="ip-list">' + rows + '</div>' +
        '<div class="ip-foot"><span>' + esc(concurrencyNote()) + '</span></div>';
      if (pop.dataset.html === html) return;
      const a = document.activeElement;
      const focusId = a && pop.contains(a) ? (a.dataset.id || a.dataset.action || '') : '';
      pop.innerHTML = html;
      pop.dataset.html = html;
      if (focusId) {
        const f = pop.querySelector('[data-id="' + CSS.escape(focusId) + '"]') || pop.querySelector('[data-action="' + CSS.escape(focusId) + '"]');
        if (f) f.focus({ preventScroll: true });
      }
    }
    function onDoc(e) { if (pop && !pop.contains(e.target) && !el.contains(e.target)) closePop(); }
    function onKey(e) { if (e.key === 'Escape' && pop) { e.preventDefault(); closePop(); el.focus(); } }
    function openPop() {
      if (pop) return;
      clearTimeout(timer);
      if (mode === 'alert') toFace();
      MH.menu.close(true);
      if (MH.notify && typeof MH.notify.close === 'function') MH.notify.close(true);
      pop = document.createElement('div');
      pop.className = 'island-pop';
      pop.dataset.side = 'bottom';
      pop.style.setProperty('--origin', 'calc(100% - 20px) 0%');
      pop.style.setProperty('--pop-x', '0px');
      pop.style.setProperty('--pop-y', '-10px');
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', '进行中的工作');
      el.parentNode.appendChild(pop);
      renderPop();
      el.setAttribute('aria-expanded', 'true');
      setTimeout(() => document.addEventListener('pointerdown', onDoc, true), 0);
      document.addEventListener('keydown', onKey, true);
    }
    function closePop() {
      if (!pop) return;
      const p = pop;
      pop = null;
      const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
      if (reduced) {
        p.remove();
      } else {
        p.classList.add('is-leaving');
        p.style.pointerEvents = 'none';
        setTimeout(() => { if (p.isConnected) p.remove(); }, 180);
      }
      el.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', onDoc, true);
      document.removeEventListener('keydown', onKey, true);
      if (queue.length) setTimeout(next, 300);
    }
    function toFace() {
      mode = 'face';
      el.dataset.mode = 'face';
      delete face.dataset.html;
      refresh();
      if (queue.length) setTimeout(next, 400);
    }
    function next() {
      if (!el || mode !== 'face' || pop || !queue.length) return;
      const a = queue.shift();
      mode = 'alert';
      alertEl.innerHTML = MH.tile(a.agent || 'mh', 20) +
        '<span class="island-alert-text">' + esc(a.text) + (a.sub ? ' <span>· ' + esc(a.sub) + '</span>' : '') + '</span>' +
        (a.action ? '<button class="island-alert-btn' + (a.tone === 'wait' ? ' is-wait' : '') + '" type="button" data-action="island-go" data-id="' + esc(a.session || '') + '">' + esc(a.action) + '</button>' : '');
      el.dataset.mode = 'alert';
      el.dataset.tone = 'live';
      setWidth(alertEl);
      live.textContent = a.text + (a.sub ? '，' + a.sub : '');
      let left = a.action ? 6500 : 4200, started = Date.now();
      const arm = () => { clearTimeout(timer); started = Date.now(); timer = setTimeout(() => { if (mode === 'alert') toFace(); }, left); };
      el.onmouseenter = () => { if (mode === 'alert') { clearTimeout(timer); left = Math.max(1500, left - (Date.now() - started)); } };
      el.onmouseleave = () => { if (mode === 'alert') arm(); };
      arm();
    }
    function alert(a) {
      if (!el) return; // 顶栏状态岛已去掉：没有挂载时不排队提醒
      queue = queue.filter((q) => !(a.session && q.session === a.session));
      queue.push(a);
      next();
    }
    function mount(host) {
      if (!host) return;
      host.className = 'island-wrap';
      host.innerHTML = '<div class="island" data-mode="face" data-tone="idle" role="button" tabindex="0" aria-haspopup="dialog" aria-expanded="false">' +
        '<div class="island-face"></div><div class="island-alert"></div></div>';
      el = host.firstElementChild;
      face = el.querySelector('.island-face');
      alertEl = el.querySelector('.island-alert');
      if (!live.isConnected) document.body.appendChild(live);
      el.addEventListener('click', (e) => {
        if (e.target.closest('[data-action]')) return;
        if (pop) closePop(); else openPop();
      });
      el.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target === el) { e.preventDefault(); pop ? closePop() : openPop(); }
      });
      refresh();
    }
    let schedTimer = 0, schedAfterTyping = false;
    function schedule(delayMs) {
      if (MH.embed || !el) return;
      if (MH && typeof MH.isTyping === 'function' && MH.isTyping()) {
        if (!schedAfterTyping && typeof MH.afterTyping === 'function') {
          schedAfterTyping = true;
          MH.afterTyping(() => { schedAfterTyping = false; schedule(16); });
        }
        return;
      }
      if (schedTimer) return;
      schedTimer = setTimeout(() => {
        schedTimer = 0;
        if (MH && typeof MH.isTyping === 'function' && MH.isTyping()) { schedule(16); return; }
        refresh();
      }, delayMs || 16);
    }
    return { mount, refresh, schedule, alert, open: openPop, close: closePop };
  })();

  function approvalSummary(a) {
    if (a.command) return '运行命令：' + String(a.command).split('\n')[0];
    if (a.files && a.files.length) return '修改 ' + a.files.length + ' 个文件';
    return a.reason || a.action || '需要你确认';
  }
  MH.approvalSummary = approvalSummary;

  /* ================= 统一通知铃铛浮层（个人 + 全部团队跨空间聚合） ================= */
  function openNotificationSession(sessionId) {
    if (!sessionId) return false;
    if (MH.notify && typeof MH.notify.close === 'function') MH.notify.close(true);
    if (MH.state && MH.state.sidebarView === 'messages') {
      MH.state.sidebarView = 'projects';
      showMoreMessages = false;
      MH.save();
    }
    const s = M.session(sessionId);
    if (!s) return false;
    const owner = s.parentSessionId ? (M.session(s.parentSessionId) || s) : s;
    const targetId = owner.id;
    let ok = false;
    if (MH.spaces && typeof MH.spaces.openSession === 'function') {
      ok = MH.spaces.openSession(targetId);
    } else {
      if (typeof M.markSeen === 'function') M.markSeen(targetId);
      MH.go('#/task/' + encodeURIComponent(targetId));
      ok = true;
    }
    MH.renderSidebar();
    MH.renderRail();
    return ok;
  }
  MH.openNotificationSession = openNotificationSession;

  MH.notify = (function () {
    let pop = null, anchor = null, activeTab = 'all', offs = [], lastHtml = '', onResize = null;
    const TABS = [
      { id: 'all', label: '全部' },
      { id: 'action', label: '待处理' },
      { id: 'team', label: '团队' },
      { id: 'personal', label: '个人' }
    ];

    function displayTitleOf(s) {
      if (s && s.title && s.title !== '新会话') return s.title;
      const qt = s && typeof M.sessionTasks === 'function'
        ? M.sessionTasks(s.id).find((t) => t && t.status === 'queued' && t.input && t.input.text)
        : null;
      return (qt && String(qt.input.text).split('\n')[0].slice(0, 40).trim()) || (s && s.title) || '新任务';
    }
    function tabCount(data, id) {
      if (id === 'all') return data.items.length;
      if (id === 'action') return data.actionCount;
      if (id === 'team') return data.teamCount;
      if (id === 'personal') return data.personalCount;
      return 0;
    }
    function filterItems(data, id) {
      if (id === 'action') return data.items.filter((x) => x.isAction);
      if (id === 'team') return data.items.filter((x) => x.isTeam);
      if (id === 'personal') return data.items.filter((x) => !x.isTeam);
      return data.items;
    }
    function emptyCopy(id) {
      if (id === 'action') return ['暂无待处理事项', '需要审批、回答或运行失败的任务会优先显示在这里'];
      if (id === 'team') return ['暂无团队动态', '各团队有任务完成、在忙或需要确认时会实时同步'];
      if (id === 'personal') return ['暂无个人对话动态', '个人模式下的待确认、已完成或进行中任务会显示在这里'];
      return ['暂无任务动态', '个人对话与全部团队的待审批、已完成和进行中任务会汇总在这里'];
    }
    function syncBellExpanded(open) {
      const btn = (anchor && anchor.isConnected) ? anchor : MH.$('#sidebar .sb-notify-btn');
      if (!btn) return;
      btn.setAttribute('aria-expanded', String(!!open));
      btn.classList.toggle('is-on', !!open);
    }
    function position() {
      if (!pop) return;
      const btn = (anchor && anchor.isConnected) ? anchor : MH.$('#sidebar .sb-notify-btn');
      if (!btn) return;
      anchor = btn;
      if (typeof MH.placePopover === 'function') {
        MH.placePopover(pop, btn, { side: 'bottom', align: 'start', gap: 6, maxH: 520 });
      }
    }
    function rowHtml(item, activeId) {
      const s = item.session;
      const engine = typeof M.sessionEngine === 'function' ? M.sessionEngine(s) : (s.engine || 'codex');
      const title = displayTitleOf(s);
      const isCurrent = s.id === activeId;
      const agoStr = typeof MH.ago === 'function' ? MH.ago(item.at || s.updatedAt) : '';
      const projName = s.project && typeof M.projectLabel === 'function' ? M.projectLabel(s.project) : '';
      const sourceHtml = item.isTeam && item.space
        ? '<span class="np-source is-team" style="--tc:' + esc(item.space.color || '#5B63B7') + '"><i aria-hidden="true"></i><span>' + esc(item.space.name) + '</span></span>'
        : '<span class="np-source is-personal"><span>个人' + (projName ? ' · ' + esc(projName) : '对话') + '</span></span>';
      const statusInner = (item.kind === 'running' || item.kind === 'stopping')
        ? '<span class="spinner spinner-xs" aria-hidden="true"></span><span>' + esc(item.badgeLabel) + '</span>'
        : item.kind === 'waiting'
          ? '<span class="np-st-dot" aria-hidden="true"></span><span>' + esc(item.badgeLabel) + '</span>'
          : '<span>' + esc(item.badgeLabel) + '</span>';
      const dismissHtml = item.isDismissable
        ? '<button class="np-dismiss" type="button" tabindex="-1" data-action="notify-dismiss" data-session="' + esc(s.id) + '" title="标为已读" aria-label="标为已读">' + MH.icon('check', 'ic-xs') + '</button>'
        : '';
      const hasResume = Boolean((item.kind === 'interrupted' || item.kind === 'paused') && item.resumableTaskId);
      const resuming = hasResume && resumingTaskIds.has(item.resumableTaskId);
      const resumeHtml = hasResume
        ? '<button class="np-resume' + (resuming ? ' is-busy' : '') + '" type="button" data-action="resume-interrupted-task" data-task="' + esc(item.resumableTaskId) + '" data-session="' + esc(s.id) + '" title="继续该任务" aria-label="继续"' + (resuming ? ' disabled' : '') + '>' +
          (resuming ? '<span class="spinner spinner-xs" aria-hidden="true"></span><span>继续中</span>' : '继续') + '</button>'
        : '';
      const rightHtml = hasResume
        ? '<span class="np-right has-resume">' + resumeHtml + '<span class="np-status-slot"><span class="np-status ' + esc(item.badgeTone) + '">' + statusInner + '</span>' + dismissHtml + '</span></span>'
        : '<span class="np-right"><span class="np-status ' + esc(item.badgeTone) + '">' + statusInner + '</span>' + dismissHtml + '</span>';
      const detailHtml = item.detail && item.kind === 'waiting'
        ? '<div class="np-detail">' + esc(item.detail) + '</div>'
        : '';
      const tip = [item.space ? item.space.name : ('个人' + (projName ? ' · ' + projName : '')), MH.engineName(engine), item.badgeLabel, title].filter(Boolean).join(' · ');
      return '<div class="np-row' + (item.isDismissable ? ' is-dismissable is-unread' : '') + (item.kind === 'waiting' ? ' is-wait' : '') + (isCurrent ? ' is-current' : '') + '"' +
        ' role="button" tabindex="0" data-action="notify-open" data-session="' + esc(s.id) + '" data-space="' + esc(item.space ? item.space.id : '') + '" data-kind="' + esc(item.kind) + '" title="' + esc(tip) + '">' +
        '<span class="np-tile">' + MH.tile(engine, 20, (item.kind === 'running' || item.kind === 'stopping') ? 'is-running' : '') +
        (item.isDismissable ? '<span class="np-unread-dot" aria-label="未读"></span>' : '') + '</span>' +
        '<span class="np-main">' +
        '<span class="np-top"><span class="np-title">' + esc(title) + '</span>' + rightHtml + '</span>' +
        detailHtml +
        '<span class="np-meta">' + sourceHtml + (isCurrent ? '<span class="np-here">· 当前</span>' : '') +
        (agoStr ? '<span class="np-time">' + esc(agoStr) + '</span>' : '') + '</span>' +
        '</span></div>';
    }
    function collectClearableSessionIds() {
      const ids = [];
      const seenSet = new Set();
      (M.sessions || []).forEach((s) => {
        if (!s || s.archived || s.parentSessionId || s.panelSideChatOf || seenSet.has(s.id)) return;
        if (typeof M.isDraftSession === 'function' && M.isDraftSession(s)) return;
        const k = M.sessionStatus(s).key;
        if (k === 'running' || k === 'stopping' || k === 'waiting' || k === 'queued') return;
        const isUnackAbnormal = (k === 'failed' || k === 'interrupted' || k === 'paused') && !isStatusAcknowledged(s);
        const isUnread = s.unread === true || (typeof M.isUnread === 'function' && M.isUnread(s));
        if (isUnackAbnormal || isUnread) {
          seenSet.add(s.id);
          ids.push(s.id);
        }
      });
      collectRestartRecoveryState().reviewRequired.forEach((entry) => {
        const rid = entry && entry.root && entry.root.id;
        if (rid && !seenSet.has(rid)) {
          seenSet.add(rid);
          ids.push(rid);
        }
      });
      return ids;
    }
    function render(swapDir) {
      if (!pop) return;
      const route = MH.state && MH.state.route;
      const activeId = route && route.name === 'task' ? route.params.id : null;
      const data = collectNotifyData(activeId);
      const list = filterItems(data, activeTab);
      const canMarkAll = data.dismissableCount > 0 || collectClearableSessionIds().length > 0;
      const tabsHtml = TABS.map((t) => {
        const cnt = tabCount(data, t.id);
        const on = activeTab === t.id;
        return '<button class="np-tab' + (on ? ' is-on' : '') + '" type="button" role="tab" aria-selected="' + on + '" data-notify-tab="' + t.id + '">' +
          '<span>' + t.label + '</span>' + (cnt > 0 ? '<span class="np-tab-n">' + (cnt > 99 ? '99+' : cnt) + '</span>' : '') + '</button>';
      }).join('');
      const [emptyTitle, emptyDesc] = emptyCopy(activeTab);
      const bodyHtml = list.length
        ? '<div class="np-list">' + list.map((it) => rowHtml(it, activeId)).join('') + '</div>'
        : '<div class="np-empty">' + MH.icon('bell') + '<b>' + esc(emptyTitle) + '</b><span>' + esc(emptyDesc) + '</span></div>';
      const html = '<div class="np-head">' +
        '<b class="np-head-title">通知</b>' +
        '<button class="np-read-all" type="button" data-action="notify-mark-all-read"' + (canMarkAll ? '' : ' disabled') + ' title="一键清除所有失败、已中断与已完成未读提醒">全部已读</button></div>' +
        '<div class="np-tabs has-mh-glide" role="tablist" aria-label="通知筛选" data-glide="pill" data-glide-key="np-tabs">' + tabsHtml + '</div>' +
        '<div class="np-body">' + bodyHtml + '</div>';
      if (lastHtml === html) return;
      const oldBody = pop.querySelector('.np-body');
      const prevTop = oldBody ? oldBody.scrollTop : 0;
      const focused = document.activeElement;
      const focusSel = focused && pop.contains(focused)
        ? (focused.dataset.notifyTab ? '[data-notify-tab="' + focused.dataset.notifyTab + '"]'
          : focused.dataset.session ? '.np-row[data-session="' + CSS.escape(focused.dataset.session) + '"]'
          : focused.dataset.action ? '[data-action="' + CSS.escape(focused.dataset.action) + '"]' : '')
        : '';
      pop.innerHTML = html;
      lastHtml = html;
      const newBody = pop.querySelector('.np-body');
      if (MH.motion && typeof MH.motion.syncGliders === 'function') {
        MH.motion.syncGliders(pop, swapDir ? undefined : { instant: true });
      }
      if (newBody && prevTop && !swapDir) newBody.scrollTop = prevTop;
      position();
      if (swapDir && newBody && MH.motion && typeof MH.motion.swapPane === 'function') {
        MH.motion.swapPane(newBody, swapDir);
      }
      if (focusSel) {
        const f = pop.querySelector(focusSel);
        if (f && !f.disabled) f.focus({ preventScroll: true });
      }
    }
    function dismiss(sessionId) {
      if (!sessionId) return false;
      if (typeof M.markSeen === 'function') M.markSeen(sessionId);
      lastHtml = '';
      render();
      MH.renderSidebar();
      MH.renderRail();
      renderRestartRecoverBar();
      return true;
    }
    function markAllRead() {
      const route = MH.state && MH.state.route;
      const activeId = route && route.name === 'task' ? route.params.id : null;
      const data = collectNotifyData(activeId);
      const ids = [];
      const seenSet = new Set();
      data.items.forEach((it) => {
        if (it.isDismissable && !seenSet.has(it.session.id)) {
          seenSet.add(it.session.id);
          ids.push(it.session.id);
        }
      });
      collectClearableSessionIds().forEach((id) => {
        if (!seenSet.has(id)) {
          seenSet.add(id);
          ids.push(id);
        }
      });
      if (!ids.length) return 0;
      if (typeof M.markAllSeen === 'function') M.markAllSeen(ids);
      else if (typeof M.markSeen === 'function') ids.forEach((id) => M.markSeen(id));
      lastHtml = '';
      render();
      MH.renderSidebar();
      MH.renderRail();
      renderRestartRecoverBar();
      MH.toast('已清除全部未读与异常提醒', { icon: 'check-circle', duration: 2200 });
      return ids.length;
    }
    function onDocDown(e) {
      if (!pop) return;
      if (pop.contains(e.target)) return;
      const btn = e.target && e.target.closest && e.target.closest('[data-action="toggle-notify"], [data-action="open-notify-action"]');
      if (btn) return;
      close();
    }
    function onKey(e) {
      if (!pop) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        const btn = (anchor && anchor.isConnected) ? anchor : MH.$('#sidebar .sb-notify-btn');
        close();
        if (btn) btn.focus({ preventScroll: true });
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const rows = Array.from(pop.querySelectorAll('.np-row'));
        if (!rows.length) return;
        const idx = rows.indexOf(document.activeElement);
        e.preventDefault();
        const next = idx < 0
          ? (e.key === 'ArrowDown' ? 0 : rows.length - 1)
          : (idx + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        rows[next].focus({ preventScroll: true });
        rows[next].scrollIntoView({ block: 'nearest' });
      }
    }
    function open(btn, opts) {
      if (MH.embed || !M.ready) return;
      if (MH.state && MH.state.sidebarView === 'messages') {
        MH.state.sidebarView = 'projects';
        showMoreMessages = false;
        MH.save();
        MH.renderSidebar();
      }
      const targetBtn = (btn && btn.isConnected) ? btn : MH.$('#sidebar .sb-notify-btn');
      if (!targetBtn) return;
      const wantedTab = opts && opts.tab && TABS.some((x) => x.id === opts.tab) ? opts.tab : null;
      if (pop) {
        if (wantedTab) {
          activeTab = wantedTab;
          lastHtml = '';
          render();
          return;
        }
        close();
        return;
      }
      if (MH.menu && typeof MH.menu.close === 'function') MH.menu.close(true);
      if (MH.palette && typeof MH.palette.close === 'function') MH.palette.close();
      anchor = targetBtn;
      activeTab = wantedTab || 'all';
      lastHtml = '';
      pop = document.createElement('div');
      pop.className = 'notify-pop';
      pop.id = 'notify-pop';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', '消息通知');
      pop.addEventListener('click', (e) => {
        const tabBtn = e.target && e.target.closest && e.target.closest('[data-notify-tab]');
        if (tabBtn) {
          const nextTab = tabBtn.dataset.notifyTab;
          if (nextTab && nextTab !== activeTab) {
            const prevIdx = TABS.findIndex((t) => t.id === activeTab);
            const nextIdx = TABS.findIndex((t) => t.id === nextTab);
            const dir = prevIdx >= 0 && nextIdx >= 0 ? (nextIdx > prevIdx ? 1 : -1) : 0;
            if (MH.motion && typeof MH.motion.captureGlide === 'function') {
              MH.motion.captureGlide(pop.querySelector('.np-tabs'));
            }
            activeTab = nextTab;
            lastHtml = '';
            render(dir);
          }
          return;
        }
      });
      document.body.appendChild(pop);
      render();
      syncBellExpanded(true);
      requestAnimationFrame(() => { if (pop) pop.classList.add('is-in'); });
      setTimeout(() => document.addEventListener('pointerdown', onDocDown, true), 0);
      document.addEventListener('keydown', onKey, true);
      onResize = () => position();
      window.addEventListener('resize', onResize, { passive: true });
      offs = ['sessions', 'tasks', 'workflows', 'spaces', 'seen', 'route', 'space:changed'].map((evt) => MH.on(evt, () => {
        if (pop) render();
      }));
    }
    function close(immediate) {
      if (!pop) return;
      const el = pop;
      pop = null;
      lastHtml = '';
      offs.forEach((f) => f());
      offs = [];
      document.removeEventListener('pointerdown', onDocDown, true);
      document.removeEventListener('keydown', onKey, true);
      if (onResize) { window.removeEventListener('resize', onResize); onResize = null; }
      syncBellExpanded(false);
      const reduced = immediate === true || !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
      if (reduced || !el.isConnected) {
        el.remove();
      } else {
        el.classList.remove('is-in');
        el.classList.add('is-leaving');
        el.style.pointerEvents = 'none';
        setTimeout(() => { if (el.isConnected) el.remove(); }, 180);
      }
    }
    function toggle(btn) {
      if (pop) close(); else open(btn);
    }
    return {
      open, close, toggle, render, dismiss, markAllRead,
      isOpen: () => !!pop,
      setTab: (t) => { if (TABS.some((x) => x.id === t)) { activeTab = t; lastHtml = ''; if (pop) render(); } },
      activeTab: () => activeTab
    };
  })();

  /* ================= 后台非当前团队 / 非当前模式完成与待审批轻提示 ================= */
  let bgNotifyArmed = false;
  const bgStatusBySession = new Map();
  const bgBootWaitingSessions = new Set();
  const bgNotifiedKeys = new Set();
  const bgRecentBySession = new Map();

  function hasSummarySession(root) {
    if (!root) return false;
    if (root._summary === true) return true;
    if (typeof M.childrenOf === 'function' && M.childrenOf(root.id).some((c) => c && c._summary === true)) return true;
    return false;
  }
  function seedBgNotifyBaseline() {
    bgStatusBySession.clear();
    bgBootWaitingSessions.clear();
    (M.sessions || []).forEach((s) => {
      if (!s || s.parentSessionId || s.archived) return;
      const key = M.sessionStatus(s).key;
      bgStatusBySession.set(s.id, key);
      if (key === 'waiting' && hasSummarySession(s)) bgBootWaitingSessions.add(s.id);
    });
    bgNotifyArmed = true;
  }
  function rememberBgKey(key) {
    if (!key) return;
    bgNotifiedKeys.add(key);
    if (bgNotifiedKeys.size > 240) {
      const iter = bgNotifiedKeys.values();
      for (let i = 0; i < 60; i++) {
        const v = iter.next();
        if (v.done) break;
        bgNotifiedKeys.delete(v.value);
      }
    }
  }
  function otherLaneStillRunning(root, excludeTaskId) {
    if (!root) return false;
    const ids = new Set([root.id]);
    if (typeof M.childrenOf === 'function') M.childrenOf(root.id).forEach((c) => { if (c && c.id) ids.add(c.id); });
    if (root.groupLanes && typeof root.groupLanes === 'object') Object.values(root.groupLanes).forEach((id) => { if (id) ids.add(id); });
    return (M.tasks || []).some((t) => t && t.id !== excludeTaskId && ids.has(t.sessionId) && (t.status === 'running' || t.status === 'stopping'));
  }
  function maybeBackgroundToast(session, kind, dedupeKey) {
    if (!bgNotifyArmed || MH.embed || !M.ready || M.online === false || (M.appUpdate && M.appUpdate.restarting)) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if ((typeof MH.typingActive === 'function' && MH.typingActive()) || (typeof MH.isTyping === 'function' && MH.isTyping())) return false;
    if (!session) return false;
    const root = session.parentSessionId ? (M.session(session.parentSessionId) || session) : session;
    if (!root || root.archived) return false;
    const route = MH.state && MH.state.route;
    if (route && route.name === 'task' && route.params && route.params.id === root.id) return false;
    const currentSpaceId = (MH.state && MH.state.space) || null;
    const targetSpaceId = MH.spaces && typeof MH.spaces.sessionSpaceId === 'function'
      ? MH.spaces.sessionSpaceId(root)
      : (root.spaceId || null);
    if (targetSpaceId === currentSpaceId) return false;
    if (dedupeKey && bgNotifiedKeys.has(dedupeKey)) return false;
    const now = Date.now();
    const recent = bgRecentBySession.get(root.id);
    if (recent && recent.kind === kind && (now - recent.at) < 4000) return false;
    rememberBgKey(dedupeKey);
    bgRecentBySession.set(root.id, { kind, at: now });
    const spObj = targetSpaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(targetSpaceId) : null;
    const scope = spObj ? spObj.name : '个人';
    const rawTitle = (root.title && root.title !== '新会话' ? root.title : '对话').trim();
    const shortTitle = rawTitle.length > 20 ? rawTitle.slice(0, 20) + '…' : rawTitle;
    const prefix = '「' + scope + ' · ' + shortTitle + '」';
    let text = '', tone = 'info', icon = 'info', duration = 4800;
    if (kind === 'done') { text = prefix + '已完成'; tone = 'ok'; icon = 'check-circle'; duration = 4800; }
    else if (kind === 'approval') { text = prefix + '需要审批'; tone = 'warn'; icon = 'alert-triangle'; duration = 6000; }
    else if (kind === 'userInput') { text = prefix + '等你回答'; tone = 'warn'; icon = 'alert-triangle'; duration = 6000; }
    else if (kind === 'interaction') { text = prefix + '等你确认'; tone = 'warn'; icon = 'alert-triangle'; duration = 6000; }
    else if (kind === 'failed') { text = prefix + '运行失败'; tone = 'err'; icon = 'alert-circle'; duration = 5500; }
    else return false;
    MH.toast(text, {
      key: 'bg-notify:' + root.id,
      position: 'top',
      tone,
      icon,
      duration,
      action: { label: '查看', run: () => openNotificationSession(root.id) }
    });
    return true;
  }

  function maybeWaitingToast(root, kind, key) {
    if (!root) return false;
    if (bgBootWaitingSessions.has(root.id)) {
      rememberBgKey(key);
      if (!hasSummarySession(root)) {
        Promise.resolve().then(() => { bgBootWaitingSessions.delete(root.id); });
      }
      return false;
    }
    return maybeBackgroundToast(root, kind, key);
  }

  MH.on('model:ready', seedBgNotifyBaseline);
  MH.on('sessions', () => {
    if (!bgNotifyArmed) {
      if (M.ready) seedBgNotifyBaseline();
      return;
    }
    const alive = new Set();
    (M.sessions || []).forEach((s) => {
      if (!s || s.parentSessionId || s.archived) return;
      alive.add(s.id);
      const st = M.sessionStatus(s);
      const prev = bgStatusBySession.get(s.id);
      bgStatusBySession.set(s.id, st.key);
      if (bgBootWaitingSessions.has(s.id) && (st.key !== 'waiting' || !hasSummarySession(s))) {
        bgBootWaitingSessions.delete(s.id);
      }
      if (!prev || prev === st.key) return;
      const last = typeof M.lastAgent === 'function' ? M.lastAgent(s) : null;
      const stamp = (last && last.id) || (typeof M.activityAt === 'function' ? M.activityAt(s) : '') || String(s.rev || '');
      if (prev === 'running' || prev === 'stopping') {
        if (st.key === 'done') maybeBackgroundToast(s, 'done', 'sess:' + s.id + ':done:' + stamp);
        else if (st.key === 'failed') maybeBackgroundToast(s, 'failed', 'sess:' + s.id + ':failed:' + stamp);
        else if (st.key === 'waiting') {
          const wk = st.kind === 'userInput' ? 'userInput' : st.kind === 'interaction' ? 'interaction' : 'approval';
          maybeBackgroundToast(s, wk, 'sess:' + s.id + ':wait:' + stamp);
        }
      } else if (st.key === 'waiting') {
        const wk = st.kind === 'userInput' ? 'userInput' : st.kind === 'interaction' ? 'interaction' : 'approval';
        maybeBackgroundToast(s, wk, 'sess:' + s.id + ':wait:' + stamp);
      }
    });
    for (const id of Array.from(bgStatusBySession.keys())) {
      if (!alive.has(id)) { bgStatusBySession.delete(id); bgBootWaitingSessions.delete(id); }
    }
  });

  /* 事件提醒：任务完成、失败，团队接力，新的审批请求 */
  MH.on('task:status', ({ task, from }) => {
    const s = M.session(task.sessionId);
    if (!s) return;
    const root = s.parentSessionId ? (M.session(s.parentSessionId) || s) : s;
    const route = MH.state.route;
    const onIt = !document.hidden && ((route.name === 'task' && (route.params.id === s.id || route.params.id === root.id)) ||
      (route.name === 'teams' && route.params.id === 'run' && route.params.sub === task.workflowId));
    const engine = task.engine || (task.input && task.input.engine);
    const who = MH.engineName(engine);
    const wf = task.workflowId ? M.workflow(task.workflowId) : null;
    const step = wf && task.stepIndex != null ? wf.steps[task.stepIndex] : null;
    const stepTxt = step && wf.reviewLoop ? '第 ' + step.loopRound + ' 轮' + (step.loopRole === 'review' ? '审查' : '实现与修正') :
      wf && task.stepIndex != null ? '第 ' + (task.stepIndex + 1) + '/' + wf.steps.length + ' 步' : '';
    if (task.status === 'completed' && !onIt) {
      MH.island.alert({ agent: engine, session: root.id, text: who + (stepTxt ? ' 完成了' + stepTxt : ' 已完成'), sub: root.title, action: '查看' });
      if (!otherLaneStillRunning(root, task.id)) {
        bgStatusBySession.set(root.id, 'done');
        bgBootWaitingSessions.delete(root.id);
        maybeBackgroundToast(root, 'done', 'task:' + task.id + ':done');
      }
    } else if (task.status === 'failed') {
      MH.island.alert({ agent: engine, session: root.id, text: who + ' 运行失败', sub: root.title, action: onIt ? '' : '查看' });
      bgStatusBySession.set(root.id, 'failed');
      bgBootWaitingSessions.delete(root.id);
      maybeBackgroundToast(root, 'failed', 'task:' + task.id + ':failed');
    } else if (task.status === 'running' && from === 'queued' && wf && task.stepIndex > 0 && !onIt) {
      MH.island.alert({ agent: engine, session: root.id, text: '接力给 ' + who, sub: stepTxt + ' · ' + root.title });
    }
  });
  MH.on('approval:new', ({ session, approval }) => {
    const engine = M.sessionEngine(session);
    const root = session && session.parentSessionId ? (M.session(session.parentSessionId) || session) : session;
    MH.island.alert({ agent: engine, session: root.id, tone: 'wait', text: MH.engineName(engine) + ' 请求审批', sub: approvalSummary(approval), action: '去审批' });
    maybeWaitingToast(root, 'approval', 'ap:' + (approval && approval.id ? approval.id : root.id));
  });
  MH.on('user-input:new', ({ session, message, request }) => {
    const engine = message.engine || M.sessionEngine(session);
    const root = session && session.parentSessionId ? (M.session(session.parentSessionId) || session) : session;
    const question = (request.questions || [])[0];
    MH.island.alert({ agent: engine, session: root.id, tone: 'wait', text: MH.engineName(engine) + ' 等你回答', sub: (question && question.question) || root.title, action: '去回答' });
    maybeWaitingToast(root, 'userInput', 'ui:' + (request && request.id ? request.id : root.id));
  });
  MH.on('interaction:new', ({ session, message, request }) => {
    const engine = message.engine || M.sessionEngine(session);
    const root = session && session.parentSessionId ? (M.session(session.parentSessionId) || session) : session;
    const info = M.interactionInfo(request);
    MH.island.alert({ agent: engine, session: root.id, tone: 'wait', text: MH.engineName(engine) + ' ' + info.label, sub: info.summary, action: info.action });
    maybeWaitingToast(root, 'interaction', 'ir:' + (request && request.id ? request.id : root.id));
  });

  /* ================= 命令面板（Raycast / Spotlight 风格） ================= */
  MH.palette = (function () {
    const GROUP_ORDER = ['快捷操作', '最近对话', '对话内容', '页面导航', '提示词', '定时任务', '项目', '协作团队', '设置'];
    let root = null, items = [], cachedAll = null, active = 0, prevFocus = null;
    let searchTimer = 0, searchAbort = null, searchSeq = 0, remoteQuery = '', remoteHits = [], remoteTotal = 0, remoteTruncated = false, remoteUnavailable = 0, remoteError = '', remoteLoading = false;

    function sourceItems() {
      const out = [];
      const quickActs = [
        { title: '新建任务', sub: '开启新的智能体对话', icon: MH.icon('compose'), run: () => MH.actions['new-task'](), kbd: ['Ctrl', 'N'], kw: 'new task chat xinjian duihua' },
        { title: '新建项目', sub: '添加本地工作目录', icon: MH.icon('folder-plus'), run: () => MH.actions['new-project'](), kw: 'project xiangmu new add tianjia xinjian' },
        { title: '切换浅色 / 深色外观', sub: document.documentElement.dataset.theme === 'dark' ? '当前：曜石深色' : '当前：晨瓷浅色', icon: MH.icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon'), run: () => MH.actions['toggle-theme'](), kw: 'theme dark light zhuti qianse shense' },
        { title: '显示或隐藏侧栏', sub: '切换左侧导航栏', icon: MH.icon('sidebar'), run: () => MH.actions['toggle-sidebar'](), kbd: ['Ctrl', 'B'], kw: 'sidebar celan' },
        { title: '打开设置', sub: '外观、智能体、模型来源与偏好', icon: MH.icon('gear'), href: '#/settings/general', kbd: ['Ctrl', ','], kw: 'settings shezhi' }
      ];
      quickActs.forEach((a) => out.push(Object.assign({ group: '快捷操作' }, a)));

      const activityOf = (s) => (typeof M.activityAt === 'function' ? String(M.activityAt(s) || '') : '') || String(s.updatedAt || '');
      M.sessions.filter((s) => s && !s.archived && !s.parentSessionId && !s.panelSideChatOf && !M.isDraftSession(s))
        .slice()
        .sort((a, b) => activityOf(b).localeCompare(activityOf(a)))
        .forEach((s) => {
          const st = M.sessionStatus(s);
          const spObj = s.spaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(s.spaceId) : null;
          const spaceName = spObj ? spObj.name : '';
          const projLabel = M.projectLabel(s.project);
          const subParts = [];
          if (spaceName) subParts.push('团队 · ' + spaceName);
          if (projLabel && projLabel !== spaceName) subParts.push(projLabel);
          if (st.label) subParts.push(st.label);
          const tail = M.sessionDisambig(s) || MH.ago(activityOf(s));
          if (tail) subParts.push(tail);
          out.push({
            group: '最近对话',
            icon: MH.tile(M.sessionEngine(s), 20),
            title: s.title || '新任务',
            sub: subParts.join(' · '),
            href: '#/task/' + s.id,
            kw: [spaceName, s.project, st.label, MH.engineName(M.sessionEngine(s))].filter(Boolean).join(' ')
          });
        });

      const navPages = [
        { title: '工作台', sub: '任务流水线、待处理与快捷派发', icon: MH.icon('workbench'), href: '#/workbench', kw: 'workbench board inbox gongzuotai kanban' },
        ...(MH.spaces && typeof MH.spaces.supported === 'function' && MH.spaces.supported()
          ? [{ title: '团队管理', sub: '切换或配置多成员团队空间', icon: MH.icon('users'), href: '#/spaces', kw: 'spaces team tuandui kongjian' }]
          : []),
        { title: '协作团队', sub: '多智能体接力模板与运行记录', icon: MH.icon('team'), href: '#/teams', kw: 'team workflow tuandui xiezuo' },
        { title: '提示词库', sub: '管理常用 / 快捷提示词与变量模板', icon: MH.icon('slash'), href: '#/prompts', kw: 'prompt tishici moban' },
        { title: '定时任务', sub: '无人值守定时巡检与后台调度', icon: MH.icon('clock-repeat'), href: '#/schedules', kw: 'schedule cron dingshi' },
        { title: '插件', sub: '管理插件、应用生态、MCP 与技能', icon: MH.icon('plug'), href: '#/integrations', kw: 'plugins apps market marketplace skill mcp integrations chajian yingyong jineng' },
        { title: '记忆与知识库', sub: '分层记忆、项目笔记与知识图谱', icon: MH.icon('library'), href: '#/memory', kw: 'memory knowledge jiyi zhishiku' },
        { title: 'SSH 主机', sub: '远程主机终端、文件与端口转发', icon: MH.icon('terminal'), href: '#/ssh', kw: 'ssh remote zhuji' },
        { title: '用量统计', sub: 'Token 消耗、缓存命中率与账户限额', icon: MH.icon('chart'), href: '#/usage', kw: 'usage token yongliang' }
      ];
      navPages.forEach((p) => out.push(Object.assign({ group: '页面导航' }, p)));

      (M.prompts || []).forEach((p) => {
        const cmd = p.cmd || (p.command ? '/' + String(p.command).replace(/^\/+/, '') : '');
        out.push({
          group: '提示词', icon: MH.icon('slash'), title: p.name || cmd || '未命名提示词',
          sub: [cmd, p.desc || ''].filter(Boolean).join(' · '),
          run: () => {
            const r = MH.state.route && MH.state.route.name;
            if (r === 'home' || r === 'task') MH.emit('compose:prompt', p.id);
            else { MH.state.compose.prompt = p.id; MH.save(); MH.go('#/home'); }
          },
          kw: [cmd, p.category, p.desc].filter(Boolean).join(' ')
        });
      });

      (M.schedules || []).forEach((sc) => out.push({
        group: '定时任务', icon: MH.icon('clock-repeat'), title: sc.name || '未命名定时任务',
        sub: (sc.enabled === false ? '已暂停' : '已启用') + (sc.project ? ' · ' + M.projectLabel(sc.project) : ''),
        href: '#/schedules/' + sc.id, kw: sc.project || ''
      }));

      M.projects.forEach((p) => out.push({
        group: '项目', icon: MH.icon('folder'), title: p.label || MH.basename(p.path), sub: p.path,
        run: () => {
          MH.state.compose.project = p.path;
          MH.save();
          if (MH.spaces && typeof MH.spaces.enter === 'function' && MH.state.space) MH.spaces.enter(null);
          MH.actions['new-task']();
          setTimeout(() => MH.emit('compose:project', p.path), 40);
        },
        kw: p.path
      }));

      M.teams().forEach((t) => out.push({
        group: '协作团队', icon: MH.tile('team', 20), title: t.name,
        sub: t.steps.map((x) => MH.engineName(x.engine)).join(' → '),
        run: () => {
          MH.state.compose.target = { kind: 'team', id: t.id };
          MH.save();
          if (MH.spaces && typeof MH.spaces.enter === 'function' && MH.state.space) MH.spaces.enter(null);
          MH.actions['new-task']();
        },
        kw: t.desc
      }));

      (MH.settingsSections || []).filter((s) => s.id).forEach((s) => out.push({
        group: '设置', icon: MH.icon(s.icon), title: s.title, sub: '设置', href: '#/settings/' + s.id, kw: s.kw || ''
      }));

      out.forEach((x) => {
        x._titleLow = String(x.title || '').toLowerCase();
        x._hay = (x.title + ' ' + (x.sub || '') + ' ' + (x.kw || '') + ' ' + (x.group || '')).toLowerCase();
      });
      return out;
    }

    function hl(text, tokens) {
      const s = String(text || '');
      if (!tokens || !tokens.length) return esc(s);
      const low = s.toLowerCase();
      const ranges = [];
      for (let t = 0; t < tokens.length; t++) {
        const tok = tokens[t];
        if (!tok) continue;
        let idx = 0, pos;
        while ((pos = low.indexOf(tok, idx)) !== -1) {
          ranges.push([pos, pos + tok.length]);
          idx = pos + tok.length;
        }
      }
      if (!ranges.length) return esc(s);
      ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
      const merged = [ranges[0]];
      for (let i = 1; i < ranges.length; i++) {
        const prev = merged[merged.length - 1], cur = ranges[i];
        if (cur[0] <= prev[1]) { if (cur[1] > prev[1]) prev[1] = cur[1]; }
        else merged.push(cur);
      }
      let out = '', cursor = 0;
      for (let i = 0; i < merged.length; i++) {
        const [a, b] = merged[i];
        if (a > cursor) out += esc(s.slice(cursor, a));
        out += '<mark class="pal-hl">' + esc(s.slice(a, b)) + '</mark>';
        cursor = b;
      }
      return out + esc(s.slice(cursor));
    }

    function hlRanges(text, rawRanges, fallbackTokens) {
      const s = String(text || '');
      if (!Array.isArray(rawRanges) || !rawRanges.length) return hl(s, fallbackTokens);
      const ranges = [];
      for (let i = 0; i < rawRanges.length; i++) {
        const r = rawRanges[i];
        const a = Array.isArray(r) ? r[0] : (r && typeof r.start === 'number' ? r.start : -1);
        const b = Array.isArray(r) ? r[1] : (r && typeof r.end === 'number' ? r.end : -1);
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        const start = Math.max(0, Math.min(s.length, Math.floor(a)));
        const end = Math.max(start, Math.min(s.length, Math.ceil(b)));
        if (end > start) ranges.push([start, end]);
      }
      if (!ranges.length) return hl(s, fallbackTokens);
      ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
      const merged = [ranges[0]];
      for (let i = 1; i < ranges.length; i++) {
        const prev = merged[merged.length - 1], cur = ranges[i];
        if (cur[0] <= prev[1]) { if (cur[1] > prev[1]) prev[1] = cur[1]; }
        else merged.push(cur);
      }
      let out = '', cursor = 0;
      for (let i = 0; i < merged.length; i++) {
        const [a, b] = merged[i];
        if (a > cursor) out += esc(s.slice(cursor, a));
        out += '<mark class="pal-hl">' + esc(s.slice(a, b)) + '</mark>';
        cursor = b;
      }
      return out + esc(s.slice(cursor));
    }
    function syncScrollFade(listEl) {
      if (!listEl) return;
      const more = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight > 6;
      listEl.classList.toggle('has-more-bottom', more);
    }
    function resetRemoteState() {
      remoteQuery = '';
      remoteHits = [];
      remoteTotal = 0;
      remoteTruncated = false;
      remoteUnavailable = 0;
      remoteError = '';
    }
    function updateStat(tokensCount, listLen, allLen) {
      if (!root) return;
      const stat = root.querySelector('[data-pal-stat]');
      if (!stat) return;
      if (remoteLoading) {
        stat.textContent = listLen ? '匹配 ' + listLen + ' 项 · 检索内容中…' : '正在检索对话内容…';
        return;
      }
      if (!tokensCount) {
        stat.textContent = '共 ' + allLen + ' 项可检索';
        return;
      }
      stat.textContent = '匹配 ' + listLen + ' 项' + (remoteTruncated ? ' · 部分结果' : '');
    }
    function cancelRemoteSearch() {
      if (searchTimer) { clearTimeout(searchTimer); searchTimer = 0; }
      if (searchAbort) { try { searchAbort.abort(); } catch (_) {} searchAbort = null; }
      searchSeq++;
      remoteLoading = false;
    }
    function scheduleRemoteSearch(trimmed) {
      if (!trimmed || trimmed.length < 2 || M.local || !MH.api || typeof MH.api.get !== 'function') {
        cancelRemoteSearch();
        resetRemoteState();
        return;
      }
      if (trimmed === remoteQuery && !remoteLoading) return;
      cancelRemoteSearch();
      remoteQuery = trimmed;
      remoteHits = [];
      remoteTotal = 0;
      remoteTruncated = false;
      remoteUnavailable = 0;
      remoteError = '';
      const mySeq = searchSeq;
      searchTimer = setTimeout(() => {
        searchTimer = 0;
        if (!root || mySeq !== searchSeq) return;
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        searchAbort = ctrl;
        remoteLoading = true;
        updateStat(1, items.length, cachedAll ? cachedAll.length : 0);
        MH.api.get('/api/sessions/search?q=' + encodeURIComponent(trimmed) + '&limit=15', ctrl ? { signal: ctrl.signal, timeoutMs: 8000 } : { timeoutMs: 8000 })
          .then((res) => {
            if (!root || mySeq !== searchSeq) return;
            searchAbort = null;
            remoteLoading = false;
            remoteHits = Array.isArray(res && res.hits) ? res.hits : [];
            remoteTotal = Number.isFinite(res && res.total) ? res.total : remoteHits.length;
            remoteTruncated = Boolean(res && res.truncated === true);
            remoteUnavailable = Number.isFinite(res && res.unavailableCount) && res.unavailableCount > 0 ? res.unavailableCount : 0;
            remoteError = '';
            const inp = root.querySelector('.pal-input');
            if (inp && inp.value.trim() === trimmed) render(inp.value, { fromRemote: true });
          })
          .catch((err) => {
            if (!root || mySeq !== searchSeq) return;
            searchAbort = null;
            remoteLoading = false;
            remoteHits = [];
            remoteTotal = 0;
            remoteTruncated = false;
            remoteUnavailable = 0;
            remoteError = err && err.status === 503 ? (err.message || '会话正文暂时无法读取') : '';
            const inp = root.querySelector('.pal-input');
            if (remoteError && inp && inp.value.trim() === trimmed) {
              render(inp.value, { fromRemote: true });
              return;
            }
            const curTokens = inp ? inp.value.trim().split(/\s+/).filter(Boolean).length : 0;
            updateStat(curTokens, items.length, cachedAll ? cachedAll.length : 0);
          });
      }, 220);
    }
    function remoteNoticeHtml(trimmed) {
      if (!trimmed || remoteQuery !== trimmed) return '';
      if (remoteError) {
        return '<div class="pal-trunc-note is-err" role="status" data-pal-search-error="1">' +
          MH.icon('alert-circle', 'ic-xs') +
          '<span>' + esc(remoteError) + '</span></div>';
      }
      if (!remoteTruncated && !remoteUnavailable) return '';
      let msg = remoteTruncated
        ? '搜索结果已截断，仅展示部分匹配'
        : '部分历史会话暂未计入检索';
      if (remoteUnavailable > 0) msg += '（' + remoteUnavailable + ' 个会话正文暂无法读取）';
      msg += '，请输入更精确的关键词缩小范围。';
      return '<div class="pal-trunc-note" role="status" data-pal-truncated="' + (remoteTruncated ? '1' : '0') + '">' +
        MH.icon('info', 'ic-xs') +
        '<span>' + esc(msg) + '</span></div>';
    }
    function remoteHitItems(tokens) {
      if (!remoteHits.length) return [];
      const out = [];
      for (let i = 0; i < remoteHits.length; i++) {
        const hit = remoteHits[i];
        if (!hit || !hit.sessionId) continue;
        const sess = typeof M.session === 'function' ? M.session(hit.sessionId) : null;
        if (sess && sess.panelSideChatOf) continue;
        const engine = hit.engine || (sess && M.sessionEngine(sess)) || 'codex';
        const title = hit.title || (sess && sess.title) || '新任务';
        const roleTag = hit.role === 'user' ? '<span class="pal-hit-role">提问</span>'
          : (hit.role === 'agent' || hit.role === 'assistant') ? '<span class="pal-hit-role">回复</span>'
          : hit.role ? '<span class="pal-hit-role">消息</span>' : '';
        const snippet = typeof hit.snippet === 'string' ? hit.snippet : '';
        const subHtml = snippet ? roleTag + hlRanges(snippet, hit.matchRanges, tokens) : '';
        const spObj = sess && sess.spaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(sess.spaceId) : null;
        const meta = [spObj ? '团队 · ' + spObj.name : '', hit.project ? M.projectLabel(hit.project) : '', hit.updatedAt ? MH.ago(hit.updatedAt) : ''].filter(Boolean).join(' · ');
        const href = '#/task/' + encodeURIComponent(hit.sessionId);
        const mid = typeof hit.messageId === 'string' && hit.messageId ? hit.messageId : '';
        out.push({
          group: '对话内容',
          icon: MH.tile(engine, 20),
          title,
          subHtml,
          kindLabel: meta || '对话内容',
          href,
          sessionId: hit.sessionId,
          messageId: mid,
          run: mid ? (newTab) => {
            if (typeof MH.gotoMessage === 'function') MH.gotoMessage(hit.sessionId, mid, { newTab });
            else MH.go(href, { newTab });
          } : null,
          _key: 'hit:' + hit.sessionId + ':' + (mid || i)
        });
      }
      return out;
    }

    function render(rawQ, opts) {
      const fromRemote = Boolean(opts && opts.fromRemote);
      const trimmed = String(rawQ || '').trim();
      const q = trimmed.toLowerCase();
      const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
      const all = cachedAll || (cachedAll = sourceItems());
      if (!fromRemote) scheduleRemoteSearch(trimmed);
      let list;
      if (!tokens.length) {
        list = all.filter((x) => x.group === '快捷操作')
          .concat(all.filter((x) => x.group === '最近对话').slice(0, 6))
          .concat(all.filter((x) => x.group === '页面导航'))
          .concat(all.filter((x) => x.group === '提示词').slice(0, 4))
          .concat(all.filter((x) => x.group === '定时任务').slice(0, 3));
      } else {
        const scored = [];
        for (let i = 0; i < all.length; i++) {
          const x = all[i];
          let ok = true;
          for (let j = 0; j < tokens.length; j++) {
            if (!x._hay.includes(tokens[j])) { ok = false; break; }
          }
          if (!ok) continue;
          const rank = x._titleLow.startsWith(q) ? 0
            : x._titleLow.includes(q) ? 1
              : tokens.every((t) => x._titleLow.includes(t)) ? 2 : 3;
          scored.push({ x, rank, gOrder: GROUP_ORDER.indexOf(x.group) });
        }
        const hits = remoteQuery === trimmed ? remoteHitItems(tokens) : [];
        for (let i = 0; i < hits.length; i++) {
          scored.push({ x: hits[i], rank: i, gOrder: GROUP_ORDER.indexOf('对话内容') });
        }
        scored.sort((a, b) => (a.gOrder - b.gOrder) || (a.rank - b.rank));
        list = scored.slice(0, 48).map((s) => s.x);
      }
      const prevActiveItem = fromRemote && items[active] ? items[active] : null;
      items = list;
      active = 0;
      if (prevActiveItem) {
        const kept = list.indexOf(prevActiveItem);
        if (kept >= 0) active = kept;
      }

      const groupCounts = new Map();
      for (let i = 0; i < list.length; i++) {
        const g = list[i].group;
        groupCounts.set(g, (groupCounts.get(g) || 0) + 1);
      }
      const noticeHtml = tokens.length ? remoteNoticeHtml(trimmed) : '';
      let noticeInserted = false;
      let html = '', group = '';
      list.forEach((x, i) => {
        const g = x.group;
        if (g !== group) {
          group = g;
          const cnt = groupCounts.get(g);
          const countText = g === '对话内容'
            ? (remoteTruncated ? (cnt + '+') : (remoteTotal > cnt ? (cnt + '/' + remoteTotal) : String(cnt)))
            : String(cnt);
          html += '<div class="pal-group"><span>' + esc(g) + '</span><span class="pal-group-count tnum">' + esc(countText) + '</span></div>';
          if (g === '对话内容' && noticeHtml) {
            html += noticeHtml;
            noticeInserted = true;
          }
        }
        const subContent = x.subHtml ? x.subHtml : (x.sub ? hl(x.sub, tokens) : '');
        html += '<div class="pal-item' + (i === active ? ' is-active' : '') + '" role="option" id="pal-' + i + '" data-i="' + i + '" aria-selected="' + (i === active) + '">' +
          '<span class="pal-ic">' + x.icon + '</span><span class="pal-main"><span class="pal-title">' + hl(x.title, tokens) + '</span>' +
          (subContent ? '<span class="pal-sub">' + subContent + '</span>' : '') + '</span>' +
          (x.kbd ? '<span class="pal-kbd">' + MH.kbd(x.kbd) + '</span>' : '<span class="pal-kind">' + esc(x.kindLabel || x.group) + '</span>') + '</div>';
      });
      if (noticeHtml && !noticeInserted && list.length) {
        html += '<div class="pal-group"><span>对话内容</span><span class="pal-group-count tnum">' + (remoteTruncated ? '0+' : '0') + '</span></div>' + noticeHtml;
      }
      const emptyHtml = (noticeHtml && !list.length ? noticeHtml : '') +
        '<div class="mh-empty is-compact menu-empty pal-empty">' +
        '<div class="mh-empty-ic" aria-hidden="true">' + MH.icon('search') + '</div>' +
        '<div class="mh-empty-title">没有找到「' + esc(trimmed) + '」相关的内容</div>' +
        '<div class="mh-empty-desc">试试更短的关键词、拼音缩写，或按 Esc 清除搜索。</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-secondary btn-sm" type="button" data-pal-clear>清除搜索</button></div></div>';
      const listEl = root.querySelector('.pal-list');
      listEl.innerHTML = html || emptyHtml;
      root.querySelector('.pal-input').setAttribute('aria-activedescendant', list.length ? 'pal-' + active : '');
      const clearBtn = root.querySelector('[data-pal-clear].pal-clear');
      if (clearBtn) clearBtn.hidden = !rawQ;
      updateStat(tokens.length, list.length, all.length);
      requestAnimationFrame(() => syncScrollFade(listEl));
    }
    function setActive(i, scrollInto) {
      if (!root || !items.length) return;
      const next = (i + items.length) % items.length;
      if (next === active && root.querySelector('#pal-' + active + '.is-active')) return;
      const prevEl = root.querySelector('#pal-' + active);
      if (prevEl) { prevEl.classList.remove('is-active'); prevEl.setAttribute('aria-selected', 'false'); }
      active = next;
      const nextEl = root.querySelector('#pal-' + active);
      if (nextEl) {
        nextEl.classList.add('is-active');
        nextEl.setAttribute('aria-selected', 'true');
        if (scrollInto !== false) nextEl.scrollIntoView({ block: 'nearest' });
      }
      root.querySelector('.pal-input').setAttribute('aria-activedescendant', 'pal-' + active);
    }
    function run(i, newTab) {
      const x = items[i];
      if (!x) return;
      close();
      if (x.run) x.run(newTab); else if (x.href) MH.go(x.href, { newTab });
    }
    function open() {
      if (root) { root.querySelector('.pal-input').focus(); return; }
      if (!M.ready) return;
      MH.menu.close(true);
      if (MH.notify && typeof MH.notify.close === 'function') MH.notify.close(true);
      cancelRemoteSearch();
      resetRemoteState();
      cachedAll = sourceItems();
      prevFocus = document.activeElement;
      root = document.createElement('div');
      root.className = 'palette-layer';
      root.innerHTML = '<div class="pal-backdrop" data-pal-close></div>' +
        '<div class="palette" role="dialog" aria-modal="true" aria-label="搜索与命令">' +
        '<div class="pal-head">' + MH.icon('search') +
        '<input class="pal-input" type="text" role="combobox" aria-expanded="true" aria-controls="pal-list" placeholder="搜索对话内容、页面、提示词、定时任务或输入命令…" autocomplete="off" spellcheck="false">' +
        '<button type="button" class="icon-btn icon-btn-xs pal-clear" data-pal-clear aria-label="清除搜索" hidden>' + MH.icon('x', 'ic-sm') + '</button>' +
        '<span class="pal-kbd">' + MH.kbd(['Esc']) + '</span></div>' +
        '<div class="pal-list" id="pal-list" role="listbox"></div>' +
        '<div class="pal-foot"><span>' + MH.kbd(['↑', '↓']) + ' 选择</span><span>' + MH.kbd(['↵']) + ' 打开</span><span>' + MH.kbd(['Esc']) + ' 关闭</span><span class="pal-foot-right tnum" data-pal-stat></span></div></div>';
      document.body.appendChild(root);
      if (MH.desktopOverlay && typeof MH.desktopOverlay.push === 'function') {
        MH.desktopOverlay.push('palette', {
          backdropEl: root.querySelector('.pal-backdrop'),
          scrim: 'rgba(15, 18, 26, 0.24)',
        });
      }
      const input = root.querySelector('.pal-input');
      const listEl = root.querySelector('.pal-list');
      listEl.addEventListener('scroll', () => syncScrollFade(listEl), { passive: true });
      render('');
      input.focus();
      input.addEventListener('input', () => render(input.value));
      input.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1, true); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1, true); }
        else if (e.key === 'Enter') { e.preventDefault(); run(active, e.ctrlKey || e.metaKey); }
        else if (e.key === 'Escape') {
          e.preventDefault();
          if (input.value) { input.value = ''; render(''); }
          else close();
        }
      });
      root.addEventListener('mousemove', (e) => {
        const it = e.target.closest('.pal-item');
        if (it && +it.dataset.i !== active) setActive(+it.dataset.i, false);
      });
      root.addEventListener('click', (e) => {
        if (e.target.closest('[data-pal-close]')) return close();
        if (e.target.closest('[data-pal-clear]')) {
          input.value = '';
          render('');
          input.focus();
          return;
        }
        const it = e.target.closest('.pal-item');
        if (it) run(+it.dataset.i, e.ctrlKey || e.metaKey);
      });
    }
    function close() {
      if (!root) return;
      if (MH.desktopOverlay && typeof MH.desktopOverlay.pop === 'function') {
        MH.desktopOverlay.pop('palette');
      }
      cancelRemoteSearch();
      resetRemoteState();
      const r = root;
      root = null;
      cachedAll = null;
      const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
      if (reduced) {
        r.remove();
      } else {
        r.classList.add('is-leaving');
        r.style.pointerEvents = 'none';
        setTimeout(() => { if (r.isConnected) r.remove(); }, 180);
      }
      if (prevFocus && prevFocus.focus && document.contains(prevFocus)) prevFocus.focus({ preventScroll: true });
    }
    return { open, close, isOpen: () => !!root };
  })();

  /* ================= 全局动作 ================= */
  const A = MH.actions;

  /* 窄窗（≤960）侧栏是盖在主舞台上的浮层：默认收起，开关不写入偏好；换页、点外面、Esc 自动收起，变宽后恢复原来的偏好 */
  const narrow = window.matchMedia('(max-width: 960px)');
  const phone = window.matchMedia('(max-width: 600px)');
  let lastFocus = document.activeElement;
  document.addEventListener('focusin', (e) => { lastFocus = e.target; });
  const sidebarOpen = () => document.documentElement.dataset.sidebar !== 'hidden';
  // 收起的侧栏宽度为 0 但仍在文档里：设为 inert，Tab 不会走进看不见的按钮
  let backdropTimer = 0;
  const syncInert = () => {
    const open = sidebarOpen(), overlay = narrow.matches && open;
    const sb = MH.$('#sidebar'), rail = MH.$('#rail'), backdrop = MH.$('.nav-backdrop');
    // Capture focus before inert/display changes can move it to body during resize.
    // CSS can hide the phone rail before matchMedia fires; Chrome then reports body.
    const active = document.activeElement === document.body ? lastFocus : document.activeElement;
    const mustRestore = (!open && sb?.contains(active)) || (phone.matches && !open && rail?.contains(active)) || (!overlay && active === backdrop);
    if (sb) sb.inert = !open;
    if (rail) rail.inert = phone.matches && !open;
    if (backdrop) {
      clearTimeout(backdropTimer); backdropTimer = 0;
      if (overlay) {
        backdrop.hidden = false;
        backdrop.classList.remove('is-leaving');
        backdrop.classList.add('is-open');
      } else if (!backdrop.hidden) {
        const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
        backdrop.classList.remove('is-open');
        if (reduced) {
          backdrop.classList.remove('is-leaving');
          backdrop.hidden = true;
        } else {
          backdrop.classList.add('is-leaving');
          backdropTimer = setTimeout(() => {
            backdropTimer = 0;
            backdrop.hidden = true;
            backdrop.classList.remove('is-leaving');
          }, 175);
        }
      }
    }
    const toggle = MH.$('[data-action="toggle-sidebar"]');
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(open)); toggle.setAttribute('aria-label', open ? '关闭导航' : '显示导航');
      if (mustRestore) toggle.focus({ preventScroll: true });
    }
  };
  function setSidebar(v, persist) {
    if (persist) { MH.state.sidebar = v; MH.save(); }
    if (document.documentElement.dataset.sidebar === v) { syncInert(); return; }
    document.documentElement.dataset.sidebar = v;
    syncInert();
    MH.hideTip();
    MH.emit('sidebar', v);
  }
  /* 2026-11-19：模块页与设置页均为独立整页，自动收起对话侧栏，同时保留左侧主导航模块栏；
     对话（首页 / 任务 / 团队空间）才按用户偏好显示侧栏。只改当前显示，不改写偏好。 */
  const CHAT_PAGES = new Set(['home', 'task', 'spaces', 'demo']);
  const pageKind = (name) => !name || CHAT_PAGES.has(name) ? 'chat' : 'full';
  MH.pageKind = pageKind;
  const wantedSidebar = () => {
    if (narrow.matches) return 'hidden';
    const kind = pageKind(MH.state.route && MH.state.route.name);
    if (kind === 'full') return 'hidden';
    return MH.state.sidebar === 'hidden' ? 'hidden' : 'open';
  };
  function applyPage() {
    const rName = (MH.state.route && MH.state.route.name) || 'home';
    const kind = pageKind(rName);
    if (document.documentElement.dataset.route !== rName) document.documentElement.dataset.route = rName;
    if (document.documentElement.dataset.page !== kind) document.documentElement.dataset.page = kind;
    if (!narrow.matches) setSidebar(wantedSidebar(), false);
  }
  MH.applySidebar = () => {
    const rName = (MH.state.route && MH.state.route.name) || 'home';
    document.documentElement.dataset.route = rName;
    document.documentElement.dataset.page = pageKind(rName);
    document.documentElement.dataset.sidebar = wantedSidebar();
    syncInert();
  };
  MH.on('route', applyPage);
  function closeOverlaySidebar() {
    if (!narrow.matches || !sidebarOpen()) return;
    const sb = MH.$('#sidebar');
    const hadFocus = (sb && sb.contains(document.activeElement)) || MH.$('#rail')?.contains(document.activeElement) || document.activeElement?.matches('.nav-backdrop');
    setSidebar('hidden', false);
    if (hadFocus) { const b = MH.$('[data-action="toggle-sidebar"]'); if (b) b.focus({ preventScroll: true }); }
  }
  narrow.addEventListener('change', () => setSidebar(wantedSidebar(), false));
  phone.addEventListener('change', syncInert);
  MH.on('route', closeOverlaySidebar);
  document.addEventListener('pointerdown', (e) => {
    if (!narrow.matches || !sidebarOpen()) return;
    const t = e.target;
    if (t.closest && t.closest('#stage, #panel-slot, #tabs, .chrome-right')) closeOverlaySidebar();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && narrow.matches && sidebarOpen() && !MH.menu.isOpen() && !MH.palette.isOpen() && !document.querySelector('.modal')) {
      const nodes = [...document.querySelectorAll('[data-action="toggle-sidebar"], #rail a[href], #rail button, #sidebar a[href], #sidebar button, #sidebar [tabindex="0"]')].filter((el) => !el.disabled && !el.closest('[inert]') && el.getClientRects().length);
      const i = nodes.indexOf(document.activeElement);
      if (nodes.length && (i < 0 || (e.shiftKey && i === 0) || (!e.shiftKey && i === nodes.length - 1))) {
        e.preventDefault(); nodes[e.shiftKey ? nodes.length - 1 : 0].focus();
      }
    }
    if (e.key !== 'Escape' || e.defaultPrevented || !narrow.matches || !sidebarOpen()) return;
    if (MH.menu.isOpen() || MH.palette.isOpen() || (MH.notify && MH.notify.isOpen()) || document.querySelector('.modal')) return;
    e.preventDefault();
    closeOverlaySidebar();
  });

  A['toggle-sidebar'] = function () {
    if (narrow.matches && sidebarOpen()) { closeOverlaySidebar(); return; }
    // 只有对话页的开关记入偏好；独立整页 / 设置页上临时展开或收起，换页后恢复
    setSidebar(sidebarOpen() ? 'hidden' : 'open', !narrow.matches && pageKind(MH.state.route && MH.state.route.name) === 'chat');
    if (narrow.matches && sidebarOpen()) {
      const first = MH.$('#sidebar button:not(:disabled), #sidebar a[href]');
      if (first) first.focus({ preventScroll: true });
    }
  };
  A['close-navigation'] = closeOverlaySidebar;
  A['tab-back'] = () => MH.tabs.back();
  A['tab-forward'] = () => MH.tabs.forward();
  A['open-palette'] = () => MH.palette.open();
  /** 新任务：已有空白新任务页就切过去，否则开新标签页 */
  A['new-task'] = function () {
    const c = MH.tabs.current();
    const r = c ? MH.parseHash(c.hash) : null;
    if (r && r.name === 'home') MH.tabs.activate(c.id); else MH.tabs.open('#/home');
    setTimeout(() => { MH.emit('compose:focus'); }, 60);
  };
  A['go-settings'] = () => MH.go('#/settings/general');
  A['settings-back'] = function () {
    if (MH.tabs.exitUtil && MH.tabs.exitUtil()) return;
    const c = MH.tabs.current();
    if (c && c.back.length) MH.tabs.back(); else MH.go('#/home', { replace: true });
  };
  A['toggle-archived'] = function (el) {
    const hadFocus = document.activeElement === el;
    MH.state.projOpen = MH.state.projOpen || {};
    const key = (el && el.dataset && el.dataset.key) || '__archived';
    const open = el.getAttribute('aria-expanded') !== 'true';
    MH.state.projOpen[key] = open;
    MH.save();
    el.setAttribute('aria-expanded', String(open));
    const block = el.closest('.sb-project');
    if (block) block.dataset.open = String(open);
    MH.renderSidebar();
    if (hadFocus) MH.$('[data-action="toggle-archived"][data-key="' + CSS.escape(key) + '"]')?.focus({ preventScroll: true });
  };
  A['toggle-proj-section'] = function (el) {
    const hadFocus = document.activeElement === el;
    const open = el.getAttribute('aria-expanded') !== 'true';
    MH.state.projOpen = MH.state.projOpen || {};
    MH.state.projOpen.__section = open;
    MH.save();
    const sec = el.closest('.sb-projects');
    el.setAttribute('aria-expanded', String(open));
    if (sec) { sec.dataset.open = String(open); const c = sec.querySelector('.sb-collapse'); if (c) c.inert = !open; }
    MH.renderSidebar();
    if (hadFocus) MH.$('[data-action="toggle-proj-section"]')?.focus({ preventScroll: true });
  };
  A['toggle-space-cfg'] = function (el) {
    const hadFocus = document.activeElement === el;
    const open = el.getAttribute('aria-expanded') !== 'true';
    MH.state.projOpen = MH.state.projOpen || {};
    MH.state.projOpen.__spaceCfg = open;
    MH.save();
    const sec = el.closest('.sp-cur');
    el.setAttribute('aria-expanded', String(open));
    if (sec) { sec.dataset.open = String(open); const c = sec.querySelector('.sp-cur-collapse'); if (c) c.inert = !open; }
    MH.renderSidebar();
    if (hadFocus) MH.$('[data-action="toggle-space-cfg"]')?.focus({ preventScroll: true });
  };
  A['new-project-menu'] = function (el, e) {
    if (e) e.stopPropagation();
    MH.menu.open(el, { width: 200, align: 'start', gap: 4, label: '添加项目', className: 'mh-compact', items: [
      { id: 'pick', title: '选择文件夹…', icon: MH.icon('folder') },
      { id: 'path', title: '输入路径…', icon: MH.icon('pencil') }
    ], onSelect: (it) => {
      if (it.id === 'path') { A['new-project'](); return; }
      M.browseFolder().then((r) => {
        if (!r || !r.path) return;
        return M.createProject({ path: r.path }).then((proj) => {
          const key = M.normPath(proj.path || r.path);
          MH.state.projOpen = Object.assign(MH.state.projOpen || {}, { [key]: true, __section: true });
          MH.save(); MH.renderSidebar(); M.loadGit(proj.path || r.path);
          MH.toast('已添加项目 ' + (proj.label || MH.basename(r.path)), { icon: 'check-circle' });
        });
      }).catch((err) => MH.toast(err.message));
    } });
  };
  let nativeOpenToken = 0;
  MH.on('route', (r) => {
    nativeOpenToken++;
    if (r && r.name === 'task' && r.params && r.params.id) {
      const id = String(r.params.id);
      const cur = Array.isArray(MH.state.recentChatIds) ? MH.state.recentChatIds : [];
      if (cur[0] !== id) {
        MH.state.recentChatIds = [id].concat(cur.filter((x) => x !== id)).slice(0, 8);
        if (typeof MH.save === 'function') MH.save();
      }
    }
  });
  A['native-session-open'] = async function (el, event) {
    if (event) event.preventDefault();
    const id = el.dataset.nativeId; if (!id) return;
    const token = ++nativeOpenToken;
    const linked = el.dataset.session && M.session(el.dataset.session) ||
      M.nativeSessionLink(M.nativeSessions.find((row) => row.id === id));
    if (linked) {
      // Viewing reads the original source, including while a Huixin task is active.
      MH.go('#/task/' + encodeURIComponent(linked.id));
      M.selectNativeTranscript(linked.id, id).catch((err) => MH.toast(err.message || '原生历史读取失败'));
      return;
    }
    el.setAttribute('aria-busy', 'true');
    try {
      const s = await M.referenceNativeSession(id);
      if (token === nativeOpenToken) MH.go('#/task/' + encodeURIComponent(s.id));
    } catch (err) { if (token === nativeOpenToken) MH.toast('本机会话读取失败，请重试'); }
    finally { if (el.isConnected) el.removeAttribute('aria-busy'); }
  };
  A['native-sessions-refresh'] = () => M.loadNativeSessions({ force: true }).catch(() => MH.toast('本机会话读取失败，请重试'));
  A['native-sessions-more'] = () => M.loadNativeSessions({ more: true }).catch(() => MH.toast('本机会话读取失败，请重试'));

  MH.toggleSessionPin = function (s, forcePinned) {
    if (!s) return Promise.resolve();
    const prev = !!s.pinned;
    const next = typeof forcePinned === 'boolean' ? forcePinned : !prev;
    if (prev === next) return Promise.resolve(s);
    s.pinned = next;
    if (justPinnedTimer) { clearTimeout(justPinnedTimer); justPinnedTimer = null; }
    justPinnedId = next ? s.id : null;
    if (justPinnedId) justPinnedTimer = setTimeout(() => { justPinnedId = null; justPinnedTimer = null; MH.renderSidebar(); }, 1500);
    MH.renderSidebar();
    MH.emit('sessions');
    const title = (s.title && s.title !== '新会话' ? s.title : '对话').slice(0, 22);
    MH.toast(next ? '已置顶「' + title + '」' : '已取消置顶', next
      ? { icon: 'pin', action: { label: '撤销', run: () => MH.toggleSessionPin(s, false) } }
      : { icon: 'check-circle' });
    return M.patchSession(s.id, { pinned: next }).catch((err) => {
      s.pinned = prev;
      justPinnedId = null;
      MH.renderSidebar();
      MH.emit('sessions');
      MH.toast((err && err.message) || '置顶操作失败');
    });
  };
  A['session-pin'] = function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const s = M.session(el.dataset.id); if (!s) return;
    MH.toggleSessionPin(s);
  };
  A['session-unarchive'] = function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const s = M.session(el.dataset.id); if (!s) return;
    MH.archiveSession(s, false);
  };
  A['native-session-pin'] = async function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const host = el.closest && el.closest('[data-native-id]');
    const id = el.dataset.pinNative || el.dataset.nativeId || (host && host.dataset.nativeId);
    if (!id) return;
    const row = (M.nativeSessions || []).find((x) => x.id === id);
    const linked = row ? M.nativeSessionLink(row) : null;
    if (linked) { MH.toggleSessionPin(linked); return; }
    el.setAttribute('aria-busy', 'true');
    try {
      const s = await M.referenceNativeSession(id);
      if (s) MH.toggleSessionPin(s, true);
    } catch (err) {
      MH.toast((err && err.message) || '本机会话置顶失败');
    } finally {
      if (el.isConnected) el.removeAttribute('aria-busy');
    }
  };
  A['toggle-notify'] = function (el, e) {
    if (e) e.stopPropagation();
    MH.notify.toggle(el);
  };
  A['notify-open'] = function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const sid = el && el.dataset && el.dataset.session;
    if (sid) openNotificationSession(sid);
  };
  A['notify-dismiss'] = function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const sid = el && el.dataset && el.dataset.session;
    if (sid) MH.notify.dismiss(sid);
  };
  async function resumeInterruptedTaskAction(el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const taskId = el && el.dataset && el.dataset.task;
    const sid = el && el.dataset && el.dataset.session;
    if (!taskId || resumingTaskIds.has(taskId) || typeof M.resumeTask !== 'function') return;
    resumingTaskIds.add(taskId);
    if (MH.notify && MH.notify.isOpen()) MH.notify.render();
    try {
      await M.resumeTask(taskId);
      locallyResumedTaskIds.add(taskId);
      if (typeof M.kick === 'function') M.kick();
      const s = sid && typeof M.session === 'function' ? M.session(sid) : null;
      const label = (s && s.title && s.title !== '新会话') ? '「' + s.title + '」' : '任务';
      MH.toast('已继续' + label, { icon: 'check-circle', duration: 2400 });
    } catch (err) {
      MH.toast((err && err.message) || '暂时无法继续该任务', { icon: 'alert-circle', duration: 3600 });
    } finally {
      resumingTaskIds.delete(taskId);
      renderRestartRecoverBar();
      MH.renderSidebar();
      MH.renderRail();
      if (MH.notify && MH.notify.isOpen()) MH.notify.render();
    }
  }
  A['resume-interrupted-task'] = resumeInterruptedTaskAction;
  A['notify-resume'] = resumeInterruptedTaskAction;
  A['resume-all-interrupted'] = async function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (bulkResumeState.running || typeof M.resumeTask !== 'function') return;
    const state = collectRestartRecoveryState();
    const list = state.bulkSafe;
    if (!list.length) { renderRestartRecoverBar(); return; }
    bulkResumeState.running = true;
    bulkResumeState.done = 0;
    bulkResumeState.total = list.length;
    let okCount = 0;
    for (let i = 0; i < list.length; i++) {
      const taskId = list[i].task.id;
      bulkResumeState.done = i + 1;
      try {
        await M.resumeTask(taskId);
        locallyResumedTaskIds.add(taskId);
        okCount++;
      } catch (_) {}
    }
    bulkResumeState.running = false;
    bulkResumeState.done = 0;
    bulkResumeState.total = 0;
    if (typeof M.kick === 'function') M.kick();
    renderRestartRecoverBar();
    MH.renderSidebar();
    MH.renderRail();
    if (MH.notify && MH.notify.isOpen()) MH.notify.render();
    if (okCount > 0) {
      MH.toast('已继续 ' + okCount + ' 个任务', { icon: 'check-circle', duration: 2800 });
    }
  };
  A['open-notify-action'] = function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const bell = MH.$('#sidebar .sb-notify-btn');
    const anchorBtn = bell && bell.offsetParent !== null ? bell : el;
    MH.notify.open(anchorBtn, { tab: 'action' });
  };
  A['dismiss-restart-recover'] = function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    renderRestartRecoverBar();
  };
  A['notify-mark-all-read'] = function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    MH.notify.markAllRead();
  };
  A['toggle-sidebar-messages'] = function (el) {
    MH.notify.toggle(el);
  };
  A['exit-sidebar-messages'] = function () {
    if (MH.state.sidebarView !== 'projects') {
      MH.state.sidebarView = 'projects';
      showMoreMessages = false;
      MH.save();
      MH.renderSidebar();
    }
  };
  A['toggle-messages-more'] = function () {
    showMoreMessages = !showMoreMessages;
    MH.renderSidebar();
  };
  A['toggle-project'] = function (el, e) {
    if (e && e.target.closest('.proj-add, .proj-more')) return;
    const key = el.dataset.key;
    const open = el.getAttribute('aria-expanded') === 'true';
    MH.state.projOpen = MH.state.projOpen || {};
    MH.state.projOpen[key] = !open;
    MH.save();
    const block = el.closest('.sb-project');
    block.dataset.open = String(!open);
    el.setAttribute('aria-expanded', String(!open));
    const g = M.sidebarProjectGroups().find((x) => x.key === key);
    el.querySelector('.meta').innerHTML = open && g ? groupSummary(g.sessions) : '';
    MH.renderSidebar();
  };
  A['space-more'] = function (el) { showAll[el.dataset.key] = (showAll[el.dataset.key] || 12) + 12; MH.renderSidebar(); };
  A['project-more'] = function (el) {
    const key = el.dataset.key, g = M.sidebarProjectGroups().find((x) => x.key === key);
    showAll[key] = (showAll[key] || ROW_LIMIT) + ROW_LIMIT;
    if (g && g.nativeKey) {
      const page = M.nativeSessionPages[g.nativeKey];
      if (!page || !page.loaded || page.cursor) M.loadNativeSessionGroup(g.nativeKey, { more: !!(page && page.loaded) }).catch(() => {});
    }
    MH.renderSidebar();
  };
  A['project-native-refresh'] = function (el) {
    const key = el.dataset.key, g = M.sidebarProjectGroups().find((x) => x.key === key);
    if (!g || !g.nativeKey) return;
    showAll[key] = ROW_LIMIT;
    M.loadNativeSessionGroup(g.nativeKey, { force: true }).catch(() => {});
    MH.renderSidebar();
  };
  A['toggle-proj-group-mode'] = function (el, e) {
    if (e) e.stopPropagation();
    MH.state.projGroupByAgent = MH.state.projGroupByAgent === false;
    MH.save();
    MH.renderSidebar();
  };
  A['toggle-proj-agent'] = function (el, e) {
    if (e) e.stopPropagation();
    const key = el.dataset.key, engine = el.dataset.engine;
    if (!key || !engine) return;
    const open = el.getAttribute('aria-expanded') === 'true';
    const agKey = '__ag:' + key + ':' + engine;
    MH.state.projOpen = MH.state.projOpen || {};
    MH.state.projOpen[agKey] = !open;
    MH.save();
    if (!open) {
      const g = M.sidebarProjectGroups().find((x) => x.key === key);
      if (g && g.nativeKey && typeof M.loadNativeSessionGroupEngine === 'function') {
        M.loadNativeSessionGroupEngine(g.nativeKey, engine).catch(() => {});
      }
    }
    MH.renderSidebar();
  };
  A['project-agent-more'] = function (el, e) {
    if (e) e.stopPropagation();
    const key = el.dataset.key, engine = el.dataset.engine;
    if (!key || !engine) return;
    const agKey = '__ag:' + key + ':' + engine;
    showAll[agKey] = (showAll[agKey] || ROW_LIMIT) + ROW_LIMIT;
    const g = M.sidebarProjectGroups().find((x) => x.key === key);
    if (g && g.nativeKey && typeof M.loadNativeSessionGroupEngine === 'function') {
      const ck = g.nativeKey + ':' + engine;
      const page = M.nativeSessionEnginePages && M.nativeSessionEnginePages[ck];
      if (!page || !page.loaded || page.cursor) M.loadNativeSessionGroupEngine(g.nativeKey, engine, { more: !!(page && page.loaded) }).catch(() => {});
    }
    MH.renderSidebar();
  };
  A['new-task-in'] = function (el, e) {
    e.stopPropagation();
    MH.state.compose.project = el.dataset.path;
    MH.save();
    A['new-task']();
    setTimeout(() => MH.emit('compose:project', el.dataset.path), 40);
  };
  A['island-go'] = function (el) {
    MH.island.close();
    const id = el.dataset.id;
    if (id && M.session(id)) MH.go('#/task/' + id);
  };
  A['toggle-theme'] = function () { MH.setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); };
  A['set-theme'] = function (el) { MH.setTheme(el.dataset.value); };
  A['app-restart-update'] = function () {
    if (M.appUpdate && M.appUpdate.restarting) return;
    if (M.appUpdate && !M.appUpdate.available && typeof M.isLegacyDesktopShell === 'function' && M.isLegacyDesktopShell() && typeof M.upgradeDesktopShell === 'function') {
      M.appUpdate = Object.assign({}, M.appUpdate, { restarting: true });
      MH.emit('app-update', M.appUpdate);
      M.upgradeDesktopShell().catch((err) => {
        M.appUpdate = Object.assign({}, M.appUpdate, { restarting: false });
        MH.emit('app-update', M.appUpdate);
        MH.toast((err && err.message) || '切换新版桌面窗口失败');
      });
      return;
    }
    const collectClientTasks = () => (M.tasks || [])
      .filter((t) => t && ['running', 'starting', 'stopping'].includes(t.status))
      .map((t) => {
        const s = M.session(t.sessionId);
        return { taskId: t.id, sessionId: t.sessionId, engine: t.engine || (t.input && t.input.engine) || (s && s.engine) || null, title: (s && s.title) || '进行中的任务' };
      });
    const run = (opts) => M.restartApp(opts).catch((err) => {
      const payload = (err && (err.body || err.data)) || {};
      const isTasksRunning = !(opts && opts.force) && err && err.status === 409 && (payload.error === 'tasks_running' || err.code === 'tasks_running');
      if (isTasksRunning) {
        const list = Array.isArray(payload.tasks) && payload.tasks.length ? payload.tasks : collectClientTasks();
        const queuedCount = Number(payload.queuedCount) || (M.tasks || []).filter((t) => t && t.status === 'queued').length;
        const summary = list.slice(0, 3).map((t) => (t.title || '进行中的任务') + (t.engine ? '（' + MH.engineName(t.engine) + '）' : '')).join('、')
          + (list.length > 3 ? ' 等 ' + list.length + ' 个任务' : '');
        const desc = (summary ? '正在运行：' + summary + '。' : (payload.message || '当前有任务正在运行。'))
          + (queuedCount > 0 ? '另有 ' + queuedCount + ' 个排队任务。' : '')
          + '重启会先安全结束当前任务进程、拉起新版本服务并刷新界面。';
        const fallbackIds = [...new Set([
          ...list.map((t) => t.taskId).filter(Boolean),
          ...(M.tasks || []).filter((t) => t && t.status === 'queued' && t.id).map((t) => t.id),
        ])];
        MH.modal({
          title: '有任务正在运行，要结束并更新重启吗？',
          desc,
          width: 450,
          body: '<label class="mh-restart-resume"><input type="checkbox" checked data-restart-resume><span>重启后自动继续可恢复的任务</span></label>',
          foot: '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
            '<button class="btn btn-primary" type="button" data-ok>结束并重启</button>',
          onMount: (dlg, close) => {
            const box = dlg.querySelector('[data-restart-resume]');
            const confirmRestart = () => {
              const resumeAfterRestart = Boolean(box && box.checked);
              close();
              run({ force: true, resumeAfterRestart, fallbackTaskIds: fallbackIds });
            };
            dlg.querySelector('[data-ok]').addEventListener('click', confirmRestart);
            dlg.addEventListener('keydown', (ev) => {
              if (ev.key === 'Enter' && !ev.isComposing && !ev.target.closest('button')) { ev.preventDefault(); confirmRestart(); }
            });
          },
        });
        return;
      }
      const msg = (payload && payload.message) || (err && err.message) || '更新重启失败';
      MH.toast(msg);
    });
    // 只有排队任务时服务可直接接受，首次请求也要带上默认恢复意愿。
    run({ force: false, resumeAfterRestart: true });
  };

  /* ---------- 任务（会话）菜单 ---------- */
  /* ---------- 任务菜单（侧栏任务行的「⋯」和右键），参照 ChatGPT：图标在左、快捷键在右，带子菜单 ---------- */
  const chev = () => MH.icon('chevron-right', 'mi-chev');
  function copyText(text, done) {
    const ok = () => MH.toast(done, { icon: 'check-circle' });
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(ok).catch(() => MH.toast('复制失败，浏览器没有给剪贴板权限'));
    else MH.toast('复制失败，浏览器不支持剪贴板');
  }
  function exportSessionMarkdown(s) {
    if (!s || !s.id) return;
    const a = document.createElement('a');
    a.href = '/api/sessions/' + encodeURIComponent(s.id) + '/export?format=md';
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  function formatTurnTimestamp(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function turnSpeakerInfo(m, s) {
    if (!m || m.role === 'user') return { name: '用户', roleLabel: '用户', isUser: true, color: '', engine: '' };
    const snap = m.memberSnapshot && typeof m.memberSnapshot === 'object' ? m.memberSnapshot : null;
    const space = s && s.spaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(s.spaceId) : null;
    const member = !snap && space && m.memberId && typeof MH.spaces.member === 'function' ? MH.spaces.member(space, m.memberId) : null;
    const engId = m.engine || (snap && snap.engine) || (member && member.engine) || (s && s.engine) || '';
    const engName = engId && typeof MH.engineName === 'function' ? MH.engineName(engId) : (engId || '智能体');
    const memName = (snap && snap.name) || (member && member.name) || '';
    const color = (snap && snap.color) || (member && member.color) || '';
    if (memName) {
      const showEng = engName && memName.trim().toLowerCase() !== engName.trim().toLowerCase();
      return { name: memName, roleLabel: showEng ? memName + '（' + engName + '）' : memName, isUser: false, color, engine: engId };
    }
    return { name: engName, roleLabel: engName, isUser: false, color: '', engine: engId };
  }
  function turnBodyText(m) {
    if (!m) return '';
    const ex = m.execution && typeof m.execution === 'object' ? m.execution : null;
    const raw = (ex && typeof ex.finalText === 'string' && ex.finalText.trim())
      || (typeof m.finalText === 'string' && m.finalText.trim())
      || (typeof m.text === 'string' && m.text.trim())
      || (ex && typeof ex.partialText === 'string' && ex.partialText.trim())
      || '';
    return String(raw || '').trim();
  }
  function buildSessionMarkdown(s) {
    const sess = s || {};
    const title = String(sess.title || '新任务').trim() || '新任务';
    const space = sess.spaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(sess.spaceId) : null;
    const lines = ['# ' + title, ''];
    const meta = [];
    if (sess.project) meta.push('- **项目**：`' + sess.project + '`');
    if (space && space.name) meta.push('- **团队空间**：' + space.name);
    if (sess.engine && typeof MH.engineName === 'function') meta.push('- **智能体**：' + MH.engineName(sess.engine));
    if (sess.createdAt) {
      const ct = formatTurnTimestamp(sess.createdAt);
      if (ct) meta.push('- **创建时间**：' + ct);
    }
    if (meta.length) lines.push(...meta, '');
    const msgs = Array.isArray(sess.messages) ? sess.messages.filter((m) => m && (m.role === 'user' || m.role === 'agent')) : [];
    if (msgs.length) {
      lines.push('---', '');
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        const sp = turnSpeakerInfo(m, sess);
        const ts = formatTurnTimestamp(m.finishedAt || m.createdAt);
        lines.push('### ' + sp.roleLabel + (ts ? ' · ' + ts : ''), '');
        const body = turnBodyText(m);
        if (body) lines.push(body, '');
        const atts = Array.isArray(m.attachments) ? m.attachments.filter(Boolean) : [];
        if (atts.length) {
          const names = atts.map((a) => (typeof a === 'string' ? a : (a.name || a.path || a.id || '附件'))).filter(Boolean);
          if (names.length) lines.push('> 附件：' + names.join('、'), '');
        }
        if (!body && !atts.length) {
          lines.push(m.error ? '> ' + String(m.error).trim() : '> （无正文内容）', '');
        }
      }
    }
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }
  function copySessionMarkdown(s) {
    if (!s || !s.id) return;
    const live = (typeof M.session === 'function' ? M.session(s.id) : null) || s;
    const needsHydrate = !!(live && (live._summary === true || live._tailWindow === true || !Array.isArray(live.messages)));
    if (!needsHydrate || typeof M.hydrateSession !== 'function') {
      copyText(buildSessionMarkdown(live || s), '已复制完整对话（Markdown）');
      return;
    }
    Promise.resolve(M.hydrateSession(s.id, { full: true })).then(
      (full) => copyText(buildSessionMarkdown(full || (typeof M.session === 'function' ? M.session(s.id) : null) || s), '已复制完整对话（Markdown）'),
      () => copyText(buildSessionMarkdown((typeof M.session === 'function' ? M.session(s.id) : null) || s), '已复制完整对话（Markdown）')
    );
  }
  async function runForkSession(s, messageId) {
    if (!s || !s.id) return null;
    if (typeof M.forkSession !== 'function') { MH.toast('当前版本暂不支持分叉对话'); return null; }
    try {
      const forked = await M.forkSession(s.id, messageId ? { messageId } : {});
      if (!forked || !forked.id) { MH.toast('分叉失败：未返回新对话'); return null; }
      if (typeof MH.renderSidebar === 'function') MH.renderSidebar();
      MH.toast('已分叉为新对话', { icon: 'check-circle' });
      if (typeof MH.go === 'function') MH.go('#/task/' + forked.id);
      return forked;
    } catch (err) {
      MH.toast((err && err.message) || '分叉对话失败');
      return null;
    }
  }
  function ensureForkPickerStyle() {
    if (typeof document === 'undefined' || !document.head || document.getElementById('mh-fork-picker-css')) return;
    const st = document.createElement('style');
    st.id = 'mh-fork-picker-css';
    st.textContent =
      '.mh-fork-list{display:flex;flex-direction:column;gap:6px;max-height:min(58vh,420px);overflow-y:auto;padding:2px 2px 4px;}' +
      '.mh-fork-row{display:flex;flex-direction:column;gap:5px;width:100%;padding:10px 12px;border:0;border-radius:10px;text-align:left;cursor:pointer;background:var(--bg-sunken,var(--fill-hover));color:var(--text-1);box-shadow:inset 0 0 0 1px var(--line);transition:background-color 120ms ease,box-shadow 120ms ease;}' +
      '.mh-fork-row:hover:not(:disabled),.mh-fork-row.is-active:not(:disabled){background:var(--fill-hover);box-shadow:inset 0 0 0 1px var(--accent,var(--line-strong));}' +
      '.mh-fork-row:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent,var(--line-strong)),0 0 0 3px color-mix(in srgb,var(--accent,#3b82f6) 16%,transparent);}' +
      '.mh-fork-row:disabled{opacity:.55;cursor:wait;}' +
      '.mh-fork-meta{display:flex;align-items:center;gap:8px;min-width:0;font-size:var(--fs-xs,12px);}' +
      '.mh-fork-badge{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 7px;border-radius:999px;font-size:11px;font-weight:560;background:var(--bg-raised);color:var(--text-1);box-shadow:inset 0 0 0 1px var(--line);flex-shrink:0;}' +
      '.mh-fork-badge.is-user{background:var(--accent-soft,var(--fill-selected));color:var(--accent-text,var(--accent));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent,#3b82f6) 24%,transparent);}' +
      '.mh-fork-dot{width:6px;height:6px;border-radius:50%;flex-shrink:0;}' +
      '.mh-fork-time{color:var(--text-3);font-variant-numeric:tabular-nums;white-space:nowrap;}' +
      '.mh-fork-count{margin-left:auto;color:var(--text-4);font-size:11px;white-space:nowrap;}' +
      '.mh-fork-preview{font-size:var(--fs-sm,13px);line-height:1.48;color:var(--text-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;}' +
      '.mh-fork-empty{padding:24px 12px;text-align:center;color:var(--text-3);font-size:var(--fs-sm,13px);}';
    document.head.appendChild(st);
  }
  function openForkPickerModal(s) {
    if (!s || !s.id) return;
    ensureForkPickerStyle();
    MH.modal({
      title: '从某条回复分叉',
      desc: (s.title || '新任务') + ' · 选择分叉节点，将保留该节点及之前的对话历史',
      width: 560,
      body: '<div class="mh-fork-list" data-fork-list role="listbox" aria-label="选择分叉消息"><div class="mh-fork-empty" role="status">正在读取完整对话…</div></div>',
      foot: '<span class="field-hint" style="margin-right:auto">点击任意消息或按 Enter 立即分叉</span><button class="btn btn-secondary" type="button" data-close>取消</button>',
      onMount: async (dlg, close) => {
        const listEl = dlg.querySelector('[data-fork-list]');
        let full = (typeof M.session === 'function' ? M.session(s.id) : null) || s;
        const needsHydrate = !!(full && (full._summary === true || full._tailWindow === true || !Array.isArray(full.messages)));
        if (needsHydrate && typeof M.hydrateSession === 'function') {
          try { full = (await M.hydrateSession(s.id, { full: true })) || full; }
          catch (err) {
            if (!dlg.isConnected) return;
            listEl.innerHTML = '<div class="mh-fork-empty" role="alert">' + esc((err && err.message) || '读取对话内容失败') + '</div>';
            return;
          }
        }
        if (!dlg.isConnected) return;
        const turns = (Array.isArray(full && full.messages) ? full.messages : []).filter((m) => m && m.id && (m.role === 'user' || m.role === 'agent'));
        if (!turns.length) {
          listEl.innerHTML = '<div class="mh-fork-empty">当前对话还没有消息可分叉</div>';
          return;
        }
        listEl.innerHTML = turns.map((m, idx) => {
          const sp = turnSpeakerInfo(m, full);
          const rawText = turnBodyText(m);
          const atts = Array.isArray(m.attachments) ? m.attachments.length : 0;
          const preview = rawText
            ? rawText.replace(/\s+/g, ' ').slice(0, 220)
            : (atts ? '（附带 ' + atts + ' 个附件）' : (m.error ? String(m.error).slice(0, 140) : '（无正文内容）'));
          const ts = formatTurnTimestamp(m.finishedAt || m.createdAt);
          const dot = !sp.isUser && sp.color ? '<span class="mh-fork-dot" style="background:' + esc(sp.color) + '" aria-hidden="true"></span>' : '';
          return '<button type="button" class="mh-fork-row" role="option" data-fork-mid="' + esc(m.id) + '" data-fork-idx="' + idx + '">' +
            '<div class="mh-fork-meta">' +
              '<span class="mh-fork-badge' + (sp.isUser ? ' is-user' : '') + '">' + dot + esc(sp.name) + '</span>' +
              (ts ? '<span class="mh-fork-time">' + esc(ts) + '</span>' : '') +
              '<span class="mh-fork-count">保留前 ' + (idx + 1) + ' 条</span>' +
            '</div>' +
            '<div class="mh-fork-preview">' + esc(preview) + '</div>' +
          '</button>';
        }).join('');
        const rows = Array.from(listEl.querySelectorAll('.mh-fork-row'));
        let activeIdx = Math.max(0, rows.length - 1);
        for (let i = turns.length - 1; i >= 0; i--) {
          if (turns[i].role === 'agent') { activeIdx = i; break; }
        }
        let busy = false;
        const setActive = (idx, focusRow) => {
          if (!rows.length) return;
          activeIdx = (idx + rows.length) % rows.length;
          rows.forEach((r, i) => {
            const on = i === activeIdx;
            r.classList.toggle('is-active', on);
            r.setAttribute('aria-selected', on ? 'true' : 'false');
          });
          const cur = rows[activeIdx];
          if (cur && typeof cur.scrollIntoView === 'function') cur.scrollIntoView({ block: 'nearest' });
          if (focusRow && cur && typeof cur.focus === 'function') cur.focus({ preventScroll: true });
        };
        const submitFork = async (mid) => {
          if (busy || !mid) return;
          busy = true;
          rows.forEach((r) => { r.disabled = true; });
          const forked = await runForkSession(full, mid);
          if (forked && forked.id) { close(); return; }
          busy = false;
          if (dlg.isConnected) {
            rows.forEach((r) => { r.disabled = false; });
            setActive(activeIdx, true);
          }
        };
        listEl.addEventListener('click', (e) => {
          const btn = e.target.closest && e.target.closest('.mh-fork-row[data-fork-mid]');
          if (!btn || btn.disabled) return;
          submitFork(btn.dataset.forkMid);
        });
        listEl.addEventListener('mousemove', (e) => {
          const btn = e.target.closest && e.target.closest('.mh-fork-row[data-fork-idx]');
          if (!btn || busy) return;
          const idx = Number(btn.dataset.forkIdx);
          if (Number.isInteger(idx) && idx !== activeIdx) setActive(idx, false);
        });
        dlg.addEventListener('keydown', (e) => {
          if (busy || e.isComposing) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setActive(activeIdx + 1, true); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(activeIdx - 1, true); }
          else if (e.key === 'Enter' && !e.target.closest('[data-close]')) {
            e.preventDefault();
            const cur = rows[activeIdx];
            if (cur && cur.dataset.forkMid) submitFork(cur.dataset.forkMid);
          }
        });
        setActive(activeIdx, true);
      }
    });
  }
  function toggleUnread(s) {
    if (!s || !s.id) return;
    const nextUnread = !M.isUnread(s);
    const run = typeof M.setSessionUnread === 'function'
      ? M.setSessionUnread(s.id, nextUnread)
      : Promise.resolve(nextUnread ? (s.unread = true) : (typeof M.markSeen === 'function' && M.markSeen(s.id, { force: true })));
    Promise.resolve(run).then(() => {
      if (typeof MH.renderSidebar === 'function') MH.renderSidebar();
      MH.toast(nextUnread ? '已标记为未读' : '已标记为已读', { icon: 'check-circle' });
    }, (err) => {
      MH.toast((err && err.message) || '更新已读状态失败');
    });
  }
  MH.sessionMenu = (anchor, s, opts) => sessionMenu(anchor, s, opts);
  async function sessionMenu(anchor, s, opts) {
    let runtime, runtimeError = '';
    try { runtime = (await M.loadRuntimes()).find((r) => r.sessionId === s.id); }
    catch (error) { runtimeError = error.message; }
    if (anchor.isConnected === false) return;
    const incompleteCleanup = (M.runtimeWarnings || []).some((warning) => warning.sessionId === s.id && warning.code === 'PROCESS_TREE_UNOBSERVED');
    const currentRuntimeLabel = runtime ? ({ idle: '空闲', running: '运行中', waiting_user: '等待用户操作', release_failed: '释放失败' }[runtime.state] || runtime.state) : '';
    const runtimeLabel = runtimeError ? '环境状态读取失败' : incompleteCleanup ? (currentRuntimeLabel ? currentRuntimeLabel + ' · 上次释放：' : '') + '主进程已退出，子进程覆盖未确认' : currentRuntimeLabel || '现在没有后台进程';
    const taskUrl = location.origin + location.pathname + '#/task/' + s.id;
    const msgCount = s._summary === true
      ? (typeof s._messageCount === 'number' ? s._messageCount : null)
      : (Array.isArray(s.messages) ? s.messages.length : 0);
    const canFork = msgCount === null ? true : msgCount > 0;
    const forkEmptyTip = '当前对话还没有消息可分叉';
    const subs = {
      copy: [
        { id: 'c-id', title: '复制会话 ID', icon: MH.icon('hash'), disabled: !s.id, tip: s.id || '当前会话缺少 ID', run: () => copyText(s.id, '已复制会话 ID：' + s.id) },
        { id: 'c-title', title: '复制标题', icon: MH.icon('copy'), run: () => copyText(s.title || '新任务', '已复制标题') },
        { id: 'c-link', title: '复制任务链接', icon: MH.icon('link'), run: () => copyText(taskUrl, '已复制任务链接') },
        { id: 'c-path', title: '复制项目路径', icon: MH.icon('folder'), disabled: !s.project, tip: s.project ? '' : '这个任务没有关联项目', run: () => copyText(s.project, '已复制项目路径') }
      ],
      share: [
        { id: 'sh-md', title: '复制完整对话（Markdown）', icon: MH.icon('copy'), run: () => copySessionMarkdown(s) },
        { id: 'sh-export', title: '导出为 Markdown 文件', icon: MH.icon('download'), run: () => exportSessionMarkdown(s) },
        { id: 'sh-link', title: '复制任务链接', icon: MH.icon('link'), run: () => copyText(taskUrl, '已复制任务链接') }
      ],
      fork: [
        { id: 'f-latest', title: '从最新回复分叉', icon: MH.icon('branch'), disabled: !canFork, tip: canFork ? '' : forkEmptyTip, run: () => runForkSession(s) },
        { id: 'f-pick', title: '从某条回复分叉…', icon: MH.icon('branch'), disabled: !canFork, tip: canFork ? '' : forkEmptyTip, run: () => openForkPickerModal(s) }
      ]
    };
    const thread = !!(opts && opts.variant === 'thread');
    const inPane = MH.split ? MH.split.paneOf('#/task/' + s.id) : 0;
    const splitItems = MH.split ? [{ id: 'split', title: '在右侧分屏打开', icon: MH.icon('sidebar') }].concat(inPane ? [{ id: 'unsplit', title: '关闭分屏', icon: MH.icon('x') }] : []) : [];
    const items = thread ? [
      { id: 'rename', title: '重命名', icon: MH.icon('pencil'), meta: '<span class="mi-short">Ctrl+Alt+R</span>' },
      { id: 'pin', title: s.pinned ? '取消置顶' : '置顶', icon: MH.icon('pin'), meta: '<span class="mi-short">Ctrl+Alt+P</span>' },
      { id: 'unread', title: M.isUnread(s) ? '标记为已读' : '标记为未读', icon: MH.icon('eye') },
      { type: 'sep' },
      { id: 'fork', title: '分叉', icon: MH.icon('branch'), meta: chev(), sub: 'fork' },
      { id: 'schedule', title: '添加定时任务…', icon: MH.icon('clock') },
      { type: 'sep' },
      { id: 'share', title: '分享', icon: MH.icon('arrow-up'), meta: chev(), sub: 'share' },
      { id: 'copy', title: '复制', icon: MH.icon('copy'), meta: chev(), sub: 'copy' },
      { type: 'sep' },
      { id: 'newwin', title: '在新窗口中打开', icon: MH.icon('external') }, ...splitItems
    ] : [
      { id: 'rename', title: '重命名', icon: MH.icon('pencil'), meta: '<span class="mi-short">Ctrl+Alt+R</span>' },
      { id: 'pin', title: s.pinned ? '取消置顶' : '置顶', icon: MH.icon('pin'), meta: '<span class="mi-short">Ctrl+Alt+P</span>' },
      { id: 'unread', title: M.isUnread(s) ? '标记为已读' : '标记为未读', icon: MH.icon('eye') },
      { type: 'sep' },
      { id: 'fork', title: '分叉', icon: MH.icon('branch'), meta: chev(), sub: 'fork' },
      { id: 'share', title: '分享', icon: MH.icon('arrow-up'), meta: chev(), sub: 'share' },
      { id: 'copy', title: '复制', icon: MH.icon('copy'), meta: chev(), sub: 'copy' },
      { type: 'sep' },
      { id: 'newwin', title: '在新窗口中打开', icon: MH.icon('external') }, ...splitItems,
      { type: 'sep' },
      s.archived
        ? { id: 'unarchive', title: '恢复到列表', icon: MH.icon('archive') }
        : { id: 'archive', title: '归档', icon: MH.icon('archive'), meta: '<span class="mi-short">Ctrl+Shift+A</span>' },
      { id: 'delete', title: '删除', icon: MH.icon('trash'), danger: true, disabled: !!s.busy, tip: s.busy ? '运行中的任务不能删除' : '' }
    ];
    items.push({ type: 'sep' },
      { id: 'session-attachments', title: '会话附件', icon: MH.icon('folder') },
      { id: 'export', title: '导出为 Markdown', icon: MH.icon('download') },
      { id: 'release-runtime', title: '释放后台进程', icon: MH.icon('power'), disabled: !runtime || !['idle', 'release_failed'].includes(runtime.state), desc: runtimeError || (incompleteCleanup ? runtimeLabel : runtime ? runtimeLabel + ' · 释放后下次发送会重新启动，聊天记录不受影响' : '现在没有后台进程') });
    let sub = null, subCloseTimer = 0;
    const cancelSubClose = () => { if (subCloseTimer) { clearTimeout(subCloseTimer); subCloseTimer = 0; } };
    const closeSub = (immediate) => {
      cancelSubClose();
      if (!sub) return;
      const cur = sub;
      sub = null;
      if (cur.parent) cur.parent.setAttribute('aria-expanded', 'false');
      const reduced = immediate === true || !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
      if (reduced || !cur.el.isConnected) { cur.el.remove(); return; }
      cur.el.classList.add('is-leaving');
      cur.el.style.pointerEvents = 'none';
      setTimeout(() => { if (cur.el.isConnected) cur.el.remove(); }, 175);
    };
    const scheduleSubClose = () => {
      cancelSubClose();
      if (!sub) return;
      subCloseTimer = setTimeout(() => { subCloseTimer = 0; closeSub(); }, 160);
    };
    function openSub(menuEl, itemEl, key, focus) {
      cancelSubClose();
      if (sub && sub.key === key) { if (focus) sub.focus(0); return; }
      closeSub();
      const list = subs[key];
      if (!Array.isArray(list) || !list.length) return;
      const el = document.createElement('div');
      el.className = 'menu mh-sub mh-compact'; el.setAttribute('role', 'menu');
      el.innerHTML = list.map((it, i) => '<div class="menu-item" role="menuitem" tabindex="-1" data-si="' + i + '"' + (it.disabled ? ' aria-disabled="true"' : '') + (it.tip ? ' data-tip="' + esc(it.tip) + '"' : '') + '>' + it.icon + '<span class="mi-main"><span class="mi-title">' + esc(it.title) + '</span></span></div>').join('');
      menuEl.style.overflow = 'visible';
      menuEl.appendChild(el);
      const mw = menuEl.offsetWidth, r = menuEl.getBoundingClientRect();
      const subW = el.offsetWidth;
      const right = r.right + subW + 8 < window.innerWidth;
      // 紧贴父菜单右边（放不下就翻到左边），顶部和这一项对齐，再整体收进视口 8px 以内
      let left = right ? mw - 2 : -subW + 2;
      if (r.left + left < 8) left = 8 - r.left;
      if (r.left + left + subW > window.innerWidth - 8) left = window.innerWidth - 8 - subW - r.left;
      el.style.left = left + 'px';
      let top = itemEl.offsetTop - 4;
      const over = r.top + top + el.offsetHeight - (window.innerHeight - 8);
      if (over > 0) top -= over;
      if (r.top + top < 8) top = 8 - r.top;
      el.style.top = top + 'px';
      const subH = el.offsetHeight || 80;
      const oy = Math.max(14, Math.min(Math.max(14, subH - 14), Math.round(itemEl.offsetTop + itemEl.offsetHeight / 2 - top)));
      el.dataset.side = right ? 'right' : 'left';
      el.style.setProperty('--origin', (right ? '0%' : '100%') + ' ' + oy + 'px');
      el.style.setProperty('--pop-x', right ? '-10px' : '10px');
      el.style.setProperty('--pop-y', '0px');
      itemEl.setAttribute('aria-expanded', 'true');
      const els = () => Array.from(el.querySelectorAll('.menu-item:not([aria-disabled="true"])'));
      let act = -1;
      const focusAt = (i) => { const a = els(); if (!a.length) return; act = (i + a.length) % a.length; a.forEach((x, j) => x.classList.toggle('is-active', j === act)); a[act].focus({ preventScroll: true }); };
      const run = (x) => { const it = list[+x.dataset.si]; if (!it || it.disabled) return; MH.menu.close(); it.run(); };
      el.addEventListener('mouseenter', cancelSubClose);
      el.addEventListener('click', (e) => { e.stopPropagation(); const x = e.target.closest('.menu-item'); if (x) run(x); });
      el.addEventListener('mousemove', (e) => { e.stopPropagation(); const x = e.target.closest('.menu-item:not([aria-disabled="true"])'); if (x) focusAt(els().indexOf(x)); });
      el.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'ArrowDown') { e.preventDefault(); focusAt(act + 1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); focusAt(act - 1); }
        else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); const a = els()[act]; if (a) run(a); }
        else if (e.key === 'ArrowLeft' || e.key === 'Escape') { e.preventDefault(); closeSub(); itemEl.focus({ preventScroll: true }); }
      });
      sub = { el, key, focus: focusAt, parent: itemEl };
      if (focus) focusAt(0);
    }
    MH.menu.open(anchor, { items, align: thread ? 'end' : 'start', gap: 4, width: 248, label: '任务操作', className: 'mh-task-menu mh-compact', expand: !(opts && opts.row),
      onOpen: (menuEl) => {
        menuEl.querySelectorAll('.menu-item').forEach((x) => {
          const it = items[+x.dataset.mi]; if (!it) return;
          if (it.tip) x.dataset.tip = it.tip;
          if (it.tip) x.dataset.tipSide = 'right';
          if (it.sub && !it.disabled) { x.dataset.sub = it.sub; x.setAttribute('aria-haspopup', 'menu'); x.setAttribute('aria-expanded', 'false'); }
        });
        let lastMoveX = -1, lastMoveY = -1;
        menuEl.addEventListener('mousemove', (e) => {
          if (e.clientX === lastMoveX && e.clientY === lastMoveY) return;
          lastMoveX = e.clientX; lastMoveY = e.clientY;
          if (e.target.closest('.mh-sub')) { cancelSubClose(); return; }
          const x = e.target.closest('.menu-item'); if (!x) return;
          if (x.dataset.sub) { cancelSubClose(); openSub(menuEl, x, x.dataset.sub, false); }
          else scheduleSubClose();
        });
        menuEl.addEventListener('keydown', (e) => {
          const x = e.target.closest && e.target.closest('.menu-item[data-sub]');
          if (x && e.key === 'ArrowRight') { e.preventDefault(); openSub(menuEl, x, x.dataset.sub, true); }
        });
      },
      onClose: closeSub,
      onSelect: (it, el) => {
        if (it.sub) { openSub(el.closest('.menu'), el, it.sub, true); return false; }
        if (it.id === 'split') MH.split.openRight('#/task/' + s.id);
        else if (it.id === 'unsplit') MH.split.closePane(inPane);
        else if (it.id === 'newwin') window.open(taskUrl, '_blank', 'noopener,width=1280,height=860');
        else if (it.id === 'pin') MH.toggleSessionPin(s);
        else if (it.id === 'unread') toggleUnread(s);
        else if (it.id === 'session-attachments') {
          MH.modal({ title: '会话附件', desc: s.title || s.id, body: '<div aria-live="polite" data-session-files>正在读取附件…</div>',
            onMount: async dialog => {
              const list = dialog.querySelector('[data-session-files]');
              try {
                const result = await MH.api.get('/api/sessions/' + encodeURIComponent(s.id) + '/attachments');
                if (!dialog.isConnected) return;
                if (result.sessionId !== s.id || !Array.isArray(result.items)) throw new Error('附件目录返回的会话不一致');
                const files = result.items.filter(item => /^a_[a-f0-9]{16}$/.test(item.id) && item.download === '/api/files/' + item.id);
                list.innerHTML = files.length ? '<ul>' + files.map(item => '<li><a href="' + esc(item.download) + '" download="' + esc(item.name) + '">' + esc(item.name) + '</a></li>').join('') + '</ul>' : '此会话还没有可下载的附件';
              } catch (error) { list.textContent = error.message || '附件读取失败'; }
            } });
        }
        else if (it.id === 'export') exportSessionMarkdown(s);
        else if (it.id === 'release-runtime') M.releaseRuntime(s.id).then((result) => MH.toast(result && (result.cleanupVerified === false || result.warning === 'PROCESS_TREE_UNOBSERVED') ? '主进程已退出，子进程覆盖未确认' : '运行环境已释放，聊天记录仍保留'), (error) => MH.toast(error.status === 409 ? '环境正在运行或等待交互，暂不能释放' : error.message));
        else if (it.id === 'schedule') {
          // 用这个任务预填：名称、项目、智能体、第一条消息，默认在同一个任务里继续
          const first = (s.messages || []).find((m) => m.role === 'user' && m.text);
          const last = (s.messages || []).slice().reverse().find((m) => m.role === 'agent' && m.engine);
          MH.schedulePrefill = { name: (s.title || '定时任务').slice(0, 40), project: s.project || '', kind: 'agent', engine: (last && last.engine) || s.engine || undefined, prompt: first ? String(first.text).slice(0, 4000) : '', sessionMode: 'reuse', sessionId: s.id };
          MH.go('#/schedules/new');
        }
        else if (it.id === 'rename') MH.renameSession(s);
        else if (it.id === 'archive') MH.archiveSession(s, true);
        else if (it.id === 'unarchive') MH.archiveSession(s, false);
        else if (it.id === 'delete') MH.deleteSession(s);
      } });
  }
  /* 全局与当前任务快捷键：切换消息视图 Ctrl+Alt+U、重命名 Ctrl+Alt+R、置顶 Ctrl+Alt+P、归档 Ctrl+Shift+A */
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.repeat) return;
    const k = e.code;
    if (e.altKey && !e.shiftKey && k === 'KeyU') { e.preventDefault(); MH.notify.toggle(); return; }
    const r = MH.state.route; if (!r || r.name !== 'task') return;
    const s = M.session(r.params.id); if (!s) return;
    if (e.altKey && !e.shiftKey && k === 'KeyR') { e.preventDefault(); MH.renameSession(s); }
    else if (e.altKey && !e.shiftKey && k === 'KeyP') { e.preventDefault(); MH.toggleSessionPin(s); }
    else if (e.shiftKey && !e.altKey && k === 'KeyU') { e.preventDefault(); toggleUnread(s); }
    else if (e.shiftKey && !e.altKey && k === 'KeyA') { e.preventDefault(); MH.archiveSession(s, !s.archived); }
  });
  /** 归档：从侧栏、看板里收起，记录都保留；提示里可以直接撤销 */
  MH.archiveSession = function (s, on) {
    if (on && s.busy) { MH.toast('任务还在执行，等它结束后再归档'); return; }
    M.patchSession(s.id, { archived: on, pinned: on ? false : s.pinned }).then(() => {
      MH.renderSidebar();
      MH.toast(on ? '已归档「' + (s.title || '新任务') + '」' : '已恢复到列表', on ? { icon: 'check-circle', action: { label: '撤销', run: () => MH.archiveSession(s, false) } } : { icon: 'check-circle' });
    }).catch((err) => MH.toast(err.message));
  };

  /* ---------- 项目菜单（侧栏项目行的「更多」和右键） ---------- */
  function projectMenu(anchor, g, opts) {
    const p = g.project;
    const finder = typeof window !== 'undefined' && window.mhDesktop?.platform === 'darwin';
    const def = !!(M.settings.defaultProject && M.nativeFolderPath(M.settings.defaultProject) === M.nativeFolderPath(g.path));
    const items = [
      { id: 'pin-project', title: g.pinned ? '取消置顶' : '置顶', icon: MH.icon('pin') },
      { id: 'rename', title: '编辑项目…', icon: MH.icon('pencil') },
      { id: 'section', title: '分区', icon: MH.icon('columns'), meta: MH.icon('chevron-right', 'mi-chev') },
      { id: 'reveal', title: finder ? '在 Finder 中打开' : '在资源管理器中打开', icon: MH.icon('folder') },
      { id: 'archive-chats', title: '归档聊天…', icon: MH.icon('archive') },
      { id: 'remove', title: '移除项目…', icon: MH.icon('trash'), danger: true },
      { type: 'sep' },
      { id: 'relocate', title: '重新关联文件夹…', icon: MH.icon('folder') },
      { id: 'archived-chats', title: '已归档聊天…', icon: MH.icon('history') },
      { id: 'new', title: '在这个项目里新建任务', icon: MH.icon('compose') },
      { id: 'default', title: def ? '取消默认项目' : '设为默认项目', icon: MH.icon('star') }
    ];
    if (p) items.push({ id: 'settings', title: '项目设置', icon: MH.icon('gear') });
    let sub = null;
    const closeSub = (immediate) => {
      if (!sub) return;
      const cur = sub;
      sub = null;
      cur.parent.setAttribute('aria-expanded', 'false');
      const reduced = immediate === true || !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
      if (reduced || !cur.el.isConnected) { cur.el.remove(); return; }
      cur.el.classList.add('is-leaving');
      cur.el.style.pointerEvents = 'none';
      setTimeout(() => { if (cur.el.isConnected) cur.el.remove(); }, 175);
    };
    const setSection = (value) => M.updateSidebarProject(g.path, { section: value }).catch((err) => MH.toast(err.message));
    const openSub = (menuEl, itemEl, focus) => {
      if (sub) { if (focus) sub.focus(0); return; }
      const sections = Array.from(new Set(M.projects.map((project) => project.section).filter(Boolean))).sort((a, b) => a.localeCompare(b, 'zh-CN'));
      const options = [{ label: '默认', value: null }, ...sections.map((value) => ({ label: value, value })), { label: '新建分区…', create: true }];
      const el = document.createElement('div'); el.className = 'menu mh-sub mh-compact'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', '项目分区');
      el.innerHTML = options.map((option, i) => '<div class="menu-item" role="menuitemradio" tabindex="-1" data-project-section="' + i + '" aria-checked="' + (!option.create && (g.section || null) === option.value) + '"><span class="mi-main"><span class="mi-title">' + esc(option.label) + '</span></span></div>').join('');
      menuEl.style.overflow = 'visible'; menuEl.appendChild(el);
      const r = menuEl.getBoundingClientRect();
      const right = r.right + el.offsetWidth + 8 < window.innerWidth;
      el.style.left = (right ? menuEl.offsetWidth - 2 : -el.offsetWidth + 2) + 'px';
      const top = Math.max(8 - r.top, Math.min(itemEl.offsetTop - 4, window.innerHeight - 8 - r.top - el.offsetHeight));
      el.style.top = top + 'px';
      const subH = el.offsetHeight || 80;
      const oy = Math.max(14, Math.min(Math.max(14, subH - 14), Math.round(itemEl.offsetTop + itemEl.offsetHeight / 2 - top)));
      el.dataset.side = right ? 'right' : 'left';
      el.style.setProperty('--origin', (right ? '0%' : '100%') + ' ' + oy + 'px');
      el.style.setProperty('--pop-x', right ? '-10px' : '10px');
      el.style.setProperty('--pop-y', '0px');
      itemEl.setAttribute('aria-expanded', 'true');
      const rows = Array.from(el.querySelectorAll('[data-project-section]')); let active = -1;
      const focusAt = (index) => { active = (index + rows.length) % rows.length; rows.forEach((row, i) => row.classList.toggle('is-active', i === active)); rows[active].focus({ preventScroll: true }); rows[active].scrollIntoView({ block: 'nearest' }); };
      const choose = (row) => { const option = options[Number(row.dataset.projectSection)]; MH.menu.close(); if (option.create) createProjectSection(g); else setSection(option.value); };
      el.addEventListener('click', (e) => { e.stopPropagation(); const row = e.target.closest('[data-project-section]'); if (row) choose(row); });
      el.addEventListener('mousemove', (e) => { e.stopPropagation(); const row = e.target.closest('[data-project-section]'); if (row) focusAt(rows.indexOf(row)); });
      el.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); focusAt(active + (e.key === 'ArrowDown' ? 1 : -1)); }
        else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (active >= 0) choose(rows[active]); }
        else if (e.key === 'ArrowLeft' || e.key === 'Escape') { e.preventDefault(); closeSub(); itemEl.focus({ preventScroll: true }); }
      });
      sub = { el, parent: itemEl, focus: focusAt }; if (focus) focusAt(0);
    };
    // 和任务菜单一致：贴在 ⋯ 下方、左边对齐按钮，向右展开盖住内容
    MH.menu.open(anchor, { items, align: 'start', gap: 4, width: 212, className: 'mh-task-menu mh-compact', label: '项目操作', expand: !(opts && opts.row),
      onOpen: (menuEl) => {
        const row = menuEl.querySelector('[data-mi="2"]'); row.setAttribute('aria-haspopup', 'menu'); row.setAttribute('aria-expanded', 'false');
        menuEl.addEventListener('mouseover', (e) => { if (e.target.closest('.mh-sub')) return; const item = e.target.closest('.menu-item'); if (item === row) openSub(menuEl, row, false); else closeSub(); });
        row.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') { e.preventDefault(); openSub(menuEl, row, true); } });
      }, onClose: closeSub, onSelect: (it, row) => {
      if (it.id === 'section') { openSub(row.closest('.menu'), row, true); return false; }
      if (it.id === 'new') A['new-task-in']({ dataset: { path: g.path } }, { stopPropagation() {} });
      else if (it.id === 'rename') renameProject(p, g);
      else if (it.id === 'relocate') {
        if (!p && !g.sessions.length) MH.toast('请先打开要接续的原生对话，再重新关联文件夹');
        else openProjectRelocation(g.path);
      }
      else if (it.id === 'pin-project') M.updateSidebarProject(g.path, { pinned: !g.pinned }).then(() => MH.toast(g.pinned ? '已取消项目置顶' : '已置顶项目「' + g.label + '」', { icon: g.pinned ? 'check-circle' : 'pin' })).catch((err) => MH.toast(err.message));
      else if (it.id === 'reveal') M.updateSidebarProject(g.path, {}).then((project) => M.revealProject(project.id)).then((result) => {
        if (!result || result.launchObserved !== true) throw new Error(finder ? 'Finder 启动未确认' : '资源管理器启动未确认');
        MH.toast(finder ? '已请求 Finder 打开' : '已请求资源管理器打开');
      }).catch((err) => MH.toast(err.message));
      else if (it.id === 'archive-chats') archiveProjectChats(g);
      else if (it.id === 'archived-chats') showArchivedProjectChats(g);
      else if (it.id === 'default') {
        const nextDefault = def ? null : g.path;
        M.patchSettings({ defaultProject: nextDefault }).then(() => {
          if (MH.state && MH.state.compose) {
            delete MH.state.compose.project;
            if (typeof MH.save === 'function') MH.save();
          }
          MH.emit('prefs:global-defaults', { field: 'defaultProject', value: nextDefault });
          MH.toast(def ? '已取消默认项目' : '已设为默认项目', { icon: 'check-circle' });
        }).catch((err) => MH.toast(err.message));
      }
      else if (it.id === 'settings') MH.go('#/settings/projects/' + p.id);
      else if (it.id === 'remove') archiveProject(g, def);
    } });
  }
  A['relocate-project'] = function (el) {
    const { sid, path } = el.dataset;
    if (!path || M.session(sid)?.project !== path) return;
    openProjectRelocation(path);
  };
  function openProjectRelocation(expectedPath) {
    MH.modal({
      title: '重新关联文件夹', width: 520,
      desc: '请选择同一个项目的新位置。使用原路径的所有彗心对话和草稿都会保留。下次发送时，智能体会根据文字摘要开启新上下文。文件不会移动，定时任务仍使用原路径。',
      body: '<div class="field"><div class="field-label">原文件夹</div><div class="mono" style="overflow-wrap:anywhere">' + esc(expectedPath) + '</div></div>' +
        '<div class="field"><label class="field-label" for="pr-location">新文件夹</label><div class="row gap-8">' +
        '<input class="input input-mono grow" id="pr-location" spellcheck="false" placeholder="选择或填写完整路径" autofocus>' +
        '<button class="btn btn-secondary" type="button" data-browse>' + MH.icon('folder', 'ic-sm') + '浏览…</button></div></div>' +
        '<div class="field-error" role="alert" hidden></div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-ok disabled>确认关联</button>',
      onMount(dlg, close) {
        const input = dlg.querySelector('#pr-location'), browse = dlg.querySelector('[data-browse]');
        const save = dlg.querySelector('[data-ok]'), error = dlg.querySelector('[role="alert"]');
        const busy = value => { input.disabled = browse.disabled = value; save.disabled = value || !input.value.trim(); };
        const fail = err => { error.textContent = err.message || '未能重新关联文件夹，请重试'; error.hidden = false; };
        input.addEventListener('input', () => { error.hidden = true; save.disabled = !input.value.trim(); });
        browse.addEventListener('click', async () => {
          if (browse.disabled) return;
          busy(true); error.hidden = true;
          try {
            const picked = await M.browseFolder({ title: '选择项目的新位置' });
            if (dlg.isConnected && picked?.path && !picked.cancelled) input.value = picked.path;
          } catch (err) { if (dlg.isConnected) fail(err); }
          finally { if (dlg.isConnected) { busy(false); input.focus(); } }
        });
        save.addEventListener('click', async () => {
          const next = input.value.trim();
          if (save.disabled || !next) return;
          busy(true); error.hidden = true; save.textContent = '正在关联…';
          try {
            const result = await M.relocateProject(expectedPath, next);
            close();
            if (result.status === 'unchanged') MH.toast('当前文件夹可用，关联未改变');
          }
          catch (err) {
            if (!dlg.isConnected) return MH.toast(err.message);
            busy(false); save.textContent = '确认关联'; fail(err);
          }
        });
      }
    });
  }
  MH.on('project:relocated', ({ expectedPath, project, sessionCount, scheduleCount, refreshError }) => {
    if (MH.state.projOpen) {
      const previous = M.normPath(expectedPath), next = M.normPath(project.path);
      MH.state.projOpen[next] = MH.state.projOpen[previous] ?? true;
      MH.save();
    }
    MH.renderSidebar();
    const linked = sessionCount ? '，已保留 ' + sessionCount + ' 个对话。下次发送将用摘要开启新上下文' : '';
    MH.toast(refreshError || ('已关联「' + (MH.basename(project.path) || project.path) + '」' + linked + (scheduleCount ? '。定时任务仍使用原路径' : '')), {
      icon: refreshError ? 'alert-circle' : 'check-circle',
      ...(scheduleCount ? { action: { label: '查看定时任务', run: () => MH.go('#/schedules') } } : {})
    });
  });
  function createProjectSection(g) {
    MH.modal({ title: '新建分区', width: 380,
      body: '<label class="field-label" for="sb-section-name">分区名称</label><input class="input" id="sb-section-name" maxlength="80" autofocus><div class="field-error" id="sb-section-error" role="alert" hidden></div>',
      foot: '<button class="btn btn-secondary" data-close>取消</button><button class="btn btn-primary" data-ok>保存</button>',
      onMount: (dlg, close) => {
        const input = dlg.querySelector('input'), button = dlg.querySelector('[data-ok]'), error = dlg.querySelector('[role="alert"]');
        const save = async () => { if (button.disabled) return; const name = input.value.trim(); if (!name || name.length > 80) { error.hidden = false; error.textContent = '请输入 1 至 80 个字符的分区名称'; return; } button.disabled = true;
          try { await M.updateSidebarProject(g.path, { section: name }); close(); } catch (err) { error.hidden = false; error.textContent = err.message; } finally { button.disabled = false; } };
        button.addEventListener('click', save); input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) save(); });
      }
    });
  }
  function renameProject(p, group) {
    const g = group || { path: p.path, label: p.label };
    MH.modal({
      title: '编辑项目', width: 440,
      body: '<label class="field-label" for="sb-prn">显示名称</label><input class="input" id="sb-prn" value="' + esc((p && p.label) || g.label || MH.basename(g.path)) + '" maxlength="80" aria-label="项目显示名称" autofocus spellcheck="false">' +
        '<label class="field-label" for="sb-prp">工作目录</label><input class="input" id="sb-prp" value="' + esc(g.path) + '" readonly aria-label="工作目录">' +
        '<div class="field-error" id="sb-pr-error" role="alert" hidden></div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-ok>保存</button>',
      onMount: (dlg, close) => {
        const input = dlg.querySelector('#sb-prn');
        const save = dlg.querySelector('[data-ok]'), error = dlg.querySelector('#sb-pr-error');
        let saving = false;
        input.select();
        const ok = async () => {
          if (saving) return;
          const v = input.value.trim().slice(0, 80);
          if (!v) { error.hidden = false; error.textContent = '请输入项目显示名称'; input.focus(); return; }
          saving = true; save.disabled = true; input.disabled = true; error.hidden = true;
          try { await M.saveSidebarProjectName(g.path, v); close(); }
          catch (err) { error.hidden = false; error.textContent = err.message || '保存失败，请重试'; }
          finally { saving = false; save.disabled = false; input.disabled = false; }
        };
        dlg.querySelector('[data-ok]').addEventListener('click', ok);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) ok(); });
      }
    });
  }
  function archiveProject(g, def) {
    const n = g.sessions.length;
    MH.confirm({
      title: '移除「' + (g.label || MH.basename(g.path)) + '」？', danger: true, ok: '移除',
      desc: '关联会话内容将移入回收站，可在清理前恢复；彻底删除或到期清理会删除记录和独占附件，项目源码文件夹保留。' + (def ? '同时取消此项目的默认设置。' : ''),
      onOk: () => {
        M.updateSidebarProject(g.path, {}).then((p) => M.trashProject(p.id)).then((result) => {
          MH.renderSidebar();
          const project = result.project || result;
          if (result.refreshError) MH.toast(result.refreshError);
          MH.toast('项目已移入回收站', { icon: 'check-circle', action: { label: '撤销', run: () => M.restoreTrashedProject(project.id).then(() => MH.renderSidebar()).catch((err) => MH.toast(err.message)) } });
        }).catch((err) => MH.toast(err.message));
      }
    });
  }
  function archiveProjectChats(g) {
    const origin = MH.state.route;
    MH.confirm({ title: '归档「' + g.label + '」的聊天？', ok: '归档聊天',
      desc: '归档这个文件夹中的彗心聊天和当前可读取的原生记录。原文件保留，不复制正文；运行中或等待交互时会拒绝本次归档。',
      onOk: () => M.updateSidebarProject(g.path, {}).then((p) => M.archiveProjectChats(p.id)).then((result) => {
        const counts = '彗心聊天 ' + result.mhArchivedCount + ' 条、原生聊天 ' + result.nativeArchivedCount + ' 条';
        if (MH.state.route !== origin) { MH.toast(counts + '已归档' + (result.partial ? '（仅覆盖已读取范围）' : '') + (result.refreshError ? '；' + result.refreshError : '')); return; }
        MH.modal({ title: '聊天已归档', width: 440,
          body: '<p>' + esc(counts) + '</p>' + (result.partial ? '<p class="field-note">仅归档已读取范围，部分原生记录未覆盖。</p>' : '') + (result.refreshError ? '<p class="field-error">' + esc(result.refreshError) + '</p>' : ''),
          foot: '<button class="btn btn-secondary" data-close>关闭</button><button class="btn btn-primary" data-view-archived>查看已归档聊天</button>',
          onMount: (dlg, close) => dlg.querySelector('[data-view-archived]').addEventListener('click', () => { close(); showArchivedProjectChats(g); }) });
      }).catch((err) => MH.toast(err.message))
    });
  }
  function showArchivedProjectChats(g) {
    const project = M.projectByPath(g.path) || g.project;
    if (!project) { MH.toast('这个项目还没有已归档聊天'); return; }
    MH.modal({ title: '已归档聊天 · ' + g.label, width: 540,
      body: '<div data-project-archives role="status">正在读取归档目录…</div><div class="field-error" data-archive-error role="alert" hidden></div>',
      foot: '<button class="btn btn-secondary" data-close>关闭</button><button class="btn btn-secondary" data-archive-more hidden>显示更多</button>',
      onMount: (dlg) => {
        const host = dlg.querySelector('[data-project-archives]'), error = dlg.querySelector('[data-archive-error]'), more = dlg.querySelector('[data-archive-more]');
        let items = [], cursor = null, loading = false, partial = false, restoring = false;
        const render = () => {
          host.innerHTML = (partial ? '<p class="field-note">仅显示已读取的归档范围。</p>' : '') + (items.length ? items.map((item, index) => {
            const record = item.kind === 'mh' ? item.session : item.native;
            return '<div class="sb-row"><span class="label">' + esc(record.title || '未命名对话') + '</span><span class="sub">' + esc(MH.engineName(record.engine || '')) + '</span><button class="btn btn-plain" data-restore-chat="' + index + '">恢复</button></div>';
          }).join('') : '<p class="field-note">没有已归档聊天。</p>');
          more.hidden = !cursor;
        };
        const load = async () => {
          if (loading) return; loading = true; more.disabled = true; error.hidden = true;
          try { const result = await M.archivedProjectChats(project.id, cursor); if (!dlg.isConnected) return; const entries = new Map(items.map((item) => [item.kind + ':' + (item.session || item.native).id, item])); (result.items || []).forEach((item) => entries.set(item.kind + ':' + (item.session || item.native).id, item)); items = Array.from(entries.values()); cursor = result.nextCursor || null; partial = partial || !!result.partial; more.textContent = '显示更多'; render(); }
          catch (err) { if (!dlg.isConnected) return; error.hidden = false; error.textContent = err.message; if (err.status === 409) { items = []; cursor = null; partial = false; host.textContent = '归档目录已变化，请重新读取。'; } else if (!items.length) host.textContent = '归档目录读取失败'; more.hidden = false; more.textContent = '重试'; }
          finally { loading = false; more.disabled = false; }
        };
        more.addEventListener('click', load);
        host.addEventListener('click', async (e) => {
          const button = e.target.closest('[data-restore-chat]'); if (!button || button.disabled || restoring) return;
          const item = items[Number(button.dataset.restoreChat)]; restoring = true; button.disabled = true; error.hidden = true;
          try { const result = await M.restoreProjectChat(project.id, item.kind === 'mh' ? { kind: 'mh', sessionId: item.session.id } : { kind: 'native', nativeId: item.native.id });
            if (!dlg.isConnected) return; items = items.filter((entry) => entry !== item); cursor = null; render(); await load(); if (result.refreshError) { error.hidden = false; error.textContent = result.refreshError; } }
          catch (err) { if (dlg.isConnected) { error.hidden = false; error.textContent = err.message; button.disabled = false; } }
          finally { restoring = false; }
        });
        load();
      }
    });
  }
  A['project-menu'] = function (el, e) {
    e.preventDefault();
    e.stopPropagation();
    const g = M.sidebarProjectGroups().find((x) => x.key === el.dataset.key);
    if (g && g.path) projectMenu(el, g);
  };
  A['session-menu'] = function (el, e) {
    e.preventDefault();
    e.stopPropagation();
    const s = M.session(el.dataset.id);
    if (s) sessionMenu(el, s);
  };
  document.addEventListener('contextmenu', (e) => {
    const space = e.target.closest('#rail [data-ctx-action="space-menu"], #sidebar .sp-team[data-ctx-action="space-menu"]');
    if (space) { A['space-menu'](space, e); return; }
    const proj = e.target.closest('#sidebar .sb-proj');
    if (proj) {
      const g = M.sidebarProjectGroups().find((x) => x.key === proj.dataset.key);
      if (!g || !g.path) return;
      e.preventDefault();
      const r = proj.getBoundingClientRect();
      const byKey = e.pointerType === '' || e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom || (!e.clientX && !e.clientY);
      const at = byKey ? proj : { getBoundingClientRect: () => ({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY, width: 0, height: 0 }), focus: (o) => proj.isConnected && proj.focus(o) };
      projectMenu(at, g, { row: byKey });
      return;
    }
    const row = e.target.closest('#sidebar [data-session]');
    if (!row) return;
    const s = M.session(row.dataset.session);
    if (!s) return;
    e.preventDefault();
    // 键盘（菜单键 / Shift+F10）唤出时坐标可能不在行内，这时贴着这一行弹出；关闭后焦点都回到这一行（和系统菜单一致）
    const r = row.getBoundingClientRect();
    const byKey = e.pointerType === '' || e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom || (!e.clientX && !e.clientY);
    const refocus = (o) => {
      const el = row.isConnected ? row : MH.$('#sidebar [data-session="' + CSS.escape(s.id) + '"]');
      if (el) el.focus(o);
    };
    const at = byKey ? row : { getBoundingClientRect: () => ({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY, width: 0, height: 0 }), focus: refocus };
    sessionMenu(at, s, { row: byKey });
  });
  // 侧栏悬停/按下预热会话正文：鼠标刚移上或按下就提前拉取摘要会话，点击打开秒出不转圈
  let hoverHydrateTimer = 0, hoverHydrateId = '';
  function prefetchSessionRow(id) {
    if (!id || typeof M.hydrateSession !== 'function') return;
    const s = M.session(id);
    if (s && s._summary === true) M.hydrateSession(id).catch(() => {});
  }
  document.addEventListener('pointerover', (e) => {
    const row = e.target && e.target.closest && e.target.closest('#sidebar [data-session]');
    if (!row || (e.relatedTarget && row.contains(e.relatedTarget))) return;
    const id = row.dataset.session;
    if (!id || id === hoverHydrateId) return;
    clearTimeout(hoverHydrateTimer);
    hoverHydrateId = id;
    hoverHydrateTimer = setTimeout(() => { hoverHydrateTimer = 0; prefetchSessionRow(id); }, 55);
  }, { passive: true });
  document.addEventListener('pointerdown', (e) => {
    const row = e.target && e.target.closest && e.target.closest('#sidebar [data-session]');
    if (row && row.dataset.session) prefetchSessionRow(row.dataset.session);
  }, { passive: true });
  A['rename-session'] = function (el) { const s = M.session(el.dataset.id); if (s) MH.renameSession(s); };

  MH.renameSession = function (s) {
    MH.modal({
      title: '重命名任务', width: 440,
      body: '<div class="field"><label class="field-label" for="rn-input">任务名称</label><input class="input" id="rn-input" value="' + esc(s.title || '') + '" maxlength="80" autofocus></div>' +
        '<div class="field-error" id="rn-error" role="alert" hidden></div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-ok>保存</button>',
      onMount: (dlg, close) => {
        const input = dlg.querySelector('#rn-input'), save = dlg.querySelector('[data-ok]'), errEl = dlg.querySelector('#rn-error');
        let saving = false;
        input.select();
        const fail = (msg) => { errEl.textContent = msg; errEl.hidden = false; input.setAttribute('aria-invalid', 'true'); input.focus(); };
        input.addEventListener('input', () => { errEl.hidden = true; input.removeAttribute('aria-invalid'); });
        const ok = async () => {
          if (saving) return;
          const v = input.value.trim();
          if (!v) return fail('请填写任务名称');
          if (v === (s.title || '').trim()) { close(); return; }
          saving = true; save.disabled = true; input.disabled = true; errEl.hidden = true;
          try {
            await M.patchSession(s.id, { title: v });
            close();
          } catch (err) {
            saving = false; save.disabled = false; input.disabled = false;
            fail(err?.message || '重命名失败，请稍后重试');
          }
        };
        save.addEventListener('click', ok);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ok(); } });
      }
    });
  };
  MH.deleteSession = function (s) {
    MH.confirm({
      title: '删除「' + (s.title || '新任务') + '」？', desc: '会永久删除关联的彗心、原生会话记录与独占附件，项目源码文件夹保留。此操作不能撤销；未确认完成时会保留重试记录。', ok: '彻底删除', danger: true,
      onOk: () => {
        M.deleteSession(s.id).then(() => {
          MH.toast('已删除任务', { icon: 'check-circle' });
          const r = MH.state.route;
          if (r.name === 'task' && r.params.id === s.id) MH.go('#/home', { replace: true });
          MH.tabs.prune();
        }).catch((err) => MH.toast(err.message));
      }
    });
  };

  /* ---------- 新建项目：系统文件夹选择器，或手动输入路径 ---------- */
  A['new-project'] = function () {
    const example = typeof window !== 'undefined' && window.mhDesktop?.platform === 'darwin' ? '/Users/me/Projects/my-app' : 'D:\\Project\\my-app';
    MH.modal({
      title: '新建项目', desc: '选择一个本地文件夹作为项目。智能体只会在这个文件夹里读写文件。', width: 520,
      body: '<div class="field"><label class="field-label" for="np-path">文件夹路径</label>' +
        '<div class="row gap-8"><input class="input input-mono grow" id="np-path" placeholder="' + example + '" autofocus spellcheck="false">' +
        '<button class="btn btn-secondary" type="button" data-browse>' + MH.icon('folder', 'ic-sm') + '浏览…</button></div></div>' +
        '<div class="field"><label class="field-label" for="np-name">显示名称 <span class="t-3">（可选）</span></label><input class="input" id="np-name" maxlength="80" placeholder="默认用文件夹名"></div>' +
        '<div class="field-error" role="alert" hidden></div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-ok>新建</button>',
      onMount: (dlg, close) => {
        const pathEl = dlg.querySelector('#np-path'), nameEl = dlg.querySelector('#np-name'), errEl = dlg.querySelector('.field-error'), saveBtn = dlg.querySelector('[data-ok]'), browseBtn = dlg.querySelector('[data-browse]');
        let saving = false;
        const fail = (msg, markPath) => {
          errEl.textContent = msg; errEl.hidden = false;
          if (markPath) { pathEl.setAttribute('aria-invalid', 'true'); pathEl.focus(); }
        };
        browseBtn.addEventListener('click', async () => {
          if (saving) return;
          browseBtn.disabled = true;
          try {
            const r = await M.browseFolder();
            if (r && r.path) { pathEl.value = r.path; pathEl.removeAttribute('aria-invalid'); errEl.hidden = true; nameEl.placeholder = MH.basename(r.path); }
          } catch (err) { fail(err.message); }
          browseBtn.disabled = saving;
        });
        pathEl.addEventListener('input', () => { errEl.hidden = true; pathEl.removeAttribute('aria-invalid'); nameEl.placeholder = pathEl.value.trim() ? MH.basename(pathEl.value.trim()) : '默认用文件夹名'; });
        nameEl.addEventListener('input', () => { errEl.hidden = true; });
        const ok = async () => {
          if (saving) return;
          const p = pathEl.value.trim();
          if (!p) return fail('请填写文件夹路径', true);
          saving = true; saveBtn.disabled = true; pathEl.disabled = true; nameEl.disabled = true; browseBtn.disabled = true; errEl.hidden = true;
          try {
            const proj = await M.createProject({ path: p, label: nameEl.value.trim() || undefined });
            const key = M.normPath(proj.path || p);
            MH.state.projOpen = MH.state.projOpen || {};
            MH.state.projOpen[key] = true;
            MH.state.compose.project = proj.path || p;
            MH.save();
            close();
            MH.renderSidebar();
            M.loadGit(proj.path || p);
            MH.toast('已新建项目 ' + (proj.label || MH.basename(p)), { icon: 'check-circle' });
            MH.emit('compose:project', proj.path || p);
          } catch (err) {
            saving = false; saveBtn.disabled = false; pathEl.disabled = false; nameEl.disabled = false; browseBtn.disabled = false;
            fail(err?.message || '新建项目失败，请检查路径后重试', true);
          }
        };
        saveBtn.addEventListener('click', ok);
        const onEnter = (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ok(); } };
        pathEl.addEventListener('keydown', onEnter);
        nameEl.addEventListener('keydown', onEnter);
      }
    });
  };

  /* ---------- 本机智能体菜单 ---------- */
  let agentsMenuState = null;
  function positionAgentsMenu(root, anchor) {
    if (typeof window === 'undefined' || !root || !root.style || !anchor || typeof anchor.getBoundingClientRect !== 'function') return;
    const pad = 8, gap = 8;
    const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    if (!vw || !vh) return;
    const a = anchor.getBoundingClientRect();
    if (!a || (!a.width && !a.height)) return;
    root.style.maxHeight = Math.max(180, vh - pad * 2) + 'px';
    const availRight = vw - a.right - gap - pad;
    const rightSide = availRight >= 260;
    root.style.width = (rightSide ? Math.min(340, availRight) : Math.min(340, Math.max(220, vw - pad * 2))) + 'px';
    const mw = root.offsetWidth || 340, mh = root.offsetHeight || 220;
    if (rightSide) {
      const left = Math.round(a.right + gap);
      const top = Math.round(Math.max(pad, Math.min(a.bottom - mh + 6, vh - mh - pad)));
      const anchorCy = a.top + a.height / 2;
      const oy = Math.round(Math.max(16, Math.min(anchorCy - top, Math.max(16, mh - 16))));
      root.style.left = left + 'px';
      root.style.top = top + 'px';
      if (root.dataset) root.dataset.side = 'right';
      if (typeof root.style.setProperty === 'function') {
        root.style.setProperty('--origin', '0% ' + oy + 'px');
        root.style.setProperty('--pop-x', '-12px');
        root.style.setProperty('--pop-y', '8px');
      }
    } else {
      const left = Math.round(Math.max(pad, Math.min(a.left, vw - mw - pad)));
      const top = Math.round(Math.max(pad, a.top - mh - gap));
      const ox = Math.round(Math.max(16, Math.min(a.left + a.width / 2 - left, Math.max(16, mw - 16))));
      root.style.left = left + 'px';
      root.style.top = top + 'px';
      if (root.dataset) root.dataset.side = 'top';
      if (typeof root.style.setProperty === 'function') {
        root.style.setProperty('--origin', ox + 'px 100%');
        root.style.setProperty('--pop-x', '0px');
        root.style.setProperty('--pop-y', '12px');
      }
    }
  }
  function agentUpdateBusy(id) {
    return !!(M.cliUpdateStates && M.cliUpdateStates[id] && M.cliUpdateStates[id].running) ||
      (M.tasks || []).some(task => ['queued', 'running', 'stopping'].includes(task.status) && ((task.input && (task.input.engine || task.input.engineId)) || task.engine || task.engineId) === id) ||
      (M.sessions || []).some(session => session.engine === id && session.busy);
  }
  function agentMenuItems() {
    const versions = M.cliVersions || {}, states = M.cliUpdateStates || {};
    const items = [{ type: 'label', title: '本机智能体' }];
    M.agents().forEach(a => {
      const r = a.versionInfo, u = states[a.id], rawOperation = r && r.operation != null ? r.operation : u && u.operation;
      const operation = rawOperation == null ? 'update' : ['install', 'update'].includes(rawOperation) ? rawOperation : null;
      const cleanupCleared = u && u.cleaned && u.operation === operation && (r && r.checkStale || versions.status === 'error' || versions.status === 'loading');
      const cleanup = !!(r && !cleanupCleared && (r.needsCleanup || u && u.needsCleanup)), busy = cleanup ? !operation || !!(u && u.running) : !!(r && r.updating) || agentUpdateBusy(a.id), index = items.length;
      const issue = typeof M.cliCheckDiagnostic === 'function' ? M.cliCheckDiagnostic(versions.status === 'error'
        ? {error: true, checkStale: true, checkErrorCode: versions.failure && versions.failure.code, checkHttpStatus: versions.failure && versions.failure.httpStatus} : r)
        : r && (r.error || r.checkStale || r.checkState === 'up_to_date' && !r.latest) ? {message: '最新版本尚未确认，可重新检查'} : null;
      const available = !!(r && r.updateAvailable && !r.error && r.latest && !r.checkStale && versions.status !== 'error' && !issue);
      const referenceName = r && r.versionChannel === 'rc-reference' ? 'RC 版参考' : '稳定版参考';
      const supported = cleanup || available && r.updateSupported === true;
      let detail = a.version || (a.state === 'ok' ? '已就绪' : a.note), status = '';
      if (u && u.running) status = '<span class="spinner spinner-sm" aria-label="' + (u.cleanupOnly ? '正在清理' : '正在更新') + '"></span>';
      else if (cleanup) status = '<span class="agent-update-error">' + (operation === 'install' ? '安装清理未确认' : operation ? '清理未确认' : '清理来源未确认') + '</span>';
      else if (u && u.cleaned) status = '<span class="agent-update-current">' + (u.operation === 'install' ? '清理完成，需另行安装' : '清理完成，可重新更新') + '</span>';
      else if (r && r.updating) status = '<span class="spinner spinner-sm" aria-label="' + (operation === 'install' ? '正在安装' : '正在更新') + '"></span>' + (operation === 'install' ? '<span class="agent-update-unknown">正在安装</span>' : '');
      else if (u && u.done && !u.ok) status = '<span class="agent-update-error">更新未确认</span>';
      else if (available) status = supported ? '' : '<span class="agent-update-current" title="' + esc(r.updateReason || '请使用原安装渠道更新') + '">原渠道更新</span>';
      else if (issue && r && r.checkState !== 'unsupported') status = '<span class="agent-update-unknown">检查失败</span>';
      else if (r && r.checkState === 'up_to_date') status = '<span class="agent-update-current">已最新</span>';
      else if (r && ['stable_reference_current', 'channel_reference_current'].includes(r.checkState)) status = '<span class="agent-update-current">已达到' + referenceName + '</span>';
      else if (a.state === 'missing') status = '<span class="t-4">未安装</span>';
      else if (a.state === 'login') status = '<span class="status-text is-wait">需登录</span>';
      else if (a.state === 'unknown') status = '<span class="spinner spinner-sm"></span>';
      if (issue && r && r.checkState !== 'unsupported') detail += ' · ' + issue.message;
      else if (r && r.checkState === 'unsupported') detail += ' · ' + (r.updateReason || '当前安装渠道不支持检查');
      if (u && u.done && !u.ok && u.diagnostic) detail += ' · ' + u.diagnostic.message;
      let detailHtml = esc(detail);
      if (available && !(u && u.done && !u.ok)) {
        const match = String(a.version || r.installed || '').match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/);
        const current = match ? match[0] : Array.isArray(r.installedVer) && r.installedVer.every(Number.isInteger) ? r.installedVer.join('.') : detail;
        const targetLabel = (r.channelVerified === false ? referenceName + ' ' : '目标版本 ') + r.latest;
        detailHtml = '<span class="agent-version-transition" aria-label="' + esc('当前版本 ' + current + '，' + targetLabel) + '" title="' + esc(r.channelVerified === false ? referenceName + '；当前安装渠道尚未完全确认' : '当前版本到可更新版本') + '"><span class="agent-version-from">' + esc(current) + '</span><span class="agent-version-arrow" aria-hidden="true"></span><span class="agent-version-to">' + esc(r.latest) + '</span></span>';
      }
      const download = supported ? '<button class="menu-item agent-menu-update" type="button" role="menuitem" tabindex="-1" data-mi="' + index + '" data-menu-key="' + esc(a.id) + ':update" data-agent-update="' + esc(a.id) + '" aria-label="' + (cleanup ? '重试清理 ' : '更新 ') + esc(a.name) + '" title="' + esc(cleanup ? operation ? '只重试上次' + (operation === 'install' ? '安装' : '更新') + '进程的清理；不会重新安装' : '清理来源未确认，请重新检查版本' : busy ? '该智能体还有任务或正在更新，完成后再试' : '更新到 ' + r.latest) + '"' + (busy ? ' disabled aria-disabled="true"' : '') + '>' + MH.icon(cleanup ? 'refresh' : 'download') + '</button>' : '';
      const retry = issue && issue.retryable !== false && !cleanup ? '<button class="menu-item agent-menu-update" type="button" role="menuitem" tabindex="-1" data-mi="' + index + '" data-menu-key="' + esc(a.id) + ':check" data-agent-check="' + esc(a.id) + '" aria-label="重新检查 ' + esc(a.name) + ' 版本" title="重新读取本机版本和公开版本信息；不会安装"' + (versions.status === 'loading' ? ' disabled aria-disabled="true"' : '') + '>' + MH.icon('refresh') + '</button>' : '';
      items.push({ type: 'html', id: a.id, title: a.name, html: '<div class="agent-menu-row" data-agent-id="' + esc(a.id) + '" role="none"><div class="menu-item agent-menu-primary" role="menuitem" tabindex="-1" data-mi="' + index + '" data-menu-key="' + esc(a.id) + ':primary">' + MH.tile(a.id, 20, a.state === 'missing' ? 'is-offline' : '') + '<span class="mi-main"><span class="mi-title">' + esc(a.name) + '</span><span class="mi-desc">' + detailHtml + '</span></span><span class="mi-meta">' + status + '</span></div>' + download + retry + '</div>' });
    });
    if (versions.status === 'loading') items.push({ type: 'label', title: '正在检查版本…' });
    else if (versions.status === 'error') {
      const issue = typeof M.cliCheckDiagnostic === 'function' ? M.cliCheckDiagnostic({error: true, checkStale: true, checkErrorCode: versions.failure && versions.failure.code, checkHttpStatus: versions.failure && versions.failure.httpStatus}) : null;
      items.push({ type: 'label', title: '版本检查失败，保留上次结果' + (issue ? '：' + issue.message : '') });
    }
    return items.concat([{ type: 'sep' }, { id: 'recheck', title: '重新检查版本', icon: MH.icon('refresh') }, { id: 'manage', title: '管理智能体', icon: MH.icon('gear') }]);
  }
  function recheckAgentVersions() {
    MH.toast('正在重新检查本机版本…');
    return M.refreshCliVersions(true).then(rows => {
      const incomplete = (rows || []).some(row => row.error || row.checkState === 'unknown' || row.checkStale);
      MH.toast(incomplete ? '部分版本尚未确认，请查看失败原因' : '版本检查完成', {icon: incomplete ? 'alert-circle' : 'check-circle'});
    }).catch(err => MH.toast(typeof M.cliCheckDiagnostic === 'function' ? (M.cliCheckDiagnostic(err) || {}).message || '版本检查失败，可重新检查' : '版本检查失败，可重新检查'));
  }
  function refreshAgentsMenu() {
    const state = agentsMenuState;
    if (!state || !state.el.isConnected || !MH.menu.isOpen() || MH.menu.anchor() !== state.anchor) return;
    const items = agentMenuItems(), signature = JSON.stringify(items);
    if (signature === state.signature) return;
    const focused = document.activeElement, updateId = focused && focused.dataset && focused.dataset.agentUpdate, checkId = focused && focused.dataset && focused.dataset.agentCheck;
    state.signature = signature;
    if (!MH.menu.update(items, { expectedAnchor: state.anchor, expectedElement: state.el })) return;
    positionAgentsMenu(state.el, state.anchor);
    if (updateId || checkId) {
      const button = Array.from(state.el.querySelectorAll(updateId ? '[data-agent-update]' : '[data-agent-check]')).find(node => (updateId ? node.dataset.agentUpdate === updateId : node.dataset.agentCheck === checkId) && !node.disabled);
      if (button) button.focus({ preventScroll: true });
    }
  }
  A['agents-menu'] = function (el) {
    const items = agentMenuItems();
    let onResize = null;
    MH.menu.open(el, { items, side: 'right', align: 'end', gap: 8, width: 340, label: '本机智能体', className: 'agents-version-menu',
      onOpen: root => {
        agentsMenuState = { el: root, anchor: el, signature: JSON.stringify(items) };
        positionAgentsMenu(root, el);
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          onResize = () => { if (agentsMenuState && agentsMenuState.el === root && root.isConnected) positionAgentsMenu(root, el); };
          window.addEventListener('resize', onResize);
        }
      },
      onClose: () => {
        if (onResize && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('resize', onResize);
          onResize = null;
        }
        agentsMenuState = null;
      }, onSelect: (it, node) => {
      if (node && node.dataset.agentCheck) { recheckAgentVersions(); return false; }
      if (node && node.dataset.agentUpdate) {
        const r = M.cliVersionOf ? M.cliVersionOf(it.id) : null, u = M.cliUpdateStates && M.cliUpdateStates[it.id];
        if ((r && r.needsCleanup || u && u.needsCleanup) ? !(u && u.running) : !agentUpdateBusy(it.id)) A['st-cli-update']({ dataset: { id: it.id } });
        return false;
      }
      if (it.id === 'recheck') {
        recheckAgentVersions();
      } else if (it.id === 'manage') MH.go('#/settings/agents');
      else MH.go('#/settings/agents/' + it.id);
    } });
    if (typeof M.refreshCliVersions === 'function') M.refreshCliVersions().catch(() => {});
  };
  ['connections', 'harnesses', 'cliVersions', 'tasks', 'sessions'].forEach(evt => MH.on(evt, refreshAgentsMenu));

  /* ================= 订阅 ================= */
  let prevSidebarActiveId = null;
  function fastSyncSidebarActive(r, projJustOpened) {
    const el = MH.$('#sidebar');
    if (!el || !M.ready || el.dataset.mode !== 'app' || sidebarRendered.root !== el) return false;
    if (projJustOpened || MH.state.sidebarView === 'messages') return false;
    const nextId = r && r.name === 'task' && r.params ? r.params.id : null;
    const prevId = prevSidebarActiveId;
    const prevSession = prevId ? M.session(prevId) : null;
    const nextSession = nextId ? M.session(nextId) : null;
    if ((prevSession && M.isDraftSession && M.isDraftSession(prevSession)) || (nextSession && M.isDraftSession && M.isDraftSession(nextSession))) return false;
    let nextRows = [];
    if (nextId) {
      nextRows = Array.from(el.querySelectorAll('.sb-row[data-session="' + CSS.escape(nextId) + '"]'));
      if (!nextRows.length) {
        const nat = nextSession && typeof M.nativeSessionFor === 'function' ? M.nativeSessionFor(nextSession) : null;
        if (nat) nextRows = Array.from(el.querySelectorAll('.sb-row[data-native-id="' + CSS.escape(nat.id) + '"]'));
      }
      if (!nextRows.length) return false;
      if (nextRows.every((row) => row.closest('.sb-project[data-open="false"]') || row.closest('.sb-agent-group[data-open="false"]'))) return false;
    }
    const nextSet = new Set(nextRows);
    el.querySelectorAll('.sb-row[aria-current="page"]').forEach((node) => {
      if (!nextSet.has(node)) node.removeAttribute('aria-current');
    });
    nextRows.forEach((node) => {
      if (node.getAttribute('aria-current') !== 'page') node.setAttribute('aria-current', 'page');
    });
    const space = MH.spaces && MH.spaces.current && MH.spaces.current();
    if (!space) {
      const nextProjPath = nextSession && typeof M.nativeFolderPath === 'function' ? M.nativeFolderPath(nextSession.project) : null;
      let targetProj = null;
      for (const row of nextRows) {
        const projWrap = row.closest('.sb-project');
        if (projWrap) { targetProj = projWrap.querySelector(':scope > .sb-proj'); break; }
      }
      el.querySelectorAll('.sb-proj.is-current').forEach((node) => { if (node !== targetProj) node.classList.remove('is-current'); });
      if (targetProj) targetProj.classList.add('is-current');
      else if (nextProjPath) return false;
    }
    prevSidebarActiveId = nextId;
    sidebarRendered.html = null;
    return true;
  }
  MH.on('route', (r) => {
    MH.tabs.sync();
    if (!MH.embed && M.ready && r.name !== 'settings') M.loadNativeSessions().catch(() => {});
    // 打开任务时展开它所在的项目，并将已完成/失败/已中断对话自动标为已读（含团队多泳道完成）
    let projJustOpened = false, justMarkedSeen = false;
    if (r.name === 'task') {
      const s = M.session(r.params.id);
      if (s) {
        const key = M.normPath(s.project);
        if (MH.state.projOpen && MH.state.projOpen[key] === false) { MH.state.projOpen[key] = true; MH.save(); projJustOpened = true; }
        if (!document.hidden && typeof M.markSeen === 'function') {
          const st = M.sessionStatus(s);
          if (!['running', 'stopping', 'waiting', 'queued'].includes(st.key)) {
            if (!isStatusAcknowledged(s) || (typeof M.isUnread === 'function' && M.isUnread(s))) justMarkedSeen = true;
            M.markSeen(s.id, { force: r.params.id !== prevSidebarActiveId });
          }
        }
      }
    }
    if (!fastSyncSidebarActive(r, projJustOpened || justMarkedSeen)) {
      prevSidebarActiveId = r && r.name === 'task' && r.params ? r.params.id : null;
      MH.renderSidebar();
    }
    MH.renderRail();
    MH.tabs.render();
    renderRestartRecoverBar();
    if (MH.island) { if (MH.island.schedule) MH.island.schedule(16); else if (MH.island.refresh) MH.island.refresh(); }
    const view = MH.views[r.name];
    let t = '';
    try { t = view && view.title ? view.title(r.params) : ''; } catch (e) { t = ''; }
    document.title = (t ? t + ' · ' : '') + '彗心';
  });
  ['sessions', 'tasks', 'workflows', 'git'].forEach((evt) =>
    MH.on(evt, () => { MH.refreshShell(false); if (MH.island) { if (MH.island.schedule) MH.island.schedule(16); else if (MH.island.refresh) MH.island.refresh(); } }));
  ['nativeSessions', 'projects', 'connections', 'harnesses', 'seen', 'online', 'offline', 'settings', 'schedules', 'cliVersions'].forEach((evt) =>
    MH.on(evt, () => { MH.refreshShell(true); if (MH.island) { if (MH.island.schedule) MH.island.schedule(16); else if (MH.island.refresh) MH.island.refresh(); } }));
  let pruneAfterTyping = false;
  MH.on('sessions', () => {
    if (MH && typeof MH.isTyping === 'function' && MH.isTyping() && typeof MH.afterTyping === 'function') {
      if (!pruneAfterTyping) {
        pruneAfterTyping = true;
        MH.afterTyping(() => { pruneAfterTyping = false; MH.tabs.prune(); });
      }
      return;
    }
    MH.tabs.prune();
  });
  MH.on('session', () => { if (MH.island) { if (MH.island.schedule) MH.island.schedule(140); else if (MH.island.refresh) MH.island.refresh(); } });
  MH.on('memory:pending', (payload) => {
    const raw = payload && typeof payload === 'object' ? payload.pendingCount : payload;
    M.memoryPendingCount = Number.isFinite(Number(raw)) ? Math.max(0, Math.floor(Number(raw))) : 0;
    MH.renderRail();
  });
  MH.on('memory', (payload) => {
    if (payload && typeof payload.pendingCount === 'number' && Number.isFinite(payload.pendingCount)) {
      M.memoryPendingCount = Math.max(0, Math.floor(payload.pendingCount));
    }
    MH.renderRail();
  });
  MH.on('theme', () => { MH.refreshShell(true); MH.renderChromeRight(); });
  MH.on('online', () => { MH.renderChromeRight(); renderRestartRecoverBar(); });
  MH.on('route', () => { const b = MH.$('.usage-btn'); if (b) b.classList.toggle('is-on', MH.state.route.name === 'usage'); });
  MH.on('offline', () => { MH.island.refresh(); renderRestartRecoverBar(); });
  MH.on('health', () => renderRestartRecoverBar());
  MH.on('app-update', () => renderRestartRecoverBar());
  MH.on('release-update', () => MH.renderChromeRight());

  /* ================= 快捷键 ================= */
  MH.bindKey('mod+k', () => (MH.palette.isOpen() ? MH.palette.close() : MH.palette.open()), { whileTyping: true });
  MH.bindKey('mod+n', () => A['new-task'](), { whileTyping: true });
  MH.bindKey('mod+b', () => A['toggle-sidebar'](), { whileTyping: true });
  // Ctrl+\ 也能开关侧栏（与 Ctrl+B 等价）
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'Backslash' || e.key === '\\')) { e.preventDefault(); A['toggle-sidebar'](); }
  });
  MH.bindKey('mod+,', () => MH.go('#/settings/general'), { whileTyping: true });
  if (MH.isMac) {
    MH.bindKey('mod+[', () => MH.tabs.back(), { whileTyping: true });
    MH.bindKey('mod+]', () => MH.tabs.forward(), { whileTyping: true });
  }
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    // Mac 输入框里 Option+方向键是按词移动光标，不抢（Mac 用 ⌘[ / ⌘] 前进后退）；Windows 上 Alt+← 本来就是后退
    if (MH.isMac && MH.isTyping(e.target)) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); MH.tabs.back(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); MH.tabs.forward(); }
    else if (/^[1-9]$/.test(e.key)) {
      const list = MH.tabs.list();
      const t = e.key === '9' ? list[list.length - 1] : list[+e.key - 1];
      if (t) { e.preventDefault(); MH.tabs.activate(t.id); }
    }
  });
  // 鼠标侧键：后退 / 前进
  document.addEventListener('mouseup', (e) => {
    if (e.button === 3) { e.preventDefault(); MH.tabs.back(); }
    else if (e.button === 4) { e.preventDefault(); MH.tabs.forward(); }
  });

  /* ---------- 窗口栏导航按钮图标 ---------- */
  document.addEventListener('DOMContentLoaded', () => {
    const set = (sel, icon) => { const b = MH.$(sel); if (b) b.innerHTML = MH.icon(icon); };
    set('[data-action="toggle-sidebar"]', 'sidebar');
    set('[data-action="tab-back"]', 'chevron-left');
    set('[data-action="tab-forward"]', 'chevron-right');
  });
})();
