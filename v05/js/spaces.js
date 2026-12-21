/* 彗心 v05 · 团队空间（后端任务十三）：数据、切换、新建 / 设置弹窗。
   空间只来自后端 /api/spaces；MH.state.space 只记「当前在哪个空间」（null = 个人空间）。
   能力检测：GET /api/capabilities 的 spaces.supported；不支持时只显示个人空间和一张说明卡，不写任何空间数据。
   enforced 里没有列出的限制在界面上标「仅界面限制」。草稿绑定打开时的 expectedRevision，409 保留输入。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const A = MH.actions;

  const COLORS = ['#5B63B7', '#3B74B8', '#2E8A99', '#3D8B68', '#C57B2E', '#C45D3B', '#B84A62', '#835BB0'];
  const ENGINE_MEMBER_COLORS = {
    codex: '#2D9676',
    claude: '#D16B47',
    antigravity: '#5B6AD0',
    gemini: '#3B82D4',
    grok: '#D4882A',
    pi: '#8E62C4'
  };
  const MEMBER_FALLBACK_PALETTE = ['#2D9676', '#D16B47', '#5B6AD0', '#3B82D4', '#D4882A', '#8E62C4', '#2E8A99', '#B84A62'];
  const DEFAULT_MEMBER_HEX = new Set(['#5e5ce6', '#8e8e93']);
  function hashText(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
  function isExplicitMemberColor(raw) {
    const hex = String(raw || '').trim();
    return /^#[0-9a-f]{6}$/i.test(hex) && !DEFAULT_MEMBER_HEX.has(hex.toLowerCase());
  }
  function memberColor(m, spaceHint) {
    if (!m) return MEMBER_FALLBACK_PALETTE[0];
    if (isExplicitMemberColor(m.color)) return m.color;
    const eng = String(m.engine || '').trim().toLowerCase();
    const base = ENGINE_MEMBER_COLORS[eng] || null;
    const sp = spaceHint || (m.id ? S.list.find((x) => (x.members || []).some((it) => it && it.id === m.id)) : null);
    if (sp && Array.isArray(sp.members) && sp.members.length > 1) {
      let sameRank = 0;
      const used = new Set();
      for (const peer of sp.members) {
        if (!peer) continue;
        if (m.id && peer.id === m.id) break;
        if (isExplicitMemberColor(peer.color)) {
          used.add(peer.color.toLowerCase());
        } else {
          const pEng = String(peer.engine || '').trim().toLowerCase();
          if (pEng === eng) sameRank++;
          const pBase = ENGINE_MEMBER_COLORS[pEng];
          if (pBase) used.add(pBase.toLowerCase());
        }
      }
      if (base && sameRank === 0 && !used.has(base.toLowerCase())) return base;
      const seed = hashText(String(m.id || m.name || eng || 'm') + '#' + sameRank);
      for (let off = 0; off < MEMBER_FALLBACK_PALETTE.length; off++) {
        const cand = MEMBER_FALLBACK_PALETTE[(seed + off) % MEMBER_FALLBACK_PALETTE.length];
        if (!used.has(cand.toLowerCase())) return cand;
      }
      return MEMBER_FALLBACK_PALETTE[seed % MEMBER_FALLBACK_PALETTE.length];
    }
    if (base) return base;
    const seed = hashText(String(m.id || m.name || eng || 'm'));
    return MEMBER_FALLBACK_PALETTE[seed % MEMBER_FALLBACK_PALETTE.length];
  }
  const LEGACY_STUDIO_TONES = {
    '#5e5ce6': '#5B63B7',
    '#0a84ff': '#3B74B8',
    '#30b0c7': '#2E8A99',
    '#34c759': '#3D8B68',
    '#ff9f0a': '#C57B2E',
    '#ff6b3d': '#C45D3B',
    '#ff375f': '#B84A62',
    '#bf5af2': '#835BB0'
  };
  function studioTone(raw, fallback) {
    const hex = String(raw || '').trim();
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return fallback || '#5B63B7';
    return LEGACY_STUDIO_TONES[hex.toLowerCase()] || hex;
  }
  const SHAPES = [['circle', '圆形'], ['squircle', '圆角方'], ['pill', '胶囊'], ['diamond', '菱形']];
  const MODES = {
    free: { title: '自由群聊', desc: '不用点名，消息发进群里后成员在同一对话中同时收到并实时并行回复，可边干活边监工，也可互 @ 自由接力。', icon: 'users' },
    mention: { title: '点名回答', desc: '每条消息交给输入框选中的成员，随时切换不同智能体和各自模型；主动 @多位成员 时在当前群聊实时并行回复。', icon: 'at' },
    lead: { title: '固定流程 · 统筹分派', shortTitle: '固定流程', desc: '消息先交给统筹成员决定怎么做；统筹说明只用于它自己。', icon: 'flow' },
    relay: { title: '固定流程 · 模板接力', shortTitle: '固定流程', desc: '用一条协作团队模板，按步骤依次交给智能体完成。', icon: 'flow' }
  };
  const MODE_CARDS = [
    { key: 'free', title: '自由群聊', desc: '像聊天室一样发消息，不用点名；成员在同一对话里同时收到并实时并行回复，可边干活边监工，也可互 @ 自由分工。', icon: 'users' },
    { key: 'mention', title: '点名回答', desc: '每条消息交给输入框选中的成员，随时切换不同智能体与模型；主动 @全体 或多人时也在当前群聊实时并行回复。', icon: 'at' },
    { key: 'flow', title: '固定流程', desc: '合并统筹分派与模板接力：可指定一位统筹成员拆解任务，或按协作模板步骤依次接力。', icon: 'flow' }
  ];
  const FREE_MAX_TURN_CHOICES = [2, 4, 6, 8, 10, 12, 16, 20];
  const GUARANTEED = ['native_policy', 'controlled_tools'];

  const S = {
    supported: null,   // null 未知；true / false 来自 /api/capabilities
    enforced: [],
    list: [],
    loaded: false,
    syncError: null
  };
  let readVersion = 0, capsVersion = 0;
  const writeTails = new Map(), createKey = Symbol('create');
  const writeOptions = { timeoutMs: 15000 };
  let removedDuringCreate = null;
  let syncTimer = null, syncing = false, syncAgain = false, failures = 0, wasOffline = false, suspended = false;
  let outageReported = false, healthyStreak = 0, dismissSyncToast = null;
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
  const sortSpaces = (list) => list.slice().sort((a, b) => (a.order || 0) - (b.order || 0) || String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
  const glyphOf = (name) => { const t = String(name || '').trim(); return t ? Array.from(t)[0].toUpperCase() : '团'; };

  /* ---------- 读取 ---------- */
  async function read(path) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try { return await MH.api.get(path, { signal: controller.signal }); }
    catch (err) { if (err && err.name === 'AbortError') throw new Error('团队空间同步超时'); throw err; }
    finally { clearTimeout(timeout); }
  }
  function clearSyncToast() {
    if (typeof dismissSyncToast === 'function') {
      try { dismissSyncToast(); } catch (_) {}
      dismissSyncToast = null;
    }
  }
  function accept(list, opts) {
    opts = opts || {};
    // Explicitly accepted writes/fixtures also retire any older list read.
    readVersion++;
    const next = sortSpaces((list || []).filter((x) => x && typeof x.id === 'string').map((x) => {
      const old = S.list.find((item) => item.id === x.id);
      return old && Number.isSafeInteger(old.revision) && old.revision > x.revision ? old : x;
    }));
    const changed = !S.loaded || JSON.stringify(next) !== JSON.stringify(S.list);
    if (removedDuringCreate && changed) {
      const present = new Set(next.map(item => item.id));
      for (const item of S.list) if (!present.has(item.id)) removedDuringCreate.add(item.id);
    }
    S.list = next;
    S.loaded = true;
    if (!opts.preserveSyncError) {
      S.syncError = null;
      clearSyncToast();
    }
    if (opts.fullSync) {
      healthyStreak++;
      if (healthyStreak >= 2) outageReported = false;
    }
    // 当前空间已被删除（或在别处删掉）就回到个人空间
    const detached = MH.state.space && !S.list.some((x) => x.id === MH.state.space);
    if (detached) {
      const prev = MH.state.space;
      MH.state.space = null;
      if (!MH.embed) {
        MH.save();
        if (MH.split && typeof MH.split.switchWorkspace === 'function') MH.split.switchWorkspace(prev, null, '#/home');
      }
      MH.emit('space:changed', null);
    }
    if (changed || detached) MH.emit('spaces');
    // 生效的工作区变了（刷新后列表到达、当前团队被删）就整页按新工作区重建
    applyTheme(true);
  }
  function seed(list) { if (!S.loaded) accept(list); }
  async function loadCaps() {
    const version = ++capsVersion;
    try {
      const r = await read('/api/capabilities');
      if (version !== capsVersion) return;
      const sp = r && r.spaces;
      S.supported = !!(sp && sp.supported === true);
      S.enforced = S.supported && Array.isArray(sp.enforced) ? sp.enforced.slice() : [];
    } catch (e) {
      if (version !== capsVersion) return;
      // Only an absent endpoint proves an old backend. Temporary failures retain known state.
      if (e && (e.status === 404 || e.status === 405)) { S.supported = false; S.enforced = []; }
      else throw e;
    }
    if (!S.supported && MH.state.space) { MH.state.space = null; MH.save(); }
    applyTheme(true);
    MH.emit('spaces');
  }
  async function refresh() {
    if (!S.supported) return S.list;
    const version = ++readVersion;
    let r;
    try {
      r = await read('/api/spaces');
    } catch (err) {
      // A superseded background read must not overwrite newer fresh data with a stale error.
      if (version !== readVersion) return S.list;
      throw err;
    }
    if (version !== readVersion) return S.list;
    if (!r || !Array.isArray(r.spaces)) throw new Error('团队空间列表格式不正确');
    accept(r.spaces, { fullSync: true });
    return S.list;
  }
  function reportSyncError(err) {
    const message = err && err.message || '团队空间同步失败';
    S.syncError = message;
    healthyStreak = 0;
    MH.emit('spaces:sync-error', message);
    // 个人空间、离线/重启/后台标签页或偶发单次超时时静默保留缓存并退避重试，避免反复弹框打断对话。
    const canToast = Boolean(
      MH.state && MH.state.space
      && !outageReported
      && M.online !== false
      && !document.hidden
      && !suspended
      && !(M.appUpdate && M.appUpdate.restarting)
      && (!S.loaded || failures >= 2)
    );
    if (canToast) {
      outageReported = true;
      dismissSyncToast = MH.toast('团队空间同步失败，保留当前内容；恢复连接后会重试。' + message, {
        key: 'spaces-sync',
        position: 'top',
        icon: 'info',
        dismissOnOutsideClick: true
      });
    }
  }
  function scheduleSync(delay) {
    clearTimeout(syncTimer); syncTimer = null;
    if (!M.ready || document.hidden || suspended) return;
    syncTimer = setTimeout(sync, delay);
  }
  async function sync() {
    clearTimeout(syncTimer); syncTimer = null;
    if (!M.ready || document.hidden || suspended) return;
    if (syncing) { syncAgain = true; return; }
    syncing = true;
    let failed = false;
    try {
      if (S.supported !== true) await loadCaps();
      if (S.supported) await refresh();
      failures = 0;
    } catch (err) { failed = true; failures++; reportSyncError(err); }
    finally {
      syncing = false;
      const idlePersonal = !(MH.state && MH.state.space) && S.loaded && S.list.length === 0 && failures === 0;
      const baseDelay = MH.embed ? 30000 : 5000;
      const delay = !failed && syncAgain ? 0 : idlePersonal ? 60000 : Math.min(30000, baseDelay * Math.pow(2, failures));
      syncAgain = false;
      scheduleSync(delay);
    }
  }

  /* ---------- 查询 ---------- */
  const byId = (id) => S.list.find((x) => x.id === id) || null;
  function current() { return S.supported && MH.state.space ? byId(MH.state.space) : null; }
  function member(space, id) { return space && id ? (space.members || []).find((m) => m.id === id) || null : null; }
  /** 会话归属：spaceId 指向不存在的空间时按个人空间算（后端删除空间时也会解绑） */
  function sessionSpaceId(s) { const id = s && s.spaceId; return id && byId(id) ? id : null; }
  /** 当前侧栏该不该列这个会话：个人空间只列 spaceId 为空的，团队空间只列本团队的 */
  function inCurrent(s) { return sessionSpaceId(s) === ((current() && current().id) || null); }
  /** 当前工作区里的事：并行小组成员会话按父会话算；后端不支持空间时全部算 */
  function inHere(s) {
    if (S.supported !== true || !s) return true;
    const root = s.parentSessionId ? (M.session(s.parentSessionId) || s) : s;
    return inCurrent(root);
  }
  /** 当前工作区和其他工作区里需要处理的条数（不含新完成） */
  function attentionSplit() {
    let here = 0, other = 0;
    M.attentionItems().forEach((x) => { if (x.kind === 'done') return; if (inHere(x.session)) here++; else other++; });
    return { here, other };
  }
  const isEnforced = (key) => S.enforced.includes(key);
  const uiOnlyTag = (key) => isEnforced(key) ? '' : '<span class="sp-uionly" data-tip="后端没有在执行层强制这一项，只在界面上限制">仅界面限制</span>';
  function folderLabel(path) { const p = M.projectByPath(path); return (p && p.label) || MH.basename(path); }
  function modelLabel(b) {
    if (!b) return '';
    if (b.engine === 'pi') {
      const src = M.modelSource(b.sourceConnectionId);
      const m = src && (src.models || []).find((x) => x.id === b.model);
      return (m && (m.name || m.id)) || b.model || '';
    }
    if (!b.model) return '默认模型';
    // 原生引擎：目录里有就用显示名（例如 Claude Opus 5），没有就原样显示 id
    const cat = M.modelCatalog(b.engine, null, null) || {};
    const m = (cat.models || []).find((x) => x.id === b.model || x.model === b.model);
    return (m && m.name) || b.model;
  }
  /** 引擎能不能进团队空间：有执行限制保障，或明确支持完全访问模式（仍排除 dsh） */
  function engineAllowed(id) {
    if (id === 'dsh') return false;
    const caps = M.capabilities(id);
    return GUARANTEED.includes(caps && caps.restrictionGuarantee)
      || (Array.isArray(caps && caps.executionModes) && caps.executionModes.includes('full'));
  }
  /** 与后端 modelAllowed 同义：白名单为空 = 不限制；Pi 还要求来源与版本一致 */
  function modelAllowed(space, b) {
    if (!space || !(space.allowedModels || []).length) return true;
    return space.allowedModels.some((x) => x.engine === b.engine && (x.model || null) === (b.model || null) &&
      (b.engine !== 'pi' || (x.sourceConnectionId === b.sourceConnectionId && x.sourceConnectionRevision === b.sourceConnectionRevision)));
  }
  function engineInSpace(space, engine) {
    if (!engineAllowed(engine)) return false;
    return !(space.allowedModels || []).length || space.allowedModels.some((x) => x.engine === engine);
  }
  /** 项目文件夹是否在空间范围内（只做路径前缀判断；最终以后端为准） */
  function folderInSpace(space, path) {
    const p = M.nativeFolderPath(path);
    return !!p && (space.folders || []).some((f) => { const root = M.nativeFolderPath(f); return p === root || p.startsWith(root + '/'); });
  }

  /* ---------- 切换 ---------- */
  function isEligibleConversation(s, spaceId) {
    if (!s || s.parentSessionId || s.panelSideChatOf || s.archived || s.trashedAt || s.purgedAt) return false;
    if (typeof M.isDraftSession === 'function' && M.isDraftSession(s)) return false;
    return spaceId == null ? sessionSpaceId(s) === null : s.spaceId === spaceId;
  }
  function rememberLastChat(s) {
    if (!s || !MH.state) return;
    const owner = s.parentSessionId ? ((typeof M.session === 'function' && M.session(s.parentSessionId)) || s) : s;
    if (!owner || !owner.id || owner.parentSessionId || owner.panelSideChatOf || owner.archived || owner.trashedAt || owner.purgedAt) return;
    if (typeof M.isDraftSession === 'function' && M.isDraftSession(owner)) return;
    const spId = S.supported === false ? null : (S.loaded ? sessionSpaceId(owner) : (owner.spaceId || null));
    const key = spId || 'personal';
    const map = (MH.state.lastChatBySpace && typeof MH.state.lastChatBySpace === 'object' && !Array.isArray(MH.state.lastChatBySpace))
      ? MH.state.lastChatBySpace
      : (MH.state.lastChatBySpace = {});
    if (map[key] === owner.id) return;
    delete map[key];
    map[key] = owner.id;
    const keys = Object.keys(map);
    if (keys.length > 32) {
      for (let i = 0; i < keys.length - 32; i++) delete map[keys[i]];
    }
    if (!MH.embed && typeof MH.save === 'function') MH.save();
  }
  function workspaceConversation(spaceId) {
    // 复用工作区独立记忆与最近阅读顺序。只从目标工作区的主会话中选择，摘要交给任务页按需加载。
    const targetSpace = spaceId || null;
    const key = targetSpace || 'personal';
    const rememberedId = MH.state && MH.state.lastChatBySpace && MH.state.lastChatBySpace[key];
    if (typeof rememberedId === 'string' && rememberedId && typeof M.session === 'function') {
      const remembered = M.session(rememberedId);
      if (isEligibleConversation(remembered, targetSpace)) return remembered;
    }
    if (typeof M.session === 'function') {
      for (const id of MH.state.recentChatIds || []) {
        const s = M.session(id);
        if (isEligibleConversation(s, targetSpace)) return s;
      }
    }
    let best = null, active = false, at = '';
    for (const s of M.sessions || []) {
      if (!isEligibleConversation(s, targetSpace)) continue;
      const live = ['running', 'waiting', 'queued', 'stopping'].includes(M.sessionStatus(s).key);
      const time = M.activityAt(s);
      if (!best || (live !== active ? live : time > at)) {
        best = s; active = live; at = time;
      }
    }
    return best;
  }
  function teamConversation(spaceId) {
    return spaceId ? workspaceConversation(spaceId) : null;
  }
  function personalConversation() {
    return workspaceConversation(null);
  }
  function selectSpace(next, targetHash) {
    const prev = MH.state.space || null;
    if (prev === next) return false;
    MH.state.space = next;
    if (!MH.embed) {
      if (next) MH.state.lastSpace = next;
      MH.save();
      if (MH.split && typeof MH.split.switchWorkspace === 'function') {
        MH.split.switchWorkspace(prev, next, targetHash || null);
      }
    }
    applyTheme();
    MH.emit('space:changed', current());
    if (!MH.embed) {
      if (typeof MH.clearTyping === 'function') MH.clearTyping();
      if (typeof MH.renderSidebar === 'function') MH.renderSidebar();
      if (typeof MH.renderRail === 'function') MH.renderRail();
      if (MH.tabs && typeof MH.tabs.render === 'function') MH.tabs.render();
    }
    return true;
  }
  // 后退、前进和直接链接已有明确的目标对话，只对齐团队，不能再次发起导航。
  MH.on('route', r => {
    if (r?.name !== 'task' || !r.params?.id || typeof M.session !== 'function') return;
    const s = M.session(r.params.id);
    const owner = s?.parentSessionId ? (M.session(s.parentSessionId) || s) : s;
    if (!owner) return;
    rememberLastChat(owner);
    if (S.supported && S.loaded && (!owner.spaceId || byId(owner.spaceId))) {
      selectSpace(owner.spaceId || null, '#/task/' + encodeURIComponent(r.params.id));
    }
  });
  /** 跨团队 / 跨模式一键直达指定会话：自动对齐所在空间（个人或目标团队）、标记已读并导航 */
  function openSession(sessionId) {
    if (!sessionId || typeof M.session !== 'function') return false;
    const s = M.session(sessionId);
    if (!s) return false;
    const owner = s.parentSessionId ? (M.session(s.parentSessionId) || s) : s;
    const targetId = owner.id;
    const targetSpace = S.supported ? sessionSpaceId(owner) : null;
    const hash = '#/task/' + encodeURIComponent(targetId);
    rememberLastChat(owner);
    if (S.supported) selectSpace(targetSpace, hash);
    if (typeof M.markSeen === 'function') M.markSeen(targetId);
    if (typeof MH.go === 'function') MH.go(hash);
    return true;
  }
  function switchTo(id) {
    const next = id && byId(id) ? id : null;
    const r = MH.state.route;
    const nextSession = next ? teamConversation(next) : personalConversation();
    const targetHash = nextSession
      ? '#/task/' + encodeURIComponent(nextSession.id)
      : (!next && r && r.name === 'task'
        ? (() => {
          const cur = typeof M.session === 'function' ? M.session(r.params.id) : null;
          return cur && sessionSpaceId(cur) === null ? '#/task/' + encodeURIComponent(r.params.id) : '#/home';
        })()
        : '#/home');
    if (!selectSpace(next, targetHash)) return;
    // 只在明确切换时恢复。轮询、点击新对话和打开团队设置都不抢走当前草稿。
    if (nextSession) { MH.go('#/task/' + encodeURIComponent(nextSession.id)); return; }
    if (r.name === 'task') {
      const s = typeof M.session === 'function' ? M.session(r.params.id) : null;
      if (!s || sessionSpaceId(s) !== next) { MH.go('#/home'); return; }
    } else if (next && r.name !== 'home') {
      MH.go('#/home'); return;
    } else if (window.location?.hash?.startsWith('#/task/')) {
      // 快速连点切换时，上一次的 hashchange 可能仍在途中。
      MH.go('#/home'); return;
    }
    if (['home', 'usage'].includes(r.name)) remount();
  }
  /** 整页随工作区换装：根节点标记团队模式和团队色（侧栏、首页都读这两个） */
  let appliedSpace;
  function applyTheme(rebuild) {
    const root = document.documentElement, sp = current();
    if (root && root.dataset) {
      if (sp) { root.dataset.ws = 'team'; if (root.style) root.style.setProperty('--ws-c', studioTone(sp.color, '#c9784e')); }
      else { delete root.dataset.ws; if (root.style) root.style.removeProperty('--ws-c'); }
    }
    // 刷新页面时空间列表晚于页面到达：生效的工作区一变，就按新工作区重建首页（switchTo 自己会重建，不重复）
    const id = sp ? sp.id : null, before = appliedSpace;
    appliedSpace = id;
    if (rebuild && before !== undefined && before !== id && ['home', 'usage'].includes(MH.state.route.name)) remount();
    else if (rebuild && before === undefined && id && ['home'].includes(MH.state.route.name)) remount();
  }
  /** 首页 / 用量页按空间重建内容 */
  function remount() {
    const host = MH.$('#view');
    const view = MH.views[MH.state.route.name];
    if (!host || !view) return;
    if (view.unmount) { try { view.unmount(); } catch (e) { console.error(e); } }
    host.innerHTML = view.render(MH.state.route.params) || '';
    if (view.mount) { try { view.mount(host, MH.state.route.params); } catch (e) { console.error(e); } }
  }

  /* ---------- 写入 ---------- */
  function conflict(err) {
    if (!err || err.status !== 409) return false;
    MH.toast('团队设置已在别处修改。你的输入已保留，请另行记录后重新打开设置核对。', { icon: 'info' });
    refresh().catch(reportSyncError);
    return true;
  }
  function write(keys, action) {
    // Only overlapping edits wait. A reorder touches every listed space and the creation order.
    const previous = new Set(keys.map(key => writeTails.get(key)).filter(Boolean));
    const pending = Promise.all(previous).then(async () => {
      try {
        return await action(writeOptions);
      } catch (err) {
        if (err && err.code === 'LOCAL_REQUEST_TIMEOUT') err.message = '团队设置保存超时，结果待核对。请先刷新确认，避免重复提交。';
        throw err;
      } finally {
        for (const key of keys) if (writeTails.get(key) === tail) writeTails.delete(key);
        scheduleSync(0);
      }
    });
    // The caller receives the original rejection; only the queue's continuation is settled.
    const tail = pending.then(() => undefined, () => undefined);
    for (const key of keys) writeTails.set(key, tail);
    return pending;
  }
  function mergeSpace(space, id) {
    if (!space || !space.id || typeof space.id !== 'string' || (id && space.id !== id)
        || !Number.isSafeInteger(space.revision) || space.revision < 1) throw new Error('团队设置保存响应格式不正确，请刷新核对');
    // A list refresh may have observed a deletion while the write receipt was in transit.
    if (id ? !byId(id) : removedDuringCreate.has(space.id)) throw new Error('团队空间已移除，请刷新核对');
    accept(S.list.filter((item) => item.id !== space.id).concat(space), { preserveSyncError: true });
    return space;
  }
  async function create(body) {
    return write([createKey], async opts => {
      // The server assigns the ID. Track observed removals only until this receipt settles.
      removedDuringCreate = new Set();
      try {
        const r = await MH.api.post('/api/spaces', body, opts);
        return mergeSpace(r && r.space);
      } finally { removedDuringCreate = null; }
    });
  }
  async function patch(id, body) {
    if (!body || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) throw new Error('请重新打开团队设置，取得编辑基线版本');
    return write([id], async opts => {
      const r = await MH.api.patch('/api/spaces/' + encodeURIComponent(id), body, opts);
      return mergeSpace(r && r.space, id);
    });
  }
  async function remove(id) {
    const r = await write([id], async opts => {
      const result = await MH.api.del('/api/spaces/' + encodeURIComponent(id), undefined, opts);
      accept(S.list.filter(item => item.id !== id), { preserveSyncError: true });
      return result;
    });
    await M.refreshSessions().catch(reportSyncError);
    return r;
  }
  async function reorder(ids) {
    const order = ids.slice();
    await write([createKey, ...order], async opts => {
      const result = await MH.api.post('/api/spaces/reorder', { ids: order }, opts);
      if (!result || !Array.isArray(result.spaces)) throw new Error('团队空间排序响应格式不正确，请刷新核对');
      const sorted = new Map(result.spaces.map(item => [item.id, item]));
      accept(S.list.map(item => sorted.get(item.id) || item), { preserveSyncError: true });
    });
  }

  /* ---------- 头像：简单形状 + 一双眼睛；状态由调用方传入 ---------- */
  const memberMentionPattern = sp => MH.groupAddress.memberMentionPattern(sp);
  const addressPlan = (sp, text, id) => MH.groupAddress.plan(sp, text, id);
  // Return escaped text with marks only for exact team members. Input mirrors
  // stop after the last match, so typing a long suffix does not reflow it.
  function mentionHtml(text, sp, mode) {
    if (!sp?.members?.length || !/[@＠]/.test(text)) return null;
    let from = 0, out = '';
    for (const { member: named, all, start, end } of MH.groupAddress.mentions(sp, text)) {
      if (mode === 'exact' && (start || end !== text.length)) return null;
      const member = all ? sp : named;
      if (!member) continue;
      const color = all ? studioTone(sp.color, '#5B63B7') : memberColor(member, sp);
      out += esc(text.slice(from, start)) + '<span class="mh-mention" data-mention-id="' + esc(all ? 'all' : member.id) +
        '" style="--mention-color:' + color + '">' + esc(text.slice(start, end)) + '</span>';
      from = end;
    }
    if (!from) return null;
    return mode === 'input' ? out : out + esc(text.slice(from));
  }
  function avatar(m, size, state) {
    const s = size || 28;
    const shape = SHAPES.some((x) => x[0] === m.shape) ? m.shape : 'circle';
    const color = memberColor(m);
    const eng = m && m.engine ? ' data-engine="' + esc(m.engine) + '"' : '';
    return '<span class="sp-av sp-av-' + shape + (state ? ' is-' + state : '') + '"' + eng + ' style="--s:' + s + 'px;--c:' + color + '" aria-hidden="true">' +
      '<span class="sp-av-face"><i></i><i></i></span>' + (state && state !== 'idle' ? '<span class="sp-av-dot"></span>' : '') + '</span>';
  }
  function teamGlyph(space, cls) {
    return '<span class="sp-glyph is-studio' + (cls ? ' ' + cls : '') + '" style="--tc:' + esc(studioTone(space && space.color, '#5B63B7')) + '" aria-hidden="true">' + esc(glyphOf(space && space.name)) + '</span>';
  }
  /** 会话里实际参与过的团队成员（按首次出现去重，覆盖并行 @多人/@全体、接力、多轮切换成员、历史摘要与成员快照） */
  const sessionMembersCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function sessionMembers(sp, s) {
    if (!sp || !s) return [];
    const msgLen = Array.isArray(s.messages) ? s.messages.length : 0;
    const tasksLen = Array.isArray(M.tasks) ? M.tasks.length : 0;
    const wfLen = Array.isArray(M.workflows) ? M.workflows.length : 0;
    const kidsSize = M.children && typeof M.children.size === 'number' ? M.children.size : 0;
    const cacheKey = sp.id + ':' + (sp.revision || 0) + ':' + (s.rev ?? '') + ':' + msgLen + ':' + tasksLen + ':' + wfLen + ':' + kidsSize + ':' + (s.memberId || '') + ':' + (Array.isArray(s._memberIds) ? s._memberIds.join(',') : '');
    if (sessionMembersCache) {
      const hit = sessionMembersCache.get(s);
      if (hit && hit.key === cacheKey) return hit.out;
    }
    const out = [], seen = new Set();
    const pushSnap = (snap, fallbackEngine) => {
      if (!snap || typeof snap !== 'object') return;
      const id = snap.memberId || snap.id;
      if (!id || seen.has(id)) return;
      const live = member(sp, id);
      if (live) { seen.add(id); out.push(live); return; }
      if (snap.name) {
        seen.add(id);
        out.push({ id, name: snap.name, role: snap.role || '', color: snap.color || '', shape: snap.shape || 'circle', engine: snap.engine || fallbackEngine || 'codex' });
      }
    };
    const pushId = (id, snap, fallbackEngine) => {
      if (id && !seen.has(id)) {
        const live = member(sp, id);
        if (live) { seen.add(id); out.push(live); return; }
      }
      if (snap) pushSnap(snap, fallbackEngine);
    };
    if (typeof M.sessionWorkflows === 'function') {
      M.sessionWorkflows(s.id).forEach((w) => {
        (w && w.steps || []).forEach((step) => pushId(step && step.memberId, step && step.memberSnapshot, step && step.engine));
      });
    }
    if (typeof M.childrenOf === 'function') {
      M.childrenOf(s.id).forEach((c) => pushId(c && c.memberId, c && c.memberSnapshot, c && c.engine));
    }
    (s.messages || []).forEach((m) => {
      if (!m || m.role !== 'agent') return;
      pushId(m.memberId, m.memberSnapshot, m.engine);
    });
    if (Array.isArray(s._memberIds)) {
      s._memberIds.forEach((id) => pushId(id));
    }
    if (typeof M.sessionTasks === 'function') {
      M.sessionTasks(s.id).forEach((t) => pushId((t && t.memberId) || (t && t.input && t.input.memberId), t && t.memberSnapshot, t && t.engine));
    }
    pushId(s.memberId);
    if (sessionMembersCache) sessionMembersCache.set(s, { key: cacheKey, out });
    return out;
  }
  /** 成员当前状态：它最近一个会话的状态 */
  function hasBlockingPending(msg) {
    const ap = msg.approvals;
    if (ap && ap.length) {
      for (let i = 0; i < ap.length; i++) if (ap[i] && ap[i].status === 'pending') return true;
    }
    const ui = msg.userInputs;
    if (ui && ui.length) {
      for (let i = 0; i < ui.length; i++) if (ui[i] && ui[i].status === 'pending' && ui[i].isBlocking !== false) return true;
    }
    const ir = msg.interactionRequests;
    if (ir && ir.length) {
      for (let i = 0; i < ir.length; i++) if (ir[i] && ir[i].status === 'pending' && ir[i].isBlocking !== false) return true;
    }
    return false;
  }
  function memberState(space, m) {
    let best = null;
    const list = M.sessions || [];
    const members = space.members || [];
    const mid = m.id;
    let sameEngineCount = 0;
    for (let i = 0; i < members.length; i++) {
      if (members[i] && members[i].engine === m.engine) sameEngineCount++;
    }
    for (let si = 0; si < list.length; si++) {
      const s = list[si];
      if (!s || s.spaceId !== space.id) continue;
      let ownAny = false, ownLive = false, ownWait = false;
      const msgs = s.messages;
      if (Array.isArray(msgs) && msgs.length) {
        for (let i = msgs.length - 1; i >= 0; i--) {
          const msg = msgs[i];
          if (!msg || msg.role !== 'agent' || msg.memberId !== mid) continue;
          ownAny = true;
          if (!ownLive && (msg.status === 'streaming' || msg.status === 'stopping')) ownLive = true;
          if (!ownWait && hasBlockingPending(msg)) { ownWait = true; break; }
          if (ownLive && !s.busy) break;
        }
      }
      if (ownWait) {
        if (!best || 3 > best.rank) best = { rank: 3, session: s, key: 'waiting' };
        continue;
      }
      if (ownLive) {
        if (!best || 2 > best.rank) best = { rank: 2, session: s, key: 'running' };
        continue;
      }
      const lastAg = typeof M.lastAgent === 'function' ? M.lastAgent(s) : null;
      const lastAgLive = Boolean(lastAg && (lastAg.status === 'streaming' || lastAg.status === 'stopping'));
      const uniqueEngineMember = lastAgLive && !lastAg.memberId && lastAg.engine === m.engine && sameEngineCount === 1;
      const liveMemberId = lastAgLive && lastAg.memberId
        ? lastAg.memberId
        : (uniqueEngineMember ? mid : (s.memberId || (lastAg && lastAg.memberId) || null));
      if (liveMemberId !== mid && !ownAny) continue;
      const k = M.sessionStatus(s).key;
      const rank = liveMemberId === mid
        ? (k === 'waiting' ? 3 : (k === 'running' || k === 'stopping' || k === 'queued') ? 2 : M.isUnread(s) ? 1 : 0)
        : (M.isUnread(s) ? 1 : 0);
      if (!best || rank > best.rank) best = { rank, session: s, key: k };
    }
    if (!best || !best.rank) return { key: 'idle', word: '空闲', session: best && best.session };
    return best.rank === 3 ? { key: 'wait', word: '等你处理', session: best.session } : best.rank === 2 ? { key: 'work', word: '工作中', session: best.session } : { key: 'done', word: '有新结果', session: best.session };
  }
  /** 空间 / 模式聚合活跃度：待确认、运行中、排队中、未读失败、未读完成 */
  const RECENT_ACTIVITY_WINDOW_MS = 48 * 60 * 60 * 1000;
  function sessionActivityIso(s) {
    if (!s) return '';
    if (typeof M.activityAt === 'function') return String(M.activityAt(s) || '');
    return String(s.lastActivityAt || s.createdAt || '');
  }
  function seenAtOf(id) {
    return (M.ui && M.ui.seen && M.ui.seen[id])
      || (MH.state && MH.state.seen && MH.state.seen[id])
      || null;
  }
  function isWithinRecentWindow(iso) {
    const ms = Date.parse(String(iso || ''));
    return Number.isFinite(ms) && (Date.now() - ms) <= RECENT_ACTIVITY_WINDOW_MS;
  }
  function isUnreadFresh(s) {
    if (!s || typeof M.isUnread !== 'function') return false;
    if (s.unread === true) return true;
    if (!M.isUnread(s)) return false;
    const act = sessionActivityIso(s);
    const seenAt = seenAtOf(s.id);
    if (seenAt && (!act || act <= String(seenAt))) return false;
    return isWithinRecentWindow(act);
  }
  function isUnseenFailure(s) {
    if (!s) return false;
    const act = sessionActivityIso(s);
    const key = s.id + '@' + act;
    if (M.ui && M.ui.dismissed && M.ui.dismissed[key]) return false;
    if (s.unread === true) return true;
    const seenAt = seenAtOf(s.id);
    if (seenAt && (!act || act <= String(seenAt))) return false;
    return isWithinRecentWindow(act);
  }
  function tallySessions(match) {
    let wait = 0, running = 0, queued = 0, failed = 0, unread = 0;
    const activeId = MH.state && MH.state.route && MH.state.route.name === 'task' ? MH.state.route.params.id : null;
    (M.sessions || []).forEach((s) => {
      if (!s || s.archived || s.parentSessionId || s.panelSideChatOf || !match(s)) return;
      if (typeof M.isDraftSession === 'function' && M.isDraftSession(s)) return;
      const k = M.sessionStatus(s).key;
      if (k === 'waiting') wait++;
      else if (k === 'running' || k === 'stopping') running++;
      else if (k === 'queued') queued++;
      else if ((k === 'failed' || k === 'interrupted' || k === 'paused') && (s.unread === true || s.id !== activeId) && isUnseenFailure(s)) failed++;
      else if ((s.unread === true || s.id !== activeId) && isUnreadFresh(s)) unread++;
    });
    const busy = running + queued;
    return { wait, live: busy > 0, running, queued, busy, failed, unread };
  }
  function spaceActivity(space) {
    if (!space) return { wait: 0, live: false, running: 0, queued: 0, busy: 0, failed: 0, unread: 0 };
    return tallySessions((s) => s.spaceId === space.id);
  }
  function personalActivity() {
    return tallySessions((s) => !sessionSpaceId(s));
  }
  function teamsActivity(exceptId) {
    let wait = 0, running = 0, queued = 0, failed = 0, unread = 0;
    S.list.forEach((sp) => {
      if (exceptId && sp.id === exceptId) return;
      const a = spaceActivity(sp);
      wait += a.wait;
      running += a.running;
      queued += a.queued;
      failed += a.failed;
      unread += a.unread;
    });
    const busy = running + queued;
    return { wait, live: busy > 0, running, queued, busy, failed, unread };
  }

  /* ================= 新建 / 设置弹窗 ================= */
  const uid = () => 'm_' + Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 8);
  function draftOf(space) {
    if (space) {
      const draft = JSON.parse(JSON.stringify({
        name: space.name, color: space.color, folders: space.folders, primaryFolder: space.primaryFolder,
        allowedModels: space.allowedModels, mode: space.mode, members: space.members,
        leadMemberId: space.leadMemberId, relayTeamId: space.relayTeamId,
        freeMaxTurns: Number.isSafeInteger(space.freeMaxTurns) ? space.freeMaxTurns : 6
      }));
      (draft.members || []).forEach(member => { if (!member.executionMode || member.executionMode === 'read-only') member.executionMode = 'project'; });
      return draft;
    }
    const first = M.projects[0] && M.projects[0].path;
    const pref = M.settings.defaultProject && M.projectByPath(M.settings.defaultProject) ? M.settings.defaultProject : first;
    return { name: '', color: COLORS[0], folders: pref ? [pref] : [], primaryFolder: pref || null, allowedModels: [], mode: 'free', members: [], leadMemberId: null, relayTeamId: null, freeMaxTurns: 6 };
  }
  /** 可选模型：有执行限制保障的引擎（不含 dsh）+ 已读取的模型目录；Pi 按来源与版本 */
  function modelChoices(project) {
    const groups = [];
    M.agents().filter((a) => a.state !== 'missing' && engineAllowed(a.id)).forEach((a) => {
      if (a.id === 'pi') {
        (M.modelSources || []).filter((src) => src.enabled !== false).forEach((src) => {
          const models = (src.models || []).filter((m) => m.enabled !== false && !m.hidden);
          if (!models.length) return;
          groups.push({ engine: 'pi', title: 'Pi · ' + (src.name || src.id), items: models.map((m) => ({ engine: 'pi', model: m.id, sourceConnectionId: src.id, sourceConnectionRevision: src.revision, label: m.name || m.id })) });
        });
        return;
      }
      const cat = M.modelCatalog(a.id, null, project);
      const models = cat && Array.isArray(cat.models) ? cat.models : [];
      const items = [{ engine: a.id, model: null, sourceConnectionId: null, sourceConnectionRevision: null, label: '默认模型' }]
        .concat(models.map((m) => ({ engine: a.id, model: m.id, sourceConnectionId: null, sourceConnectionRevision: null, label: m.name || m.id,
          ...(a.id === 'codex' && cat.identityVerification === 'pending' ? { disabled: true } : {}) })));
      const discovering = Boolean(cat && cat.discovery && cat.discovery.status === 'running');
      const loading = Boolean(cat && (cat.status === 'loading' || cat.status === 'refreshing' || (discovering && !models.length)));
      groups.push({ engine: a.id, title: a.name, items, loading });
    });
    return groups;
  }
  const bindingKey = (b) => JSON.stringify([b.engine, b.model || null, b.sourceConnectionId || null, b.sourceConnectionRevision == null ? null : b.sourceConnectionRevision]);

  function openEditor(spaceId, opts) {
    if (!S.supported) { openUnsupported(); return; }
    const editing = spaceId ? byId(spaceId) : null;
    if (spaceId && !editing) { MH.toast('团队空间不存在'); return; }
    const view = editing && opts && (opts.view === 'members' || opts.view === 'folders') ? opts.view : 'full';
    const d = draftOf(editing);
    // Defaults seed a new member once. Saved members and explicit model picks
    // remain independent of later changes to the engine's global preferences.
    function newMemberSettings(engine, picked) {
      const pref = M.settings.agentDefaults?.[engine] || {};
      const configured = { engine, model: pref.model || null,
        sourceConnectionId: engine === 'pi' ? pref.sourceConnectionId || null : null,
        sourceConnectionRevision: engine === 'pi' ? pref.sourceConnectionRevision || null : null };
      const supported = M.executionModes(engine);
      const validTeamMode = (m) => supported.includes(m) && ['project', 'full'].includes(m);
      const mode = validTeamMode(pref.executionMode)
        ? pref.executionMode
        : validTeamMode(M.settings.executionMode)
          ? M.settings.executionMode
          : supported.includes('project') ? 'project' : supported[0];
      const allowed = d.allowedModels.filter(x => x.engine === engine);
      const cat = engine === 'pi' ? null : M.modelCatalog(engine, null, d.primaryFolder);
      let choice = picked, meta;
      if (engine === 'pi') {
        const sources = (M.modelSources || []).filter(s => s.enabled !== false);
        const current = b => sources.find(s => s.id === b.sourceConnectionId && s.revision === b.sourceConnectionRevision)
          ?.models?.find(m => m.id === b.model && m.enabled !== false && !m.hidden);
        if (!choice && configured.model && modelAllowed(d, configured)) {
          // A stale source revision must not switch the member to another account.
          if (current(configured)) choice = configured;
        } else if (!choice && allowed.length) choice = allowed.find(current);
        else if (!choice) {
          const source = sources.find(s => s.models?.some(m => m.enabled !== false && !m.hidden));
          const model = source?.models.find(m => m.enabled !== false && !m.hidden);
          if (model) choice = { model: model.id, sourceConnectionId: source.id, sourceConnectionRevision: source.revision };
        }
        if (choice) meta = current(choice);
      } else {
        const usable = b => engine !== 'codex' || !b.model ||
          (cat?.identityVerification !== 'pending' && !M.codexModelSelectionIssue?.(b.model, d.primaryFolder));
        if (!choice) choice = modelAllowed(d, configured) && usable(configured) ? configured : allowed.find(usable);
        meta = cat?.models?.find(m => m.id === choice?.model);
      }
      const binding = { engine, model: choice?.model || null, sourceConnectionId: choice?.sourceConnectionId || null,
        sourceConnectionRevision: choice?.sourceConnectionRevision || null };
      const efforts = meta?.efforts?.length ? meta.efforts : meta?.supportedEfforts;
      const compatible = !efforts?.length || efforts.some(x => (x.id || x) === pref.effort);
      return { ...binding, effort: compatible && bindingKey(binding) === bindingKey(configured) ? pref.effort || null : null,
        executionMode: mode };
    }
    const expectedRevision = editing && editing.revision;
    let busy = false, editingMember = null, done = () => {};
    if (view === 'members' && opts && opts.editMemberId) {
      const idx = d.members.findIndex((m) => m.id === opts.editMemberId);
      if (idx >= 0) editingMember = { index: idx, data: JSON.parse(JSON.stringify(d.members[idx])) };
    }
    // 可选/次要区块支持收缩展开：默认收起「可用模型」（不限制模型时），其余可随时一键折叠
    const collapsed = { 2: false, 3: !d.allowedModels.length, 4: false, 5: false };
    // 打开时自动读取各引擎的模型目录（只读元数据，不调用模型；已缓存的直接命中）
    const loadSpaceModels = (folder) => {
      M.loadResourceProfiles?.(folder).catch(() => {});
      if (typeof M.loadModels === 'function') {
        M.agents().filter((a) => a.state !== 'missing' && engineAllowed(a.id) && a.id !== 'pi')
          .forEach((a) => Promise.resolve(M.loadModels(a.id, folder, null, { discover: true })).catch(() => {}));
      }
    };
    if (view !== 'folders') {
      loadSpaceModels(d.primaryFolder);
      if (M.agents().some((a) => a.id === 'pi') && typeof M.loadModelSources === 'function') M.loadModelSources({ cached: true }).catch(() => {});
    }

    const secSummary = (n) => {
      if (n === 2) return d.folders.length ? '已选 ' + d.folders.length + ' 个' + (d.primaryFolder ? ' · 默认：' + folderLabel(d.primaryFolder) : '') : '未选择';
      if (n === 3) return d.allowedModels.length ? '已限制 ' + d.allowedModels.length + ' 个模型' : '不限制（对话中随时切换）';
      if (n === 4) return (MODES[d.mode] || MODES.mention).title;
      if (n === 5) {
        if (!d.members.length) return '可创建后再加';
        const names = d.members.slice(0, 3).map((m) => m.name || MH.engineName(m.engine)).join('、');
        return d.members.length + ' 位 · ' + names + (d.members.length > 3 ? '…' : '');
      }
      return '';
    };
    const sec = (n, title, sub, body, tag, collapsible) => {
      const isCol = !!(collapsible && collapsed[n]);
      const sum = collapsible ? secSummary(n) : '';
      const head = collapsible
        ? '<div class="sp-sec-h"><button type="button" class="sp-sec-toggle" data-toggle-sec="' + n + '" aria-expanded="' + (!isCol) + '">' +
          '<span class="sp-sec-n">' + n + '</span>' +
          '<span class="sp-sec-meta"><span class="sp-sec-top"><b>' + esc(title) + (tag || '') + '</b>' + (sum ? '<span class="sp-sec-sum">' + esc(sum) + '</span>' : '') + '</span>' +
          '<span class="sp-sec-sub">' + esc(sub) + '</span></span>' +
          MH.icon('chevron-down', 'sp-sec-chev') + '</button></div>'
        : '<div class="sp-sec-h"><span class="sp-sec-n">' + n + '</span><div><b>' + esc(title) + (tag || '') + '</b><span>' + esc(sub) + '</span></div></div>';
      return '<section class="sp-sec' + (isCol ? ' is-collapsed' : '') + '" data-sec="' + n + '">' + head +
        '<div class="sp-sec-body"' + (isCol ? ' inert' : '') + '><div class="sp-sec-body-in">' + body + '</div></div></section>';
    };
    function nameHtml() {
      return '<div class="sp-name-row">' + teamGlyph({ name: d.name || '团', color: d.color }, 'is-lg') +
        '<input class="input grow" data-f="name" maxlength="24" placeholder="例如：前端小组" value="' + esc(d.name) + '" aria-label="团队名称">' +
        '<div class="sp-colors" role="radiogroup" aria-label="团队颜色">' + COLORS.map((c) => '<button type="button" class="sp-sw' + (c === d.color ? ' is-on' : '') + '" style="--c:' + c + '" data-color="' + c + '" role="radio" aria-checked="' + (c === d.color) + '" aria-label="' + c + '"></button>').join('') + '</div></div>';
    }
    function foldersHtml() {
      const paths = [];
      M.projects.forEach((p) => paths.push(p.path));
      d.folders.forEach((f) => { if (!paths.some((p) => M.nativeFolderPath(p) === M.nativeFolderPath(f))) paths.push(f); });
      const on = (p) => d.folders.some((f) => M.nativeFolderPath(f) === M.nativeFolderPath(p));
      // 已选中的文件夹排在前面，减少滚动
      const ordered = paths.slice().sort((a, b) => (on(b) ? 1 : 0) - (on(a) ? 1 : 0));
      const rows = ordered.map((p) => '<label class="sp-folder' + (on(p) ? ' is-on' : '') + '"><input type="checkbox" data-folder="' + esc(p) + '"' + (on(p) ? ' checked' : '') + '>' + MH.icon('folder', 'ic-sm') +
        '<span class="sp-folder-name">' + esc(folderLabel(p)) + '</span><span class="sp-folder-path" title="' + esc(p) + '">' + esc(p) + '</span>' +
        (on(p) ? (M.nativeFolderPath(d.primaryFolder) === M.nativeFolderPath(p) ? '<span class="sp-tag">默认</span>' : '<button type="button" class="link-btn sp-mk-primary" data-primary="' + esc(p) + '">设为默认</button>') : '') + '</label>').join('');
      return '<div class="sp-folders">' + (rows ? '<div class="sp-folders-list">' + rows + '</div>' : '<div class="sp-empty">还没有项目文件夹</div>') +
        '<button type="button" class="sp-add-folder" data-browse>' + MH.icon('folder-plus', 'ic-sm') + '添加文件夹…</button></div>';
    }
    function modelsHtml() {
      const groups = modelChoices(d.primaryFolder);
      const on = new Set(d.allowedModels.map(bindingKey));
      // 已保存但当前目录里没有的条目也要列出，避免保存时被悄悄丢掉
      const known = new Set();
      groups.forEach((g) => g.items.forEach((x) => known.add(bindingKey(x))));
      const extra = d.allowedModels.filter((b) => !known.has(bindingKey(b)));
      const item = (x) => { const k = bindingKey(x); return '<label class="sp-model' + (on.has(k) ? ' is-on' : '') + '"><input type="checkbox" data-model="' + esc(k) + '"' + (on.has(k) ? ' checked' : x.disabled ? ' disabled' : '') + '><span>' + esc(x.label || modelLabel(x)) + (x.disabled ? '（接入待核实）' : '') + '</span></label>'; };
      const readBtn = (g) => {
        if (g.engine === 'pi' || g.loading || (g.items.length > 1 && g.engine !== 'codex')) return '';
        return '<button type="button" class="link-btn sp-mread" data-discover="' + esc(g.engine) + '">' +
          (g.items.length > 1 ? '刷新模型列表' : '读取模型列表') + '</button>';
      };
      const html = groups.map((g) => '<div class="sp-mgroup"><div class="sp-mgroup-h">' + MH.tile(g.engine, 16) + esc(g.title) + (g.loading ? '<span class="spinner spinner-sm"></span>' : '') + readBtn(g) + '</div>' + g.items.map(item).join('') + '</div>').join('') +
        (extra.length ? '<div class="sp-mgroup"><div class="sp-mgroup-h">' + MH.icon('alert-triangle', 'ic-sm') + '当前目录里没有</div>' + extra.map((x) => item(Object.assign({ label: MH.engineName(x.engine) + ' · ' + (modelLabel(x) || '默认模型') }, x))).join('') + '</div>' : '');
      return '<div class="sp-models">' + (html || '<div class="sp-empty">没有可用于团队空间的智能体。团队空间只接受有执行限制保障的引擎。</div>') + '</div>' +
        '<p class="sp-note">' + (d.allowedModels.length ? '已选 ' + d.allowedModels.length + ' 个；成员和对话只能用这些模型。' : '一个都不选 = 不限制模型，进入团队后可在输入框随时自由切换各智能体的模型。') + 'DSH 等没有执行限制保障的引擎不能用于团队空间。</p>';
    }
    let lastFlowMode = d.mode === 'relay' ? 'relay' : 'lead';
    function modeHtml() {
      const teams = M.teams();
      const isFlow = d.mode === 'lead' || d.mode === 'relay';
      const maxTurns = Number.isSafeInteger(d.freeMaxTurns) ? d.freeMaxTurns : 6;
      const turnChoices = FREE_MAX_TURN_CHOICES.includes(maxTurns) ? FREE_MAX_TURN_CHOICES : FREE_MAX_TURN_CHOICES.concat([maxTurns]).sort((a, b) => a - b);
      const cards = MODE_CARDS.map((card) => {
        const on = card.key === 'flow' ? isFlow : d.mode === card.key;
        return '<button type="button" class="sp-mode' + (on ? ' is-on' : '') + '" data-mode="' + card.key + '" role="radio" aria-checked="' + on + '">' +
          MH.icon(card.icon, 'ic-sm') + '<b>' + esc(card.title) + '</b><span>' + esc(card.desc) + '</span></button>';
      }).join('');
      let sub = '';
      if (d.mode === 'free') {
        sub = '<div class="sp-mode-sub"><div class="sp-mode-row">' +
          '<label class="field-label" for="sp-free-turns">单轮自动协作上限</label>' +
          '<select class="select sp-free-turns" id="sp-free-turns" data-f="freeMaxTurns">' +
          turnChoices.map((n) => '<option value="' + n + '"' + (n === maxTurns ? ' selected' : '') + '>' + n + ' 轮' + (n === 6 ? '（默认）' : '') + '</option>').join('') +
          '</select></div>' +
          '<p class="sp-note">群内成员在同一对话中同时收到消息并实时并行回复，各自保持独立会话（成员工作说明仅首轮发送一次，不重复消耗上下文），自动同步同目录在忙动态，AI 可自由干活、切分支、监工或互 @ 接力。</p></div>';
      } else if (isFlow) {
        sub = '<div class="sp-mode-sub">' +
          '<div class="sp-flow-seg" role="radiogroup" aria-label="固定流程方式">' +
          '<button type="button" class="sp-flow-opt' + (d.mode === 'lead' ? ' is-on' : '') + '" data-flow-kind="lead" role="radio" aria-checked="' + (d.mode === 'lead') + '">' + MH.icon('flag', 'ic-sm') + '指定统筹成员</button>' +
          '<button type="button" class="sp-flow-opt' + (d.mode === 'relay' ? ' is-on' : '') + '" data-flow-kind="relay" role="radio" aria-checked="' + (d.mode === 'relay') + '">' + MH.icon('flow', 'ic-sm') + '按模板顺序接力</button>' +
          '</div>' +
          (d.mode === 'relay'
            ? '<div class="sp-relay"><label class="field-label" for="sp-relay">接力模板</label>' +
              (teams.length ? '<select class="select" id="sp-relay" data-f="relayTeamId"><option value="">（发送时再选）</option>' + teams.map((t) => '<option value="' + esc(t.id) + '"' + (t.id === d.relayTeamId ? ' selected' : '') + '>' + esc(t.name) + '</option>').join('') + '</select>'
                : '<div class="sp-empty">还没有协作团队模板。<a class="link-btn" href="#/teams" data-close>去创建</a></div>') + '</div>'
            : '<p class="sp-note">消息先交给统筹成员决定怎么做；在下面的成员里点选智能体并「设为统筹」。</p>') +
          '</div>';
      }
      return '<div class="sp-modes" role="radiogroup" aria-label="协作方式">' + cards + '</div>' + sub;
    }
    function quickAgentsHtml() {
      const eligible = M.agents().filter((a) => a.state !== 'missing' && engineInSpace({ allowedModels: d.allowedModels }, a.id));
      if (!eligible.length) return '';
      const chips = eligible.map((a) => {
        const count = d.members.filter((m) => m.engine === a.id).length;
        return '<button type="button" class="sp-qagent' + (count ? ' is-on' : '') + '" data-quick-agent="' + esc(a.id) + '" aria-pressed="' + (count > 0) + '">' +
          MH.tile(a.id, 18) + '<span>' + esc(a.name) + '</span>' +
          (count > 1 ? '<span class="sp-qagent-count">' + count + '</span>' : count ? MH.icon('check', 'sp-qagent-check') : '') + '</button>';
      }).join('');
      return '<div class="sp-quick"><span class="sp-quick-label">快速添加智能体（直接点选 2 个即可开始，进团队后随时在输入框切换各自模型；也可先创建后再加）</span>' +
        '<div class="sp-qagents">' + chips + '</div></div>';
    }
    function membersHtml() {
      const list = d.members.map((m, i) => '<div class="sp-mem" data-i="' + i + '">' + avatar(m, 30) +
        '<div class="sp-mem-main"><div class="sp-mem-top"><b>' + esc(m.name || '未命名') + '</b>' + (m.role ? '<span class="sp-mem-role">' + esc(m.role) + '</span>' : '') +
        (d.leadMemberId === m.id ? '<span class="sp-tag">统筹</span>' : '') + '</div>' +
        '<div class="sp-mem-line">' + MH.tile(m.engine, 14) + esc(MH.engineName(m.engine) + ' · ' + (modelLabel(m) || '默认模型') + ' · ' + MH.modeLabel(m.executionMode === 'full' ? 'full' : 'project')) + '</div></div>' +
        (d.mode === 'lead' && d.leadMemberId !== m.id ? '<button type="button" class="btn btn-plain btn-sm" data-lead="' + i + '">设为统筹</button>' : '') +
        '<button type="button" class="icon-btn icon-btn-sm" data-edit-mem="' + i + '" aria-label="编辑 ' + esc(m.name) + '">' + MH.icon('pencil') + '</button>' +
        '<button type="button" class="icon-btn icon-btn-sm" data-del-mem="' + i + '" aria-label="移除 ' + esc(m.name) + '">' + MH.icon('trash') + '</button></div>').join('');
      return quickAgentsHtml() + '<div class="sp-mems">' + list + (d.members.length < 12 ? '<button type="button" class="sp-add-folder" data-add-mem>' + MH.icon('plus', 'ic-sm') + '自定义成员（设置角色、模型或工作说明）</button>' : '') + '</div>' +
        (editingMember ? memberForm() : '');
    }
    function memberForm() {
      const m = editingMember.data;
      // 智能体和模型合成一个选择器：按智能体分组列出所有可用模型（Pi 按来源），可搜索
      const srcName = m.engine === 'pi' ? ((M.modelSource(m.sourceConnectionId) || {}).name || 'Pi') + ' · ' : '';
      const pickLabel = m.engine ? srcName + (modelLabel(m) || '默认模型') : '选择智能体和模型';
      const selectable = M.selectableModeOptions ? M.selectableModeOptions(m.engine) : ['project', 'full'];
      const supported = M.executionModes(m.engine);
      const modes = selectable.filter((k) => supported.includes(k));
      const curMode = M.normalizeExecutionMode ? M.normalizeExecutionMode(m.engine, m.executionMode) : (m.executionMode === 'full' ? 'full' : 'project');
      const hasExtra = !!(m.resourceRole || (m.brief && m.brief.trim()) || editingMember._moreOpen);
      return '<div class="sp-mem-form" role="group" aria-label="成员设置">' +
        '<div class="sp-mf-row"><div class="field grow"><label class="field-label" for="sp-mn">名字</label><input class="input" id="sp-mn" data-m="name" maxlength="24" value="' + esc(m.name) + '" placeholder="例如：小码"></div>' +
        '<div class="field grow"><label class="field-label" for="sp-mr">角色 <span class="t-3">（可选）</span></label><input class="input" id="sp-mr" data-m="role" maxlength="24" value="' + esc(m.role || '') + '" placeholder="例如：实现"></div></div>' +
        '<div class="sp-mf-row"><div class="field grow"><span class="field-label" id="sp-mpick-l">智能体与模型</span>' +
        '<button type="button" class="sp-mpick" data-mpick aria-haspopup="menu" aria-expanded="false" aria-labelledby="sp-mpick-l sp-mpick-v">' +
        (m.engine ? MH.tile(m.engine, 20) : MH.icon('bot')) + '<span class="sp-mpick-main" id="sp-mpick-v"><b>' + esc(m.engine ? MH.engineName(m.engine) : '未选择') + '</b><span>' + esc(pickLabel) + '</span></span>' +
        MH.icon('chevron-down', 'sp-mpick-chev') + '</button></div>' +
        '<div class="field"><label class="field-label" for="sp-mx">执行权限</label><select class="select" id="sp-mx" data-m="executionMode">' +
        modes.map((k) => '<option value="' + k + '"' + (k === curMode ? ' selected' : '') + '>' + esc(MH.modeLabel(k)) + '</option>').join('') + '</select></div></div>' +
        '<details class="sp-mf-more"' + (hasExtra ? ' open' : '') + '><summary>' + MH.icon('chevron-down') + '更多设置（资源库角色、外观、工作说明）</summary><div class="sp-mf-more-body">' +
        '<div class="field"><span class="field-label">资源库角色</span><div><button type="button" class="btn btn-secondary btn-sm" data-role-file>' +
        esc(m.resourceRole ? m.resourceRole.name : '选择角色文件') + '</button>' +
        (m.resourceRole ? ' <button type="button" class="quiet-btn" data-clear-role-file>移除引用</button>' : '') + '</div></div>' +
        '<div class="field"><span class="field-label">外观</span><div class="sp-look">' + COLORS.map((c) => '<button type="button" class="sp-sw is-sm' + (c === m.color ? ' is-on' : '') + '" style="--c:' + c + '" data-mcolor="' + c + '" aria-label="颜色 ' + c + '"></button>').join('') +
        '<span class="sp-look-sep"></span>' + SHAPES.map(([k, label]) => '<button type="button" class="sp-shape' + (k === m.shape ? ' is-on' : '') + '" data-mshape="' + k + '" aria-label="' + label + '" data-tip="' + label + '">' + avatar({ shape: k, color: m.color }, 18) + '</button>').join('') + '</div></div>' +
        '<div class="field"><label class="field-label" for="sp-mb">说明 <span class="t-3">（可选，最多 4000 字；会作为这位成员的工作说明）</span></label><textarea class="textarea" id="sp-mb" data-m="brief" maxlength="4000" rows="3" placeholder="它负责什么、要注意什么">' + esc(m.brief || '') + '</textarea></div>' +
        '</div></details>' +
        '<div class="sp-mf-foot"><button type="button" class="btn btn-secondary btn-sm" data-mem-cancel>取消</button><button type="button" class="btn btn-primary btn-sm" data-mem-ok>' + (editingMember.index == null ? '添加' : '完成') + '</button></div></div>';
    }
    const body = () => {
      if (view === 'members') return '<section class="sp-sec is-focused" data-sec="5">' + membersHtml() + '</section>';
      if (view === 'folders') return '<section class="sp-sec is-focused" data-sec="2">' + foldersHtml() + '</section>';
      return sec(1, '名称与颜色', '在模块栏里用这个颜色和首字显示。', nameHtml(), '', false) +
        sec(2, '工作文件夹', '团队里的对话只能在这些文件夹内运行；默认文件夹用于新对话。', foldersHtml(), uiOnlyTag('folders'), true) +
        sec(3, '可用模型（可选）', '不勾选则不限制模型，对话时可随时自由切换。', modelsHtml(), uiOnlyTag('allowedModels'), true) +
        sec(4, '协作方式', '团队里的消息怎么分给成员。', modeHtml(), '', true) +
        sec(5, '成员（可创建后再加）', '最多 12 位；可直接点选智能体，进团队后随时切换各自模型。', membersHtml(), '', true);
    };

    const modalTitle = view === 'members' ? '团队成员 · ' + editing.name : view === 'folders' ? '工作文件夹 · ' + editing.name : editing ? '团队设置' : '新建团队空间';
    const modalDesc = view === 'members'
      ? '点选智能体快速加入，或点成员编辑角色与工作说明；模型也可在对话输入框随时切换。'
      : view === 'folders'
        ? '团队里的对话只能在这些文件夹内运行；默认文件夹用于新对话。'
        : editing ? '' : '起个名字、点选几个智能体就能创建；工作文件夹、模型限制和详细角色都可以稍后再调。';
    const saveLabel = view === 'members' ? '保存成员' : view === 'folders' ? '保存文件夹' : editing ? '保存' : '创建团队';
    const modalFoot = view !== 'full'
      ? '<button class="btn btn-plain" type="button" data-open-full-settings>' + MH.icon('sliders', 'ic-sm') + '完整团队设置</button><span class="grow"></span>' +
        '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-save>' + saveLabel + '</button>'
      : (editing ? '<button class="btn btn-danger" type="button" data-del-space>删除团队</button><span class="grow"></span>' : '') +
        '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-save>' + saveLabel + '</button>';

    MH.modal({
      title: modalTitle, desc: modalDesc,
      width: view === 'full' ? 720 : 580, className: 'sp-modal' + (view !== 'full' ? ' is-focused' : ''),
      body: '<div class="sp-editor">' + body() + '</div><div class="field-error" role="alert" hidden></div>',
      foot: modalFoot,
      onMount(dlg, close) {
        const ed = dlg.querySelector('.sp-editor');
        const errEl = dlg.querySelector('.field-error');
        const showErr = (msg) => {
          errEl.textContent = msg || '';
          errEl.hidden = !msg;
          if (msg && typeof errEl.scrollIntoView === 'function') errEl.scrollIntoView({ block: 'nearest' });
        };
        const paint = (n) => {
          const scroll = dlg.querySelector('.modal-body');
          const top = scroll ? scroll.scrollTop : 0;
          const ae = document.activeElement;
          const focusKey = ae && ed.contains(ae) ? (ae.id || ae.dataset.f || '') : '';
          if (n) {
            const old = ed.querySelector('[data-sec="' + n + '"]');
            const tmp = document.createElement('div'); tmp.innerHTML = body();
            const fresh = tmp.querySelector('[data-sec="' + n + '"]');
            if (old && fresh) old.replaceWith(fresh);
          } else ed.innerHTML = body();
          if (scroll) scroll.scrollTop = top;
          if (focusKey) { const f = ed.querySelector('#' + CSS.escape(focusKey)) || ed.querySelector('[data-f="' + focusKey + '"]'); if (f) f.focus({ preventScroll: true }); }
        };
        const offs = [
          ...['models', 'modelSources', 'projects'].map((evt) => MH.on(evt, () => { if (dlg.isConnected && !editingMember) { paint(3); if (evt === 'models' || evt === 'modelSources') paint(5); } })),
          MH.on('connections', () => { if (!dlg.isConnected) return; loadSpaceModels(d.primaryFolder); if (!editingMember) { paint(3); paint(5); } })
        ];
        done = () => { offs.forEach((f) => f()); offs.length = 0; };
        const syncMember = () => {
          if (!editingMember) return;
          const m = editingMember.data;
          const more = ed.querySelector('.sp-mf-more');
          if (more && typeof more.open === 'boolean') editingMember._moreOpen = more.open;
          ed.querySelectorAll('[data-m]').forEach((x) => { m[x.dataset.m] = x.value; });
        };
        const commitEditingMember = () => {
          syncMember();
          const m = editingMember.data;
          m.name = String(m.name || '').trim(); m.role = String(m.role || '').trim();
          if (!m.name) return '请给正在编辑的成员起个名字（或点成员区「取消」跳过）';
          if (!m.engine) return '请为成员选择智能体';
          if (m.engine === 'pi' && (!m.sourceConnectionId || !m.model)) return 'Pi 成员需要选择模型来源和模型';
          const issue = m.engine === 'codex' && M.codexModelSelectionIssue?.(m.model, d.primaryFolder);
          if (issue) return issue;
          if (!modelAllowed({ allowedModels: d.allowedModels }, m)) return '该模型不在团队空间允许的范围内';
          if (editingMember.index == null) d.members.push(m); else d.members[editingMember.index] = m;
          if (d.mode === 'lead' && !d.leadMemberId) d.leadMemberId = m.id;
          editingMember = null;
          return '';
        };
        /** 成员的「智能体与模型」菜单：所有能进团队空间的智能体，每个一组；白名单非空时只列白名单 */
        const memberModelItems = () => {
          const m = editingMember.data, items = [];
          const limited = d.allowedModels.length > 0;
          const groups = modelChoices(d.primaryFolder).filter((g) => !limited || d.allowedModels.some((x) => x.engine === g.engine));
          groups.forEach((g) => {
            const list = limited ? g.items.filter((x) => modelAllowed({ allowedModels: d.allowedModels }, x)) : g.items;
            // 白名单里有、目录里暂时没有的条目也列出来，避免选不到
            if (limited) d.allowedModels.filter((x) => x.engine === g.engine && !list.some((y) => bindingKey(y) === bindingKey(x)))
              .forEach((x) => list.push(Object.assign({ label: modelLabel(x) || '默认模型',
                issue: x.engine === 'codex' && M.codexModelSelectionIssue?.(x.model, d.primaryFolder),
                disabled: x.engine === 'codex' && !!x.model && M.modelCatalog('codex', null, d.primaryFolder)?.identityVerification === 'pending' }, x)));
            if (!list.length && !g.loading) return;
            items.push({ type: 'label', title: g.title });
            list.forEach((x) => {
              items.push({ id: bindingKey(x), binding: x, icon: MH.tile(x.engine, 16), title: x.label || modelLabel(x) || '默认模型',
                disabled: !!(x.disabled || x.issue), desc: x.issue || (x.disabled ? '正在核对当前接入' : x.model ? '' : '使用 ' + MH.engineName(x.engine) + ' 当前配置的模型'),
                keywords: MH.engineName(x.engine) + ' ' + (x.model || ''), checked: bindingKey(x) === bindingKey(m) });
            });
            if (g.loading) items.push({ id: '__loading:' + g.engine, title: '正在读取模型列表…', icon: '<span class="spinner spinner-sm"></span>', disabled: true });
          });
          // 成员现在用的模型不在任何一组里（智能体暂时没检测到、目录还没读到）：放在最上面标「当前」，不让它从界面上消失
          if (m.engine && !items.some((x) => x.checked)) {
            items.unshift({ id: bindingKey(m), binding: Object.assign({}, m), icon: MH.tile(m.engine, 16), title: MH.engineName(m.engine) + ' · ' + (modelLabel(m) || '默认模型'),
              desc: (m.engine === 'codex' && M.codexModelSelectionIssue?.(m.model, d.primaryFolder)) || '当前设置暂未在模型列表中列出', disabled: true, checked: true }, { type: 'sep' });
          }
          if (!items.some((x) => x.binding)) items.push({ id: '__none', title: limited ? '可用模型里没有能进团队的智能体' : '没有可用于团队空间的智能体', disabled: true });
          // 团队限制了可用模型时说清楚为什么只看到这些，以及去哪里放开
          if (limited) items.unshift({ type: 'html', html: '<div class="menu-empty">只列出上面「可用模型」里勾选的 ' + d.allowedModels.length + ' 个；要换其他智能体，先在那里勾选，或全部取消勾选表示不限</div>' });
          if (M.agents().some((a) => a.id === 'pi')) items.push({ type: 'sep' }, { id: '__sources', title: '管理 Pi 模型来源', icon: MH.icon('gear') });
          return items;
        };
        const openMemberModels = (btn) => {
          syncMember();
          // 打开时读取各智能体的模型目录（只读元数据，不调用模型）
          // 打开选择器是一次明确的「看看有哪些模型」：没有目录的智能体向引擎读取一次模型元数据
          if (typeof M.loadModels === 'function') {
            M.agents().filter((a) => a.state !== 'missing' && engineAllowed(a.id) && a.id !== 'pi').forEach((a) => Promise.resolve(M.loadModels(a.id, d.primaryFolder, null, { discover: true })).catch(() => {}));
          }
          if (M.agents().some((a) => a.id === 'pi') && typeof M.loadModelSources === 'function') Promise.resolve(M.loadModelSources({ cached: true })).catch(() => {});
          let menuEl = null, sig = '';
          const repaint = () => {
            if (!menuEl || !menuEl.isConnected || !MH.menu.isOpen() || MH.menu.anchor() !== btn) return;
            const next = memberModelItems(), s = JSON.stringify(next.map((x) => [x.id, x.title, x.checked, x.disabled]));
            if (s !== sig) { sig = s; MH.menu.update(next, { expectedAnchor: btn, expectedElement: menuEl }); }
          };
          const offs = ['models', 'modelSources'].map((e) => MH.on(e, repaint));
          const items = memberModelItems(); sig = JSON.stringify(items.map((x) => [x.id, x.title, x.checked, x.disabled]));
          MH.menu.open(btn, {
            items, width: 360, maxHeight: 440, align: 'start', className: 'sp-mpick-menu', label: '选择智能体与模型', search: true, placeholder: '搜索智能体或模型',
            onOpen: (el) => { menuEl = el; }, onClose: () => offs.forEach((f) => f()),
            onSelect: (it) => {
              if (it.id === '__sources') { close(); MH.go('#/settings/model-sources'); return; }
              if (!it.binding || !editingMember) return false;
              const m = editingMember.data, b = it.binding;
              if (b.engine === 'codex' && b.model && (M.modelCatalog('codex', null, d.primaryFolder)?.identityVerification === 'pending' || M.codexModelSelectionIssue?.(b.model, d.primaryFolder))) {
                showErr('当前 Codex 目录已变化，请重新选择成员模型'); return;
              }
              if (m.engine !== b.engine && editingMember.index == null) {
                const defaults = newMemberSettings(b.engine, b);
                m.executionMode = defaults.executionMode;
                m.effort = defaults.effort;
              } else if (bindingKey(m) !== bindingKey(b)) {
                if (m.engine !== b.engine) m.executionMode = M.normalizeExecutionMode ? M.normalizeExecutionMode(b.engine, m.executionMode) : (m.executionMode === 'full' ? 'full' : 'project');
                m.effort = null;
              }
              Object.assign(m, { engine: b.engine, model: b.model || null, sourceConnectionId: b.engine === 'pi' ? b.sourceConnectionId : null, sourceConnectionRevision: b.engine === 'pi' ? b.sourceConnectionRevision : null });
              paint(5);
              const again = ed.querySelector('[data-mpick]'); if (again) again.focus({ preventScroll: true });
            }
          });
        };
        ed.addEventListener('input', (e) => {
          const f = e.target.dataset.f;
          if (f === 'name') {
            d.name = e.target.value;
            const g = ed.querySelector('.sp-name-row .sp-glyph'); if (g) g.textContent = glyphOf(d.name);
            if (!errEl.hidden) showErr('');
          } else if (e.target.dataset.m && !errEl.hidden) showErr('');
        });
        ed.addEventListener('change', (e) => {
          const t = e.target;
          if (t.dataset.folder != null) {
            const p = t.dataset.folder;
            const prevPrimary = d.primaryFolder;
            if (t.checked) { if (!d.folders.some((f) => M.nativeFolderPath(f) === M.nativeFolderPath(p))) d.folders.push(p); }
            else d.folders = d.folders.filter((f) => M.nativeFolderPath(f) !== M.nativeFolderPath(p));
            if (!d.folders.some((f) => M.nativeFolderPath(f) === M.nativeFolderPath(d.primaryFolder))) d.primaryFolder = d.folders[0] || null;
            showErr('');
            paint(2);
            if (M.nativeFolderPath(prevPrimary) !== M.nativeFolderPath(d.primaryFolder)) { loadSpaceModels(d.primaryFolder); if (!editingMember) paint(3); }
          } else if (t.dataset.model != null) {
            const k = t.dataset.model;
            if (t.checked) { try { const [engine, model, sid, rev] = JSON.parse(k); d.allowedModels.push({ engine, model, sourceConnectionId: sid, sourceConnectionRevision: rev }); } catch (err) { /* 忽略 */ } }
            else d.allowedModels = d.allowedModels.filter((b) => bindingKey(b) !== k);
            paint(3);
            if (!editingMember) paint(5);
          } else if (t.dataset.f === 'relayTeamId') d.relayTeamId = t.value || null;
          else if (t.dataset.f === 'freeMaxTurns') {
            const n = parseInt(t.value, 10);
            if (Number.isSafeInteger(n) && n >= 1 && n <= 20) d.freeMaxTurns = n;
          }
          else if (t.dataset.m) syncMember();
        });
        const discoverSeqByEngine = Object.create(null);
        ed.addEventListener('click', (e) => {
          const b = e.target.closest('button, a');
          if (!b) return;
          if (b.dataset.toggleSec != null) {
            const n = +b.dataset.toggleSec;
            if (n === 5 && editingMember) syncMember();
            collapsed[n] = !collapsed[n];
            const secEl = ed.querySelector('[data-sec="' + n + '"]');
            if (secEl && secEl.classList && typeof secEl.querySelector === 'function') {
              secEl.classList.toggle('is-collapsed', !!collapsed[n]);
              if (typeof b.setAttribute === 'function') b.setAttribute('aria-expanded', String(!collapsed[n]));
              const bodyEl = secEl.querySelector('.sp-sec-body');
              if (bodyEl) bodyEl.inert = !!collapsed[n];
              const sumEl = secEl.querySelector('.sp-sec-sum');
              if (sumEl) sumEl.textContent = secSummary(n);
            } else {
              paint(n);
            }
            if (n === 3 && !collapsed[3]) loadSpaceModels(d.primaryFolder);
            return;
          }
          if (b.dataset.quickAgent != null) {
            const engine = b.dataset.quickAgent;
            showErr('');
            // 已添加过该智能体：点一次移除最后一个同引擎成员（想加多个同引擎成员用下方「自定义成员」）
            let existIdx = -1;
            for (let i = d.members.length - 1; i >= 0; i--) { if (d.members[i].engine === engine) { existIdx = i; break; } }
            if (existIdx >= 0) {
              const gone = d.members.splice(existIdx, 1)[0];
              if (gone && d.leadMemberId === gone.id) d.leadMemberId = d.members[0] ? d.members[0].id : null;
              if (editingMember && editingMember.index === existIdx) editingMember = null;
              paint(5);
              return;
            }
            if (d.members.length >= 12) { showErr('最多添加 12 位成员'); return; }
            const agent = M.agents().find((a) => a.id === engine);
            if (!agent || !engineInSpace(d, engine)) { showErr('该智能体不在团队允许的范围内'); return; }
            const initial = newMemberSettings(engine);
            if (engine === 'pi' && !initial.model) { showErr('Pi 模型或来源版本不可用，请在自定义成员中重新选择'); return; }
            if (!initial.executionMode || !modelAllowed(d, initial)) { showErr('当前没有可用的团队模型或权限，请核对配置'); return; }
            if (engine !== 'pi' && typeof M.loadModels === 'function') Promise.resolve(M.loadModels(engine, d.primaryFolder, null, { discover: true })).catch(() => {});
            const nextId = uid();
            const nextMem = {
              id: nextId, name: ((agent && agent.name) || MH.engineName(engine) || engine).slice(0, 24), role: '',
              ...initial, brief: '', botId: null,
              color: memberColor({ id: nextId, engine }, d), shape: SHAPES[d.members.length % SHAPES.length][0]
            };
            d.members.push(nextMem);
            if (d.mode === 'lead' && !d.leadMemberId) d.leadMemberId = nextMem.id;
            paint(5);
            return;
          }
          if (b.hasAttribute('data-mpick')) { openMemberModels(b); return; }
          if (b.hasAttribute('data-clear-role-file')) {
            syncMember(); delete editingMember.data.resourceRole; paint(5); return;
          }
          if (b.hasAttribute('data-role-file')) {
            syncMember();
            const editor = editingMember, project = d.primaryFolder;
            const current = () => dlg.isConnected && b.isConnected && editingMember === editor && project === d.primaryFolder;
            M.loadResourceProfiles(project).then(({ roles }) => {
              if (!current()) return;
              const items = roles.map(role => ({ id: role.id, title: role.name, desc: role.desc, resource: role }));
              if (!items.length) items.push({ id: '__none', title: '资源库中还没有角色文件', disabled: true });
              MH.menu.open(b, { label: '选择资源库角色', items, search: roles.length > 7, onSelect: item => {
                if (!item.resource || !current()) return;
                M.readResourceProfile(item.resource, project).then(profile => {
                  if (!current()) return;
                  syncMember();
                  editor.data.resourceRole = { scope: profile.scope, projectId: profile.projectId, name: profile.name, revision: profile.revision };
                  if (!editor.data.role) editor.data.role = profile.name.slice(0, 24);
                  if (!editor.data.name) editor.data.name = profile.name.slice(0, 24);
                  paint(5);
                }).catch(err => { if (current()) showErr(err.message); });
              } });
            }).catch(err => { if (current()) showErr(err.message); });
            return;
          }
          if (b.dataset.discover) {
            const engine = b.dataset.discover;
            const requestFolder = d.primaryFolder;
            const requestFolderKey = M.nativeFolderPath(requestFolder);
            const seq = (discoverSeqByEngine[engine] || 0) + 1;
            discoverSeqByEngine[engine] = seq;
            const stillCurrent = () => dlg.isConnected && M.nativeFolderPath(d.primaryFolder) === requestFolderKey && discoverSeqByEngine[engine] === seq;
            b.disabled = true; b.textContent = '正在读取…';
            const cur = typeof M.modelCatalog === 'function' ? M.modelCatalog(engine, null, requestFolder) : null;
            const dStatus = cur && cur.discovery && cur.discovery.status;
            const needsForce = engine === 'codex' || Boolean(cur && dStatus && !['not_started', 'running'].includes(dStatus));
            const req = needsForce && typeof M.refreshModels === 'function'
              ? M.refreshModels(engine, requestFolder, null)
              : M.loadModels(engine, requestFolder, null, { discover: true });
            Promise.resolve(req)
              .then((cat) => {
                if (!stillCurrent()) return;
                if (!editingMember) paint(3);
                const latest = (typeof M.modelCatalog === 'function' ? M.modelCatalog(engine, null, requestFolder) : null) || cat;
                const target = cat || latest;
                const disc = (target && target.discovery) || (latest && latest.discovery) || null;
                const rawErr = (target && target.error) || (disc && (disc.error || disc.message)) || (latest && latest.error) || null;
                const errMsg = typeof rawErr === 'string'
                  ? rawErr.trim()
                  : (rawErr && typeof rawErr === 'object' ? String(rawErr.message || rawErr.detail || rawErr.code || '').trim() : '');
                const discStatus = disc && disc.status || '';
                const identityPending = Boolean((target && target.identityVerification === 'pending') || (latest && latest.identityVerification === 'pending'));
                const failedStatus = Boolean((target && target.status === 'error')
                  || (latest && latest.status === 'error')
                  || ['failed', 'error', 'auth_required', 'unavailable', 'unsupported', 'timeout', 'cancelled'].includes(discStatus));
                if (errMsg || failedStatus) {
                  MH.toast(MH.engineName(engine) + '：' + (errMsg || '读取模型列表失败'), { icon: 'alert-circle' });
                } else if (identityPending && !(target && (target.models || []).length)) {
                  MH.toast(MH.engineName(engine) + ' 正在核对本机 CLI 身份，请稍后再试', { icon: 'info' });
                } else if (target && !(target.models || []).length) {
                  MH.toast(MH.engineName(engine) + ' 没有返回模型列表，可以保持默认模型');
                }
              })
              .catch((err) => {
                if (!stillCurrent()) return;
                MH.toast('读取失败：' + (err && err.message || '未知原因'), { icon: 'alert-circle' });
                if (!editingMember) paint(3);
              });
            return;
          }
          if (b.dataset.color) { d.color = b.dataset.color; paint(1); }
          else if (b.hasAttribute('data-primary')) {
            e.preventDefault();
            const prevPrimary = d.primaryFolder;
            d.primaryFolder = b.dataset.primary;
            paint(2);
            if (M.nativeFolderPath(prevPrimary) !== M.nativeFolderPath(d.primaryFolder)) { loadSpaceModels(d.primaryFolder); if (!editingMember) paint(3); }
          }
          else if (b.hasAttribute('data-browse')) {
            M.browseFolder().then((r) => {
              if (!r || !r.path || !dlg.isConnected) return;
              const prevPrimary = d.primaryFolder;
              if (!d.folders.some((f) => M.nativeFolderPath(f) === M.nativeFolderPath(r.path))) d.folders.push(r.path);
              if (!d.primaryFolder) d.primaryFolder = r.path;
              showErr('');
              paint(2);
              if (M.nativeFolderPath(prevPrimary) !== M.nativeFolderPath(d.primaryFolder)) { loadSpaceModels(d.primaryFolder); if (!editingMember) paint(3); }
            }).catch((err) => showErr(err.message));
          } else if (b.dataset.mode) {
            const picked = b.dataset.mode;
            if (picked === 'flow') {
              d.mode = (d.mode === 'lead' || d.mode === 'relay') ? d.mode : lastFlowMode;
            } else {
              d.mode = picked;
            }
            if (d.mode === 'lead' || d.mode === 'relay') lastFlowMode = d.mode;
            if (d.mode === 'lead' && !d.leadMemberId && d.members[0]) d.leadMemberId = d.members[0].id;
            showErr(''); paint(4); paint(5);
          } else if (b.dataset.flowKind) {
            d.mode = b.dataset.flowKind === 'relay' ? 'relay' : 'lead';
            lastFlowMode = d.mode;
            if (d.mode === 'lead' && !d.leadMemberId && d.members[0]) d.leadMemberId = d.members[0].id;
            showErr(''); paint(4); paint(5);
          }
          else if (b.hasAttribute('data-add-mem')) {
            const engine = (M.agents().find((a) => a.state !== 'missing' && engineInSpace({ allowedModels: d.allowedModels }, a.id)) || {}).id;
            if (!engine) { showErr('没有可用于团队空间的智能体'); return; }
            const nextId = uid();
            editingMember = { index: null, data: { id: nextId, name: '', role: '', ...newMemberSettings(engine),
              brief: '', botId: null, color: memberColor({ id: nextId, engine }, d), shape: SHAPES[d.members.length % SHAPES.length][0] } };
            collapsed[5] = false;
            paint(5);
            const n = ed.querySelector('#sp-mn'); if (n) n.focus();
          } else if (b.dataset.editMem != null) { collapsed[5] = false; editingMember = { index: +b.dataset.editMem, data: JSON.parse(JSON.stringify(d.members[+b.dataset.editMem])) }; paint(5); }
          else if (b.dataset.delMem != null) {
            const gone = d.members.splice(+b.dataset.delMem, 1)[0];
            if (gone && d.leadMemberId === gone.id) d.leadMemberId = d.members[0] ? d.members[0].id : null;
            editingMember = null; paint(5);
          } else if (b.dataset.lead != null) { d.leadMemberId = d.members[+b.dataset.lead].id; showErr(''); paint(5); }
          else if (b.dataset.mcolor) { syncMember(); editingMember.data.color = b.dataset.mcolor; paint(5); }
          else if (b.dataset.mshape) { syncMember(); editingMember.data.shape = b.dataset.mshape; paint(5); }
          else if (b.hasAttribute('data-mem-cancel')) {
            editingMember = null; showErr('');
            const formEl = ed.querySelector('.sp-mem-form');
            const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
            if (!reduced && formEl && typeof formEl.animate === 'function' && formEl.offsetHeight) {
              const h = formEl.offsetHeight;
              formEl.style.overflow = 'hidden';
              formEl.style.pointerEvents = 'none';
              const anim = formEl.animate([
                { opacity: 1, maxHeight: h + 'px', transform: 'none' },
                { opacity: 0, maxHeight: '0px', transform: 'translateY(-6px) scale(0.985)' }
              ], { duration: 170, easing: 'cubic-bezier(0.32, 0, 0.67, 0)', fill: 'forwards' });
              anim.onfinish = () => { if (dlg.isConnected && !editingMember) paint(5); };
            } else {
              paint(5);
            }
          }
          else if (b.hasAttribute('data-mem-ok')) {
            const err = commitEditingMember();
            if (err) { showErr(err); return; }
            showErr('');
            paint(5);
          }
        });
        dlg.querySelector('[data-save]').addEventListener('click', async () => {
          if (busy) return;
          if (editingMember) {
            syncMember();
            const m = editingMember.data;
            const hasInput = !!(String(m.name || '').trim() || String(m.role || '').trim() || String(m.brief || '').trim() || m.resourceRole);
            if (editingMember.index == null && !hasInput) {
              // 只是点开了空白的自定义成员表单：自动收起并继续创建，不再拦截
              editingMember = null;
              paint(5);
            } else {
              const err = commitEditingMember();
              if (err) {
                collapsed[5] = false;
                paint(5);
                showErr(err);
                const mn = ed.querySelector('#sp-mn');
                if (!String(m.name || '').trim() && mn) mn.focus();
                return;
              }
              paint(5);
            }
          }
          d.name = String(d.name || '').trim();
          if (!d.name) {
            showErr('请填写团队名称');
            const nf = ed.querySelector('[data-f="name"]');
            if (nf) { nf.scrollIntoView?.({ block: 'center' }); nf.focus(); }
            return;
          }
          if (!d.folders.length) {
            collapsed[2] = false; paint(2);
            showErr('至少选择一个工作文件夹');
            return;
          }
          if (d.mode === 'lead' && !d.leadMemberId) {
            collapsed[5] = false; paint(5);
            showErr('统筹分派需要先点选或添加一位成员作为统筹');
            return;
          }
          const payload = { name: d.name, color: d.color, folders: d.folders, primaryFolder: d.primaryFolder, allowedModels: d.allowedModels, mode: d.mode,
            freeMaxTurns: Number.isSafeInteger(d.freeMaxTurns) ? d.freeMaxTurns : 6,
            members: d.members.map((m) => ({ id: m.id, name: m.name, role: m.role || '', engine: m.engine, model: m.model || null, effort: m.effort || null, executionMode: m.executionMode,
              sourceConnectionId: m.engine === 'pi' ? m.sourceConnectionId : null, sourceConnectionRevision: m.engine === 'pi' ? m.sourceConnectionRevision : null, brief: m.brief || '', ...(m.resourceRole ? { resourceRole: m.resourceRole } : {}), botId: null, color: m.color, shape: m.shape })),
            leadMemberId: d.leadMemberId || null, relayTeamId: d.mode === 'relay' ? d.relayTeamId || null : d.relayTeamId || null };
          busy = true; showErr('');
          const btn = dlg.querySelector('[data-save]'); btn.disabled = true;
          try {
            if (editing) {
              const patchBody = view === 'members'
                ? { members: payload.members, leadMemberId: payload.leadMemberId, expectedRevision }
                : view === 'folders'
                  ? { folders: payload.folders, primaryFolder: payload.primaryFolder, expectedRevision }
                  : Object.assign({}, payload, { expectedRevision });
              await patch(editing.id, patchBody);
              MH.toast(view === 'members' ? '已保存团队成员' : view === 'folders' ? '已保存工作文件夹' : '已保存团队设置', { icon: 'check-circle' });
            }
            else { const sp = await create(payload); switchTo(sp.id); MH.toast('已创建团队「' + sp.name + '」', { icon: 'check-circle' }); }
            close();
          } catch (err) {
            if (conflict(err)) { showErr('团队设置已在别处修改。你的输入已保留，尚未保存；请另行记录后重新打开设置核对，不会自动覆盖新版本。'); return; }
            // 后端的中文消息原样显示（例如「folders[0] 不是已存在的目录」）
            showErr(err.message);
          } finally { busy = false; if (btn.isConnected) btn.disabled = false; }
        });
        const del = dlg.querySelector('[data-del-space]');
        if (del) del.addEventListener('click', () => { close(); confirmDelete(editing.id); });
        const openFull = dlg.querySelector('[data-open-full-settings]');
        if (openFull && editing) openFull.addEventListener('click', () => { close(); openEditor(editing.id); });
      },
      onClose() { done(); }
    });
  }
  function openMemberManager(spaceId, editMemberId) {
    const id = spaceId || (current() && current().id);
    if (!id) { openEditor(null); return; }
    openEditor(id, { view: 'members', editMemberId: editMemberId || null });
  }
  function openFolderManager(spaceId) {
    const id = spaceId || (current() && current().id);
    if (!id) { openEditor(null); return; }
    openEditor(id, { view: 'folders' });
  }
  /** 发消息前检查：如果有目标成员尚未选定具体模型，先弹窗让用户选定并保存，防止默认模型不可用导致收不到回复 */
  function pickMemberModels(spaceId, memberIds, project, options = {}) {
    const sp = byId(spaceId);
    const ids = Array.from(new Set(memberIds || [])).filter(Boolean);
    const replacing = ids.length === 1 && Object.prototype.hasOwnProperty.call(options, 'excludedModel');
    if (!sp || !ids.length) return Promise.resolve({ ok: !replacing, space: sp });
    const targets = ids.map((id) => member(sp, id)).filter(Boolean);
    if (!targets.length) return Promise.resolve({ ok: !replacing, space: sp });
    const folder = project || sp.primaryFolder;
    // 立即自动拉取所有待选成员的模型列表
    const nativeEngines = Array.from(new Set(targets.filter((m) => m.engine !== 'pi').map((m) => m.engine)));
    if (typeof M.loadModels === 'function') {
      nativeEngines.forEach((engine) => Promise.resolve(replacing && engine === 'codex' && M.refreshModels
        ? M.refreshModels(engine, folder, null) : M.loadModels(engine, folder, null, { discover: true })).catch(() => {}));
    }
    if (targets.some((m) => m.engine === 'pi') && typeof M.loadModelSources === 'function') {
      Promise.resolve(M.loadModelSources({ cached: true })).catch(() => {});
    }
    const choicesFor = (m) => {
      const limited = (sp.allowedModels || []).length > 0;
      if (m.engine === 'pi') {
        const out = [];
        (M.modelSources || []).filter((src) => src.enabled !== false).forEach((src) => {
          (src.models || []).filter((x) => x.enabled !== false && !x.hidden).forEach((x) => {
            const b = { engine: 'pi', model: x.id, sourceConnectionId: src.id, sourceConnectionRevision: src.revision };
            if (!limited || modelAllowed(sp, b)) out.push(Object.assign({ label: (src.name || src.id) + ' · ' + (x.name || x.id) }, b));
          });
        });
        return { items: out, loading: !M.modelSourcesLoaded && !out.length };
      }
      const cat = typeof M.modelCatalog === 'function' ? M.modelCatalog(m.engine, null, folder) : null;
      const models = cat && Array.isArray(cat.models) ? cat.models : [];
      const discovering = Boolean(cat && cat.discovery && cat.discovery.status === 'running');
      const loading = Boolean(cat && (cat.status === 'loading' || cat.status === 'refreshing' || (discovering && !models.length)));
      const pending = m.engine === 'codex' && cat?.identityVerification === 'pending';
      const rawOut = (pending ? [] : models).map((x) => {
        const base = x.name || x.id;
        return { engine: m.engine, model: x.id, sourceConnectionId: null, sourceConnectionRevision: null, base, label: base };
      }).filter((b) => !limited || modelAllowed(sp, b));
      const nameCounts = new Map();
      rawOut.forEach((b) => nameCounts.set(b.base, (nameCounts.get(b.base) || 0) + 1));
      const out = rawOut.map((b) => {
        if ((nameCounts.get(b.base) || 0) > 1 && b.model && b.model !== b.base) {
          const hit = MH.findModelVariantGroup ? MH.findModelVariantGroup(models, b.model) : null;
          const suffix = hit && hit.variant && hit.effortKey && MH.effortLabel ? MH.effortLabel(hit.effortKey) : b.model;
          return Object.assign({}, b, { label: b.base + ' · ' + suffix });
        }
        return b;
      });
      if (limited && !pending && !replacing) {
        sp.allowedModels.filter((b) => b.engine === m.engine && b.model && !out.some((y) => y.model === b.model) &&
          !(m.engine === 'codex' && M.codexModelSelectionIssue?.(b.model, folder)))
          .forEach((b) => out.push(Object.assign({ label: modelLabel(b) || b.model }, b)));
      }
      return { items: replacing ? out.filter(x => x.model !== options.excludedModel) : out, loading, currentModel: cat && cat.currentModel || null };
    };
    const picked = new Map();
    return new Promise((resolve) => {
      let settled = false, saving = false, cleanup = () => {};
      const finish = (res) => { if (settled) return; settled = true; cleanup(); resolve(res); };
      const rowsHtml = () => targets.map((m) => {
        const info = choicesFor(m);
        if (!replacing && !picked.has(m.id)) {
          const def = (info.currentModel && info.items.find((x) => x.model === info.currentModel)) || info.items[0] || null;
          if (def) picked.set(m.id, bindingKey(def));
        }
        const curKey = picked.get(m.id) || '';
        const allowDefault = m.engine !== 'pi' && (!replacing || !!options.excludedModel) && modelAllowed(sp, { engine: m.engine, model: null });
        const defaultOption = allowDefault ? '<option value="__default"' + (curKey === '__default' ? ' selected' : '') + '>使用 ' + esc(MH.engineName(m.engine)) + ' 引擎默认模型</option>' : '';
        const optionMarkup = info.items.length
          ? '<option value="">请选择模型…</option>' + defaultOption + info.items.map((x) => {
              const k = bindingKey(x);
              return '<option value="' + esc(k) + '"' + (k === curKey ? ' selected' : '') + '>' + esc(x.label) + '</option>';
            }).join('')
          : defaultOption || '<option value="">' + (info.loading ? '正在读取模型列表…' : '暂无可用模型') + '</option>';
        return '<div class="sp-mpick-row" data-mid="' + esc(m.id) + '">' + avatar(m, 28) +
          '<div class="sp-mpick-who"><b>' + esc(m.name) + '</b><span>' + MH.tile(m.engine, 13) + esc(MH.engineName(m.engine) + (m.role ? ' · ' + m.role : '')) + '</span></div>' +
          '<div class="sp-mpick-ctrl"><select class="select" data-pick-mem="' + esc(m.id) + '"' + (info.loading && !info.items.length && !allowDefault ? ' disabled' : '') + '>' + optionMarkup + '</select>' +
          (m.engine !== 'pi' ? '<button type="button" class="icon-btn icon-btn-sm" data-pick-refresh="' + esc(m.engine) + '" data-tip="刷新模型列表" aria-label="刷新模型列表">' + MH.icon('refresh', 'ic-sm') + '</button>' : '') +
          '</div></div>';
      }).join('');
      MH.modal({
        title: replacing ? '更换失败成员的模型' : '先为成员选定模型',
        desc: replacing ? '上次运行时 Codex 拒绝了该模型。请选择另一项并保存到成员设置，以继续这一步。' : '以下成员尚未指定模型。选定后会自动记住本次设置，并立即发送你的消息。',
        width: 540, className: 'sp-modal sp-model-gate',
        body: '<div class="sp-mpick-list">' + rowsHtml() + '</div><div class="field-error" role="alert" hidden></div>',
        foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-confirm-models>' + (replacing ? '保存并继续' : '确认并发送') + '</button>',
        onMount(dlg, close) {
          const listEl = dlg.querySelector('.sp-mpick-list');
          const errEl = dlg.querySelector('.field-error');
          const showErr = (msg) => { errEl.textContent = msg || ''; errEl.hidden = !msg; };
          const repaint = () => { if (dlg.isConnected && listEl) listEl.innerHTML = rowsHtml(); };
          const offs = ['models', 'modelSources'].map((evt) => MH.on(evt, repaint));
          cleanup = () => { offs.forEach((f) => f()); offs.length = 0; };
          listEl.addEventListener('change', (e) => {
            const sel = e.target;
            if (sel && sel.dataset && sel.dataset.pickMem) {
              picked.set(sel.dataset.pickMem, sel.value);
              showErr('');
            }
          });
          listEl.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-pick-refresh]');
            if (!btn) return;
            const engine = btn.dataset.pickRefresh;
            const req = typeof M.refreshModels === 'function' ? M.refreshModels(engine, folder, null) : M.loadModels(engine, folder, null, { discover: true });
            Promise.resolve(req).then(repaint, (err) => showErr(MH.engineName(engine) + '：' + (err && err.message || '读取模型列表失败')));
          });
          dlg.querySelector('[data-confirm-models]').addEventListener('click', async () => {
            if (saving) return;
            const updates = new Map();
            const escAttr = (v) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') ? CSS.escape(v) : String(v).replace(/["\\]/g, '\\$&');
            for (const m of targets) {
              const sel = listEl.querySelector('[data-pick-mem="' + escAttr(m.id) + '"]');
              const val = sel ? sel.value : (picked.get(m.id) || '');
              if (!val) {
                showErr('请先为「' + m.name + '」选择一个模型');
                if (sel) sel.focus();
                return;
              }
              if (val === '__default') {
                if (m.engine === 'pi' || (replacing && !options.excludedModel) || !modelAllowed(sp, { engine: m.engine, model: null })) {
                  showErr('该成员当前不能选择引擎默认模型'); return;
                }
                updates.set(m.id, { model: null, effort: null, sourceConnectionId: null, sourceConnectionRevision: null });
                continue;
              }
              try {
                if (!choicesFor(m).items.some(x => bindingKey(x) === val)) { showErr('模型目录已变化，请重新选择'); repaint(); return; }
                const [engine, model, sid, rev] = JSON.parse(val);
                updates.set(m.id, { engine, model: model || null, effort: null, sourceConnectionId: engine === 'pi' ? sid : null, sourceConnectionRevision: engine === 'pi' ? rev : null });
              } catch (_) {
                showErr('成员「' + m.name + '」的模型选项无效，请重新选择');
                return;
              }
            }
            saving = true; showErr('');
            const btn = dlg.querySelector('[data-confirm-models]'); btn.disabled = true;
            try {
              const saveWithLatest = async () => {
                const live = byId(spaceId);
                if (!live) throw new Error('团队空间不存在');
                for (const original of targets) {
                  const now = member(live, original.id);
                  const update = updates.get(original.id);
                  if (!now || bindingKey(now) !== bindingKey(original) || (now.effort || null) !== (original.effort || null) ||
                      !modelAllowed(live, { ...now, ...update })) throw new Error('成员模型或团队限制已变化，请重新打开模型选择器');
                }
                const nextMembers = (live.members || []).map((m) => updates.has(m.id) ? Object.assign({}, m, updates.get(m.id)) : m);
                return await patch(spaceId, { members: nextMembers, expectedRevision: live.revision });
              };
              let savedSpace;
              try { savedSpace = await saveWithLatest(); }
              catch (err) {
                if (err && err.status === 409) { await refresh().catch(() => {}); savedSpace = await saveWithLatest(); }
                else throw err;
              }
              finish({ ok: true, space: savedSpace });
              close();
            } catch (err) {
              showErr(err && err.message || '保存成员模型失败');
            } finally {
              saving = false;
              if (btn.isConnected) btn.disabled = false;
            }
          });
        },
        onClose() { finish({ ok: false }); }
      });
    });
  }
  function confirmDelete(id) {
    const sp = byId(id); if (!sp) return;
    const n = M.sessions.filter((s) => s.spaceId === id).length;
    MH.confirm({
      title: '删除团队「' + sp.name + '」？', desc: n ? '团队里的 ' + n + ' 个对话会移回个人空间，聊天记录不受影响。' : '团队里还没有对话。', ok: '删除团队', danger: true,
      onOk: () => remove(id).then((r) => MH.toast('已删除团队' + (r && r.detachedSessions ? '，' + r.detachedSessions + ' 个对话已移回个人空间' : ''), { icon: 'check-circle' }))
        .catch((err) => { if (!conflict(err)) MH.toast(err.message); })
    });
  }
  function openUnsupported() {
    MH.modal({
      title: '团队空间暂未启用', width: 460,
      desc: '当前连接的本地服务暂未开启多成员团队空间，更新服务后即可在此创建与管理协作团队。',
      body: '<ul class="sp-why"><li>团队拥有独立的工作文件夹与模型范围配置</li><li>团队内的对话与用量独立归档统计</li><li>成员支持自由群聊、统筹分派、按顺序接力或点名回答</li></ul>',
      foot: '<button class="btn btn-primary" type="button" data-close>知道了</button>'
    });
  }

  /* ---------- 菜单与动作 ---------- */
  A['space-switch'] = (el) => switchTo(el.dataset.id || null);
  /* ---------- 模式下拉（侧栏左上角，像 ChatGPT / Codex 的切换） ----------
     只有两项：对话 / 团队。这是模式切换，不在这里选具体团队；团队模式里侧栏顶部是团队列表（可编辑隐藏），完整管理在 #/spaces。 */
  let swAnchor = null, editing = false;
  const hiddenSet = () => new Set(MH.state.hiddenSpaces || []);
  const visibleList = () => { const h = hiddenSet(); return S.list.filter((sp) => !h.has(sp.id)); };
  function personalWait() { return personalActivity().wait; }
  function teamsWait(exceptId) { return teamsActivity(exceptId).wait; }
  function modeStatusSummary(act) {
    if (!act) return '';
    const parts = [];
    if (act.wait) parts.push(act.wait + ' 项待审批');
    if (act.running && parts.length < 2) parts.push(act.running + ' 项运行中');
    else if (act.queued && parts.length < 2) parts.push(act.queued + ' 项排队中');
    if (act.failed && parts.length < 2) parts.push(act.failed + ' 项失败');
    if (act.unread && parts.length < 2) parts.push(act.unread + ' 条未读');
    return parts.join(' · ');
  }
  function modeQuietCue(act, active) {
    if (!act || active) return '';
    if (act.running > 0) return '<span class="ws-mi-cue is-run" aria-label="' + act.running + ' 项运行中"><span class="spinner spinner-xs" aria-hidden="true"></span></span>';
    if (act.wait > 0) return '<span class="ws-mi-cue is-wait" aria-label="' + act.wait + ' 项待审批"></span>';
    if (act.failed > 0 || act.unread > 0) return '<span class="ws-mi-cue is-unread" aria-label="有未读动态"></span>';
    if (act.queued > 0) return '<span class="ws-mi-cue is-queue" aria-label="' + act.queued + ' 项排队中"></span>';
    return '';
  }
  function switcherItems() {
    const cur = current();
    const pAct = personalActivity();
    const tAct = S.supported ? teamsActivity(null) : { wait: 0, running: 0, queued: 0, busy: 0, failed: 0, unread: 0 };
    const pSummary = modeStatusSummary(pAct);
    const tSummary = S.supported ? modeStatusSummary(tAct) : '';
    const chatDesc = pSummary || '全部安静';
    const teamDesc = !S.supported
      ? '当前服务暂未开启团队空间'
      : (tSummary || (S.list.length ? S.list.length + ' 个团队' : '还没有团队'));
    return [
      { id: 'mode:chat', title: '对话', desc: chatDesc, checked: !cur, meta: modeQuietCue(pAct, !cur) },
      { id: 'mode:team', title: '团队', desc: teamDesc, checked: !!cur, meta: S.supported ? modeQuietCue(tAct, !!cur) : '' },
      { type: 'sep' },
      { id: 'manage', title: '管理团队' }
    ];
  }
  function closeSwitcher() { if (swAnchor && MH.menu.isOpen() && MH.menu.anchor() === swAnchor) MH.menu.close(true); swAnchor = null; }
  /** 切到团队模式：上次的团队 → 第一个没隐藏的 → 第一个；一个团队都没有时去团队管理页新建 */
  function enterTeamMode() {
    if (!S.supported) { openUnsupported(); return; }
    if (current()) return;
    const h = hiddenSet();
    const last = MH.state.lastSpace && byId(MH.state.lastSpace);
    const target = (last && !h.has(last.id) ? last : null) || visibleList()[0] || last || S.list[0];
    if (target) enter(target.id);
    else { MH.go('#/spaces'); setTimeout(() => openEditor(null), 120); }
  }
  function openSwitcher(btn) {
    if (!btn) btn = document.querySelector('[data-action="space-switcher"]');
    if (!btn) return;
    if (MH.notify && typeof MH.notify.close === 'function') MH.notify.close();
    swAnchor = btn;
    let menuEl = null, sig = '';
    const sign = (items) => JSON.stringify(items.map((x) => [x.id, x.desc, x.checked, x.meta]));
    const repaint = () => {
      if (!menuEl || !menuEl.isConnected || !MH.menu.isOpen() || MH.menu.anchor() !== btn) return;
      const next = switcherItems(), s = sign(next);
      if (s !== sig) { sig = s; MH.menu.update(next, { expectedAnchor: btn, expectedElement: menuEl }); }
    };
    const offs = ['spaces', 'sessions', 'tasks', 'seen'].map((e) => MH.on(e, repaint));
    const items = switcherItems(); sig = sign(items);
    btn.setAttribute('aria-expanded', 'true');
    MH.menu.open(btn, {
      items, width: 256, align: 'start', gap: 6, className: 'ws-menu', label: '切换模式',
      onOpen: (el) => { menuEl = el; },
      onClose: () => { offs.forEach((f) => f()); if (btn.isConnected) btn.setAttribute('aria-expanded', 'false'); if (swAnchor === btn) swAnchor = null; },
      onSelect: (it) => { if (it.id === 'mode:chat') enter(null); else if (it.id === 'mode:team') enterTeamMode(); else if (it.id === 'manage') MH.go('#/spaces'); }
    });
  }

  /* ---------- 团队模式侧栏顶部的团队列表 ----------
     每个团队一行（团队色块、名字、极简单一状态指示：运行中微转圈 / 待审批琥珀点 / 未读铜点）；悬停显示完整状态汇总。 */
  function teamsSectionOpen() {
    return editing || !(MH.state && MH.state.projOpen && MH.state.projOpen.__spaceTeams === false);
  }
  function teamRowStatusHtml(act, spName) {
    const tips = [];
    if (act.wait > 0) tips.push(act.wait + ' 项待审批');
    if (act.running > 0) tips.push(act.running + ' 项运行中');
    else if (act.queued > 0) tips.push(act.queued + ' 项排队中');
    if (act.failed > 0) tips.push(act.failed + ' 项失败');
    if (act.unread > 0) tips.push(act.unread + ' 条未读');
    let cue = '';
    if (act.running > 0) {
      cue = '<span class="sp-team-cue is-run" aria-hidden="true"><span class="spinner spinner-xs"></span></span>';
    } else if (act.wait > 0) {
      cue = '<span class="sp-team-cue is-wait" aria-hidden="true"></span>';
    } else if (act.failed > 0) {
      cue = '<span class="sp-team-cue is-err" aria-hidden="true"></span>';
    } else if (act.unread > 0) {
      cue = '<span class="sp-team-cue is-unread" aria-hidden="true"></span>';
    } else if (act.queued > 0) {
      cue = '<span class="sp-team-cue is-queue" aria-hidden="true"></span>';
    }
    return {
      html: cue ? '<span class="sp-team-meta">' + cue + '</span>' : '',
      aria: '团队「' + spName + '」' + (tips.length ? '，' + tips.join('，') : ''),
      tip: tips.length ? spName + ' · ' + tips.join(' · ') : ''
    };
  }
  function teamListHtml(cur) {
    const h = hiddenSet();
    const visible = S.list.filter((sp) => !h.has(sp.id) || (cur && cur.id === sp.id));
    const open = teamsSectionOpen();
    let otherWait = 0, otherRunning = 0, otherFailed = 0, otherUnread = 0;
    const rows = visible.map((sp) => {
      const on = !!(cur && cur.id === sp.id), act = spaceActivity(sp);
      if (!on) {
        otherWait += act.wait;
        otherRunning += act.running;
        otherFailed += act.failed;
        otherUnread += act.unread;
      }
      const st = (!on && !editing) ? teamRowStatusHtml(act, sp.name) : { html: '', aria: '团队「' + sp.name + '」', tip: '' };
      const hasAlert = !on && !editing && (act.wait > 0 || act.failed > 0 || act.running > 0 || act.unread > 0 || act.queued > 0);
      return '<div class="sp-team' + (on ? ' is-on' : '') + (hasAlert ? ' has-status' : '') + (editing ? ' is-jiggle' : '') + '" data-id="' + esc(sp.id) + '" data-ctx-action="space-menu"' +
        (!on && act.wait ? ' data-team-wait="' + act.wait + '"' : '') +
        (!on && act.running ? ' data-team-running="' + act.running + '"' : '') +
        (!on && act.unread ? ' data-team-unread="' + act.unread + '"' : '') +
        (!on && act.failed ? ' data-team-failed="' + act.failed + '"' : '') +
        ' style="--jd:' + ((S.list.indexOf(sp) % 3) * -0.09).toFixed(2) + 's">' +
        '<button class="sp-team-btn" type="button" data-action="space-open" data-id="' + esc(sp.id) + '"' + (on ? ' aria-current="true"' : '') + (editing ? ' tabindex="-1" aria-disabled="true"' : '') +
        (st.tip ? ' title="' + esc(st.tip) + '"' : '') +
        ' aria-label="' + esc(st.aria) + '">' + teamGlyph(sp, 'sp-team-glyph') + '<span class="sp-team-name">' + esc(sp.name) + '</span>' +
        st.html + '</button>' +
        (editing && !on ? '<button class="sp-team-x" type="button" data-action="space-hide" data-id="' + esc(sp.id) + '" aria-label="' + esc('从列表隐藏「' + sp.name + '」') + '" data-tip="从列表隐藏">' + MH.icon('x') + '</button>' : '') + '</div>';
    }).join('');
    const hidden = S.list.filter((sp) => h.has(sp.id) && !(cur && cur.id === sp.id)).length;
    const curBadge = !open && cur ? '<span class="sp-teams-cur" title="' + esc(cur.name) + '">' + teamGlyph(cur, 'sp-team-glyph-xs') + '<span>' + esc(cur.name) + '</span></span>' : '';
    const collapsedBadge = !open
      ? (otherWait
        ? '<span class="sp-team-n" title="' + esc('其他团队有 ' + otherWait + ' 项待审批') + '">' + (otherWait > 9 ? '9+' : otherWait) + '</span>'
        : otherRunning
          ? '<span class="sp-team-cue is-run" title="' + esc('其他团队有 ' + otherRunning + ' 项运行中') + '"><span class="spinner spinner-xs" aria-hidden="true"></span></span>'
          : otherFailed
            ? '<span class="sp-team-cue is-err" title="' + esc('其他团队有 ' + otherFailed + ' 项失败') + '"></span>'
            : otherUnread
              ? '<span class="sp-team-cue is-unread" title="' + esc('其他团队有 ' + otherUnread + ' 条未读') + '"></span>'
              : '')
      : '';
    return '<div class="sb-section sp-teams' + (editing ? ' is-editing' : '') + '" data-open="' + open + '"><div class="sb-label">' +
      '<button class="sb-label-btn sp-teams-toggle" type="button" data-action="toggle-space-teams" aria-expanded="' + open + '" aria-controls="sp-team-body" data-tip="' + (open ? '收起团队列表' : '展开团队列表') + '">' +
      '<span>团队</span>' + (visible.length > 1 ? '<span class="sp-teams-count">' + visible.length + '</span>' : '') + MH.icon('chevron-down') + curBadge + '</button>' +
      collapsedBadge +
      '<button class="sp-teams-edit" type="button" data-action="space-edit-list" aria-pressed="' + editing + '">' + (editing ? '完成' : '编辑') + '</button>' +
      '<button class="icon-btn icon-btn-xs" type="button" data-action="space-new" data-tip="新建团队" aria-label="新建团队">' + MH.icon('plus', 'ic-sm') + '</button></div>' +
      '<div class="sb-collapse sp-team-collapse" id="sp-team-body"' + (open ? '' : ' inert') + '><div>' +
      '<div class="sp-team-list">' + rows + '</div>' +
      '<a class="sp-teams-manage" href="#/spaces">' + (hidden ? '已隐藏 ' + hidden + ' 个 · ' : '') + '管理团队' + MH.icon('chevron-right', 'ic-xs') + '</a>' +
      '</div></div></div>';
  }
  function setEditing(on) {
    if (editing === !!on) return;
    editing = !!on;
    if (editing) { document.addEventListener('keydown', editKey, true); document.addEventListener('pointerdown', editOutside, true); }
    else { document.removeEventListener('keydown', editKey, true); document.removeEventListener('pointerdown', editOutside, true); }
    MH.refreshShell();
  }
  function editKey(e) { if (e.key === 'Escape' && !MH.menu.isOpen()) { e.preventDefault(); setEditing(false); const b = document.querySelector('.sp-teams-edit'); if (b) b.focus(); } }
  function editOutside(e) { if (!(e.target.closest && e.target.closest('.sp-teams, .toast, .menu'))) setEditing(false); }
  function setHidden(id, hide) {
    const h = hiddenSet();
    if (hide) h.add(id); else h.delete(id);
    MH.state.hiddenSpaces = S.list.map((sp) => sp.id).filter((x) => h.has(x)).concat(Array.from(h).filter((x) => !byId(x)));
    MH.save();
    MH.emit('spaces:hidden');
    MH.refreshShell();
  }
  A['space-open'] = (el) => { if (!editing) enter(el.dataset.id); };
  A['toggle-space-teams'] = (el) => {
    const hadFocus = document.activeElement === el;
    const open = el.getAttribute('aria-expanded') !== 'true';
    MH.state.projOpen = MH.state.projOpen || {};
    MH.state.projOpen.__spaceTeams = open;
    MH.save();
    if (!open && editing) setEditing(false);
    const sec = el.closest && el.closest('.sp-teams');
    el.setAttribute('aria-expanded', String(open));
    if (sec) { sec.dataset.open = String(open); const c = sec.querySelector('.sp-team-collapse'); if (c) c.inert = !open; }
    if (MH.renderSidebar) MH.renderSidebar(); else if (MH.refreshShell) MH.refreshShell();
    if (hadFocus) { const b = document.querySelector('[data-action="toggle-space-teams"]'); if (b) b.focus({ preventScroll: true }); }
  };
  A['space-edit-list'] = () => {
    if (!editing && MH.state && MH.state.projOpen && MH.state.projOpen.__spaceTeams === false) {
      MH.state.projOpen.__spaceTeams = true;
      MH.save();
    }
    setEditing(!editing);
  };
  A['space-hide'] = (el) => {
    const sp = byId(el.dataset.id); if (!sp) return;
    setHidden(sp.id, true);
    MH.toast('已从列表隐藏「' + sp.name + '」，团队没有删除', { icon: 'eye', action: { label: '撤销', run: () => setHidden(sp.id, false) } });
  };
  A['space-unhide'] = (el) => setHidden(el.dataset.id, false);
  function enter(id) {
    const next = id && byId(id) ? id : null;
    if ((MH.state.space || null) === next) return;
    const root = document.documentElement;
    const reduced = MH.motion && MH.motion.reduced();
    if (!reduced) { root.classList.remove('ws-entering'); void root.offsetWidth; root.classList.add('ws-entering'); setTimeout(() => root.classList.remove('ws-entering'), 420); }
    switchTo(next);
    const name = next ? byId(next).name : '个人对话';
    MH.toast('已切换到' + (next ? '团队「' + name + '」' : '个人对话'), { icon: next ? 'users' : 'user' });
  }
  A['space-switcher'] = (el) => openSwitcher(el);
  A['space-new'] = () => openEditor(null);
  A['space-settings'] = (el) => openEditor((el && el.dataset.id) || (current() && current().id));
  A['space-add-member'] = (el) => openMemberManager((el && el.dataset.id) || (current() && current().id), el && el.dataset.member);
  A['space-folders'] = (el) => openFolderManager((el && el.dataset.id) || (current() && current().id));
  A['space-menu'] = function (el, e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    teamMenu(el, el.dataset.id);
  };
  function copyText(text, done) {
    const ok = () => MH.toast(done, { icon: 'check-circle' });
    const fail = () => MH.toast('复制失败，浏览器没有给剪贴板权限');
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(ok, fail);
      return;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = String(text || '');
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand('copy');
      ta.remove();
      if (copied) ok(); else fail();
    } catch (_) {
      fail();
    }
  }
  function teamMenu(el, id) {
    const sp = byId(id); if (!sp) return;
    const idx = S.list.indexOf(sp);
    MH.menu.open(el, {
      items: [{ id: 'open', title: '进入团队', icon: MH.icon('arrow-right') }, { id: 'edit', title: '团队设置', icon: MH.icon('sliders') }, { id: 'members', title: '管理成员', icon: MH.icon('user-plus') },
        { id: 'copy-id', title: '复制团队 ID', icon: MH.icon('hash'), disabled: !sp.id, tip: sp.id || '' }, { type: 'sep' },
        { id: 'up', title: '上移', icon: MH.icon('arrow-up'), disabled: idx <= 0 }, { id: 'down', title: '下移', icon: MH.icon('arrow-down'), disabled: idx >= S.list.length - 1 },
        { type: 'sep' }, { id: 'del', title: '删除团队', icon: MH.icon('trash'), danger: true }],
      side: 'right', align: 'start', gap: 6, width: 180, label: sp.name,
      onOpen: (root) => {
        if (typeof window === 'undefined' || !root || !root.style || !el || typeof el.getBoundingClientRect !== 'function') return;
        const a = el.getBoundingClientRect();
        const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
        if (!vw || !vh || (!a.width && !a.height)) return;
        const pad = 8, gap = 6, mw = root.offsetWidth || 180, mh = root.offsetHeight || 160;
        const right = a.right + gap + mw <= vw - pad;
        const left = Math.round(right ? a.right + gap : Math.max(pad, a.left - gap - mw));
        const top = Math.round(Math.max(pad, Math.min(a.top - 4, vh - mh - pad)));
        const oy = Math.round(Math.max(14, Math.min((a.top + a.height / 2) - top, Math.max(14, mh - 14))));
        root.style.left = left + 'px';
        root.style.top = top + 'px';
        if (root.dataset) root.dataset.side = right ? 'right' : 'left';
        if (typeof root.style.setProperty === 'function') {
          root.style.setProperty('--origin', (right ? '0%' : '100%') + ' ' + oy + 'px');
          root.style.setProperty('--pop-x', right ? '-10px' : '10px');
          root.style.setProperty('--pop-y', '0px');
        }
      },
      onSelect: (it) => {
        if (it.id !== 'up' && it.id !== 'down') closeSwitcher();
        if (it.id === 'open') enter(sp.id);
        else if (it.id === 'edit') openEditor(sp.id);
        else if (it.id === 'members') openMemberManager(sp.id);
        else if (it.id === 'copy-id') copyText(sp.id, '已复制团队 ID：' + sp.id);
        else if (it.id === 'del') confirmDelete(sp.id);
        else if (it.id === 'up' || it.id === 'down') {
          const ids = S.list.map((x) => x.id), j = idx + (it.id === 'up' ? -1 : 1);
          [ids[idx], ids[j]] = [ids[j], ids[idx]];
          reorder(ids).catch((err) => MH.toast(err.message));
        }
      }
    });
  };
  A['space-unsupported'] = () => openUnsupported();
  A['space-member'] = function (el) {
    // 侧栏名册：点成员 = 新对话交给他
    const sp = current(); const m = member(sp, el.dataset.member); if (!m) return;
    A['new-task']();
    setTimeout(() => MH.emit('compose:member', m.id), 80);
  };

  MH.on('model:ready', () => {
    if (!(MH.state && MH.state.space) && S.loaded && S.list.length === 0) scheduleSync(350);
    else sync();
  });
  MH.on('spaces', () => MH.refreshShell && MH.refreshShell());
  MH.on('api:offline', () => { wasOffline = true; });
  MH.on('api:online', () => { if (wasOffline) { wasOffline = false; scheduleSync(0); } });
  // Visible home windows poll too; only one background read runs per window.
  document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(syncTimer); syncTimer = null; } else scheduleSync(0); });
  window.addEventListener('online', () => scheduleSync(0));
  window.addEventListener('pagehide', () => { suspended = true; clearTimeout(syncTimer); syncTimer = null; });
  window.addEventListener('pageshow', () => { suspended = false; scheduleSync(0); });

  MH.spaces = {
    state: S, accept, seed, refresh, loadCaps, current, byId, list: () => S.list, member, sessionSpaceId, inCurrent, inHere, attentionSplit,
    supported: () => S.supported === true, known: () => S.supported !== null, isEnforced, uiOnlyTag,
    engineAllowed, engineInSpace, modelAllowed, folderInSpace, modelLabel, folderLabel, avatar, memberColor, teamGlyph, glyphOf,
    memberMentionPattern, addressPlan, mentionHtml,
    memberState, sessionMembers, spaceActivity, personalActivity, teamsActivity, selectSpace, openSession, switchTo, openEditor, openMemberManager, openFolderManager, pickMemberModels, openUnsupported, create, patch, remove, reorder, MODES, remount,
    openSwitcher, closeSwitcher, enter, applyTheme, enterTeamMode, teamListHtml, setHidden, isHidden: (id) => hiddenSet().has(id), visibleList, confirmDelete,
    teamMenu: (el, id) => teamMenu(el, id), editing: () => editing
  };
})();
