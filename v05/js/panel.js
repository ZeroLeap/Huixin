/* 彗心 v05 · 右侧审阅区：看结果的地方。三个页签：
   「预览」一次看一个产物：网页放进沙箱 iframe 渲染（不运行脚本、不和本应用同源），图片、Markdown 直接看，代码带行号高亮；
   「产物」按轮列出这个任务（含并行小组成员）产出的全部文件，点一下在预览里打开；
   「变更」按智能体的每一轮列出文件改动：优先用后端在每轮前后对项目做的快照（任何智能体都有），没有快照时退回到执行记录里的补丁，可以撤销某一轮。
   开关按任务记住：窗口够宽（能停靠）并且任务有产物时默认打开、停在预览；用户在某个任务上手动开关过，就按他的选择。
   只在任务页显示；窄窗口下改为浮在对话上方。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const enc = encodeURIComponent;

  const MIN_W = 360, MAX_W = 1600, MIN_STAGE = 272, DEFAULT_W = 680, OLD_DEFAULT_W = 560;
  const TABS = ['preview', 'tree', 'files', 'changes', 'browser', 'plan', 'agents', 'agent', 'workspace'];
  const P = {
    el: null, body: null, head: null, sid: null, hsig: '', bsig: '',
    arts: {},      // sid → { list, note, truncated, loading, error, key, stamp, sig }
    artText: {},   // 产物 id → { loading, text, error, wait }
    artView: {},   // 产物 id → 'preview' | 'source'
    data: {},      // 产物 id → { loading, url, error, wait }：SVG、GIF、字体等转成的 data 地址
    docs: {},      // 网页产物 id → { loading, html, ver, missing, error, key }：改写好的 srcdoc
    libs: {},      // sid → 产物模型（按轮分组、版本），产物或撤销状态变了才重建
    focus: null,   // 需要滚动到的回复 id
    visit: null,   // 正在看的任务：刚进入时按记住的选择或默认规则决定开关
    want: null,    // open(sid, 'preview', { path }) 指定的文件，产物读到后再选中
    pf: null,      // 项目里的文件预览：{ sid, path, rec }（来自对话里的文件改动行）
    tree: null,    // 当前 sid + project 的单层目录缓存；不读取整棵项目
    trees: Object.create(null), // 按会话严格隔离的目录缓存（同一会话内切换页签或重开右栏免重复读取）
    ch: { scope: "latest", baseRef: "origin/main", treeOpen: false, query: "", selectedPath: "", collapsedDirs: new Set(), groupOpen: true, foldAll: false },
    treeAsideOpen: true,
    br: {}, // sid -> the host-owned page's public state, never a browser/profile of its own
    agent: null,   // 「子智能体」页签正在看的成员会话 id
    nativeAgent: null, // Native child identity, never a Relay session ID.
    nativeActs: Object.create(null), // sid\0childId -> { loading, data, error, sig, stamp, showAll, timer }
    agentSourceFilter: Object.create(null), // sid -> 'all' | engineId
    agentExpandMap: Object.create(null), // sid:engineId -> boolean (whether older completed subagents are expanded)
    pfc: {},       // Legacy invalidation index; current bytes live only in P.pf and are never reused on explicit open.
    pfAssets: Object.create(null),   // Workspace SVG/asset data URL cache for right-panel Markdown preview
    pfHtmlDocs: Object.create(null), // Workspace HTML resolved srcdoc cache keyed by (sid, project, path, revision, theme)
    pfHtmlCtrl: null,                // Active AbortController for in-flight workspace HTML asset resolution
    pfAssetStamp: 0,                 // Incremented whenever async workspace Markdown/HTML preview assets resolve
    fileTargets: {}, // document ID -> owner-bound current-file locator
    fileVersions: {}, // owner -> file facts/task revision, without ordinary text deltas
    gitDiffs: {},  // sid/scope/baseRef -> bounded read-only comparison metadata
    pfDiff: {},    // 项目文件页签：path → 是否在显示本任务里的改动
    targets: null, // 本机可用的打开方式（VS Code / Cursor / 资源管理器 / 终端），读一次
    nonce: 0,      // 网页预览的「重新载入」
    enter: false,  // 下一次绘制正文时播放出现动效（只在用户切换页签、打开文件时）
    enterDir: 0    // 方向性切换向量：1 右入 / -1 左入 / 0 轻柔上浮
  };

  /* 预览宽度：桌面铺满面板，平板 768、手机 390，比面板宽时等比缩小 */
  const svgIc = (body) => '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + body + '</svg>';
  const DEVICES = {
    desktop: { w: 0, label: '桌面', icon: MH.icon('monitor') },
    tablet: { w: 768, label: '平板', icon: svgIc('<rect x="5" y="3" width="14" height="18" rx="2.2"/><path d="M10.5 17.6h3"/>') },
    phone: { w: 390, label: '手机', icon: svgIc('<rect x="7" y="3" width="10" height="18" rx="2.4"/><path d="M11 17.6h2"/>') }
  };

  /* ================= 本机偏好：每个任务的开关选择、预览的文件、预览宽度 =================
     core 的 MH.save 只写 panelOpen、panelTab、panelW；这几项另存一个键，同时挂在 MH.state.panel 上供别处读取 */
  const PKEY = 'mh-v05-panel';
  const prefs = (function () {
    let p = {};
    try { p = JSON.parse(localStorage.getItem(PKEY) || '{}') || {}; } catch (e) { p = {}; }
    const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
    const num = (x, lo, hi) => (typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi ? x : 0);
    return { choice: obj(p.choice), pick: obj(p.pick), docs: obj(p.docs), fileTargets: obj(p.fileTargets), device: DEVICES[p.device] ? p.device : 'desktop', wCustom: !!p.wCustom, wRatio: num(p.wRatio, 0.2, 0.9), wUsable: num(p.wUsable, 200, 10000), treeAsideOpen: p.treeAsideOpen !== false };
  })();
  P.treeAsideOpen = prefs.treeAsideOpen;
  MH.state.panel.choice = prefs.choice;
  MH.state.panel.pick = prefs.pick;
  P.fileTargets = prefs.fileTargets;
  function savePrefs() {
    // 每张表只留最近 200 个任务
    ['choice', 'pick', 'docs', 'fileTargets'].forEach((k) => { const ks = Object.keys(prefs[k]); ks.slice(0, Math.max(0, ks.length - 200)).forEach((x) => { delete prefs[k][x]; }); });
    try { localStorage.setItem(PKEY, JSON.stringify(prefs)); } catch (e) { /* 隐私模式下忽略 */ }
  }
  /** 写一条按任务的记录：重新写入的排到最后，裁剪时先丢最久没碰的 */
  function remember(map, sid, val) {
    if (!sid) return;
    delete prefs[map][sid];
    if (val != null) prefs[map][sid] = val;
    savePrefs();
  }

  const app = () => document.getElementById('app');
  const onTask = () => MH.state.route && MH.state.route.name === 'task';
  // 分屏时右侧面板是全局的一份：显示当前聚焦（或已固定）窗格的会话；嵌入窗格自己不显示面板
  const splitSid = () => (MH.split && MH.split.dockSid ? MH.split.dockSid() : null);
  const visible = () => {
    if (MH.embed || !MH.state.panel.open) return false;
    if (splitSid() || onTask()) return true;
    /* 分屏下首页格也可打开总右栏（空状态）；非分屏仍要求在任务页 */
    return !!(MH.split && MH.split.count && MH.split.count() > 1);
  };
  const taskId = () => splitSid() || (onTask() ? MH.state.route.params.id : null);
  const curTab = () => (TABS.indexOf(MH.state.panel.tab) >= 0 ? MH.state.panel.tab : 'preview');
  const dirty = () => { P.hsig = ''; P.bsig = ''; };

  /* ================= 宽度与停靠 ================= */
  /** 当前窗口下的宽度与停靠方式：放得下最窄的审阅区又给对话区留够空间就停靠，向右/向左均可大范围拉宽（主对话区保底 ≥272px）；连最窄都放不下才浮在对话上方 */
  function fit(want) {
    const rail = (document.getElementById('rail') || {}).offsetWidth || 52;
    const side = document.documentElement.dataset.sidebar !== 'hidden' && window.innerWidth > 960 ? (document.getElementById('sidebar') || {}).offsetWidth || 264 : 0;
    const ws = document.getElementById('ws-strip');
    const strip = ws && !ws.hidden && window.innerWidth > 960 ? (ws.offsetWidth || 52) : 0;
    const extW = MH.extensions && typeof MH.extensions.dockWidth === 'function' ? MH.extensions.dockWidth() : 0;
    const surface = document.documentElement.dataset.surface;
    const isCupertino = (!surface || surface === 'cupertino') && !document.documentElement.classList.contains('is-embed') && window.innerWidth > 960;
    const dockGutter = isCupertino ? ((side ? 8 : 0) + (strip ? 0 : 8) + 8) : 0;
    // 主舞台和侧边面板贴边排列，团队成员条停靠在最右侧
    const room = window.innerWidth - rail - side - strip - extW;
    const usable = room - dockGutter;
    const dockMax = Math.max(MIN_W, usable - MIN_STAGE);
    if (usable - MIN_W >= MIN_STAGE) return { w: Math.max(MIN_W, Math.min(want, dockMax)), max: dockMax, mode: 'dock' };
    const overlayMax = Math.max(MIN_W, room - 32);
    return { w: Math.max(MIN_W, Math.min(want, overlayMax)), max: overlayMax, mode: 'overlay' };
  }
  function layout() {
    const a = app();
    if (!a) return;
    const f = fit(desiredPanelW());
    a.style.setProperty('--panel-w', f.w + 'px');
    a.dataset.panelMode = f.mode;
    const resizer = document.querySelector('#panel-slot > .panel-resizer, .panel-resizer');
    if (resizer) {
      resizer.setAttribute('aria-valuemin', String(MIN_W));
      resizer.setAttribute('aria-valuemax', String(f.max || Math.max(MIN_W, f.w)));
      resizer.setAttribute('aria-valuenow', String(f.w));
    }
    if (typeof scheduleNativeBrowserLayout === 'function') scheduleNativeBrowserLayout();
    if (typeof syncFrameViewport === 'function') syncFrameViewport();
  }
  /** 按当前工作区可用宽度计算审阅区目标宽度：未手动拖过时按黄金比例自适应（避免缩放或中屏下固定 680px 把主对话区挤到 272px）；
      手动拖过后在窗口缩放/DPI 变化时等比跟随拖拽比例，切回原窗口尺寸则恢复原像素宽 */
  function desiredPanelW() {
    const raw = MH.state.panelW || DEFAULT_W;
    const probe = fit(DEFAULT_W);
    if (probe.mode !== 'dock') return raw;
    const usable = probe.max + MIN_STAGE;
    const isDefault = !prefs.wCustom && (!MH.state.panelW || MH.state.panelW === DEFAULT_W || MH.state.panelW === OLD_DEFAULT_W || MH.state.panelW === 520);
    if (isDefault) return Math.round(Math.min(DEFAULT_W, Math.max(MIN_W, usable * 0.48)));
    if (prefs.wCustom && prefs.wRatio > 0 && prefs.wUsable > 0 && Math.abs(usable - prefs.wUsable) > 24) {
      return Math.round(Math.max(MIN_W, Math.min(usable - MIN_STAGE, usable * prefs.wRatio)));
    }
    const a = app();
    if (prefs.wCustom && !prefs.wRatio && !(a && a.classList.contains('is-resizing'))) {
      if (usable >= MIN_W + 360 && raw > usable - 340) {
        return Math.round(Math.max(MIN_W, Math.min(usable - 340, usable * 0.56)));
      }
      prefs.wUsable = usable;
      prefs.wRatio = usable > 0 ? Math.max(0.25, Math.min(0.85, +(Math.min(raw, usable - MIN_STAGE) / usable).toFixed(4))) : 0;
      savePrefs();
    }
    return raw;
  }

  /* ================= 开关：按任务记住，没手动选过的按默认规则 ================= */
  /** 这个任务（含并行小组成员）有没有产物：列表读到了看列表，还没读到先看回复上记的产物 id，不用等网络 */
  function hasArtifacts(sid) {
    return sources(M.session(sid)).some((x) => {
      const c = P.arts[x.id];
      if (c && c.list) return c.list.length > 0;
      return (x.messages || []).some((m) => m.role === 'agent' && (m.artifacts || []).length > 0);
    });
  }
  /** 想不想打开：只有手动开过的任务才在进入时恢复打开（窗口够宽、能停靠时）；有产物不再自动弹出，
      产物先列在输出内容卡片里，点了再打开侧边面板。窄窗口里进入任务时先收着（浮层会盖住对话） */
  function autoWant(sid) {
    const ch = prefs.choice[sid];
    if (ch !== 'open') return false;
    return fit(MH.state.panelW || DEFAULT_W).mode === 'dock';
  }
  /** 按规则改开关，返回是否有变化。why：enter 刚进入任务；data 产物刚读到（只会自动打开）；resize 窗口或侧栏变了（自动的开关跟着窗口走）。
      后两种只管没手动选过的任务；默认打开时停在预览 */
  function applyAuto(sid, why) {
    if (MH.embed || !sid) return false;
    const manual = prefs.choice[sid] != null;
    if (manual && why !== 'enter') return false;
    if (why === 'resize' && MH.state.panel.open && fit(MH.state.panelW || DEFAULT_W).mode === 'dock') return false;
    const want = autoWant(sid);
    if (why === 'data' && !want) return false;
    let changed = !!MH.state.panel.open !== want;
    MH.state.panel.open = want;
    if (want && !manual && why !== 'resize' && MH.state.panel.tab !== 'preview') { MH.state.panel.tab = 'preview'; changed = true; }
    if (changed) MH.save();
    return changed;
  }
  let ensureRaf = 0;
  function sync(opts) {
    const a = app();
    if (!a) return;
    const id = taskId();
    let auto = false;
    const splitActive = !!(MH.split && typeof MH.split.count === 'function' && MH.split.count() > 1 && !(MH.split.isPaused && MH.split.isPaused()));
    if (id !== P.visit) {
      P.visit = id;
      if (!(opts && opts.manualOpen) && !(splitActive && MH.state.panel.open)) {
        auto = applyAuto(id, 'enter');
      }
    }
    const show = visible();
    if (!show) { stopTreeRequests(P.tree); MH.panelWorkspace?.unmount(); if (typeof hideNativeBrowser === 'function') hideNativeBrowser(); }
    a.dataset.panel = show ? 'open' : 'closed';
    if (P.el) P.el.setAttribute('aria-hidden', show ? 'false' : 'true');
    if (P.el) P.el.inert = !show;
    if (P.resizer) { P.resizer.hidden = !show; P.resizer.setAttribute('aria-hidden', show ? 'false' : 'true'); }
    if (show || !a.dataset.panelMode) layout();
    // 任务页总是预取产物：标题栏的计数、回复底部的统计和默认打开都要用
    if (id) {
      if (opts && opts.deferRender && typeof requestAnimationFrame === 'function') {
        cancelAnimationFrame(ensureRaf);
        const targetId = id;
        ensureRaf = requestAnimationFrame(() => {
          ensureRaf = 0;
          if (taskId() === targetId) ensureAll(targetId);
        });
      } else {
        ensureAll(id);
      }
    }
    if (show && !(opts && opts.skipRender)) {
      if (id !== P.sid) { P.sid = id; dirty(); P.focus = null; if (P.body) P.body.scrollTop = 0; }
      if (opts && opts.deferRender) schedule(false);
      else render();
    } else if (show && id !== P.sid) {
      P.sid = id; dirty(); P.focus = null; if (P.body) P.body.scrollTop = 0;
    }
    if (auto) MH.emit('panel', { open: show, auto: true });
  }
  let vpResizeTimer = 0;
  function onWindowResize() {
    const a = app();
    document.documentElement.classList.add('is-vp-resizing');
    if (a) a.classList.add('is-vp-resizing');
    clearTimeout(vpResizeTimer);
    vpResizeTimer = setTimeout(() => {
      document.documentElement.classList.remove('is-vp-resizing');
      const curA = app();
      if (curA) curA.classList.remove('is-vp-resizing');
    }, 90);
    onResize();
  }
  function onResize() {
    const isVis = visible();
    const a = app();
    if (isVis || !a || !a.dataset.panelMode) layout();
    const id = taskId();
    if (id && (isVis || prefs.choice[id] === 'open') && applyAuto(id, 'resize')) { sync(); MH.emit('panel', { open: visible(), auto: true }); }
  }

  /* ================= 数据 ================= */
  /** 回复完成后重新拉一次产物（只在签名变化时） */
  function artKey(s) {
    return (s.messages || []).filter((m) => m.role === 'agent' && m.status !== 'streaming' && m.status !== 'stopping')
      .map((m) => m.id + ':' + (m.artifacts || []).length).join(',');
  }
  /** 产物来源：这个任务自己，加上它的并行小组成员（子会话）；成员页面只看成员自己的 */
  function sources(s) {
    if (!s) return [];
    const kids = !s.parentSessionId && M.childrenOf ? M.childrenOf(s.id) : [];
    return [s].concat(kids);
  }
  function ensureAll(sid, force) { sources(M.session(sid)).forEach((x) => ensureArtifacts(x.id, force)); }
  function ensureArtifacts(sid, force) {
    const s = sid && M.session(sid);
    if (!s) return;
    const key = artKey(s);
    const c = P.arts[sid];
    if (c && !force && (c.loading || c.key === key)) return;
    const rec = P.arts[sid] = Object.assign({}, c || { list: null }, { loading: true, error: null, key });
    const bump = () => {
      // 内容真的变了才换版本号：预览里的网页不会因为又有一条回复完成就重新载入
      const sig = rec.list.map((a) => a.id + ':' + (a.sha256 || '') + ':' + (a.revertable ? 1 : 0)).join(',');
      if (sig !== rec.sig || rec.stamp == null) { rec.sig = sig; rec.stamp = (rec.stamp || 0) + 1; invalidateFiles(sid, true); }
    };
    M.artifacts(sid).then((r) => {
      if (P.arts[sid] !== rec) return;
      rec.list = (r && r.artifacts) || [];
      rec.note = (r && r.note) || '';
      rec.truncated = !!(r && r.truncated);
      bump();
    }).catch((err) => { if (P.arts[sid] === rec) { rec.error = err.message || '读取失败'; if (!rec.list) { rec.list = []; bump(); } } })
      .finally(() => {
        if (P.arts[sid] !== rec) return;
        rec.loading = false;
        // 等待期间又有新回复完成
        const s2 = M.session(sid);
        if (s2 && artKey(s2) !== rec.key) { ensureArtifacts(sid); return; }
        MH.emit('panel', { data: true });
        afterLoad(sid);
      });
  }
  /** 产物读到后：没手动选过开关的任务第一次有了产物就自动打开；当前任务（或它的成员）的列表变了就重绘 */
  function afterLoad(sid) {
    const t = taskId();
    const ts = t && M.session(t);
    if (ts && sources(ts).some((x) => x.id === sid) && applyAuto(t, 'data')) { sync(); MH.emit('panel', { open: visible(), auto: true }); return; }
    const ps = P.sid && M.session(P.sid);
    if (ps && sources(ps).some((x) => x.id === sid)) render();
  }

  function sessionOf(sid) { return sid ? M.session(sid) : null; }
  const isEdit = (k) => k === 'fileChange' || k === 'edit' || k === 'delete' || k === 'move';

  /** 后端快照的补丁是整份文件带 +/- 前缀、没有 @@ 段头，这里还原新旧内容后重新计算 */
  /** 产物记录不会变，按 id + sha256 + diff 长度缓存补丁解析结果，避免每帧重复解析全部 diff */
  const artStat = new Map();
  function artFiles(a, round) {
    const path = a.relPath || MH.basename(a.path);
    const status = a.action === 'added' ? 'added' : a.action === 'deleted' ? 'deleted' : 'modified';
    const cacheKey = a && a.id ? a.id + '|' + (a.sha256 || '') + '|' + status + '|' + (a.diff ? a.diff.length : 0) + '|' + (a.note || '') + '|' + (MH.diff ? 1 : 0) : '';
    if (cacheKey && artStat.has(cacheKey)) return artStat.get(cacheKey);
    let out = null;
    if (a.diff && MH.diff) {
      try {
        const files = MH.msg.parseFiles([{ path, diff: a.diff, kind: status }], null);
        if (files.length) out = files.map((f) => Object.assign(f, { path, status: f.status === 'renamed' ? f.status : status }));
      } catch (e) { /* 退回到说明 */ }
    }
    if (!out) out = [{ path, status, adds: 0, dels: 0, hunks: [], note: a.note || (status === 'deleted' ? '文件已删除' : a.truncated ? '文件较大，没有保存差异' : '没有可显示的差异'), art: a }];
    if (cacheKey) {
      if (artStat.size >= 256) artStat.delete(artStat.keys().next().value);
      artStat.set(cacheKey, out);
    }
    return out;
  }
  // Artifact responses replace the list, so refreshed snapshots get a fresh index.
  const artifactsByMessage = new WeakMap();
  function artifactsForMessage(list, mid) {
    if (!list || !list.length) return [];
    let byMessage = artifactsByMessage.get(list);
    if (!byMessage) {
      byMessage = new Map();
      for (const art of list) {
        if (!byMessage.has(art.messageId)) byMessage.set(art.messageId, []);
        byMessage.get(art.messageId).push(art);
      }
      artifactsByMessage.set(list, byMessage);
    }
    return byMessage.get(mid) || [];
  }
  const fileFactsCache = new WeakMap();
  const liveFileFactsByKey = new Map();
  const turnsMemoCache = new WeakMap();
  const turnsPrefixBySid = new Map();
  const completedItemFileSigCache = new WeakMap();
  function singleItemFileChangeSig(it, idx) {
    if (!it || typeof it !== 'object') return '';
    const st = it.status;
    const isCompleted = (st === 'completed' || st === 'done') && !it.error;
    const files = it.files, diffs = it.diffs;
    const hasF = Array.isArray(files) && files.length > 0;
    const hasD = Array.isArray(diffs) && diffs.length > 0;
    if (isCompleted && !hasF && !hasD) {
      const hit = completedItemFileSigCache.get(it);
      if (hit && hit.st === st && hit.outLen === (it.output ? it.output.length : 0) && hit.detLen === (it.detail ? it.detail.length : 0)) {
        return hit.idx === idx || !hit.sig ? hit.sig : '|' + (it.id || idx) + hit.tail;
      }
    }
    const t = it.type, k = it.kind;
    if (!hasF && !hasD && t !== 'write' && k !== 'write' && t !== 'edit' && k !== 'edit' && t !== 'fileChange' && k !== 'fileChange' && t !== 'delete' && k !== 'delete' && t !== 'move' && k !== 'move' && it.title !== 'mh_write_file' && it.summary !== 'mh_write_file') {
      if (isCompleted) completedItemFileSigCache.set(it, { st, outLen: it.output ? it.output.length : 0, detLen: it.detail ? it.detail.length : 0, idx, tail: '', sig: '' });
      return '';
    }
    let tail = ':' + (st || '') + ':' + (it.error ? 1 : 0) + ':' + (it.output ? it.output.length : 0) + ':' + (it.detail ? it.detail.length : 0);
    if (hasF) {
      for (let j = 0; j < files.length; j++) {
        const f = files[j];
        if (f) tail += ',' + (f.path || '') + '>' + (f.movePath || '') + ':' + (f.kind || '') + ':' + (f.diff ? f.diff.length : 0) + ':' + (f.oldText ? f.oldText.length : 0) + ':' + (f.newText ? f.newText.length : 0);
      }
    }
    if (hasD) {
      for (let j = 0; j < diffs.length; j++) {
        const d = diffs[j];
        if (d) tail += ';' + (d.path || '') + ':' + (d.oldText ? d.oldText.length : 0) + ':' + (d.newText ? d.newText.length : 0);
      }
    }
    const sig = '|' + (it.id || idx) + tail;
    if (isCompleted && !hasF && !hasD) {
      completedItemFileSigCache.set(it, { st, outLen: it.output ? it.output.length : 0, detLen: it.detail ? it.detail.length : 0, idx, tail, sig });
    }
    return sig;
  }
  function itemsFileChangeSig(items) {
    if (!Array.isArray(items) || !items.length) return '0';
    let out = '1';
    for (let i = 0; i < items.length; i++) {
      const part = singleItemFileChangeSig(items[i], i);
      if (part) out += part;
    }
    return out;
  }
  function fileFactsKey(s, m, c, loaded, capture, live) {
    const ex = m.execution;
    const mProj = m.project || (m.nativeRun && m.nativeRun.project) || '';
    const base = s.id + '|' + (s.project || '') + '|' + mProj + '|' + (m.status || '') + '|' + (m.finishedAt || '') + '|' +
      (ex && ex.turnDiff ? ex.turnDiff.length : 0) + '|' +
      (loaded ? (c.stamp || 0) + ':' + c.list.length : -1) + '|' +
      (c && c.truncated ? 1 : 0) + '|' + (c && c.error ? 1 : 0) + '|' +
      (capture ? (capture.basis || '') + ':' + (capture.baselineStatus || '') + ':' + (capture.truncated ? 1 : 0) + ':' + (Array.isArray(capture.ids) ? capture.ids.length : -1) : '');
    if (live) return base + '|L:' + itemsFileChangeSig(ex && ex.items) + ':' + itemsFileChangeSig(m.tools);
    return base + '|' + (ex && ex.items ? ex.items.length : 0) + '|' + (m.tools ? m.tools.length : 0);
  }
  function msgFactsKey(s, m, c, loaded) {
    const live = m.status === 'streaming' || m.status === 'stopping';
    const task = m.taskId && M.task ? M.task(m.taskId) : null;
    const capture = m.artifactCapture || (task && task.artifactCapture);
    return fileFactsKey(s, m, c, loaded, capture, live);
  }
  function fileFacts(s, m) {
    if (!s || !m || !MH.msg || !MH.msg.fileFacts) return { files: [], attempts: [] };
    const c = P.arts[s.id], loaded = !!(c && Array.isArray(c.list));
    const task = m.taskId && M.task ? M.task(m.taskId) : null;
    const capture = m.artifactCapture || task && task.artifactCapture;
    const live = m.status === 'streaming' || m.status === 'stopping';
    const memoKey = fileFactsKey(s, m, c, loaded, capture, live);
    if (!live) {
      const hit = fileFactsCache.get(m);
      if (hit && hit.key === memoKey) return hit.value;
    } else if (m.id) {
      const lkey = s.id + '|' + m.id;
      const hit = liveFileFactsByKey.get(lkey);
      if (hit && hit.key === memoKey) return hit.value;
    }
    const arts = loaded ? artifactsForMessage(c.list, m.id) : [];
    const complete = !!capture && capture.basis === 'turn-workspace-snapshot' && capture.baselineStatus === 'complete' && capture.truncated !== true && c && c.truncated !== true && !c.error;
    const snapshotFiles = [];
    arts.forEach(a => artFiles(a).forEach(f => snapshotFiles.push(Object.assign({}, f, { artifactId: a.id, revision: a.sha256 || null, source: 'artifact', ownerSessionId: s.id, project: s.project }))));
    const value = MH.msg.fileFacts(m, s, { ...(loaded && (arts.length || complete) ? { snapshotFiles } : {}), snapshotComplete: complete && loaded });
    if (!live) fileFactsCache.set(m, { key: memoKey, value });
    else if (m.id) {
      const lkey = s.id + '|' + m.id;
      if (liveFileFactsByKey.size >= 32 && !liveFileFactsByKey.has(lkey)) liveFileFactsByKey.delete(liveFileFactsByKey.keys().next().value);
      liveFileFactsByKey.set(lkey, { key: memoKey, value });
    }
    return value;
  }
  const sessionMsgsById = new WeakMap();
  function messageById(s, mid) {
    if (!s || !mid) return null;
    const msgs = s.messages;
    if (!msgs || !msgs.length) return null;
    let rec = sessionMsgsById.get(msgs);
    const len = msgs.length, first = msgs[0], last = msgs[len - 1];
    if (!rec || rec.len !== len || rec.first !== first || rec.last !== last) {
      const map = new Map();
      for (let i = 0; i < len; i++) {
        const m = msgs[i];
        if (m && m.id) map.set(m.id, m);
      }
      rec = { len, first, last, map };
      sessionMsgsById.set(msgs, rec);
    }
    return rec.map.get(mid) || null;
  }
  function turnStat(sid, mid) {
    const files = turnFiles(sid, mid);
    if (!files) return null;
    let adds = 0, dels = 0;
    for (let i = 0; i < files.length; i++) { adds += files[i].adds || 0; dels += files[i].dels || 0; }
    return { files: files.length, adds, dels };
  }
  function turnFileFacts(sid, mid) {
    const s = sessionOf(sid), m = messageById(s, mid);
    return m ? fileFacts(s, m) : null;
  }

  /** 某一轮按快照的逐个文件（路径、状态、增删行数）；快照没读到返回 null。完成卡片逐行列文件用 */
  function turnFiles(sid, mid) {
    const s = sessionOf(sid), m = messageById(s, mid);
    return m ? fileFacts(s, m).files : null;
  }
  /** 这一轮能不能撤销：后端快照标了可撤销、任务还没撤销过 */
  function canRevert(sid, mid) {
    const c = P.arts[sid];
    return !!(c && artifactsForMessage(c.list, mid).some((x) => x.revertable === true));
  }
  function turnsBundle(s) {
    if (!s) return { turns: [], stat: { files: 0, adds: 0, dels: 0 } };
    const c = P.arts[s.id], loaded = !!(c && Array.isArray(c.list));
    const msgs = s.messages || [];
    const len = msgs.length;
    const lastMsg = len ? msgs[len - 1] : null;
    const lastKey = lastMsg && lastMsg.role === 'agent' ? msgFactsKey(s, lastMsg, c, loaded) : (lastMsg ? lastMsg.id + ':' + lastMsg.role : '');
    const envKey = s.id + '|' + (s.project || '') + '|' +
      (loaded ? (c.stamp || 0) + ':' + c.list.length : -1) + '|' +
      (c && c.truncated ? 1 : 0) + '|' + (c && c.error ? 1 : 0);
    const versioned = Number.isSafeInteger(s.rev) && s.rev > 0;
    const memoKey = envKey + '|' + (s.rev || 0) + '|' + (s.busy ? 1 : 0) + '|' + len + '|' + lastKey;
    const hit = turnsMemoCache.get(s);
    if (hit && hit.key === memoKey && hit.msgs === msgs && hit.lastMsg === lastMsg) return hit.value;
    // 流式增量快路径（版本化会话快照）：支持单智能体、多智能体并行群聊及尾部存在排队用户消息时的 O(1) 增量复用
    const prevRec = versioned ? turnsPrefixBySid.get(s.id) : null;
    if (prevRec && prevRec.envKey === envKey && prevRec.len === len && len > 0) {
      let sameFacts = true;
      let pendingUpdates = null;
      for (let i = 0; i < len; i++) {
        const curM = msgs[i], prevM = prevRec.refs[i];
        if (curM === prevM) continue;
        const curAgent = !!(curM && curM.role === 'agent');
        const prevAgent = !!(prevM && prevM.role === 'agent');
        if (!curAgent && !prevAgent) {
          (pendingUpdates || (pendingUpdates = [])).push([i, curM, undefined]);
          continue;
        }
        if (curAgent !== prevAgent || curM.id !== prevM.id) { sameFacts = false; break; }
        const prevFKey = prevRec.fkeys[i] !== undefined ? prevRec.fkeys[i] : (prevRec.fkeys[i] = msgFactsKey(s, prevM, c, loaded));
        const curFKey = msgFactsKey(s, curM, c, loaded);
        if (curFKey !== prevFKey) { sameFacts = false; break; }
        (pendingUpdates || (pendingUpdates = [])).push([i, curM, curFKey]);
      }
      if (sameFacts) {
        if (pendingUpdates) {
          for (let k = 0; k < pendingUpdates.length; k++) {
            const u = pendingUpdates[k];
            prevRec.refs[u[0]] = u[1];
            prevRec.fkeys[u[0]] = u[2];
          }
        }
        turnsMemoCache.set(s, { key: memoKey, msgs, lastMsg, value: prevRec.value });
        return prevRec.value;
      }
    }
    const out = [];
    const set = new Set();
    let round = 0, adds = 0, dels = 0;
    for (let i = 0; i < len; i++) {
      const m = msgs[i];
      if (!m || m.role !== 'agent') continue;
      round++;
      const facts = fileFacts(s, m);
      if (!facts.files.length && !facts.attempts.length) continue;
      out.push({ m, round, files: facts.files, attempts: facts.attempts });
      for (let j = 0; j < facts.files.length; j++) {
        const f = facts.files[j];
        set.add(f.ownerSessionId + '|' + slash(f.path));
        adds += f.adds || 0;
        dels += f.dels || 0;
      }
    }
    const value = { turns: out, stat: { files: set.size, adds, dels } };
    turnsMemoCache.set(s, { key: memoKey, msgs, lastMsg, value });
    if (versioned) {
      if (turnsPrefixBySid.size >= 16 && !turnsPrefixBySid.has(s.id)) turnsPrefixBySid.delete(turnsPrefixBySid.keys().next().value);
      turnsPrefixBySid.set(s.id, { envKey, len, refs: msgs.slice(), fkeys: new Array(len), value });
    }
    return value;
  }
  /** 每一轮（一条智能体回复）的改动 */
  function turns(s) { return turnsBundle(s).turns; }

  /** 标题栏用的改动文件数：有快照用快照，否则用执行记录 */
  function changeCount(s) { return turnsBundle(s).stat.files; }
  /** 概览卡「变更 +N −M」：与 changeCount 同一份按轮文件事实，增删行数逐轮累加（ChatGPT 概览的写法） */
  function changeStat(s) { return turnsBundle(s).stat; }

  /* ================= 产物模型：类型、按轮分组、版本 ================= */
  const nameOf = (a) => a.name || MH.basename(a.relPath || a.path || '');
  const extOf = (n) => { const m = /\.([a-z0-9]+)$/i.exec(String(n || '')); return m ? m[1].toLowerCase() : ''; };
  const slash = (p) => String(p || '').replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  const pathKey = (a) => slash(a.relPath || nameOf(a)).toLowerCase();
  const dirOf = (p) => { const x = slash(p); const i = x.lastIndexOf('/'); return i < 0 ? '' : x.slice(0, i + 1); };
  const contentUrl = (a) => a.preview || '/api/artifacts/' + enc(a.id) + '/content';
  const downloadUrl = (a) => { const u = contentUrl(a); return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'download=1'; };
  const RASTER = /^(png|jpe?g|gif|webp|bmp|ico|avif)$/;
  /** 产物能怎么看：web 网页、image 位图、svg 矢量图、md 文档、code 其他文本、binary 不能预览、deleted 已删除、none 没有保存内容 */
  function typeOf(a) {
    if (!a) return 'none';
    if (a.action === 'deleted' || a.deleted) return 'deleted';
    if (a.truncated) return 'none';
    const ext = extOf(nameOf(a));
    if (ext === 'html' || ext === 'htm' || ext === 'xhtml') return a.kind === 'binary' ? 'binary' : 'web';
    if (ext === 'svg') return 'svg';
    if (a.kind === 'image' || RASTER.test(ext)) return 'image';
    if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'md';
    return a.kind === 'text' ? 'code' : 'binary';
  }
  const canPreview = (a) => { const t = typeOf(a); return t === 'web' || t === 'image' || t === 'svg' || t === 'md' || t === 'code'; };
  const isText = (a) => { const t = typeOf(a); return t === 'web' || t === 'md' || t === 'code' || t === 'svg'; };
  /** 后端只对 png、jpeg、webp 按图片类型返回，这几种能直接给 img；SVG、GIF 等要先读成 data 地址 */
  const directImage = (a) => a.kind === 'image' && /^(png|jpe?g|webp)$/.test(extOf(nameOf(a)));
  const TYPE_ICON = { web: 'browser', image: 'image', svg: 'image', md: 'file-text', code: 'file-code', binary: 'file', deleted: 'trash', none: 'file' };
  const RANK = { web: 0, image: 1, svg: 1, md: 2, code: 3, binary: 4, none: 5, deleted: 6 };
  /** 同一轮里谁更值得先看：网页（index.html 最先）、图片、文档、代码 */
  const rankOf = (a) => RANK[typeOf(a)] * 2 + (typeOf(a) === 'web' && /^index\.html?$/i.test(nameOf(a)) ? 0 : 1);

  /** 这个任务的产物模型：groups 每组是一轮（一条智能体回复），按时间从早到晚，并行小组成员的轮次按完成时间插在中间；
      byId 产物 id → { a, g }；byPath 路径 → 各个版本（从早到晚）。产物内容或撤销状态变了才重建 */
  function lib(s) {
    const srcs = sources(s);
    const key = srcs.map((x) => {
      const c = P.arts[x.id];
      return x.id + ':' + (c && c.list ? c.stamp + '/' + c.list.length : '-') + ':' + M.sessionTasks(x.id).filter((t) => t.revertedAt).map((t) => t.id).join('.');
    }).join('|');
    const old = P.libs[s.id];
    if (old && old.key === key) return old;
    const own = [], kids = [];
    srcs.forEach((x, si) => {
      const c = P.arts[x.id];
      if (!c || !c.list || !c.list.length) return;
      const rounds = new Map();
      let n = 0;
      (x.messages || []).forEach((m) => { if (m.role === 'agent') rounds.set(m.id, { m, round: ++n }); });
      const local = new Map();
      c.list.forEach((a) => {
        const r = a.messageId ? rounds.get(a.messageId) : null;
        const k = x.id + '|' + (r ? r.m.id : a.taskId || '-');
        let g = local.get(k);
        if (!g) {
          const task = r && r.m.taskId ? M.task(r.m.taskId) : a.taskId ? M.task(a.taskId) : null;
          g = {
            key: k, sid: x.id, child: si > 0, m: r ? r.m : null, round: r ? r.round : 0, task, reverted: !!(task && task.revertedAt),
            at: String((task && task.finishedAt) || (r && (r.m.finishedAt || r.m.createdAt)) || a.createdAt || ''), arts: []
          };
          local.set(k, g);
          (si ? kids : own).push(g);
        }
        g.arts.push(a);
      });
    });
    own.sort((x, y) => (x.round || 1e9) - (y.round || 1e9));
    let last = '';
    own.forEach((g) => { if (g.at) last = g.at; else g.at = last; });
    kids.sort((x, y) => x.at.localeCompare(y.at));
    const groups = [];
    let j = 0;
    own.forEach((g) => { while (j < kids.length && kids[j].at && kids[j].at <= g.at) groups.push(kids[j++]); groups.push(g); });
    while (j < kids.length) groups.push(kids[j++]);
    const byId = new Map(), byPath = new Map();
    groups.forEach((g, i) => {
      g.ord = i;
      g.arts.sort((x, y) => rankOf(x) - rankOf(y) || pathKey(x).localeCompare(pathKey(y)));
      g.arts.forEach((a) => {
        byId.set(a.id, { a, g });
        const p = pathKey(a);
        if (!byPath.has(p)) byPath.set(p, []);
        byPath.get(p).push(a);
      });
    });
    P.libs[s.id] = { key, groups, byId, byPath, count: byPath.size };
    return P.libs[s.id];
  }
  const versionsOf = (L, a) => L.byPath.get(pathKey(a)) || [a];
  const groupOf = (L, a) => { const x = a && L.byId.get(a.id); return x ? x.g : null; };
  /** 这个路径现在的样子：最近一次没被撤销的版本 */
  function latestOf(L, a) {
    const vs = versionsOf(L, a);
    for (let i = vs.length - 1; i >= 0; i--) { const g = groupOf(L, vs[i]); if (!g || !g.reverted) return vs[i]; }
    return vs[vs.length - 1];
  }
  /** 默认预览：最近一轮（跳过已撤销的）里最值得看的；这一轮只改了样式、脚本或图片时，显示同目录里套上新文件的网页 */
  function defaultPick(L) {
    const show = (g) => g.arts.some(canPreview);
    const live = L.groups.filter((g) => !g.reverted && show(g));
    const pool = live.length ? live : L.groups.filter(show);
    if (!pool.length) return null;
    const R = pool[pool.length - 1];
    const best = R.arts.find(canPreview);
    if (typeOf(best) === 'web') return best;
    const dirs = new Set(R.arts.filter((a) => /^(css|js|mjs|png|jpe?g|gif|webp|svg|avif)$/.test(extOf(nameOf(a)))).map((a) => dirOf(a.relPath || nameOf(a)).toLowerCase()));
    let page = null;
    if (dirs.size) {
      L.byPath.forEach((vs) => {
        const a = latestOf(L, vs[0]);
        if (typeOf(a) !== 'web' || !dirs.has(dirOf(a.relPath || nameOf(a)).toLowerCase())) return;
        if (!page || rankOf(a) < rankOf(page)) page = a;
      });
    }
    return page || best;
  }
  /** 预览里现在显示的产物：用户选过的优先，否则按默认规则 */
  function current(s, L) {
    const id = prefs.pick[s.id];
    const hit = id ? L.byId.get(id) : null;
    return hit ? hit.a : defaultPick(L);
  }
  /** 标题栏可以显示的产物文件数（同一路径算一个；列表还没读到时按回复上记的产物数估计） */
  function fileCount(s) {
    s = typeof s === 'string' ? M.session(s) : s;
    if (!s) return 0;
    const srcs = sources(s);
    if (srcs.every((x) => P.arts[x.id] && P.arts[x.id].list)) return lib(s).count;
    let n = 0;
    srcs.forEach((x) => (x.messages || []).forEach((m) => { if (m.role === 'agent') n += (m.artifacts || []).length; }));
    return n;
  }

  /* ================= 渲染 ================= */
  const STATUS_TAG = { added: ['新建', 'is-added'], deleted: ['删除', 'is-deleted'], renamed: ['重命名', ''], modified: ['修改', ''] };
  function bytes(n) {
    if (n == null) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }
  function stat(adds, dels) {
    if (!adds && !dels) return '';
    return '<span class="pr-stat"><span class="is-add">+' + adds + '</span><span class="is-del">−' + dels + '</span></span>';
  }
  function splitPath(p) {
    const s = String(p || '').replace(/\\/g, '/');
    const i = s.lastIndexOf('/');
    return i < 0 ? { dir: '', name: s } : { dir: s.slice(0, i + 1), name: s.slice(i + 1) };
  }

  const tagHtml = (a) => { const tg = STATUS_TAG[a.action] || STATUS_TAG.modified; return '<span class="art-tag ' + tg[1] + '">' + tg[0] + '</span>'; };
  const readOnly = (s) => (s.executionMode || 'read-only') === 'read-only';
  /** 产物列表还在第一次读取 */
  const anyLoading = (s) => sources(s).some((x) => { const c = P.arts[x.id]; return !c || (c.loading && !c.list); });
  const viewOf = (a) => (P.artView[a.id] === 'source' ? 'source' : 'preview');
  /** 一轮的名字：「Codex · 第 1 轮 · 09:14」，团队步骤是「Claude Code · 第 2 步 · 审查」 */
  function roundName(g) {
    if (!g || !g.m) return '其他改动';
    return MH.engineName(g.m.engine) + ' · ' + turnLabel({ m: g.m, round: g.round }) + (g.reverted ? ' · 已撤销' : '');
  }
  function emptyHtml(icon, title, desc, extra) {
    return '<div class="pn-empty mh-empty is-compact"><span class="pn-empty-ic mh-empty-ic">' + MH.icon(icon) + '</span>' +
      '<b class="mh-empty-title">' + esc(title) + '</b>' +
      (desc ? '<span class="mh-empty-desc">' + desc + '</span>' : '') +
      (extra ? '<div class="mh-empty-actions">' + extra + '</div>' : '') + '</div>';
  }

  /* 头部：第一行页签和刷新、关闭；预览时第二行是当前文件（点开切换）和少量操作 */
  
  function afterHead() {
    if (MH.split && typeof MH.split.refreshDock === 'function') MH.split.refreshDock();
    if (MH.motion && typeof MH.motion.syncGliders === 'function' && P.head) MH.motion.syncGliders(P.head);
  }
  /* ================= 页签：像浏览器一样，打开的东西各占一个页签 =================
     每个任务记一份打开的页签（本机）：v:变更/文件/预览/产物/浏览器/任务/子智能体，f:项目文件，a:子智能体会话。
     概览、对话里的文件行、变更里的「打开文件」都在右栏开一个页签；关掉最后一个页签就收起右栏。 */
  const VIEW_META = { changes: ['变更', 'git-diff'], tree: ['文件', 'folder'], preview: ['预览', 'eye'], files: ['产物', 'layers'], browser: ['浏览器', 'globe'], plan: ['计划与队列', 'list'], agents: ['子智能体', 'users'] };
  const VIEW_ORDER = ['changes', 'tree', 'files', 'preview', 'plan', 'agents', 'browser'];
  const MAX_DOCS = 12;
  // Upload IDs are not workspace paths. Only reopen these tabs during the
  // current window's lifetime, after the message or draft supplied its metadata.
  const videoDocs = new Map();
  function fileDoc(target) {
    return 'f:' + enc(target.ownerSessionId) + '|' + enc(target.nativeSourceId || '') + '|' + enc(target.path);
  }
  function targetOfDoc(id, panelSid) {
    if (!id || !id.startsWith('f:')) return null;
    const saved = P.fileTargets[id] || prefs.fileTargets[id];
    if (saved && typeof saved === 'object' && typeof saved.path === 'string' && typeof saved.ownerSessionId === 'string') return saved;
    const parts = id.slice(2).split('|');
    if (parts.length === 3) {
      // Pruned metadata cannot prove the original project/native revision.
      // Never reconstruct ownership from today's session and read a same-name file.
      return null;
    }
    return { ownerSessionId: panelSid, path: id.slice(2), source: 'workspace' };
  }
  function targetSession(target) {
    const owner = target && sessionOf(target.ownerSessionId);
    if (!owner) return null;
    if (!target.nativeSourceId) return owner;
    return { ...owner, project: target.project, fileTarget: target };
  }
  const validDoc = (id) => typeof id === 'string' && id.length < 4200 && (videoDocs.has(id) || MH.panelWorkspace?.valid(id) || /^v:(changes|tree|preview|files|browser|plan|agents)$/.test(id) || /^[fcn]:[^\\:\x00-\x1f]+$/.test(id) || /^a:[A-Za-z0-9_-]{1,160}$/.test(id));
  function docsOf(sid) {
    let d = prefs.docs[sid];
    if (!d || typeof d !== 'object' || !Array.isArray(d.list)) d = prefs.docs[sid] = { list: [], active: null };
    d.list = d.list.filter(validDoc).filter((x, i, a) => a.indexOf(x) === i && (!videoDocs.has(x) || videoDocs.get(x).sid === sid));
    if (d.active && d.list.indexOf(d.active) < 0) d.active = d.list[0] || null;
    return d;
  }
  const viewOfTab = (tab) => (tab === 'agent' ? 'agents' : VIEW_META[tab] ? tab : 'preview');
  function docFor(tab, opts) {
    if (videoDocs.has(opts?.videoDoc)) return opts.videoDoc;
    if (tab === 'workspace' && MH.panelWorkspace) return MH.panelWorkspace.valid(opts?.workspaceDoc) ? opts.workspaceDoc : 'w:new';
    if (opts && opts.changeTarget) return 'c:' + enc(opts.changeTarget.ownerSessionId) + '|' + enc(opts.changeTarget.messageId || '');
    if (opts && opts.file) return opts.fileTarget ? fileDoc(opts.fileTarget) : 'f:' + slash(opts.file).replace(/^\/+/, '');
    if (opts && opts.agent && /^[A-Za-z0-9_-]{1,160}$/.test(opts.agent)) return 'a:' + opts.agent;
    if (opts && opts.nativeAgent) return 'n:' + opts.nativeAgent;
    return tab ? 'v:' + viewOfTab(tab) : null;
  }
  /** 打开一个页签：已经开着就切过去；replace 时替换当前页签（文件树里点文件是在当前页签里换文件） */
  function addDoc(sid, id, replace) {
    if (!sid || !validDoc(id)) return;
    const d = docsOf(sid);
    if (d.list.indexOf(id) < 0) {
      const at = d.list.indexOf(d.active);
      if (replace && at >= 0) d.list[at] = id;
      else d.list.splice(at < 0 ? d.list.length : at + 1, 0, id);
    }
    d.active = id;
    while (d.list.length > MAX_DOCS) {
      const [removed] = d.list.splice(d.list[0] === id ? 1 : 0, 1);
      videoDocs.delete(removed);
    }
    remember('docs', sid, d);
  }
  /** 把当前页签对应的状态放回各个视图：项目文件进文件工作区，子智能体进成员视图 */
  function applyDoc(s, id) {
    if (!id) return;
    const previousChange = P.changeTarget;
    P.changeTarget = null; P.changeError = null;
    if (id.startsWith('f:')) {
      MH.state.panel.tab = 'tree';
      const target = targetOfDoc(id, s.id), owner = targetSession(target);
      if (!owner || target.project && slash(target.project).toLowerCase() !== slash(owner.project).toLowerCase()) { P.fileError = '文件所属会话或项目已变化，请重新从原消息打开'; return; }
      P.fileError = null;
      const rec = treeRecord(owner);
      if (!(P.pf && P.pf.tree === rec && P.pf.path === target.path && !(P.pf.rec && P.pf.rec.state === 'paused'))) openPf(rec, target.path, target);
      if (P.pf) P.pf.docId = id;
    } else if (id.startsWith('c:')) {
      MH.state.panel.tab = 'changes';
      const target = P.fileTargets[id], owner = target && sessionOf(target.ownerSessionId);
      if (!target || !owner || slash(owner.project).toLowerCase() !== slash(target.project).toLowerCase()) { P.changeError = '变更所属会话或项目已变化，请从原消息重新打开'; return; }
      P.changeTarget = target; if (previousChange !== target) P.focus = target.messageId || null;
    } else if (videoDocs.has(id)) { MH.state.panel.tab = 'preview'; }
    else if (id.startsWith('w:')) { MH.state.panel.tab = 'workspace'; }
    else if (id.startsWith('a:')) { MH.state.panel.tab = 'agent'; P.agent = id.slice(2); P.nativeAgent = null; }
    else if (id.startsWith('n:')) { MH.state.panel.tab = 'agent'; P.nativeAgent = id.slice(2); P.agent = null; }
    else {
      const v = id.slice(2);
      MH.state.panel.tab = v;
      if (v === 'tree') {
        P.fileError = null;
        const rec = treeRecord(s);
        if (P.pf && P.pf.tree === rec) { if (P.pf.controller) P.pf.controller.abort(); P.pf = null; rec.selected = ''; rec.pane = 'tree'; rec.version++; }
      }
    }
  }
  const tabOfDoc = (id) => (!id ? null : videoDocs.has(id) ? 'preview' : id.startsWith('w:') ? 'workspace' : id.startsWith('f:') ? 'tree' : id.startsWith('c:') ? 'changes' : id.startsWith('a:') || id.startsWith('n:') ? 'agent' : id.slice(2));
  function ensureDoc(s) {
    const d = docsOf(s.id);
    // 别处直接改了 MH.state.panel.tab（自动打开预览、产物里点「预览」等）：跟着开对应的页签
    const tab = curTab();
    if (!d.active) addDoc(s.id, 'v:' + viewOfTab(tab));
    else if (P.applied && P.applied.sid === s.id && P.applied.tab !== tab && tabOfDoc(d.active) !== tab) addDoc(s.id, 'v:' + viewOfTab(tab));
    applyDoc(s, docsOf(s.id).active);
    P.applied = { sid: s.id, tab: curTab() };
    return docsOf(s.id);
  }
  const docsSig = (sid) => {
    const d = docsOf(sid);
    const nt = d.list.includes('v:browser') && typeof browserNativeTabs === 'function' ? browserNativeTabs(sid) : null;
    const brTabsSig = nt ? '|' + nt.brSid + ':' + nt.activeId + ':' + (nt.rec.busy ? 1 : 0) + ':' + nt.tabs.map((t) => (t.id || '') + '~' + (t.title || '') + '~' + (t.url || '')).join(',') : '';
    return d.list.join('\u0002') + '#' + d.active + brTabsSig;
  };
  /** 子智能体：并行小组成员（有自己的会话，可在右栏看）和原生协作成员（只有执行记录） */
  function resolveNativeAgent(s, id) {
    if (!s || !id) return null;
    if (MH.swarm && typeof MH.swarm.findNativeAgent === 'function') return MH.swarm.findNativeAgent(s, id);
    return M.nativeAgent ? M.nativeAgent(s, id) : null;
  }
  function agentsOf(s) {
    const base = M.agentProjection ? M.agentProjection(s) : {
      kids: s && M.childrenOf ? M.childrenOf(s.id) : [],
      native: M.nativeAgentsOf ? M.nativeAgentsOf(s) : [],
    };
    const native = MH.swarm && typeof MH.swarm.mergedNativeAgents === 'function'
      ? MH.swarm.mergedNativeAgents(s, base.native)
      : base.native;
    return { ...base, native, total: base.kids.length + native.length };
  }
  const LIVE_SUB_STATES = new Set(['running', 'working', 'preparing', 'queued', 'stopping', 'streaming']);
  const WAIT_SUB_STATES = new Set(['waiting']);
  const ENGINE_ORDER = { antigravity: 0, codex: 1, claude: 2, grok: 3, gemini: 4, kimi: 5, kimi2: 6, pi: 7, dsh: 8 };
  function normalizeSubEngine(raw) {
    const id = String(raw || '').trim().toLowerCase();
    if (!id) return 'other';
    if (id === 'agy' || id === 'antigravity-native') return 'antigravity';
    if (id === 'codex-native' || id === 'openai') return 'codex';
    if (id === 'claude-native') return 'claude';
    return id;
  }
  function subagentMemberLabel(s, ownerSessionId, engineId) {
    if (!s || !ownerSessionId || ownerSessionId === s.id) return '';
    const owner = (M.children && M.children.get(ownerSessionId)) || sessionOf(ownerSessionId);
    if (!owner) return '';
    let label = '';
    const mid = owner.groupLane && owner.groupLane.memberId;
    if (mid && Array.isArray(s.groupMembers)) {
      const hit = s.groupMembers.find((gm) => gm && (gm.id === mid || gm.memberId === mid));
      if (hit && hit.name) label = String(hit.name).trim();
    }
    if (!label && owner.title) label = String(owner.title).trim();
    if (!label) return '';
    const engName = MH.engineName ? String(MH.engineName(engineId) || '').trim().toLowerCase() : engineId;
    if (label.toLowerCase() === engName || label.toLowerCase() === String(engineId || '').toLowerCase()) return '';
    return label;
  }
  function agentsSummary(s) {
    const g = agentsOf(s);
    const swarm = MH.swarm && typeof MH.swarm.get === 'function' ? MH.swarm.get(s && s.id) : null;
    const byEngine = new Map();
    const bucketOf = (eng) => {
      let b = byEngine.get(eng);
      if (!b) {
        b = {
          engine: eng,
          name: (MH.engineName && MH.engineName(eng)) || eng,
          total: 0,
          live: 0,
          waiting: 0,
          failed: 0,
          done: 0,
          hasSwarm: false,
          swarm: null,
          kids: [],
          nonSwarmNative: [],
          swarmNative: [],
          memberLabels: new Set(),
        };
        byEngine.set(eng, b);
      }
      return b;
    };
    const kids = Array.isArray(g.kids) ? g.kids : [];
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (!c) continue;
      const parentSess = c.parentSessionId && c.parentSessionId !== s.id ? ((M.children && M.children.get(c.parentSessionId)) || sessionOf(c.parentSessionId)) : null;
      const eng = normalizeSubEngine(c.engine || (parentSess && parentSess.engine) || (s && s.engine));
      const b = bucketOf(eng);
      const st = M.sessionStatus ? M.sessionStatus(c).key : 'idle';
      b.total++;
      if (LIVE_SUB_STATES.has(st)) b.live++;
      else if (WAIT_SUB_STATES.has(st)) b.waiting++;
      else if (st === 'failed' || st === 'interrupted') b.failed++;
      else b.done++;
      const ml = subagentMemberLabel(s, c.parentSessionId, eng);
      if (ml) b.memberLabels.add(ml);
      b.kids.push({ item: c, state: st, memberLabel: ml, idx: i });
    }
    const native = Array.isArray(g.native) ? g.native : [];
    for (let i = 0; i < native.length; i++) {
      const x = native[i];
      if (!x) continue;
      const isSw = Boolean(x.isSwarm || String(x.nativeThreadId || '').startsWith('swarm:'));
      const isMon = Boolean((x.swarmMember && x.swarmMember.isMonitor) || x.role === 'monitor' || /^monitor(?:-\d+)?$/.test(String(x.title || '')));
      const ownerSess = x.ownerSessionId && x.ownerSessionId !== s.id ? ((M.children && M.children.get(x.ownerSessionId)) || sessionOf(x.ownerSessionId)) : null;
      const eng = normalizeSubEngine(isSw ? 'antigravity' : (x.engine || x.source || (ownerSess && ownerSess.engine) || (s && s.engine)));
      const b = bucketOf(eng);
      const st = String(x.state || 'unknown');
      b.total++;
      if (!isMon && LIVE_SUB_STATES.has(st)) b.live++;
      else if (WAIT_SUB_STATES.has(st)) b.waiting++;
      else if (st === 'failed' || st === 'interrupted') b.failed++;
      else b.done++;
      const ml = subagentMemberLabel(s, x.ownerSessionId, eng);
      if (ml) b.memberLabels.add(ml);
      if (isSw) b.swarmNative.push({ item: x, state: st, memberLabel: ml, idx: i });
      else b.nonSwarmNative.push({ item: x, state: st, memberLabel: ml, idx: i });
    }
    if (swarm && swarm.available) {
      const b = bucketOf('antigravity');
      b.hasSwarm = true;
      b.swarm = swarm;
    }
    const engines = Array.from(byEngine.values()).sort((a, b) =>
      ((b.live > 0 ? 1 : 0) - (a.live > 0 ? 1 : 0)) ||
      (b.live - a.live) ||
      ((ENGINE_ORDER[a.engine] ?? 99) - (ENGINE_ORDER[b.engine] ?? 99)) ||
      (b.total - a.total) ||
      a.engine.localeCompare(b.engine)
    );
    const liveCount = engines.reduce((acc, e) => acc + e.live, 0);
    return { g, swarm, total: g.total, liveCount, engines, byEngine };
  }
  function agHeadSig(s) {
    const sum = agentsSummary(s);
    return sum.liveCount + '/' + sum.total + ':' + sum.engines.map((e) => e.engine + '=' + e.live + '/' + e.total).join(',');
  }
  const agentInPanel = (session, id) => M.agentProjection ? M.agentProjection(session).kids.find(row => row.id === id) : M.session(id);
  function docLabel(s, id, L) {
    if (videoDocs.has(id)) return { label: videoDocs.get(id).name, icon: 'play', tip: videoDocs.get(id).name };
    if (id.startsWith('w:')) return MH.panelWorkspace.label(s.id, id);
    if (id.startsWith('f:')) { const target = targetOfDoc(id, s.id), p = target ? target.path : ''; const owner = target && sessionOf(target.ownerSessionId); return { label: MH.basename(p) || p || '文件（需重新打开）', filePath: p, icon: /\.(md|markdown)$/i.test(p) ? 'file-text' : /\.(png|jpe?g|gif|webp|ico|svg)$/i.test(p) ? 'image' : 'file-code', tip: (owner && owner.id !== s.id ? (owner.title || '子会话') + ' · ' : '') + p }; }
    if (id.startsWith('c:')) { const target = P.fileTargets[id], owner = target && sessionOf(target.ownerSessionId); return { label: owner && owner.id !== s.id ? (owner.title || '子会话') + ' · 变更' : '本轮变更', icon: 'git-diff' }; }
    if (id.startsWith('a:')) { const c = agentInPanel(s,id.slice(2)); const rawLbl = c ? (c.title || MH.engineName(c.engine)) : '子智能体'; const lbl = String(rawLbl).replace(/^子(?:代理|任务)\s*#?\d+\s*[:：·\-]\s*/, '') || rawLbl; return { label: lbl, tile: null, icon: 'users', tip: c ? lbl : '' }; }
    if (id.startsWith('n:')) { const child = resolveNativeAgent(s, id.slice(2)); return { label: child?.title || '原生子智能体', tile: null, icon: 'users', tip: child ? '只读协作摘要 · ' + child.nativeThreadId : '协作记录已不可用' }; }
    const v = id.slice(2), meta = VIEW_META[v] || ['页面', 'file'];
    if (v === 'agents') {
      const sum = agentsSummary(s);
      if (!sum.total) return { label: meta[0], icon: meta[1], n: 0 };
      const breakdown = sum.engines.map((e) => e.name + ' ' + e.total).join(' · ');
      if (sum.liveCount > 0) {
        return {
          label: meta[0],
          icon: meta[1],
          n: sum.liveCount + '/' + sum.total,
          nLive: true,
          tip: '进行中 ' + sum.liveCount + ' · 累计 ' + sum.total + (breakdown ? '（' + breakdown + '）' : ''),
        };
      }
      return {
        label: meta[0],
        icon: meta[1],
        n: sum.total,
        nMuted: true,
        tip: '累计 ' + sum.total + (breakdown ? '（' + breakdown + '）' : ''),
      };
    }
    const n = v === 'changes' ? changeCount(s) : v === 'files' ? L.count : v === 'plan' ? activeTasks(s) : 0;
    return { label: meta[0], icon: meta[1], n };
  }
  function docTabHtml(s, id, on, L) {
    if (id === 'v:browser' && typeof browserNativeTabs === 'function') {
      const nt = browserNativeTabs(s.id);
      if (nt) {
        const disabled = nt.rec.busy ? ' disabled' : '';
        return nt.tabs.map((bt) => {
          const isAct = on && bt.id === nt.activeId;
          const host = typeof browserHostOf === 'function' ? browserHostOf(bt.url) : '';
          const label = (bt.title && String(bt.title).trim()) || host || '新标签页';
          const glyph = host
            ? '<span class="pn-tab-favicon" aria-hidden="true">' + esc(host.charAt(0).toUpperCase()) + '</span>'
            : MH.icon('globe', 'pn-tab-ic');
          return '<span class="pn-doc is-br-tab' + (isAct ? ' is-on' : '') + '" data-doc-wrap="v:browser" data-br-tab-id="' + esc(bt.id) + '">' +
            '<button class="pn-tab" type="button" role="tab" data-action="pn-br-tab-switch" data-tab="browser" data-doc="v:browser" data-browser-sid="' + esc(nt.brSid) + '" data-generation="' + esc(nt.data.generation || '') + '" data-tab-id="' + esc(bt.id) + '" aria-selected="' + isAct + '" aria-controls="pn-body" tabindex="' + (isAct ? '0' : '-1') + '" title="' + esc(label + (bt.url ? '\n' + bt.url : '')) + '"' + (isAct ? ' id="pn-tab-browser"' : '') + disabled + '>' +
            glyph + '<span class="pn-tab-label">' + esc(label) + '</span></button>' +
            '<button class="pn-doc-x" type="button" data-action="pn-br-tab-close" data-doc="v:browser" data-browser-sid="' + esc(nt.brSid) + '" data-generation="' + esc(nt.data.generation || '') + '" data-tab-id="' + esc(bt.id) + '" tabindex="-1" aria-label="' + esc('关闭标签页：' + label) + '"' + disabled + '>' + MH.icon('x') + '</button></span>';
        }).join('');
      }
    }
    const x = docLabel(s, id, L);
    const tab = tabOfDoc(id);
    const tabIc = x.tile ? MH.tile(x.tile, 14) : (x.filePath && MH.fileBadge ? MH.fileBadge(x.filePath, 'pn-tab-ic') : MH.icon(x.icon, 'pn-tab-ic'));
    return '<span class="pn-doc' + (on ? ' is-on' : '') + '" data-doc-wrap="' + esc(id) + '">' +
      '<button class="pn-tab" type="button" role="tab" data-action="pn-tab" data-tab="' + tab + '" data-doc="' + esc(id) + '" aria-selected="' + on + '" aria-controls="pn-body" tabindex="' + (on ? '0' : '-1') + '"' +
      (x.tip ? ' title="' + esc(x.tip) + '"' : '') + (on ? ' id="pn-tab-' + tab + '"' : '') + '>' +
      tabIc + '<span class="pn-tab-label">' + esc(x.label) + '</span>' + (x.n ? '<span class="count' + (x.nLive ? ' is-live' : x.nMuted ? ' is-muted' : '') + '">' + esc(String(x.n)) + '</span>' : '') + '</button>' +
      '<button class="pn-doc-x" type="button" data-action="pn-doc-x" data-doc="' + esc(id) + '" tabindex="-1" aria-label="' + esc('关闭页签：' + x.label) + '">' + MH.icon('x') + '</button></span>';
  }
  function headHtml(s, tab, L, a) {
    const nFiles = L.count;
    const title = (s && (s.title || '新任务')) || '';
    const d = docsOf(s.id);
    return '<div class="pn-titlebar' + (tab === 'browser' ? ' is-browser' : '') + '">' +
      '<span class="pn-title" data-pn-title hidden>' + esc(title) + '</span>' +
      '<div class="pn-tabs has-mh-glide" role="tablist" aria-label="侧边面板页签" data-glide="pill" data-glide-key="pn-tabs">' + d.list.map((id) => docTabHtml(s, id, id === d.active, L)).join('') + '</div>' +
      '<button class="icon-btn icon-btn-sm pn-doc-add" type="button" data-action="pn-add" data-tip="打开新页签" aria-label="打开新页签">' + MH.icon('plus') + '</button>' +
      '<span class="pn-head-gap"></span>' +
      (tab === 'files' && nFiles ? '<a class="btn btn-ghost btn-sm pn-zip" href="/api/sessions/' + enc(s.id) + '/artifacts/download" download data-tip="把这个任务的产物打包成 ZIP 下载" aria-label="下载全部产物（ZIP）">' +
        MH.icon('download') + '<span class="pn-zip-label">下载全部</span></a>' : '') +
      '<span class="pn-title-pin" data-pn-pin></span>' +
      (tab === 'browser' ? '' : '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-refresh" data-tip="重新读取" aria-label="重新读取">' + MH.icon('refresh') + '</button>') +
      '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-close" data-tip="关闭侧边面板" aria-label="关闭侧边面板">' + MH.icon('x') + '</button>' +
      '</div>' +
      (tab === 'preview' && a ? ctxHtml(L, a) : '');
  }

  function ctxHtml(L, a) {
    const t = typeOf(a);
    const sp = splitPath(a.relPath || nameOf(a));
    const sub = [sp.dir.replace(/\/$/, ''), roundName(groupOf(L, a))].filter(Boolean).join(' · ');
    const vs = versionsOf(L, a), vi = vs.indexOf(a);
    const view = viewOf(a);
    let h = '<div class="pn-ctx">' +
      '<button class="pv-file" type="button" data-action="pn-pick" aria-haspopup="menu" aria-expanded="false" aria-label="' + esc('切换预览的文件，现在是 ' + sp.name) + '">' +
      '<span class="pv-file-ic" data-type="' + t + '">' + MH.icon(TYPE_ICON[t]) + '</span>' +
      '<span class="pv-file-main"><span class="pv-file-name">' + esc(sp.name) + '</span>' + (sub ? '<span class="pv-file-sub">' + esc(sub) + '</span>' : '') + '</span>' +
      MH.icon('chevron-down', 'pv-file-chev') + '</button>';
    // 同一个文件被改过好几轮：像 Claude 的产物一样可以前后翻版本
    if (vs.length > 1 && vi >= 0) {
      const step = (x, icon, label) => '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-show" data-id="' + esc(x ? x.id : '') + '"' + (x ? '' : ' disabled') +
        ' data-tip="' + label + '" aria-label="' + label + '">' + MH.icon(icon) + '</button>';
      h += '<span class="pv-ver" role="group" aria-label="版本">' + step(vs[vi - 1], 'chevron-left', '上一版') +
        '<span class="pv-ver-n" data-tip="' + esc('第 ' + (vi + 1) + ' 版，共 ' + vs.length + ' 版') + '">' + (vi + 1) + '/' + vs.length + '</span>' + step(vs[vi + 1], 'chevron-right', '下一版') + '</span>';
    }
    h += '<span class="pn-head-gap"></span>';
    if (t === 'web' || t === 'md') {
      const seg = (v, label) => '<button type="button" data-action="pn-art-view" data-id="' + esc(a.id) + '" data-view="' + v + '" aria-pressed="' + (view === v) + '">' + label + '</button>';
      h += '<span class="pn-seg" role="group" aria-label="显示方式">' + seg('preview', '预览') + seg('source', '源码') + '</span>';
    }
    if (isText(a)) h += '<button class="icon-btn" type="button" data-action="pn-art-copy" data-id="' + esc(a.id) + '" data-tip="复制内容" aria-label="复制内容">' + MH.icon('copy') + '</button>';
    if (t !== 'deleted' && t !== 'none') h += '<a class="icon-btn" href="' + esc(downloadUrl(a)) + '" download data-tip="下载" aria-label="下载">' + MH.icon('download') + '</a>';
    h += '<button class="icon-btn" type="button" data-action="pn-pv-more" data-id="' + esc(a.id) + '" aria-haspopup="menu" aria-label="更多操作">' + MH.icon('more') + '</button>';
    return h + '</div>';
  }

  function turnLabel(t) {
    const task = t.m.taskId ? M.task(t.m.taskId) : null;
    const wf = task && task.workflowId ? M.workflow(task.workflowId) : null;
    const parts = [];
    if (wf && task.stepIndex != null) {
      const step = wf.steps[task.stepIndex] || {};
      parts.push('第 ' + (task.stepIndex + 1) + ' 步' + (step.role || step.title ? ' · ' + (step.role || step.title) : ''));
    } else parts.push('第 ' + t.round + ' 轮');
    if (task && task.finishedAt) parts.push(MH.ago(task.finishedAt));
    return parts.join(' · ');
  }

  function fileHtml(f, many) {
    const actHtml = f.path ? '<button class="icon-btn icon-btn-xs diff-open-btn" type="button" data-action="pn-ch-open-file" data-owner="' + esc(f.ownerSessionId || P.sid) + '" data-source="' + esc(f.source || 'workspace') + '" data-artifact="' + esc(f.artifactId || '') + '" data-path="' + esc(f.path) + '" data-tip="打开文件预览" aria-label="打开文件预览">' + MH.icon('arrow-up-right') + '</button>' : '';
    if (f.hunks && f.hunks.length && MH.diff) return MH.diff.renderFile(f, { maxLines: 240, collapsed: P.ch.foldAll || many, wrap: wrapOn(), actions: actHtml });
    const copyPathBtn = f.path ? '<button class="icon-btn icon-btn-xs diff-copy-path" type="button" data-action="diff-copy-path" data-path="' + esc(f.path) + '" data-tip="复制相对路径" aria-label="复制相对路径"><span class="am-copy-ic">' + MH.icon('copy', 'ic-xs') + MH.icon('check', 'ic-xs am-copy-ok') + '</span></button>' : '';
    const tag = STATUS_TAG[f.status] || STATUS_TAG.modified;
    const sp = splitPath(f.path);
    return '<div class="pn-file-note" data-path="' + esc(f.path || '') + '">' + MH.icon(f.status === 'deleted' ? 'trash' : 'file', 'ic-sm') +
      '<span class="pn-file-path mono"><span class="t-3">' + esc(sp.dir) + '</span>' + esc(sp.name) + '</span>' +
      '<span class="art-tag ' + tag[1] + '">' + tag[0] + '</span>' + copyPathBtn + actHtml +
      (f.note ? '<span class="pn-file-why">' + esc(f.note) + '</span>' : '') + '</div>';
  }
  function attemptFilesHtml(files) {
    return (files || []).length ? '<div class="pn-note">写入尝试（未确认改动）</div>' + files.map(f => '<div class="pn-file-note"><span class="mono">' + esc(f.path) + '</span><span>' + esc(f.note || '尚无成功写入证据') + '</span></div>').join('') : '';
  }
  const gitKey = s => JSON.stringify([s.id, P.ch.scope, P.ch.scope === 'branch' ? P.ch.baseRef : 'HEAD']);
  function gitList(s, force) {
    const key = gitKey(s), old = P.gitDiffs[key];
    if (old && !force) return old;
    const rec = P.gitDiffs[key] = { sid: s.id, scope: P.ch.scope, baseRef: P.ch.baseRef, loading: true, files: [], details: {}, error: null };
    P.fileVersions[s.id] = fileVersion(s.id);
    MH.api.get('/api/sessions/' + enc(s.id) + '/git-diff' + MH.api.qs({ scope: rec.scope, ...(rec.scope === 'branch' ? { baseRef: rec.baseRef } : {}) }))
      .then(data => { if (P.gitDiffs[key] !== rec) return; if (!data || data.scope !== rec.scope || !Array.isArray(data.files)) throw new Error('Git 比较响应与范围不一致'); rec.data = data; rec.files = data.files; }, error => { rec.error = error.message || '读取失败'; })
      .catch(error => { rec.error = error.message || '读取失败'; })
      .finally(() => { rec.loading = false; if (P.gitDiffs[key] === rec && (P.sid === s.id || P.changeTarget && P.changeTarget.ownerSessionId === s.id)) render(true); });
    return rec;
  }
  function loadGitFile(s, path) {
    const rec = gitList(s), key = gitKey(s), existing = rec.details[path];
    if (rec.stale) { MH.toast('工作区已变化，请重新读取比较'); return; }
    if (!rec.data || existing && (existing.loading || existing.data)) return;
    const detail = rec.details[path] = { loading: true };
    const q = { scope: rec.scope, path, ...(rec.scope === 'branch' ? { baseRef: rec.baseRef } : {}), expectedHeadRevision: rec.data.headRevision, expectedBaseRevision: rec.data.baseRevision, ...(rec.data.workspaceRevision ? { expectedWorkspaceRevision: rec.data.workspaceRevision } : {}) };
    MH.api.get('/api/sessions/' + enc(s.id) + '/git-diff' + MH.api.qs(q))
      .then(data => { if (P.gitDiffs[key] === rec) detail.data = data; }, error => { detail.error = error.message || '读取差异失败'; })
      .finally(() => { detail.loading = false; if (P.gitDiffs[key] === rec && (P.sid === s.id || P.changeTarget && P.changeTarget.ownerSessionId === s.id)) render(true); });
  }
  function gitChangesHtml(s) {
    const rec = gitList(s), data = rec.data;
    const title = rec.scope === 'workspace' ? '当前工作区' : '分支提交比较';
    const toolbar = '<div class="pn-ch-toolbar"><button class="pn-ch-scope" type="button" data-action="pn-ch-scope" aria-haspopup="menu">' + esc(title) + MH.icon('chevron-down') + '</button><span class="pn-head-gap"></span>' +
      (rec.scope === 'branch' ? '<button class="btn btn-plain btn-sm" type="button" data-action="pn-git-base">基线：' + esc(rec.baseRef) + '</button>' : '') + '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-refresh" aria-label="重新读取变更">' + MH.icon('refresh') + '</button></div>';
    if (rec.loading) return toolbar + loadingHtml();
    if (rec.stale) return toolbar + emptyHtml('git-diff', '工作区已变化', '请点击重新读取变更后查看当前比较。');
    if (rec.error) return toolbar + emptyHtml('alert-circle', '没能读取 Git 比较', esc(rec.error));
    const selected = P.ch.selectedPath && rec.files.find(f => f.path === P.ch.selectedPath);
    const detail = selected && rec.details[selected.path];
    let content = selected ? '<div class="pn-note">' + esc(selected.path) + '</div>' : emptyHtml('git-diff', rec.files.length ? '选择一个文件查看差异' : '此比较范围没有变更', '');
    if (detail) {
      if (detail.loading) content += loadingHtml();
      else if (detail.error) content += '<div class="pn-note is-err">' + esc(detail.error) + '。请重新读取比较列表后再试。</div>';
      else {
        const raw = detail.data && (detail.data.files || [detail.data.file]).find(f => f && f.path === selected.path);
        const diff = detail.data && detail.data.diff || raw && raw.diff;
        const parsed = raw && diff && MH.msg && MH.msg.parseFiles ? MH.msg.parseFiles([{ path: raw.path, diff }], s) : [];
        content += parsed.length ? parsed.map(f => fileHtml(Object.assign({}, f, { ownerSessionId: s.id, source: 'workspace' }), false)).join('') : '<div class="pn-note">' + esc(detail.data && detail.data.note || raw && raw.note || '此文件没有可显示的文本差异') + '</div>';
      }
    }
    const rows = rec.files.map(f => '<button class="pn-ch-file' + (selected && selected.path === f.path ? ' is-selected' : '') + '" type="button" data-action="pn-git-file" data-path="' + esc(f.path) + '"><span class="pn-ch-fname">' + esc(f.path) + '</span><span class="pn-ch-fstat">' + (f.binary ? '二进制' : f.adds == null || f.dels == null ? '行数未核对' : '+' + f.adds + ' −' + f.dels) + '</span></button>').join('');
    return '<div class="pn-ch-root">' + toolbar + '<div class="pn-note">' + esc(data && data.comparison || (rec.scope === 'workspace' ? 'HEAD → 当前工作区（含安全未跟踪文件）' : '基线 merge-base → HEAD（不含当前工作区）')) + '</div>' +
      (data && data.truncated ? '<div class="pn-note">比较超过预算，仅显示已返回部分；限制：最多 500 个路径，单文件差异 256 KiB。</div>' : '') +
      '<div class="pn-ch-workspace has-aside"><div class="pn-ch-main">' + content + '</div><aside class="pn-ch-aside"><div class="pn-ch-sec-head">' + rec.files.length + ' 个文件</div><div class="pn-ch-tree-scroll">' + rows + '</div></aside></div></div>';
  }

  function changedTreeHtml(files) {
    const q = (P.ch.query || '').trim().toLowerCase();
    const filtered = files.filter((f) => !q || String(f.path || '').toLowerCase().includes(q));
    if (!filtered.length) return '<div class="pn-tree-note">' + (files.length ? '没有匹配的文件' : '暂无已更改的文件') + '</div>';
    const dirs = new Map(), rootFiles = [];
    filtered.forEach((f) => {
      const sp = splitPath(f.path);
      const d = sp.dir.replace(/\/$/, '');
      if (!d) rootFiles.push({ f, name: sp.name });
      else { if (!dirs.has(d)) dirs.set(d, []); dirs.get(d).push({ f, name: sp.name }); }
    });
    const badgeOf = (st) => st === 'added' ? ['A+', 'is-add'] : st === 'deleted' ? ['D−', 'is-del'] : st === 'renamed' ? ['R→', 'is-ren'] : ['M↓', 'is-mod'];
    const rowOf = (f, name, depth) => {
      const b = badgeOf(f.status);
      const sel = P.ch.selectedPath === f.path;
      const stText = (f.adds ? '<span class="is-add">+' + f.adds + '</span>' : '') + (f.dels ? '<span class="is-del">−' + f.dels + '</span>' : (!f.adds ? '<span class="is-add">+0</span>' : ''));
      return '<button class="pn-ch-file' + (sel ? ' is-selected' : '') + '" type="button" data-action="pn-ch-pick-file" data-path="' + esc(f.path) + '" style="--ch-depth:' + depth + '" title="' + esc(f.path) + '">' +
        '<span class="pn-ch-badge ' + b[1] + '">' + b[0] + '</span>' +
        '<span class="pn-ch-fname">' + esc(name) + '</span>' +
        '<span class="pn-ch-fstat">' + stText + '</span>' +
        '<span class="pn-ch-fplus" aria-hidden="true">+</span></button>';
    };
    let out = '';
    dirs.forEach((list, dirName) => {
      const collapsed = P.ch.collapsedDirs.has(dirName);
      out += '<button class="pn-ch-dir" type="button" data-action="pn-ch-dir-toggle" data-dir="' + esc(dirName) + '" aria-expanded="' + (!collapsed) + '">' +
        '<span class="pn-tree-chevron">' + MH.icon('chevron-right') + '</span>' +
        '<span class="pn-ch-dirname">' + esc(dirName) + '</span><span class="pn-ch-sec-dot"></span></button>' +
        '<div class="pn-ch-dir-body' + (collapsed ? ' is-collapsed' : '') + '" data-dir-body="' + esc(dirName) + '"' + (collapsed ? ' inert' : '') + '><div class="pn-ch-dir-in">' +
        list.map((item) => rowOf(item.f, item.name, 1)).join('') + '</div></div>';
    });
    rootFiles.forEach((item) => { out += rowOf(item.f, item.name, 0); });
    return out;
  }

  function changesHtml(s) {
    if (P.ch.scope === 'workspace' || P.ch.scope === 'branch') return gitChangesHtml(s);
    const ts = turns(s);
    const c = P.arts[s.id];
    if (c && c.loading && !c.list && !ts.length) return loadingHtml();
    if (P.focus && ts.some((t) => t.m.id === P.focus)) P.ch.scope = P.focus;
    let activeTurns = [];
    let scopeLabel = '上一轮';
    if (ts.length) {
      if (P.ch.scope === 'all') {
        activeTurns = ts.slice().reverse();
        scopeLabel = '全部轮次 (' + ts.length + ')';
      } else {
        const found = P.ch.scope !== 'latest' ? ts.find((t) => t.m.id === P.ch.scope) : null;
        const pick = found || ts[ts.length - 1];
        activeTurns = [pick];
        scopeLabel = found ? turnLabel(pick) : '上一轮';
      }
    }
    let scopeAdds = 0, scopeDels = 0;
    const byPath = new Map();
    activeTurns.slice().reverse().forEach((t) => {
      t.files.forEach((f) => {
        scopeAdds += f.adds || 0;
        scopeDels += f.dels || 0;
        if (!f.path) return;
        const prev = byPath.get(f.path);
        if (!prev) byPath.set(f.path, { path: f.path, status: f.status || 'modified', adds: f.adds || 0, dels: f.dels || 0 });
        else { prev.adds += f.adds || 0; prev.dels += f.dels || 0; prev.status = f.status || prev.status; }
      });
    });
    const treeFiles = Array.from(byPath.values());
    P.ch.lastTreeFiles = treeFiles;
    const singleTurn = activeTurns.length === 1 ? activeTurns[0] : (ts.length ? ts[ts.length - 1] : null);
    const singleTask = singleTurn && singleTurn.m.taskId ? M.task(singleTurn.m.taskId) : null;
    const canRevertSingle = singleTask && !singleTask.revertedAt && canRevert(s.id, singleTurn.m.id);
    const toolbar = '<div class="pn-ch-toolbar">' +
      '<button class="pn-ch-scope" type="button" data-action="pn-ch-scope" aria-haspopup="menu" aria-expanded="false">' +
      '<span class="pn-ch-scope-label">' + esc(scopeLabel) + '</span>' + MH.icon('chevron-down', 'pn-ch-chev') +
      '<span class="pn-ch-scope-stat tnum"><span class="is-add">+' + scopeAdds + '</span><span class="is-del">−' + scopeDels + '</span></span></button>' +
      '<span class="pn-head-gap"></span>' +
      '<div class="pn-ch-tools" role="toolbar" aria-label="变更操作">' +
      (singleTurn ? '<button class="icon-btn icon-btn-sm pn-ch-tool" type="button" data-action="pn-goto" data-mid="' + esc(singleTurn.m.id) + '" data-tip="在对话中定位这一轮" aria-label="在对话中定位这一轮">' + MH.icon('arrow-up-right') + '</button>' : '') +
      '<button class="icon-btn icon-btn-sm pn-ch-tool" type="button" data-action="pn-refresh" data-tip="重新读取变更" aria-label="重新读取变更">' + MH.icon('refresh') + '</button>' +
      (canRevertSingle ? '<button class="icon-btn icon-btn-sm pn-ch-tool" type="button" data-action="pn-revert" data-task="' + esc(singleTask.id) + '" data-tip="撤销这一轮改动" aria-label="撤销这一轮改动">' + MH.icon('undo') + '</button>' : '') +
      '<button class="icon-btn icon-btn-sm pn-ch-tool" type="button" data-action="pn-ch-fold-all" data-tip="' + (P.ch.foldAll ? '展开全部差异' : '折叠全部差异') + '" aria-label="折叠或展开全部差异">' + MH.icon('chevrons-ud') + '</button>' +
      '<button class="icon-btn icon-btn-sm pn-ch-tool' + (wrapOn() ? ' is-on' : '') + '" type="button" data-action="cv-wrap" aria-pressed="' + wrapOn() + '" data-tip="' + (wrapOn() ? '自动换行：开' : '自动换行：关') + '" aria-label="自动换行">' + MH.icon('list') + '</button>' +
      '<button class="icon-btn icon-btn-sm pn-ch-tool pn-ch-tree-btn' + (P.ch.treeOpen ? ' is-on' : '') + '" type="button" data-action="pn-ch-tree-toggle" aria-pressed="' + P.ch.treeOpen + '" data-tip="' + (P.ch.treeOpen ? '收起已更改的文件树' : '展开已更改的文件树') + '" aria-label="切换已更改的文件树">' + MH.icon('folder') + '</button>' +
      '</div></div>';

    let mainHtml = '';
    if (c && c.error) mainHtml += '<div class="pn-note is-err">' + MH.icon('alert-circle', 'ic-sm') + '<span>产物快照读取失败：' + esc(c.error) + '，下面只显示执行记录里的补丁。</span></div>';
    else if (c && c.truncated && c.note) mainHtml += '<div class="pn-note">' + MH.icon('info', 'ic-sm') + '<span>' + esc(c.note) + '</span></div>';

    if (!ts.length) {
      mainHtml += emptyHtml('git-diff', '还没有文件改动', esc('智能体修改项目文件后，每一轮的改动会按时间列在这里。') +
        (readOnly(s) ? '<br>' + esc('这个任务目前是只读模式，智能体不会修改文件。') : ''),
        '<button class="btn btn-plain btn-sm" type="button" data-action="pn-tab" data-tab="tree">' + MH.icon('folder') + '浏览项目文件树</button>');
    } else if (activeTurns.length === 1) {
      const t = activeTurns[0];
      const task = t.m.taskId ? M.task(t.m.taskId) : null;
      const many = t.files.length > 8;
      mainHtml += '<section class="pn-group is-single' + (task && task.revertedAt ? ' is-reverted' : '') + '" data-mid="' + esc(t.m.id) + '">' +
        '<div class="pn-files">' + t.files.map((f) => fileHtml(f, many)).join('') + attemptFilesHtml(t.attempts) + '</div></section>';
    } else {
      activeTurns.forEach((t) => {
        let a = 0, d = 0;
        t.files.forEach((f) => { a += f.adds || 0; d += f.dels || 0; });
        const many = t.files.length > 6;
        const task = t.m.taskId ? M.task(t.m.taskId) : null;
        const canTry = task && !task.revertedAt && canRevert(s.id, t.m.id);
        const undo = task && task.revertedAt
          ? '<span class="pill pn-reverted" data-tip="' + esc('撤销于 ' + MH.ago(task.revertedAt)) + '">' + MH.icon('undo') + '已撤销</span>'
          : canTry ? '<button class="btn btn-ghost btn-xs pn-revert" type="button" data-action="pn-revert" data-task="' + esc(task.id) + '" data-tip="把这一轮改动的文件恢复到改动之前">' + MH.icon('undo') + '撤销</button>' : '';
        mainHtml += '<section class="pn-group' + (P.focus === t.m.id ? ' is-target' : '') + (task && task.revertedAt ? ' is-reverted' : '') + '" data-mid="' + esc(t.m.id) + '">' +
          '<header class="pn-group-head">' + MH.tile(t.m.engine, 20) +
          '<span class="pn-group-title"><b>' + esc(MH.engineName(t.m.engine)) + '</b><span>' + esc(turnLabel(t)) + '</span></span>' +
          '<span class="pn-group-stat">' + t.files.length + ' 个文件 ' + stat(a, d) + '</span>' + undo +
          '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-goto" data-mid="' + esc(t.m.id) + '" data-tip="在对话中定位" aria-label="在对话中定位">' + MH.icon('arrow-up-right') + '</button>' +
          '</header><div class="pn-files">' + t.files.map((f) => fileHtml(f, many)).join('') + attemptFilesHtml(t.attempts) + '</div></section>';
      });
    }

    const asideHtml = '<aside class="pn-ch-aside' + (P.ch.treeOpen ? '' : ' is-closed') + '" aria-label="已更改的文件"' + (P.ch.treeOpen ? '' : ' inert') + '>' +
      '<label class="pn-tree-search-wrap pn-ch-search-wrap">' + MH.icon('search') +
      '<input class="pn-tree-search pn-ch-search" type="search" value="' + esc(P.ch.query) + '" placeholder="筛选文件..." aria-label="筛选已更改的文件"></label>' +
      '<div class="pn-ch-tree-scroll">' +
      '<button class="pn-ch-sec-head" type="button" data-action="pn-ch-sec-toggle" aria-expanded="' + P.ch.groupOpen + '">' +
      '<span class="pn-tree-chevron">' + MH.icon('chevron-right') + '</span>' +
      '<span>已更改的文件</span><span class="pn-ch-count">' + treeFiles.length + '</span><span class="pn-ch-sec-dot"></span></button>' +
      '<div class="pn-ch-sec-body' + (P.ch.groupOpen ? '' : ' is-collapsed') + '"' + (P.ch.groupOpen ? '' : ' inert') + '><div class="pn-ch-sec-in">' +
      changedTreeHtml(treeFiles) +
      '</div></div></div></aside>';

    return '<div class="pn-ch-root">' + toolbar + '<div class="pn-note">' + (P.ch.scope === 'all' ? '全部轮次：逐轮变更的累计记录，不是分支净差。' : '本轮执行记录与已保存快照；不代表当前工作区或分支净差。') + '</div>' +
      '<div class="pn-ch-workspace' + (P.ch.treeOpen ? ' has-aside' : '') + '">' +
      '<div class="pn-ch-main">' + mainHtml + '</div>' + asideHtml +
      '</div></div>';
  }

  function loadingHtml() {
    return '<div class="pn-loading"><span class="spinner"></span>正在读取</div>';
  }

  /* ================= 读取产物内容（缓存；同一个产物同时只读一次） ================= */
  const failOf = (r) => r.json().then((j) => Promise.reject(new Error(j.error || ('读取失败（' + r.status + '）'))), () => Promise.reject(new Error('读取失败（' + r.status + '）')));
  function loadText(a) {
    const old = P.artText[a.id];
    if (old) return old;
    const rec = P.artText[a.id] = { loading: true };
    rec.wait = fetch(contentUrl(a), { headers: { Accept: 'text/plain' } })
      .then((r) => (r.ok ? r.text() : failOf(r)))
      .then((text) => { rec.text = String(text); }, (err) => { rec.error = (err && err.message) || '读取失败'; })
      .then(() => { rec.loading = false; if (P.artText[a.id] === rec) render(); return rec; });
    return rec;
  }
  const textNow = (a) => loadText(a).wait.then((r) => (r.text != null ? r.text : Promise.reject(new Error(r.error || '读取失败'))));
  const MIME = {
    svg: 'image/svg+xml', gif: 'image/gif', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg'
  };
  const DATA_MAX = 3 * 1024 * 1024;
  /** 后端除了 png、jpeg、webp 一律按纯文本返回：SVG、GIF、字体等读成字节后转成 data 地址，再交给 img 或预览页。
      SVG 也只放进 img（图片里的 SVG 不会运行脚本），绝不内联到页面里 */
  function loadData(a) {
    const old = P.data[a.id];
    if (old) return old;
    const rec = P.data[a.id] = { loading: true };
    const ext = extOf(nameOf(a));
    rec.wait = (a.bytes > DATA_MAX ? Promise.reject(new Error('文件超过 3 MB，没法在这里显示')) : fetch(contentUrl(a)))
      .then((r) => (r.ok ? (ext === 'svg' ? r.text() : r.arrayBuffer()) : failOf(r)))
      .then((body) => {
        if (ext === 'svg') return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(body);
        return new Promise((res, rej) => {
          const fr = new FileReader();
          fr.onload = () => res(String(fr.result));
          fr.onerror = () => rej(new Error('读取失败'));
          fr.readAsDataURL(new Blob([body], { type: MIME[ext] || 'application/octet-stream' }));
        });
      })
      .then((url) => { rec.url = url; }, (err) => { rec.error = (err && err.message) || '读取失败'; })
      .then(() => { rec.loading = false; if (P.data[a.id] === rec) render(); return rec; });
    return rec;
  }

  /* ================= 网页预览：在惰性文档里改写，交给沙箱 iframe 的 srcdoc =================
     iframe 只带空的 sandbox：不加 allow-same-origin，也不加 allow-scripts，页面里的脚本一行都不会跑，也碰不到本应用的接口。
     改写：去掉脚本、内嵌框架、自动跳转和原有的 base；同项目的样式表内联成 style，图片、字体换成产物地址或 data 地址；
     找不到的相对引用直接去掉（免得向本应用的服务器乱发请求），只放行 https 的外部资源；
     最前面加上内容安全策略、不带来源的 referrer，和 base target=_blank：点链接要开新窗口，而沙箱不许弹窗，预览页不会被带走。 */
  function joinPath(base, rel) {
    const out = [];
    (base + rel).replace(/\\/g, '/').split('/').forEach((seg) => {
      if (!seg || seg === '.') return;
      if (seg === '..') out.pop(); else out.push(seg);
    });
    return out.join('/');
  }
  /** 网页引用的同项目文件取哪一版：同一轮的优先；看的是这个网页最新的一版时取各文件最新的一版，看旧版网页时只取那一轮及以前的；
      跳过已撤销的轮次；挑出来的是删除记录就当这个文件不存在 */
  function findAsset(L, page, path) {
    const vs = L.byPath.get(path.toLowerCase());
    if (!vs) return null;
    const pg = groupOf(L, page);
    const newest = latestOf(L, page) === page;
    let best = null, score = -1;
    vs.forEach((x) => {
      const g = groupOf(L, x);
      const same = !!pg && g === pg;
      if (!same && g && g.reverted) return;
      if (!same && !newest && pg && g && g.ord > pg.ord) return;
      const sc = same ? Infinity : g ? g.ord : 0;
      if (sc > score) { score = sc; best = x; }
    });
    const t = typeOf(best);
    return best && t !== 'deleted' && t !== 'none' ? best : null;
  }
  /** 解析页面里的一个地址：{ art } 同项目的产物；{ url, external } 可以原样保留的地址；{ local } 找不到的相对路径；{} 去掉 */
  function refOf(L, page, raw, base) {
    const u = String(raw == null ? '' : raw).trim();
    if (!u) return {};
    if (u[0] === '#') return { url: u };
    if (/^data:(image|font|audio|video)\//i.test(u)) return { url: u };
    if (/^https:\/\//i.test(u)) return { url: u, external: true };
    if (/^\/\//.test(u)) return { url: 'https:' + u, external: true };
    if (/^[a-z][a-z0-9+.\-]*:/i.test(u)) return {};
    let p = u.split('#')[0].split('?')[0];
    try { p = decodeURI(p); } catch (e) { /* 保留原样 */ }
    const full = p[0] === '/' ? joinPath('', p.slice(1)) : joinPath(base, p);
    if (!full) return {};
    const art = findAsset(L, page, full);
    return art ? { art } : { local: full };
  }
  /** 产物在预览页里的地址：png、jpeg、webp 用产物地址（服务器按图片类型返回），其余读成 data 地址 */
  async function assetUrl(a) {
    if (directImage(a)) return new URL(contentUrl(a), location.href).href;
    const d = await loadData(a).wait;
    return d.url || '';
  }
  const cssStr = (u) => String(u).replace(/["\\\n\r]/g, (c) => encodeURIComponent(c));
  /** 样式表里的 url() 与 @import：同项目的换成产物（@import 内联，最多两层），https 保留，其余去掉 */
  async function cssOf(css, base, depth, ref) {
    const parts = [];
    const hold = (v) => '\u0001' + (parts.push(v) - 1) + '\u0001';
    let text = String(css || '').replace(/@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?\s*([^;]*);?/gi, (all, q, url, media) => hold({ imp: url, media: media.trim() }));
    text = text.replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi, (all, q, url) => hold({ url }));
    if (!parts.length) return text;
    const out = [];
    for (const p of parts) {
      const r = ref(p.imp != null ? p.imp : p.url, base);
      if (p.imp != null) {
        if (r.art && depth < 2) {
          const inner = await textNow(r.art).then((t) => cssOf(t, dirOf(r.art.relPath || nameOf(r.art)), depth + 1, ref), () => '');
          out.push(p.media ? '@media ' + p.media + ' {' + inner + '}' : inner);
        } else out.push(r.external ? '@import url("' + cssStr(r.url) + '")' + (p.media ? ' ' + p.media : '') + ';' : '');
      } else {
        const u = r.art ? await assetUrl(r.art).catch(() => '') : r.url;
        out.push(u ? 'url("' + cssStr(u) + '")' : 'none');
      }
    }
    return text.replace(/\u0001(\d+)\u0001/g, (all, i) => out[+i]);
  }
  const cspOf = () => {
    const art = location.origin + '/api/artifacts/';
    return "default-src 'none'; img-src " + art + ' data: https:; media-src ' + art + " data: https:; style-src 'unsafe-inline' https:; font-src data: https:; form-action 'none'";
  };
  async function buildDoc(a, L) {
    const src = await textNow(a);
    const doc = new DOMParser().parseFromString(src, 'text/html');
    const dir = dirOf(a.relPath || nameOf(a));
    const missing = new Set();
    const ref = (u, base) => { const r = refOf(L, a, u, base); if (r.local) missing.add(r.local); return r; };
    const urlOf = async (u, base) => { const r = ref(u, base); return r.art ? assetUrl(r.art).catch(() => '') : r.url || ''; };
    doc.querySelectorAll('script, base, iframe, frame, frameset, object, embed, applet, portal, fencedframe').forEach((el) => el.remove());
    doc.querySelectorAll('meta[http-equiv]').forEach((el) => { if (!/^content-type$/i.test(el.getAttribute('http-equiv') || '')) el.remove(); });
    for (const link of Array.from(doc.querySelectorAll('link'))) {
      const rel = (link.getAttribute('rel') || '').toLowerCase().split(/\s+/);
      if (rel.indexOf('stylesheet') >= 0 && rel.indexOf('alternate') < 0) {
        const r = ref(link.getAttribute('href'), dir);
        if (r.art) {
          const css = await textNow(r.art).catch(() => null);
          if (css != null) {
            const st = doc.createElement('style');
            st.textContent = await cssOf(css, dirOf(r.art.relPath || nameOf(r.art)), 0, ref);
            if (link.getAttribute('media')) st.setAttribute('media', link.getAttribute('media'));
            st.setAttribute('data-from', r.art.relPath || nameOf(r.art));
            link.replaceWith(st);
            continue;
          }
        } else if (r.external) { link.setAttribute('href', r.url); continue; }
      }
      link.remove();
    }
    for (const st of Array.from(doc.querySelectorAll('style:not([data-from])'))) st.textContent = await cssOf(st.textContent, dir, 0, ref);
    for (const el of Array.from(doc.querySelectorAll('[style]'))) el.setAttribute('style', await cssOf(el.getAttribute('style'), dir, 0, ref));
    const setUrl = async (el, attr) => { const u = await urlOf(el.getAttribute(attr), dir); if (u) el.setAttribute(attr, u); else el.removeAttribute(attr); };
    for (const el of Array.from(doc.querySelectorAll('img[src], input[src], source[src], video[src], audio[src], track[src]'))) await setUrl(el, 'src');
    for (const el of Array.from(doc.querySelectorAll('video[poster]'))) await setUrl(el, 'poster');
    for (const el of Array.from(doc.querySelectorAll('[background]'))) await setUrl(el, 'background');
    for (const el of Array.from(doc.querySelectorAll('[srcset]'))) {
      const out = [];
      for (const part of String(el.getAttribute('srcset') || '').split(/,\s+/)) {
        const m = /^\s*(\S+)(\s+.+)?$/.exec(part);
        const u = m ? await urlOf(m[1], dir) : '';
        if (u) out.push(u + (m[2] || ''));
      }
      if (out.length) el.setAttribute('srcset', out.join(', ')); else el.removeAttribute('srcset');
    }
    // SVG 里引用外部文件的 image、use：同项目的图片换成产物，其余去掉（片段 #id 保留）
    for (const el of Array.from(doc.querySelectorAll('image, use, feImage'))) {
      for (const attr of ['href', 'xlink:href']) {
        if (!el.hasAttribute(attr)) continue;
        const v = el.getAttribute(attr);
        if (v[0] === '#') continue;
        const u = el.localName === 'use' ? '' : await urlOf(v, dir);
        if (u) el.setAttribute(attr, u); else el.removeAttribute(attr);
      }
    }
    const head = doc.head || doc.documentElement.insertBefore(doc.createElement('head'), doc.documentElement.firstChild);
    const csp = doc.createElement('meta');
    csp.setAttribute('http-equiv', 'Content-Security-Policy');
    csp.setAttribute('content', cspOf());
    const refPolicy = doc.createElement('meta');
    refPolicy.setAttribute('name', 'referrer');
    refPolicy.setAttribute('content', 'no-referrer');
    const baseEl = doc.createElement('base');
    baseEl.setAttribute('target', '_blank');
    head.prepend(csp, refPolicy, baseEl);
    return { html: (doc.doctype ? '<!doctype ' + doc.doctype.name + '>' : '') + doc.documentElement.outerHTML, missing: Array.from(missing) };
  }
  /** 拼好的网页预览：产物有变化（或点了重新载入）就在后台重拼，拼好之前继续显示旧的，免得闪一下 */
  function loadDoc(a, L) {
    const key = L.key + '|' + P.nonce;
    const old = P.docs[a.id];
    if (old && old.key === key) return old;
    const rec = P.docs[a.id] = { loading: true, key, html: old ? old.html : null, ver: old ? old.ver : 0, missing: old ? old.missing : [] };
    rec.wait = buildDoc(a, L)
      .then((d) => { if (d.html !== rec.html) { rec.html = d.html; rec.ver++; } rec.missing = d.missing; rec.error = null; }, (err) => { rec.error = (err && err.message) || '没能生成预览'; })
      .then(() => { rec.loading = false; if (P.docs[a.id] === rec) render(); return rec; });
    return rec;
  }

  /* ================= 源码视图：行号 + 高亮 ================= */
  const CODE_LIMIT = 2000;
  const escText = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  /** 高亮结果按行切开：跨行的 span 在行尾关闭、下一行重新打开 */
  function splitHl(html) {
    const out = [], openStack = [], closeStack = [];
    let cur = '', i = 0;
    const n = html.length;
    while (i < n) {
      const c = html.charCodeAt(i);
      if (c === 60) {
        const e = html.indexOf('>', i);
        if (e < 0) { cur += html.slice(i); break; }
        const tag = html.slice(i, e + 1);
        if (tag.charCodeAt(1) === 47) { openStack.pop(); closeStack.pop(); }
        else {
          openStack.push(tag);
          let endName = 1;
          while (endName < tag.length - 1) {
            const tc = tag.charCodeAt(endName);
            if (!((tc >= 48 && tc <= 57) || (tc >= 65 && tc <= 90) || (tc >= 97 && tc <= 122) || tc === 95)) break;
            endName++;
          }
          closeStack.push('</' + tag.slice(1, endName) + '>');
        }
        cur += tag;
        i = e + 1;
        continue;
      }
      if (c === 10) {
        for (let k = closeStack.length - 1; k >= 0; k--) cur += closeStack[k];
        out.push(cur);
        cur = openStack.length ? openStack.join('') : '';
        i++;
        continue;
      }
      let j = i + 1;
      while (j < n) { const d = html.charCodeAt(j); if (d === 60 || d === 10) break; j++; }
      cur += html.slice(i, j);
      i = j;
    }
    out.push(cur);
    return out;
  }
  const lineCount = (text) => { const ls = String(text).split('\n'); return ls.length > 1 && ls[ls.length - 1] === '' ? ls.length - 1 : ls.length; };
  // 换行时续行对齐到这一行的缩进之后（悬挂缩进）；tab 按 4 列算，过深的缩进封顶，免得窄面板里只剩一列
  function indAttr(l) {
    let n = 0;
    for (let i = 0; i < l.length; i++) {
      const c = l.charCodeAt(i);
      if (c === 32) n++;
      else if (c === 9) n += 4 - (n & 3);
      else break;
      if (n >= 24) { n = 24; break; }
    }
    return n ? ' style="--ind:' + n + 'ch"' : '';
  }
  /** 代码自动换行开关（默认开），记在本机 */
  const WRAP_KEY = 'mh-v05-code-wrap';
  const wrapOn = () => { try { return localStorage.getItem(WRAP_KEY) !== '0'; } catch (e) { return true; } };
  document.documentElement.classList.toggle('cv-nowrap', !wrapOn());
  function wrapBtn() { const on = wrapOn(); return '<button class="cv-wrap-btn" type="button" data-action="cv-wrap" aria-pressed="' + on + '" data-tip="' + (on ? '自动换行：开' : '自动换行：关（横向滚动）') + '">换行</button>'; }
  MH.actions['cv-wrap'] = () => {
    const on = !wrapOn(); try { localStorage.setItem(WRAP_KEY, on ? '1' : '0'); } catch (e) { /* 忽略 */ }
    document.documentElement.classList.toggle('cv-nowrap', !on);
    document.querySelectorAll('.cv-wrap-btn').forEach((b) => { b.setAttribute('aria-pressed', String(on)); b.dataset.tip = on ? '自动换行：开' : '自动换行：关（横向滚动）'; });
  };
  const codeHtmlCache = new Map();
  function hashTextFast(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(36);
  }
  function codeHtml(text, name) {
    const raw = String(text);
    const lang = MH.diff && MH.diff.langOf ? MH.diff.langOf(name) : '';
    const cacheKey = lang + '|' + raw.length + '|' + hashTextFast(raw);
    if (codeHtmlCache.has(cacheKey)) {
      const hit = codeHtmlCache.get(cacheKey);
      codeHtmlCache.delete(cacheKey);
      codeHtmlCache.set(cacheKey, hit);
      return hit;
    }
    const lines = raw.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const shown = lines.length > CODE_LIMIT ? lines.slice(0, CODE_LIMIT) : lines;
    const HL_HEAD_LIMIT = 320;
    const hlSlice = shown.length > HL_HEAD_LIMIT ? shown.slice(0, HL_HEAD_LIMIT) : shown;
    let hl = null;
    if (lang && MH.md && MH.md.highlight) { const out = splitHl(MH.md.highlight(hlSlice.join('\n'), lang)); if (out.length === hlSlice.length) hl = out; }
    let body = '';
    const headCount = hlSlice.length;
    for (let i = 0; i < headCount; i++) {
      const l = shown[i];
      body += '<span class="cv-l" data-n="' + (i + 1) + '"' + indAttr(l) + '>' + (hl ? hl[i] : escText(l)) + '\n</span>';
    }
    if (shown.length > headCount) {
      const CHUNK = 200;
      for (let start = headCount; start < shown.length; start += CHUNK) {
        const end = Math.min(shown.length, start + CHUNK);
        let chunk = '';
        for (let i = start; i < end; i++) {
          const l = shown[i];
          chunk += '<span class="cv-l" data-n="' + (i + 1) + '"' + indAttr(l) + '>' + escText(l) + '\n</span>';
        }
        body += '<span class="cv-chunk">' + chunk + '</span>';
      }
    }
    const html = '<pre class="art-code" style="--cv-nw:' + String(shown.length).length + 'ch"><code>' + body + '</code></pre>' +
      (lines.length > CODE_LIMIT ? '<div class="art-more">只显示前 ' + CODE_LIMIT + ' 行，共 ' + lines.length + ' 行。完整内容请下载，或在新标签页打开源文件。</div>' : '');
    if (codeHtmlCache.size >= 20) codeHtmlCache.delete(codeHtmlCache.keys().next().value);
    codeHtmlCache.set(cacheKey, html);
    return html;
  }

  /* ================= 预览页签 ================= */
  function previewBody(s, L, a) {
    if (!a) {
      if (anyLoading(s)) return loadingHtml();
      if (L.count) {
        return emptyHtml('eye', '没有可以直接预览的文件', esc('这些文件不能在这里显示，可以到“产物”里下载查看。'),
          '<button class="btn btn-plain btn-sm" type="button" data-action="pn-tab" data-tab="files">' + MH.icon('layers') + '查看产物</button>');
      }
      // 没有快照时提供快捷切换入口（浏览项目文件 / 打开浏览器 / 查看变更）
      const quickBtns = [
        s.project ? '<button class="pn-quick-chip" type="button" data-action="pn-tab" data-tab="tree" data-doc="v:tree">' + MH.icon('folder') + '<span>浏览项目文件</span></button>' : '',
        '<button class="pn-quick-chip" type="button" data-action="pn-tab" data-tab="browser" data-doc="v:browser">' + MH.icon('globe') + '<span>打开浏览器</span></button>',
        changeCount(s) ? '<button class="pn-quick-chip" type="button" data-action="pn-tab" data-tab="changes" data-doc="v:changes">' + MH.icon('git-diff') + '<span>查看变更</span></button>' : ''
      ].filter(Boolean).join('');
      return emptyHtml('eye', '还没有可以预览的内容', esc('这个任务还没有产出文件。你可以直接浏览项目文件、打开浏览器，或在智能体改动文件后在此预览。') +
        (readOnly(s) ? '<br>' + esc('这个任务目前是只读模式，智能体不会修改文件。') : ''),
        '<div class="pn-quick"><div class="pn-quick-row">' + quickBtns + '</div></div>');
    }
    const t = typeOf(a);
    const wrap = (cls, inner, foot) => '<div class="pn-note">已保存的产物快照，不代表当前磁盘内容</div><div class="pv" data-id="' + esc(a.id) + '" data-type="' + t + '"><div class="pv-stage ' + cls + '">' + inner + '</div>' +
      (foot ? '<div class="pv-foot">' + foot + '</div>' : '') + '</div>';
    const msg = (icon, title, desc, extra) => '<div class="pv-msg"><span class="pn-empty-ic">' + MH.icon(icon) + '</span><b>' + esc(title) + '</b>' + (desc ? '<span>' + esc(desc) + '</span>' : '') + (extra || '') + '</div>';
    const dl = '<a class="btn btn-plain btn-sm" href="' + esc(downloadUrl(a)) + '" download>' + MH.icon('download') + '下载</a>';
    const size = a.bytes != null ? bytes(a.bytes) : '';
    if (t === 'deleted') return wrap('is-msg', msg('trash', '这个文件在这一轮被删除了', '只保留了记录，没有内容可以预览。'));
    if (t === 'none') return wrap('is-msg', msg('file', '没有保存这个文件的内容', a.note || '文件太大或读取失败，只保留了记录。'));
    if (t === 'binary') return wrap('is-msg', msg('file', '这种文件不能在这里预览', '可以下载后用别的程序打开。', dl), size ? '<span class="pv-note">' + size + '</span>' : '');
    if (t === 'image' || t === 'svg') {
      let src = contentUrl(a);
      if (!directImage(a)) {
        const d = loadData(a);
        if (d.loading) return wrap('is-msg', loadingHtml());
        if (d.error) return wrap('is-msg', msg('image', '这张图片没法在这里显示', d.error, dl));
        src = d.url;
      }
      return wrap('is-image', '<div class="art-img"><img class="pn-img" src="' + esc(src) + '" alt="' + esc(nameOf(a)) + '" data-pn-img-name="' + esc(nameOf(a)) + '"' + (a.path ? ' data-pn-img-path="' + esc(a.path) + '"' : '') + ' decoding="async"></div>',
        '<span class="pv-note"><span data-dim></span>' + size + '</span>');
    }
    const tx = loadText(a);
    if (tx.loading) return wrap('is-msg', loadingHtml());
    if (tx.error) return wrap('is-msg', msg('alert-circle', '没能读取文件内容', tx.error, dl));
    const info = '<span class="pv-note">' + lineCount(tx.text) + ' 行' + (size ? ' · ' + size : '') + '</span>';
    const view = viewOf(a);
    if (t === 'web' && view === 'preview') {
      const d = loadDoc(a, L);
      if (!d.html) {
        return wrap('is-msg', d.error ? msg('alert-circle', '没能生成预览', d.error,
          '<button class="btn btn-plain btn-sm" type="button" data-action="pn-art-view" data-id="' + esc(a.id) + '" data-view="source">看源码</button>') : loadingHtml());
      }
      return wrap('is-web', '<div class="pv-canvas"><div class="pv-device"><iframe class="pv-frame" sandbox="" referrerpolicy="no-referrer" title="' + esc('网页预览：' + nameOf(a)) +
        '" srcdoc="' + esc(d.html) + '"></iframe></div></div>', webFoot(d));
    }
    if (t === 'md' && view === 'preview' && MH.md) {
      const hit = L.byId.get(a.id), owner = sessionOf(hit && hit.g.sid || s.id);
      const attrs = MH.msg && MH.msg.fileOwnerAttrs ? MH.msg.fileOwnerAttrs(owner, { source: 'workspace' }) : '';
      return wrap('is-doc', '<div class="art-md"' + attrs + '>' + MH.md.render(tx.text) + '</div>', info);
    }
    return wrap('is-code', codeHtml(tx.text, nameOf(a)), info);
  }
  function webFoot(d) {
    const miss = d.missing && d.missing.length
      ? '<span class="pv-miss" data-tip="' + esc('这些文件不在产物里，预览没有加载：' + d.missing.slice(0, 6).join('、') + (d.missing.length > 6 ? ' 等' : '')) + '">' + d.missing.length + ' 个引用的文件没有加载</span>' : '';
    return '<span class="pv-note" data-tip="这是产物的静态预览。可让智能体申请本轮使用右栏浏览器，或在插件中启用彗心浏览器。">' + MH.icon('shield-check') + '<span>静态预览 · 不运行脚本</span></span>' + miss +
      '<span class="pn-head-gap"></span><span class="pv-scale" data-scale></span>' +
      '<span class="pv-devices" role="group" aria-label="预览宽度">' + Object.keys(DEVICES).map((k) => {
        const d2 = DEVICES[k];
        return '<button type="button" data-action="pn-device" data-device="' + k + '" aria-pressed="' + (prefs.device === k) + '" data-tip="' + d2.label + (d2.w ? ' · ' + d2.w + ' 宽' : '') + '" aria-label="' + d2.label + '">' + d2.icon + '</button>';
      }).join('') + '</span>' +
      '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-reload" data-tip="重新载入预览" aria-label="重新载入预览">' + MH.icon('refresh') + '</button>';
  }
  /** 按预览宽度把页面放进面板：桌面铺满；平板、手机按设备宽度排版，面板放不下时等比缩小 */
  function fitFrame() {
    const cv = P.body && P.body.querySelector('.pv-canvas');
    if (!cv) return;
    const box = cv.querySelector('.pv-device'), fr = cv.querySelector('.pv-frame');
    if (!box || !fr) return;
    const dev = DEVICES[prefs.device] ? prefs.device : 'desktop';
    const gap = dev === 'desktop' ? 0 : 20;
    const W = Math.max(160, cv.clientWidth - gap * 2), H = Math.max(160, cv.clientHeight - gap * 2);
    const vw = dev === 'desktop' ? W : DEVICES[dev].w;
    const k = Math.min(1, W / vw);
    const vh = Math.round(H / k);
    fr.style.width = vw + 'px';
    fr.style.height = vh + 'px';
    fr.style.transform = k < 1 ? 'scale(' + k.toFixed(4) + ')' : 'none';
    box.style.width = Math.round(vw * k) + 'px';
    box.style.height = Math.round(vh * k) + 'px';
    const stage = cv.closest('.pv-stage');
    if (stage) stage.dataset.device = dev;
    const lab = P.body.querySelector('[data-scale]');
    if (lab) lab.textContent = k < 0.995 ? '缩放 ' + Math.round(k * 100) + '%' : '';
  }
  let ro = null, roEl = null;
  function watchStage() {
    const cv = P.body.querySelector('.pv-canvas');
    if (ro && roEl && roEl !== cv) { ro.unobserve(roEl); roEl = null; }
    if (!cv) return;
    if (!ro && typeof ResizeObserver !== 'undefined') ro = new ResizeObserver(() => fitFrame());
    if (ro && roEl !== cv) { ro.observe(cv); roEl = cv; }
    fitFrame();
  }
  function setDevice(d) {
    if (!DEVICES[d] || prefs.device === d) return;
    prefs.device = d;
    savePrefs();
    if (!P.body) return;
    P.body.querySelectorAll('[data-action="pn-device"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.device === d)));
    // 只在切换时让设备框弹过去；面板拖宽、窗口变化时直接跟手
    const stage = P.body.querySelector('.pv-stage.is-web');
    if (stage && !(MH.motion && MH.motion.reduced())) {
      stage.classList.add('is-switching');
      clearTimeout(setDevice.t);
      setDevice.t = setTimeout(() => stage.classList.remove('is-switching'), 520);
    }
    fitFrame();
  }

  /* ================= 产物页签：按轮分组的文件画廊 ================= */
  function filesBody(s, L) {
    const c = P.arts[s.id];
    if (!L.groups.length) {
      if (anyLoading(s)) return loadingHtml();
      return emptyHtml('layers', '还没有产出文件', c && c.error ? esc('读取失败：' + c.error)
        : esc('智能体在可修改项目或完全访问模式下新建、改动的文件，会按轮次列在这里，可以预览和下载。') + (readOnly(s) ? '<br>' + esc('这个任务目前是只读模式，智能体不会修改文件。') : ''),
        changeCount(s) ? '<button class="btn btn-plain btn-sm" type="button" data-action="pn-tab" data-tab="changes">' + MH.icon('git-diff') + '查看变更</button>' : '');
    }
    // 汇总按每个路径最后一次的改动计数
    const n = { added: 0, modified: 0, deleted: 0 };
    L.byPath.forEach((vs) => { const a = vs[vs.length - 1]; n[a.action] = (n[a.action] || 0) + 1; });
    let html = '<div class="pn-sum"><div class="pn-sum-main"><b>' + L.count + ' 个文件</b></div><div class="pn-sum-sub">' + L.groups.length + ' 轮产出' +
      (n.added ? ' · 新建 ' + n.added : '') + (n.modified ? ' · 修改 ' + n.modified : '') + (n.deleted ? ' · 删除 ' + n.deleted : '') + '</div></div>';
    const errs = sources(s).map((x) => P.arts[x.id]).filter((x) => x && x.error);
    const cut = sources(s).map((x) => P.arts[x.id]).filter((x) => x && x.truncated && x.note);
    if (errs.length) html += '<div class="pn-note is-err">' + MH.icon('alert-circle', 'ic-sm') + '<span>有产物没能读取：' + esc(errs[0].error) + '</span></div>';
    else if (cut.length) html += '<div class="pn-note">' + MH.icon('info', 'ic-sm') + '<span>' + esc(cut[0].note) + '</span></div>';
    const cur = current(s, L);
    L.groups.slice().reverse().forEach((g) => {
      const who = g.m ? MH.tile(g.m.engine, 20) : '<span class="pn-round-ic">' + MH.icon('layers') + '</span>';
      const go = g.child
        ? '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-agent" data-sid="' + esc(g.sid) + '" data-tip="在右栏查看这位成员" aria-label="在右栏查看这位成员">' + MH.icon('users') + '</button>'
        : g.m ? '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-goto" data-mid="' + esc(g.m.id) + '" data-tip="在对话中定位" aria-label="在对话中定位">' + MH.icon('arrow-up-right') + '</button>' : '';
      html += '<section class="pn-round' + (g.reverted ? ' is-reverted' : '') + '" data-mid="' + esc(g.m ? g.m.id : '') + '">' +
        '<header class="pn-round-head">' + who +
        '<span class="pn-round-title"><b>' + esc(g.m ? MH.engineName(g.m.engine) : '其他改动') + '</b><span>' + esc(g.m ? turnLabel({ m: g.m, round: g.round }) : '') + '</span></span>' +
        (g.child ? '<span class="pill">并行成员</span>' : '') +
        (g.reverted ? '<span class="pill pn-reverted" data-tip="' + esc('撤销于 ' + MH.ago(g.task.revertedAt)) + '">' + MH.icon('undo') + '已撤销</span>' : '') + go +
        '</header><div class="art-list">' + g.arts.map((a) => cardHtml(a, a === cur)).join('') + '</div></section>';
    });
    return html;
  }
  function cardHtml(a, isCur) {
    const t = typeOf(a);
    const sp = splitPath(a.relPath || nameOf(a));
    let ic = (t !== 'web' && t !== 'deleted' && typeof MH.fileBadge === 'function')
      ? MH.fileBadge(a.relPath || nameOf(a), 'art-ft')
      : MH.icon(TYPE_ICON[t]);
    if (t === 'image' || t === 'svg') {
      if (directImage(a)) ic = '<img src="' + esc(contentUrl(a)) + '" alt="" loading="lazy" decoding="async">';
      else { const d = loadData(a); if (d.url) ic = '<img src="' + esc(d.url) + '" alt="" decoding="async">'; }
    }
    const meta = [sp.dir.replace(/\/$/, ''), t === 'deleted' ? '' : bytes(a.bytes)].filter(Boolean).join(' · ');
    return '<div class="art-item' + (isCur ? ' is-current' : '') + '" data-id="' + esc(a.id) + '" data-type="' + t + '">' +
      '<button class="art-row" type="button" data-action="pn-art" data-id="' + esc(a.id) + '"' + (isCur ? ' aria-current="true"' : '') + '>' +
      '<span class="art-ic" data-type="' + t + '">' + ic + '</span>' +
      '<span class="art-main"><span class="art-name">' + esc(sp.name) + '</span>' +
      '<span class="art-meta">' + tagHtml(a) + (meta ? '<span class="art-path">' + esc(meta) + '</span>' : '') + '</span></span></button>' +
      '<button class="icon-btn icon-btn-sm art-menu" type="button" data-action="pn-art-more" data-id="' + esc(a.id) + '" aria-haspopup="menu" aria-label="' + esc(sp.name + ' 的更多操作') + '">' + MH.icon('more') + '</button></div>';
  }

  /* ================= 绘制：头部和正文各自比较签名，预览里的网页不会因为对话在刷新就重新载入 ================= */
  const textState = (a) => { const t = a && P.artText[a.id]; return t ? (t.loading ? 'l' : t.error ? 'e' : 'r') : '-'; };
  /** 「任务」页签上的数字：这个任务进行中 + 排队中的执行任务 */
  const activeTasks = (s) => (MH.overview && MH.overview.activeCount ? MH.overview.activeCount(s) : 0);
  function sigs(s, tab, L, a) {
    const c = P.arts[s.id];
    const load = (c && c.loading ? 'l' : '') + (c && c.error ? 'e' : '');
    const hs = [tab, s.id, L.key, load, changeCount(s), activeTasks(s), a ? a.id + ':' + viewOf(a) + ':' + textState(a) : '', docsSig(P.sid || s.id), agHeadSig(s)].join('|');
    let body;
    if (tab === 'preview') {
      if (!a) body = 'none|' + anyLoading(s) + '|' + L.count + '|' + readOnly(s) + '|' + (changeCount(s) > 0);
      else {
        const d = P.docs[a.id], x = P.data[a.id];
        body = [a.id, typeOf(a), viewOf(a), textState(a), x ? (x.url ? 'u' : x.error ? 'e' : 'l') : '-', d ? (d.html ? 'h' + d.ver + ':' + d.missing.length : d.error ? 'e' : 'l') : '-', P.nonce].join('|');
      }
    } else if (tab === 'files') {
      const cur = current(s, L);
      body = [L.key, load, cur ? cur.id : '', Object.keys(P.data).filter((k) => P.data[k].url).length, L.count ? '' : changeCount(s) > 0].join('|');
    } else {
      const ts = turns(s);
      let tsSig = String(ts.length);
      for (let i = 0; i < ts.length; i++) {
        const t = ts[i];
        tsSig += '\x1e' + (t.m && t.m.id || '') + ':' + t.round + ':' + (t.m && t.m.status || '') + ':' + t.files.length + ':' + t.attempts.length;
        for (let j = 0; j < t.files.length; j++) {
          const f = t.files[j];
          tsSig += '\x1f' + (f.path || '') + ':' + (f.status || '') + ':' + (f.adds || 0) + ':' + (f.dels || 0) + ':' + (f.hunks ? f.hunks.length : 0) + ':' + (f.revision || '') + ':' + (f.note || '');
        }
      }
      body = [L.key, (c && c.key) || '', c && c.list ? c.list.length : -1, load,
        tsSig,
        P.focus || '', P.ch.scope, P.ch.gitVersion || 0, P.ch.treeOpen, P.ch.query, P.ch.selectedPath, P.ch.groupOpen, P.ch.foldAll, Array.from(P.ch.collapsedDirs).join(','), wrapOn(), !!MH.diff, !!MH.md].join('|');
    }
    return { hs, bs: tab + '|' + s.id + '|' + body };
  }
  function triggerBodySwap(tab) {
    const dir = P.enterDir || 0;
    P.enter = false;
    P.enterDir = 0;
    if (!P.body) return;
    if (MH.motion && MH.motion.reduced && MH.motion.reduced()) {
      delete P.body.dataset.pnSwap;
      delete P.body.dataset.pnNative;
      return;
    }
    const isNativeBrowser = tab === 'browser'
      && !!(window.mhDesktop && typeof window.mhDesktop.browserLayout === 'function' && P.body.querySelector && P.body.querySelector('.br-native-slot'));
    if (isNativeBrowser) {
      P.body.dataset.pnNative = '1';
      P.body.dataset.pnSwap = P.body.dataset.pnSwap === 'a' ? 'b' : 'a';
      return;
    }
    delete P.body.dataset.pnNative;
    if (MH.motion && typeof MH.motion.swapPane === 'function') {
      delete P.body.dataset.pnSwap;
      MH.motion.swapPane(P.body, dir);
      return;
    }
    P.body.dataset.pnSwap = P.body.dataset.pnSwap === 'a' ? 'b' : 'a';
  }
  function render(force) {
    if (!P.el || !visible()) return;
    let s = sessionOf(P.sid);
    if (!s) { MH.panelWorkspace?.unmount(); P.head.innerHTML = ''; P.body.innerHTML = ''; dirty(); return; }
    const host = s;
    ensureDoc(s);
    const tab = curTab();
    if (tab !== 'workspace') MH.panelWorkspace?.unmount();
    if (tab !== 'browser' && typeof hideNativeBrowser === 'function') hideNativeBrowser();
    if (tab === 'changes' && P.changeError) { P.enter = false; P.head.innerHTML = headHtml(host, tab, lib(host), null); afterHead(); P.body.innerHTML = emptyHtml('alert-circle', '没能打开变更', esc(P.changeError)); return; }
    if (tab === 'changes' && P.changeTarget) s = sessionOf(P.changeTarget.ownerSessionId);
    const L = lib(s);
    const ds = docsSig(s.id), ag = agHeadSig(s);
    const videoDoc = tab === 'preview' && docsOf(s.id).active;
    if (videoDocs.has(videoDoc)) {
      const hs = 'video|' + ds + '|' + ag;
      if (force || hs !== P.hsig) { P.hsig = hs; P.head.innerHTML = headHtml(s, tab, L, null); afterHead(); }
      if (P.bsig !== videoDoc) {
        stopTreeRequests(P.tree);
        P.bsig = videoDoc;
        P.body.className = 'pn-body is-preview';
        P.body.setAttribute('aria-labelledby', 'pn-tab-preview');
        const v = videoDocs.get(videoDoc);
        P.body.innerHTML = videoHtml('/api/files/' + v.id + '?video=1', v.name, v.bytes, '');
        if (P.enter) triggerBodySwap('preview');
      }
      return;
    }
    if (tab !== 'tree') stopTreeRequests(P.tree);
    if (tab === 'workspace' && MH.panelWorkspace) {
      const doc = docsOf(s.id).active;
      const hs = 'workspace|' + s.id + '|' + ds + '|' + MH.panelWorkspace.label(s.id, doc).label;
      if (force || hs !== P.hsig) { P.hsig = hs; P.head.innerHTML = headHtml(s, tab, L, null); afterHead(); }
      P.bsig = hs;
      P.body.className = 'pn-body is-workspace';
      P.body.setAttribute('aria-labelledby', 'pn-tab-workspace');
      MH.panelWorkspace.mount(P.body, s, doc);
      if (P.enter) triggerBodySwap('workspace');
      return;
    }
    if (tab === 'tree') {
      if (P.fileError) { P.enter = false; P.head.innerHTML = headHtml(host, tab, lib(host), null); afterHead(); P.body.innerHTML = emptyHtml('alert-circle', '没能打开文件', esc(P.fileError)); return; }
      const active = targetOfDoc(docsOf(s.id).active, s.id);
      const owner = active ? targetSession(active) : s;
      if (!owner) { P.enter = false; P.body.innerHTML = emptyHtml('alert-circle', '找不到文件所属会话', '请从原消息重新打开。'); return; }
      const rec = treeRecord(owner);
      if (!rec.nativeTarget) {
        if (!rec.dirs['']) loadTreeDir(rec, '', false);
        rec.expanded.forEach((dirPath) => { if (dirPath && !rec.dirs[dirPath]) loadTreeDir(rec, dirPath, false); });
      }
      const hs = 'tree|' + s.id + '|' + s.project + '|' + L.count + '|' + changeCount(s) + '|' + activeTasks(s) + '|' + ds + '|' + ag;
      if (force || hs !== P.hsig) { P.hsig = hs; P.head.innerHTML = headHtml(s, tab, L, null); afterHead(); }
      renderTree(owner, rec, force);
      return;
    }
    // 浏览器、任务、子智能体：自己的签名和正文
    if (tab === 'browser' || tab === 'plan' || tab === 'agents' || tab === 'agent') {
      const hs = 'x|' + tab + '|' + s.id + '|' + L.count + '|' + changeCount(s) + '|' + activeTasks(s) + '|' + ds + '|' + ag;
      if (force || hs !== P.hsig) { P.hsig = hs; P.head.innerHTML = headHtml(s, tab, L, null); afterHead(); }
      const brControl = tab === 'browser' ? resolveBrowserControl(s.id) : null;
      const brSid = tab === 'browser' ? browserSessionId(s.id, brControl) : null;
      if (brSid) loadBrowser(brSid);
      if (tab === 'browser' && typeof probeSiblingMemberBrowsers === 'function') probeSiblingMemberBrowsers(s.id, brSid);
      if (tab === 'agents' && MH.swarm && typeof MH.swarm.watch === 'function') MH.swarm.watch(s);
      if (tab === 'agent' && P.nativeAgent) loadNativeActivity(s.id, P.nativeAgent, resolveNativeAgent(s, P.nativeAgent));
      const brRec = brSid ? P.br[brSid] : null;
      const brData = brRec && brRec.data;
      const brMembersSig = tab === 'browser' && typeof groupBrowserMembersSig === 'function' ? groupBrowserMembersSig(s.id, brSid) : '';
      const brTrailSig = brRec && Array.isArray(brRec.actionLog) ? brRec.actionLog.map(x => (x.op || '') + '~' + (x.label || '')).join(',') : '';
      const brSig = brRec ? [
        brSid, brControl?.engine, brControl?.reason, brControl?.selected, brControl?.generation, brControl?.panelPicked ? 1 : 0, brMembersSig, brTrailSig,
        brRec.busy ? 1 : 0, brRec.controlBusy ? 1 : 0, brRec.pending ? 1 : 0, brRec.toolsOpen ? 1 : 0, brRec.elementsOpen ? 1 : 0, brRec.error || '', brRec.frameRev || 0, brRec.urlDraft ?? '',
        brData ? [brData.nativeView ? 1 : 0, brData.generation || '', brData.documentId || '', brData.revision || 0, brData.status || '', brData.url || '', brData.title || '', brData.enabled ? 1 : 0, brData.error || '',
          brData.viewport || brData.viewportMode || '', brData.privateMode ? 1 : 0, brData.isolatedProfile ? 1 : 0, brData.aiActive ? 1 : 0, brData.aiStopped ? 1 : 0,
          brData.aiAction ? (brData.aiAction.op || '') + ':' + (brData.aiAction.actionLabel || '') + ':' + (brData.aiAction.x ?? '') + ':' + (brData.aiAction.y ?? '') + ':' + (brData.aiAction.viewportWidth ?? '') + ':' + (brData.aiAction.viewportHeight ?? '') + ':' + (brData.aiAction.at ?? '') : '',
          brData.activeTabId || '', (brData.tabs || []).map(t => (t.id || '') + '~' + (t.title || '') + '~' + (t.url || '')).join(','),
          brData.capabilities?.turnAccess, brData.capabilities ? (brData.capabilities.mcp === false ? 0 : 1) + ':' + (brData.capabilities.modelConnected ? 1 : 0) + ':' + (brData.capabilities.modelConfigured ? 1 : 0) : '',
          brData.snapshot && brData.snapshot.elements ? brData.snapshot.elements.length : 0].join(':') : ''
      ].join('|') : ((brControl?.reason || '') + '|' + brMembersSig);
      const bs = tab === 'browser' ? 'br|' + s.id + '|' + brSig
        : tab === 'plan' ? 'pl|' + s.id + '|' + (MH.overview ? (MH.overview.taskSig ? MH.overview.taskSig(s) : MH.overview.planSig(s)) : '')
        : tab === 'agents' ? 'ag|' + agentsSig(s)
        : P.nativeAgent ? 'native|' + nativeChildSig(resolveNativeAgent(s, P.nativeAgent)) + '|' + nativeActSig(s.id, P.nativeAgent) : 'a1|' + agentSig(s,P.agent);
      if (force || bs !== P.bsig) {
        P.bsig = bs;
        const patchedBrowser = tab === 'browser' && typeof tryPatchBrowserDom === 'function' && tryPatchBrowserDom(brControl);
        if (!patchedBrowser) {
          P.body.className = 'pn-body is-' + tab;
          const top = P.body.scrollTop, stick = tab === 'agent' && !P.nativeAgent && P.body.scrollHeight - top - P.body.clientHeight < 40;
          const openStepKeys = (tab === 'agent' && P.nativeAgent) || tab === 'agents'
            ? Array.from(P.body.querySelectorAll('details[data-step-key][open]')).map((d) => d.dataset.stepKey)
            : [];
          const focusedUrl = tab === 'browser' && document.activeElement && document.activeElement.matches && document.activeElement.matches('.br-url') && P.body.contains(document.activeElement) && document.activeElement.closest('.br')?.dataset.browserSid === brSid
            ? { value: document.activeElement.value, start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd } : null;
          P.body.innerHTML = tab === 'browser' ? browserBody(brControl) : tab === 'plan' ? (MH.overview ? (MH.overview.tasksHtml ? MH.overview.tasksHtml(s) : MH.overview.planHtml(MH.overview.data(s))) : '')
            : tab === 'agents' ? agentsBody(s) : P.nativeAgent ? nativeAgentBody(s, P.nativeAgent) : agentBody(s, P.agent);
          if (openStepKeys.length) {
            const want = new Set(openStepKeys);
            P.body.querySelectorAll('details[data-step-key]').forEach((d) => { if (want.has(d.dataset.stepKey)) d.open = true; });
          }
          if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(P.body);
          P.body.scrollTop = stick ? P.body.scrollHeight : top;
          if (focusedUrl) {
            const input = P.body.querySelector('.br-url');
            if (input) { input.value = focusedUrl.value; input.focus({ preventScroll: true }); input.setSelectionRange(focusedUrl.start, focusedUrl.end); }
          }
          if (P.enter) triggerBodySwap(tab);
        } else if (P.enter) {
          triggerBodySwap(tab);
        }
      }
      if (tab === 'browser' && typeof scheduleNativeBrowserLayout === 'function') {
        if (typeof observeNativeBrowserSlot === 'function') observeNativeBrowserSlot();
        if (typeof observeFrameViewport === 'function') observeFrameViewport();
        scheduleNativeBrowserLayout();
      }
      return;
    }
    // open(sid, 'preview', { path }) 指定的文件：列表读到后选中它最新的一版
    if (P.want && P.want.sid === s.id) {
      const vs = L.byPath.get(P.want.path);
      if (vs) { remember('pick', s.id, latestOf(L, vs[0]).id); P.want = null; }
      else if (!anyLoading(s)) P.want = null;
    }
    const a = tab === 'preview' ? current(s, L) : null;
    const g = sigs(s, tab, L, a);
    if (force || g.hs !== P.hsig) { P.hsig = g.hs; P.head.innerHTML = headHtml(host, tab, lib(host), a); afterHead(); }
    if (force || g.bs !== P.bsig) { P.bsig = g.bs; paint(s, tab, L, a); }
  }
  function paint(s, tab, L, a) {
    P.body.className = 'pn-body is-' + tab;
    P.body.setAttribute('aria-labelledby', 'pn-tab-' + tab);
    if (tab === 'preview') {
      P.body.innerHTML = previewBody(s, L, a);
      P.body.scrollTop = 0;
      P.head.classList.remove('is-scrolled');
      watchStage();
    } else {
      const top = P.body.scrollTop;
      const keep = MH.msg.captureState(P.body);
      P.body.innerHTML = tab === 'files' ? filesBody(s, L) : changesHtml(s);
      MH.msg.restoreState(P.body, keep);
      P.body.scrollTop = top;
      if (P.focus && tab === 'changes') {
        const grp = P.body.querySelector('.pn-group[data-mid="' + CSS.escape(P.focus) + '"]');
        if (grp) { P.body.scrollTop = grp.offsetTop - 12; }
      }
      P.head.classList.toggle('is-scrolled', P.body.scrollTop > 2);
      watchStage();
    }
    if (P.enter) {
      triggerBodySwap(tab);
    }
  }

  const pendingVersionSids = new Set();
  function hasTrackedFilesFor(sid) {
    if (!sid) return false;
    if (P.pf && P.pf.sid === sid) return true;
    const prefix = sid + '|';
    for (const k in P.pfc) if (k.startsWith(prefix)) return true;
    for (const k in P.gitDiffs) {
      const rec = P.gitDiffs[k];
      if (rec && rec.scope === 'workspace' && rec.sid === sid && !rec.stale) return true;
    }
    return false;
  }
  function flushFileVersions() {
    if (!pendingVersionSids.size) return;
    const sids = Array.from(pendingVersionSids);
    pendingVersionSids.clear();
    for (let i = 0; i < sids.length; i++) {
      const sid = sids[i];
      if (hasTrackedFilesFor(sid)) checkFileVersion(sid);
    }
  }
  let raf = 0, streamTimer = 0, lastPanelAt = 0, typingDeferred = false;
  function flushSchedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      lastPanelAt = Date.now();
      flushFileVersions();
      const isVis = visible();
      const id = taskId();
      if (id) {
        const s = sessionOf(id);
        if (isVis || !s || !s.busy) ensureAll(id);
      }
      if (isVis) render();
    });
  }
  function schedule(fromStream) {
    // 键入/IME 组合期间让位主线程，停顿后合并刷新右栏与文件版本检查
    if (typeof MH.typingActive === 'function' && MH.typingActive() && typeof MH.afterTyping === 'function') {
      if (streamTimer) { clearTimeout(streamTimer); streamTimer = 0; }
      if (!typingDeferred) {
        typingDeferred = true;
        MH.afterTyping(() => {
          typingDeferred = false;
          flushSchedule();
        });
      }
      return;
    }
    if (fromStream) {
      const elapsed = Date.now() - lastPanelAt;
      if (elapsed < 280) {
        if (!streamTimer) streamTimer = setTimeout(() => { streamTimer = 0; schedule(false); }, 280 - elapsed);
        return;
      }
    }
    if (streamTimer) { clearTimeout(streamTimer); streamTimer = 0; }
    flushSchedule();
  }

  /* ================= 打开与关闭 =================
     open(sid, tab, opts)：tab 是 preview、files、changes；opts.mid 定位到变更里的某一轮，opts.art 或 opts.path 指定预览的文件。
     手动打开、关闭都按任务记住（opts.remember === false 时不记） */
  function open(sessionId, tab, opts) {
    opts = opts || {};
    const sid = sessionId || taskId() || P.sid;
    MH.state.panel.open = true;
    if (TABS.indexOf(tab) < 0) tab = null;
    if (!tab && sid && opts.smartIfEmpty && !docsOf(sid).list.length) {
      const s = sessionOf(sid);
      if (s) tab = smartTab(s);
    }
    if (tab) MH.state.panel.tab = tab;
    if (sid && opts.remember !== false) remember('choice', sid, 'open');
    if (sid && opts.art) { remember('pick', sid, opts.art); P.pf = null; }
    if (sid && opts.file && !opts.fileTarget) {
      return openFile({ ownerSessionId: opts.ownerSessionId || sid, path: opts.file, line: opts.line, project: opts.project }, { panelSessionId: sid, focus: opts.focus });
    }
    if (sid) {
      const doc = docFor(tab || (opts.file ? 'tree' : null), opts);
      if (doc) addDoc(sid, doc);
      else if (!docsOf(sid).active) addDoc(sid, 'v:' + viewOfTab(curTab()));
    }
    if (opts.url) navTo(opts.url, browserSessionId(sid));
    P.want = sid && opts.path ? { sid, path: slash(opts.path).toLowerCase() } : null;
    MH.save();
    if (sid && sid !== P.sid) { P.sid = sid; dirty(); }
    P.visit = sid || taskId();
    P.focus = opts.mid || null;
    P.enter = true;
    sync({ skipRender: true, manualOpen: true });
    render(true);
    MH.emit('panel', { open: true });
    if (opts.focus !== false) {
      const t = P.head && P.head.querySelector('.pn-tab[aria-selected="true"]');
      if (t) t.focus({ preventScroll: true });
    }
    if (opts.mid) setTimeout(() => unfocusGroup(opts.mid), 1600);
  }
  // The absolute path stays ephemeral, never in tree state, saved tabs or preview URLs.
  const externalOpenInFlight = new Set();
  function shouldConfirmExternalFileOpen() {
    const model = MH.model || M;
    return !!(model && model.settings && model.settings.confirmExternalFileOpen === true);
  }
  function persistConfirmExternalFileOpen(enabled) {
    const next = !!enabled;
    const model = MH.model || M;
    if (model && model.settings && typeof model.settings === 'object') model.settings.confirmExternalFileOpen = next;
    if (model && typeof model.patchSettings === 'function') {
      return Promise.resolve(model.patchSettings({ confirmExternalFileOpen: next })).catch(() => {});
    }
    if (MH.api && typeof MH.api.patch === 'function') {
      return Promise.resolve(MH.api.patch('/api/settings', { confirmExternalFileOpen: next })).catch(() => {});
    }
    return Promise.resolve();
  }
  function openExternalFileDirect({ ownerSessionId, project, path }, messageId) {
    if (!MH.md || typeof MH.md.canOpenExternalDocument !== 'function' || !MH.md.canOpenExternalDocument(path)) {
      return confirmExternalFile({ ownerSessionId, project, path }, messageId);
    }
    if (sessionOf(ownerSessionId)?.project !== project) {
      MH.toast('文件所属项目已变化，请从原消息重新打开');
      return false;
    }
    const key = [ownerSessionId, project, messageId, path].join('\0');
    if (externalOpenInFlight.has(key)) return true;
    externalOpenInFlight.add(key);
    const name = (MH.basename && MH.basename(path)) || String(path || '').split(/[\\/]/).pop() || path;
    MH.toast('正在打开 ' + name + '…');
    Promise.resolve()
      .then(() => MH.api.post('/api/sessions/' + enc(ownerSessionId) + '/open-external-file', { project, messageId, path, target: 'default' }))
      .then((result) => {
        if (result?.ok !== true || result.target !== 'default' || result.launchObserved !== true) {
          throw new Error('未能确认系统已接收打开请求');
        }
      })
      .catch((err) => {
        MH.toast((err && err.message) || '文件打开失败，请检查路径后重试', { icon: 'alert-circle', tone: 'err' });
      })
      .finally(() => {
        externalOpenInFlight.delete(key);
      });
    return true;
  }
  function confirmExternalFile({ ownerSessionId, project, path }, messageId) {
    const canOpen = !!(MH.md && typeof MH.md.canOpenExternalDocument === 'function' && MH.md.canOpenExternalDocument(path));
    const skipConfirmHtml = canOpen
      ? '<label class="pf-external-opt" style="display:flex;align-items:flex-start;gap:8px;margin-top:12px;font-size:12.5px;line-height:1.45;color:var(--text-2);cursor:pointer;user-select:none">' +
        '<input type="checkbox" data-external-skip-confirm style="margin:2px 0 0;flex:none;accent-color:var(--accent)">' +
        '<span>下次打开安全文档与媒体时直接打开，不再弹窗</span></label>'
      : '';
    MH.modal({
      className: 'pf-external-modal', width: 480, title: '打开项目外的文件？',
      desc: canOpen ? '请核对完整路径，仅打开来源可信的文件。' : '这种文件仅支持在文件夹中显示。',
      body: '<bdi class="pf-external-path mono" dir="ltr">' + esc(path) + '</bdi>' + skipConfirmHtml + '<div class="field-error" role="alert" hidden></div>',
      foot: '<button type="button" class="btn btn-ghost" data-close autofocus>取消</button>' +
        '<button type="button" class="btn ' + (canOpen ? 'btn-secondary' : 'btn-primary') + '" data-open-target="explorer">显示位置</button>' +
        (canOpen ? '<button type="button" class="btn btn-primary" data-open-target="default">用默认应用打开</button>' : ''),
      onMount(dlg, close) {
        const buttons = dlg.querySelectorAll('[data-open-target]');
        const cancel = dlg.querySelector('.modal-foot [data-close]');
        const error = dlg.querySelector('[role="alert"]');
        const skipOpt = dlg.querySelector('[data-external-skip-confirm]');
        if (cancel && typeof cancel.focus === 'function') cancel.focus({ preventScroll: true });
        buttons.forEach(button => button.addEventListener('click', async e => {
          if (!e.isTrusted || button.disabled || !dlg.isConnected) return;
          if (sessionOf(ownerSessionId)?.project !== project) {
            close(); MH.toast('文件所属项目已变化，请从原消息重新打开'); return;
          }
          const target = button.dataset.openTarget, label = button.textContent;
          buttons.forEach(b => { b.disabled = true; });
          cancel.textContent = '关闭';
          error.hidden = true;
          button.textContent = target === 'default' ? '正在打开…' : '正在定位…';
          try {
            const result = await MH.api.post('/api/sessions/' + enc(ownerSessionId) + '/open-external-file', { project, messageId, path, target });
            if (result?.ok !== true || result.target !== target || result.launchObserved !== true) throw new Error('未能确认系统已接收打开请求');
            if (target === 'default' && skipOpt && skipOpt.checked) {
              persistConfirmExternalFileOpen(false);
            }
            close();
          } catch (err) {
            const message = err?.message || '文件打开失败，请检查路径后重试';
            if (!dlg.isConnected) { MH.toast(message); return; }
            error.textContent = message; error.hidden = false;
            cancel.textContent = '取消';
            button.textContent = label;
            buttons.forEach(b => { b.disabled = false; });
          }
        }));
      },
    });
    return true;
  }
  function openFile(locator, options) {
    const value = locator && typeof locator === 'object' ? locator : null;
    const target = value ? Object.fromEntries(['ownerSessionId', 'project', 'path', 'line', 'revision', 'source', 'nativeSourceId', 'nativeSourceRevision', 'nativeId', 'artifactId', 'resolve'].filter(key => value[key] !== undefined).map(key => [key, value[key]])) : null;
    const panelSid = options && options.panelSessionId || taskId() || P.sid;
    const owner = target && sessionOf(target.ownerSessionId);
    if (!target || !owner || typeof target.path !== 'string') { MH.toast('找不到文件所属会话，请从原消息重新打开'); return false; }
    if (!target.nativeSourceId && target.project && slash(target.project).replace(/\/+$/, '').toLowerCase() !== slash(owner.project).replace(/\/+$/, '').toLowerCase()) { MH.toast('文件所属项目已变化，请从原消息重新打开'); return false; }
    if (target.nativeSourceId) {
      const sources = M.nativeTranscriptSources ? M.nativeTranscriptSources(owner) : [];
      const source = sources.find(x => x.id === target.nativeSourceId);
      if (!source || !target.nativeSourceRevision || !target.project || source.project && slash(source.project).toLowerCase() !== slash(target.project).toLowerCase()) { MH.toast('原生文件来源尚未核对或归属已变化，请重新加载原生历史'); return false; }
      target.source = 'native-workspace-current';
    } else { target.source = target.source === 'artifact' && options && options.snapshot === true ? 'artifact' : 'workspace'; target.project = owner.project; }
    const rel = relOf({ project: target.project }, target.path);
    if (!rel) {
      const absolute = /^(?:[a-z]:[\\/]|\/(?![\\/]))/i.test(target.path);
      if (absolute && options?.messageId && !options.snapshot && value.project === owner.project && !target.nativeSourceId &&
          !target.artifactId && !target.resolve && value.source === 'workspace' &&
          !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)|[\\/]$|[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(target.path)) {
        if (MH.md && typeof MH.md.canOpenExternalDocument === 'function' && MH.md.canOpenExternalDocument(target.path) && !shouldConfirmExternalFileOpen()) {
          return openExternalFileDirect(target, options.messageId);
        }
        return confirmExternalFile(target, options.messageId);
      }
      MH.toast('文件路径不在所属项目目录内，无法打开：' + target.path); return false;
    }
    target.resolve = target.resolve === 'basename' && !/[\\/]/.test(target.path) ? 'basename' : null;
    target.path = rel;
    target.line = Number.isSafeInteger(target.line) && target.line > 0 ? target.line : null;
    if (target.source === 'artifact' && target.artifactId) { open(panelSid, 'preview', { art: target.artifactId, focus: options && options.focus }); return true; }
    const doc = fileDoc(target);
    P.fileTargets[doc] = target; prefs.fileTargets[doc] = target;
    P.fileError = null;
    // An explicit open always reads current bytes, including changes made outside MH.
    if (panelSid && panelSid !== P.sid) { P.sid = panelSid; dirty(); }
    const rec = treeRecord(targetSession(target));
    rec.panelSid = panelSid;
    openPf(rec, target.path, target);
    open(panelSid, 'tree', { file: target.path, fileTarget: target, focus: options && options.focus });
    return true;
  }
  function openAttachmentVideo(meta, options) {
    const sid = options?.panelSessionId || taskId() || P.sid;
    if (MH.embed || !sid || !sessionOf(sid) || !meta || meta.kind !== 'file' ||
        typeof meta.id !== 'string' || !/^a_[a-f0-9]{16}$/.test(meta.id) ||
        typeof meta.name !== 'string' || !/^[^/\\\x00-\x1f]+\.mp4$/i.test(meta.name) ||
        !Number.isSafeInteger(meta.bytes) || meta.bytes <= 0) return false;
    const videoDoc = 'u:' + enc(sid) + '|' + meta.id;
    videoDocs.set(videoDoc, { sid, id: meta.id, name: meta.name, bytes: meta.bytes });
    open(sid, 'preview', { videoDoc });
    return true;
  }
  function openChanges(locator, options) {
    const owner = locator && sessionOf(locator.ownerSessionId), panelSid = options && options.panelSessionId || taskId() || P.sid;
    if (!owner || locator.project && slash(owner.project).toLowerCase() !== slash(locator.project).toLowerCase()) { MH.toast('变更所属会话或项目已变化，请从原消息重新打开'); return false; }
    const target = { ownerSessionId: owner.id, project: owner.project, messageId: locator.messageId || null };
    const id = 'c:' + enc(owner.id) + '|' + enc(target.messageId || ''); P.fileTargets[id] = target;
    open(panelSid, 'changes', { changeTarget: target, mid: target.messageId });
    return true;
  }
  /** 定位的高亮过一会儿淡掉：只摘掉类名、更新签名，不重绘整个列表 */
  function unfocusGroup(mid) {
    if (P.focus !== mid) return;
    P.focus = null;
    if (!P.body) return;
    P.body.querySelectorAll('.pn-group.is-target').forEach((g) => g.classList.remove('is-target'));
    const s = sessionOf(P.sid);
    if (s && visible()) { const tab = curTab(); const L = lib(s); P.bsig = sigs(s, tab, L, tab === 'preview' ? current(s, L) : null).bs; }
  }
  function close(opts) {
    const hadFocus = P.el && P.el.contains(document.activeElement);
    MH.state.panel.open = false;
    const id = taskId();
    if (id && !(opts && opts.remember === false)) remember('choice', id, 'closed');
    MH.save();
    sync();
    MH.emit('panel', { open: false });
    if (hadFocus) { const b = document.querySelector('.th-changes-btn'); if (b) b.focus({ preventScroll: true }); }
  }
  function toggle(sessionId) {
    const sid = sessionId || taskId();
    if (visible()) {
      if (sid && P.sid && sid !== P.sid) {
        const s = sessionOf(sid);
        open(sid, s && !docsOf(sid).list.length ? smartTab(s) : null);
        return;
      }
      close();
      return;
    }
    const s = sessionOf(sid);
    // 已经开过页签的任务：恢复上次的页签；第一次打开才按内容挑一个
    open(sid, s && !(sid && docsOf(sid).list.length) ? smartTab(s) : null);
  }
  function isBrowserToolItem(it) {
    if (!it || typeof it !== 'object') return false;
    if (it.browserAction && typeof it.browserAction === 'object') return true;
    const server = String(it.server || '').trim().toLowerCase();
    if (server === 'mh_browser') return true;
    const t = String(it.type || it.kind || '').trim();
    const tool = String(it.tool || it.name || '').trim();
    const title = String(it.title || it.summary || it.command || '').trim();
    return /^(?:MCP\s+Tool\s+)?mh_browse$/i.test(t)
      || /^(?:MCP\s+Tool\s+)?mh_browse$/i.test(tool)
      || /^(?:MCP\s+Tool\s+)?(?:mcp__mh_browser__)?browser_(?:navigate|snapshot|click|type|screenshot|close|scroll|press|hover|drag|select|wait|back|forward|reload|tabs|new_?tab|switch_?tab|close_?tab|pick|viewport)$/i.test(tool || t)
      || /^(?:(?:Run|MCP\s+Tool|Tool)\s+)?(?:(?:mh_context_evidence|mh_browser)\s*[/:.]\s*)?(?:mh_browse|mcp__mh_browser__browser_[a-z_]+|browser_(?:navigate|snapshot|click|type|screenshot|close|scroll|press|hover|drag|select|wait|back|forward|reload|tabs|new_?tab|switch_?tab|close_?tab|pick|viewport))\b/i.test(title);
  }
  const browserToolCheckCache = new Map();
  function messageHasBrowserTool(m) {
    if (!m || m.role !== 'agent') return false;
    const useExec = Boolean(m.execution && Array.isArray(m.execution.items) && m.execution.items.length);
    const items = useExec ? m.execution.items : (Array.isArray(m.tools) ? m.tools : []);
    const len = items.length;
    if (!len) return false;
    const mid = typeof m.id === 'string' && m.id ? m.id : '';
    const cached = mid ? browserToolCheckCache.get(mid) : null;
    let scanFrom = 0;
    if (cached && cached.useExec === useExec) {
      if (cached.hasBrowser && cached.foundIdx < len &&
          (items[cached.foundIdx] === cached.foundRef || isBrowserToolItem(items[cached.foundIdx]))) {
        return true;
      }
      if (!cached.hasBrowser && len >= cached.len) {
        if (cached.len > 0 && items[cached.len - 1] === cached.lastRef) {
          if (len === cached.len) return false;
          scanFrom = cached.len;
        } else if (cached.len >= 2 && items[cached.len - 2] === cached.secondLastRef) {
          scanFrom = cached.len - 1;
        } else if (cached.len >= 4 && items[cached.len - 4] === cached.fourthLastRef) {
          scanFrom = cached.len - 3;
        }
      }
    }
    for (let i = len - 1; i >= scanFrom; i--) {
      if (isBrowserToolItem(items[i])) {
        if (mid) {
          if (browserToolCheckCache.size >= 64 && !browserToolCheckCache.has(mid)) {
            browserToolCheckCache.delete(browserToolCheckCache.keys().next().value);
          }
          browserToolCheckCache.set(mid, {
            useExec, len, hasBrowser: true, foundIdx: i, foundRef: items[i],
            lastRef: null, secondLastRef: null, fourthLastRef: null
          });
        }
        return true;
      }
    }
    if (mid) {
      if (browserToolCheckCache.size >= 64 && !browserToolCheckCache.has(mid)) {
        browserToolCheckCache.delete(browserToolCheckCache.keys().next().value);
      }
      browserToolCheckCache.set(mid, {
        useExec, len, hasBrowser: false, foundIdx: -1, foundRef: null,
        lastRef: items[len - 1],
        secondLastRef: len >= 2 ? items[len - 2] : null,
        fourthLastRef: len >= 4 ? items[len - 4] : null
      });
    }
    return false;
  }
  function latestActiveBrowserMsg(s) {
    const msgs = s && Array.isArray(s.messages) ? s.messages : [];
    for (let i = msgs.length - 1; i >= 0 && i >= msgs.length - 4; i--) {
      const m = msgs[i];
      if (!m || m.role !== 'agent') continue;
      if (messageHasBrowserTool(m)) return m;
      if (m.status === 'streaming' || m.status === 'stopping') continue;
      break;
    }
    return null;
  }
  function sessionHasBrowserActivity(s) {
    if (!s) return false;
    const brSid = typeof browserSessionId === 'function' ? browserSessionId(s.id) : s.id;
    const rec = brSid && P.br[brSid];
    if (rec && rec.data && (rec.data.aiActive || (rec.data.enabled && rec.data.url))) return true;
    if (latestActiveBrowserMsg(s)) return true;
    const lane = brSid && brSid !== s.id ? sessionOf(brSid) : null;
    return !!(lane && latestActiveBrowserMsg(lane));
  }
  const autoBrowserShown = new Set();
  // Viewing another member's page never changes the recipient or enables
  // tools in a draft. An explicit page selection takes priority over events.
  function followBrowserAction(parent, sid, generation) {
    if (MH.embed || !parent || parent !== taskId() || !sid || !generation) return;
    const members = groupBrowserMembers(parent);
    const member = members.find(m => m.laneSid === sid);
    if (sid !== parent && !member && browserSessionId(parent) !== sid) return;
    if (document.activeElement?.classList?.contains('br-url') && sid !== browserSessionId(parent)) return;
    if (member) {
      followingBrowser.set(parent, sid);
      if (followingBrowser.size > 64) followingBrowser.delete(followingBrowser.keys().next().value);
    }
    if (browserPickMap()[parent]) return;
    maybeAutoSurfaceBrowser(parent, sid, sid + ':' + generation + ':live');
    if (P.sid === parent && visible() && curTab() === 'browser') schedule();
  }
  function maybeAutoSurfaceBrowser(parentSid, targetSid, dedupeKey) {
    if (MH.embed || !parentSid || !dedupeKey || taskId() !== parentSid) return;
    if (autoBrowserShown.has(dedupeKey)) return;
    autoBrowserShown.add(dedupeKey);
    if (autoBrowserShown.size > 64) autoBrowserShown.delete(autoBrowserShown.values().next().value);
    const activeBrSid = typeof browserSessionId === 'function' ? browserSessionId(parentSid) : parentSid;
    const refreshSid = targetSid || activeBrSid;
    if (visible()) {
      if (curTab() !== 'browser') {
        open(parentSid, 'browser', { focus: false, remember: false });
      }
      if (refreshSid && typeof loadBrowser === 'function') loadBrowser(refreshSid, true);
      return;
    }
    // Panel closed: auto-open on dock-width desktops unless the user explicitly closed the panel on this task.
    if (prefs.choice[parentSid] !== 'closed' && fit(MH.state.panelW || DEFAULT_W).mode === 'dock') {
      open(parentSid, 'browser', { focus: false, remember: false });
      if (refreshSid && typeof loadBrowser === 'function') loadBrowser(refreshSid, true);
      return;
    }
    // Otherwise quietly register the browser tab so it is ready as soon as the user opens the panel.
    const d = docsOf(parentSid);
    if (d.list.indexOf('v:browser') < 0) {
      d.list.push('v:browser');
      remember('docs', parentSid, d);
    }
  }
  /** 手动打开时停在哪：按当前会话实际上下文智能选择，不再固定落到文件树；空白会话落到工作台新标签页 */
  function smartTab(s) {
    if (sessionHasBrowserActivity(s)) return 'browser';
    const L = lib(s);
    if (L.groups.some((g) => g.arts.some(canPreview))) return 'preview';
    if (turns(s).length) return 'changes';
    if (agentsOf(s).total > 0) return 'agents';
    if (activeTasks(s)) return 'plan';
    return MH.panelWorkspace ? 'workspace' : (s && s.project ? 'tree' : 'preview');
  }

  /* ================= 拖动调宽 ================= */
  function bindResizer(handle) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const a = app();
      const slot = document.getElementById('panel-slot');
      const right = slot ? slot.getBoundingClientRect().right : a.getBoundingClientRect().right;
      const maxW = fit(Math.max(MAX_W, window.innerWidth)).w;
      let moved = false, dragRaf = 0, nextW = MH.state.panelW || DEFAULT_W;
      const applyDragW = () => {
        dragRaf = 0;
        MH.state.panelW = nextW;
        a.style.setProperty('--panel-w', nextW + 'px');
        handle.setAttribute('aria-valuenow', String(nextW));
        if (typeof scheduleNativeBrowserLayout === 'function') scheduleNativeBrowserLayout();
      };
      const move = (ev) => {
        moved = true;
        const raw = Math.round(right - ev.clientX);
        nextW = Math.max(MIN_W, Math.min(maxW, raw));
        if (!dragRaf) dragRaf = requestAnimationFrame(applyDragW);
      };
      const up = () => {
        if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; applyDragW(); }
        a.classList.remove('is-resizing');
        if (moved) {
          const probe = fit(DEFAULT_W);
          prefs.wCustom = true;
          if (probe.mode === 'dock') {
            const usable = probe.max + MIN_STAGE;
            prefs.wUsable = usable;
            prefs.wRatio = usable > 0 ? Math.max(0.25, Math.min(0.85, +(nextW / usable).toFixed(4))) : 0;
          }
          savePrefs();
        }
        layout();
        if (typeof scheduleNativeBrowserLayout === 'function') scheduleNativeBrowserLayout();
        MH.save();
      };
      if (MH.startResizeDrag(e, move, up)) {
        a.classList.add('is-resizing');
        if (typeof hideNativeBrowser === 'function') hideNativeBrowser();
      }
    });
    handle.addEventListener('dblclick', () => { MH.state.panelW = DEFAULT_W; prefs.wCustom = false; prefs.wRatio = 0; prefs.wUsable = 0; savePrefs(); layout(); MH.save(); });
    handle.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const curW = fit(desiredPanelW()).w;
      const nextW = fit(curW + (e.key === 'ArrowLeft' ? 24 : -24)).w;
      MH.state.panelW = nextW;
      const probe = fit(DEFAULT_W);
      prefs.wCustom = true;
      if (probe.mode === 'dock') {
        const usable = probe.max + MIN_STAGE;
        prefs.wUsable = usable;
        prefs.wRatio = usable > 0 ? Math.max(0.25, Math.min(0.85, +(nextW / usable).toFixed(4))) : 0;
      }
      savePrefs();
      layout(); MH.save();
    });
  }

  /** 页签之间用左右方向键切换（role=tablist 的习惯） */
  function tabKeys(e) {
    const t = e.target.closest && e.target.closest('.pn-tab');
    if (!t) return;
    const all = Array.from(P.head.querySelectorAll('.pn-tab'));
    let i = all.indexOf(t);
    if (e.key === 'ArrowRight') i++;
    else if (e.key === 'ArrowLeft') i--;
    else if (e.key === 'Home') i = 0;
    else if (e.key === 'End') i = all.length - 1;
    else return;
    e.preventDefault();
    const next = all[(i + all.length) % all.length];
    A['pn-tab'](next);
    const again = P.head.querySelector('.pn-tab[data-doc="' + CSS.escape(next.dataset.doc || '') + '"]');
    if (again) again.focus({ preventScroll: true });
  }
  /** 媒体读取失败时只更新对应预览，不影响其它文件。 */
  function onMedia(e) {
    const img = e.target;
    if (img && img.tagName === 'VIDEO' && e.type === 'error' && img.matches('.pf-video')) {
      const stage = img.closest('.pv-stage');
      if (stage) {
        stage.closest('.pv')?.querySelector('.pv-foot [data-action="pn-video-expand"]')?.remove();
        stage.innerHTML = emptyHtml('file', '无法播放这个视频', '文件可能已更改，或当前播放器不支持这种编码。请重新打开文件或使用本机播放器。');
      }
      return;
    }
    if (!img || img.tagName !== 'IMG') return;
    if (e.type === 'load') {
      const dim = img.closest('.pv') ? P.body.querySelector('[data-dim]') : null;
      if (dim && img.naturalWidth) dim.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' 像素 · ';
      return;
    }
    const ic = img.closest('.art-ic');
    if (ic) { ic.innerHTML = MH.icon('image'); return; }
    if (img.matches && img.matches('.md-inline-badge-img')) {
      const alt = img.getAttribute('alt') || img.dataset.pnImgName || '图片';
      const fallback = document.createElement('span');
      fallback.className = 'md-badge-pill is-fallback';
      fallback.innerHTML = '<span class="md-badge-v">' + esc(alt) + '</span>';
      img.replaceWith(fallback);
      return;
    }
    if (img.matches && img.matches('.md-inline-img')) {
      const fig = img.closest('.md-inline-figure');
      if (fig) {
        const alt = img.getAttribute('alt') || img.dataset.pnImgName || img.dataset.pnImgPath || '图片';
        const rel = img.dataset.pnImgPath || '';
        fig.classList.add('is-error');
        fig.innerHTML = '<div class="md-inline-img-fallback">' + MH.icon('image', 'ic-sm') +
          '<span class="md-inline-fb-main"><b>' + esc(alt) + '</b><em>' + esc(rel ? '图片未找到或无法加载：' + rel : '图片未找到或无法加载') + '</em></span></div>';
      }
      return;
    }
    const box = img.closest('.art-img');
    if (box && box.parentElement) {
      box.parentElement.className = 'pv-stage is-msg';
      box.outerHTML = '<div class="pv-msg"><span class="pn-empty-ic">' + MH.icon('image') + '</span><b>这张图片没法在这里显示</b><span>可以下载后查看。</span></div>';
    }
  }

  function init() {
    const slot = document.getElementById('panel-slot');
    if (!slot || P.el) return;
    // 默认宽度改用自适应黄金比例：未手动拖过的人（含旧默认 520/560/680）保持自动比例
    if (!prefs.wCustom) {
      const w = MH.state.panelW;
      if (w && w !== 520 && w !== OLD_DEFAULT_W && w !== DEFAULT_W) { prefs.wCustom = true; savePrefs(); }
      else MH.state.panelW = DEFAULT_W;
    }
    slot.innerHTML = '<aside class="panel" role="complementary" aria-label="审阅区">' +
      '<div class="pn-switch" hidden></div><div class="pn-head"></div><div class="pn-body" id="pn-body" role="tabpanel"></div></aside>' +
      '<div class="panel-resizer" role="separator" aria-orientation="vertical" aria-label="调整审阅区宽度" tabindex="0" data-tip="拖动调整宽度，双击恢复"></div>';
    P.el = slot.querySelector('.panel');
    P.resizer = slot.querySelector('.panel-resizer');
    P.head = slot.querySelector('.pn-head');
    P.body = slot.querySelector('.pn-body');
    bindResizer(P.resizer);
    P.el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !MH.menu.isOpen() && !e.defaultPrevented) { e.preventDefault(); close(); }
    });
    P.head.addEventListener('keydown', tabKeys);
    // 内容滚到头部下面时才出现一条发丝线（被动监听，且仅在布尔状态翻转时写 DOM）
    let headScrolled = false;
    P.body.addEventListener('scroll', (e) => {
      const t = e.target;
      if (t === P.body || (t.classList && t.classList.contains('pv-stage'))) {
        const next = t.scrollTop > 2;
        if (next !== headScrolled) { headScrolled = next; P.head.classList.toggle('is-scrolled', next); }
      }
    }, { capture: true, passive: true });
    P.body.addEventListener('load', onMedia, true);
    P.body.addEventListener('error', onMedia, true);
    P.body.addEventListener('keydown', treeKeys);
    P.body.addEventListener('dblclick', (e) => {
      const v = e.target && e.target.closest && e.target.closest('.pf-video');
      if (!v) return;
      e.preventDefault();
      e.stopPropagation();
      const pv = v.closest('.pv');
      const footBtn = pv && pv.querySelector('.pv-foot [data-action="pn-video-expand"]');
      const title = (footBtn && footBtn.dataset && footBtn.dataset.videoTitle) || v.getAttribute('aria-label') || '视频预览';
      const sizeLabel = (footBtn && footBtn.dataset && footBtn.dataset.videoSize) || (pv && pv.querySelector('.pv-note') && pv.querySelector('.pv-note').textContent) || '';
      openVideoLightbox(v, title, sizeLabel);
    }, true);
    P.body.addEventListener('input', (e) => {
      if (e.target.matches('.pn-ch-search')) {
        P.ch.query = e.target.value;
        const secIn = P.body.querySelector('.pn-ch-sec-in');
        if (secIn && Array.isArray(P.ch.lastTreeFiles)) {
          secIn.innerHTML = changedTreeHtml(P.ch.lastTreeFiles);
          const s = sessionOf(P.changeTarget ? P.changeTarget.ownerSessionId : P.sid);
          if (s) P.bsig = sigs(s, curTab(), lib(s), null).bs;
          return;
        }
        const start = e.target.selectionStart, end = e.target.selectionEnd;
        render(true);
        const inp = P.body.querySelector('.pn-ch-search');
        if (inp) { inp.focus({ preventScroll: true }); inp.setSelectionRange(start ?? inp.value.length, end ?? inp.value.length); }
        return;
      }
      if (!e.target.matches('.pn-tree-search') || !P.tree) return;
      P.tree.query = e.target.value;
      renderTree(sessionOf(P.sid), P.tree);
    });
    const lastPanelRelSig = new Map();
    const panelRelevantSig = (sid) => {
      if (!sid) return '';
      const s = sessionOf(sid);
      if (!s) return 'missing:' + sid;
      const msgs = s.messages || [];
      const last = msgs.length ? msgs[msgs.length - 1] : null;
      const lastKey = last ? (last.id || '') + ':' + (last.status || '') + ':' + (typeof last.text === 'string' ? last.text.length : 0) + ':' + (last.artifacts ? last.artifacts.length : 0) : '';
      let out = sid + ':' + (s.rev ?? '') + ':' + (s.busy ? 1 : 0) + ':' + (s.stopState || '') + ':' + (s.updatedAt || '') + ':' + msgs.length + ':' + lastKey;
      const kids = typeof M.childrenOf === 'function' ? M.childrenOf(sid) : [];
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i];
        if (c) out += '|C:' + c.id + ':' + (c.rev ?? '') + ':' + (c.busy ? 1 : 0) + ':' + (c.stopState || '');
      }
      if (typeof M.sessionTasks === 'function') {
        const ts = M.sessionTasks(sid);
        for (let i = 0; i < ts.length; i++) {
          const t = ts[i];
          if (t) out += '|T:' + t.id + ':' + (t.status || '') + ':' + (t.executionPhase || '') + ':' + (t.revertedAt || '');
        }
      }
      if (typeof M.sessionWorkflows === 'function') {
        const wfs = M.sessionWorkflows(sid);
        for (let i = 0; i < wfs.length; i++) {
          const w = wfs[i];
          if (w) out += '|W:' + w.id + ':' + (w.rev ?? '') + ':' + (w.status || '') + ':' + (w.currentStep ?? '');
        }
      }
      return out;
    };
    const panelSigChanged = (sid) => {
      if (!sid) return false;
      const next = panelRelevantSig(sid);
      if (lastPanelRelSig.get(sid) === next) return false;
      lastPanelRelSig.set(sid, next);
      if (lastPanelRelSig.size > 32) lastPanelRelSig.delete(lastPanelRelSig.keys().next().value);
      return true;
    };
    MH.on('route', () => lastPanelRelSig.clear());
    MH.on('route', () => sync({ deferRender: true }));
    MH.on('browser:target', ({ sessionId }) => {
      followingBrowser.delete(sessionId);
      if (P.sid === sessionId && visible() && curTab() === 'browser') schedule();
    });
    MH.on('browser:control', ({ sessionId }) => {
      if (P.sid === sessionId && visible() && curTab() === 'browser') schedule();
    });
    MH.on('compose:member', () => {
      if (P.sid) followingBrowser.delete(P.sid);
      if (P.sid && visible() && curTab() === 'browser') schedule();
    });
    MH.on('browser:activity', (ev) => {
      if (MH.embed || !ev?.sessionId || ev.parentSessionId !== taskId()) return;
      const sid = ev.sessionId;
      const rec = browserRecord(sid);
      if (rec.data?.generation === ev.generation && (rec.data.aiStopped || rec.data.revision > ev.revision)) return;
      const at = Number(ev.at) || Date.now();
      followBrowserAction(ev.parentSessionId, sid, ev.generation);
      if (rec.data && (!ev.generation || rec.data.generation === ev.generation) && !rec.data.aiStopped) {
        rec.liveHint = null;
        const prevAt = Number(rec.data.aiAction?.at || 0);
        if (!rec.data.aiAction || at >= prevAt) {
          const prevAct = rec.data.aiAction;
          const hasEvPt = Number.isFinite(ev.x) && Number.isFinite(ev.y);
          const nextAction = {
            op: ev.op,
            at,
            ...(typeof ev.actionLabel === 'string' && ev.actionLabel ? { actionLabel: ev.actionLabel } : {}),
          };
          if (hasEvPt) {
            nextAction.x = ev.x;
            nextAction.y = ev.y;
            if (Number.isFinite(ev.viewportWidth)) nextAction.viewportWidth = ev.viewportWidth;
            if (Number.isFinite(ev.viewportHeight)) nextAction.viewportHeight = ev.viewportHeight;
            if (ev.rect && typeof ev.rect === 'object') nextAction.rect = ev.rect;
          } else if (prevAct && prevAct.op === ev.op && at === prevAt && !prevAct.pendingCoords) {
            if (!nextAction.actionLabel && prevAct.actionLabel) nextAction.actionLabel = prevAct.actionLabel;
            if (Number.isFinite(prevAct.x) && Number.isFinite(prevAct.y)) {
              nextAction.x = prevAct.x;
              nextAction.y = prevAct.y;
              if (Number.isFinite(prevAct.viewportWidth)) nextAction.viewportWidth = prevAct.viewportWidth;
              if (Number.isFinite(prevAct.viewportHeight)) nextAction.viewportHeight = prevAct.viewportHeight;
              if (prevAct.rect && typeof prevAct.rect === 'object') nextAction.rect = prevAct.rect;
            }
          } else {
            nextAction.pendingCoords = true;
            if (Number.isFinite(ev.revision)) nextAction.hintRevision = Number(ev.revision);
          }
          rec.data = {
            ...rec.data,
            aiActive: true,
            aiAction: nextAction
          };
          recordAiAction(rec, rec.data);
        }
        if (visible() && curTab() === 'browser' && (browserSessionId() === sid || isSiblingBrowserLane(P.sid, sid))) render(false);
      } else if (!rec.data?.aiStopped) {
        rec.liveHint = { op: ev.op, generation: ev.generation || '', at };
        if (visible() && curTab() === 'browser' && (browserSessionId() === sid || isSiblingBrowserLane(P.sid, sid))) render(false);
      }
      if (visible() && curTab() === 'browser' && (browserSessionId() === sid || isSiblingBrowserLane(P.sid, sid))) {
        if (typeof scheduleBrowserRefresh === 'function') scheduleBrowserRefresh(sid);
      }
    });
    MH.on('browser:closed', ({ sessionId, state, retiredGeneration }) => {
      const rec = P.br[sessionId];
      if (!state || !rec || rec.data === state || rec.data?.generation !== (retiredGeneration || state.generation)) return;
      rec.data = state;
      rec.liveHint = null;
      if (Array.isArray(rec.actionLog)) rec.actionLog.length = 0;
      rec.lastActionKey = '';
      if (visible() && curTab() === 'browser' && (browserSessionId() === sessionId || isSiblingBrowserLane(P.sid, sessionId))) render(false);
    });
    MH.on('session', (s) => {
      const id = taskId();
      if (s && s.id) lastPanelRelSig.delete(s.id);
      if (s && s.parentSessionId) lastPanelRelSig.delete(s.parentSessionId);
      if (s && s.id && hasTrackedFilesFor(s.id)) pendingVersionSids.add(s.id);
      if (s && visible() && curTab() === 'browser' && (s.id === browserSessionId() || (id && s.parentSessionId === id))) {
        if (typeof scheduleBrowserRefresh === 'function') scheduleBrowserRefresh(s.id);
      }
      if (s && id && (s.id === id || s.parentSessionId === id)) {
        const brMsg = latestActiveBrowserMsg(s);
        if (brMsg && (brMsg.status === 'streaming' || brMsg.status === 'stopping' || s.busy)) {
          const laneSid = brMsg.laneSessionId || s.id;
          maybeAutoSurfaceBrowser(id, laneSid, laneSid + ':' + brMsg.id);
        }
      }
      if (s && ((id && (s.id === id || s.parentSessionId === id)) || (P.pf && s.id === P.pf.sid))) {
        if (visible() || !s.busy || hasTrackedFilesFor(s.id)) schedule(!!s.busy);
      }
    });
    ['sessions', 'tasks', 'workflows'].forEach((ev) => MH.on(ev, () => {
      let dirty = false;
      if (P.pf && P.pf.sid && panelSigChanged(P.pf.sid)) {
        pendingVersionSids.add(P.pf.sid);
        dirty = true;
      }
      if (P.sid && panelSigChanged(P.sid)) {
        if (hasTrackedFilesFor(P.sid)) pendingVersionSids.add(P.sid);
        dirty = true;
      }
      if (dirty && (visible() || pendingVersionSids.size)) schedule();
    }));
    MH.on('revert', (d) => { if (d && d.sessionId) { invalidateFiles(d.sessionId, true); ensureArtifacts(d.sessionId, true); } });
    MH.on('swarm', (d) => { if (d && P.sid && d.sid === P.sid && visible()) render(false); });
    MH.on('nativeTranscript', (d) => {
      const pf = P.pf;
      if (!pf || !pf.nativeSourceId || !d || d.sid !== pf.sid) return;
      const owner = sessionOf(pf.sid), source = owner && M.nativeTranscriptSources && M.nativeTranscriptSources(owner).find(x => x.id === pf.nativeSourceId);
      if (!source || source.sourceRevision && source.sourceRevision !== pf.nativeSourceRevision) {
        invalidateFiles(pf.sid, false); pf.rec = { state: 'err', error: '原生历史来源绑定已变化，请重新加载历史后打开文件' }; P.treePreviewSig = null; render(true);
      }
    });
    window.addEventListener('resize', onWindowResize);
    if (typeof ResizeObserver === 'function') {
      const appEl = app();
      if (appEl) {
        let lastAppW = appEl.clientWidth || window.innerWidth;
        new ResizeObserver(() => {
          const curW = appEl.clientWidth || window.innerWidth;
          if (curW && curW !== lastAppW) {
            lastAppW = curW;
            onWindowResize();
          }
        }).observe(appEl);
      }
    }
    MH.on('sidebar', onResize);
    MH.on('ws-strip', onResize);
    // 窄窗下点对话区域收起浮层（只是让开，不记成“这个任务不要打开”）
    document.getElementById('stage').addEventListener('pointerdown', () => {
      if (app().dataset.panelMode === 'overlay' && visible()) close({ remember: false });
    });
    if (typeof bindNativeBrowserHost === 'function') bindNativeBrowserHost();
    sync();
  }

  /* ================= 动作 ================= */
  const A = MH.actions;
  A['pn-close'] = () => close();
  function animateDiffCard(card, collapse) {
    if (!card || !card.classList) return;
    const body = card.querySelector && card.querySelector('.diff-body');
    const btn = card.querySelector && card.querySelector('[data-action="diff-toggle"]');
    const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
    if (!collapse && body && MH.diff && MH.diff.hydrateBody) MH.diff.hydrateBody(body);
    if (btn) btn.setAttribute('aria-expanded', String(!collapse));
    if (!body || reduced || typeof body.animate !== 'function') {
      card.classList.toggle('is-collapsed', collapse);
      return;
    }
    if (collapse) {
      if (card.classList.contains('is-collapsed')) return;
      const h = body.scrollHeight || body.offsetHeight;
      if (!h) { card.classList.add('is-collapsed'); return; }
      body.style.overflow = 'hidden';
      const anim = body.animate([
        { height: h + 'px', opacity: 1, transform: 'none' },
        { height: '0px', opacity: 0, transform: 'translateY(-3px)' }
      ], { duration: 175, easing: 'cubic-bezier(0.32, 0, 0.67, 0)' });
      anim.onfinish = anim.oncancel = () => { body.style.overflow = ''; card.classList.add('is-collapsed'); };
    } else {
      if (!card.classList.contains('is-collapsed')) return;
      card.classList.remove('is-collapsed');
      const h = body.scrollHeight || body.offsetHeight;
      if (!h) return;
      body.style.overflow = 'hidden';
      const anim = body.animate([
        { height: '0px', opacity: 0, transform: 'translateY(-3px)' },
        { height: h + 'px', opacity: 1, transform: 'none' }
      ], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      anim.onfinish = anim.oncancel = () => { body.style.overflow = ''; };
    }
  }
  A['pn-ch-tree-toggle'] = (el) => {
    P.ch.treeOpen = !P.ch.treeOpen;
    const ws = P.body && P.body.querySelector && P.body.querySelector('.pn-ch-workspace');
    const aside = ws && ws.querySelector('.pn-ch-aside');
    if (ws && aside) {
      ws.classList.toggle('has-aside', P.ch.treeOpen);
      aside.classList.toggle('is-closed', !P.ch.treeOpen);
      aside.inert = !P.ch.treeOpen;
      const btn = (el && el.classList && el.classList.contains('pn-ch-tree-btn')) ? el : P.body.querySelector('.pn-ch-tree-btn');
      if (btn) {
        btn.classList.toggle('is-on', P.ch.treeOpen);
        btn.setAttribute('aria-pressed', String(P.ch.treeOpen));
        btn.dataset.tip = P.ch.treeOpen ? '收起已更改的文件树' : '展开已更改的文件树';
      }
      return;
    }
    render(true);
  };
  A['pn-ch-fold-all'] = (el) => {
    P.ch.foldAll = !P.ch.foldAll;
    const cards = P.body && P.body.querySelectorAll ? Array.from(P.body.querySelectorAll('.pn-ch-main .diff-file')) : [];
    if (cards.length) {
      if (el && el.dataset) el.dataset.tip = P.ch.foldAll ? '展开全部差异' : '折叠全部差异';
      cards.forEach((card, idx) => {
        if (idx < 12) animateDiffCard(card, P.ch.foldAll);
        else {
          if (!P.ch.foldAll && MH.diff && MH.diff.hydrateBody) MH.diff.hydrateBody(card.querySelector('.diff-body'));
          card.classList.toggle('is-collapsed', P.ch.foldAll);
          const btn = card.querySelector('[data-action="diff-toggle"]');
          if (btn) btn.setAttribute('aria-expanded', String(!P.ch.foldAll));
        }
      });
      return;
    }
    render(true);
  };
  A['pn-ch-sec-toggle'] = (el) => {
    P.ch.groupOpen = !P.ch.groupOpen;
    const secBody = P.body && P.body.querySelector && P.body.querySelector('.pn-ch-sec-body');
    if (secBody) {
      if (el && typeof el.setAttribute === 'function') el.setAttribute('aria-expanded', String(P.ch.groupOpen));
      secBody.classList.toggle('is-collapsed', !P.ch.groupOpen);
      secBody.inert = !P.ch.groupOpen;
      return;
    }
    render(true);
  };
  A['pn-ch-dir-toggle'] = (el) => {
    const d = el && el.dataset && el.dataset.dir; if (!d) return;
    const nextCollapsed = !P.ch.collapsedDirs.has(d);
    if (nextCollapsed) P.ch.collapsedDirs.add(d); else P.ch.collapsedDirs.delete(d);
    const bodyEl = el.nextElementSibling && el.nextElementSibling.classList && el.nextElementSibling.classList.contains('pn-ch-dir-body') ? el.nextElementSibling : null;
    if (bodyEl) {
      if (typeof el.setAttribute === 'function') el.setAttribute('aria-expanded', String(!nextCollapsed));
      bodyEl.classList.toggle('is-collapsed', nextCollapsed);
      bodyEl.inert = nextCollapsed;
      return;
    }
    render(true);
  };
  A['pn-ch-pick-file'] = (el) => {
    const path = el.dataset.path; if (!path || !P.body) return;
    P.ch.selectedPath = path;
    P.body.querySelectorAll('.pn-ch-file').forEach((b) => b.classList.toggle('is-selected', b.dataset.path === path));
    const target = P.body.querySelector('.pn-ch-main [data-path="' + CSS.escape(path) + '"]');
    if (target) {
      if (target.classList.contains('is-collapsed')) animateDiffCard(target, false);
      const scroller = P.body.querySelector('.pn-ch-main') || P.body;
      const top = scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 10;
      scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    }
  };
  A['pn-ch-open-file'] = (el) => { const path = el.dataset.path; if (path && P.sid) openFile({ ownerSessionId: el.dataset.owner || P.sid, path, source: el.dataset.source || 'workspace', artifactId: el.dataset.artifact || null }, { panelSessionId: P.sid }); };
  A['pn-ch-scope'] = (el) => {
    const s = sessionOf(P.changeTarget && P.changeTarget.ownerSessionId || P.sid); if (!s) return;
    const ts = turns(s);
    let allA = 0, allD = 0; ts.forEach((t) => t.files.forEach((f) => { allA += f.adds || 0; allD += f.dels || 0; }));
    const latest = ts[ts.length - 1]; let latA = 0, latD = 0; if (latest) latest.files.forEach((f) => { latA += f.adds || 0; latD += f.dels || 0; });
    const items = [
      { id: 'workspace', title: '当前工作区', desc: 'HEAD → 当前磁盘，含安全未跟踪文件', checked: P.ch.scope === 'workspace' },
      { id: 'branch', title: '分支提交比较', desc: P.ch.baseRef + ' merge-base → HEAD，不含工作区', checked: P.ch.scope === 'branch' },
      { type: 'sep' },
      { id: 'latest', title: '上一轮（最新）', desc: latest ? MH.engineName(latest.m.engine) + ' · ' + turnLabel(latest) : '还没有轮次记录', disabled: !latest, meta: '+' + latA + ' −' + latD, checked: P.ch.scope === 'latest' },
      { id: 'all', title: '全部轮次（共 ' + ts.length + ' 轮）', desc: '逐轮累计记录，不是分支净差', disabled: !ts.length, meta: '+' + allA + ' −' + allD, checked: P.ch.scope === 'all' },
      { type: 'sep' }
    ].concat(ts.slice().reverse().map((t) => {
      let a = 0, d = 0; t.files.forEach((f) => { a += f.adds || 0; d += f.dels || 0; });
      return { id: t.m.id, title: turnLabel(t), desc: MH.engineName(t.m.engine) + ' · ' + t.files.length + ' 个文件', meta: '+' + a + ' −' + d, checked: P.ch.scope === t.m.id };
    }));
    MH.menu.open(el, { items, width: 280, label: '选择查看范围', onSelect: (it) => { if (!it || it.type || it.disabled) return; P.ch.scope = it.id; P.ch.selectedPath = ''; P.focus = null; render(true); } });
  };
  A['pn-git-file'] = (el) => { const s = sessionOf(P.changeTarget && P.changeTarget.ownerSessionId || P.sid); if (!s || !el.dataset.path) return; P.ch.selectedPath = el.dataset.path; loadGitFile(s, el.dataset.path); render(true); };
  A['pn-git-base'] = () => {
    MH.modal({ title: '选择分支比较基线', desc: '比较该引用与 HEAD 的共同祖先到 HEAD 的已提交变更，不含当前工作区。只读取本地已有引用。',
      body: '<label for="pn-git-base-input">本地引用</label><input id="pn-git-base-input" class="input" value="' + esc(P.ch.baseRef) + '" maxlength="256">',
      foot: '<button type="button" class="btn btn-primary" data-git-base-save>读取比较</button>',
      onMount: (dialog, closeDialog) => { dialog.querySelector('[data-git-base-save]').addEventListener('click', () => { const input = dialog.querySelector('#pn-git-base-input'), value = input.value.trim(); if (!value || value.length > 256 || /[\x00-\x1f]/.test(value)) { MH.toast('请输入有效的本地 Git 引用'); return; } P.ch.baseRef = value; P.ch.scope = 'branch'; P.ch.selectedPath = ''; closeDialog(); render(true); }); }
    });
  };
  A['pn-tab'] = (el) => {
    const tab = TABS.indexOf(el.dataset.tab) >= 0 ? el.dataset.tab : 'preview';
    const nextDoc = el.dataset.doc && validDoc(el.dataset.doc) ? el.dataset.doc : 'v:' + viewOfTab(tab);
    const prevTab = curTab();
    const prevDoc = P.sid ? docsOf(P.sid).active : null;
    if (prevTab === tab && (!P.sid || prevDoc === nextDoc) && P.bsig) {
      render(false);
      return;
    }
    if (MH.motion && typeof MH.motion.captureGlide === 'function' && P.head) {
      MH.motion.captureGlide(P.head.querySelector('.pn-tabs'));
    }
    let dir = 0;
    if (prevTab === 'agent' && tab === 'agents') {
      dir = -1;
    } else if (P.sid) {
      const list = docsOf(P.sid).list;
      const pi = prevDoc ? list.indexOf(prevDoc) : -1;
      const ni = list.indexOf(nextDoc);
      if (pi >= 0 && ni >= 0 && pi !== ni) dir = ni > pi ? 1 : -1;
    }
    MH.state.panel.tab = tab;
    if (P.sid) addDoc(P.sid, nextDoc);
    MH.save();
    P.enter = true;
    P.enterDir = dir;
    if (P.body) P.body.scrollTop = 0;
    render(true);
  };
  /** 关掉一个页签：切到旁边那个；关掉最后一个就收起右栏 */
  A['pn-doc-x'] = async (el, e) => {
    if (e) e.stopPropagation();
    const sid = P.sid, id = el.dataset.doc;
    if (!sid) return;
    const d = docsOf(sid), i = d.list.indexOf(id);
    if (i < 0) return;
    if (id === 'v:browser') {
      const target = browserSessionId(sid);
      if (target && (!await browserAction(target, 'close') || target !== browserSessionId())) return;
    }
    if (id.startsWith('w:') && !await MH.panelWorkspace.beforeClose(sid, id)) return;
    const currentIndex = d.list.indexOf(id);
    if (currentIndex < 0) return;
    d.list.splice(currentIndex, 1);
    videoDocs.delete(id);
    if (id.startsWith('f:') && P.pf && (P.pf.docId || fileDoc(P.pf)) === id) { if (P.pf.controller) P.pf.controller.abort(); P.pf = null; }
    if (!d.list.length) { d.active = null; remember('docs', sid, d); close(); return; }
    if (d.active === id) d.active = d.list[Math.min(i, d.list.length - 1)];
    remember('docs', sid, d);
    P.enter = true;
    render(true);
  };
  /** 「+」：新开一个页签（已开着的切过去） */
  A['pn-add'] = (el) => {
    const s = sessionOf(P.sid); if (!s) return;
    if (MH.panelWorkspace) { open(s.id, 'workspace', { workspaceDoc: 'w:new' }); return; }
    const d = docsOf(s.id), L = lib(s);
    const items = VIEW_ORDER.map((v) => {
      const x = docLabel(s, 'v:' + v, L);
      return { id: 'v:' + v, title: x.label, icon: MH.icon(x.icon), meta: x.n ? '<span class="tnum t-3">' + x.n + '</span>' : '', checked: d.list.indexOf('v:' + v) >= 0 ? true : undefined };
    });
    items.forEach((it) => { if (it.checked === undefined) delete it.checked; });
    MH.menu.open(el, { items, width: 200, align: 'end', label: '打开新页签', onSelect: (it) => {
      A['pn-tab']({ dataset: { tab: it.id.slice(2), doc: it.id } });
    } });
  };
  /* 任务页签：取消一条排队中的执行任务（只对排队中的单发任务开放；团队步骤在团队页管理） */
  A['pn-task-cancel'] = (el) => {
    const id = el.dataset.task, t = id && M.task(id);
    if (!t || t.status !== 'queued' || el.disabled) return;
    el.disabled = true;
    M.cancelTask(id).then(() => { MH.toast('已取消排队任务'); render(true); })
      .catch((err) => { el.disabled = false; MH.toast((err && err.message) || '取消排队任务失败', { icon: 'info' }); });
  };
  A['pn-refresh'] = () => {
    if (!P.sid) return;
    if (videoDocs.has(docsOf(P.sid).active)) { P.bsig = ''; render(true); return; }
    if (curTab() === 'workspace') { MH.panelWorkspace?.refresh(); return; }
    if (curTab() === 'changes' && ['workspace', 'branch'].includes(P.ch.scope)) { gitList(sessionOf(P.changeTarget && P.changeTarget.ownerSessionId || P.sid), true); render(true); return; }
    if (curTab() === 'tree') {
      const s = sessionOf(P.sid); stopTreeRequests(P.tree); P.tree = null; P.pfc = {};
      if (s && P.trees) { Object.keys(P.trees).forEach((k) => { if (k.startsWith(s.id + '|')) delete P.trees[k]; }); }
      if (P.pf && P.pf.controller) P.pf.controller.abort(); P.pf = null;
      if (s) treeRecord(s); render(true); return;
    }
    P.artText = {}; P.data = {}; P.docs = {}; P.nonce++; ensureAll(P.sid, true); render(true);
  };
  /* ---------- 撤销某一轮 ---------- */
  const REVERT_VERB = { added: '删除这一轮新增的文件', modified: '恢复成改动前的内容', deleted: '重新创建这一轮删除的文件' };
  A['pn-revert'] = (el) => revertTask(P.changeTarget && P.changeTarget.ownerSessionId || P.sid, el);
  /** 撤销某一轮：先让后端检查哪些文件能安全恢复，再弹确认框（对话里的完成卡片和变更页签共用） */
  async function revertTask(sid, el) {
    const s = sessionOf(sid);
    const t = M.task(el.dataset.task);
    if (!s || !t || el.disabled) return;
    el.disabled = true;
    let pv;
    try { pv = await M.revertPreview(t.id); }
    catch (err) { MH.toast('没能检查这一轮的改动：' + err.message); return; }
    finally { el.disabled = false; }
    revertDialog(s, t, pv || {});
  }
  function revertDialog(s, t, pv) {
    const m = (s.messages || []).find((x) => x.id === t.responseMessageId);
    const files = pv.files || [];
    const ok = files.filter((f) => f.revertable && !f.conflict);
    const row = (f) => {
      const good = f.revertable && !f.conflict;
      const state = f.conflict ? '<span class="rv-state is-err">' + MH.icon('alert-triangle') + esc(f.note || '有冲突') + '</span>'
        : !f.revertable ? '<span class="rv-state">' + esc(f.note || '不能安全撤销') + '</span>'
        : '<span class="rv-state is-ok">' + MH.icon('check') + '可以撤销</span>';
      return '<li class="rv-file' + (good ? '' : ' is-off') + '">' +
        '<span class="rv-ic">' + MH.icon(f.action === 'added' ? 'file-plus' : f.action === 'deleted' ? 'trash' : 'file-code') + '</span>' +
        '<span class="rv-main"><span class="rv-path">' + esc(f.relPath) + '</span><span class="rv-verb">' + esc(REVERT_VERB[f.action] || '恢复') + '</span></span>' + state + '</li>';
    };
    const reason = pv.canRevert ? '' : pv.busy ? '这个任务还有正在执行或排队的回合，等它结束后再撤销。'
      : files.some((f) => f.conflict) ? '有文件在这一轮之后又被改过。先处理标出的文件，再回来撤销。'
      : !ok.length ? '这一轮没有可以安全撤销的文件。' : '现在不能撤销。';
    const who = m ? MH.engineName(m.engine) + ' 的这一轮' : '这一轮';
    MH.modal({
      title: '撤销' + who + '改动？', width: 540, className: 'rv-modal',
      desc: '只恢复项目里的文件，对话记录会保留；之后的轮次不受影响。',
      body: '<ul class="rv-list">' + files.map(row).join('') + '</ul>' +
        (reason ? '<div class="rv-note">' + MH.icon('info') + '<span>' + esc(reason) + '</span></div>' : '') +
        '<div class="rv-err" role="alert" hidden></div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
        '<button class="btn btn-secondary btn-danger" type="button" data-ok' + (pv.canRevert ? '' : ' disabled') + '>撤销 ' + ok.length + ' 个文件</button>',
      onMount: (dlg, close) => {
        const btn = dlg.querySelector('[data-ok]');
        const label = btn.textContent;
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.innerHTML = '<span class="spinner spinner-sm"></span>正在撤销';
          try {
            const r = await M.revert(t.id);
            close();
            const n = (r.files || []).filter((f) => f.reverted).length;
            const skipped = (r.skipped || []).length;
            MH.toast('已撤销 ' + n + ' 个文件' + (skipped ? '，' + skipped + ' 个没有撤销' : ''), { icon: 'check-circle' });
            ensureArtifacts(s.id, true);
          } catch (err) {
            const box = dlg.querySelector('.rv-err');
            const conflicts = err.body && Array.isArray(err.body.conflicts) ? err.body.conflicts : [];
            box.hidden = false;
            box.textContent = err.message + (conflicts.length ? '：' + conflicts.join('、') : '') +
              (err.body && Array.isArray(err.body.recoveryFiles) && err.body.recoveryFiles.length ? '。改动前的内容已备份：' + err.body.recoveryFiles.join('、') : '');
            btn.disabled = false;
            btn.textContent = label;
          }
        });
      }
    });
  }

  A['pn-goto'] = (el) => {
    const target = document.querySelector('.th-list [data-block="' + CSS.escape(el.dataset.mid) + '"]');
    if (!target) return;
    // 只滚动对话区：scrollIntoView 在目标放不到顶部时会连带滚动 overflow:hidden 的外层，把标题栏推出视口
    const sc = target.closest('.th-scroll');
    if (sc) {
      const top = sc.scrollTop + target.getBoundingClientRect().top - sc.getBoundingClientRect().top - 16;
      sc.scrollTo({ top: Math.max(0, Math.min(top, sc.scrollHeight - sc.clientHeight)), behavior: MH.motion && MH.motion.reduced && MH.motion.reduced() ? 'auto' : 'smooth' });
    }
    target.classList.add('is-flash');
    setTimeout(() => target.classList.remove('is-flash'), 1200);
    // 浮层让开对话：只是暂时收起，不记成“这个任务不要打开”
    if (app().dataset.panelMode === 'overlay') close({ remember: false });
  };

  /* ---------- 预览与产物 ---------- */
  /** 在预览里打开某个产物（产物卡片、版本前后翻、文件切换菜单） */
  function showArt(id) {
    if (!id || !P.sid) return;
    P.pf = null;
    remember('pick', P.sid, id);
    MH.state.panel.tab = 'preview';
    MH.save();
    P.enter = true;
    render(true);
  }
  A['pn-art'] = (el) => showArt(el.dataset.id);
  A['pn-show'] = (el) => showArt(el.dataset.id);
  A['pn-art-view'] = (el) => { P.artView[el.dataset.id] = el.dataset.view === 'source' ? 'source' : 'preview'; render(); };
  A['pn-art-copy'] = (el) => copyArt(el.dataset.id);
  A['pn-device'] = (el) => setDevice(el.dataset.device);
  A['pn-reload'] = () => { P.nonce++; render(true); };
  A['pn-pick'] = (el) => pickMenu(el);
  A['pn-pv-more'] = (el) => artMenu(el, el.dataset.id, 'preview');
  A['pn-art-more'] = (el) => artMenu(el, el.dataset.id, 'files');

  function copyArt(id) {
    const s = sessionOf(P.sid);
    const hit = s ? lib(s).byId.get(id) : null;
    const copy = (text) => {
      const fn = MH.copyText || (MH.md && MH.md.copyText);
      if (!fn) { MH.toast('复制失败'); return; }
      Promise.resolve(fn(text)).then((ok) => (ok === false ? MH.toast('复制失败') : MH.toast('已复制文件内容', { icon: 'check-circle' })), () => MH.toast('复制失败'));
    };
    const t = P.artText[id];
    if (t && t.text != null) { copy(t.text); return; }
    if (!hit || !isText(hit.a)) return;
    loadText(hit.a).wait.then((r) => { if (r.text != null) copy(r.text); else MH.toast('没能读取文件内容：' + (r.error || '读取失败')); });
  }
  function clickLink(href, download) {
    const x = document.createElement('a');
    x.href = href;
    if (download) x.setAttribute('download', '');
    else { x.target = '_blank'; x.rel = 'noopener'; }
    x.style.display = 'none';
    document.body.appendChild(x);
    x.click();
    x.remove();
  }
  /** 在变更里看某一轮；并行小组成员的轮次在成员自己的页面里 */
  function showRound(g) {
    if (!g || !g.m) return;
    if (!g.child) { open(P.sid, 'changes', { mid: g.m.id }); return; }
    // 成员的轮次：在右栏的子智能体页签里看这位成员，不离开当前任务
    open(P.sid, 'agent', { agent: g.sid });
  }
  /** 文件切换菜单：按轮分组（最近的在上），列出能预览的文件 */
  function pickMenu(el) {
    const s = sessionOf(P.sid);
    if (!s) return;
    const L = lib(s), cur = current(s, L);
    const items = [];
    let n = 0;
    L.groups.slice().reverse().forEach((g) => {
      const arts = g.arts.filter(canPreview);
      if (!arts.length) return;
      items.push({ type: 'label', title: roundName(g) });
      arts.forEach((a) => {
        const t = typeOf(a);
        const sp = splitPath(a.relPath || nameOf(a));
        n++;
        items.push({
          id: a.id, title: sp.name, desc: sp.dir.replace(/\/$/, ''), keywords: a.relPath || '', checked: a === cur, meta: tagHtml(a),
          icon: '<span class="pv-mi-ic" data-type="' + t + '">' + MH.icon(TYPE_ICON[t]) + '</span>'
        });
      });
    });
    if (!n) return;
    MH.menu.open(el, { items, width: 340, label: '切换预览的文件', className: 'pn-menu', search: n > 8, placeholder: '搜索文件', onSelect: (it) => showArt(it.id) });
  }
  /** 产物的更多操作：卡片上和预览头部共用 */
  function artMenu(el, id, from) {
    const s = sessionOf(P.sid);
    if (!s) return;
    const hit = lib(s).byId.get(id);
    if (!hit) return;
    const a = hit.a, g = hit.g, t = typeOf(a);
    const has = t !== 'deleted' && t !== 'none';
    const items = [];
    if (from === 'files') {
      if (canPreview(a)) items.push({ id: 'open', title: '在预览中打开', icon: MH.icon('eye') });
      if (isText(a)) items.push({ id: 'copy', title: '复制内容', icon: MH.icon('copy') });
      if (has) items.push({ id: 'download', title: '下载', icon: MH.icon('download') });
    }
    if (has) items.push({ id: 'raw', title: '在新标签页打开源文件', icon: MH.icon('external') });
    const nav = [];
    if (g && g.m) nav.push({ id: 'changes', title: '在变更中查看这一轮', icon: MH.icon('git-diff') });
    if (g && g.m && !g.child) nav.push({ id: 'goto', title: '在对话中定位这一轮', icon: MH.icon('arrow-up-right') });
    if (g && g.child) nav.push({ id: 'member', title: '在右栏查看这位成员', icon: MH.icon('users') });
    if (from === 'preview') nav.push({ id: 'files', title: '查看全部产物', icon: MH.icon('layers') });
    if (items.length && nav.length) items.push({ type: 'sep' });
    MH.menu.open(el, {
      items: items.concat(nav), width: 240, align: 'end', label: nameOf(a) + ' 的操作', onSelect: (it) => {
        if (it.id === 'open') showArt(a.id);
        else if (it.id === 'copy') copyArt(a.id);
        else if (it.id === 'download') clickLink(downloadUrl(a), true);
        else if (it.id === 'raw') clickLink(contentUrl(a), false);
        else if (it.id === 'changes') showRound(g);
        else if (it.id === 'goto') A['pn-goto']({ dataset: { mid: g.m.id } });
        else if (it.id === 'member') open(P.sid, 'agent', { agent: g.sid });
        else if (it.id === 'files') A['pn-tab']({ dataset: { tab: 'files' } });
      }
    });
  }

  /* ---------- 项目文件树：单层按需读取，目录快照分页；当前会话隔离 ---------- */
  function stopTreeRequests(rec) {
    P.body?.querySelector?.('.pf-video')?.pause();
    if (!rec) return;
    let changed = false;
    Object.keys(rec.dirs).forEach((key) => {
      const dir = rec.dirs[key];
      if (dir.controller) { dir.controller.abort(); dir.controller = null; dir.loading = false; dir.paused = true; changed = true; }
    });
    if (P.pf && P.pf.tree === rec && P.pf.controller) { P.pf.controller.abort(); P.pf.controller = null; P.pf.rec = { state: 'paused' }; changed = true; }
    if (changed) { rec.version++; rec.treeVersion = (rec.treeVersion || 0) + 1; }
  }
  function treeRecord(s) {
    const project = String(s.project || '');
    const nativeTarget = s.fileTarget || null;
    const nativeId = nativeTarget && nativeTarget.nativeSourceId || '';
    const key = s.id + '|' + project + '|' + nativeId;
    if (!P.tree || P.tree.sid !== s.id || P.tree.project !== project || (P.tree.nativeTarget && P.tree.nativeTarget.nativeSourceId || '') !== nativeId) {
      stopTreeRequests(P.tree);
      if (P.pf && P.pf.tree) P.pf = null;
      const trees = P.trees || (P.trees = Object.create(null));
      const cached = trees[key];
      if (cached) {
        cached.panelSid = P.sid || s.id;
        cached.nativeTarget = nativeTarget;
        P.tree = cached;
      } else {
        const keys = Object.keys(trees);
        if (keys.length >= 12) delete trees[keys[0]];
        P.tree = trees[key] = { sid: s.id, panelSid: P.sid || s.id, project, nativeTarget, dirs: Object.create(null), expanded: new Set(['']), query: '', selected: '', focused: '', pane: 'tree', version: 0, treeVersion: 0 };
      }
    }
    return P.tree;
  }
  function treeCurrent(rec) {
    const s = sessionOf(rec.sid);
    return !!(P.tree === rec && (!rec.panelSid || rec.panelSid === P.sid) && s && (rec.nativeTarget || rec.project === String(s.project || '')));
  }
  function loadTreeDir(rec, dirPath, more) {
    if (!treeCurrent(rec) || rec.nativeTarget) return;
    const old = rec.dirs[dirPath];
    if (old && old.loading) return;
    const controller = new AbortController();
    const dir = more && old ? old : { entries: [], revision: null, hasMore: false, nextOffset: 0 };
    dir.controller = controller; dir.loading = true; dir.error = ''; dir.paused = false;
    rec.dirs[dirPath] = dir; rec.version++; rec.treeVersion = (rec.treeVersion || 0) + 1;
    const query = { path: dirPath, offset: more ? dir.nextOffset : 0, ...(more ? { revision: dir.revision } : {}) };
    MH.api.get('/api/sessions/' + enc(rec.sid) + '/project-tree' + MH.api.qs(query), { signal: controller.signal }).then((data) => {
      if (!treeCurrent(rec) || dir.controller !== controller || controller.signal.aborted) return;
      if (!data || !Array.isArray(data.entries) || data.entries.some((entry) => !entry || typeof entry.path !== 'string' || typeof entry.name !== 'string' || !['directory', 'file'].includes(entry.kind)) || data.hasMore && (!Number.isSafeInteger(data.nextOffset) || data.nextOffset <= query.offset || typeof data.revision !== 'string')) throw new Error('目录响应格式不正确');
      const seen = new Set(more ? dir.entries.map((entry) => entry.path) : []);
      const entries = data.entries.filter((entry) => entry && typeof entry.path === 'string' && typeof entry.name === 'string' && ['directory', 'file'].includes(entry.kind) && !seen.has(entry.path) && seen.add(entry.path));
      dir.entries = more ? dir.entries.concat(entries) : entries;
      dir.revision = data.revision; dir.hasMore = !!data.hasMore; dir.nextOffset = data.nextOffset;
      dir.truncated = !!data.truncated; dir.note = String(data.note || '');
    }).catch((err) => {
      if (!treeCurrent(rec) || controller.signal.aborted || dir.controller !== controller) return;
      dir.error = err.message || '目录读取失败';
    }).finally(() => {
      if (!treeCurrent(rec) || dir.controller !== controller) return;
      dir.loading = false; dir.controller = null; rec.version++; rec.treeVersion = (rec.treeVersion || 0) + 1;
      if (visible() && curTab() === 'tree') render();
    });
  }
  let treeAnim = null;
  function treeRows(rec, dirPath, level) {
    const dir = rec.dirs[dirPath];
    if (!dir) return '';
    const query = rec.query.trim().toLowerCase();
    let html = '';
    dir.entries.forEach((entry) => {
      const directory = entry.kind === 'directory', expanded = rec.expanded.has(entry.path);
      const children = directory && (expanded || query) ? treeRows(rec, entry.path, level + 1) : '';
      const matchingChild = children.includes('class="pn-tree-row');
      if (query && !entry.path.toLowerCase().includes(query) && !matchingChild) return;
      const shownExpanded = expanded || !!(query && matchingChild);
      const selected = rec.selected === entry.path;
      const treeIc = directory
        ? MH.icon(shownExpanded ? 'folder-open' : 'folder', 'pn-tree-icon is-folder')
        : (MH.fileBadge ? MH.fileBadge(entry.name, 'pn-tree-icon') : MH.icon('file', 'pn-tree-icon'));
      html += '<button class="pn-tree-row' + (selected ? ' is-selected' : '') + '" type="button" role="treeitem" aria-level="' + level + '" aria-selected="' + selected + '"' + (directory ? ' aria-expanded="' + shownExpanded + '"' : '') + ' tabindex="' + (rec.focused === entry.path ? '0' : '-1') + '" data-action="pn-tree-pick" data-path="' + esc(entry.path) + '" data-kind="' + entry.kind + '" data-parent="' + esc(dirPath) + '" style="--tree-depth:' + (level - 1) + '" title="' + esc(entry.path) + '">' + '<span class="pn-tree-chevron">' + (directory ? MH.icon('chevron-right') : '') + '</span>' + treeIc + '<span>' + esc(entry.name) + '</span></button>' + children;
    });
    if (dir.loading) html += '<div class="pn-tree-note" role="status">正在读取…</div>';
    if (dir.error || dir.paused) html += '<div class="pn-tree-note is-error">' + esc(dir.error || '目录读取已暂停') + '<button class="btn btn-plain btn-sm" type="button" data-action="pn-tree-retry" data-path="' + esc(dirPath) + '">重新读取</button></div>';
    else if (!dir.loading && !dir.entries.length) html += '<div class="pn-tree-note">' + (dirPath ? '空文件夹' : '这个项目暂无可显示文件') + '</div>';
    if (dir.truncated) html += '<div class="pn-tree-note">' + esc(dir.note || '目录过大，仅显示部分条目，请进入更具体的文件夹') + '</div>';
    if (dir.hasMore && !dir.error && !dir.paused) html += '<button class="btn btn-plain btn-sm pn-tree-more" type="button" data-action="pn-tree-more" data-path="' + esc(dirPath) + '"' + (dir.loading ? ' disabled' : '') + '>加载更多</button>';
    return html;
  }
  function renderTree(s, rec, force) {
    if (!s || !treeCurrent(rec)) return;
    const pf = P.pf && P.pf.tree === rec ? P.pf : null;
    const asideOpen = P.treeAsideOpen !== false;
    const pendingPage = !!pf?.rec?.pendingPage;
    const signature = ['tree', rec.sid, rec.project, rec.version, rec.treeVersion || 0, rec.query, rec.pane, rec.selected, asideOpen ? 1 : 0, pf && pf.path, pf && pf.rec && pf.rec.state, pf && pf.rec && pf.rec.d && pf.rec.d.revision, pendingPage, pf && pf.line, P.pfAssetStamp].join('|');
    if (!force && P.bsig === signature) return;
    P.bsig = signature;
    P.body.className = 'pn-body is-tree'; P.body.setAttribute('aria-labelledby', 'pn-tab-tree');
    if (P.treeDom !== rec || !P.body.querySelector('.pn-workspace')) {
      P.body.innerHTML = '<div class="pn-workspace' + (asideOpen ? ' has-aside' : '') + '"><section class="pn-tree-preview" aria-label="项目文件预览"></section><aside class="pn-tree-aside' + (asideOpen ? '' : ' is-closed') + '" aria-label="项目文件树"' + (asideOpen ? '' : ' inert') + '></aside></div>';
      P.treeDom = rec; P.treePreviewSig = null; P.treeAsideSig = null; P.treePreviewFileKey = null; P.treePreviewLineKey = null;
    }
    const wsEl = P.body.querySelector('.pn-workspace');
    wsEl.dataset.pane = rec.pane;
    wsEl.classList.toggle('has-aside', asideOpen);
    const asideEl = wsEl.querySelector('.pn-tree-aside');
    if (asideEl) {
      asideEl.classList.toggle('is-closed', !asideOpen);
      asideEl.inert = !asideOpen;
    }
    const rootFiles = !pf && rec.dirs[''] && Array.isArray(rec.dirs[''].entries)
      ? rec.dirs[''].entries.filter((entry) => entry && entry.kind === 'file')
      : [];
    const pickPriority = (name) => /^(readme\.md|project(?:_memory)?\.md|package\.json|index\.html)$/i.test(name) ? 0 : /\.md$/i.test(name) ? 1 : 2;
    const quickFiles = rootFiles.slice().sort((a, b) => pickPriority(a.name) - pickPriority(b.name) || a.name.localeCompare(b.name)).slice(0, 4);
    const pageData = pf?.rec?.d?.page && pf.rec.d;
    const previewFileKey = pf ? pf.sid + '|' + pf.path + (pageData ? '|' + pageData.previewRevision + '|' + pageData.page.offset : '') : 'empty';
    const previewLineKey = pf && pf.line && !pageData ? previewFileKey + '|' + pf.line : '';
    const shownForSig = (pf && pf.rec && pf.rec.d && pf.rec.d.path) || (pf && pf.path) || '';
    const srcFlag = shownForSig ? (P.pfDiff['src:' + shownForSig] === true ? 's' : P.pfDiff['src:' + shownForSig] === false ? 'p' : 'a') : '';
    const diffFlag = shownForSig && P.pfDiff[shownForSig] ? '1' : '0';
    const previewSig = (pf ? previewFileKey + '|' + (asideOpen ? 1 : 0) + '|' + (pf.rec && pf.rec.state) + '|' + (pf.rec && pf.rec.d && pf.rec.d.revision) + '|' + pendingPage + '|' + (pf.line || '') + '|' + srcFlag + '|' + diffFlag + '|' + P.pfAssetStamp : 'empty|' + (asideOpen ? 1 : 0) + '|' + quickFiles.map((x) => x.path).join(','));
    if (P.treePreviewSig !== previewSig) {
      const previewEl = P.body.querySelector('.pn-tree-preview');
      const prevStage = previewEl && previewEl.querySelector('.pv-stage');
      const preserveScroll = !!(prevStage && P.treePreviewFileKey === previewFileKey && (!previewLineKey || previewLineKey === P.treePreviewLineKey));
      const savedTop = preserveScroll ? prevStage.scrollTop : 0;
      const savedLeft = preserveScroll ? prevStage.scrollLeft : 0;
      const shouldScrollToLine = !!(previewLineKey && previewLineKey !== P.treePreviewLineKey);
      P.treePreviewSig = previewSig;
      P.treePreviewFileKey = previewFileKey;
      const emptyQuick = pf ? '' : '<div class="pn-quick">' +
        (!asideOpen ? '<div class="pn-quick-group"><div class="pn-quick-row"><button class="pn-quick-chip" type="button" data-action="pn-tree-aside-toggle">' + MH.icon('folder') + '<span>展开项目文件树</span></button></div></div>' : '') +
        (quickFiles.length ? '<div class="pn-quick-group"><span class="pn-quick-label">快捷打开文件</span><div class="pn-quick-row">' +
          quickFiles.map((entry) => '<button class="pn-quick-chip" type="button" data-action="pn-tree-pick" data-path="' + esc(entry.path) + '" data-kind="file" title="' + esc(entry.path) + '">' +
            (MH.fileBadge ? MH.fileBadge(entry.name, 'pn-tree-icon') : MH.icon('file')) + '<span>' + esc(entry.name) + '</span></button>').join('') +
          '</div></div>' : '') +
        '<div class="pn-quick-group"><span class="pn-quick-label">或切换其他视图</span><div class="pn-quick-row">' +
        '<button class="pn-quick-chip" type="button" data-action="pn-tab" data-tab="browser" data-doc="v:browser">' + MH.icon('globe') + '<span>浏览器</span></button>' +
        '<button class="pn-quick-chip" type="button" data-action="pn-tab" data-tab="changes" data-doc="v:changes">' + MH.icon('git-diff') + '<span>变更</span></button>' +
        '<button class="pn-quick-chip" type="button" data-action="pn-tab" data-tab="plan" data-doc="v:plan">' + MH.icon('list') + '<span>计划与队列</span></button>' +
        '<button class="pn-quick-chip" type="button" data-action="pn-tab" data-tab="agents" data-doc="v:agents">' + MH.icon('users') + '<span>子智能体</span></button>' +
        '</div></div></div>';
      previewEl.innerHTML = '<button class="btn btn-plain btn-sm pn-tree-back" type="button" data-action="pn-tree-back">' + MH.icon('chevron-left') + '文件树</button>' + (pf ? pfBody(s) : emptyHtml('file', '选择一个文件', asideOpen ? '在右侧文件树中选择文件，或直接从下方快捷打开。' : '文件树已收起，可从下方快捷打开或重新展开文件树。', emptyQuick));
      if (MH.inlineVisuals && typeof MH.inlineVisuals.hydrate === 'function') MH.inlineVisuals.hydrate(previewEl);
      if (previewLineKey) {
        const line = previewEl.querySelector('.cv-l[data-n="' + pf.line + '"]');
        if (line) {
          line.classList.add('is-target'); line.setAttribute('aria-current', 'location');
          if (shouldScrollToLine) {
            P.treePreviewLineKey = previewLineKey;
            // 只滚动文件预览内部容器，避免 scrollIntoView 连带滚动外层把对话顶栏推出视口
            const scroller = line.closest('.pv-stage, .art-code, .pn-body');
            if (scroller && typeof scroller.getBoundingClientRect === 'function' && typeof line.getBoundingClientRect === 'function') {
              const sr = scroller.getBoundingClientRect();
              const lr = line.getBoundingClientRect();
              const targetTop = lr.top - sr.top + scroller.scrollTop - Math.max(0, (scroller.clientHeight - lr.height) / 2);
              scroller.scrollTop = Math.max(0, Math.round(targetTop));
            }
          }
        }
      } else {
        P.treePreviewLineKey = null;
      }
      if (preserveScroll) {
        const nextStage = previewEl.querySelector('.pv-stage');
        if (nextStage) { nextStage.scrollTop = savedTop; nextStage.scrollLeft = savedLeft; }
      }
    }
    const asideSig = [rec.sid, rec.project, rec.treeVersion || 0, rec.query, rec.selected, rec.focused, rec.nativeTarget ? rec.nativeTarget.nativeSourceId : ''].join('|');
    if (P.treeAsideSig !== asideSig) {
      P.treeAsideSig = asideSig;
      const previous = P.body.querySelector('.pn-tree-scroll'), scroll = previous ? previous.scrollTop : 0;
      const focused = document.activeElement;
      const searchFocused = focused && focused.matches('.pn-tree-search');
      const focusPath = focused && focused.matches('.pn-tree-row') ? focused.dataset.path : null;
      const focusAction = focused && focused.matches('.pn-tree-more, .pn-tree-note button') ? { action: focused.dataset.action, path: focused.dataset.path } : null;
      const selection = searchFocused ? [focused.selectionStart, focused.selectionEnd] : null;
      const root = rec.project.split(/[\\/]/).filter(Boolean).pop() || '项目文件';
      const rows = treeRows(rec, '', 1);
      P.body.querySelector('.pn-tree-aside').innerHTML = '<div class="pn-tree-toolbar"><span title="' + esc(rec.project) + '">' + MH.icon('folder') + esc(root) + '</span><button class="icon-btn icon-btn-sm" type="button" data-action="pn-refresh" data-tip="刷新文件树" aria-label="刷新文件树">' + MH.icon('refresh') + '</button><button class="icon-btn icon-btn-sm" type="button" data-action="pn-tree-aside-toggle" data-tip="收起文件树" aria-label="收起文件树">' + MH.icon('x') + '</button></div>' + (rec.nativeTarget ? '<div class="pn-tree-note">原生来源绑定的当前工作目录文件。此入口不提供原生历史快照或目录浏览。</div>' : '<label class="pn-tree-search-wrap">' + MH.icon('search') + '<input class="pn-tree-search" type="search" value="' + esc(rec.query) + '" placeholder="筛选已加载文件…" aria-label="筛选已加载文件"></label><div class="pn-tree-scroll" role="tree" aria-label="' + esc(root) + ' 文件树">' + rows + (!rows && rec.query ? '<div class="pn-tree-note">已加载的文件中没有匹配项</div>' : '') + '</div>');
      const scroller = P.body.querySelector('.pn-tree-scroll'); if (scroller) scroller.scrollTop = scroll;
      const treeItems = Array.from(P.body.querySelectorAll('.pn-tree-row'));
      if (!treeItems.some((item) => item.tabIndex === 0) && treeItems.length) treeItems[0].tabIndex = 0;
      const again = searchFocused ? P.body.querySelector('.pn-tree-search') : focusPath != null ? treeItems.find((item) => item.dataset.path === focusPath) : focusAction ? Array.from(P.body.querySelectorAll('[data-action]')).find((item) => item.dataset.action === focusAction.action && item.dataset.path === focusAction.path) || treeItems.find((item) => item.dataset.path === focusAction.path) : null;
      if (again) { again.focus({ preventScroll: true }); if (selection) again.setSelectionRange(selection[0], selection[1]); }
      const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
      if (!reduced && treeAnim && Date.now() - treeAnim.at < 900) {
        const dirKey = treeAnim.dir;
        if (!treeAnim.chevDone) {
          const dirRow = treeItems.find((item) => item.dataset.path === dirKey);
          const chev = dirRow && dirRow.querySelector && dirRow.querySelector('.pn-tree-chevron .ic');
          if (chev && typeof chev.animate === 'function') {
            chev.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(90deg)' }], { duration: 195, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
          }
          treeAnim.chevDone = true;
        }
        const kids = treeItems.filter((item) => item.dataset.parent === dirKey);
        if (kids.length) {
          kids.slice(0, 16).forEach((kid, idx) => {
            if (typeof kid.animate === 'function') {
              kid.animate([
                { opacity: 0, transform: 'translateY(-5px)' },
                { opacity: 1, transform: 'none' }
              ], { duration: 195, delay: Math.min(idx * 14, 90), easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' });
            }
          });
          treeAnim = null;
        }
      } else if (treeAnim && Date.now() - treeAnim.at >= 900) {
        treeAnim = null;
      }
    }
    if (P.enter) triggerBodySwap('tree');
  }
  function treeKeys(e) {
    const target = e.target.closest && e.target.closest('.pn-tree-row');
    if (!target || !P.tree) return;
    const rec = P.tree, items = Array.from(P.body.querySelectorAll('.pn-tree-row')), index = items.indexOf(target);
    let next = null;
    if (e.key === 'ArrowDown') next = items[Math.min(index + 1, items.length - 1)];
    else if (e.key === 'ArrowUp') next = items[Math.max(index - 1, 0)];
    else if (e.key === 'Home') next = items[0];
    else if (e.key === 'End') next = items[items.length - 1];
    else if (e.key === 'ArrowRight') { if (target.dataset.kind === 'directory' && !rec.expanded.has(target.dataset.path)) A['pn-tree-pick'](target); else if (target.dataset.kind === 'directory' && items[index + 1] && items[index + 1].dataset.parent === target.dataset.path) next = items[index + 1]; }
    else if (e.key === 'ArrowLeft') { if (target.dataset.kind === 'directory' && rec.expanded.has(target.dataset.path)) A['pn-tree-pick'](target); else next = items.find((item) => item.dataset.path === target.dataset.parent); }
    else if (e.key === 'Enter' || e.key === ' ') A['pn-tree-pick'](target);
    else return;
    e.preventDefault(); e.stopPropagation();
    if (next) { rec.focused = next.dataset.path; items.forEach((item) => { item.tabIndex = item === next ? 0 : -1; }); next.focus({ preventScroll: true }); next.scrollIntoView({ block: 'nearest' }); }
  }
  A['pn-tree-pick'] = (el) => {
    const rec = P.tree, file = el.dataset.path;
    if (!rec || !treeCurrent(rec)) return;
    rec.focused = file;
    if (el.dataset.kind === 'directory') {
      const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
      if (rec.expanded.has(file)) {
        const prefix = file + '/';
        const canAnim = !reduced && typeof setTimeout === 'function' && typeof el.setAttribute === 'function' && typeof el.animate === 'function' && P.body && typeof P.body.querySelectorAll === 'function';
        if (canAnim) {
          const all = Array.from(P.body.querySelectorAll('.pn-tree-row'));
          const kids = all.filter((item) => item.dataset && (item.dataset.parent === file || (item.dataset.path && item.dataset.path.startsWith(prefix))));
          if (kids.length) {
            el.setAttribute('aria-expanded', 'false');
            kids.slice(0, 18).forEach((kid) => {
              if (typeof kid.animate === 'function') {
                kid.animate([
                  { opacity: 1, transform: 'none' },
                  { opacity: 0, transform: 'translateY(-4px)' }
                ], { duration: 145, easing: 'cubic-bezier(0.32, 0, 0.67, 0)', fill: 'forwards' });
              }
            });
            rec.expanded.delete(file);
            treeAnim = null;
            setTimeout(() => {
              if (!treeCurrent(rec)) return;
              rec.version++; rec.treeVersion = (rec.treeVersion || 0) + 1; render();
            }, 145);
            return;
          }
        }
        rec.expanded.delete(file);
        treeAnim = null;
      } else {
        rec.expanded.add(file);
        treeAnim = { dir: file, at: Date.now(), chevDone: false };
        if (!rec.dirs[file]) loadTreeDir(rec, file, false);
      }
    } else {
      // 在当前文件页签里换文件；当前是「文件」总览页签时新开一个文件页签
      const d = docsOf(P.sid);
      const target = { ownerSessionId: rec.sid, project: rec.project, path: file, source: 'workspace' };
      const id = fileDoc(target); P.fileTargets[id] = target; prefs.fileTargets[id] = target;
      addDoc(P.sid, id, !!(d.active && d.active.startsWith('f:')));
      openPf(rec, file);
    }
    rec.version++; rec.treeVersion = (rec.treeVersion || 0) + 1; render();
    if (el.dataset.kind === 'file' && P.body && P.body.clientWidth <= 480) { const back = P.body.querySelector('.pn-tree-back'); if (back) back.focus({ preventScroll: true }); }
  };
  A['pn-tree-more'] = (el) => { if (P.tree) { loadTreeDir(P.tree, el.dataset.path, true); render(); } };
  A['pn-tree-retry'] = (el) => { if (P.tree) { loadTreeDir(P.tree, el.dataset.path, false); render(); } };
  A['pn-tree-back'] = () => { if (P.tree) { P.body.querySelector('.pf-video')?.pause(); P.tree.pane = 'tree'; P.tree.version++; render(); const row = Array.from(P.body.querySelectorAll('.pn-tree-row')).find((item) => item.dataset.path === P.tree.focused); if (row) row.focus({ preventScroll: true }); } };
  A['pn-tree-aside-toggle'] = () => {
    P.treeAsideOpen = P.treeAsideOpen === false;
    if (typeof prefs !== 'undefined') { prefs.treeAsideOpen = P.treeAsideOpen; if (typeof savePrefs === 'function') savePrefs(); }
    const ws = P.body && P.body.querySelector && P.body.querySelector('.pn-workspace');
    const aside = ws && ws.querySelector && ws.querySelector('.pn-tree-aside');
    if (ws && aside) {
      ws.classList.toggle('has-aside', P.treeAsideOpen);
      aside.classList.toggle('is-closed', !P.treeAsideOpen);
      aside.inert = !P.treeAsideOpen;
      if (P.tree && P.treeAsideOpen && !P.tree.dirs['']) loadTreeDir(P.tree, '', false);
      const btn = P.body.querySelector('.pf-tree-toggle');
      if (btn) {
        btn.classList.toggle('is-on', P.treeAsideOpen);
        btn.setAttribute('aria-pressed', String(P.treeAsideOpen));
        btn.dataset.tip = P.treeAsideOpen ? '收起文件树' : '展开文件树';
      }
      if (!P.pf) { P.treePreviewSig = null; render(true); }
      return;
    }
    render(true);
  };

  /* ---------- 项目文件预览（限项目目录，大文本分页，视频分段读取） ---------- */
  function pfUrl(pf, raw, page) {
    const resolution = pf.resolve === 'basename' ? '&resolve=basename' : '';
    const mode = raw ? '&raw=1' : '&preview=1' + (page ? '&offset=' + page.offset + '&previewRevision=' + enc(page.revision) : '');
    if (pf.nativeSourceId) return '/api/native-sessions/' + enc(pf.nativeSourceId) + '/file?path=' + enc(pf.path) + '&sourceRevision=' + enc(pf.nativeSourceRevision) + '&ownerSessionId=' + enc(pf.sid) + resolution + mode;
    return '/api/sessions/' + enc(pf.sid) + '/file?path=' + enc(pf.path) + resolution + mode;
  }
  /** 绝对路径或带项目前缀的路径 → 项目内相对路径；不在项目里返回空 */
  function relOf(s, p) {
    let x = slash(p).replace(/^file:\/\//i, '').replace(/^\/([a-z]:\/)/i, '$1');
    const root = s && s.project ? slash(s.project).replace(/^\/([a-z]:\/)/i, '$1').replace(/\/+$/, '') : '';
    if (root && x.toLowerCase().startsWith(root.toLowerCase() + '/')) x = x.slice(root.length + 1);
    if (/^[a-z]:\//i.test(x) || x.startsWith('/') || x.split('/').some((t) => t === '..')) return '';
    return x.replace(/^(?:\.\/)+/, '');
  }
  /** 在文件工作区里打开一个项目文件（树保持，目录逐级展开到这个文件） */
  function openPf(rec, path, locator) {
    if (P.pf && P.pf.controller) P.pf.controller.abort();
    if (P.pfHtmlCtrl) { P.pfHtmlCtrl.abort(); P.pfHtmlCtrl = null; }
    rec.selected = path; rec.focused = path; rec.pane = 'preview';
    if (!rec.nativeTarget && !rec.dirs['']) loadTreeDir(rec, '', false);
    const parts = path.split('/'); let acc = '';
    parts.slice(0, -1).forEach((part) => { acc = acc ? acc + '/' + part : part; if (!rec.expanded.has(acc)) rec.expanded.add(acc); if (!rec.dirs[acc]) loadTreeDir(rec, acc, false); });
    P.pf = { ...(rec.nativeTarget || {}), ...(locator || {}), sid: rec.sid, ownerSessionId: rec.sid, project: rec.project, path, tree: rec, rec: null };
    P.pf.docId = fileDoc(P.pf);
    P.fileVersions[rec.sid] = fileVersion(rec.sid);
    loadPf(P.pf);
    rec.version++; rec.treeVersion = (rec.treeVersion || 0) + 1;
  }
  function fileVersion(sid) {
    const s = sessionOf(sid); if (!s) return '';
    let out = (s.project || '') + '\x1d';
    const msgs = s.messages || [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || m.role !== 'agent') continue;
      const rawItems = (m.execution && m.execution.items) || [];
      let itemsSig = '';
      for (let j = 0; j < rawItems.length; j++) {
        const it = rawItems[j];
        if (!it) continue;
        const t = it.type || it.kind || '';
        const hasF = it.files && it.files.length;
        const hasD = it.diffs && it.diffs.length;
        if (!isEdit(t) && t !== 'write' && !hasF && !hasD) continue;
        itemsSig += '\x1f' + (it.id || '') + ':' + (it.status || '');
        if (hasF) for (let k = 0; k < it.files.length; k++) { const f = it.files[k]; itemsSig += ',' + (f && (f.movePath || f.path || '') + ':' + (f.diff ? f.diff.length : 0)); }
        if (hasD) for (let k = 0; k < it.diffs.length; k++) { const d = it.diffs[k]; itemsSig += ';' + (d && (d.path || '') + ':' + (d.newText ? d.newText.length : 0)); }
      }
      const ended = m.status !== 'streaming' && m.status !== 'stopping';
      if (!ended && !itemsSig && !(m.artifacts && m.artifacts.length)) continue;
      const ac = m.artifactCapture;
      out += '\x1e' + (m.id || '') + ':' + (ended ? m.status : 'live') + ':' + (m.artifacts ? m.artifacts.length : 0) + ':' + (ac && ac.baselineStatus || '') + ':' + (ac && ac.ids ? ac.ids.join(',') : '') + itemsSig;
    }
    out += '\x1d';
    const taskList = typeof M.sessionTasks === 'function' ? M.sessionTasks(sid) : (M.tasks || []);
    for (let i = 0; i < taskList.length; i++) {
      const t = taskList[i];
      if (!t || t.sessionId !== sid) continue;
      if (t.revertedAt || (t.status !== 'queued' && t.status !== 'running' && t.status !== 'stopping')) {
        out += '\x1e' + (t.id || '') + ':' + (t.status || '') + ':' + (t.revertedAt || '');
      }
    }
    return out;
  }
  function invalidateFiles(sid, reload) {
    Object.values(P.gitDiffs).forEach(rec => { if (rec.scope === 'workspace' && (!sid || rec.sid === sid)) { rec.stale = true; P.ch.gitVersion = (P.ch.gitVersion || 0) + 1; } });
    Object.keys(P.pfc).forEach(key => { if (!sid || key.startsWith(sid + '|')) delete P.pfc[key]; });
    if (P.pfHtmlCtrl) { P.pfHtmlCtrl.abort(); P.pfHtmlCtrl = null; }
    let assetCleared = false;
    Object.keys(P.pfAssets).forEach(key => { if (!sid || key.startsWith(sid + '\0')) { delete P.pfAssets[key]; assetCleared = true; } });
    Object.keys(P.pfHtmlDocs).forEach(key => {
      if (!sid || key.startsWith(sid + '\0')) {
        if (P.pfHtmlDocs[key] && P.pfHtmlDocs[key].ctrl) P.pfHtmlDocs[key].ctrl.abort();
        delete P.pfHtmlDocs[key];
        assetCleared = true;
      }
    });
    if (assetCleared) P.pfAssetStamp++;
    const pf = P.pf;
    if (!pf || sid && pf.sid !== sid) return;
    // 已有已加载文件内容时采用静默后台核验（stale-while-revalidate），避免滚动预览时闪出加载态或重置滚动位置
    const canSilentRefresh = !!(reload && visible() && (!pf.tree || treeCurrent(pf.tree)) && pf.rec && pf.rec.state === 'ok' && pf.rec.d);
    // 翻页本身会校验文件版本。静默读取旧段会打断用户操作。
    if (canSilentRefresh && pf.rec.pendingPage && pf.controller && !pf.controller.signal.aborted) return;
    if (pf.controller) { pf.controller.abort(); pf.controller = null; }
    if (canSilentRefresh) { loadPf(pf, { silent: true }); return; }
    pf.rec = { state: 'paused' }; P.treePreviewSig = null;
    if (pf.tree) pf.tree.version++;
    if (reload && visible() && (!pf.tree || treeCurrent(pf.tree))) loadPf(pf);
  }
  function checkFileVersion(sid) {
    const before = P.fileVersions[sid], after = fileVersion(sid);
    P.fileVersions[sid] = after;
    if (before !== undefined && before !== after) invalidateFiles(sid, true);
  }
  function loadPf(pf, opts) {
    const silent = !!(opts && opts.silent && pf.rec && pf.rec.state === 'ok' && pf.rec.d);
    const prevData = silent ? pf.rec.d : null;
    const page = opts?.page || (prevData?.page && { offset: prevData.page.offset, revision: prevData.previewRevision, history: pf.rec.history });
    pf.controller?.abort();
    const controller = new AbortController(); pf.controller = controller;
    if (!silent && !pf.rec?.pendingPage) pf.rec = { state: 'loading' };
    let unchanged = false;
    fetch(pfUrl(pf, false, page), { signal: controller.signal }).then((r) => r.json().then((j) => (r.ok ? j : Promise.reject(Object.assign(new Error(j.error || j.message || '读取失败'), { stalePage: !!page && r.status === 409, tooLarge: r.status === 413, fileResolution: j.code === 'PROJECT_FILE_RESOLUTION' ? j.fileResolution : null })))))
      .then((j) => { if (!controller.signal.aborted && pf.controller === controller) {
        const owner = sessionOf(pf.sid);
        if (!owner || slash(owner.project).toLowerCase() !== slash(pf.project).toLowerCase()) throw new Error('文件所属项目已变化，请从原消息重新打开');
        const resolved = pf.resolve === 'basename' && j && j.resolution && j.resolution.requestedPath === pf.path && j.resolution.path === j.path && j.resolution.scope === 'project-source' && relOf({ project: pf.project }, j.path) === j.path;
        if (!j || j.path !== pf.path && !resolved || j.ownerSessionId && j.ownerSessionId !== pf.sid || j.project && slash(j.project).toLowerCase() !== slash(pf.project).toLowerCase() || pf.nativeSourceId && (j.sourceId !== pf.nativeSourceId || j.sourceRevision !== pf.nativeSourceRevision)) throw new Error('文件响应与原会话或来源不匹配，请重新打开');
        // A later range can be the first one containing non-text data.
        if (j.page || (page && j.kind !== 'binary')) {
          const p = j.page;
          if (!p || j.kind !== 'text' || typeof j.text !== 'string' || !/^[a-f0-9]{64}$/.test(j.previewRevision) ||
              p.offset !== (page?.offset ?? 0) || (page && j.previewRevision !== page.revision) ||
              !Number.isSafeInteger(j.size) || !Number.isSafeInteger(p.end) || p.end <= p.offset || p.end > j.size ||
              p.nextOffset !== (p.end === j.size ? null : p.end)) {
            throw Object.assign(new Error('文件分段与当前预览不匹配，请重新读取'), { stalePage: true });
          }
        }
        if (pf.resolve === 'basename') {
          // Keep this existing document bound to the resolved exact path on
          // restoration, rather than searching the shorthand again later.
          const doc = pf.docId || fileDoc(pf), target = P.fileTargets[doc];
          if (target) { target.path = j.path; target.resolve = null; prefs.fileTargets[doc] = target; MH.save(); }
          pf.path = j.path; pf.resolve = null;
          if (resolved && pf.tree) {
            pf.tree.selected = j.path; pf.tree.focused = j.path;
            const parts = j.path.split('/'); let acc = '';
            parts.slice(0, -1).forEach(part => { acc = acc ? acc + '/' + part : part; pf.tree.expanded.add(acc); if (!pf.tree.dirs[acc]) loadTreeDir(pf.tree, acc, false); });
            pf.tree.treeVersion = (pf.tree.treeVersion || 0) + 1;
          }
        }
        if (silent && prevData && j.revision && prevData.revision === j.revision && j.path === prevData.path && j.kind === prevData.kind && j.size === prevData.size) {
          unchanged = true;
        }
        pf.rec = { state: 'ok', d: j };
        if (j.page) pf.rec.history = page?.history || [];
      } })
      .catch((err) => { if (!controller.signal.aborted && pf.controller === controller) {
        const owner = sessionOf(pf.sid), bound = owner && slash(owner.project).toLowerCase() === slash(pf.project).toLowerCase();
        pf.rec = bound ? { state: 'err', error: err.message, tooLarge: err.tooLarge, fileResolution: err.fileResolution, stalePage: err.stalePage, retryPage: page } : { state: 'err', error: '文件所属项目已变化，请从原消息重新打开' };
      } })
      .then(() => {
        if (pf.controller !== controller || controller.signal.aborted) return;
        pf.controller = null;
        if (unchanged) return;
        if (pf.tree) pf.tree.version++;
        if (P.pf === pf && (!pf.tree || treeCurrent(pf.tree))) render();
      });
  }
  /** 这个任务里改过这个文件的补丁（最近一轮在前）：给「显示更改」用 */
  function fileChange(s, path) {
    const key = path.toLowerCase();
    const ts = turns(s);
    for (let i = ts.length - 1; i >= 0; i--) {
      const f = ts[i].files.find((x) => x.path && slash(x.path).toLowerCase() === key);
      if (f) return { f, t: ts[i] };
    }
    return null;
  }
  function crumbHtml(s, path) {
    const root = String(s.project || '').split(/[\\/]/).filter(Boolean).pop() || '项目';
    const parts = path.split('/');
    let acc = '';
    return '<nav class="pf-crumbs" aria-label="文件位置"><button class="pf-crumb" type="button" data-action="pn-crumb" data-path="" title="' + esc(s.project || '') + '">' + esc(root) + '</button>' +
      parts.map((p, i) => { acc = acc ? acc + '/' + p : p; const last = i === parts.length - 1; return MH.icon('chevron-right', 'pf-crumb-sep') + (last ? '<span class="pf-crumb is-last" data-action="pn-pf-ctx" data-path="' + esc(acc) + '" title="右键查看更多操作">' + esc(p) + '</span>' : '<button class="pf-crumb" type="button" data-action="pn-crumb" data-path="' + esc(acc) + '">' + esc(p) + '</button>'); }).join('') + '</nav>';
  }
  function revealFileBtn(pf) {
    if (pf.nativeSourceId || pf.resolve === 'basename') return '';
    const finder = window.mhDesktop?.platform === 'darwin' || P.targets?.list?.some(t => t.id === 'explorer' && t.label === 'Finder');
    return '<button class="btn btn-plain btn-sm" type="button" data-action="pn-reveal-file" data-path="' + esc(pf.path) + '">' + MH.icon('folder-open') + (finder ? '在 Finder 中显示' : '在资源管理器中显示') + '</button>';
  }
  function pfPreviewKindOf(path, text) {
    const ext = extOf(path);
    if (ext === 'html' || ext === 'htm' || ext === 'xhtml') return 'html';
    if (ext === 'svg') return /<svg[\s>]/i.test(String(text || '')) ? 'svg' : '';
    if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return MH.md ? 'md' : '';
    if (ext === 'mmd' || ext === 'mermaid') return MH.md && MH.inlineVisuals ? 'mermaid' : '';
    if (ext === 'csv' || ext === 'tsv') return 'table';
    if (ext === 'json' && MH.md && MH.inlineVisuals && typeof MH.inlineVisuals.parseChartSpec === 'function' && MH.inlineVisuals.parseChartSpec(text)) return 'chart';
    return '';
  }
  const PF_HTML_CSP = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline' data: blob:; script-src 'unsafe-inline'; font-src data: blob:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none';";
  const PF_RASTER_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico']);
  const PF_HTML_MAX_ASSETS = 64;
  const PF_HTML_MAX_BYTES = 24 * 1024 * 1024;
  const PF_CACHE_MAX_ASSETS = 128;
  const PF_CACHE_MAX_DOCS = 24;

  function pruneLruMap(map, maxSize) {
    const keys = Object.keys(map);
    if (keys.length <= maxSize) return;
    keys.sort((a, b) => (map[a]?.at || 0) - (map[b]?.at || 0));
    for (let i = 0; i < keys.length - maxSize; i++) delete map[keys[i]];
  }

  /** 将文档内的相对资源引用解析为严格位于项目根目录内的相对路径；拒绝外链、越界 ..、绝对路径与私密目录 */
  function resolveWorkspaceRel(baseFilePath, rawRef) {
    const u = String(rawRef == null ? '' : rawRef).trim();
    if (!u || u[0] === '#' || u.length > 2048) return null;
    if (/^\/\//.test(u) || /^[a-z][a-z0-9+.\-]*:/i.test(u)) return null;
    if (u[0] === '/' || u[0] === '\\') return null;
    let clean = u.split('#')[0].split('?')[0];
    if (!clean) return null;
    if (/%[0-9a-f]{2}/i.test(clean)) {
      try { clean = decodeURIComponent(clean); } catch (e) { return null; }
    }
    clean = clean.replace(/\\/g, '/');
    if (!clean || clean[0] === '/' || /^[a-z]:/i.test(clean) || /[\u0000-\u001f\u007f<>"|?*]/.test(clean)) return null;
    const baseSegs = slash(baseFilePath || '').split('/').filter(Boolean);
    baseSegs.pop();
    const parts = clean.split('/');
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (!baseSegs.length) return null;
        baseSegs.pop();
        continue;
      }
      if (/:/.test(seg) || /[. ]$/.test(seg)) return null;
      baseSegs.push(seg);
    }
    const rel = baseSegs.join('/');
    if (!rel) return null;
    if (typeof MH.isBrowsableProjectPath === 'function' && !MH.isBrowsableProjectPath(rel)) return null;
    if (/(?:^|\/)(?:\.\.|\.artifacts|\.git|\.hg|\.svn|\.env|\.ssh)(?:\/|$)/i.test(rel)) return null;
    return rel;
  }

  function pfAssetUrl(pf, relPath, raw) {
    return pfUrl({ ...pf, path: relPath, resolve: null }, raw);
  }

  function svgTextToDataUrl(rawSvg) {
    let text = String(rawSvg || '').trim();
    const start = text.indexOf('<svg');
    const end = text.lastIndexOf('</svg>');
    if (start < 0 || end < start) return '';
    text = text.slice(start, end + 6);
    if (!/\bxmlns\s*=/i.test(text.slice(0, text.indexOf('>') + 1))) {
      text = text.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    }
    const clean = MH.inlineVisuals && typeof MH.inlineVisuals.sanitizeSvg === 'function' ? MH.inlineVisuals.sanitizeSvg(text) : text;
    if (!clean || !/<svg[\s>]/i.test(clean)) return '';
    const finalSvg = /\bxmlns\s*=/i.test(clean.slice(0, clean.indexOf('>') + 1))
      ? clean
      : clean.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(finalSvg);
  }

  function arrayBufferToDataUrl(buf, mime) {
    const bytesView = new Uint8Array(buf);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytesView.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytesView.subarray(i, i + chunk));
    }
    return 'data:' + mime + ';base64,' + btoa(bin);
  }

  function loadPfSvgDataUrl(pf, relPath) {
    const key = [pf.sid || '', pf.project || '', pf.nativeSourceId || '', relPath].join('\0');
    const hit = P.pfAssets[key];
    if (hit) { hit.at = Date.now(); return hit; }
    const rec = P.pfAssets[key] = { loading: true, dataUrl: '', error: '', at: Date.now() };
    pruneLruMap(P.pfAssets, PF_CACHE_MAX_ASSETS);
    fetch(pfAssetUrl(pf, relPath, false))
      .then((r) => r.json().then((j) => (r.ok ? j : Promise.reject(new Error((j && (j.error || j.message)) || '图片未找到')))))
      .then((j) => {
        if (!j || j.kind !== 'text' || typeof j.text !== 'string') throw new Error('无效的 SVG 文件');
        const url = svgTextToDataUrl(j.text);
        if (!url) throw new Error('SVG 内容无法解析');
        rec.dataUrl = url;
      }, (err) => {
        rec.error = (err && err.message) || 'SVG 加载失败';
      })
      .then(() => {
        rec.loading = false;
        rec.at = Date.now();
        if (P.pfAssets[key] === rec) {
          P.pfAssetStamp++;
          if (P.pf && P.pf.sid === pf.sid && visible() && curTab() === 'tree') render();
        }
      });
    return rec;
  }

  function splitSrcsetCandidates(raw) {
    const s = String(raw || '').trim();
    if (!s) return [];
    const out = [];
    let i = 0;
    const n = s.length;
    while (i < n) {
      while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r' || s[i] === ',')) i++;
      if (i >= n) break;
      const uStart = i;
      if (/^data:/i.test(s.slice(i, i + 5))) {
        while (i < n && !/\s/.test(s[i])) i++;
      } else {
        while (i < n && !/\s/.test(s[i]) && s[i] !== ',') i++;
      }
      const url = s.slice(uStart, i);
      const dStart = i;
      while (i < n && s[i] !== ',') i++;
      const desc = s.slice(dStart, i).trim();
      if (url) out.push({ url, desc });
      if (s[i] === ',') i++;
    }
    return out;
  }

  function wrapPfHtmlBase(rawHtml, dark) {
    const s = String(rawHtml || '').trim();
    if (/<!doctype\s+html|<html[\s>]/i.test(s)) return s;
    return '<!doctype html><html lang="zh-CN" data-theme="' + (dark ? 'dark' : 'light') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<style>*,*::before,*::after{box-sizing:border-box}body{margin:0;padding:18px 20px;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.6;color:' + (dark ? '#f0eee9' : '#1b1a18') + ';background:' + (dark ? '#141417' : '#ffffff') + '}</style></head><body>' + s + '</body></html>';
  }

  function sanitizePfHtmlHead(doc) {
    doc.querySelectorAll('base, iframe, frame, frameset, object, embed, applet, portal, fencedframe, script[src]').forEach((el) => el.remove());
    doc.querySelectorAll('meta[http-equiv]').forEach((el) => {
      if (!/^content-type$/i.test(el.getAttribute('http-equiv') || '')) el.remove();
    });
    const head = doc.head || doc.documentElement.insertBefore(doc.createElement('head'), doc.documentElement.firstChild);
    const csp = doc.createElement('meta');
    csp.setAttribute('http-equiv', 'Content-Security-Policy');
    csp.setAttribute('content', PF_HTML_CSP);
    const refPolicy = doc.createElement('meta');
    refPolicy.setAttribute('name', 'referrer');
    refPolicy.setAttribute('content', 'no-referrer');
    head.prepend(csp, refPolicy);
  }

  function pfHtmlSrcdoc(rawHtml) {
    const dark = !!(document.documentElement && document.documentElement.dataset && document.documentElement.dataset.theme === 'dark');
    const wrapped = wrapPfHtmlBase(rawHtml, dark);
    if (typeof DOMParser !== 'undefined') {
      const doc = new DOMParser().parseFromString(wrapped, 'text/html');
      if (doc && doc.documentElement) {
        sanitizePfHtmlHead(doc);
        return (doc.doctype ? '<!doctype ' + doc.doctype.name + '>' : '<!doctype html>') + doc.documentElement.outerHTML;
      }
    }
    const meta = '<meta http-equiv="Content-Security-Policy" content="' + PF_HTML_CSP + '"><meta name="referrer" content="no-referrer">';
    if (/<head[\s>]/i.test(wrapped)) return wrapped.replace(/<head([^>]*)>/i, '<head$1>' + meta);
    return wrapped.replace(/<html([^>]*)>/i, '<html$1><head><meta charset="utf-8">' + meta + '</head>');
  }

  function isSafeInlineMediaUrl(u) {
    return /^data:(?:image|font|audio|video)\//i.test(u) || /^blob:/i.test(u);
  }

  function pfHtmlNeedsRewrite(doc) {
    if (doc.querySelector('link[href], img[src], input[src], source[src], video[src], audio[src], track[src], video[poster], [background], [srcset], image[href], feImage[href]')) return true;
    for (const el of doc.querySelectorAll('image, feImage')) {
      if (el.hasAttribute('xlink:href')) return true;
    }
    for (const st of doc.querySelectorAll('style')) {
      if (/(?:url\s*\(|@import\b)/i.test(st.textContent || '')) return true;
    }
    for (const el of doc.querySelectorAll('[style]')) {
      if (/url\s*\(/i.test(el.getAttribute('style') || '')) return true;
    }
    return false;
  }

  async function buildPfHtmlDoc(pf, shownPath, rawHtml, dark, signal) {
    const wrapped = wrapPfHtmlBase(rawHtml, dark);
    const doc = new DOMParser().parseFromString(wrapped, 'text/html');
    const missing = new Set();
    let skipped = 0;
    let totalBytes = 0;
    const fetched = new Map();

    const fetchWorkspaceAsset = (rel, mode) => {
      const cacheKey = mode + '\0' + rel;
      if (fetched.has(cacheKey)) return fetched.get(cacheKey);
      if (fetched.size >= PF_HTML_MAX_ASSETS || totalBytes >= PF_HTML_MAX_BYTES) {
        skipped++;
        return Promise.resolve(null);
      }
      const p = (async () => {
        if (signal && signal.aborted) return null;
        if (mode === 'css') {
          const r = await fetch(pfAssetUrl(pf, rel, false), { signal });
          if (!r.ok) { missing.add(rel); return null; }
          const j = await r.json();
          if (!j || j.kind !== 'text' || typeof j.text !== 'string') { missing.add(rel); return null; }
          const sz = Number(j.size) || j.text.length;
          if (totalBytes + sz > PF_HTML_MAX_BYTES) { skipped++; return null; }
          totalBytes += sz;
          return { text: j.text };
        }
        const ext = extOf(rel);
        if (ext === 'svg') {
          const r = await fetch(pfAssetUrl(pf, rel, false), { signal });
          if (!r.ok) { missing.add(rel); return null; }
          const j = await r.json();
          if (!j || j.kind !== 'text' || typeof j.text !== 'string') { missing.add(rel); return null; }
          const sz = Number(j.size) || j.text.length;
          if (totalBytes + sz > PF_HTML_MAX_BYTES) { skipped++; return null; }
          const dataUrl = svgTextToDataUrl(j.text);
          if (!dataUrl) { missing.add(rel); return null; }
          totalBytes += sz;
          return { dataUrl };
        }
        if (PF_RASTER_EXT.has(ext)) {
          const r = await fetch(pfAssetUrl(pf, rel, true), { signal });
          if (!r.ok) { missing.add(rel); return null; }
          const ct = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
          if (!ct.startsWith('image/')) { missing.add(rel); return null; }
          const buf = await r.arrayBuffer();
          if (totalBytes + buf.byteLength > PF_HTML_MAX_BYTES) { skipped++; return null; }
          totalBytes += buf.byteLength;
          return { dataUrl: arrayBufferToDataUrl(buf, ct) };
        }
        skipped++;
        return null;
      })().catch((err) => {
        if (err && err.name === 'AbortError') throw err;
        missing.add(rel);
        return null;
      });
      fetched.set(cacheKey, p);
      return p;
    };

    const resolveMediaUrl = async (rawRef, baseFile) => {
      const u = String(rawRef == null ? '' : rawRef).trim();
      if (!u) return '';
      if (u[0] === '#') return u;
      if (isSafeInlineMediaUrl(u)) return u;
      const rel = resolveWorkspaceRel(baseFile, u);
      if (!rel) return '';
      const asset = await fetchWorkspaceAsset(rel, 'media');
      return asset && asset.dataUrl ? asset.dataUrl : '';
    };

    const rewritePfCss = async (cssText, baseFile, depth, visitedCss) => {
      const parts = [];
      const hold = (v) => '\u0001' + (parts.push(v) - 1) + '\u0001';
      let text = String(cssText || '').replace(/@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?\s*([^;]*);?/gi, (all, q, url, media) => hold({ imp: url, media: media.trim() }));
      text = text.replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi, (all, q, url) => hold({ url }));
      if (!parts.length) return text;
      const out = [];
      for (const p of parts) {
        if (signal && signal.aborted) return '';
        if (p.imp != null) {
          const rel = resolveWorkspaceRel(baseFile, p.imp);
          if (rel && depth < 2 && !visitedCss.has(rel.toLowerCase())) {
            visitedCss.add(rel.toLowerCase());
            const cssAsset = await fetchWorkspaceAsset(rel, 'css');
            if (cssAsset && cssAsset.text != null) {
              const inner = await rewritePfCss(cssAsset.text, rel, depth + 1, visitedCss);
              out.push(p.media ? '@media ' + p.media + ' {\n' + inner + '\n}' : inner);
              continue;
            }
          }
          out.push('');
        } else {
          const raw = String(p.url || '').trim();
          if (!raw) { out.push('none'); continue; }
          if (raw[0] === '#') { out.push('url("' + cssStr(raw) + '")'); continue; }
          const resolved = await resolveMediaUrl(raw, baseFile);
          out.push(resolved ? 'url("' + cssStr(resolved) + '")' : 'none');
        }
      }
      return text.replace(/\u0001(\d+)\u0001/g, (all, i) => out[+i]);
    };

    doc.querySelectorAll('base, iframe, frame, frameset, object, embed, applet, portal, fencedframe, script[src]').forEach((el) => el.remove());
    doc.querySelectorAll('meta[http-equiv]').forEach((el) => {
      if (!/^content-type$/i.test(el.getAttribute('http-equiv') || '')) el.remove();
    });

    for (const link of Array.from(doc.querySelectorAll('link'))) {
      if (signal && signal.aborted) return null;
      const relAttr = (link.getAttribute('rel') || '').toLowerCase().split(/\s+/);
      if (relAttr.indexOf('stylesheet') >= 0 && relAttr.indexOf('alternate') < 0) {
        const href = link.getAttribute('href') || '';
        const rel = resolveWorkspaceRel(shownPath, href);
        if (rel) {
          const cssAsset = await fetchWorkspaceAsset(rel, 'css');
          if (cssAsset && cssAsset.text != null) {
            const st = doc.createElement('style');
            const visited = new Set([rel.toLowerCase()]);
            st.textContent = (await rewritePfCss(cssAsset.text, rel, 0, visited)).replace(/<\/style/gi, '<\\/style');
            if (link.getAttribute('media')) st.setAttribute('media', link.getAttribute('media'));
            st.setAttribute('data-from', rel);
            link.replaceWith(st);
            continue;
          }
        }
      }
      link.remove();
    }

    for (const st of Array.from(doc.querySelectorAll('style:not([data-from])'))) {
      if (signal && signal.aborted) return null;
      st.textContent = await rewritePfCss(st.textContent, shownPath, 0, new Set());
    }
    for (const el of Array.from(doc.querySelectorAll('[style]'))) {
      if (signal && signal.aborted) return null;
      const styleVal = el.getAttribute('style') || '';
      if (/url\s*\(/i.test(styleVal)) el.setAttribute('style', await rewritePfCss(styleVal, shownPath, 0, new Set()));
    }

    const rewriteAttr = async (el, attr) => {
      const val = el.getAttribute(attr);
      const u = await resolveMediaUrl(val, shownPath);
      if (u) el.setAttribute(attr, u);
      else el.removeAttribute(attr);
    };
    for (const el of Array.from(doc.querySelectorAll('img[src], input[src], source[src], video[src], audio[src], track[src]'))) {
      if (signal && signal.aborted) return null;
      await rewriteAttr(el, 'src');
    }
    for (const el of Array.from(doc.querySelectorAll('video[poster]'))) {
      if (signal && signal.aborted) return null;
      await rewriteAttr(el, 'poster');
    }
    for (const el of Array.from(doc.querySelectorAll('[background]'))) {
      if (signal && signal.aborted) return null;
      await rewriteAttr(el, 'background');
    }
    for (const el of Array.from(doc.querySelectorAll('[srcset]'))) {
      if (signal && signal.aborted) return null;
      const items = splitSrcsetCandidates(el.getAttribute('srcset'));
      const out = [];
      for (const item of items) {
        const u = await resolveMediaUrl(item.url, shownPath);
        if (u) out.push(item.desc ? u + ' ' + item.desc : u);
      }
      if (out.length) el.setAttribute('srcset', out.join(', '));
      else el.removeAttribute('srcset');
    }
    for (const el of Array.from(doc.querySelectorAll('image, feImage'))) {
      if (signal && signal.aborted) return null;
      for (const attr of ['href', 'xlink:href']) {
        if (!el.hasAttribute(attr)) continue;
        const v = String(el.getAttribute(attr) || '').trim();
        if (v.startsWith('#')) continue;
        const u = await resolveMediaUrl(v, shownPath);
        if (u) el.setAttribute(attr, u);
        else el.removeAttribute(attr);
      }
    }

    sanitizePfHtmlHead(doc);
    return {
      html: (doc.doctype ? '<!doctype ' + doc.doctype.name + '>' : '<!doctype html>') + doc.documentElement.outerHTML,
      missing: Array.from(missing),
      skipped,
      assetCount: fetched.size,
    };
  }

  function pfHtmlDocRecord(pf, shownPath, d) {
    const dark = !!(document.documentElement && document.documentElement.dataset && document.documentElement.dataset.theme === 'dark');
    const key = [pf.sid || '', pf.project || '', pf.nativeSourceId || '', shownPath, d.revision || '', dark ? 'd' : 'l'].join('\0');
    const hit = P.pfHtmlDocs[key];
    if (hit) { hit.at = Date.now(); return hit; }

    // Fast synchronous path when the HTML file has no relative/external asset refs to resolve
    if (typeof DOMParser !== 'undefined') {
      const probeDoc = new DOMParser().parseFromString(wrapPfHtmlBase(d.text, dark), 'text/html');
      if (probeDoc && probeDoc.documentElement && !pfHtmlNeedsRewrite(probeDoc)) {
        sanitizePfHtmlHead(probeDoc);
        const rec = P.pfHtmlDocs[key] = {
          loading: false,
          html: (probeDoc.doctype ? '<!doctype ' + probeDoc.doctype.name + '>' : '<!doctype html>') + probeDoc.documentElement.outerHTML,
          missing: [],
          skipped: 0,
          assetCount: 0,
          at: Date.now(),
        };
        rec.wait = Promise.resolve(rec);
        pruneLruMap(P.pfHtmlDocs, PF_CACHE_MAX_DOCS);
        return rec;
      }
    }

    if (P.pfHtmlCtrl) P.pfHtmlCtrl.abort();
    const ctrl = new AbortController();
    P.pfHtmlCtrl = ctrl;
    const rec = P.pfHtmlDocs[key] = { loading: true, html: '', missing: [], skipped: 0, assetCount: 0, ctrl, at: Date.now() };
    pruneLruMap(P.pfHtmlDocs, PF_CACHE_MAX_DOCS);
    rec.wait = buildPfHtmlDoc(pf, shownPath, d.text, dark, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || !res) {
          if (P.pfHtmlDocs[key] === rec) delete P.pfHtmlDocs[key];
          return null;
        }
        rec.html = res.html;
        rec.missing = res.missing;
        rec.skipped = res.skipped;
        rec.assetCount = res.assetCount;
        rec.loading = false;
        rec.ctrl = null;
        rec.at = Date.now();
        if (P.pfHtmlCtrl === ctrl) P.pfHtmlCtrl = null;
        P.pfAssetStamp++;
        if (P.pf === pf && (!pf.tree || treeCurrent(pf.tree))) render();
        return rec;
      })
      .catch((err) => {
        if (ctrl.signal.aborted || (err && err.name === 'AbortError')) {
          if (P.pfHtmlDocs[key] === rec) delete P.pfHtmlDocs[key];
          return null;
        }
        rec.html = pfHtmlSrcdoc(d.text);
        rec.loading = false;
        rec.ctrl = null;
        rec.error = (err && err.message) || '资源加载失败';
        if (P.pfHtmlCtrl === ctrl) P.pfHtmlCtrl = null;
        P.pfAssetStamp++;
        if (P.pf === pf && (!pf.tree || treeCurrent(pf.tree))) render();
        return rec;
      });
    return rec;
  }
  function parseDelimitedRows(text, sep, maxRows) {
    const rows = [];
    let row = [], cell = '', inQuotes = false;
    const s = String(text || '').replace(/^\uFEFF/, '');
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inQuotes) {
        if (ch === '"') {
          if (s[i + 1] === '"') { cell += '"'; i++; }
          else inQuotes = false;
        } else cell += ch;
      } else if (ch === '"' && !cell) {
        inQuotes = true;
      } else if (ch === sep) {
        row.push(cell); cell = '';
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && s[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        if (row.some((c) => c !== '')) rows.push(row);
        row = [];
        if (rows.length > maxRows) break;
      } else {
        cell += ch;
      }
    }
    if (rows.length <= maxRows && (cell !== '' || row.length)) {
      row.push(cell);
      if (row.some((c) => c !== '')) rows.push(row);
    }
    return rows;
  }
  function pfCsvTableHtml(text, isTsv) {
    const LIMIT = 300;
    const rows = parseDelimitedRows(text, isTsv ? '\t' : ',', LIMIT + 1);
    if (!rows.length) return { html: emptyHtml('file-text', '表格内容为空', ''), cols: 0, shownRows: 0, truncated: false };
    const truncated = rows.length > LIMIT;
    const viewRows = truncated ? rows.slice(0, LIMIT) : rows;
    const head = viewRows[0];
    const cols = Math.max(head.length, ...viewRows.slice(1).map((r) => r.length));
    const bodyRows = viewRows.slice(1);
    const ths = '<th class="pf-csv-rn">#</th>' + Array.from({ length: cols }, (_, i) => '<th>' + esc(head[i] != null ? head[i] : '列 ' + (i + 1)) + '</th>').join('');
    const trs = bodyRows.map((r, idx) =>
      '<tr><td class="pf-csv-rn">' + (idx + 1) + '</td>' + Array.from({ length: cols }, (_, i) => '<td>' + esc(r[i] != null ? r[i] : '') + '</td>').join('') + '</tr>'
    ).join('');
    return {
      html: '<div class="pf-csv-wrap"><table class="pf-csv-tbl"><thead><tr>' + ths + '</tr></thead><tbody>' + trs + '</tbody></table></div>',
      cols,
      shownRows: bodyRows.length,
      truncated,
    };
  }
  function pfDeviceButtonsHtml(cur) {
    const d = cur || 'desktop';
    const b = (id, ic, tip) => '<button type="button" data-action="pn-pf-device" data-device="' + id + '" aria-pressed="' + (d === id) + '" data-tip="' + tip + '" aria-label="' + tip + '">' + MH.icon(ic) + '</button>';
    return '<span class="pv-devices" role="group" aria-label="预览视口">' + b('desktop', 'monitor', '桌面宽屏') + b('tablet', 'laptop', '平板 768px') + b('phone', 'phone', '手机 390px') + '</span>';
  }
  // Keep only byte positions for back navigation. A segment is never a complete
  // document, even for files with an HTML, JSON, Markdown or CSV extension.
  function pfPageHtml(r) {
    const d = r.d, p = d.page;
    const progress = '第 ' + (r.history.length + 1) + ' 段 · ' + bytes(p.end) + ' / ' + bytes(d.size);
    const button = (direction, label, disabled) =>
      '<button type="button" class="btn btn-plain btn-sm" data-action="pn-pf-page" data-direction="' + direction + '" data-path="' + esc(d.path) + '" data-offset="' + p.offset + '"' + (r.pendingPage || disabled ? ' disabled' : '') + '>' + label + '</button>';
    return '<div class="pv"><div class="pv-stage" tabindex="0" aria-label="分段文本预览"><div class="pf-page-text">' + esc(d.text) + '</div></div>' +
      '<div class="pv-foot pf-page-foot" aria-busy="' + !!r.pendingPage + '">' +
        '<span class="pv-note" role="status" title="第 ' + (p.offset + 1) + '–' + p.end + ' 字节">' + (r.pendingPage ? '正在读取…' : progress) + '</span>' +
        '<span class="pv-foot-acts">' + button('prev', '上一段', !r.history.length) + button('next', '下一段', p.nextOffset === null) + '</span>' +
      '</div></div>';
  }
  A['pn-pf-page'] = (el) => {
    const pf = P.pf, r = pf?.rec, d = r?.d, p = d?.page;
    if (!p || r.pendingPage || pf.path !== el.dataset.path || String(p.offset) !== el.dataset.offset) return;
    const next = el.dataset.direction === 'next';
    const offset = next ? p.nextOffset : r.history.at(-1);
    if (offset == null) return;
    const history = next ? r.history.concat(p.offset) : r.history.slice(0, -1);
    // Leave the current text and scroll position undisturbed until the next page arrives.
    r.pendingPage = true;
    const foot = el.closest('.pf-page-foot');
    foot.setAttribute('aria-busy', 'true');
    foot.querySelector('.pv-note').textContent = '正在读取…';
    foot.querySelectorAll('button').forEach(b => { b.disabled = true; });
    loadPf(pf, { page: { offset, revision: d.previewRevision, history } });
  };
  A['pn-pf-retry-page'] = (el) => {
    const pf = P.pf, r = pf?.rec;
    if (r?.state !== 'err' || pf.path !== el.dataset.path || !(r.stalePage || r.retryPage)) return;
    loadPf(pf, { page: r.stalePage ? null : r.retryPage });
    render();
  };
  function pfBody(s) {
    const pf = P.pf, r = pf.rec || { state: 'loading' };
    const shown = (r.d && r.d.path) || pf.path; // 后端返回项目内的相对路径
    const ch = fileChange(s, shown);
    const diffOn = !!(ch && P.pfDiff[shown]);
    const textual = r.d && r.d.kind === 'text';
    const previewKind = textual && !r.d.page ? pfPreviewKindOf(shown, r.d.text) : '';
    const srcPref = P.pfDiff['src:' + shown];
    const inPreview = !!(previewKind && !diffOn && (srcPref === false || (srcPref === undefined && !pf.line)));
    const modeSeg = previewKind
      ? '<span class="pf-mode-seg" role="group" aria-label="视图模式">' +
          '<button class="pf-mode-btn' + (inPreview ? ' is-on' : '') + '" type="button" data-action="pn-pf-mode" data-path="' + esc(shown) + '" data-mode="preview" aria-pressed="' + inPreview + '">预览</button>' +
          '<button class="pf-mode-btn' + (!inPreview && !diffOn ? ' is-on' : '') + '" type="button" data-action="pn-pf-mode" data-path="' + esc(shown) + '" data-mode="source" aria-pressed="' + (!inPreview && !diffOn) + '">源码</button>' +
        '</span>'
      : '';
    const noteParts = [];
    if (pf.nativeSourceId) noteParts.push('原生会话工作目录的当前磁盘内容');
    if (r.d?.page && !diffOn) noteParts.push('分段查看纯文本');
    else if (pf.line && !inPreview) noteParts.push('定位第 ' + pf.line + ' 行');
    const revAttr = r.d && r.d.revision ? ' data-revision="' + esc(r.d.revision.slice(0, 12)) + '"' : '';
    const bar = '<div class="pf-bar"' + revAttr + '>' + crumbHtml(s, shown) + '<span class="pn-head-gap"></span>' +
      modeSeg +
      (ch ? '<button class="pf-act' + (diffOn ? ' is-on' : '') + '" type="button" data-action="pn-pf-diff" data-path="' + esc(shown) + '" aria-pressed="' + diffOn + '" data-tip="' + esc('显示 ' + MH.engineName(ch.t.m.engine) + ' · ' + turnLabel(ch.t) + ' 的改动') + '">' + MH.icon('git-diff') + '<span>显示更改</span></button>' : '') +
      (textual && !diffOn && !inPreview ? wrapBtn() : '') +
      (r.state === 'ok' && r.d.kind !== 'video' ? openBtnHtml(shown) : '') +
      '<button class="icon-btn icon-btn-xs pf-tree-toggle' + (P.treeAsideOpen !== false ? ' is-on' : '') + '" type="button" data-action="pn-tree-aside-toggle" aria-pressed="' + (P.treeAsideOpen !== false) + '" data-tip="' + (P.treeAsideOpen !== false ? '收起文件树' : '展开文件树') + '" aria-label="切换项目文件树">' + MH.icon('panel-right') + '</button>' +
      '<button class="icon-btn icon-btn-xs" type="button" data-action="pn-pf-ctx" data-path="' + esc(shown) + '" aria-haspopup="menu" data-tip="更多操作" aria-label="更多操作">' + MH.icon('more') + '</button></div>' +
      (noteParts.length ? '<div class="pn-note pf-ctx-note">' + esc(noteParts.join(' · ')) + '</div>' : '');
    if (r.state === 'loading') return bar + loadingHtml();
    if (r.state === 'paused') return bar + emptyHtml('file', '文件读取已暂停', '请重新选择这个文件。');
    if (r.state === 'err') {
      if (r.stalePage || r.retryPage) return bar + emptyHtml('alert-circle', r.stalePage ? '文件已变化' : '未能读取这一段', esc(r.error),
        '<button type="button" class="btn btn-plain" data-action="pn-pf-retry-page" data-path="' + esc(pf.path) + '">' + (r.stalePage ? '从头读取' : '重试') + '</button>');
      if (r.tooLarge) return bar + emptyHtml('file', '文件过大，无法预览', esc(r.error), revealFileBtn(pf));
      const resolution = r.fileResolution;
      const choices = resolution && resolution.requestedPath === pf.path && Array.isArray(resolution.candidates) ? resolution.candidates.filter(p => typeof p === 'string' && relOf({ project: pf.project }, p) === p).slice(0, 50) : [];
      return bar + emptyHtml('alert-circle', resolution ? '请确认文件路径' : '没能读取这个文件', esc(r.error)) +
        (resolution ? '<div class="pn-note">简写搜索跳过依赖、构建目录和根 .gitignore 匹配项。' + (resolution.complete ? '' : '搜索尚未完成，以下仅为已核对的候选。') + '</div>' : '') +
        choices.map(p => '<button class="btn btn-plain" type="button" data-action="pn-pf-candidate" data-path="' + esc(p) + '">' + esc(p) + '</button>').join('');
    }
    if (diffOn && MH.diff && ch.f.hunks && ch.f.hunks.length) return bar + '<div class="pv"><div class="pv-stage is-diff">' + MH.diff.renderFile(ch.f, { maxLines: 2000, collapsed: false, wrap: wrapOn() }) + '</div></div>';
    const d = r.d;
    if (d.page) return bar + pfPageHtml(r);
    if (d.kind === 'image') return bar + '<div class="pv"><div class="pv-stage is-image"><div class="art-img"><img class="pn-img" src="' + esc(pfUrl(pf, true)) + '" alt="' + esc(pf.path) + '" data-pn-img-name="' + esc(MH.basename(shown) || shown) + '" data-pn-img-path="' + esc(shown) + '"></div></div></div>';
    if (d.kind === 'video' && d.mime === 'video/mp4' && /^[a-f0-9]{64}$/i.test(d.revision)) {
      const src = pfUrl(pf, true) + '&videoRevision=' + enc(d.revision);
      return bar + videoHtml(src, shown, d.size, revealFileBtn(pf));
    }
    if (d.kind === 'binary' || d.kind === 'video') return bar + emptyHtml('file', '这种文件不能在这里预览', bytes(d.size), revealFileBtn(pf));
    const ext = extOf(shown);
    let text = d.text;
    if (ext === 'json' && !pf.line && !inPreview) { try { text = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { /* 原样显示 */ } }
    if (inPreview && previewKind === 'html') {
      const dev = P.pfDevice || 'desktop';
      const docRec = pfHtmlDocRecord(pf, shown, d);
      const footMeta = docRec.loading
        ? 'HTML 预览 · 正在内联相对资源…'
        : 'HTML 预览 · ' + bytes(d.size) + (docRec.assetCount ? ' · 已加载 ' + docRec.assetCount + ' 项相对资源' : '') + (docRec.missing && docRec.missing.length ? ' · ' + docRec.missing.length + ' 项未找到' : '');
      const frameBody = docRec.loading
        ? '<div class="pf-html-loading" role="status"><span class="spinner spinner-sm"></span><span>正在内联页面相对资源（样式与图片）…</span></div>'
        : '<iframe class="pf-html-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" data-pf-assets-ready="1" title="' + esc('HTML 预览：' + shown) + '" srcdoc="' + esc(docRec.html || pfHtmlSrcdoc(text)) + '"></iframe>';
      return bar + '<div class="pv"><div class="pv-stage is-pf-html" data-pf-device="' + esc(dev) + '">' +
        '<div class="pf-html-frame-wrap">' + frameBody + '</div>' +
        '</div><div class="pv-foot pf-pv-foot"><span class="pv-note" title="HTML 交互预览 · 严格沙箱隔离（禁止网络外联与父页访问）">' + esc(footMeta) + '</span>' +
        '<span class="pv-foot-acts">' + pfDeviceButtonsHtml(dev) +
        '<button class="btn btn-plain btn-sm" type="button" data-action="pn-pf-expand" data-path="' + esc(shown) + '">' + MH.icon('expand', 'ic-xs') + '放大</button>' +
        '</span></div></div>';
    }
    if (inPreview && previewKind === 'svg') {
      const cleanSvg = MH.inlineVisuals && typeof MH.inlineVisuals.sanitizeSvg === 'function' ? MH.inlineVisuals.sanitizeSvg(text) : '';
      if (cleanSvg) {
        return bar + '<div class="pv"><div class="pv-stage is-image"><div class="art-img pf-svg-stage">' + cleanSvg + '</div></div>' +
          '<div class="pv-foot"><span class="pv-note">SVG 矢量预览 · ' + bytes(d.size) + '</span>' +
          '<span class="pv-foot-acts"><button class="btn btn-plain btn-sm" type="button" data-action="pn-pf-expand" data-path="' + esc(shown) + '">' + MH.icon('expand', 'ic-xs') + '放大</button></span></div></div>';
      }
    }
    if (inPreview && previewKind === 'md' && MH.md) {
      const attrs = MH.msg && MH.msg.fileOwnerAttrs ? MH.msg.fileOwnerAttrs(s, { source: pf.nativeSourceId ? 'native-workspace-current' : 'workspace', revision: d.revision, nativeSourceId: pf.nativeSourceId, nativeSourceRevision: pf.nativeSourceRevision, nativeId: pf.nativeId }) : '';
      const imgCacheKey = [pf.sid || '', pf.project || '', pf.nativeSourceId || '', shown, d.revision || '', P.pfAssetStamp].join('\0');
      const resolveLocalImage = (rawDest) => {
        const rel = resolveWorkspaceRel(shown, rawDest);
        if (!rel) return null;
        const imgExt = extOf(rel);
        const name = (MH.basename && MH.basename(rel)) || rel;
        if (PF_RASTER_EXT.has(imgExt)) {
          return { src: pfAssetUrl(pf, rel, true), path: rel, name };
        }
        if (imgExt === 'svg') {
          const svgRec = loadPfSvgDataUrl(pf, rel);
          if (svgRec.dataUrl) return { src: svgRec.dataUrl, path: rel, name };
          if (svgRec.loading) return { loading: true, path: rel, name };
          return { error: svgRec.error || 'SVG 图片无法加载', path: rel, name };
        }
        return null;
      };
      return bar + '<div class="pv"><div class="pv-stage is-doc"><div class="art-md"' + attrs + '>' +
        MH.md.render(text, { breaks: false, resolveLocalImage, imageCacheKey: imgCacheKey }) + '</div></div></div>';
    }
    if (inPreview && (previewKind === 'mermaid' || previewKind === 'chart') && MH.md) {
      const fence = previewKind === 'chart' ? 'chart' : 'mermaid';
      return bar + '<div class="pv"><div class="pv-stage is-doc"><div class="art-md">' + MH.md.render('```' + fence + '\n' + text + '\n```') + '</div></div>' +
        '<div class="pv-foot"><span class="pv-note">' + (previewKind === 'chart' ? '交互图表预览' : '结构图预览') + ' · ' + bytes(d.size) + '</span></div></div>';
    }
    if (inPreview && previewKind === 'table') {
      const tbl = pfCsvTableHtml(text, ext === 'tsv');
      return bar + '<div class="pv"><div class="pv-stage is-pf-csv">' + tbl.html + '</div>' +
        '<div class="pv-foot"><span class="pv-note">' + (ext === 'tsv' ? 'TSV' : 'CSV') + ' 表格预览 · ' + tbl.shownRows + ' 行 × ' + tbl.cols + ' 列' + (tbl.truncated ? '（仅展示前 300 行）' : '') + ' · ' + bytes(d.size) + '</span></div></div>';
    }
    const lineNote = pf.line && pf.line > Math.min(CODE_LIMIT, lineCount(text)) ? '<div class="pn-note">定位行超出当前可显示范围：只显示前 ' + Math.min(CODE_LIMIT, lineCount(text)) + ' 行。</div>' : '';
    return bar + lineNote + '<div class="pv"><div class="pv-stage is-code">' + codeHtml(text, pf.path) + '</div><div class="pv-foot"><span class="pv-note">' + lineCount(text) + ' 行 · ' + bytes(d.size) + '</span></div></div>';
  }
  function videoHtml(src, shown, size, extra) {
    const sizeLbl = 'MP4 · ' + bytes(size);
    const baseTitle = (MH.basename && MH.basename(shown)) || shown;
    return '<div class="pv"><div class="pv-stage is-video">' +
      '<video class="pf-video" controls playsinline preload="metadata" aria-label="' + esc(shown) + '" src="' + esc(src) + '"></video>' +
      '<button class="pf-video-expand-fab" type="button" data-action="pn-video-expand" data-video-title="' + esc(baseTitle) + '" data-video-size="' + esc(sizeLbl) + '" data-tip="放大播放" aria-label="放大播放视频">' + MH.icon('expand', 'ic-sm') + '<span>放大播放</span></button>' +
      '</div>' +
      '<div class="pv-foot pf-video-foot"><span class="pv-note">' + sizeLbl + '</span>' +
      '<span class="pv-foot-acts"><button class="btn btn-plain btn-sm" type="button" data-action="pn-video-expand" data-video-title="' + esc(baseTitle) + '" data-video-size="' + esc(sizeLbl) + '">' + MH.icon('expand', 'ic-xs') + '放大播放</button>' +
      extra + '</span></div></div>';
  }
  function openVideoLightbox(videoEl, title, sizeLabel) {
    if (!videoEl || typeof MH.modal !== 'function') return;
    const src = videoEl.currentSrc || videoEl.getAttribute('src') || '';
    if (!src) return;
    const state = {
      time: Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0,
      rate: Number.isFinite(videoEl.playbackRate) && videoEl.playbackRate > 0 ? videoEl.playbackRate : 1,
      volume: Number.isFinite(videoEl.volume) ? videoEl.volume : 1,
      muted: Boolean(videoEl.muted),
      wasPlaying: Boolean(!videoEl.paused && !videoEl.ended),
    };
    try { videoEl.pause(); } catch (_) {}
    const guardInlineFs = () => {
      if (document.fullscreenElement === videoEl && typeof document.exitFullscreen === 'function') {
        document.exitFullscreen().catch(() => {});
      }
    };
    guardInlineFs();
    document.addEventListener('fullscreenchange', guardInlineFs);
    const displayTitle = title || videoEl.getAttribute('aria-label') || '视频预览';
    const metaText = [displayTitle, sizeLabel].filter(Boolean).join(' · ');
    let lbVideo = null;
    MH.modal({
      title: displayTitle,
      desc: sizeLabel || '',
      className: 'pf-video-modal',
      width: 1120,
      body: '<video class="pf-video-lightbox" controls playsinline preload="auto" aria-label="' + esc(displayTitle) + '" src="' + esc(src) + '"></video>',
      foot: '<span class="pf-video-lb-meta" title="' + esc(metaText) + '">' + esc(metaText) + '</span>' +
        '<div class="pf-video-lb-acts">' +
          '<button class="btn btn-plain btn-sm" type="button" data-video-fs>' + MH.icon('expand', 'ic-xs') + '全屏</button>' +
          '<button class="btn btn-plain btn-sm" type="button" data-close>关闭</button>' +
        '</div>',
      onMount: (dlg) => {
        lbVideo = dlg.querySelector('.pf-video-lightbox');
        const fsBtn = dlg.querySelector('[data-video-fs]');
        if (lbVideo) {
          try {
            lbVideo.volume = state.volume;
            lbVideo.muted = state.muted;
            lbVideo.playbackRate = state.rate;
          } catch (_) {}
          const syncInitial = () => {
            if (!lbVideo || !lbVideo.isConnected) return;
            try {
              const targetTime = Number.isFinite(lbVideo.duration) && lbVideo.duration > 0
                ? Math.min(state.time, lbVideo.duration)
                : state.time;
              if (Number.isFinite(targetTime) && targetTime > 0) lbVideo.currentTime = targetTime;
              lbVideo.playbackRate = state.rate;
            } catch (_) {}
            if (state.wasPlaying) {
              try {
                const p = lbVideo.play();
                if (p && typeof p.catch === 'function') p.catch(() => {});
              } catch (_) {}
            }
          };
          if (lbVideo.readyState >= 1) syncInitial();
          else lbVideo.addEventListener('loadedmetadata', syncInitial, { once: true });
        }
        if (fsBtn && lbVideo) {
          fsBtn.addEventListener('click', () => {
            const reqFs = lbVideo.requestFullscreen || lbVideo.webkitRequestFullscreen || lbVideo.msRequestFullscreen;
            if (typeof reqFs === 'function') {
              Promise.resolve().then(() => reqFs.call(lbVideo)).catch(() => {
                if (MH.toast) MH.toast('当前窗口暂不支持系统全屏，已在影院大图模式播放', { icon: 'info' });
              });
            } else if (MH.toast) {
              MH.toast('当前窗口暂不支持系统全屏，已在影院大图模式播放', { icon: 'info' });
            }
          });
        }
      },
      onClose: () => {
        document.removeEventListener('fullscreenchange', guardInlineFs);
        if (!lbVideo) return;
        const finalTime = Number.isFinite(lbVideo.currentTime) ? lbVideo.currentTime : state.time;
        try { lbVideo.pause(); } catch (_) {}
        if (videoEl && videoEl.isConnected) {
          try {
            if (Number.isFinite(finalTime) && finalTime >= 0) videoEl.currentTime = finalTime;
          } catch (_) {}
        }
        lbVideo = null;
      },
    });
  }

  A['pn-video-expand'] = (el) => {
    const pv = (el && el.closest && el.closest('.pv')) || (P.body && P.body.querySelector('.pv'));
    const v = pv && pv.querySelector('.pf-video');
    if (!v) return;
    const title = (el && el.dataset && el.dataset.videoTitle)
      || (P.pf && ((MH.basename && MH.basename(P.pf.path)) || P.pf.path))
      || v.getAttribute('aria-label')
      || '视频预览';
    const sizeLabel = (el && el.dataset && el.dataset.videoSize)
      || (pv && pv.querySelector('.pv-note') && pv.querySelector('.pv-note').textContent)
      || '';
    openVideoLightbox(v, title, sizeLabel);
  };

  A['pn-pf-candidate'] = (el) => {
    const pf = P.pf, resolution = pf && pf.rec && pf.rec.fileResolution;
    if (!resolution || !Array.isArray(resolution.candidates) || !resolution.candidates.includes(el.dataset.path)) return;
    openFile({ ...pf, path: el.dataset.path, resolve: null }, { panelSessionId: P.sid });
  };

  /* ---------- 用本机程序打开（VS Code / Cursor / 资源管理器 / 终端），后端只接受项目内相对路径 ---------- */
  const OPEN_ICON = { vscode: 'file-code', cursor: 'sparkles', explorer: 'folder-open', terminal: 'terminal' };
  function loadTargets() {
    if (P.targets) return P.targets.wait;
    const rec = P.targets = { list: null, wait: null };
    rec.wait = MH.api.get('/api/open-targets').then((r) => { rec.list = (r && r.targets) || []; return rec.list; }, () => { rec.list = []; return rec.list; });
    return rec.wait;
  }
  const preferredOpen = () => { try { return localStorage.getItem('mh-v05-open-with') || 'vscode'; } catch (e) { return 'vscode'; } };
  function openBtnHtml(path) {
    const list = P.targets && P.targets.list;
    if (!P.targets) loadTargets().then(() => { if (visible()) { P.bsig = ''; P.treePreviewSig = null; render(); } });
    const avail = (list || []).filter((t) => t.available);
    if (list && !avail.length) return '';
    const main = avail.find((t) => t.id === preferredOpen()) || avail.find((t) => t.id === 'vscode') || avail[0];
    return '<span class="pf-open" role="group" aria-label="用本机程序打开">' +
      (main ? '<button class="pf-act" type="button" data-action="pn-open-with" data-target="' + main.id + '" data-path="' + esc(path) + '" data-tip="' + esc('用 ' + main.label + ' 打开') + '">' + MH.icon(OPEN_ICON[main.id] || 'external') + '<span>打开</span></button>' : '') +
      '<button class="pf-act pf-open-more" type="button" data-action="pn-open-menu" data-path="' + esc(path) + '" aria-haspopup="menu" aria-label="选择打开方式">' + MH.icon('chevron-down') + '</button></span>';
  }
  function openWith(target, path, rememberTarget = true) {
    if (P.pf && P.pf.nativeSourceId) { MH.toast('原生来源文件当前仅支持右栏只读查看'); return; }
    const sid = P.pf && P.pf.sid || P.tree && P.tree.sid || P.sid; if (!sid) return;
    MH.api.post('/api/sessions/' + enc(sid) + '/open', { target, path: path || '' })
      .then(() => { if (rememberTarget) try { localStorage.setItem('mh-v05-open-with', target); } catch (e) { /* 忽略 */ } })
      .catch((err) => MH.toast((err && err.message) || '没能打开', { icon: 'info' }));
  }
  function openMenuItems(path, withSep) {
    const list = (P.targets && P.targets.list) || [];
    const items = list.map((t) => ({ id: 'open:' + t.id, title: (t.id === 'explorer' ? (t.label === 'Finder' ? '在 Finder 中显示' : '在资源管理器中显示') : t.id === 'terminal' ? '在终端中打开所在文件夹' : '用 ' + t.label + ' 打开'), icon: MH.icon(OPEN_ICON[t.id] || 'external'), disabled: !t.available, tip: t.available ? '' : t.label + ' 未在本机找到' }));
    return withSep && items.length ? items.concat({ type: 'sep' }) : items;
  }
  function fileMenu(el, path) {
    const s = P.pf && P.pf.path === path ? { ...sessionOf(P.pf.sid), project: P.pf.project } : sessionOf(P.tree && P.tree.sid || P.sid); if (!s) return;
    const project = String(s.project || '').replace(/[\\/]+$/, '');
    const abs = /^\/(?!\/)/.test(s.project || '') ? project + '/' + path : project + '\\' + path.replace(/\//g, '\\');
    const pf = P.pf && P.pf.path === path ? P.pf : null;
    const text = pf && pf.rec && pf.rec.d && pf.rec.d.text;
    const paged = !!pf?.rec?.d?.page;
    const previewable = Boolean(!paged && pf && pf.rec && pf.rec.d && pf.rec.d.kind === 'text' && pfPreviewKindOf(path, text));
    const go = () => {
      const items = openMenuItems(path, true).concat([
        { id: 'copy-path', title: '复制路径', icon: MH.icon('copy') },
        { id: 'copy-rel', title: '复制相对路径', icon: MH.icon('link') },
        { id: 'copy-text', title: paged ? '复制当前段' : '复制文件内容', icon: MH.icon('file-text'), disabled: text == null },
        previewable ? { id: 'src', title: P.pfDiff['src:' + path] ? '切换到直接预览' : '查看源代码', icon: MH.icon(P.pfDiff['src:' + path] ? 'eye' : 'file-code') } : null,
        { type: 'sep' },
        { id: 'chat', title: '在对话中引用', icon: MH.icon('at') }
      ].filter(Boolean));
      MH.menu.open(el, { items, width: 240, align: 'end', label: MH.basename(path) + ' 的操作', onSelect: (it) => {
        const copy = (t, msg) => Promise.resolve((MH.copyText || (MH.md && MH.md.copyText))(t)).then(() => MH.toast(msg, { icon: 'check-circle' }), () => MH.toast('复制失败'));
        if (it.id.startsWith('open:')) openWith(it.id.slice(5), path);
        else if (it.id === 'copy-path') copy(abs, '已复制路径');
        else if (it.id === 'copy-rel') copy(path, '已复制相对路径');
        else if (it.id === 'copy-text') copy(text, paged ? '已复制当前段' : '已复制文件内容');
        else if (it.id === 'src') { P.pfDiff['src:' + path] = !P.pfDiff['src:' + path]; P.treePreviewSig = null; render(true); }
        else if (it.id === 'chat') { const ta = document.querySelector('#view .th-foot textarea, #view textarea'); if (ta) { ta.value = (ta.value ? ta.value.replace(/\s*$/, ' ') : '') + '`' + path + '` '; ta.dispatchEvent(new Event('input', { bubbles: true })); ta.focus(); } }
      } });
    };
    if (P.targets && P.targets.list) go(); else loadTargets().then(go);
  }
  A['pn-open-with'] = (el) => openWith(el.dataset.target, el.dataset.path);
  A['pn-reveal-file'] = (el) => {
    const pf = P.pf;
    if (!pf || pf.nativeSourceId || pf.resolve === 'basename' || pf.path !== el.dataset.path) return;
    const owner = sessionOf(pf.sid);
    if (!owner || slash(owner.project).toLowerCase() !== slash(pf.project).toLowerCase()) { MH.toast('文件所属项目已变化，请从原消息重新打开'); return; }
    openWith('explorer', pf.path, false);
  };
  A['pn-open-menu'] = (el) => {
    const path = el.dataset.path || '';
    const go = () => MH.menu.open(el, { items: openMenuItems(path, false), width: 230, align: 'end', label: '打开方式', onSelect: (it) => openWith(it.id.slice(5), path) });
    if (P.targets && P.targets.list) go(); else loadTargets().then(go);
  };
  A['pn-pf-ctx'] = (el) => fileMenu(el, el.dataset.path);
  A['pn-pf-diff'] = (el) => { const p = el.dataset.path; P.pfDiff[p] = !P.pfDiff[p]; P.treePreviewSig = null; render(true); };
  A['pn-pf-mode'] = (el) => {
    const p = el.dataset.path;
    const mode = el.dataset.mode === 'source' ? 'source' : 'preview';
    P.pfDiff[p] = false;
    P.pfDiff['src:' + p] = mode === 'source';
    if (mode === 'preview' && P.pf && P.pf.line) P.pf.line = null;
    P.treePreviewSig = null;
    render(true);
  };
  A['pn-pf-device'] = (el) => {
    const dev = ['desktop', 'tablet', 'phone'].includes(el.dataset.device) ? el.dataset.device : 'desktop';
    P.pfDevice = dev;
    const stage = P.body && P.body.querySelector('.pv-stage.is-pf-html');
    if (stage) {
      stage.dataset.pfDevice = dev;
      P.body.querySelectorAll('[data-action="pn-pf-device"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.device === dev)));
    }
  };
  A['pn-md-img-zoom'] = (el) => {
    const img = el && (el.tagName === 'IMG' ? el : el.querySelector && el.querySelector('img.md-inline-img'));
    if (!img || typeof MH.modal !== 'function') return;
    const src = img.currentSrc || img.getAttribute('src') || '';
    if (!src) return;
    const alt = img.getAttribute('alt') || '';
    const relPath = (img.dataset && img.dataset.pnImgPath) || '';
    const title = (img.dataset && img.dataset.pnImgName) || alt || '图片预览';
    const dim = img.naturalWidth && img.naturalHeight ? img.naturalWidth + ' × ' + img.naturalHeight : '';
    const desc = [relPath, dim].filter(Boolean).join(' · ');
    MH.modal({
      className: 'pf-preview-modal pf-img-lightbox',
      width: 1180,
      title,
      desc,
      body: '<div class="pf-lightbox-stage"><img class="pf-lightbox-img" src="' + esc(src) + '" alt="' + esc(alt) + '"></div>' +
        (alt ? '<p class="pf-lightbox-cap">' + esc(alt) + '</p>' : ''),
      foot: '<button class="btn btn-primary" type="button" data-close>关闭</button>',
    });
  };
  A['pn-md-anchor'] = (el) => {
    const raw = (el && el.dataset && el.dataset.anchor) || '';
    if (!raw) return;
    const docRoot = el.closest && el.closest('.art-md');
    if (!docRoot) return;
    let target = raw;
    try { target = decodeURIComponent(raw); } catch (e) { /* keep raw */ }
    const norm = (s) => String(s || '').trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-').replace(/-+/g, '-');
    const want = norm(target);
    const headings = Array.from(docRoot.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    const match = headings.find((h) => norm(h.textContent) === want) || headings.find((h) => norm(h.textContent).includes(want));
    if (!match) return;
    const stage = docRoot.closest('.pv-stage');
    if (stage && typeof stage.getBoundingClientRect === 'function') {
      const sr = stage.getBoundingClientRect(), hr = match.getBoundingClientRect();
      stage.scrollTo({ top: Math.max(0, Math.round(hr.top - sr.top + stage.scrollTop - 16)), behavior: 'smooth' });
    } else {
      match.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  };
  A['pn-pf-expand'] = (el) => {
    const pf = P.pf, d = pf && pf.rec && pf.rec.d;
    if (!d || d.page || d.kind !== 'text' || typeof MH.modal !== 'function') return;
    const shown = d.path || pf.path;
    const kind = pfPreviewKindOf(shown, d.text);
    const title = (MH.basename && MH.basename(shown)) || shown;
    if (kind === 'html') {
      const docRec = pfHtmlDocRecord(pf, shown, d);
      const initial = docRec.loading
        ? '<div class="pf-html-loading" role="status"><span class="spinner spinner-sm"></span><span>正在内联页面相对资源…</span></div>'
        : '<iframe class="pf-html-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" data-pf-assets-ready="1" title="' + esc(title) + '" srcdoc="' + esc(docRec.html || pfHtmlSrcdoc(d.text)) + '"></iframe>';
      MH.modal({
        className: 'pf-preview-modal',
        width: 1220,
        title: title,
        desc: shown + ' · 沙箱交互预览',
        body: '<div class="pf-modal-html-wrap">' + initial + '</div>',
        foot: '<button class="btn btn-primary" type="button" data-close>关闭</button>',
        onMount(dlg) {
          if (!docRec.loading || !docRec.wait) return;
          docRec.wait.then((resolved) => {
            if (!dlg.isConnected) return;
            const wrap = dlg.querySelector('.pf-modal-html-wrap');
            if (!wrap) return;
            const iframe = document.createElement('iframe');
            iframe.className = 'pf-html-frame';
            iframe.setAttribute('sandbox', 'allow-scripts');
            iframe.setAttribute('referrerpolicy', 'no-referrer');
            iframe.setAttribute('data-pf-assets-ready', '1');
            iframe.title = title;
            iframe.srcdoc = (resolved && resolved.html) || pfHtmlSrcdoc(d.text);
            wrap.innerHTML = '';
            wrap.appendChild(iframe);
          });
        },
      });
    } else if (kind === 'svg') {
      const cleanSvg = MH.inlineVisuals && typeof MH.inlineVisuals.sanitizeSvg === 'function' ? MH.inlineVisuals.sanitizeSvg(d.text) : '';
      if (!cleanSvg) return;
      MH.modal({
        className: 'pf-preview-modal',
        width: 1040,
        title: title,
        desc: shown + ' · SVG 矢量预览',
        body: '<div class="pf-modal-svg-wrap">' + cleanSvg + '</div>',
        foot: '<button class="btn btn-primary" type="button" data-close>关闭</button>',
      });
    }
  };
  /** 面包屑：点目录回到文件树并展开定位到那一层 */
  A['pn-crumb'] = (el) => {
    if (P.pf && P.pf.nativeSourceId) { MH.toast('原生来源文件当前未提供目录浏览'); return; }
    const s = sessionOf(P.tree && P.tree.sid || P.sid); if (!s) return;
    const rec = treeRecord(s), path = el.dataset.path || '';
    let acc = '';
    path.split('/').filter(Boolean).forEach((p) => { acc = acc ? acc + '/' + p : p; if (!rec.expanded.has(acc)) { rec.expanded.add(acc); if (!rec.dirs[acc]) loadTreeDir(rec, acc, false); } });
    rec.focused = path; rec.pane = 'tree'; rec.version++; rec.treeVersion = (rec.treeVersion || 0) + 1;
    render(true);
    const row = P.body && Array.from(P.body.querySelectorAll('.pn-tree-row')).find((x) => x.dataset.path === path);
    if (row) { row.scrollIntoView({ block: 'nearest' }); row.focus({ preventScroll: true }); }
  };
  // 右键：右栏预览图片、文件树里的文件和面包屑上的文件名
  document.addEventListener('contextmenu', (e) => {
    const imgHost = e.target.closest && e.target.closest('.panel .pv-stage.is-image .art-img, .panel .pn-img');
    if (imgHost && MH.imageContextMenu && typeof MH.imageContextMenu.open === 'function') {
      const img = imgHost.tagName === 'IMG' ? imgHost : imgHost.querySelector('img');
      if (img) {
        const relPath = (img.dataset && img.dataset.pnImgPath) || (P.pf && P.pf.path) || '';
        const name = (img.dataset && img.dataset.pnImgName) || (relPath ? MH.basename(relPath) : '') || img.getAttribute('alt') || '图片';
        const s = P.pf && relPath && P.pf.path === relPath
          ? { ...sessionOf(P.pf.sid), project: P.pf.project }
          : sessionOf(P.tree && P.tree.sid || P.sid);
        const absPath = relPath && s && s.project
          ? String(s.project).replace(/[\\/]+$/, '') + '\\' + relPath.replace(/\//g, '\\')
          : relPath;
        const src = img.currentSrc || img.getAttribute('src') || '';
        MH.imageContextMenu.open(e, {
          source: img,
          src,
          name,
          filePath: absPath || relPath,
          allowAttach: true,
          showCopyKbd: false,
        });
        return;
      }
    }
    const t = e.target.closest && e.target.closest('.panel .pn-tree-row[data-kind="file"], .panel .pf-crumb.is-last');
    if (!t || !P.sid) return;
    e.preventDefault();
    fileMenu(t, t.dataset.path);
  });

  /* ---------- 子智能体：并行小组成员在右栏里看（只读），不再跳到成员页面 ---------- */
  function childMsgsSig(c) {
    const msgs = c && c.messages;
    if (!msgs || !msgs.length) return (c && c.rev || '') + ':0';
    let out = (c.rev || '') + ':' + msgs.length;
    const start = Math.max(0, msgs.length - 30);
    for (let i = start; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m) continue;
      const items = m.execution && m.execution.items;
      const lastIt = items && items.length ? items[items.length - 1] : null;
      const txt = m.text || '';
      out += '\x1f' + (m.id || '') + ':' + (m.role || '') + ':' + (m.status || '') + ':' + txt.length + ':' + (txt.length ? txt.slice(-24) : '') + ':' + (m.error || '') + ':' + (items ? items.length : 0) + ':' + (lastIt ? (lastIt.id || '') + ':' + (lastIt.status || '') : '');
    }
    return out;
  }
  function nativeChildSig(x) {
    if (!x) return '';
    const obs = x.observations || [];
    const last = obs.length ? obs[obs.length - 1] : null;
    return (x.id || '') + '\x1f' + (x.state || '') + '\x1f' + (x.rawStatus || '') + '\x1f' + (x.title || '') + '\x1f' + (x.role || '')
      + '\x1f' + (x.model || '') + '\x1f' + (x.message || '') + '\x1f' + (x.prompt ? x.prompt.length : 0)
      + '\x1f' + obs.length + '\x1f' + (last ? (last.tool || '') + ':' + (last.toolStatus || '') + ':' + (last.agentStatus || '') + ':' + (last.message || '') : '');
  }
  function agentsSig(s) {
    const g = agentsOf(s);
    const swSig = MH.swarm && typeof MH.swarm.sig === 'function' ? MH.swarm.sig(s.id) : '';
    const srcFilter = P.agentSourceFilter[s.id] || 'all';
    const prefix = s.id + ':';
    const expKeys = Object.keys(P.agentExpandMap).filter((k) => k.startsWith(prefix) && P.agentExpandMap[k]).sort().join(',');
    let out = String(g.kids.length) + '\x1d';
    for (let i = 0; i < g.kids.length; i++) {
      const c = g.kids[i];
      const st = M.sessionStatus(c);
      out += '\x1e' + (c.id || '') + '\x1f' + (c.title || '') + '\x1f' + (st && st.key || '') + ':' + (st && st.label || '') + '\x1f' + childMsgsSig(c);
    }
    out += '\x1d' + g.native.length;
    for (let i = 0; i < g.native.length; i++) out += '\x1e' + nativeChildSig(g.native[i]);
    return out + '\x1d' + (g.truncated ? '1' : '0') + '\x1d' + swSig + '\x1d' + srcFilter + '\x1d' + expKeys;
  }
  function agentSig(s,cid) {
    const c = cid && agentInPanel(s,cid);
    if (!c) return 'none|' + cid;
    const st = M.sessionStatus(c);
    const mo = c.managedOrigin;
    return cid + '\x1d' + (c.title || '') + '\x1d' + (st && st.key || '') + ':' + (st && st.label || '') + '\x1d'
      + (c._summary ? '1' : '0') + '\x1d' + (c.model || '') + ':' + (c.effort || '') + ':' + (c.executionMode || '')
      + '\x1d' + (mo ? (mo.role || '') + ':' + (mo.index ?? '') : '') + '\x1d' + childMsgsSig(c);
  }
  function stLabel(c) { const st = M.sessionStatus(c); return { key: st.key, label: st.label || st.key }; }
  function subagentRecency(entry) {
    if (entry.kind === 'kid') {
      const c = entry.item;
      const t = Date.parse(c.lastActivityAt || c.updatedAt || c.createdAt || '');
      return Number.isFinite(t) ? t : entry.idx;
    }
    const x = entry.item;
    const obs = Array.isArray(x.observations) ? x.observations : [];
    let best = -1;
    for (let i = 0; i < obs.length; i++) {
      const ord = Number(obs[i] && obs[i].observedOrder);
      if (Number.isFinite(ord) && ord > best) best = ord;
    }
    return best >= 0 ? best : entry.idx;
  }
  function renderSubagentRowHtml(s, entry) {
    if (entry.kind === 'kid') {
      const c = entry.item;
      const st = stLabel(c), last = M.lastAgent ? M.lastAgent(c) : null;
      const roleMap = { explore: '探索', verify: '核查', research: '调研', implement: '实现', worker: '执行' };
      const rawRole = c.managedOrigin && c.managedOrigin.role || null;
      const role = rawRole ? roleMap[rawRole] || rawRole : '';
      const modeText = c.executionMode && MH.modeLabel ? MH.modeLabel(c.executionMode) : '';
      const mdl = (last && (last.confirmedModel || last.model)) || c.model || '';
      const cleanTitle = String(c.title || MH.engineName(c.engine)).replace(/^子(?:代理|任务)\s*#?\d+\s*[:：·\-]\s*/, '') || MH.engineName(c.engine);
      const liveAct = last && st.key === 'running' && MH.msg && MH.msg.liveActivityText ? MH.msg.liveActivityText(last) : '';
      const sub = liveAct || (last && last.text ? String(last.text).replace(/\s+/g, ' ').slice(0, 90) : '');
      const meta = [entry.memberLabel, role, modeText, mdl, sub].filter(Boolean).join(' · ');
      const eng = normalizeSubEngine(c.engine || (s && s.engine));
      const tile = MH.tile(eng, 18, LIVE_SUB_STATES.has(st.key) ? 'is-running' : '');
      return '<li><button class="ag-row is-' + esc(st.key) + '" type="button" data-action="pn-agent" data-sid="' + esc(c.id) + '">' + tile +
        '<span class="ag-main"><span class="ag-title' + (st.key === 'running' ? ' shimmer' : '') + '">' + esc(cleanTitle) + '</span>' +
        (meta ? '<span class="ag-sub">' + esc(meta) + '</span>' : '') + '</span>' +
        '<span class="ag-status is-' + esc(st.key) + '">' + esc(st.label) + '</span>' +
        MH.icon('chevron-right', 'ag-go') + '</button></li>';
    }
    const x = entry.item;
    const eng = normalizeSubEngine(x.engine || x.source || (s && s.engine));
    const isLive = LIVE_SUB_STATES.has(x.state);
    const tile = MH.tile(eng, 18, isLive ? 'is-running' : '');
    const msgSnippet = x.message ? String(x.message).replace(/\s+/g, ' ').trim().slice(0, 84) : '';
    const subParts = [entry.memberLabel, x.model, msgSnippet || (MH.engineName(eng) + ' 原生子线程')].filter(Boolean);
    return '<li><button class="ag-row is-' + esc(x.state) + '" type="button" data-action="pn-native-agent" data-native="' + esc(x.id) + '" title="' + esc(x.nativeThreadId) + '">' + tile +
      '<span class="ag-main"><span class="ag-title' + (isLive ? ' shimmer' : '') + '">' + esc(x.title) + '</span>' +
      '<span class="ag-sub">' + esc(subParts.join(' · ')) + '</span></span>' +
      '<span class="ag-status is-' + esc(x.state) + '">' + esc(M.nativeAgentLabel(x.state)) + '</span>' +
      MH.icon('chevron-right', 'ag-go') + '</button></li>';
  }
  function agentsBody(s) {
    const sum = agentsSummary(s);
    const g = sum.g;
    if (!sum.total && !(sum.swarm && sum.swarm.available)) {
      const eng = M.sessionEngine ? M.sessionEngine(s) : (s && s.engine) || 'codex';
      const subCaps = M.subagentCapabilities ? M.subagentCapabilities(eng) : null;
      if (subCaps && subCaps.observable === false) {
        return emptyHtml('users', subCaps.emptyStateNote || '该运行时未提供子任务明细',
          esc(MH.engineName(eng) + ' 由原生运行时自行管理内部子代理，当前协议未向工作台提供子任务明细；根任务仍正常展示，不会将未观察到的内部活动推断为零个子代理。'));
      }
      return emptyHtml('users', '暂无可显示的子智能体', esc('成员派出的子智能体有执行记录后，会在这里显示进度。'));
    }
    let srcFilter = P.agentSourceFilter[s.id] || 'all';
    if (srcFilter !== 'all' && !sum.byEngine.has(srcFilter)) srcFilter = 'all';

    let h = '<div class="pl-dock ag-dock">';
    // Top-level per-agent source filter bar
    h += '<div class="ag-source-bar has-mh-glide" role="tablist" aria-label="按调用智能体筛选" data-glide="pill" data-glide-key="ag-source">' +
      '<button type="button" role="tab" aria-selected="' + (srcFilter === 'all') + '" class="ag-src-tab' + (srcFilter === 'all' ? ' is-on' : '') + '" data-action="pn-agent-source" data-source="all">' +
      '<span class="ag-src-name">全部</span>' +
      '<span class="ag-src-cnt tnum">' + sum.total + '</span>' +
      (sum.liveCount > 0 ? '<span class="ag-src-live-dot" aria-hidden="true"></span>' : '') +
      '</button>';
    for (let i = 0; i < sum.engines.length; i++) {
      const e = sum.engines[i];
      const on = srcFilter === e.engine;
      h += '<button type="button" role="tab" aria-selected="' + on + '" class="ag-src-tab' + (on ? ' is-on' : '') + '" data-action="pn-agent-source" data-source="' + esc(e.engine) + '">' +
        MH.tile(e.engine, 14) +
        '<span class="ag-src-name">' + esc(e.name) + '</span>' +
        '<span class="ag-src-cnt tnum">' + e.total + '</span>' +
        (e.live > 0 ? '<span class="ag-src-live-dot" aria-hidden="true"></span>' : '') +
        '</button>';
    }
    h += '</div><div class="ag-sections">';

    const visibleEngines = srcFilter === 'all' ? sum.engines : sum.engines.filter((e) => e.engine === srcFilter);
    const RECENT_SETTLED_LIMIT = 4;

    for (let ei = 0; ei < visibleEngines.length; ei++) {
      const b = visibleEngines[ei];
      const statusParts = [];
      if (b.live > 0) statusParts.push(b.live + ' 运行中');
      if (b.waiting > 0) statusParts.push(b.waiting + ' 等待中');
      if (b.failed > 0) statusParts.push(b.failed + ' 失败');
      statusParts.push('共 ' + b.total);
      if (b.live === 0 && b.waiting === 0 && b.failed === 0 && b.total > 0) statusParts.push('全部完成');
      const memberHint = b.memberLabels.size ? Array.from(b.memberLabels).slice(0, 2).join(' / ') : '';

      h += '<section class="ag-engine-sec" data-agent-engine="' + esc(b.engine) + '">' +
        '<header class="ag-engine-head">' +
        MH.tile(b.engine, 16, b.live > 0 ? 'is-running' : '') +
        '<h3 class="ag-engine-title">' + esc(b.name + ' 调用') + '</h3>' +
        (memberHint ? '<span class="ag-engine-member">' + esc(memberHint) + '</span>' : '') +
        '<span class="ag-engine-meta tnum">' + esc(statusParts.join(' · ')) + '</span>' +
        '</header>';

      if (b.hasSwarm && b.swarm && MH.swarm && typeof MH.swarm.boardHtml === 'function') {
        h += MH.swarm.boardHtml(s, b.swarm, { hideHeroOwner: false });
      }

      const entries = [];
      for (let i = 0; i < b.kids.length; i++) {
        const k = b.kids[i];
        entries.push({ kind: 'kid', item: k.item, state: k.state, memberLabel: k.memberLabel, idx: k.idx });
      }
      for (let i = 0; i < b.nonSwarmNative.length; i++) {
        const n = b.nonSwarmNative[i];
        entries.push({ kind: 'native', item: n.item, state: n.state, memberLabel: n.memberLabel, idx: b.kids.length + n.idx });
      }

      if (entries.length) {
        const priority = [];
        const settled = [];
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const st = entry.state;
          const rank = LIVE_SUB_STATES.has(st) ? 0 : (WAIT_SUB_STATES.has(st) || st === 'failed' || st === 'interrupted') ? 1 : 2;
          entry.rank = rank;
          entry.recency = subagentRecency(entry);
          if (rank < 2) priority.push(entry);
          else settled.push(entry);
        }
        priority.sort((a, z) => (a.rank - z.rank) || (z.recency - a.recency) || (z.idx - a.idx));
        settled.sort((a, z) => (z.recency - a.recency) || (z.idx - a.idx));

        const expKey = s.id + ':' + b.engine;
        const isExpanded = Boolean(P.agentExpandMap[expKey]);
        const baseSettled = settled.slice(0, RECENT_SETTLED_LIMIT);
        const olderSettled = settled.slice(RECENT_SETTLED_LIMIT);
        const hiddenCount = olderSettled.length;
        const baseRows = priority.concat(baseSettled);

        h += '<ol class="ag-list">' + baseRows.map((entry) => renderSubagentRowHtml(s, entry)).join('') + '</ol>';
        if (hiddenCount > 0) {
          if (isExpanded) {
            h += '<div class="ag-fold-wrap" data-ag-fold="' + esc(b.engine) + '"><ol class="ag-list ag-list-folded">' +
              olderSettled.map((entry) => renderSubagentRowHtml(s, entry)).join('') +
              '</ol></div>';
          }
          h += '<button type="button" class="ag-fold-btn' + (isExpanded ? ' is-open' : '') + '" data-action="pn-agent-expand" data-engine="' + esc(b.engine) + '" aria-expanded="' + isExpanded + '">' +
            MH.icon('chevron-down', 'ic-xs ag-fold-chev') +
            '<span>' + esc(isExpanded ? ('收起较早的 ' + hiddenCount + ' 个已完成子智能体') : ('展开更早的 ' + hiddenCount + ' 个已完成子智能体')) + '</span></button>';
        }
      }
      h += '</section>';
    }

    return h + '</div>' + (g.truncated ? '<p class="pn-note">当前仅显示部分协作记录</p>' : '') + '</div>';
  }
  function agentBody(s, cid) {
    const c = cid && agentInPanel(s,cid);
    if (!c) return emptyHtml('users', '找不到这位成员', esc('它可能已被删除，或还没有读到。'), '<button class="btn btn-plain btn-sm" type="button" data-action="pn-tab" data-tab="agents" data-doc="v:agents">' + MH.icon('users') + '全部子智能体</button>');
    if (c._summary && M.hydrateSession) M.hydrateSession(cid).catch(() => {});
    const st = stLabel(c);
    const roleMap = { explore: '探索', verify: '核查', research: '调研', implement: '实现', worker: '执行' };
    const rawRole = c.managedOrigin && c.managedOrigin.role || null;
    const role = rawRole ? roleMap[rawRole] || rawRole : '';
    const modeText = c.executionMode && MH.modeLabel ? MH.modeLabel(c.executionMode) : '';
    const mdl = c.model ? (c.model + (c.effort ? ' · ' + MH.effortLabel(c.effort) : '')) : '';
    const subMeta = [role, modeText, mdl, st.label].filter(Boolean).join(' · ');
    const cleanTitle = String(c.title || MH.engineName(c.engine)).replace(/^子(?:代理|任务)\s*#?\d+\s*[:：·\-]\s*/, '') || MH.engineName(c.engine);
    const glyph = MH.subagentGlyph ? MH.subagentGlyph(rawRole, c.managedOrigin?.index ?? 0) : MH.tile(c.engine, 20, st.key === 'running' ? 'is-running' : '');
    const msgs = (c.messages || []).slice(-30);
    let h = '<div class="ag-view"><header class="ag-head">' + glyph +
      '<span class="ag-main"><b>' + esc(cleanTitle) + '</b><span class="ag-sub">' + esc(subMeta) + '</span></span>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="pn-tab" data-doc="v:agents" data-tab="agents">列表</button>' +
      '<a class="btn btn-ghost btn-sm" href="#/task/' + esc(c.id) + '" data-tip="打开这位成员的完整页面">' + MH.icon('arrow-up-right') + '完整页面</a></header><div class="ag-msgs">';
    if (!msgs.length) h += '<div class="pl-idle">' + (c._summary ? '<span class="spinner spinner-sm"></span>正在读取子智能体对话记录…' : '这位成员还没有消息。') + '</div>';
    msgs.forEach((m) => {
      if (m.role === 'user') h += '<div class="ag-user">' + esc(String(m.text || '').slice(0, 2000)) + '</div>';
      else if (m.role === 'agent' && MH.msg && MH.msg.agentHtml) { try { h += '<div class="ag-agent">' + MH.msg.agentHtml(m, { session: c, ui: MH.msg.uiFor ? MH.msg.uiFor(c.id) : {}, quiet: true }) + '</div>'; } catch (e) { h += '<div class="ag-agent md">' + esc(m.text || '') + '</div>'; } }
    });
    return h + '</div></div>';
  }
  function nativeActKey(sid, id) { return String(sid || '') + '\0' + String(id || ''); }
  function nativeActRec(sid, id) {
    const k = nativeActKey(sid, id);
    return P.nativeActs[k] || (P.nativeActs[k] = { loading: false, data: null, error: '', sig: '', stamp: 0, showAll: false, timer: 0, loadedAt: 0 });
  }
  function nativeActSig(sid, id) {
    const rec = P.nativeActs[nativeActKey(sid, id)];
    if (!rec) return '0';
    return [rec.loading ? 1 : 0, rec.stamp, rec.showAll ? 1 : 0, rec.error ? 1 : 0].join(':');
  }
  function fmtNativeTok(v) {
    if (!Number.isSafeInteger(v) || v < 0) return '';
    return v >= 1000000 ? (v / 1000000).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + 'M'
      : v >= 1000 ? (v / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + 'k' : String(v);
  }
  function fmtStepClock(iso) {
    if (!iso) return '';
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    return new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function scheduleNativePoll(sid, id, child) {
    const rec = nativeActRec(sid, id);
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
    const live = !!(child && (child.state === 'running' || child.state === 'queued' || child.state === 'waiting'));
    if (!live || !visible() || P.sid !== sid || curTab() !== 'agent' || P.nativeAgent !== id) return;
    rec.timer = setTimeout(() => {
      rec.timer = 0;
      if (!visible() || P.sid !== sid || curTab() !== 'agent' || P.nativeAgent !== id) return;
      const curS = sessionOf(sid);
      const curChild = curS && resolveNativeAgent(curS, id);
      loadNativeActivity(sid, id, curChild, true);
    }, 2500);
  }
  function loadNativeActivity(sid, id, child, force) {
    if (!sid || !id || !child || !child.nativeThreadId || !MH.api || !MH.api.get) return;
    const rec = nativeActRec(sid, id);
    if (rec.loading) return;
    const live = !!(child && (child.state === 'running' || child.state === 'queued' || child.state === 'waiting'));
    if (!force && rec.loadedAt && (Date.now() - rec.loadedAt) < (live ? 2200 : 12000)) {
      if (live) scheduleNativePoll(sid, id, child);
      return;
    }
    rec.loading = true;
    if (!rec.data && P.sid === sid && curTab() === 'agent' && P.nativeAgent === id) render(false);
    MH.api.get('/api/sessions/' + enc(sid) + '/native-agents/' + enc(child.nativeThreadId) + '/activity').then((data) => {
      rec.loading = false;
      rec.loadedAt = Date.now();
      rec.error = '';
      const nextSig = JSON.stringify([data?.available, data?.updatedAt, data?.counts, data?.timeline?.length, data?.usage?.lastTotalTokens]);
      if (nextSig !== rec.sig || !rec.data) {
        rec.sig = nextSig;
        rec.data = data;
        rec.stamp++;
      }
      const curS = sessionOf(sid);
      const curChild = curS && resolveNativeAgent(curS, id);
      scheduleNativePoll(sid, id, curChild || child);
      if (visible() && P.sid === sid && curTab() === 'agent' && P.nativeAgent === id) render(false);
    }, (err) => {
      rec.loading = false;
      rec.loadedAt = Date.now();
      if (!rec.data) rec.error = (err && err.message) || '暂无法读取子智能体过程日志';
      rec.stamp++;
      if (visible() && P.sid === sid && curTab() === 'agent' && P.nativeAgent === id) render(false);
    });
  }
  function nativeStepHtml(step, idx) {
    const clock = fmtStepClock(step.timestamp);
    const key = esc(step.id || ('step-' + idx));
    if (step.kind === 'message' || step.kind === 'board') {
      const label = step.kind === 'board' ? (step.title || '蜂群留言板') : (step.isFinal ? '阶段结论' : '工作说明');
      return '<article class="ag-step-msg' + (step.isFinal ? ' is-final' : '') + (step.kind === 'board' ? ' is-board' : '') + '">' +
        '<header class="ag-step-msg-head"><span class="ag-step-tag">' + esc(label) + '</span>' +
        (clock ? '<span class="ag-step-time">' + esc(clock) + '</span>' : '') + '</header>' +
        '<div class="ag-step-msg-body">' + esc(step.text || '') + '</div></article>';
    }
    if (step.kind === 'thought') {
      const cleanBody = String(step.text || '').replace(/^\*\*(.+)\*\*$/s, '$1').trim();
      const hasMore = cleanBody && cleanBody !== String(step.title || '').trim();
      if (!hasMore) {
        return '<div class="ag-step is-thought is-leaf"><div class="ag-step-sum">' +
          '<span class="ag-step-badge is-thought">思考</span>' +
          '<span class="ag-step-title">' + esc(step.title || cleanBody || '思考步骤') + '</span>' +
          (clock ? '<span class="ag-step-time">' + esc(clock) + '</span>' : '') + '</div></div>';
      }
      return '<details class="ag-step is-thought" data-step-key="' + key + '">' +
        '<summary class="ag-step-sum"><span class="ag-step-badge is-thought">思考</span>' +
        '<span class="ag-step-title">' + esc(step.title || '思考步骤') + '</span>' +
        (clock ? '<span class="ag-step-time">' + esc(clock) + '</span>' : '') + '</summary>' +
        '<div class="ag-step-body"><p class="ag-step-text">' + esc(cleanBody) + '</p></div></details>';
    }
    const stCls = step.status === 'failed' ? ' is-fail' : '';
    const detail = (step.text ? '<pre class="ag-step-pre">' + esc(step.text) + '</pre>' : '') +
      (step.output ? '<div class="ag-step-out-label">输出</div><pre class="ag-step-pre is-out">' + esc(step.output) + '</pre>' : '');
    if (!detail) {
      return '<div class="ag-step is-tool is-leaf' + stCls + '"><div class="ag-step-sum">' +
        '<span class="ag-step-badge is-tool">' + esc(step.toolName || '工具') + '</span>' +
        '<span class="ag-step-title">' + esc(step.title || step.toolName || '工具调用') + '</span>' +
        (clock ? '<span class="ag-step-time">' + esc(clock) + '</span>' : '') + '</div></div>';
    }
    return '<details class="ag-step is-tool' + stCls + '" data-step-key="' + key + '">' +
      '<summary class="ag-step-sum"><span class="ag-step-badge is-tool">' + esc(step.toolName || '工具') + '</span>' +
      '<span class="ag-step-title">' + esc(step.title || step.toolName || '工具调用') + '</span>' +
      (clock ? '<span class="ag-step-time">' + esc(clock) + '</span>' : '') + '</summary>' +
      '<div class="ag-step-body">' + detail + '</div></details>';
  }
  function nativeAgentBody(s, id) {
    const child = resolveNativeAgent(s, id);
    if (!child) return emptyHtml('users', '原生协作记录不可用', esc('请返回子智能体列表，记录可能已清除或来源已变化。'));
    const rec = nativeActRec(s.id, id);
    const act = rec.data;
    const timeline = act && act.available && Array.isArray(act.timeline) ? act.timeline : [];
    const counts = act && act.counts ? act.counts : null;
    const usage = act && act.usage ? act.usage : null;
    const hasObsMsg = (child.observations || []).some((o) => o && o.message != null && String(o.message).trim());
    const obsHtml = (child.observations || []).map((observation) => {
      const agentSt = observation.agentStatus ? M.nativeAgentLabel(M.nativeAgentState(observation.agentStatus,child.source)) : '未提供状态';
      return '<li class="ag-native-item"><div class="ag-native-item-head">' +
        '<span class="ag-native-tool">' + esc(observation.tool || '原生协作工具') + '</span>' +
        '<span class="ag-native-pill">' + esc('工具：' + (observation.toolStatus || '未知')) + '</span>' +
        '<span class="ag-native-pill">' + esc('子代理：' + agentSt) + '</span></div>' +
        (observation.message != null && String(observation.message).trim() ? '<p class="ag-native-msg">' + esc(observation.message) + '</p>' : '') + '</li>';
    }).join('');
    const promptText = child.prompt || (act && act.prompt) || '';
    const modelText = child.model || (act && act.model) || '';
    const metaPills = [];
    if (counts) {
      if (counts.thoughts) metaPills.push(counts.thoughts + ' 段思考');
      if (counts.tools) metaPills.push(counts.tools + ' 次调用');
      if (counts.messages) metaPills.push(counts.messages + ' 条汇报');
    }
    if (usage && usage.lastTotalTokens != null) {
      const pct = usage.capacityTokens ? ' (' + Math.round(usage.lastTotalTokens * 100 / usage.capacityTokens) + '%)' : '';
      metaPills.push('上下文 ' + fmtNativeTok(usage.lastTotalTokens) + (usage.capacityTokens ? ' / ' + fmtNativeTok(usage.capacityTokens) + pct : ''));
    }
    if (usage && usage.cachedInputTokens != null && usage.cachedInputTokens > 0) {
      metaPills.push('缓存读 ' + fmtNativeTok(usage.cachedInputTokens));
    }
    const LIMIT = 30;
    const shownTimeline = rec.showAll || timeline.length <= LIMIT ? timeline : timeline.slice(-LIMIT);
    const hiddenCount = timeline.length - shownTimeline.length;
    let workHtml = '';
    if (timeline.length) {
      workHtml = '<section class="ag-native-sec ag-work-sec"><div class="ag-work-head"><h3>思考与干活过程</h3>' +
        '<span class="ag-work-meta">' + esc(act.truncated ? '已展示近期 ' + timeline.length + ' 步' : '共 ' + timeline.length + ' 步') + '</span></div>' +
        (hiddenCount > 0 ? '<button type="button" class="ag-work-more" data-action="pn-native-more">展开较早的 ' + hiddenCount + ' 步过程</button>' : '') +
        '<div class="ag-work-list">' + shownTimeline.map(nativeStepHtml).join('') + '</div></section>';
    } else if (rec.loading) {
      workHtml = '<section class="ag-native-sec ag-work-sec"><h3>思考与干活过程</h3><div class="ag-work-loading"><span class="spinner spinner-sm"></span>正在读取子智能体思考与调用记录…</div></section>';
    } else if (rec.error) {
      workHtml = '<section class="ag-native-sec ag-work-sec"><h3>思考与干活过程</h3><div class="pl-idle">' + esc(rec.error) + '</div></section>';
    } else if (act && !act.available) {
      workHtml = '<section class="ag-native-sec ag-work-sec"><h3>思考与干活过程</h3><div class="pl-idle">当前子智能体暂未生成可读取的本地过程日志，下方仅展示父任务收到的协作回执。</div></section>';
    }
    const receiptsSec = timeline.length && !hasObsMsg && obsHtml
      ? '<details class="ag-native-receipts" data-step-key="receipts"><summary>原生协作回执（' + (child.observations || []).length + '）</summary>' +
        '<ol class="ag-native-log">' + obsHtml + '</ol></details>'
      : '<section class="ag-native-sec"><h3>已收到的活动</h3>' +
        (obsHtml ? '<ol class="ag-native-log">' + obsHtml + '</ol>' : '<div class="pl-idle">暂未收到原生协作活动。</div>') + '</section>';
    const isLive = child.state === 'running';
    return '<div class="ag-view"><header class="ag-head">' + MH.tile(child.engine, 24, isLive ? 'is-running' : '') + '<span class="ag-main"><b>' + esc(child.title) + '</b><span class="ag-sub">' + esc(M.nativeAgentLabel(child.state)) + '</span></span>' +
      '<button type="button" class="icon-btn icon-btn-sm" data-action="pn-native-refresh" data-tip="刷新子智能体工作过程" aria-label="刷新子智能体工作过程"' + (rec.loading ? ' disabled' : '') + '>' + MH.icon('refresh') + '</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-action="pn-tab" data-doc="v:agents" data-tab="agents">全部子智能体</button></header>' +
      '<div class="ag-native-body">' +
      '<p class="pn-note">只读：展示子智能体本地思考、工具调用与汇报过程，以及父任务收到的原生协作摘要。这里不会向子线程发送消息。</p>' +
      '<section class="ag-native-card"><dl class="ag-native-kv">' +
      '<dt>子线程</dt><dd>' + esc(child.nativeThreadId) + '</dd>' +
      '<dt>父线程</dt><dd>' + esc(child.parentNativeId) + '</dd>' +
      (modelText ? '<dt>模型</dt><dd>' + esc(modelText) + '</dd>' : '') +
      '</dl>' +
      (metaPills.length ? '<div class="ag-native-stats">' + metaPills.map((t) => '<span class="ag-native-stat">' + esc(t) + '</span>').join('') + '</div>' : '') +
      '</section>' +
      (promptText ? '<section class="ag-native-sec"><h3>委派目标</h3><p class="ag-native-prompt">' + esc(promptText) + '</p></section>' : '') +
      workHtml +
      receiptsSec +
      '</div></div>';
  }
  A['pn-agent'] = (el) => { if (P.sid && el.dataset.sid) { P.enterDir = 1; open(P.sid, 'agent', { agent: el.dataset.sid }); } };
  A['pn-native-agent'] = (el) => { if (P.sid && el.dataset.native) { P.enterDir = 1; open(P.sid, 'agent', { nativeAgent: el.dataset.native }); } };
  A['pn-native-refresh'] = () => {
    if (!P.sid || !P.nativeAgent) return;
    const s = sessionOf(P.sid);
    loadNativeActivity(P.sid, P.nativeAgent, s && resolveNativeAgent(s, P.nativeAgent), true);
  };
  A['pn-swarm-refresh'] = () => {
    if (!P.sid || !MH.swarm || typeof MH.swarm.refresh !== 'function') return;
    MH.swarm.refresh(P.sid);
  };
  A['pn-agent-source'] = (el) => {
    if (!P.sid) return;
    const nextSource = (el && el.dataset && el.dataset.source) || 'all';
    const prevSource = P.agentSourceFilter[P.sid] || 'all';
    if (nextSource === prevSource) return;
    const bar = (el && el.closest && el.closest('.ag-source-bar')) || (P.body && P.body.querySelector('.ag-source-bar'));
    let dir = 0;
    if (bar) {
      const tabs = Array.from(bar.querySelectorAll('.ag-src-tab'));
      const pi = tabs.findIndex((b) => b.dataset.source === prevSource);
      const ni = tabs.findIndex((b) => b.dataset.source === nextSource);
      if (pi >= 0 && ni >= 0 && pi !== ni) dir = ni > pi ? 1 : -1;
      if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(bar);
    }
    P.agentSourceFilter[P.sid] = nextSource;
    render(true);
    if (P.body && MH.motion) {
      if (typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(P.body);
      const secs = P.body.querySelector('.ag-sections');
      if (secs && typeof MH.motion.swapPane === 'function') MH.motion.swapPane(secs, dir);
    }
  };
  A['pn-agent-expand'] = (el) => {
    if (!P.sid || !el || !el.dataset || !el.dataset.engine) return;
    const eng = el.dataset.engine;
    const key = P.sid + ':' + eng;
    const wasOpen = Boolean(P.agentExpandMap[key]);
    if (wasOpen) {
      const wrap = P.body && P.body.querySelector('.ag-fold-wrap[data-ag-fold="' + CSS.escape(eng) + '"]');
      if (wrap && MH.motion && typeof MH.motion.toggleSlide === 'function') {
        el.classList.remove('is-open');
        el.setAttribute('aria-expanded', 'false');
        MH.motion.toggleSlide(wrap, true, {
          duration: 195,
          onDone: () => {
            P.agentExpandMap[key] = false;
            render(true);
          },
        });
        return;
      }
      P.agentExpandMap[key] = false;
      render(true);
      return;
    }
    P.agentExpandMap[key] = true;
    render(true);
    if (P.body && MH.motion) {
      const wrap = P.body.querySelector('.ag-fold-wrap[data-ag-fold="' + CSS.escape(eng) + '"]');
      if (wrap && typeof MH.motion.toggleSlide === 'function') MH.motion.toggleSlide(wrap, false, { duration: 245 });
      const btnIc = P.body.querySelector('.ag-fold-btn[data-engine="' + CSS.escape(eng) + '"] .ag-fold-chev');
      if (btnIc && typeof MH.motion.turn === 'function') MH.motion.turn(btnIc, 0, 180);
    }
  };
  A['pn-native-more'] = () => {
    if (!P.sid || !P.nativeAgent) return;
    const rec = nativeActRec(P.sid, P.nativeAgent);
    rec.showAll = true;
    rec.stamp++;
    render(true);
  };
  function toggleMessage(ownerSessionId, key, openState) {
    if (curTab() !== 'agent' || P.agent !== ownerSessionId || !MH.msg || !MH.msg.uiFor) return false;
    MH.msg.uiFor(ownerSessionId)[key] = !!openState;
    P.bsig = ''; render(true); return true;
  }
  /* ---------- 浏览器页签 ---------- */
  function normUrl(u) { u = String(u || '').trim(); if (!u) return ''; if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) u = (/^(localhost|127\.|\d+\.\d+\.)/.test(u) ? 'http://' : 'https://') + u; return /^https?:/i.test(u) ? u : ''; }
  const browserRecord = sid => P.br[sid] || (P.br[sid] = { data: null, error: '', busy: false, controlBusy: false, pending: false, toolsOpen: false, elementsOpen: false, frameRev: 0, lastCursor: null, lastRippleAt: 0, lastRippleKey: '', actionLog: [], lastActionKey: '', stamp: 0 });
  const browserPickMap = () => P.brPick || (P.brPick = Object.create(null));
  const followingBrowser = new Map();
  function memberPage(s, member, space) {
    const lanes = s.groupLanes || {};
    if (lanes[member.id]) return lanes[member.id];
    if (s.groupParentMemberId) return s.groupParentMemberId === member.id && s.engine === member.engine ? s.id : null;
    return space?.mode === 'mention' && !Object.keys(lanes).length && s.memberId === member.id &&
      s.engine === member.engine && (s.nativeIds?.[s.engine] || s.nativeId) ? s.id : null;
  }
  function groupBrowserMembers(parent = P.sid) {
    if (!parent) return [];
    const s = sessionOf(parent);
    if (!s) return [];
    const lanes = s.groupLanes || {};
    const laneKeys = Object.keys(lanes);
    if (!s.spaceId && !laneKeys.length) return [];
    const sp = s.spaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(s.spaceId) : null;
    const rawMembers = (sp && Array.isArray(sp.members) && sp.members.length)
      ? sp.members
      : laneKeys.map((id) => ({ id, name: id, engine: sessionOf(lanes[id])?.engine || s.engine || '' }));
    if (rawMembers.length < 2) return [];
    return rawMembers.map((m) => {
      const laneSid = memberPage(s, m, sp);
      const rec = laneSid && P.br ? P.br[laneSid] : null;
      const data = rec && rec.data;
      const hintLive = Boolean(rec && rec.liveHint && !data?.aiStopped && Date.now() - Number(rec.liveHint.at || 0) < 15000);
      const active = Boolean((data && data.aiActive && !data.aiStopped) || hintLive);
      const open = Boolean(data && data.enabled && data.url);
      const host = open ? browserHostOf(data.url) : '';
      const statusText = active ? '操作中' : (open ? (host || '已打开') : (laneSid ? '未打开网页' : '未建立会话'));
      const engine = m.engine || (laneSid && sessionOf(laneSid)?.engine) || s.engine || '';
      return {
        id: m.id,
        name: m.name || m.id,
        engine,
        laneSid,
        active,
        open,
        host,
        statusText
      };
    });
  }
  function isSiblingBrowserLane(parent, sid) {
    if (!parent || !sid) return false;
    return groupBrowserMembers(parent).some((m) => m.laneSid === sid);
  }
  function groupBrowserMembersSig(parent, activeSid) {
    const list = groupBrowserMembers(parent);
    if (!list.length) return '';
    const picked = browserPickMap()[parent] || '';
    const followed = followingBrowser.get(parent) || '';
    return picked + ':' + followed + ':' + (activeSid || '') + ':' + list.map((m) => m.id + '~' + (m.engine || '') + '~' + (m.laneSid || '') + '~' + (m.active ? 1 : 0) + '~' + (m.open ? m.host || 1 : 0)).join(',');
  }
  const siblingProbeStamp = new Map();
  function probeSiblingMemberBrowsers(parent, activeSid) {
    const list = groupBrowserMembers(parent);
    if (!list.length) return;
    const now = Date.now();
    list.forEach((m) => {
      if (!m.laneSid || m.laneSid === parent || m.laneSid === activeSid) return;
      const rec = browserRecord(m.laneSid);
      if (rec.pending) return;
      const last = siblingProbeStamp.get(m.laneSid) || 0;
      const laneSession = sessionOf(m.laneSid);
      const interval = (rec.data?.aiActive || laneSession?.busy) ? 3000 : 12000;
      if (last && now - last < interval) return;
      siblingProbeStamp.set(m.laneSid, now);
      loadBrowser(m.laneSid, !rec.data || Boolean(rec.data.aiActive || laneSession?.busy));
    });
  }
  function recordAiAction(rec, data) {
    if (!rec) return;
    if (!Array.isArray(rec.actionLog)) rec.actionLog = [];
    if (!data || data.aiStopped || data.status === 'closed') {
      rec.actionLog.length = 0;
      rec.lastActionKey = '';
      return;
    }
    if (!data.aiActive) return;
    const a = data.aiAction && typeof data.aiAction === 'object' ? data.aiAction : null;
    const op = a && a.op ? String(a.op) : (data.status === 'loading' ? 'navigate' : '');
    let label = '';
    if (op === 'navigate' && data.url) label = '打开 ' + (browserHostOf(data.url) || '网页');
    else if (a && a.actionLabel) label = String(a.actionLabel);
    else if (op) label = browserActionLabel({ op });
    else if (data.status === 'loading') label = '加载网页';
    if (!label) return;
    const key = op + '|' + label + '|' + (a && a.at ? a.at : '') + '|' + (a && Number.isFinite(a.x) ? Math.round(a.x) + ',' + Math.round(a.y) : '');
    if (key === rec.lastActionKey) return;
    rec.lastActionKey = key;
    const last = rec.actionLog[rec.actionLog.length - 1];
    if (last && last.op === op && last.label === label) {
      last.at = (a && a.at) || Date.now();
      if (a && Number.isFinite(a.x)) { last.x = Math.round(a.x); last.y = Math.round(a.y); }
    } else {
      rec.actionLog.push({
        op,
        label,
        at: (a && a.at) || Date.now(),
        x: a && Number.isFinite(a.x) ? Math.round(a.x) : null,
        y: a && Number.isFinite(a.y) ? Math.round(a.y) : null
      });
      if (rec.actionLog.length > 5) rec.actionLog.splice(0, rec.actionLog.length - 5);
    }
  }
  function fallbackBrowserControl(parent) {
    if (!parent) return null;
    const isSecondaryPane = !!(MH.split && typeof MH.split.paneOf === 'function' && MH.split.paneOf('#/task/' + parent) > 0);
    if (!isSecondaryPane) return null;
    const s = sessionOf(parent);
    if (!s) return null;
    const lanes = s.groupLanes || {};
    const hasLanes = Object.keys(lanes).length > 0;
    if (!s.spaceId && !hasLanes) return null;
    if (s.groupTargetMode === 'all') {
      return { engine: null, reason: '请先在输入框选择一位成员，查看该成员的浏览器', sessionId: null, memberName: '', selected: false, generation: null };
    }
    const sp = s.spaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(s.spaceId) : null;
    let memberId = s.memberId || null;
    if (!memberId && sp && Array.isArray(sp.members) && sp.members.length === 1) memberId = sp.members[0].id;
    if (!memberId) {
      const laneKeys = Object.keys(lanes);
      if (laneKeys.length === 1) memberId = laneKeys[0];
    }
    if (!memberId) {
      return { engine: null, reason: '请先在输入框选择一位成员，查看该成员的浏览器', sessionId: null, memberName: '', selected: false, generation: null };
    }
    const member = sp && Array.isArray(sp.members) ? sp.members.find((m) => m.id === memberId) : null;
    const engine = (member && member.engine) || s.engine || null;
    const laneSid = memberPage(s, { id: memberId, engine }, sp);
    const memberName = (member && member.name) || '';
    const reason = !laneSid ? '请先给该成员发送一条消息，建立成员会话后再打开浏览器' : '';
    return { engine, reason, sessionId: laneSid || null, memberName, selected: false, generation: null };
  }
  function resolveBrowserControl(parent = P.sid) {
    if (!parent) return null;
    const local = MH.composer && typeof MH.composer.browserControl === 'function' ? MH.composer.browserControl(parent) : null;
    const remote = !local && MH.split && typeof MH.split.remoteBrowserControl === 'function' ? MH.split.remoteBrowserControl(parent) : null;
    const base = local || remote || fallbackBrowserControl(parent);
    const pickId = browserPickMap()[parent], followSid = followingBrowser.get(parent);
    if (pickId || followSid) {
      const m = groupBrowserMembers(parent).find(item => pickId ? item.id === pickId : item.laneSid === followSid);
      if (m) {
        if (base && m.laneSid && base.sessionId === m.laneSid) return base;
        if (!m.laneSid) {
          return { engine: m.engine, reason: '请先给 ' + m.name + ' 发送一条消息，建立成员会话后再打开浏览器', sessionId: null, memberName: m.name, selected: false, generation: null, panelPicked: true, memberId: m.id };
        }
        return { engine: m.engine, reason: '', sessionId: m.laneSid, memberName: m.name, selected: false, generation: null, panelPicked: true, memberId: m.id };
      }
      delete browserPickMap()[parent];
      followingBrowser.delete(parent);
    }
    return base;
  }
  // The tab belongs to its parent, while operations belong to the displayed member.
  function browserSessionId(parent = P.sid, control = resolveBrowserControl(parent)) {
    if (control) return control.sessionId;
    const session = sessionOf(parent);
    return session?.spaceId || Object.keys(session?.groupLanes || {}).length ? null : parent;
  }
  function browserUrl(sid) { return '/api/sessions/' + enc(sid) + '/browser'; }
  const nativeBrowserApi = () => (typeof window !== 'undefined' && window.mhDesktop && typeof window.mhDesktop.browserLayout === 'function' ? window.mhDesktop : null);
  let lastNativeBox = null, nativeLayoutRaf = 0, nativeSlotRo = null, nativeSlotEl = null, nativeHostBound = false, browserRefreshTimers = new Map();
  let frameStageRo = null, frameStageEl = null, pendingViewport = null;
  function syncFrameViewport(stageEl) {
    const el = stageEl || (P.body && P.body.querySelector && P.body.querySelector('.br-stage.is-frame'));
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    const owner = el.closest && el.closest('.br');
    const sid = owner && owner.dataset && owner.dataset.browserSid;
    if (!sid || sid !== browserSessionId() || !visible() || curTab() !== 'browser') return;
    const rec = browserRecord(sid), data = rec && rec.data;
    if (!data || !data.enabled || !data.url || (data.nativeView === true && !!nativeBrowserApi())) return;
    if ((data.viewport || 'desktop') === 'mobile' || rec.elementsOpen || (typeof document !== 'undefined' && document.querySelector && document.querySelector('[data-browser-input]'))) return;
    const rect = el.getBoundingClientRect();
    const width = Math.max(360, Math.min(1920, Math.round(rect.width)));
    const height = Math.max(320, Math.min(1600, Math.round(rect.height)));
    if (rect.width < 120 || rect.height < 120) return;
    // Activity updates repaint the same stage repeatedly. Restart the debounce
    // only for a new size or page, or an active stream can starve the resize.
    const generation = data.generation;
    if (pendingViewport && pendingViewport.sid === sid && pendingViewport.generation === generation &&
        pendingViewport.width === width && pendingViewport.height === height) return;
    if (pendingViewport) {
      clearTimeout(pendingViewport.timer);
      pendingViewport = null;
    }
    const prev = rec.syncedViewport;
    if (prev && prev.generation === data.generation && Math.abs(prev.width - width) < 24 && Math.abs(prev.height - height) < 24) return;
    if (typeof setTimeout !== 'function') return;
    const measure = pendingViewport = { sid, generation, width, height };
    measure.timer = setTimeout(() => {
      if (pendingViewport !== measure) return;
      pendingViewport = null;
      if (!visible() || curTab() !== 'browser' || browserSessionId() !== sid) return;
      const curRec = browserRecord(sid), curData = curRec && curRec.data;
      if (!curData || curData.generation !== generation || !curData.enabled || !curData.url ||
          (curData.viewport || 'desktop') === 'mobile' || curRec.busy || curRec.pending || curRec.elementsOpen) return;
      if (typeof document !== 'undefined' && document.querySelector && document.querySelector('[data-browser-input]')) return;
      // Avoid resizing the viewport mid-pointer/screenshot sequence while AI relies on CSS pixel coordinates.
      const aiOp = curData.aiAction && curData.aiAction.op;
      if (curData.aiActive && (curRec.syncedViewport?.generation === generation || ['screenshot', 'clickAt', 'hoverAt', 'dragAt', 'click', 'type', 'drag'].includes(aiOp))) return;
      const prevVp = curRec.syncedViewport;
      curRec.syncedViewport = { generation: curData.generation, width, height };
      Promise.resolve(browserAction(sid, 'viewport', { mode: 'desktop', width, height }, true, curData.generation))
        .then((res) => { if (!res && curRec.syncedViewport?.generation === generation && curRec.syncedViewport.width === width && curRec.syncedViewport.height === height) curRec.syncedViewport = prevVp; });
    }, 240);
  }
  function observeFrameViewport() {
    if (typeof ResizeObserver !== 'function') return;
    const stage = P.body && P.body.querySelector && P.body.querySelector('.br-stage.is-frame');
    if (stage === frameStageEl) { if (stage) syncFrameViewport(stage); return; }
    if (frameStageRo) { try { frameStageRo.disconnect(); } catch (_) {} }
    frameStageEl = stage || null;
    if (!stage) return;
    frameStageRo = new ResizeObserver(() => syncFrameViewport(stage));
    frameStageRo.observe(stage);
    syncFrameViewport(stage);
  }
  function nativeBrowserOccluded() {
    if (typeof document === 'undefined') return false;
    if (document.hidden) return true;
    if (MH.menu && typeof MH.menu.isOpen === 'function' && MH.menu.isOpen()) return true;
    if (typeof document.querySelector !== 'function') return false;
    if (document.querySelector('.app.is-resizing, body.is-col-resizing')) return true;
    return !!document.querySelector(
      '.modal-back:not(.is-leaving):not(.is-out), .modal-layer:not([hidden]), .modal-backdrop, .modal:not([hidden]):not(.is-leaving), ' +
      '.palette-layer:not(.is-leaving):not(.is-out), .pal-backdrop, .imga-overlay, ' +
      '.ws-peek:not([hidden]):not(.is-leaving):not(.is-out), ' +
      '#notify-pop:not([hidden]):not(.is-leaving):not(.is-out), ' +
      '.menu:not(.is-leaving), .mention-pop, .slash-pop, .ctx-menu'
    );
  }
  function hideNativeBrowser(force) {
    const api = nativeBrowserApi();
    if (!api) return;
    if (!force && !lastNativeBox) return;
    lastNativeBox = null;
    try { api.browserLayout({ visible: false }); } catch (_) {}
  }
  function syncNativeBrowserLayout() {
    nativeLayoutRaf = 0;
    const api = nativeBrowserApi();
    if (!api) return;
    if (!visible() || curTab() !== 'browser' || nativeBrowserOccluded()) { hideNativeBrowser(); return; }
    const slot = P.body && P.body.querySelector && P.body.querySelector('.br-native-slot[data-native-browser-slot="true"]');
    if (!slot || typeof slot.getBoundingClientRect !== 'function') { hideNativeBrowser(); return; }
    const sessionId = slot.dataset && slot.dataset.browserSid;
    const generation = slot.dataset && slot.dataset.generation;
    const rect = slot.getBoundingClientRect();
    const x = Math.round(rect.left), y = Math.round(rect.top), width = Math.round(rect.width), height = Math.round(rect.height);
    if (!sessionId || !generation || width < 16 || height < 16) { hideNativeBrowser(); return; }
    const rec = P.br && P.br[sessionId];
    const aiActive = Boolean(rec && rec.data && rec.data.aiActive && !rec.data.aiStopped);
    if (lastNativeBox && lastNativeBox.visible && lastNativeBox.sessionId === sessionId && lastNativeBox.generation === generation
      && lastNativeBox.x === x && lastNativeBox.y === y && lastNativeBox.width === width && lastNativeBox.height === height
      && Boolean(lastNativeBox.aiActive) === aiActive) return;
    const box = { sessionId, generation, x, y, width, height, visible: true, ...(aiActive ? { aiActive: true } : {}) };
    lastNativeBox = box;
    try { api.browserLayout(box); } catch (_) {}
  }
  function scheduleNativeBrowserLayout() {
    if (!nativeBrowserApi()) return;
    if (typeof requestAnimationFrame !== 'function') { syncNativeBrowserLayout(); return; }
    if (nativeLayoutRaf) return;
    nativeLayoutRaf = requestAnimationFrame(syncNativeBrowserLayout);
  }
  function observeNativeBrowserSlot() {
    if (!nativeBrowserApi() || typeof ResizeObserver !== 'function') return;
    const slot = P.body && P.body.querySelector && P.body.querySelector('.br-native-slot[data-native-browser-slot="true"]');
    if (slot === nativeSlotEl) return;
    if (nativeSlotRo) { try { nativeSlotRo.disconnect(); } catch (_) {} }
    nativeSlotEl = slot || null;
    if (!slot) return;
    nativeSlotRo = new ResizeObserver(() => scheduleNativeBrowserLayout());
    nativeSlotRo.observe(slot);
  }
  function scheduleBrowserRefresh(sid) {
    if (!sid || typeof setTimeout !== 'function') return;
    if (browserRefreshTimers.has(sid)) return;
    browserRefreshTimers.set(sid, setTimeout(() => {
      browserRefreshTimers.delete(sid);
      if (visible() && curTab() === 'browser' && (browserSessionId() === sid || isSiblingBrowserLane(P.sid, sid))) loadBrowser(sid, true);
    }, 80));
  }
  function bindNativeBrowserHost() {
    if (nativeHostBound) return;
    const api = nativeBrowserApi();
    if (!api) return;
    nativeHostBound = true;
    if (typeof api.onBrowserState === 'function') {
      api.onBrowserState((ev) => {
        if (!ev || !ev.sessionId) return;
        const rec = browserRecord(ev.sessionId);
        if (ev.stopRequested) {
          if (ev.generation && rec.data?.generation === ev.generation)
            void browserAction(ev.sessionId, 'stopAI', {}, false, ev.generation, undefined, true);
          return;
        }
        if (rec.data && ev.generation === rec.data.generation) {
          const patch = {};
          if (Array.isArray(ev.tabs)) patch.tabs = ev.tabs;
          if (ev.activeTabId != null) patch.activeTabId = ev.activeTabId;
          if (typeof ev.url === 'string') patch.url = ev.url;
          if (typeof ev.title === 'string') patch.title = ev.title;
          if (typeof ev.status === 'string') patch.status = ev.status;
          if (ev.action && !rec.data.aiStopped) { patch.aiActive = true; patch.aiAction = { ...ev.action, at: ev.action.at || Date.now() }; }
          if (Object.keys(patch).length) {
            rec.data = { ...rec.data, ...patch };
            recordAiAction(rec, rec.data);
            if (visible() && (browserSessionId() === ev.sessionId || isSiblingBrowserLane(P.sid, ev.sessionId))) render(false);
          }
        }
        if (ev.action && !rec.data?.aiStopped && (!rec.data?.generation || rec.data.generation === ev.generation) &&
            typeof followBrowserAction === 'function') {
          followBrowserAction(taskId(), ev.sessionId, ev.generation);
        }
        scheduleBrowserRefresh(ev.sessionId);
      });
    }
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) hideNativeBrowser();
        else scheduleNativeBrowserLayout();
      });
    }
    if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body) {
      const mo = new MutationObserver(() => {
        if (visible() && curTab() === 'browser') scheduleNativeBrowserLayout();
      });
      mo.observe(document.body, { childList: true, subtree: false });
      const appBody = typeof document.querySelector === 'function' ? document.querySelector('.app > .body') : null;
      if (appBody) mo.observe(appBody, { childList: true, subtree: false });
      const a = document.getElementById('app');
      if (a) mo.observe(a, { attributes: true, attributeFilter: ['class', 'data-panel', 'data-panel-mode'] });
    }
  }
  async function loadBrowser(sid, force) {
    if (!sid) return;
    const rec = browserRecord(sid);
    if (rec.pending || (!force && (rec.data || rec.error))) return;
    rec.pending = true;
    const previous = rec.data;
    const selected = resolveBrowserControl(P.sid);
    try {
      const next = await MH.api.get(browserUrl(sid));
      // A Stop, Resume or new page can finish while a status read is in flight.
      if (previous !== rec.data && (rec.data?.generation !== next.generation ||
          rec.data?.revision >= next.revision)) return;
      const curAct = rec.data && rec.data.aiAction;
      const nextAct = next && next.aiAction;
      const hintStale = Boolean(curAct && curAct.pendingCoords && Number.isFinite(curAct.hintRevision) && Number(next.revision || 0) < curAct.hintRevision);
      const keepNewerAction = Boolean(
        rec.data && rec.data.generation === next.generation && next.aiActive && !next.aiStopped && curAct &&
        (hintStale || (!curAct.pendingCoords && (!nextAct || Number(curAct.at || 0) > Number(nextAct.at || 0))))
      );
      rec.data = keepNewerAction ? { ...next, aiAction: curAct } : next;
      rec.liveHint = null;
      rec.error = '';
      recordAiAction(rec, rec.data);
      if (selected?.sessionId === sid && selected.generation && rec.data.sessionId === sid && rec.data.generation &&
          (rec.data.status === 'closed' || rec.data.generation !== selected.generation))
        MH.emit('browser:closed', { sessionId: sid, state: rec.data, retiredGeneration: selected.generation });
    }
    catch (err) { rec.error = err.message || '无法读取受管浏览器状态'; }
    finally { rec.pending = false; if (curTab() === 'browser' && (browserSessionId() === sid || isSiblingBrowserLane(P.sid, sid))) render(false); }
  }
  async function browserAction(sid, op, args, quiet, expectedGeneration, expectedDocument, nativeStop = false) {
    if (!sid || (sid !== browserSessionId() && !(nativeStop && op === 'stopAI' && expectedGeneration &&
        P.br[sid]?.data?.generation === expectedGeneration))) return;
    const rec = browserRecord(sid);
    const isAiControl = op === 'stopAI' || op === 'resumeAI';
    if (isAiControl) {
      if (rec.controlBusy) return;
      rec.controlBusy = true;
      if (op === 'stopAI' && rec.data) {
        rec.data = { ...rec.data, aiActive: false, aiStopped: true, aiAction: null };
        rec.liveHint = null;
        render(browserSessionId() === sid);
      }
    } else {
      if (rec.busy) return;
      rec.busy = true;
      rec.error = '';
      if (!quiet) render(true);
    }
    try {
      const result = await MH.api.post(browserUrl(sid) + '/action', {
        op,
        args: args || {},
        ...(expectedDocument ? { expectedDocument } : {}),
        ...((expectedGeneration || (rec.data && rec.data.generation && (!['navigate', 'enable', 'newTab'].includes(op) || rec.data.enabled))) ? { expectedGeneration: expectedGeneration || rec.data.generation } : {})
      });
      if (rec.data?.generation === result.state.generation && rec.data?.revision > result.state.revision) return result;
      rec.data = result.state;
      if (op === 'navigate' || op === 'switchTab' || op === 'newTab') rec.urlDraft = null;
      if (op === 'close' || op === 'clearProfile') {
        hideNativeBrowser();
        MH.emit('browser:closed', { sessionId: sid, state: result.state });
      }
      return result;
    }
    catch (err) {
      const failure = err.message || '浏览器操作失败，结果待核对';
      await loadBrowser(sid, true);
      rec.error = failure;
    }
    finally {
      if (isAiControl) rec.controlBusy = false;
      else rec.busy = false;
      rec.stamp++;
      if (!isAiControl && op !== 'snapshot') rec.frameRev = (rec.frameRev || 0) + 1;
      if (curTab() === 'browser' && (browserSessionId() === sid || isSiblingBrowserLane(P.sid, sid))) render(browserSessionId() === sid);
    }
  }
  function navTo(u, sid) {
    if (!sid || sid !== browserSessionId()) return;
    const url = normUrl(u); if (!url) { MH.toast('请输入 HTTP(S) 网页地址'); return; }
    browserRecord(sid).urlDraft = String(u);
    if (document.activeElement && document.activeElement.matches && document.activeElement.matches('.br-url')) document.activeElement.blur();
    return browserAction(sid, 'navigate', { url });
  }
  function browserHostOf(url) {
    if (!url) return '';
    try { return new URL(url).hostname.replace(/^www\./i, ''); } catch (_) { return ''; }
  }
  function browserActionLabel(action) {
    if (!action || typeof action !== 'object') return '正在操作页面';
    if (action.actionLabel) return String(action.actionLabel);
    const map = {
      navigate: '打开网页', back: '后退', forward: '前进', reload: '刷新网页',
      snapshot: '读取页面', screenshot: '截取画面', pick: '选取元素', viewport: '调整视口',
      click: '点击元素', clickAt: '点击页面', type: '填写内容', press: '按键操作',
      hover: '悬停元素', hoverAt: '悬停查看', drag: '拖动元素', dragAt: '拖动操作',
      select: '选择选项', wait: '等待页面', scroll: '滚动页面',
      tabs: '查看标签页', newTab: '新建标签页', switchTab: '切换标签页', closeTab: '关闭标签页'
    };
    return map[action.op] || '正在操作页面';
  }
  function browserConnection(data, control) {
    const caps = data.capabilities || {};
    if (caps.turnAccess && !caps.modelConfigured) return '本轮已允许智能体操作此页面';
    if (caps.mcp === false && caps.turnAccess === false) return '不支持常驻 MCP，可在对话中按轮申请使用';
    if (caps.mcp === false || control?.engine === 'pi') return '当前引擎没有 MCP 工具，仅可手动查看';
    if (caps.modelConnected) return '工具连接活跃（最近 15 秒心跳）';
    if (caps.modelConfigured) return '工具已配置，连接未确认';
    if (caps.mcp !== true) return '等待确认 MCP 状态';
    if (!control) return '请在本对话输入框的插件/MCP 菜单中选择「彗心浏览器」';
    if (control.panelPicked && typeof control.enable !== 'function') {
      const pinned = Boolean(P.sid && browserPickMap()[P.sid]);
      return (pinned ? '已固定查看 ' : '正在跟随查看 ') + (control.memberName || '该成员') + ' 的独立浏览器（不影响输入框发信对象）';
    }
    if (control.reason) return control.reason;
    if (data.engine !== control.engine) return '浏览器与当前智能体不匹配，请先核对对话';
    if (data.status === 'disconnected' || data.status === 'closing') return '请重新打开页面后再连接';
    if (control.selected && data.enabled && control.generation === data.generation) return '已选中彗心浏览器，下次发送普通消息时生效';
    return '';
  }
  function browserNativeTabs(sid) {
    if (!sid || !nativeBrowserApi()) return null;
    const control = resolveBrowserControl(sid);
    const brSid = browserSessionId(sid, control);
    if (!brSid) return null;
    const rec = P.br && P.br[brSid];
    const data = rec && rec.data;
    if (!data || data.nativeView !== true || !data.enabled || !Array.isArray(data.tabs) || !data.tabs.length) return null;
    return { brSid, rec, data, tabs: data.tabs, activeId: data.activeTabId || data.tabs[0].id };
  }
  function shouldShowConnectionBar(sid, data, rec, control, connection) {
    if (!data || !data.enabled || !data.url) return true;
    if (data.status !== 'ready' && data.status !== 'loading') return true;
    if (rec && rec.toolsOpen) return true;
    const isFull = sessionOf(sid)?.executionMode === 'full';
    if (!connection && !isFull) return true;
    if (connection && connection !== '本轮已允许智能体操作此页面' && connection !== '工具连接活跃（最近 15 秒心跳）') return true;
    return false;
  }
  function browserEngineOf(sid, data, control) {
    const raw = (data && data.engine) || (control && control.engine) || (sid && sessionOf(sid)?.engine) || '';
    const id = String(raw || '').trim();
    if (id) return id;
    const name = String((control && control.memberName) || '').toLowerCase();
    if (name.includes('antigravity') || name.includes('反重力')) return 'antigravity';
    if (name.includes('codex')) return 'codex';
    return '';
  }
  function browserBrandGlyphHtml(engine) {
    const id = String(engine || '').trim();
    if (!id) return '';
    if (typeof MH.glyph === 'function') return '<span class="br-brand-glyph" data-agent="' + esc(id) + '" aria-hidden="true">' + MH.glyph(id) + '</span>';
    if (typeof MH.tile === 'function') return MH.tile(id, 16);
    return '';
  }
  function browserBrandTileHtml(engine, size) {
    const id = String(engine || '').trim();
    if (!id) return '';
    if (typeof MH.tile === 'function') return MH.tile(id, size || 16);
    if (typeof MH.glyph === 'function') return '<span class="tile tile-' + (size || 16) + '" data-agent="' + esc(id) + '" aria-hidden="true">' + MH.glyph(id) + '</span>';
    return '';
  }
  function browserHudText(data) {
    if (!data || !data.aiActive) return '';
    const a = data.aiAction && typeof data.aiAction === 'object' ? data.aiAction : {};
    if (a.actionLabel) return String(a.actionLabel);
    if (a.op === 'navigate' && data.url) return '打开 ' + (browserHostOf(data.url) || data.url);
    return browserActionLabel(a);
  }
  function browserHudHtml(sid, data, control) {
    if (!data || !data.aiActive || data.aiStopped) return '';
    const engine = browserEngineOf(sid, data, control);
    const glyph = browserBrandGlyphHtml(engine);
    const lead = glyph
      ? '<span class="br-ai-hud-ic" aria-hidden="true">' + glyph + '<span class="br-ai-hud-pulse"></span></span>'
      : '<span class="br-ai-hud-glyph" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
    return '<div class="br-ai-hud" data-br-hud="1" data-engine="' + esc(engine) + '" aria-hidden="true">' +
      lead +
      '<span class="br-ai-hud-text">' + esc(browserHudText(data)) + '</span>' +
    '</div>';
  }
  function browserAiPillHtml(sid, data, rec, control) {
    if (!data || !data.aiActive || data.aiStopped) return '';
    const engine = browserEngineOf(sid, data, control);
    const who = (control && control.memberName) ? control.memberName : (engine && typeof MH.engineName === 'function' ? MH.engineName(engine) : 'AI');
    const act = browserHudText(data);
    const log = rec && Array.isArray(rec.actionLog) ? rec.actionLog : [];
    const trail = log.length > 1 ? log.slice(-3).map((x) => x.label).join(' → ') : '';
    const tip = who + ' · ' + act + (trail ? '\n' + trail : '');
    const glyph = browserBrandGlyphHtml(engine);
    return '<div class="br-ai-pill" data-br-live="1" data-engine="' + esc(engine) + '" role="status" title="' + esc(tip) + '" aria-label="' + esc(who + ' ' + act) + '">' +
      '<span class="br-ai-pill-ic" aria-hidden="true">' +
        (glyph || '<span class="br-ai-pill-dot"></span>') +
      '</span>' +
      '<span class="br-ai-pill-text">' + esc(act) + '</span>' +
    '</div>';
  }
  function browserMembersBarHtml(parent, activeSid, control) {
    const list = groupBrowserMembers(parent);
    if (list.length < 2) return '';
    const manualPick = browserPickMap()[parent] || null;
    const pickedId = manualPick || (control && control.memberId) || null;
    const activeCount = list.filter((m) => m.active || m.open).length;
    return '<div class="br-members' + (manualPick ? ' is-pinned' : '') + '" role="region" aria-label="成员独立浏览器">' +
      '<span class="br-members-lbl" title="每位成员拥有各自独立的浏览器窗口与页面，点击成员可固定查看">' +
        '成员浏览器' + (activeCount ? ' <b>' + activeCount + '/' + list.length + '</b>' : '') +
      '</span>' +
      '<div class="br-members-pills has-mh-glide" role="tablist" aria-label="切换查看成员浏览器" data-glide="pill" data-glide-key="br-members">' +
        list.map((m) => {
          const on = Boolean((activeSid && m.laneSid === activeSid) || (!activeSid && pickedId && m.id === pickedId));
          const pinned = Boolean(manualPick && manualPick === m.id);
          const dotCls = m.active ? ' is-ai' : m.open ? ' is-ok' : '';
          const iconHtml = browserBrandTileHtml(m.engine, 16);
          const tip = m.name + ' 的独立浏览器 · ' + (m.open ? m.host + ' · ' : '') + m.statusText + (pinned ? '（已固定查看）' : '（点击固定查看）');
          return '<button class="br-mem-pill' + (on ? ' is-on' : '') + (pinned ? ' is-pinned' : '') + (m.active ? ' is-live' : m.open ? ' is-open' : '') + '" type="button" role="tab" aria-selected="' + on + '" data-action="pn-br-member" data-member-id="' + esc(m.id) + '" data-engine="' + esc(m.engine || '') + '" title="' + esc(tip) + '">' +
            '<span class="br-mem-ic' + (iconHtml ? ' has-tile' : '') + '" aria-hidden="true">' +
              iconHtml +
              '<span class="br-mem-dot' + dotCls + '" aria-hidden="true"></span>' +
            '</span>' +
            '<span class="br-mem-name">' + esc(m.name) + '</span>' +
            '<span class="br-mem-meta">' + esc(m.statusText) + '</span>' +
          '</button>';
        }).join('') +
      '</div>' +
      (manualPick ? '<button type="button" class="br-mem-follow" data-action="pn-br-follow" title="取消固定，恢复跟随当前操作或输入框选中的成员">' + MH.icon('refresh', 'ic-xs') + '<span>跟随操作</span></button>' : '') +
    '</div>';
  }
  function browserAiStopHtml(data, controlBusy) {
    if (!data || !data.enabled || !data.aiActive) return '';
    return '<div class="br-ai-stop-float" role="region" aria-label="AI 浏览器控制">' +
      '<button class="br-ai-stop-btn" type="button" data-action="pn-br-stop-ai" aria-label="停止 AI 操作"' + (controlBusy ? ' disabled' : '') + '>' +
        '<span class="br-ai-stop-sq" aria-hidden="true"></span><span>停止</span></button></div>';
  }
  function browserFrameSrc(sid, data, rec) {
    return browserUrl(sid) + '/frame?generation=' + enc(data.generation || '') + '&rev=' + enc(String(Number(data.revision || 0) + Number(rec.frameRev || 0)));
  }
  function browserCursorViewport(rec, stageEl) {
    const img = stageEl && stageEl.querySelector ? stageEl.querySelector('.br-managed-frame') : null;
    if (img && img.naturalWidth > 100 && img.naturalHeight > 100) {
      return { width: img.naturalWidth, height: img.naturalHeight };
    }
    if (rec && rec.syncedViewport && rec.syncedViewport.width > 100 && rec.syncedViewport.height > 100) {
      return { width: rec.syncedViewport.width, height: rec.syncedViewport.height };
    }
    if (stageEl && typeof stageEl.getBoundingClientRect === 'function') {
      const r = stageEl.getBoundingClientRect();
      if (r && r.width > 100 && r.height > 100) return { width: r.width, height: r.height };
    }
    return { width: 1024, height: 720 };
  }
  function browserCursorState(sid, data, rec, control, stageEl) {
    if (!data || !data.aiActive || data.aiStopped) return null;
    const a = data.aiAction && typeof data.aiAction === 'object' ? data.aiAction : {};
    const hasRealPt = Number.isFinite(a.x) && Number.isFinite(a.y);
    let x, y;
    if (hasRealPt) {
      const vpW = Number(a.viewportWidth || a.vw || (a.viewport && a.viewport.width) || 0);
      const vpH = Number(a.viewportHeight || a.vh || (a.viewport && a.viewport.height) || 0);
      const rectLooksPx = Boolean(a.rect && (Number(a.rect.x) > 100 || Number(a.rect.y) > 100 || Number(a.rect.width) > 100 || Number(a.rect.height) > 100));
      if (vpW > 0 && vpH > 0) {
        x = (a.x / vpW) * 100;
        y = (a.y / vpH) * 100;
      } else if (a.x > 100 || a.y > 100 || rectLooksPx) {
        const vp = browserCursorViewport(rec, stageEl);
        x = (a.x / vp.width) * 100;
        y = (a.y / vp.height) * 100;
      } else {
        x = a.x;
        y = a.y;
      }
      x = Math.max(2, Math.min(98, Math.round(x * 10) / 10));
      y = Math.max(2, Math.min(98, Math.round(y * 10) / 10));
    } else {
      x = rec.lastCursor ? rec.lastCursor.x : 54;
      y = rec.lastCursor ? rec.lastCursor.y : 42;
    }
    rec.lastCursor = { x, y };
    const op = String(a.op || '');
    const label = a.actionLabel ? String(a.actionLabel) : browserActionLabel(a);
    const engine = browserEngineOf(sid, data, control);
    const pointerOp = ['click', 'clickAt', 'type', 'drag', 'dragAt', 'select'].includes(op);
    const pendingPt = Boolean(a.pendingCoords && rec.lastCursor);
    return { x, y, op, label, engine, pointerOp, at: Number(a.at || 0), hasRealPt, pendingPt };
  }
  function browserCursorLeadHtml(engine) {
    const glyph = browserBrandGlyphHtml(engine);
    return glyph
      ? '<span class="br-ai-cursor-ic" aria-hidden="true">' + glyph + '</span>'
      : '<span class="br-ai-cursor-dot" aria-hidden="true"></span>';
  }
  function browserCursorHtml(cursor) {
    if (!cursor) return '';
    const flip = cursor.x > 64;
    const lift = cursor.y > 78;
    const targeted = Boolean(cursor.hasRealPt || cursor.pendingPt);
    return '<div class="br-ai-cursor' + (targeted ? ' is-targeted' : ' is-idle-hover') + (flip ? ' is-flip' : '') + (lift ? ' is-lift' : '') + '" data-engine="' + esc(cursor.engine || '') + '" style="left:' + cursor.x + '%;top:' + cursor.y + '%" aria-hidden="true">' +
      '<span class="br-ai-cursor-reticle"></span>' +
      '<svg class="br-ai-cursor-svg" width="21" height="23" viewBox="0 0 21 23" fill="none"><path d="M2.6 1.9L17.8 12.6L10.8 13.6L14 19.9L10.9 21.3L7.7 15L2.6 19.2V1.9Z" fill="#181a1f" stroke="#ffffff" stroke-width="1.85" stroke-linejoin="round"/></svg>' +
      '<span class="br-ai-cursor-pill">' + browserCursorLeadHtml(cursor.engine) + '<span class="br-ai-cursor-label">' + esc(cursor.label) + '</span></span>' +
    '</div>';
  }
  function syncManagedFrameImg(imgEl, nextSrc) {
    if (!imgEl || !nextSrc) return;
    if (imgEl.dataset.pendingSrc === nextSrc || imgEl.dataset.loadedSrc === nextSrc) return;
    imgEl.dataset.pendingSrc = nextSrc;
    if (typeof Image !== 'function') { imgEl.src = nextSrc; imgEl.dataset.loadedSrc = nextSrc; return; }
    const pre = new Image();
    pre.onload = () => {
      if (imgEl.isConnected && imgEl.dataset.pendingSrc === nextSrc) {
        imgEl.src = nextSrc;
        imgEl.dataset.loadedSrc = nextSrc;
      }
    };
    pre.onerror = () => {
      if (imgEl.dataset.pendingSrc === nextSrc) imgEl.dataset.pendingSrc = imgEl.dataset.loadedSrc || '';
    };
    pre.src = nextSrc;
  }
  function tryPatchBrowserDom(control = resolveBrowserControl(P.sid)) {
    if (!P.body || typeof P.body.querySelector !== 'function' || P.body.className !== 'pn-body is-browser') return false;
    const sid = browserSessionId(P.sid, control);
    if (!sid) return false;
    const br = P.body.querySelector(':scope > .br');
    if (!br || br.dataset.browserSid !== sid) return false;
    const rec = browserRecord(sid), data = rec.data || {}, url = data.url || '';
    const native = data.nativeView === true && !!nativeBrowserApi();
    if (br.classList.contains('is-native') !== native) return false;
    const wantStage = Boolean(data.enabled && url);
    const stage = br.querySelector('.br-stage');
    if (Boolean(stage) !== wantStage) return false;
    const wantTools = Boolean(data.enabled && url && MH.panelWorkspace && rec.toolsOpen);
    if (Boolean(br.querySelector('.pw-br-tools')) !== wantTools) return false;
    if (wantTools) return false;
    const elsBox = br.querySelector('.br-elements');
    if (elsBox && elsBox.hidden === Boolean(rec.elementsOpen)) return false;
    if (Boolean(rec.elementsOpen)) return false;
    const wantErr = Boolean(rec.error || data.error);
    if (Boolean(br.querySelector('.br-note[role="alert"]')) !== wantErr) return false;
    const wantDraftNote = Boolean(rec.urlDraft != null && rec.urlDraft !== url && url);
    if (Boolean(br.querySelector('.br-draft-note')) !== wantDraftNote) return false;
    const connection = browserConnection(data, control);
    const wantConn = shouldShowConnectionBar(sid, data, rec, control, connection);
    const connEl = br.querySelector('.br-connection');
    if (Boolean(connEl) !== wantConn) return false;
    const hasConnBtn = Boolean(br.querySelector('[data-action="pn-br-connect"]'));
    if (wantConn && hasConnBtn !== !connection) return false;
    if (!wantStage && Boolean(br.querySelector('.br-start.is-loading')) !== Boolean(data.enabled && !url && (data.status === 'loading' || data.aiActive))) return false;

    const picking = !!rec.pick && rec.pick.generation === data.generation && rec.pick.documentId === data.documentId;
    const isLoading = data.status === 'loading';
    const busyStr = rec.busy ? '1' : '0';
    if (br.dataset.busy !== busyStr) {
      br.dataset.busy = busyStr;
      br.querySelectorAll('.br-nav button').forEach((btn) => { btn.disabled = !url || Boolean(rec.busy); });
      br.querySelectorAll('.br-bar-acts button:not(.br-end-btn)').forEach((btn) => { btn.disabled = Boolean(rec.busy); });
      const endBtn = br.querySelector('.br-end-btn');
      if (endBtn) endBtn.disabled = (!data.enabled && data.status !== 'failed') || Boolean(rec.busy);
    }
    br.classList.toggle('is-picking', picking);
    br.classList.toggle('is-ai-active', Boolean(data.aiActive));
    br.classList.toggle('is-loading', isLoading);
    br.dataset.generation = data.generation || '';
    br.dataset.document = data.documentId || '';

    // Patch URL input & inline loading indicators without disrupting active typing
    const urlInput = br.querySelector('.br-url');
    if (urlInput && document.activeElement !== urlInput && rec.urlDraft == null && urlInput.value !== url) urlInput.value = url;
    const prog = br.querySelector('.br-progress');
    if (prog) prog.classList.toggle('is-loading', isLoading);
    const spin = br.querySelector('.br-url-spin');
    if (spin) spin.hidden = !isLoading;

    // Patch profile icon button state & tooltip in native mode
    const labels = { closed: '页面已关闭', closing: '正在关闭页面', idle: '尚未导航', loading: '正在加载', ready: '页面可用', failed: '操作失败', disconnected: '页面连接已断开' };
    const statusDotCls = data.aiActive ? ' is-ai' : data.status === 'ready' ? ' is-ok' : data.status === 'loading' ? ' is-busy' : data.status === 'failed' ? ' is-err' : '';
    const statusSummary = (control?.memberName ? control.memberName + ' · ' : '') +
      (labels[data.status] || (rec.pending ? '读取状态中' : '状态未确认')) + ' · ' +
      (connection || (sessionOf(sid)?.executionMode === 'full' ? '完全访问已开启，智能体可直接浏览' : data.capabilities?.turnAccess === false ? '可直接让智能体浏览，按轮授权' : '可为下次发送选用浏览器 MCP'));
    const profBtn = br.querySelector('[data-action="pn-br-profile-menu"]');
    if (profBtn) {
      profBtn.classList.toggle('is-private', Boolean(data.privateMode));
      profBtn.dataset.tip = (data.privateMode ? '临时无痕模式' : '独立登录档案') + ' · 点击切换或新建标签';
      const pDot = profBtn.querySelector('.br-prof-dot');
      if (pDot) pDot.className = 'br-prof-dot' + statusDotCls;
    }

    // Patch status dot & connection text when visible
    const connText = br.querySelector('.br-conn-text');
    if (connText) {
      connText.innerHTML = '<span class="br-status-dot' + statusDotCls + '" aria-hidden="true"></span>' + esc(statusSummary);
    }

    // Patch Stop-takeover banner in-place
    const wantStopped = Boolean(data.enabled && data.aiStopped && !data.aiActive);
    let stoppedEl = br.querySelector('.br-ai-stopped');
    if (wantStopped && !stoppedEl) {
      const anchor = br.querySelector('.br-connection') || br.querySelector('.br-bar');
      if (anchor) anchor.insertAdjacentHTML('afterend', '<div class="br-ai-stopped" role="status"><span>已停止 AI 操作，当前网页已为你保留，可直接操作</span><button class="btn btn-secondary btn-sm" type="button" data-action="pn-br-resume-ai"' + (rec.controlBusy ? ' disabled' : '') + '>继续交给 AI</button></div>');
    } else if (!wantStopped && stoppedEl) {
      stoppedEl.remove();
    } else if (wantStopped && stoppedEl) {
      const resumeBtn = stoppedEl.querySelector('[data-action="pn-br-resume-ai"]');
      if (resumeBtn) resumeBtn.disabled = Boolean(rec.controlBusy);
    }

    // Patch member browser switcher in-place (team chats with >= 2 members)
    const membersList = groupBrowserMembers(P.sid);
    const membersHost = br.querySelector('.br-members');
    if ((membersList.length >= 2) !== Boolean(membersHost)) return false;
    if (membersHost && membersList.length >= 2) {
      const nextMembersHtml = browserMembersBarHtml(P.sid, sid, control);
      const wrap = document.createElement('div');
      wrap.innerHTML = nextMembersHtml;
      const nextEl = wrap.firstElementChild;
      if (nextEl) {
        membersHost.classList.toggle('is-pinned', nextEl.classList.contains('is-pinned'));
        if (membersHost.innerHTML !== nextEl.innerHTML) membersHost.innerHTML = nextEl.innerHTML;
      }
    }

    // Patch compact inline AI status pill inside .br-bar (zero top horizontal banner; always visible above native WebContentsView!)
    const wantBarPill = Boolean(data.aiActive && !data.aiStopped && (native || !url));
    const barEl = br.querySelector('.br-bar');
    const pillEl = barEl ? barEl.querySelector('.br-ai-pill') : null;
    if (wantBarPill && barEl) {
      const nextHtml = browserAiPillHtml(sid, data, rec, control);
      if (!pillEl) {
        const actsEl = barEl.querySelector('.br-bar-acts');
        if (actsEl) actsEl.insertAdjacentHTML('beforebegin', nextHtml);
      } else {
        const tmp = document.createElement('div');
        tmp.innerHTML = nextHtml;
        const fresh = tmp.firstElementChild;
        if (fresh) {
          if (pillEl.getAttribute('title') !== fresh.getAttribute('title')) pillEl.setAttribute('title', fresh.getAttribute('title') || '');
          if (pillEl.getAttribute('aria-label') !== fresh.getAttribute('aria-label')) pillEl.setAttribute('aria-label', fresh.getAttribute('aria-label') || '');
          if (pillEl.dataset.engine !== fresh.dataset.engine) pillEl.dataset.engine = fresh.dataset.engine || '';
          if (pillEl.innerHTML !== fresh.innerHTML) pillEl.innerHTML = fresh.innerHTML;
        }
      }
    } else if (pillEl) {
      pillEl.remove();
    }

    // Patch stage live aura, double-buffered screenshot, compact floating HUD & smoothly gliding AI cursor
    if (stage) {
      stage.classList.toggle('is-ai-live', Boolean(data.aiActive));
      if (!native) {
        const img = stage.querySelector('.br-managed-frame');
        if (img) syncManagedFrameImg(img, browserFrameSrc(sid, data, rec));
        let hudEl = stage.querySelector('.br-ai-hud');
        if (data.aiActive && !data.aiStopped) {
          const hudTxt = browserHudText(data);
          const hudEng = browserEngineOf(sid, data, control);
          if (!hudEl || hudEl.dataset.engine !== hudEng) {
            if (hudEl) hudEl.remove();
            stage.insertAdjacentHTML('beforeend', browserHudHtml(sid, data, control));
          } else {
            const t = hudEl.querySelector('.br-ai-hud-text');
            if (t && t.textContent !== hudTxt) t.textContent = hudTxt;
          }
        } else if (hudEl) {
          hudEl.remove();
        }
        const cursorHost = stage.querySelector('.br-frame-wrap') || stage;
        const cursor = browserCursorState(sid, data, rec, control, cursorHost);
        let curEl = cursorHost.querySelector('.br-ai-cursor');
        if (cursor) {
          if (!curEl) {
            cursorHost.insertAdjacentHTML('beforeend', browserCursorHtml(cursor));
            curEl = cursorHost.querySelector('.br-ai-cursor');
          } else {
            curEl.style.left = cursor.x + '%';
            curEl.style.top = cursor.y + '%';
            const targeted = Boolean(cursor.hasRealPt || cursor.pendingPt);
            curEl.classList.toggle('is-targeted', targeted);
            curEl.classList.toggle('is-idle-hover', !targeted);
            curEl.classList.toggle('is-flip', cursor.x > 64);
            curEl.classList.toggle('is-lift', cursor.y > 78);
            if (curEl.dataset.engine !== (cursor.engine || '')) {
              curEl.dataset.engine = cursor.engine || '';
              const pill = curEl.querySelector('.br-ai-cursor-pill');
              if (pill) pill.innerHTML = browserCursorLeadHtml(cursor.engine) + '<span class="br-ai-cursor-label">' + esc(cursor.label) + '</span>';
            } else {
              const pillTxt = curEl.querySelector('.br-ai-cursor-label') || curEl.querySelector('.br-ai-cursor-pill > span:last-child');
              if (pillTxt && pillTxt.textContent !== cursor.label) pillTxt.textContent = cursor.label;
            }
          }
          const rippleKey = cursor.op + '|' + cursor.x + '|' + cursor.y + '|' + (cursor.at || '');
          const shouldRipple = cursor.pointerOp && cursor.hasRealPt && rippleKey !== rec.lastRippleKey && (cursor.at ? cursor.at !== rec.lastRippleAt : true);
          if (shouldRipple && !(MH.motion && MH.motion.reduced && MH.motion.reduced())) {
            rec.lastRippleKey = rippleKey;
            if (cursor.at) rec.lastRippleAt = cursor.at;
            if (curEl) {
              curEl.classList.remove('is-press');
              void curEl.offsetWidth;
              curEl.classList.add('is-press');
              if (typeof setTimeout === 'function') setTimeout(() => curEl && curEl.classList.remove('is-press'), 340);
            }
            const tap = document.createElement('span');
            tap.className = 'br-ai-tap';
            tap.style.left = cursor.x + '%';
            tap.style.top = cursor.y + '%';
            const ripple = document.createElement('span');
            ripple.className = 'br-ai-ripple';
            ripple.style.left = cursor.x + '%';
            ripple.style.top = cursor.y + '%';
            const outer = document.createElement('span');
            outer.className = 'br-ai-ripple is-outer';
            outer.style.left = cursor.x + '%';
            outer.style.top = cursor.y + '%';
            cursorHost.appendChild(outer);
            cursorHost.appendChild(ripple);
            cursorHost.appendChild(tap);
            if (typeof setTimeout === 'function') setTimeout(() => { tap.remove(); ripple.remove(); outer.remove(); }, 760);
          }
        } else if (curEl) {
          curEl.remove();
        }
      }
    }

    // Patch floating bottom-center Stop pill directly inside stage/start container (zero bottom bar, zero viewport resize!)
    const wantStop = Boolean(data.enabled && data.aiActive);
    const stopHost = stage || br.querySelector('.pn-empty');
    let stopWrap = br.querySelector('.br-ai-stop-float');
    if (wantStop) {
      if (!stopWrap && stopHost) {
        stopHost.insertAdjacentHTML('beforeend', browserAiStopHtml(data, rec.controlBusy));
      } else if (stopWrap) {
        const stopBtn = stopWrap.querySelector('.br-ai-stop-btn');
        if (stopBtn) stopBtn.disabled = Boolean(rec.controlBusy);
      }
    } else if (stopWrap) {
      stopWrap.remove();
    }
    return true;
  }
  function browserBody(control = resolveBrowserControl(P.sid)) {
    const sid = browserSessionId(P.sid, control);
    const membersBar = browserMembersBarHtml(P.sid, sid, control);
    if (!sid) return (membersBar ? '<div class="br is-empty-members">' + membersBar : '') +
      '<div class="pn-empty mh-empty is-compact"><span class="pn-empty-ic mh-empty-ic">' + MH.icon('globe') + '</span><b class="mh-empty-title">成员浏览器</b><span class="mh-empty-desc" role="status">' +
      esc(control?.reason || '请先选择一位成员') + '</span></div>' + (membersBar ? '</div>' : '');
    const rec = browserRecord(sid), data = rec.data || {}, url = data.url || '';
    recordAiAction(rec, data);
    // A web client can share the desktop backend but cannot mount an Electron view.
    const native = data.nativeView === true && !!nativeBrowserApi();
    const connection = browserConnection(data, control), snapshot = data.snapshot || {}, elements = snapshot.elements || [];
    const disabled = rec.busy ? ' disabled' : '';
    const labels = { closed: '页面已关闭', closing: '正在关闭页面', idle: '尚未导航', loading: '正在加载', ready: '页面可用', failed: '操作失败', disconnected: '页面连接已断开' };
    const picking = !!rec.pick && rec.pick.generation === data.generation && rec.pick.documentId === data.documentId;
    const isHttps = /^https:\/\//i.test(url);
    const isLoading = data.status === 'loading';
    const toolsVisible = data.enabled && url && MH.panelWorkspace && !!rec.toolsOpen;
    const cursor = !native ? browserCursorState(sid, data, rec, control) : null;
    const frameSrc = data.enabled && url && !native ? browserFrameSrc(sid, data, rec) : '';
    const statusDotCls = data.aiActive ? ' is-ai' : data.status === 'ready' ? ' is-ok' : data.status === 'loading' ? ' is-busy' : data.status === 'failed' ? ' is-err' : '';
    const statusSummary = (control?.memberName ? control.memberName + ' · ' : '') +
      (labels[data.status] || (rec.pending ? '读取状态中' : '状态未确认')) + ' · ' +
      (connection || (sessionOf(sid)?.executionMode === 'full' ? '完全访问已开启，智能体可直接浏览' : data.capabilities?.turnAccess === false ? '可直接让智能体浏览，按轮授权' : '可为下次发送选用浏览器 MCP'));
    const showConn = shouldShowConnectionBar(sid, data, rec, control, connection);
    const loadingFresh = data.enabled && !url && (isLoading || data.aiActive);
    const startHtml = loadingFresh
      ? '<div class="pn-empty mh-empty is-compact br-start is-loading"><span class="pn-empty-ic mh-empty-ic"><span class="spinner" aria-hidden="true"></span></span>' +
          '<b class="mh-empty-title">正在打开网页…</b>' +
          '<span class="mh-empty-desc">页面加载完成后会自动按右栏比例铺满显示。</span>' + browserAiStopHtml(data, rec.controlBusy) + '</div>'
      : native
      ? '<div class="pn-empty mh-empty is-compact br-start"><span class="pn-empty-ic mh-empty-ic">' + MH.icon('globe') + '</span>' +
          '<b class="mh-empty-title">彗心原生浏览器</b>' +
          '<span class="mh-empty-desc">' + (data.privateMode ? '当前为临时无痕模式，关闭后自动清除登录数据。' : data.isolatedProfile ? '当前为本成员独立隔离档案，仅当前项目/团队成员独立持久化登录态。' : '全局共享持久化档案，所有对话与团队共享同一份 Cookie 和登录态，一次登录全处通用，避免重复认证风控。') + '</span>' +
          '<div class="br-start-acts mh-empty-actions">' +
            '<button class="btn btn-secondary btn-sm" type="button" data-action="pn-br-open-mode" data-private="' + (data.privateMode ? 'false' : 'true') + '"' + (data.enabled ? ' data-tip="关闭当前浏览器后可切换登录模式"' : '') + disabled + '>' +
              MH.icon(data.privateMode ? 'shield-check' : 'lock', 'ic-xs') + (data.privateMode ? '切换为全局共享档案' : '改用临时无痕模式') +
            '</button>' +
          '</div>' + browserAiStopHtml(data, rec.controlBusy) + '</div>'
      : '<div class="pn-empty mh-empty is-compact br-start"><span class="pn-empty-ic mh-empty-ic">' + MH.icon('globe') + '</span><b class="mh-empty-title">打开对话的受管页面</b><span class="mh-empty-desc">页面与模型工具共享，使用独立临时登录环境。</span>' + browserAiStopHtml(data, rec.controlBusy) + '</div>';
    const stageHtml = data.enabled && url
      ? (native
        ? '<div class="br-stage is-native' + (data.aiActive ? ' is-ai-live' : '') + '">' +
            '<div class="br-native-slot" data-native-browser-slot="true" data-browser-sid="' + esc(sid) + '" data-generation="' + esc(data.generation || '') + '">' +
              '<div class="br-native-backdrop"><span class="br-native-host">' + esc(browserHostOf(url) || url) + '</span><span>' + (isLoading ? '正在载入原生网页…' : '原生网页运行中') + '</span></div>' +
            '</div>' +
            browserAiStopHtml(data, rec.controlBusy) +
          '</div>'
        : '<div class="br-stage is-frame' + (data.aiActive ? ' is-ai-live' : '') + '">' +
            '<div class="br-frame-wrap">' +
              '<img class="br-managed-frame" src="' + esc(frameSrc) + '" data-loaded-src="' + esc(frameSrc) + '" data-pending-src="' + esc(frameSrc) + '" alt="当前对话受管页面的截图" style="display:block;width:100%;height:auto;flex:none">' +
              browserCursorHtml(cursor) +
            '</div>' +
            browserHudHtml(sid, data, control) +
            browserAiStopHtml(data, rec.controlBusy) +
          '</div>')
      : startHtml;
    const stoppedBanner = data.enabled && data.aiStopped && !data.aiActive
      ? '<div class="br-ai-stopped" role="status"><span>已停止 AI 操作，当前网页已为你保留，可直接操作</span>' +
          '<button class="btn btn-secondary btn-sm" type="button" data-action="pn-br-resume-ai"' + (rec.controlBusy ? ' disabled' : '') + '>继续交给 AI</button></div>'
      : '';
    const profileLabel = data.privateMode ? '临时无痕模式' : data.isolatedProfile ? '本成员独立隔离档案' : '全局共享持久化档案';
    const profileBtn = native
      ? '<button class="icon-btn icon-btn-sm br-profile-btn' + (data.privateMode ? ' is-private' : '') + '" type="button" data-action="pn-br-profile-menu" aria-label="' + profileLabel + '" data-tip="' + esc(profileLabel + ' · 点击切换或新建标签') + '"' + disabled + '>' +
          MH.icon(data.privateMode ? 'lock' : 'shield-check') +
          '<span class="br-prof-dot' + statusDotCls + '" aria-hidden="true"></span>' +
        '</button>'
      : '';
    return '<div class="br' + (picking ? ' is-picking' : '') + (native ? ' is-native' : '') + (data.aiActive ? ' is-ai-active' : '') + (isLoading ? ' is-loading' : '') + '" data-browser-sid="' + esc(sid) + '" data-generation="' + esc(data.generation || '') + '" data-document="' + esc(data.documentId || '') + '" data-busy="' + (rec.busy ? '1' : '0') + '">' +
      membersBar +
      '<div class="br-bar">' +
        '<div class="br-nav">' +
          '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-br" data-op="back" aria-label="后退" data-tip="后退"' + (!url ? ' disabled' : disabled) + '>' + MH.icon('arrow-left') + '</button>' +
          '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-br" data-op="forward" aria-label="前进" data-tip="前进"' + (!url ? ' disabled' : disabled) + '>' + MH.icon('arrow-right') + '</button>' +
          '<button class="icon-btn icon-btn-sm" type="button" data-action="pn-br" data-op="reload" aria-label="重新载入" data-tip="重新载入"' + (!url ? ' disabled' : disabled) + '>' + MH.icon('refresh') + '</button>' +
        '</div>' +
        '<div class="br-url-wrap">' +
          '<span class="br-url-ic" aria-hidden="true">' + MH.icon(isHttps ? 'lock' : 'globe', 'ic-xs') + '</span>' +
          '<input class="input br-url" type="text" value="' + esc(rec.urlDraft == null ? url : rec.urlDraft) + '" placeholder="输入网址，回车打开" aria-label="网址" spellcheck="false">' +
          '<span class="br-url-spin" aria-hidden="true"' + (isLoading ? '' : ' hidden') + '></span>' +
        '</div>' +
        ((native || !url) ? browserAiPillHtml(sid, data, rec, control) : '') +
        '<div class="br-bar-acts">' +
          profileBtn +
          (data.enabled && url ? '<button class="icon-btn icon-btn-sm" type="button" data-action="pw-shot" aria-label="截图发给 Agent" data-tip="截图发给 Agent"' + disabled + '>' + MH.icon('image') + '</button>' +
            '<button class="icon-btn icon-btn-sm' + (rec.toolsOpen ? ' is-active' : '') + '" type="button" data-action="pn-br-toggle-tools" aria-label="浏览器工具" aria-pressed="' + Boolean(rec.toolsOpen) + '" data-tip="视口、连接状态与页面工具"' + disabled + '>' + MH.icon('sliders') + '</button>' : '') +
          '<button class="icon-btn icon-btn-sm br-end-btn" type="button" data-action="pn-br" data-op="close" aria-label="关闭受管页面" data-tip="结束当前浏览器会话"' + (!data.enabled && data.status !== 'failed' ? ' disabled' : disabled) + '>' + MH.icon('power') + '</button>' +
        '</div>' +
        '<div class="br-progress' + (isLoading ? ' is-loading' : '') + '" aria-hidden="true"></div>' +
      '</div>' +
      (showConn ? '<div class="br-note br-connection" role="status"><span class="br-conn-text"><span class="br-status-dot' + statusDotCls + '" aria-hidden="true"></span>' +
        esc(statusSummary) + '</span>' +
        (connection ? '' : '<button class="btn btn-secondary btn-sm" type="button" data-action="pn-br-connect" data-tip="可选。为后续消息选中彗心浏览器，允许智能体查看和操作网页，直到关闭页面或切换引擎。"' +
          (rec.busy || rec.pending ? ' disabled' : '') + '>' + MH.icon('plug') + '选用 MCP</button>') + '</div>' : '') +
      stoppedBanner +
      (rec.urlDraft != null && rec.urlDraft !== url && url ? '<div class="br-note br-draft-note">当前网页：' + esc(url) + '</div>' : '') +
      ((rec.error || data.error) ? '<div class="br-note" role="alert">' + esc(rec.error || data.error) + '<button class="btn btn-plain btn-sm" data-action="pn-br" data-op="refresh">核对当前页面</button></div>' : '') +
      (toolsVisible ? MH.panelWorkspace.browserTools(data, rec.busy, picking, !native ? elements.length : 0, !!rec.elementsOpen) : '') +
      stageHtml +
      (!native ? '<div class="br-elements"' + (rec.elementsOpen ? '' : ' hidden') + '>' + elements.slice(0, 100).map(element => '<div style="display:flex;gap:8px;padding:6px 12px;align-items:center"><span style="flex:1;overflow-wrap:anywhere">' + esc(element.name || element.selector) + '</span>' +
        '<button class="btn btn-plain btn-sm" type="button" data-action="pn-br-element" data-op="click" data-selector="' + esc(element.selector) + '"' + (element.disabled ? ' disabled' : disabled) + '>点击</button>' +
        (element.editable || ['input', 'textarea'].includes(element.tag) && !['file', 'checkbox', 'radio', 'submit', 'button', 'hidden'].includes(element.type) ? '<button class="btn btn-plain btn-sm" type="button" data-action="pn-br-element" data-op="type" data-selector="' + esc(element.selector) + '"' + (element.disabled ? ' disabled' : disabled) + '>输入</button>' : '') + '</div>').join('') + '</div>' : '') +
    '</div>';
  }
  A['pn-br-connect'] = async el => {
    const owner = el.closest('.br'), sid = owner?.dataset.browserSid;
    if (!sid || sid !== browserSessionId() || P.sid !== taskId() || curTab() !== 'browser' || !visible()) return;
    const rec = browserRecord(sid), data = rec.data, control = resolveBrowserControl(P.sid);
    if (rec.busy || rec.pending || !data) return;
    if ((data.generation || '') !== owner.dataset.generation || browserConnection(data, control)) {
      render(true); return;
    }
    if (!control || typeof control.enable !== 'function') {
      MH.toast('请先在对应分屏的输入框中操作浏览器连接');
      render(true); return;
    }
    rec.busy = true; rec.error = ''; render(true);
    try {
      const result = await control.enable(data.enabled ? data.generation : undefined);
      rec.data = result.state;
    } catch (err) {
      await loadBrowser(sid, true);
      rec.error = err.message || '无法连接智能体，请核对当前页面';
    } finally {
      rec.busy = false;
      if (curTab() === 'browser' && (browserSessionId() === sid || isSiblingBrowserLane(P.sid, sid))) render(browserSessionId() === sid);
    }
  };
  A['pn-br'] = el => { const op = el.dataset.op, owner = el.closest('.br'), sid = owner?.dataset.browserSid || P.sid; if (op === 'navigate') { const input = owner.querySelector('.br-url'); return navTo(input && input.value, sid); } return browserAction(sid, op === 'refresh' ? 'snapshot' : op, {}, false, owner?.dataset.generation); };
  A['pn-br-follow'] = () => {
    if (!P.sid) return;
    delete browserPickMap()[P.sid];
    const followSid = followingBrowser.get(P.sid);
    const followRec = followSid && P.br && P.br[followSid];
    const followLive = Boolean(followRec && ((followRec.data && followRec.data.aiActive && !followRec.data.aiStopped) || (followRec.liveHint && Date.now() - Number(followRec.liveHint.at || 0) < 15000)));
    if (!followLive) followingBrowser.delete(P.sid);
    const sid = browserSessionId();
    if (sid) loadBrowser(sid, true);
    P.hsig = ''; P.bsig = '';
    render(true);
    if (typeof scheduleNativeBrowserLayout === 'function') scheduleNativeBrowserLayout();
  };
  A['pn-br-member'] = el => {
    const memberId = el && el.dataset && el.dataset.memberId;
    if (!memberId || !P.sid) return;
    browserPickMap()[P.sid] = memberId;
    const m = groupBrowserMembers(P.sid).find((item) => item.id === memberId);
    if (m && m.laneSid) loadBrowser(m.laneSid, true);
    P.hsig = ''; P.bsig = '';
    render(true);
    if (typeof scheduleNativeBrowserLayout === 'function') scheduleNativeBrowserLayout();
  };
  A['pn-br-tab-new'] = el => {
    const owner = el && el.closest && el.closest('.br');
    const sid = (el && el.dataset && el.dataset.browserSid) || owner?.dataset.browserSid || browserSessionId(P.sid);
    const gen = (el && el.dataset && el.dataset.generation) || owner?.dataset.generation || browserRecord(sid).data?.generation;
    return browserAction(sid, 'newTab', {}, false, gen);
  };
  A['pn-br-tab-switch'] = el => {
    const owner = el && el.closest && el.closest('.br');
    const sid = (el && el.dataset && el.dataset.browserSid) || owner?.dataset.browserSid || browserSessionId(P.sid);
    const gen = (el && el.dataset && el.dataset.generation) || owner?.dataset.generation || browserRecord(sid).data?.generation;
    const tabId = el && el.dataset && el.dataset.tabId;
    if (curTab() !== 'browser' && MH.state && MH.state.panel) {
      MH.state.panel.tab = 'browser';
      if (P.sid && typeof addDoc === 'function') addDoc(P.sid, 'v:browser');
      if (typeof MH.save === 'function') MH.save();
      P.enter = true;
      if (P.body) P.body.scrollTop = 0;
      render(true);
    }
    const cur = sid ? browserRecord(sid).data?.activeTabId : '';
    if (tabId && cur !== tabId) return browserAction(sid, 'switchTab', { tabId }, false, gen);
  };
  A['pn-br-tab-close'] = (el, e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    const owner = el && el.closest && el.closest('.br');
    const sid = (el && el.dataset && el.dataset.browserSid) || owner?.dataset.browserSid || browserSessionId(P.sid);
    const gen = (el && el.dataset && el.dataset.generation) || owner?.dataset.generation || browserRecord(sid).data?.generation;
    const tabs = sid ? (browserRecord(sid).data?.tabs || []) : [];
    if (tabs.length <= 1 && typeof A['pn-doc-x'] === 'function') {
      return A['pn-doc-x']({ dataset: { doc: 'v:browser' } }, e);
    }
    return browserAction(sid, 'closeTab', { tabId: el && el.dataset && el.dataset.tabId }, false, gen);
  };
  A['pn-br-stop-ai'] = el => { const owner = el.closest('.br'), sid = owner?.dataset.browserSid || P.sid; return browserAction(sid, 'stopAI', {}, false, owner?.dataset.generation); };
  A['pn-br-resume-ai'] = el => { const owner = el.closest('.br'), sid = owner?.dataset.browserSid || P.sid; return browserAction(sid, 'resumeAI', {}, false, owner?.dataset.generation); };
  A['pn-br-toggle-tools'] = el => {
    const owner = el.closest('.br'), sid = owner?.dataset.browserSid || P.sid;
    if (!sid) return;
    const rec = browserRecord(sid);
    rec.toolsOpen = !rec.toolsOpen;
    if (!rec.toolsOpen) rec.elementsOpen = false;
    render(true);
  };
  A['pn-br-toggle-elements'] = el => {
    const owner = el.closest('.br'), sid = owner?.dataset.browserSid || P.sid;
    if (!sid) return;
    const rec = browserRecord(sid);
    rec.elementsOpen = !rec.elementsOpen;
    render(true);
  };
  A['pn-br-open-mode'] = async el => {
    const owner = el.closest('.br'), sid = owner?.dataset.browserSid || P.sid;
    if (!sid) return;
    const wantPrivate = el.dataset.private === 'true';
    const rec = browserRecord(sid);
    if (rec.data && rec.data.enabled) await browserAction(sid, 'close', {}, false, rec.data.generation);
    return browserAction(sid, 'enable', wantPrivate ? { privateMode: true } : { privateMode: false, isolatedProfile: false });
  };
  A['pn-br-profile-menu'] = el => {
    const owner = el.closest('.br'), sid = owner?.dataset.browserSid || P.sid;
    if (!sid || !MH.menu || typeof MH.menu.open !== 'function') return;
    const rec = browserRecord(sid), data = rec.data || {};
    hideNativeBrowser();
    const isPrivate = !!data.privateMode;
    const isIsolated = !isPrivate && !!data.isolatedProfile;
    const items = [
      ...(data.enabled ? [{ id: 'new-tab', title: '新建浏览器标签页', desc: '在当前登录档案下打开空白网页标签' }, { type: 'sep' }] : []),
      { id: 'shared', title: '全局共享档案（推荐）', desc: '所有对话与团队共享同一份 Cookie 和登录态，避免重复认证风控', checked: !isPrivate && !isIsolated },
      { id: 'isolated', title: '本成员独立隔离档案', desc: '仅当前项目/团队成员独立保存登录态（适合多账号隔离）', checked: isIsolated },
      { id: 'private', title: '临时无痕模式', desc: '关闭后自动清空 Cookie 与缓存', checked: isPrivate },
      { type: 'sep' },
      { id: 'clear', title: '清理当前档案登录数据', desc: '关闭页面并清空此档案的 Cookie 与站点存储', danger: true }
    ];
    MH.menu.open(el, {
      items, width: 276, align: 'end', label: '浏览器登录档案',
      onClose: () => scheduleNativeBrowserLayout(),
      onSelect: async (it) => {
        if (!it || it.type) return;
        if (it.id === 'new-tab') {
          await browserAction(sid, 'newTab', {}, false, data.generation);
          return;
        }
        if (it.id === 'clear') {
          await browserAction(sid, 'clearProfile', {}, false, data.generation);
          MH.toast('已清理当前浏览器档案的登录数据', { icon: 'check-circle' });
          return;
        }
        const nextArgs = it.id === 'private'
          ? { privateMode: true }
          : it.id === 'isolated'
            ? { privateMode: false, isolatedProfile: true }
            : { privateMode: false, isolatedProfile: false };
        if (isPrivate === !!nextArgs.privateMode && isIsolated === !!nextArgs.isolatedProfile) return;
        if (data.enabled) await browserAction(sid, 'close', {}, false, data.generation);
        await browserAction(sid, 'enable', nextArgs);
      }
    });
  };
  A['pw-viewport'] = el => {
    const owner = el.closest('.br');
    const sid = owner.dataset.browserSid;
    const mode = el.dataset.mode;
    const args = { mode };
    if (mode === 'desktop') {
      const stage = owner.querySelector('.br-stage.is-frame');
      const rect = stage && stage.getBoundingClientRect ? stage.getBoundingClientRect() : null;
      if (rect && rect.width >= 320 && rect.height >= 320) {
        args.width = Math.max(360, Math.min(1920, Math.round(rect.width)));
        args.height = Math.max(320, Math.min(1600, Math.round(rect.height)));
        browserRecord(sid).syncedViewport = { generation: owner.dataset.generation, width: args.width, height: args.height };
      } else {
        browserRecord(sid).syncedViewport = null;
      }
    }
    return browserAction(sid, 'viewport', args, false, owner.dataset.generation);
  };
  A['pw-pick'] = el => {
    const owner = el.closest('.br'), frame = owner.querySelector('.br-managed-frame');
    if (!frame) return MH.toast('原生网页中请直接点击交互，或在非桌面预览模式下使用坐标选取');
    const enabled = owner.classList.toggle('is-picking');
    browserRecord(owner.dataset.browserSid).pick = enabled ? {generation:owner.dataset.generation,documentId:owner.dataset.document} : null;
    el.setAttribute('aria-pressed', String(enabled));
  };
  document.addEventListener('click', async e => {
    if (!e.target.matches?.('.br.is-picking .br-managed-frame')) return;
    const owner = e.target.closest('.br'), box = e.target.getBoundingClientRect();
    if (!e.target.naturalWidth || !box.width || !box.height) return MH.toast('画面加载后可选取元素');
    browserRecord(owner.dataset.browserSid).pick = null;
    const result = await browserAction(owner.dataset.browserSid, 'pick', { x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height }, false, owner.dataset.generation, owner.dataset.document);
    if (result?.result) MH.modal({title:'选中的页面元素', body:'<p>' + esc(result.result.name || result.result.tag) + '</p><code>' + esc(result.result.selector) + '</code>'});
  });
  A['pn-br-element'] = el => {
    const sid = el.closest('.br')?.dataset.browserSid || P.sid, selector = el.dataset.selector, generation = el.closest('.br')?.dataset.generation, documentId = el.closest('.br')?.dataset.document;
    if (el.dataset.op === 'click') return browserAction(sid, 'click', { selector }, false, generation, documentId);
    MH.modal({ title: '向页面元素输入', desc: selector, body: '<label>输入内容<textarea class="input" data-browser-input rows="4"></textarea></label>',
      foot: '<button type="button" class="btn btn-primary" data-browser-type-submit>发送输入</button>',
      onMount(dialog, close) { const button = dialog.querySelector('[data-browser-type-submit]'); button.addEventListener('click', async () => { button.disabled = true; const result = await browserAction(sid, 'type', { selector, text: dialog.querySelector('[data-browser-input]').value }, false, generation, documentId); if (result) close(); else button.disabled = false; }); } });
  };
  let browserPollTick = 0;
  if (typeof setInterval === 'function') setInterval(() => {
    if (!document.hidden && visible() && curTab() === 'browser' && P.sid && !(typeof MH.typingActive === 'function' && MH.typingActive()) && !P.body?.querySelector('.br.is-picking')) {
      const tick = browserPollTick++;
      const sid = browserSessionId();
      if (tick % 3 === 0) {
        groupBrowserMembers(P.sid).forEach((m) => {
          if (!m.laneSid || m.laneSid === sid) return;
          const siblingRec = P.br && P.br[m.laneSid];
          if (siblingRec && !siblingRec.pending && !siblingRec.busy && (siblingRec.data?.aiActive || siblingRec.liveHint)) {
            loadBrowser(m.laneSid, true);
          }
        });
      }
      if (!sid) return;
      const rec = browserRecord(sid);
      if (!rec.pending && !rec.busy) {
        if (rec.data && rec.data.nativeView && nativeBrowserApi()) {
          // A turn can finish without any subsequent page event. Reconcile
          // the Stop affordance while active, never poll screenshots here.
          if (rec.data.aiActive) return loadBrowser(sid, true);
          return;
        }
        // During active AI control, reconcile with lightweight GET so we never contend with AI's CDP queue;
        // when idle in screenshot fallback mode, snapshot gently every 3s (in-place double-buffered, zero flicker).
        if (rec.data && rec.data.aiActive) return loadBrowser(sid, true);
        if (tick % 3 !== 0) return;
        if (rec.data && rec.data.enabled && rec.data.url && !document.querySelector('[data-browser-input]')) return browserAction(sid, 'snapshot', {}, true);
        return loadBrowser(sid, true);
      }
    }
  }, 1000);
  A['pn-pf-close'] = () => { P.pf = null; render(true); };
  document.addEventListener('input', e => { if (e.target.matches && e.target.matches('.br-url')) { const sid = e.target.closest('.br')?.dataset.browserSid; if (sid) browserRecord(sid).urlDraft = e.target.value; } });
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches && e.target.matches('.br-url')) { e.preventDefault(); navTo(e.target.value, e.target.closest('.br')?.dataset.browserSid); render(true); } });
  /** 概览小面板用：这个任务全部产物（最新的在前） */
  function artList(sid) {
    const s = sessionOf(sid); if (!s) return [];
    ensureAll(sid);
    const L = lib(s); const out = [];
    L.groups.slice().reverse().forEach((g) => g.arts.forEach((a) => { const t = typeOf(a); if (t !== 'deleted') out.push({ id: a.id, name: nameOf(a), type: t, thumb: t === 'image' && directImage(a) ? contentUrl(a) : null }); }));
    return out;
  }

  /** 悬停右栏按钮时静默预热产物与根目录文件树（严格按当前会话隔离，点开即现） */
  function prefetch(sid) {
    if (!sid || visible()) return;
    const s = sessionOf(sid); if (!s) return;
    ensureAll(sid);
    if (s.project) {
      P.sid = sid;
      const rec = treeRecord(s);
      if (!rec.nativeTarget && !rec.dirs['']) loadTreeDir(rec, '', false);
    }
  }

  MH.panel = { init, sync, open, openFile, openAttachmentVideo, openChanges, toggleMessage, close, toggle, prefetch, isOpen: visible, currentSessionId: () => P.sid, changeCount, changeStat, turnStat, turnFiles, turnFileFacts, canRevert, revert: revertTask, fileCount, artList, codeHtml, wrapBtn, refresh: () => P.sid && ensureAll(P.sid, true) };
})();
