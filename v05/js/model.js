/* 彗心 v05 · 客户端状态：从彗心本机服务读取，派生出会话状态、待审批、未读等；所有修改都走后端接口。 */
(function () {
  const MH = (window.MH = window.MH || {});
  const api = MH.api;
  const enc = encodeURIComponent;

  /* ================= 智能体展示信息（名称保留官方写法） ================= */
  const ENGINE_INFO = {
    pi: { name: 'Pi', vendor: '彗心', mark: 'code' },
    dsh: { name: 'DeepSeek Harness (DSH)', vendor: 'DSH', mark: 'terminal' },
    codex: { name: 'Codex', vendor: 'OpenAI', mark: 'chatgpt' },
    claude: { name: 'Claude Code', vendor: 'Anthropic', mark: 'claude' },
    grok: { name: 'Grok', vendor: 'xAI', mark: 'grok' },
    kimi: { name: 'Kimi Code', vendor: 'Moonshot', mark: 'kimi' },
    gemini: { name: 'Gemini CLI', vendor: 'Google', mark: 'gemini' },
    antigravity: { name: 'Antigravity', vendor: 'Google', mark: 'antigravity' },
    cursor: { name: 'Cursor', vendor: 'Cursor', mark: 'cursor' },
    copilot: { name: 'GitHub Copilot', vendor: 'GitHub', mark: 'copilot' },
    qwen: { name: 'Qwen Code', vendor: 'Alibaba', mark: 'qwen' },
    opencode: { name: 'OpenCode', vendor: 'OpenCode', mark: 'opencode' }
  };
  MH.ENGINE_INFO = ENGINE_INFO;
  MH.engineName = (id) => (ENGINE_INFO[id] && ENGINE_INFO[id].name) || (M.connection(id) && M.connection(id).name) || id || '智能体';
  const ENGINE_SHORT = {
    pi: 'Pi', dsh: 'DeepSeek', codex: 'Codex', claude: 'Claude', grok: 'Grok',
    kimi: 'Kimi', gemini: 'Gemini', antigravity: 'Antigravity', cursor: 'Cursor',
    copilot: 'Copilot', qwen: 'Qwen', opencode: 'OpenCode'
  };
  MH.engineShortName = (id) => ENGINE_SHORT[id] || MH.engineName(id);

  const EFFORT_LABEL = { off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高' };
  MH.effortLabel = (id) => (id ? EFFORT_LABEL[String(id).toLowerCase()] || id : '默认');

  /* 将平铺的「模型名 (Low/Medium/High/XHigh)」变体按模型族折叠展示，选中时原样透传原生 modelId */
  const VARIANT_EFFORT_INFO = {
    minimal: { key: 'minimal', en: 'Minimal', rank: 0 },
    low: { key: 'low', en: 'Low', rank: 1 },
    medium: { key: 'medium', en: 'Medium', rank: 2 },
    high: { key: 'high', en: 'High', rank: 3 },
    xhigh: { key: 'xhigh', en: 'Extra High', rank: 4 },
    'extra high': { key: 'xhigh', en: 'Extra High', rank: 4 },
    'extra-high': { key: 'xhigh', en: 'Extra High', rank: 4 },
    extra_high: { key: 'xhigh', en: 'Extra High', rank: 4 },
    extrahigh: { key: 'xhigh', en: 'Extra High', rank: 4 },
    max: { key: 'max', en: 'Max', rank: 5 }
  };
  const NAME_EFFORT_RE = /\s*\(\s*(minimal|low|medium|high|xhigh|extra[\s_-]*high|max)\s*\)\s*$/i;
  const ID_EFFORT_RE = /^(.*)[-_](minimal|low|medium|high|xhigh|extra[-_]?high|max)$/i;
  function normFamilySlug(str) {
    return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  }
  function parseModelEffortVariant(m) {
    if (!m || typeof m !== 'object') return null;
    if ((Array.isArray(m.supportedEfforts) && m.supportedEfforts.length) || (Array.isArray(m.efforts) && m.efforts.length)) return null;
    const rawName = String(m.name || m.id || '').trim();
    const rawId = String(m.id || m.model || '').trim();
    let baseName = '', rawEffort = '';
    const nm = rawName.match(NAME_EFFORT_RE);
    if (nm) {
      baseName = rawName.slice(0, nm.index).trim();
      rawEffort = nm[1].toLowerCase().replace(/\s+/g, ' ');
    } else {
      const im = rawId.match(ID_EFFORT_RE);
      if (im) {
        baseName = rawName.replace(ID_EFFORT_RE, '$1').trim() || im[1];
        rawEffort = im[2].toLowerCase();
      }
    }
    const info = VARIANT_EFFORT_INFO[rawEffort];
    if (!baseName || !info) return null;
    const idBase = rawId.replace(ID_EFFORT_RE, '$1');
    return { baseName, key: normFamilySlug(baseName), idKey: normFamilySlug(idBase), effortKey: info.key, effortEn: info.en, rank: info.rank, model: m };
  }
  const modelVariantGroupsCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  MH.groupModelVariants = function (models) {
    const list = Array.isArray(models) ? models : [];
    if (modelVariantGroupsCache && Array.isArray(models)) {
      const cached = modelVariantGroupsCache.get(models);
      if (cached && cached.len === list.length && (list.length === 0 || (cached.first === list[0] && cached.last === list[list.length - 1]))) {
        return cached.out;
      }
    }
    const buckets = new Map();
    const order = [];
    for (const m of list) {
      const parsed = parseModelEffortVariant(m);
      if (!parsed) {
        order.push({ isGroup: false, model: m });
        continue;
      }
      if (!buckets.has(parsed.key)) {
        const entry = { isGroup: true, key: parsed.key, idKey: parsed.idKey, baseName: parsed.baseName, variants: [], isDefault: false };
        buckets.set(parsed.key, entry);
        order.push(entry);
      }
      const g = buckets.get(parsed.key);
      if (!g.variants.some((v) => v.effortKey === parsed.effortKey)) {
        g.variants.push(parsed);
      } else {
        order.push({ isGroup: false, model: m });
      }
      if (m.isDefault) g.isDefault = true;
    }
    const activeGroups = [];
    for (const item of order) {
      if (item.isGroup && item.variants.length >= 2) {
        item.variants.sort((a, b) => a.rank - b.rank);
        activeGroups.push(item);
      }
    }
    const out = [];
    for (const item of order) {
      if (!item.isGroup) {
        // 如果 ACP 额外把无后缀的默认族 ID（如 gemini-4-neon）塞进了列表，而该族已有 2+ 档位组，避免重复显示裸项
        const m = item.model;
        const mSlug = normFamilySlug((m && (m.id || m.model)) || '');
        const nSlug = normFamilySlug((m && m.name) || '');
        const hasOwnEfforts = (Array.isArray(m && m.supportedEfforts) && m.supportedEfforts.length) || (Array.isArray(m && m.efforts) && m.efforts.length);
        const dupStub = !hasOwnEfforts && activeGroups.some((g) => (mSlug && (g.key === mSlug || g.idKey === mSlug)) || (nSlug && (g.key === nSlug || g.idKey === nSlug)));
        if (!dupStub) out.push(item);
        continue;
      }
      if (item.variants.length < 2) {
        out.push({ isGroup: false, model: item.variants[0].model });
      } else {
        out.push(item);
      }
    }
    if (modelVariantGroupsCache && Array.isArray(models)) {
      modelVariantGroupsCache.set(models, { len: list.length, first: list.length ? list[0] : null, last: list.length ? list[list.length - 1] : null, out });
    }
    return out;
  };
  MH.findModelVariantGroup = function (models, modelId) {
    if (!modelId || !Array.isArray(models) || !models.length) return null;
    const grouped = MH.groupModelVariants(models);
    for (const item of grouped) {
      if (!item.isGroup) continue;
      const exact = item.variants.find((v) => v.model.id === modelId || v.model.model === modelId);
      if (exact) return { group: item, variant: exact, baseName: item.baseName, effortKey: exact.effortKey, effortEn: exact.effortEn };
    }
    const slug = normFamilySlug(modelId);
    if (!slug) return null;
    for (const item of grouped) {
      if (!item.isGroup) continue;
      if (item.key === slug || (item.idKey && item.idKey === slug)) {
        return { group: item, variant: null, baseName: item.baseName, effortKey: null, effortEn: '' };
      }
    }
    return null;
  };
  const MODE_INFO = {
    'read-only': { label: '只读', desc: '只读取文件和运行只读命令，不修改项目', short: '不会修改文件', icon: 'shield' },
    project: { label: '请求批准', desc: '可以在所选项目里修改文件、运行命令；需要时会请你审批', short: '可以修改项目文件，需要时请你审批', icon: 'hand' },
    full: { label: '完全访问', desc: '直接读写文件并运行命令，不再逐次请求批准', short: '直接读写文件并运行命令，不再逐次审批', icon: 'alert-triangle' },
    native: { label: '原生策略', desc: '由 DSH 配置控制；彗心不提供只读或项目沙箱保证', short: '由 DSH 配置控制；彗心不提供只读或项目沙箱保证', icon: 'terminal' }
  };
  MH.MODE_INFO = MODE_INFO;
  MH.modeLabel = (m) => (MODE_INFO[m] || MODE_INFO['read-only']).label;

  /* ================= 时间 ================= */
  MH.ago = function (iso) {
    if (!iso) return '';
    const t = new Date(iso).getTime();
    if (!isFinite(t)) return '';
    const now = Date.now(), d = Math.max(0, now - t);
    if (d < 45e3) return '刚刚';
    if (d < 3600e3) return Math.round(d / 60e3) + ' 分钟前';
    const a = new Date(t), b = new Date(now);
    const sameDay = a.toDateString() === b.toDateString();
    const hm = String(a.getHours()).padStart(2, '0') + ':' + String(a.getMinutes()).padStart(2, '0');
    if (sameDay) return hm;
    const y = new Date(now - 864e5);
    if (a.toDateString() === y.toDateString()) return '昨天';
    if (d < 6 * 864e5) return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][a.getDay()];
    return (a.getMonth() + 1) + '月' + a.getDate() + '日';
  };
  MH.clockTime = function (iso) {
    if (!iso) return '';
    const a = new Date(iso);
    if (!isFinite(a.getTime())) return '';
    return String(a.getHours()).padStart(2, '0') + ':' + String(a.getMinutes()).padStart(2, '0');
  };
  MH.duration = function (ms) {
    if (ms == null || !isFinite(ms) || ms < 0) return '';
    const s = Math.round(ms / 1000);
    if (s < 60) return s + ' 秒';
    const m = Math.floor(s / 60), r = s % 60;
    if (m < 60) return m + ' 分' + (r ? ' ' + r + ' 秒' : '');
    return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分';
  };
  MH.tokens = (n) => (n == null ? '未知' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
  /** 一轮的整段输入。Pi 记的 inputTokens 不含缓存读写，Codex/Grok 的已经包含；直接显示会出现“输入 120（缓存 950）”。 */
  MH.promptTokens = (u) => {
    if (!u || !Number.isSafeInteger(u.inputTokens)) return null;
    const outside = u.inputIncludesCached === false || (u.inputIncludesCached == null && u.usageSource === 'pi_turn');
    return u.inputTokens + (outside ? ['cachedInputTokens', 'cacheWriteInputTokens'].reduce((sum, key) => sum + (Number.isSafeInteger(u[key]) ? u[key] : 0), 0) : 0);
  };
  MH.basename = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

  /* ================= 本地便利存储（仅界面偏好与已读兜底） ================= */
  const LS_SEEN = 'mh-v05-seen';
  let seenLocal = {};
  try { seenLocal = JSON.parse(localStorage.getItem(LS_SEEN) || '{}') || {}; } catch (e) { seenLocal = {}; }

  /* ================= 状态 ================= */
  const M = {
    ready: false,
    online: true,
    noModelCalls: false,
    healthStatus: 'idle',
    healthError: null,
    appUpdate: { supported: false, canRestart: false, available: false, restarting: false, bootId: null, fingerprint: null, backendChanged: false, frontendChanged: false, desktopChanged: false, changedCount: 0, changedFiles: [], detectedAt: null },
    promptsStatus: 'idle',
    promptsError: null,
    stateError: null,
    settings: {},
    connections: [],
    connectionsLoaded: false,
    harnesses: [],
    harnessesLoaded: false,
    cliVersions: { status: 'idle', rows: null, error: null, at: null },
    cliUpdateStates: {},
    projects: [],
    sessions: [],
    nativeSessions: [],
    nativeSessionGroups: [],
    nativeSessionGroupsLoaded: false,
    nativeFolderPreview: [],
    nativeDirectoryPartial: false,
    nativeSessionPages: {},
    nativeSessionEnginePages: {},
    nativeSessionStatuses: [],
    nativeSessionsLoading: false,
    nativeSessionsForceLoading: false,
    nativeSessionsError: false,
    nativeSessionsTruncated: false,
    nativeSessionCursor: null,
    tasks: [],
    tasksTruncated: false,
    get taskCount() { return this.tasksTruncated ? Math.max(snapshotTaskCount, this.tasks.length) : this.tasks.length; },
    workflows: [],
    prompts: [],
    ui: { seen: {}, dismissed: {} },
    models: {},
    modelSources: [],
    sourceModels: {},
    runtimes: [],
    runtimeWarnings: [],
    git: {},
    schedules: [],
    schedulesSupported: true,
    memoryPendingCount: 0,
    environment: null
  };
  MH.model = M;

  /* ================= 高性能惰性索引（O(1) 查找与分组，自动感知数组替换/变更，零过期风险） ================= */
  const idxVer = { sessions: 0, sessionNative: 0, sessionTitles: 0, tasks: 0, workflows: 0, projects: 0, prompts: 0, connections: 0, children: 0, harnesses: 0, cliVersions: 0, settings: 0 };
  const bumpIdx = (k) => {
    idxVer[k] = (idxVer[k] + 1) | 0;
    if (k === 'sessions') {
      idxVer.sessionNative = (idxVer.sessionNative + 1) | 0;
      idxVer.sessionTitles = (idxVer.sessionTitles + 1) | 0;
    }
  };
  function createChildrenMap() {
    const map = new Map();
    const rawSet = map.set.bind(map), rawDel = map.delete.bind(map), rawClr = map.clear.bind(map);
    map.set = function (k, v) {
      // Replacing a lane's snapshot need not regroup every other thread.
      // Still invalidate native-session lookups, which also use idxVer.children.
      const prev = childrenIndexCurrent(map) && map.get(k);
      rawSet(k, v);
      bumpIdx('children');
      if (prev && prev !== v && prev.parentSessionId === v?.parentSessionId && prev.stepIndex === v?.stepIndex) {
        const siblings = childrenIdx.byParent.get(prev.parentSessionId);
        const slot = siblings ? siblings.indexOf(prev) : -1;
        if (slot >= 0) {
          siblings[slot] = v;
          childrenIdx.ver = idxVer.children;
        }
      }
      return map;
    };
    map.delete = function (k) { const ok = rawDel(k); if (ok) bumpIdx('children'); return ok; };
    map.clear = function () { if (map.size) bumpIdx('children'); rawClr(); };
    return map;
  }
  const arrStillValid = (c, arr, ver) => c.arr === arr && c.ver === ver && c.len === arr.length &&
    (arr.length === 0 || (c.first === arr[0] && c.last === arr[arr.length - 1]));
  const sessionsIdx = { arr: null, ver: -1, len: -1, first: null, last: null, byId: new Map(), posById: new Map() };
  function ensureSessionsIdx() {
    const arr = M.sessions;
    if (arrStillValid(sessionsIdx, arr, idxVer.sessions)) return sessionsIdx;
    const byId = new Map(), posById = new Map();
    for (let i = 0; i < arr.length; i++) {
      const s = arr[i];
      if (s && s.id) { byId.set(s.id, s); posById.set(s.id, i); }
    }
    sessionsIdx.arr = arr; sessionsIdx.ver = idxVer.sessions; sessionsIdx.len = arr.length;
    sessionsIdx.first = arr.length ? arr[0] : null; sessionsIdx.last = arr.length ? arr[arr.length - 1] : null;
    sessionsIdx.byId = byId; sessionsIdx.posById = posById;
    return sessionsIdx;
  }
  const tasksIdx = { arr: null, ver: -1, len: -1, first: null, last: null, byId: new Map(), posById: new Map(), bySession: new Map(), active: [], queued: [] };
  function ensureTasksIdx() {
    const arr = M.tasks;
    if (arrStillValid(tasksIdx, arr, idxVer.tasks)) return tasksIdx;
    const byId = new Map(), posById = new Map(), bySession = new Map(), active = [], queued = [];
    for (let i = 0; i < arr.length; i++) {
      const t = arr[i];
      if (!t) continue;
      if (t.id) { byId.set(t.id, t); posById.set(t.id, i); }
      if (t.status === 'running' || t.status === 'stopping') active.push(t);
      else if (t.status === 'queued') queued.push(t);
      if (t.sessionId) {
        let bucket = bySession.get(t.sessionId);
        if (!bucket) { bucket = []; bySession.set(t.sessionId, bucket); }
        bucket.push(t);
      }
    }
    tasksIdx.arr = arr; tasksIdx.ver = idxVer.tasks; tasksIdx.len = arr.length;
    tasksIdx.first = arr.length ? arr[0] : null; tasksIdx.last = arr.length ? arr[arr.length - 1] : null;
    tasksIdx.byId = byId; tasksIdx.posById = posById; tasksIdx.bySession = bySession;
    tasksIdx.active = active; tasksIdx.queued = queued;
    return tasksIdx;
  }
  const workflowsIdx = { arr: null, ver: -1, len: -1, first: null, last: null, byId: new Map(), bySession: new Map() };
  function ensureWorkflowsIdx() {
    const arr = M.workflows;
    if (arrStillValid(workflowsIdx, arr, idxVer.workflows)) return workflowsIdx;
    const byId = new Map(), bySession = new Map();
    for (let i = 0; i < arr.length; i++) {
      const w = arr[i];
      if (!w) continue;
      if (w.id) byId.set(w.id, w);
      if (w.sessionId) {
        let bucket = bySession.get(w.sessionId);
        if (!bucket) { bucket = []; bySession.set(w.sessionId, bucket); }
        bucket.push(w);
      }
    }
    bySession.forEach((bucket) => {
      if (bucket.length > 1) bucket.sort((a, b) => {
        const ka = String(a.createdAt || ''), kb = String(b.createdAt || '');
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    });
    workflowsIdx.arr = arr; workflowsIdx.ver = idxVer.workflows; workflowsIdx.len = arr.length;
    workflowsIdx.first = arr.length ? arr[0] : null; workflowsIdx.last = arr.length ? arr[arr.length - 1] : null;
    workflowsIdx.byId = byId; workflowsIdx.bySession = bySession;
    return workflowsIdx;
  }
  const projectsIdx = { arr: null, ver: -1, len: -1, first: null, last: null, byId: new Map(), byPath: new Map() };
  function ensureProjectsIdx() {
    const arr = M.projects;
    if (arrStillValid(projectsIdx, arr, idxVer.projects)) return projectsIdx;
    const byId = new Map(), byPath = new Map();
    for (let i = 0; i < arr.length; i++) {
      const p = arr[i];
      if (!p) continue;
      if (p.id && !byId.has(p.id)) byId.set(p.id, p);
      const np = M.normPath(p.path);
      if (!byPath.has(np)) byPath.set(np, p);
    }
    projectsIdx.arr = arr; projectsIdx.ver = idxVer.projects; projectsIdx.len = arr.length;
    projectsIdx.first = arr.length ? arr[0] : null; projectsIdx.last = arr.length ? arr[arr.length - 1] : null;
    projectsIdx.byId = byId; projectsIdx.byPath = byPath;
    return projectsIdx;
  }
  const promptsIdx = { arr: null, ver: -1, len: -1, first: null, last: null, byId: new Map() };
  function ensurePromptsIdx() {
    const arr = M.prompts;
    if (arrStillValid(promptsIdx, arr, idxVer.prompts)) return promptsIdx;
    const byId = new Map();
    for (let i = 0; i < arr.length; i++) {
      const p = arr[i];
      if (p && p.id && !byId.has(p.id)) byId.set(p.id, p);
    }
    promptsIdx.arr = arr; promptsIdx.ver = idxVer.prompts; promptsIdx.len = arr.length;
    promptsIdx.first = arr.length ? arr[0] : null; promptsIdx.last = arr.length ? arr[arr.length - 1] : null;
    promptsIdx.byId = byId;
    return promptsIdx;
  }
  const connectionsIdx = { arr: null, ver: -1, len: -1, first: null, last: null, byId: new Map() };
  function ensureConnectionsIdx() {
    const arr = M.connections;
    if (arrStillValid(connectionsIdx, arr, idxVer.connections)) return connectionsIdx;
    const byId = new Map();
    for (let i = 0; i < arr.length; i++) {
      const c = arr[i];
      if (c && c.id && !byId.has(c.id)) byId.set(c.id, c);
    }
    connectionsIdx.arr = arr; connectionsIdx.ver = idxVer.connections; connectionsIdx.len = arr.length;
    connectionsIdx.first = arr.length ? arr[0] : null; connectionsIdx.last = arr.length ? arr[arr.length - 1] : null;
    connectionsIdx.byId = byId;
    return connectionsIdx;
  }
  const childrenIdx = { map: null, ver: -1, size: -1, byParent: new Map() };
  function childrenIndexCurrent(map) {
    return childrenIdx.map === map && childrenIdx.ver === idxVer.children && childrenIdx.size === map.size;
  }
  function ensureChildrenIdx() {
    const map = M.children;
    if (childrenIndexCurrent(map)) return childrenIdx;
    const byParent = new Map();
    for (const c of map.values()) {
      if (!c || !c.parentSessionId) continue;
      let bucket = byParent.get(c.parentSessionId);
      if (!bucket) { bucket = []; byParent.set(c.parentSessionId, bucket); }
      bucket.push(c);
    }
    byParent.forEach((bucket) => {
      if (bucket.length > 1) bucket.sort((a, b) => (a.stepIndex == null ? 99 : a.stepIndex) - (b.stepIndex == null ? 99 : b.stepIndex));
    });
    childrenIdx.map = map; childrenIdx.ver = idxVer.children; childrenIdx.size = map.size;
    childrenIdx.byParent = byParent;
    return childrenIdx;
  }

  function emit(evt, data) {
    if (evt === 'sessions') bumpIdx('sessions');
    else if (evt === 'tasks') bumpIdx('tasks');
    else if (evt === 'workflows') bumpIdx('workflows');
    else if (evt === 'projects') bumpIdx('projects');
    else if (evt === 'prompts') bumpIdx('prompts');
    else if (evt === 'connections') bumpIdx('connections');
    else if (evt === 'harnesses') bumpIdx('harnesses');
    else if (evt === 'cliVersions') bumpIdx('cliVersions');
    else if (evt === 'settings') bumpIdx('settings');
    MH.emit(evt, data);
  }
  const typingDeferredEvents = new Set();
  let typingDeferredFlush = false;
  function isTypingShieldActive() {
    return Boolean(MH && typeof MH.typingActive === 'function' && MH.typingActive() && typeof MH.afterTyping === 'function');
  }
  function emitOrDeferWhileTyping(evt, data) {
    if (evt === 'sessions') bumpIdx('sessions');
    else if (evt === 'tasks') bumpIdx('tasks');
    else if (evt === 'workflows') bumpIdx('workflows');
    if (isTypingShieldActive()) {
      typingDeferredEvents.add(evt);
      if (!typingDeferredFlush) {
        typingDeferredFlush = true;
        MH.afterTyping(() => {
          typingDeferredFlush = false;
          if (!typingDeferredEvents.size) return;
          const evts = Array.from(typingDeferredEvents);
          typingDeferredEvents.clear();
          for (let i = 0; i < evts.length; i++) emit(evts[i]);
        });
      }
      return;
    }
    emit(evt, data);
  }

  function sortSessions() {
    if (M.sessions.length > 1) {
      const actMap = new Map();
      for (let i = 0; i < M.sessions.length; i++) {
        const s = M.sessions[i];
        actMap.set(s, String(M.activityAt(s)));
      }
      M.sessions.sort((a, b) => {
        const ka = actMap.get(a) || '', kb = actMap.get(b) || '';
        return kb > ka ? 1 : kb < ka ? -1 : 0;
      });
    }
    bumpIdx('sessions');
  }
  function dictToList(d) { return d && typeof d === 'object' ? Object.values(d) : []; }

  /* 团队并行小组的成员各自是一个子会话（带 parentSessionId）。它们不进侧栏、看板这些列表，
     只在父会话的小组卡片和运行监视里出现；按 id 打开时照常能找到。 */
  M.children = createChildrenMap();
  const isChild = (s) => !!(s && s.parentSessionId);
  function partitionSessions(list) {
    M.children = createChildrenMap();
    const top = [];
    list.forEach((s) => { if (isChild(s)) M.children.set(s.id, s); else top.push(s); });
    bumpIdx('children');
    bumpIdx('sessions');
    return top;
  }
  /** 同一会话两份数据谁更新：后端有 rev（每次内容变化加一，流式增量也算）就比 rev，旧后端退回比 updatedAt */
  function newer(a, b) {
    if (a && b && typeof a.rev === 'number' && typeof b.rev === 'number') return a.rev > b.rev;
    return String((a && a.updatedAt) || '') > String((b && b.updatedAt) || '');
  }
  function sameVersion(a, b) {
    if (a && b && typeof a.rev === 'number' && typeof b.rev === 'number') return a.rev === b.rev;
    return String((a && a.updatedAt) || '') === String((b && b.updatedAt) || '');
  }

  /* ---------- 加载 ---------- */
  let bootGeneration = 0, bootBackgroundStarted = 0, bootBackgroundScheduled = 0, bootBackgroundInterval = null, bootBackgroundTimers = [];
  function clearBootBackgroundTimers() {
    while (bootBackgroundTimers.length) clearTimeout(bootBackgroundTimers.pop());
  }
  function startBootBackground(generation) {
    if (!M.ready || generation !== bootGeneration || bootBackgroundStarted === generation) return;
    bootBackgroundStarted = generation;
    clearBootBackgroundTimers();
    // 首屏只拿到任务切片时，借用首次轮询补全。沿用输入保护，不在首帧另开大请求。
    const firstPollDelay = M.tasksTruncated || busyNow() ? 1500 : 12000;
    if (MH.embed) {
      // 分屏子帧不渲染侧栏/计划任务/版本检测，只保持连接目录和会话轮询
      Promise.all([M.refreshConnections().catch(() => {}), M.refreshHarnesses().catch(() => {})]);
      schedulePoll(firstPollDelay);
      return;
    }
    // Local session indexes only: never start an engine while populating history.
    M.loadNativeSessions().catch(() => {});
    // Existing optional scans stay behind the active page's first route/read; run connections & harnesses in parallel.
    Promise.all([M.refreshConnections().catch(() => {}), M.refreshHarnesses().catch(() => {})]);
    M.loadAllGit();
    // Stagger non-critical background checks so HTTP/1.1 slots stay free for active thread & interactive readiness.
    bootBackgroundTimers.push(setTimeout(() => {
      if (generation === bootGeneration) M.refreshSchedules();
    }, 350));
    bootBackgroundTimers.push(setTimeout(() => {
      if (generation === bootGeneration && M.online && M.ready) M.refreshMemoryPending().catch(() => {});
    }, 450));
    bootBackgroundTimers.push(setTimeout(() => {
      if (generation === bootGeneration) M.refreshCliVersions().catch(() => {});
    }, 700));
    if (bootBackgroundInterval != null) clearInterval(bootBackgroundInterval);
    bootBackgroundInterval = setInterval(() => { if (generation === bootGeneration && !document.hidden) { M.refreshSchedules(); M.refreshCliVersions().catch(() => {}); } }, 60e3);
    schedulePoll(firstPollDelay);
  }
  M.startBackgroundAfterBoot = function () {
    const generation = bootGeneration;
    if (!M.ready || bootBackgroundStarted === generation || bootBackgroundScheduled === generation) return;
    bootBackgroundScheduled = generation;
    const schedule = typeof requestAnimationFrame === 'function' ? callback => requestAnimationFrame(callback) : callback => setTimeout(callback, 0);
    schedule(() => startBootBackground(generation));
  };
  M.boot = async function (options) {
    options = options || {};
    const generation = ++bootGeneration;
    resetTaskReads();
    libraryCheckLastAt = 0;
    libraryLastNoticeStamp = '';
    lastWorkflowsVersion = null; lastWorkflowsLocalRev = -1;
    M.ready = false; M.stateError = null;
    M.healthStatus = 'loading'; M.healthError = null;
    M.promptsStatus = 'idle'; M.promptsError = null;
    const read = route => { try { return Promise.resolve(api.get(route)); } catch (cause) { return Promise.reject(cause); } };
    // Health is supplementary. Slow or unavailable health cannot hide valid state.
    read('/api/health').then(health => {
      if (generation !== bootGeneration) return;
      if (!health || typeof health.noModelCalls !== 'boolean') throw new Error('本机服务健康信息无效');
      M.noModelCalls = health.noModelCalls;
      if (health.bootId) M.bootId = String(health.bootId);
      M.healthStatus = 'ready'; M.healthError = null;
      if (health.persistence && typeof health.persistence === 'object') applyPersistence(health.persistence);
      if (health.appUpdate && health.appUpdate.supported === true) {
        applyAppUpdate(health.appUpdate, { silent: true });
        startAppUpdateStream();
      }
      emit('health');
    }).catch(cause => {
      if (generation !== bootGeneration) return;
      M.healthStatus = 'error'; M.healthError = cause && cause.message || '读取本机服务健康信息失败';
      emit('health');
    });
    const id = options.previewSessionId;
    const previewId = typeof id === 'string' && id.length > 0 && id.length <= 256 && id.trim() === id && !/[\u0000-\u001f\u007f]/.test(id) ? id : null;
    let state;
    try {
      state = await read('/api/state?sessionSummary=1' + (previewId ? '&previewSessionId=' + enc(previewId) : ''));
      if (generation !== bootGeneration) throw Object.assign(new Error('启动请求已被新请求替代'), {code: 'BOOT_SUPERSEDED'});
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('本机服务未返回有效状态');
      applyState(state);
    } catch (cause) {
      if (generation === bootGeneration) {
        M.ready = false; M.stateError = cause && cause.message || '读取本机服务状态失败';
        M.online = false; emit('offline');
      }
      throw cause;
    }
    // State already contains prompt fallbacks. This optional refresh never gates routing.
    M.promptsStatus = 'loading';
    const promptFallback = M.prompts;
    read('/api/prompts').then(result => {
      if (generation !== bootGeneration) return;
      if (!result || !Array.isArray(result.prompts)) throw new Error('本机服务未返回有效提示词列表');
      if (M.prompts === promptFallback) M.prompts = result.prompts;
      M.promptsStatus = 'ready'; M.promptsError = null;
      emit('prompts');
    }).catch(cause => {
      if (generation !== bootGeneration) return;
      M.promptsStatus = 'error'; M.promptsError = cause && cause.message || '读取提示词列表失败';
      emit('prompts');
    });
    const wasOffline = !M.online;
    M.online = true; M.ready = true;
    trackApprovals(true);
    emit('model:ready');
    if (wasOffline) emit('online');
    if (!options.deferBackground) startBootBackground(generation);
  };

  function applyState(state) {
    const generation = bootGeneration;
    M.settings = state.settings || {};
    M.projects = dictToList(state.projects).filter((p) => !p.archived);
    M.archivedProjects = dictToList(state.projects).filter((p) => p.archived);
    const tailPreviewIds = [];
    const staleFullRefreshIds = [];
    const rawSessions = dictToList(state.sessions).map((s) => {
      if (!s || s._summary === true || !Array.isArray(s.messages)) return s;
      if (s.historyWindow && s.historyWindow.hasMore === true) {
        const prev = s.id ? M.session(s.id) : null;
        const sameOwner = Boolean(prev
          && (prev.project ?? null) === (s.project ?? null)
          && (prev.parentSessionId ?? null) === (s.parentSessionId ?? null)
          && (prev.spaceId ?? null) === (s.spaceId ?? null));
        if (sameOwner && prev._summary !== true && prev._tailWindow !== true && Array.isArray(prev.messages)) {
          if (newer(s, prev)) {
            const kept = Object.assign({}, prev, s, {
              messages: prev.messages,
              _staleBody: true,
              _bodyRev: prev._staleBody === true ? prev._bodyRev : (typeof prev.rev === 'number' ? prev.rev : null)
            });
            delete kept._summary;
            delete kept._tailWindow;
            delete kept.historyWindow;
            staleFullRefreshIds.push(kept.id);
            return kept;
          }
          return prev;
        }
        const next = Object.assign({}, s, {
          _tailWindow: true,
          historyWindow: {
            total: Number(s.historyWindow.total) || s.messages.length,
            start: Number(s.historyWindow.start) || 0,
            hasMore: true
          }
        });
        delete next._summary;
        delete next._staleBody;
        if (next.id) tailPreviewIds.push(next.id);
        return next;
      }
      if (s.historyWindow) {
        const next = Object.assign({}, s);
        delete next.historyWindow;
        delete next._tailWindow;
        return next;
      }
      return s;
    });
    M.sessions = partitionSessions(rawSessions);
    // 也废弃等待 /state 期间发起的轮询，旧全量版本不能作为新切片的基线。
    resetTaskReads();
    M.tasks = dictToList(state.tasks).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    snapshotTaskCount = Number.isSafeInteger(state.taskCount) ? state.taskCount : M.tasks.length;
    M.tasksTruncated = state.tasksTruncated === true;
    sortSessions();
    M.workflows = dictToList(state.workflows);
    // 团队空间（任务十三）：旧后端没有这个字段，保持 null，界面按「不支持」处理
    if (state.spaces && typeof state.spaces === 'object' && MH.spaces) (MH.spaces.seed || MH.spaces.accept)(dictToList(state.spaces));
    if (!M.prompts.length) M.prompts = dictToList(state.prompts);
    const ui = state.ui || {};
    M.ui.seen = Object.assign({}, ui.seen || {});
    Object.keys(seenLocal).forEach((id) => {
      if (!M.ui.seen[id] || String(seenLocal[id]) > String(M.ui.seen[id])) M.ui.seen[id] = seenLocal[id];
    });
    M.ui.dismissed = Object.assign({}, ui.dismissed || {});
    if (!M.connections.length) {
      M.connections = dictToList(state.connections).map((c) => Object.assign({ found: null }, c));
    }
    M.modelCatalogDefaultProject = typeof state.modelCatalogDefaultProject === 'string' ? state.modelCatalogDefaultProject : null;
    if (Array.isArray(state.modelSources)) { M.modelSources = state.modelSources; M.modelSourcesLoaded = true; }
    // Only the server can validate persisted catalog identities; no browser capability cache.
    for (const pending of Array.isArray(state.modelCatalogPendingCatalogs) ? state.modelCatalogPendingCatalogs : []) {
      if (!pending || typeof pending.engineId !== 'string' || pending.engineId === 'pi' || !Array.isArray(pending.models)) continue;
      applyModels(pending.engineId, Object.assign({}, pending, { identityVerification: 'pending' }), pending.project, true);
    }
    for (const catalog of Array.isArray(state.modelCatalogs) ? state.modelCatalogs : []) {
      if (catalog && typeof catalog.engineId === 'string' && catalog.engineId !== 'pi' && Array.isArray(catalog.models)) applyModels(catalog.engineId, catalog, catalog.project, true);
    }
    if (state.nativeReadPreview && M.seedNativeReadPreview) M.seedNativeReadPreview(state.nativeReadPreview);
    if (tailPreviewIds.length || staleFullRefreshIds.length) {
      Promise.resolve().then(() => {
        if (generation !== bootGeneration) return;
        for (let i = 0; i < tailPreviewIds.length; i++) {
          const tid = tailPreviewIds[i];
          if (M.session(tid)?._tailWindow === true) {
            M.hydrateSession(tid, { full: true, background: true }).catch(() => {});
          }
        }
        for (let i = 0; i < staleFullRefreshIds.length; i++) {
          const tid = staleFullRefreshIds[i];
          if (M.session(tid)?._staleBody === true) {
            M.hydrateSession(tid, { full: true, background: true }).catch(() => {});
          }
        }
      });
    }
  }

  /* 本机智能体探测：后端先返回缓存、在后台刷新时带 scanning: true（见后端任务提示词任务九）；
     这时 3 秒后再读一次，直到刷新完成。force 带 ?refresh=1，等后端重新探测完再返回（旧后端会忽略这个参数）。 */
  const rescan = { connections: null, harnesses: null };
  function followScan(kind, r, again) {
    clearTimeout(rescan[kind]);
    rescan[kind] = null;
    if (r && r.scanning) rescan[kind] = setTimeout(() => { rescan[kind] = null; again().catch(() => {}); }, 3000);
  }
  M.refreshConnections = async function (force, opts) {
    const withAuth = Boolean(opts && opts.auth);
    const qs = [];
    if (force) qs.push('refresh=1');
    if (withAuth) qs.push('auth=1');
    try {
      const r = await api.get('/api/connections' + (qs.length ? '?' + qs.join('&') : ''));
      const next = r.connections || [];
      invalidateNativeConnections(M.connections, next);
      M.connections = next;
      M.connectionsLoaded = true;
      M.connectionsScanning = !!r.scanning;
      M.connectionsAt = r.scannedAt || null;
      followScan('connections', r, () => M.refreshConnections(false, withAuth ? { auth: true } : undefined));
      emit('connections');
    } catch (e) {
      // 后台探测保留旧值；用户明确刷新时必须看到失败，不能提示「检测完成」。
      if (force) throw e;
    }
  };
  M.refreshHarnesses = async function (force, opts) {
    const withAuth = Boolean(opts && opts.auth);
    const qs = [];
    if (force) qs.push('refresh=1');
    if (withAuth) qs.push('auth=1');
    const r = await api.get('/api/harnesses' + (qs.length ? '?' + qs.join('&') : ''));
    M.harnesses = r.harnesses || [];
    M.harnessesLoaded = true;
    if (withAuth) M.harnessesAuthLoaded = true;
    M.harnessesScanning = !!r.scanning;
    followScan('harnesses', r, () => M.refreshHarnesses(false, withAuth ? { auth: true } : undefined));
    emit('harnesses');
    return M.harnesses;
  };
  let cliVersionsRequest = null, cliVersionsAttemptAt = 0;
  const cliCheckMessages = {
    LATEST_SOURCE_UNSUPPORTED: '当前安装渠道不支持检查更新', LATEST_REDIRECT_REJECTED: '版本来源返回重定向，已按安全规则拒绝',
    LATEST_HTTP_ERROR: '版本来源请求失败', LATEST_PAYLOAD_TOO_LARGE: '版本来源响应过大，已停止读取',
    LATEST_INVALID_RESPONSE: '版本来源响应格式无效', LATEST_INVALID_VERSION: '版本信息不完整，最新版本未确认',
    LATEST_CHANNEL_NOT_FOUND: '版本来源没有匹配的发布渠道', LATEST_TIMEOUT: '连接版本来源超时，可重新检查',
    LATEST_NETWORK_ERROR: '无法连接版本来源，请检查网络后重试', LATEST_CANCELLED: '版本检查已取消，可重新检查',
    INSTALLED_VERSION_UNAVAILABLE: '本机版本未知，无法确认更新目标', LOCAL_VERSION_SCAN_FAILED: '本机版本读取失败，可重新检查'
  };
  const cliHttpStatus = value => Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
  const validCliLatest = value => typeof value === 'string' && /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i.test(value);
  M.cliCheckDiagnostic = function (value) {
    value = value || {};
    const rawCode = value.checkErrorCode || value.code;
    let code = Object.hasOwn(cliCheckMessages, rawCode) ? rawCode : null;
    const httpStatus = cliHttpStatus(value.checkHttpStatus ?? value.httpStatus ?? value.status ?? value.statusCode);
    if (!code && httpStatus >= 400) code = 'LATEST_HTTP_ERROR';
    if (!code && ['up_to_date', 'available', 'stable_reference_current', 'stable_reference_available', 'channel_reference_current', 'channel_reference_available'].includes(value.checkState) && !validCliLatest(value.latest)) code = 'LATEST_INVALID_VERSION';
    if (!code && value.checkState === 'unsupported') code = 'LATEST_SOURCE_UNSUPPORTED';
    if (!code && !value.error && !value.checkStale && value.checkState !== 'unknown' && !(value instanceof Error)) return null;
    const message = (code && cliCheckMessages[code] || '最新版本暂未确认，可重新检查') + (httpStatus ? '（HTTP ' + httpStatus + '）' : '');
    return { code: code || 'LATEST_CHECK_FAILED', httpStatus, message, retryable: code !== 'LATEST_SOURCE_UNSUPPORTED', stale: value.checkStale === true };
  };
  const cliUpdateMessages = {
    update_process_failed: '更新进程失败', install_process_failed: '安装进程失败', update_cleanup_incomplete: '更新进程清理未确认', install_cleanup_incomplete: '安装进程清理未确认',
    update_version_unconfirmed: '更新后的版本验证未通过', install_version_unconfirmed: '安装后的版本验证未通过',
    CLI_UPDATE_BUSY: '该智能体仍在使用，请空闲后重试', CLI_UPDATE_UNSUPPORTED: '当前安装渠道不支持受控更新',
    CLI_UPDATE_VERSION_UNKNOWN: '本机或目标版本未确认，请先重新检查', CLI_INSTALL_BUSY: '安装操作仍在进行，请先完成或清理', same_origin_required: '更新请求未通过同源校验'
  };
  M.cliUpdateDiagnostic = function (value) {
    value = value || {};
    const rawCode = value.errorCode || value.code || value.error || value.body && (value.body.errorCode || value.body.code || value.body.error);
    const code = Object.hasOwn(cliUpdateMessages, rawCode) ? rawCode : null;
    const stage = ['install', 'update', 'cleanup', 'verify', 'complete'].includes(value.stage) ? value.stage : null;
    const stages = { install: '安装执行', update: '更新执行', cleanup: '进程清理', verify: '版本验证', complete: '完成核验' };
    const exitCode = Number.isSafeInteger(value.exitCode) && Math.abs(value.exitCode) <= 2147483647 ? value.exitCode : null;
    const httpStatus = cliHttpStatus(value.status ?? value.statusCode);
    return { code, stage, exitCode, httpStatus, message: [code && cliUpdateMessages[code] || '更新未确认', stage && stages[stage],
      exitCode !== null ? '退出码 ' + exitCode : '', httpStatus ? 'HTTP ' + httpStatus : ''].filter(Boolean).join(' · ') };
  };
  function cliResultVersion(value) {
    const match = typeof value === 'string' && value.match(/(?:^|[^\dA-Za-z])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?=$|[^0-9A-Za-z.-])/);
    return match && match.slice(1, 4).every(part => Number.isSafeInteger(Number(part))) ? [...match.slice(1, 4).map(Number), match[4] || null] : null;
  }
  M.cliUpdateConfirmed = function (value) {
    if (!value || value.ok !== true || value.verified !== true || value.versionVerified === false || value.matchesConnection === false) return false;
    const after = cliResultVersion(value.after), target = cliResultVersion(value.targetVersion);
    if (!after || !target) return false;
    for (let i = 0; i < 3; i++) if (after[i] !== target[i]) return after[i] > target[i];
    if (after[3] === target[3] || !after[3]) return true;
    if (!target[3]) return false;
    const a = after[3].split('.'), b = target[3].split('.');
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] === b[i]) continue;
      if (a[i] === undefined || b[i] === undefined) return b[i] === undefined;
      const an = /^\d+$/.test(a[i]), bn = /^\d+$/.test(b[i]);
      return an && bn ? Number(a[i]) > Number(b[i]) : an !== bn ? !an : a[i] > b[i];
    }
    return true;
  };
  function sameCliCommand(connection, row) {
    if (!connection || !row) return false;
    const configured = connection.command, installed = row.installedCommand || row.command;
    const normalized = value => String(value || '').replace(/\\/g, '/').toLowerCase();
    if (typeof row.matchesConnection === 'boolean') return row.matchesConnection && !!configured && !!row.connectionCommand && normalized(configured) === normalized(row.connectionCommand);
    return !!configured && !!installed && normalized(configured) === normalized(installed);
  }
  M.cliVersionOf = (id, connection) => {
    const row = (M.cliVersions.rows || []).find(item => item.id === id) || null;
    if (!sameCliCommand(connection || M.connection(id), row)) return null;
    if (M.cliVersions.status === 'error' || M.cliVersions.failure) {
      const failure = M.cliVersions.failure || { code: 'LATEST_CHECK_FAILED', httpStatus: null, message: '版本检查失败，保留上次结果' };
      return { ...row, checkStale: true, updateAvailable: false, checkState: 'unknown', error: failure.message,
        checkErrorCode: failure.code, checkHttpStatus: failure.httpStatus };
    }
    return M.cliCheckDiagnostic(row) && row.updateAvailable ? { ...row, updateAvailable: false } : row;
  };
  M.refreshCliVersions = function (force) {
    if (cliVersionsRequest) return cliVersionsRequest;
    // The server rechecks local executable metadata and owns the public-release TTL.
    // Repaints and opening menus must not turn into repeated network checks.
    if (!force && cliVersionsAttemptAt && Date.now() - cliVersionsAttemptAt < 60e3) return Promise.resolve(M.cliVersions.rows || []);
    cliVersionsAttemptAt = Date.now(); M.cliVersions.status = 'loading'; M.cliVersions.error = null;
    emit('cliVersions');
    const request = Promise.resolve().then(() => api.get('/api/cli/version-check' + (force ? '?force=1' : ''))).then(result => {
      if (!result || !Array.isArray(result.rows) || result.rows.some(row => !row || typeof row.id !== 'string' || typeof row.found !== 'boolean' || typeof row.installed !== 'string')) throw Object.assign(new Error('智能体版本信息格式不完整'), {code: 'LATEST_INVALID_RESPONSE'});
      M.cliVersions.rows = result.rows;
      M.cliVersions.status = 'ready'; M.cliVersions.failure = null; M.cliVersions.error = null; M.cliVersions.at = new Date().toISOString();
      const next = M.connections.map(connection => {
        const row = M.cliVersionOf(connection.id, connection);
        return row ? Object.assign({}, connection, { versionText: row.installed || '', found: !!row.found }) : connection;
      });
      invalidateNativeConnections(M.connections, next);
      M.connections = next;
      emit('connections');
      emit('cliVersions');
      return result.rows;
    }).catch(error => {
      M.cliVersions.status = 'error';
      M.cliVersions.failure = M.cliCheckDiagnostic(error) || {code: 'LATEST_CHECK_FAILED', httpStatus: null, message: '版本检查失败，可重新检查', retryable: true, stale: true};
      M.cliVersions.error = M.cliVersions.failure.message;
      emit('cliVersions'); throw error;
    }).finally(() => { if (cliVersionsRequest === request) cliVersionsRequest = null; });
    cliVersionsRequest = request;
    return request;
  };
  /* 本地增删改的版本号：轮询结果到达时，请求发出之后本地动过的会话/任务以本地为准，不被旧结果覆盖或删掉 */
  let localRev = 0, localTaskRev = 0;
  const touched = new Map();  // 会话 id → 本地新建或修改时的版本
  const removed = new Map();  // 会话 id → 本地删除时的版本
  const addedTasks = new Map(); // 任务 id → 本地新增或修改时的版本
  const touchedWorkflows = new Map(); // 工作流 id → 本地变更/实时推送时的版本
  function touchTask(taskId) {
    ++localRev;
    const rev = ++localTaskRev;
    if (taskId) addedTasks.set(taskId, rev);
    return rev;
  }
  const recentlyClearedDraftAtts = new Map(); // sessionId → Map<attId, { rev, at }>
  const DRAFT_ATT_GUARD_TTL_MS = 60000;
  function noteClearedDraftAttachments(sessionId, ids) {
    if (!sessionId || !Array.isArray(ids) || !ids.length) return;
    const s = M.session(sessionId);
    const rev = typeof s?.rev === 'number' ? s.rev : -1;
    const now = Date.now();
    let map = recentlyClearedDraftAtts.get(sessionId);
    if (!map) recentlyClearedDraftAtts.set(sessionId, map = new Map());
    const idSet = new Set();
    for (const id of ids) {
      if (typeof id !== 'string' || !id) continue;
      idSet.add(id);
      map.set(id, { rev, at: now });
    }
    if (s && Array.isArray(s.draftAttachments) && idSet.size) {
      s.draftAttachments = s.draftAttachments.filter(a => a && !idSet.has(a.id));
    }
  }
  function pruneClearedDraftAttachments(s) {
    if (!s || !s.id) return;
    const map = recentlyClearedDraftAtts.get(s.id);
    if (!map || !map.size) return;
    const now = Date.now();
    const sRev = typeof s.rev === 'number' ? s.rev : -1;
    const present = Array.isArray(s.draftAttachments) ? new Set(s.draftAttachments.map(a => a?.id).filter(Boolean)) : new Set();
    let recoverableIds = null;
    if (present.size && Array.isArray(s.messages) && s.messages.length) {
      for (let i = s.messages.length - 1; i >= 0; i--) {
        const m = s.messages[i];
        if (!m || m.type === 'native_notice' || ['native_notice', 'native_command'].includes(m.kind)) continue;
        if (m.role === 'agent' && m.status === 'failed' && m.recoverableDraft && Array.isArray(m.recoverableDraft.attachments)) {
          recoverableIds = new Set(m.recoverableDraft.attachments.map(a => a?.id).filter(Boolean));
        }
        break;
      }
    }
    const drop = new Set();
    for (const [id, info] of map) {
      if (now - info.at > DRAFT_ATT_GUARD_TTL_MS) { map.delete(id); continue; }
      if (recoverableIds && recoverableIds.has(id)) { map.delete(id); continue; }
      if (sRev > info.rev && !present.has(id)) { map.delete(id); continue; }
      if (present.has(id)) drop.add(id);
    }
    if (!map.size) recentlyClearedDraftAtts.delete(s.id);
    if (drop.size && Array.isArray(s.draftAttachments)) {
      s.draftAttachments = s.draftAttachments.filter(a => a && !drop.has(a.id));
    }
  }
  M.isRecentlySubmittedAttachment = function (sessionId, attId) {
    if (!sessionId || !attId) return false;
    const map = recentlyClearedDraftAtts.get(sessionId);
    const info = map && map.get(attId);
    if (!info) return false;
    if (Date.now() - info.at > DRAFT_ATT_GUARD_TTL_MS) { map.delete(attId); if (!map.size) recentlyClearedDraftAtts.delete(sessionId); return false; }
    return true;
  };
  M.unmarkSubmittedAttachments = function (sessionId, ids) {
    const map = sessionId && recentlyClearedDraftAtts.get(sessionId);
    if (!map) return;
    for (const id of ids || []) map.delete(id);
    if (!map.size) recentlyClearedDraftAtts.delete(sessionId);
  };
  function touch(id) { touched.set(id, ++localRev); }
  /* Cold histories stay explicit directory summaries. A selected conversation
     hydrates through its initial SSE session; changed held histories and pending
     action cards use bounded individual reads, never a whole-history fallback. */
  const SESSION_FETCH_EACH_MAX = 4;
  const HYDRATE_STALL_MS = 8000;
  const TAIL_HYDRATE_LIMIT = 40;
  M.HYDRATE_STALL_MS = HYDRATE_STALL_MS;
  const sessionHydrations = new Map(), sessionLoadErrors = new Map();
  const isFreshHydrated = s => Boolean(s && s._summary !== true && s._staleBody !== true && s._tailWindow !== true);
  const isPartialSession = s => Boolean(s && (s._summary === true || s._staleBody === true || s._tailWindow === true));
  function hasFresherFullBody(live, incoming) {
    if (!live || live._summary === true) return false;
    // A _tailWindow snapshot must never overwrite an existing non-summary, non-tailWindow session.
    if (incoming && incoming._tailWindow === true) {
      return live._tailWindow !== true || newer(live, incoming);
    }
    // A full body replaces _tailWindow at equal or higher rev (never drop equal-rev full backfill).
    if (live._tailWindow === true) {
      return newer(live, incoming);
    }
    if (live._staleBody === true) {
      return Number.isSafeInteger(live._bodyRev) && Number.isSafeInteger(incoming?.rev) && live._bodyRev > incoming.rev;
    }
    return newer(live, incoming) || sameVersion(live, incoming);
  }
  function shouldKeepExistingOnUpsert(prev, next) {
    if (!prev) return false;
    if (next._summary === true) return prev._summary !== true || newer(prev, next);
    if (next._tailWindow === true) {
      if (prev._summary !== true && prev._tailWindow !== true) return true;
      if (prev._tailWindow === true) return newer(prev, next);
      return false;
    }
    if (next._staleBody === true) return isFreshHydrated(prev) || newer(prev, next);
    if (prev._summary === true) return false;
    if (prev._tailWindow === true) return newer(prev, next);
    if (prev._staleBody === true) {
      return Number.isSafeInteger(prev._bodyRev) && Number.isSafeInteger(next.rev) && prev._bodyRev > next.rev;
    }
    return newer(prev, next);
  }
  function mergeSummaryIntoHydrated(mine, summary) {
    const next = Object.assign({}, mine);
    for (const key of Object.keys(summary)) {
      if (key === '_summary' || key === 'messages') continue;
      next[key] = summary[key];
    }
    if (!('stopState' in summary)) delete next.stopState;
    if (!('busy' in summary)) next.busy = false;
    if (!('_lastAgent' in summary)) delete next._lastAgent;
    if (!('_pending' in summary)) delete next._pending;
    delete next._summary;
    next._staleBody = true;
    next._bodyRev = mine._staleBody === true ? mine._bodyRev : (typeof mine.rev === 'number' ? mine.rev : null);
    next._summarySnap = summary;
    return next;
  }
  M.sessionLoadState = id => {
    const entry = sessionHydrations.get(id);
    const loading = Boolean(entry);
    const startedAt = entry ? entry.startedAt : 0;
    return {
      loading,
      stalled: Boolean(loading && startedAt && Date.now() - startedAt >= HYDRATE_STALL_MS),
      startedAt,
      full: Boolean(entry && entry.full),
      background: Boolean(entry && entry.background),
      error: sessionLoadErrors.get(id) || null
    };
  };
  M.hydrateSession = function (id, options) {
    const current = M.session(id);
    // A group parent can arrive before the directory row for its lane.
    const group = options?.groupOwner, parent = group && M.session(group.parentId);
    if (group && (!parent || parent.groupLanes?.[group.memberId] !== id)) return Promise.resolve(null);
    if (!current && !parent) return Promise.resolve(null);
    if (current && isFreshHydrated(current) && !options?.force) return Promise.resolve(current);
    const useTail = Boolean(current && current._summary === true && !options?.full && !options?.groupOwner);
    const existing = sessionHydrations.get(id);
    if (existing && !options?.retry) {
      if (useTail || existing.full) return existing.request;
    }
    if (existing && existing.controller) {
      try { existing.controller.abort(); } catch (_) {}
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const started = localRev, generation = bootGeneration;
    const owner = parent ? [parent.project, parent.id, parent.spaceId] : [current.project, current.parentSessionId, current.spaceId];
    sessionLoadErrors.delete(id);
    const reqOpts = controller ? { signal: controller.signal } : undefined;
    const fetchSession = () => {
      if (!useTail) return api.get('/api/sessions/' + enc(id), reqOpts);
      return api.get('/api/sessions/' + enc(id) + '?tail=' + TAIL_HYDRATE_LIMIT, reqOpts).catch(err => {
        const aborted = Boolean((controller && controller.signal.aborted) || (err && (err.name === 'AbortError' || err.code === 'LOCAL_REQUEST_CANCELLED')));
        if (aborted) throw err;
        const code = err && (err.code || (err.body && (err.body.errorCode || err.body.error)));
        if (err && err.status === 400 && (code === 'invalid_query' || code === 'invalid_tail' || !code)) {
          return api.get('/api/sessions/' + enc(id), reqOpts);
        }
        throw err;
      });
    };
    let scheduleFullBackfill = false;
    const request = Promise.resolve().then(fetchSession).then(s => {
      if (controller && controller.signal.aborted) return M.session(id) || null;
      const live = M.session(id);
      if (!live && !parent || generation !== bootGeneration || (removed.get(id) || 0) > started) return null;
      if (!s || s.id !== id || !Array.isArray(s.messages)) throw new Error('会话内容格式不完整');
      if (group && (M.session(parent.id)?.groupLanes?.[group.memberId] !== id ||
          s.panelSideChatOf || (s.groupLane?.memberId || s.memberId) !== group.memberId ||
          s.groupLane?.parentSessionId && s.groupLane.parentSessionId !== parent.id)) return null;
      if (live && [live.project, live.parentSessionId, live.spaceId].some((value, i) => (value ?? null) !== (owner[i] ?? null)) ||
          [s.project, s.parentSessionId, s.spaceId].some((value, i) => (value ?? null) !== (owner[i] ?? null))) return null;
      const hasMoreTail = Boolean(useTail && s.historyWindow && s.historyWindow.hasMore === true);
      if (hasMoreTail) {
        s = Object.assign({}, s, {
          _tailWindow: true,
          historyWindow: {
            total: Number(s.historyWindow.total) || s.messages.length,
            start: Number(s.historyWindow.start) || 0,
            hasMore: true
          }
        });
        delete s._summary;
        delete s._staleBody;
      } else if (s._tailWindow || s.historyWindow) {
        s = Object.assign({}, s);
        delete s._tailWindow;
        delete s.historyWindow;
      }
      if (hasFresherFullBody(live, s)) return live;
      upsertSession(s); emit('session', s);
      if (hasMoreTail && M.session(id)?._tailWindow === true) {
        scheduleFullBackfill = true;
      }
      return s;
    }).catch(error => {
      const aborted = Boolean((controller && controller.signal.aborted) || (error && (error.name === 'AbortError' || error.code === 'LOCAL_REQUEST_CANCELLED')));
      if (aborted) return M.session(id) || null;
      if (sessionHydrations.get(id)?.request !== request) return M.session(id) || null;
      const live = M.session(id);
      if (!live || live._summary || live._tailWindow || options?.force) sessionLoadErrors.set(id, '读取会话失败，请重试');
      throw error;
    })
      .finally(() => {
        const isCurrent = sessionHydrations.get(id)?.request === request;
        if (isCurrent) sessionHydrations.delete(id);
        if (scheduleFullBackfill && generation === bootGeneration && M.session(id)?._tailWindow === true) {
          M.hydrateSession(id, { full: true, background: true }).catch(() => {});
        } else if (isCurrent) {
          emit('session-load', id);
        }
      });
    sessionHydrations.set(id, { request, controller, startedAt: Date.now(), full: !useTail, background: Boolean(options?.background) });
    emit('session-load', id);
    return request;
  };
  async function fetchSessionRows(rows) {
    const fetched = new Map(); let cursor = 0;
    await Promise.all(Array.from({length: Math.min(SESSION_FETCH_EACH_MAX, rows.length)}, async () => {
      while (cursor < rows.length) {
        const row = rows[cursor++];
        try { fetched.set(row.id, await api.get('/api/sessions/' + enc(row.id))); }
        catch (e) { if (!e || e.status !== 404) throw e; }
      }
    }));
    return fetched;
  }
  // A previously opened chat may stream for minutes after we leave it. Don't
  // download its entire history on every directory poll. Keep active readers
  // (including the watched group's lanes), drafts and action cards hydrated.
  function isShownSessionId(id) {
    if (!id) return false;
    const visible = watched?.id, dock = MH.split?.dockSid?.();
    return id === visible || id === dock;
  }
  function isVisibleOrLaneOfVisible(row) {
    if (!row) return false;
    return isShownSessionId(row.id) || isShownSessionId(row.parentSessionId) ||
      Boolean(row.parentSessionId && isShownSessionId(M.children.get(row.parentSessionId)?.parentSessionId));
  }
  function backgroundStream(summary, mine) {
    const p = summary._pending;
    const lastStatus = summary._lastAgent?.status;
    const groupBusy = Boolean(summary.groupLanes && Object.keys(summary.groupLanes).length > 0);
    const streamingOk = lastStatus === 'streaming' || (groupBusy && lastStatus === 'completed');
    if (!summary._summary || !summary.busy || summary.stopState || !streamingOk ||
        !p || p.approvals !== 0 || p.inputs !== 0 || p.interactions !== 0 ||
        summary._hasDraft || mine.draft || mine.draftAttachments?.length || sessionHydrations.has(summary.id) ||
        (mine.nativeHistory && !summary.nativeHistory) ||
        (mine.nativeHistories && Object.keys(mine.nativeHistories).length && !summary.nativeHistories)) return false;
    return !isVisibleOrLaneOfVisible(summary);
  }
  function isActivelyStreamedByWatch(row, mineSession, summary) {
    if (!watched || watched.streamOpen !== true || watched.resync || !(watched.lastFrameAt > 0) || (Date.now() - watched.lastFrameAt) >= 1800) return false;
    if (!mineSession || !isFreshHydrated(mineSession) || !Number.isSafeInteger(mineSession.rev) || !Number.isSafeInteger(row?.rev) || row.rev <= mineSession.rev) return false;
    if (row.panelSideChatOf || summary?.panelSideChatOf || mineSession.panelSideChatOf) return false;
    const watchedParent = M.session(watched.id);
    if (row.id !== watched.id) {
      if (!row.parentSessionId || !watchedParent) return false;
      if (row.parentSessionId !== watched.id) {
        const lane = M.children.get(row.parentSessionId) || M.session(row.parentSessionId);
        if (lane && (lane.parentSessionId !== watched.id || lane.panelSideChatOf || (lane.groupLane?.parentSessionId && lane.groupLane.parentSessionId !== watched.id))) return false;
        if (!groupLaneIds(watchedParent).has(row.parentSessionId)) return false;
      }
    }
    const sp = summary?._pending;
    const hasNewPending = Boolean(sp && (sp.approvals + sp.inputs + sp.interactions > 0) && !pendingInteractionKey(mineSession));
    if (hasNewPending) return false;
    const lag = watched.pollLagById && watched.pollLagById.get(row.id);
    if (!lag || mineSession.rev > lag.seenLocalRev) {
      if (watched.pollLagById) watched.pollLagById.set(row.id, { seenLocalRev: mineSession.rev, seenServerRev: row.rev, at: Date.now() });
      return true;
    }
    watched.pollLagById.delete(row.id);
    return false;
  }
  async function fetchSessionList() {
    const r = await api.get('/api/sessions' + api.qs({ includeChildren: 1, light: 1, summary: 'local' }));
    const rows = r.sessions || [];
    if (!rows.some((row) => row && row.light === true)) return rows;
    const cur = new Map(M.sessions.map((s) => [s.id, s]));
    const held = (row) => {
      const mine = cur.get(row.id) || M.children.get(row.id);
      // A stream may have advanced while the metadata response was in flight.
      if (mine && typeof mine.rev === 'number' && typeof row.rev === 'number' && mine.rev >= row.rev) {
        watched?.pollLagById?.delete(row.id);
        return mine;
      }
      return null;
    };
    const summaries = new Map((Array.isArray(r.summaries) ? r.summaries : []).filter(s => s && s._summary === true).map(s => [s.id, s]));
    const streamed = new Map();
    let pendingBudget = SESSION_FETCH_EACH_MAX;
    const missing = rows.filter(row => {
      const mine = cur.get(row.id) || M.children.get(row.id), cached = held(row), summary = summaries.get(row.id);
      // A previous hydration is fenced to its original project. Read the new
      // binding even if the old request or subscription is still in flight.
      if (mine && summary && !cached && (!mine._summary || sessionHydrations.has(row.id)) &&
          (typeof summary.project === 'string' && mine.project !== summary.project ||
           summary.hasRelocatedHistory && !mine.hasRelocatedHistory && !mine.relocatedHistories?.length)) return true;
      // The foreground read already covers this directory revision. Never
      // suppress a poll for a newer revision or block the list on a slow GET.
      if (cached && (isFreshHydrated(cached) || sessionHydrations.has(row.id))) return false;
      // Avoid a duplicate full GET during polling while a cold session hydration or tail backfill is already in flight.
      if (mine && (mine._summary === true || mine._tailWindow === true) && sessionHydrations.has(row.id)) return false;
      if (!summary || summary.rev !== row.rev) return !cached || !isFreshHydrated(cached);
      if (isActivelyStreamedByWatch(row, mine, summary)) { streamed.set(row.id, mine); return false; }
      if (watched?.id === row.id) return true;
      if (mine && (mine._staleBody === true || mine._tailWindow === true) && isVisibleOrLaneOfVisible(summary)) return true;
      if (mine && isFreshHydrated(mine)) return !backgroundStream(summary, mine);
      const p = summary._pending;
      if (p && p.approvals + p.inputs + p.interactions > 0 && pendingBudget > 0) { pendingBudget--; return true; }
      return false;
    });
    const fetched = await fetchSessionRows(missing), requested = new Set(missing.map(s => s.id));
    return rows.map(row => {
      if (requested.has(row.id)) return fetched.get(row.id);
      if (streamed.has(row.id)) {
        const live = M.session(row.id);
        return live && isFreshHydrated(live) ? live : streamed.get(row.id);
      }
      return held(row) || summaries.get(row.id);
    }).filter(Boolean);
  }
  let sessionsEmittedOnce = false, relocationEpoch = 0;
  function sessionsStateSig() {
    let out = '';
    for (let i = 0; i < M.sessions.length; i++) {
      const s = M.sessions[i];
      out += s.id + '\x1f' + (s.rev ?? '') + '\x1f' + (s.updatedAt || '') + '\x1f' + (s.busy ? '1' : '0') + (s.archived ? '1' : '0') + (s.pinned ? '1' : '0') + (s._summary ? '1' : '0') + (s._staleBody ? '1' : '0') + (s._tailWindow ? '1' : '0') + '\x1f' + (s.stopState || '') + '\x1f' + (s.title || '') + '\x1f' + (s.project || '') + '\x1f' + ((s.messages && s.messages.length) || 0) + '\x1e';
    }
    if (M.children.size) {
      out += '\x1d';
      const kids = Array.from(M.children.values());
      if (kids.length > 1) kids.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (let i = 0; i < kids.length; i++) {
        const s = kids[i];
        out += s.id + '\x1f' + (s.rev ?? '') + '\x1f' + (s.updatedAt || '') + '\x1f' + (s.busy ? '1' : '0') + (s._summary ? '1' : '0') + (s._staleBody ? '1' : '0') + '\x1f' + (s.stopState || '') + '\x1f' + (s.title || '') + '\x1e';
      }
    }
    return out;
  }
  M.refreshSessions = async function () {
    const startRev = localRev, generation = bootGeneration, location = relocationEpoch;
    const listed = await fetchSessionList();
    if (generation !== bootGeneration || location !== relocationEpoch) return;
    // A poll may overlap foreground SSE updates. They already notified the
    // reader. Compare only the directory changes, not those in-flight deltas.
    // Never downgrade a hydrated session (or child lane) back to summary-only:
    // keep cached messages and mark _staleBody so returning renders at 0ms.
    for (let i = 0; i < listed.length; i++) {
      const row = listed[i];
      if (!row._summary) continue;
      const mine = M.session(row.id);
      if (!mine || mine === row) continue;
      if (mine._summary !== true) {
        if (mine._tailWindow === true) { listed[i] = mine; continue; }
        if (!newer(row, mine)) { listed[i] = mine; continue; }
        // The user may have opened this thread while other reads were pending.
        if (!mine._staleBody && !backgroundStream(row, mine)) { listed[i] = mine; continue; }
        if (mine._staleBody && mine._summarySnap && backgroundStream(row, mine) &&
            (touched.get(row.id) || 0) <= startRev && deepEqual({ ...mine._summarySnap, rev: row.rev,
              ...('updatedAt' in row ? { updatedAt: row.updatedAt } : {}),
              ...('lastActivityAt' in row ? { lastActivityAt: row.lastActivityAt } : {}) }, row)) {
          mine.rev = row.rev;
          if ('updatedAt' in row) mine.updatedAt = row.updatedAt;
          if ('lastActivityAt' in row) mine.lastActivityAt = row.lastActivityAt;
          mine._summarySnap = row;
          listed[i] = mine;
          continue;
        }
        listed[i] = mergeSummaryIntoHydrated(mine, row);
        continue;
      }
      if (!newer(row, mine)) continue;
      if (backgroundStream(row, mine) &&
          (touched.get(row.id) || 0) <= startRev && deepEqual({ ...mine, rev: row.rev,
            ...('updatedAt' in row ? { updatedAt: row.updatedAt } : {}) }, row)) {
        // touchSession advances both rev and updatedAt on every text delta.
        // lastActivityAt, pending actions and all other metadata still matter.
        mine.rev = row.rev;
        if ('updatedAt' in row) mine.updatedAt = row.updatedAt;
        listed[i] = mine;
      }
    }
    const beforeSig = sessionsEmittedOnce ? sessionsStateSig() : null;
    const fresh = [];
    const changedForApprovals = [];
    const kids = createChildrenMap();
    const keepPolled = (mine, s, checkTouched) => {
      if (!mine) return false;
      if (checkTouched && (touched.get(s.id) || 0) > startRev) return true;
      if (mine._summary !== true && s._summary === true) return true;
      if (mine._summary === true && s._summary !== true) return false;
      if (mine._staleBody === true && isFreshHydrated(s)) {
        return Number.isSafeInteger(mine._bodyRev) && Number.isSafeInteger(s.rev) && mine._bodyRev > s.rev;
      }
      return newer(mine, s) || sameVersion(mine, s) && !(isPartialSession(mine) && isFreshHydrated(s));
    };
    listed.forEach((s) => {
      if (!isChild(s)) { fresh.push(s); return; }
      if ((removed.get(s.id) || 0) > startRev || (removed.get(s.parentSessionId) || 0) > startRev) return;
      const mine = M.children.get(s.id);
      const keepMine = keepPolled(mine, s, false);
      const chosen = keepMine ? mine : s;
      kids.set(s.id, chosen);
      if (!keepMine && isFreshHydrated(chosen)) changedForApprovals.push(chosen);
    });
    M.children = kids;
    bumpIdx('children');
    const cur = new Map(M.sessions.map((s) => [s.id, s]));
    const seen = new Set();
    const next = [];
    fresh.forEach((s) => {
      seen.add(s.id);
      if ((removed.get(s.id) || 0) > startRev) return;
      pruneClearedDraftAttachments(s);
      const mine = cur.get(s.id);
      // 本地刚改过的、版本更新的保留本地；版本相同也保留本地（同一份内容，不必替换对象）。
      // 只有旧后端缺 rev 才由 newer / sameVersion 回退到 updatedAt。流式增量可能只推进 rev。
      const keepMine = keepPolled(mine, s, true);
      const chosen = keepMine ? mine : s;
      next.push(chosen);
      if (!keepMine && isFreshHydrated(chosen)) changedForApprovals.push(chosen);
    });
    M.sessions.forEach((s) => { if (!seen.has(s.id) && (touched.get(s.id) || 0) > startRev) next.push(s); });
    M.sessions = next;
    sortSessions();
    if (!sessionsEmittedOnce) trackApprovals();
    else for (let i = 0; i < changedForApprovals.length; i++) trackApprovals(false, changedForApprovals[i]);
    // 回前台时轮询可能先于积压的 SSE 帧返回。用新快照对齐订阅，只通知一次，后续增量仍按 baseRev 校验。
    const latest = watched && M.session(watched.id);
    if (latest && isFreshHydrated(latest) && Number.isSafeInteger(latest.rev) &&
        (!Number.isSafeInteger(watched.base?.rev) || latest.rev > watched.base.rev)) {
      watched.base = latest;
      emit('session', latest);
    }
    if (latest && isFreshHydrated(latest)) reconcileSubmissionPreviews(latest);
    if (!sessionsEmittedOnce) {
      sessionsEmittedOnce = true;
      emit('sessions');
    } else if (beforeSig !== sessionsStateSig()) {
      emitOrDeferWhileTyping('sessions');
    }
  };

  /* 原生历史目录独立于彗心会话：读取目录不会创建项目、恢复运行时或获取模型。 */
  let nativeSessionsRequest = null, nativeSessionsLoadedAt = 0, nativeGroupsEpoch = 0;
  const nativeGroupRequests = new Map(), nativeGroupEngineRequests = new Map();
  const nativeSessionImports = new Map(), nativeSessionLinks = new Map();
  // Refresh-only folder preview: never persist transcript rows, native IDs or counts.
  const NATIVE_FOLDERS_KEY = 'mh-v05-sidebar-folders-v1';
  const NATIVE_FOLDERS_AGE = 7 * 864e5, NATIVE_FOLDERS_BYTES = 128 * 1024;
  let nativeFolderPreviewAt = 0;
  function previewFolders(rows) {
    const unique = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row.project !== 'string' || !row.project.trim() || row.project.length > 4096 || /[\u0000-\u001f\u007f]/.test(row.project)) continue;
      const key = row.project.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (!unique.has(key)) unique.set(key, { project: row.project,
        title: typeof row.title === 'string' && row.title.length <= 256 && !/[\u0000-\u001f\u007f]/.test(row.title) ? row.title : MH.basename(row.project) });
      if (unique.size === 256) break;
    }
    return Array.from(unique.values());
  }
  function readFolderPreview() {
    try {
      const raw = sessionStorage.getItem(NATIVE_FOLDERS_KEY);
      if (!raw || raw.length * 2 > NATIVE_FOLDERS_BYTES) return [];
      const saved = JSON.parse(raw), age = Date.now() - saved.savedAt;
      if (saved.version !== 1 || !Number.isFinite(saved.savedAt) || age < 0 || age > NATIVE_FOLDERS_AGE || !Array.isArray(saved.rows) || saved.rows.length > 256) return [];
      nativeFolderPreviewAt = saved.savedAt;
      return previewFolders(saved.rows);
    } catch (_) { return []; }
  }
  function saveFolderPreview() {
    try {
      const raw = JSON.stringify({ version: 1, savedAt: nativeFolderPreviewAt, rows: M.nativeFolderPreview });
      if (raw.length * 2 <= NATIVE_FOLDERS_BYTES) sessionStorage.setItem(NATIVE_FOLDERS_KEY, raw);
      else sessionStorage.removeItem(NATIVE_FOLDERS_KEY);
    } catch (_) { /* Storage denial does not block the authoritative catalog. */ }
  }
  M.nativeFolderPreview = readFolderPreview();
  M.nativeHistoryFor = function (s, engine) {
    if (!s || !engine) return null;
    const bound = s.nativeHistories && s.nativeHistories[engine];
    if (bound && typeof bound === 'object') return bound;
    const legacy = s.nativeHistory;
    return legacy && (legacy.engine === engine || !legacy.engine && s.engine === engine) ? legacy : null;
  };
  M.nativeHistoryReadOnly = function (s, engine) {
    if (!s) return false;
    if ((s.nativeHistory || s.nativeHistories && Object.keys(s.nativeHistories).length) && !String(s.project || '').trim()) return true;
    if (engine && (s.messages || []).some((m) => m && m.role === 'agent' && m.engine === engine && !m.nativeHistoryId)) return false;
    const binding = M.nativeHistoryFor(s, engine);
    if (!binding || binding.canResume !== false) return false;
    if (engine === 'antigravity' && binding.reason === 'antigravity_native_history_view_only' && binding.id) {
      const page = typeof M.nativeTranscript === 'function' ? M.nativeTranscript(s) : null;
      if (page && page.sourceId === binding.id && typeof page.canResume === 'boolean') return page.canResume === false;
      const src = typeof M.nativeTranscriptSources === 'function'
        ? M.nativeTranscriptSources(s).find((x) => x && x.id === binding.id && x.engine === engine) : null;
      if (src && src.canResume === true) return false;
      const row = typeof M.nativeSessionFor === 'function' ? M.nativeSessionFor(s) : null;
      if (row && row.id === binding.id && typeof row.canResume === 'boolean') return row.canResume === false;
    }
    return true;
  };
  M.nativeHistoryNotice = function (s, engine) {
    if (!s) return '';
    const page = M.nativeTranscript && M.nativeTranscript(s);
    if (page && page.engine === engine && page.loaded && !page.stale) {
      return page.coverage && page.coverage.history === 'partial' ? '此来源有部分内容无法读取' : '';
    }
    const partial = (h) => !!(h && (h.truncated || h.coverage && (h.coverage.history === 'partial' || h.coverage.truncated)));
    const binding = M.nativeHistoryFor(s, engine);
    if (partial(binding)) return '仅显示部分历史' + (M.nativeHistoryReadOnly(s, engine) ? '' : '，继续时由原生会话恢复上下文');
    const histories = Object.assign({}, s.nativeHistories || {});
    if (s.nativeHistory && s.nativeHistory.engine && !histories[s.nativeHistory.engine]) histories[s.nativeHistory.engine] = s.nativeHistory;
    const engines = Object.keys(histories).filter((id) => partial(histories[id]));
    return engines.length ? engines.map(MH.engineName).join('、') + '：仅显示部分历史' : '';
  };
  const sessionNativeIdx = {
    arr: null, ver: -1, len: -1, first: null, last: null,
    childrenRef: null, childrenVer: -1, childrenSize: -1,
    byBindingKey: new Map(), byEngineNativeId: new Map()
  };
  function ensureSessionNativeIdx() {
    const arr = M.sessions;
    if (arrStillValid(sessionNativeIdx, arr, idxVer.sessionNative)
      && sessionNativeIdx.childrenRef === M.children
      && sessionNativeIdx.childrenVer === idxVer.children
      && sessionNativeIdx.childrenSize === M.children.size) {
      return sessionNativeIdx;
    }
    const byBindingKey = new Map();
    const byEngineNativeId = new Map();
    const indexSession = (s) => {
      if (!s || !s.id) return;
      const sid = s.id;
      if (s.nativeHistories && typeof s.nativeHistories === 'object') {
        const keys = Object.keys(s.nativeHistories);
        for (let i = 0; i < keys.length; i++) {
          const eng = keys[i], h = s.nativeHistories[eng];
          if (h && typeof h === 'object' && h.id) {
            const bk = eng + '\0' + h.id;
            if (!byBindingKey.has(bk)) byBindingKey.set(bk, sid);
          }
        }
      }
      const legacy = s.nativeHistory;
      if (legacy && typeof legacy === 'object' && legacy.id) {
        const eng = legacy.engine || s.engine;
        if (eng && !(s.nativeHistories && s.nativeHistories[eng] && typeof s.nativeHistories[eng] === 'object')) {
          const bk = eng + '\0' + legacy.id;
          if (!byBindingKey.has(bk)) byBindingKey.set(bk, sid);
        }
      }
      let pushedLegacyKey = null;
      if (s.nativeIds && typeof s.nativeIds === 'object') {
        const keys = Object.keys(s.nativeIds);
        for (let i = 0; i < keys.length; i++) {
          const eng = keys[i], nid = s.nativeIds[eng];
          if (!nid) continue;
          const nk = eng + '\0' + nid;
          let bucket = byEngineNativeId.get(nk);
          if (!bucket) { bucket = []; byEngineNativeId.set(nk, bucket); }
          bucket.push(sid);
          if (s.engine === eng && s.nativeId === nid) pushedLegacyKey = nk;
        }
      }
      if (s.engine && s.nativeId) {
        const nk = s.engine + '\0' + s.nativeId;
        if (nk !== pushedLegacyKey) {
          let bucket = byEngineNativeId.get(nk);
          if (!bucket) { bucket = []; byEngineNativeId.set(nk, bucket); }
          bucket.push(sid);
        }
      }
    };
    for (let i = 0; i < arr.length; i++) indexSession(arr[i]);
    M.children.forEach(indexSession);
    sessionNativeIdx.arr = arr;
    sessionNativeIdx.ver = idxVer.sessionNative;
    sessionNativeIdx.len = arr.length;
    sessionNativeIdx.first = arr.length ? arr[0] : null;
    sessionNativeIdx.last = arr.length ? arr[arr.length - 1] : null;
    sessionNativeIdx.childrenRef = M.children;
    sessionNativeIdx.childrenVer = idxVer.children;
    sessionNativeIdx.childrenSize = M.children.size;
    sessionNativeIdx.byBindingKey = byBindingKey;
    sessionNativeIdx.byEngineNativeId = byEngineNativeId;
    return sessionNativeIdx;
  }
  const nativeCatalogIdx = {
    arr: null, len: -1, first: null, last: null,
    pagesSig: '', linksSize: -1,
    byId: new Map(), byEngineNativeId: new Map(), byLinkedSession: new Map()
  };
  function nativePagesSignature() {
    const parts = [];
    const pages = M.nativeSessionPages || {};
    const pKeys = Object.keys(pages);
    for (let i = 0; i < pKeys.length; i++) {
      const k = pKeys[i], items = pages[k] && pages[k].items;
      parts.push('p:' + k + ':' + (items ? items.length : 0) + ':' + (items && items.length ? items[0].id + ',' + items[items.length - 1].id : ''));
    }
    const ePages = M.nativeSessionEnginePages || {};
    const eKeys = Object.keys(ePages);
    for (let i = 0; i < eKeys.length; i++) {
      const k = eKeys[i], items = ePages[k] && ePages[k].items;
      parts.push('e:' + k + ':' + (items ? items.length : 0) + ':' + (items && items.length ? items[0].id + ',' + items[items.length - 1].id : ''));
    }
    return parts.join('|');
  }
  function ensureNativeCatalogIdx() {
    const arr = M.nativeSessions || [];
    const pagesSig = nativePagesSignature();
    const linksSize = nativeSessionLinks.size;
    if (nativeCatalogIdx.arr === arr
      && nativeCatalogIdx.len === arr.length
      && (arr.length === 0 || (nativeCatalogIdx.first === arr[0] && nativeCatalogIdx.last === arr[arr.length - 1]))
      && nativeCatalogIdx.pagesSig === pagesSig
      && nativeCatalogIdx.linksSize === linksSize) {
      return nativeCatalogIdx;
    }
    const byId = new Map();
    const byEngineNativeId = new Map();
    const byLinkedSession = new Map();
    let pos = 0;
    const addList = (items) => {
      if (!Array.isArray(items) || !items.length) return;
      for (let i = 0; i < items.length; i++) {
        const row = items[i];
        if (!row) continue;
        const idxPos = pos++;
        if (row.id && !byId.has(row.id)) byId.set(row.id, row);
        if (row.engine && row.nativeId) {
          const nk = row.engine + '\0' + row.nativeId;
          let bucket = byEngineNativeId.get(nk);
          if (!bucket) { bucket = []; byEngineNativeId.set(nk, bucket); }
          bucket.push({ pos: idxPos, row });
        }
        const linked = (row.id && nativeSessionLinks.get(row.id)) || row.linkedSessionId;
        if (linked) {
          let bucket = byLinkedSession.get(linked);
          if (!bucket) { bucket = []; byLinkedSession.set(linked, bucket); }
          bucket.push({ pos: idxPos, row });
        }
      }
    };
    addList(arr);
    const pages = M.nativeSessionPages || {};
    const pKeys = Object.keys(pages);
    for (let i = 0; i < pKeys.length; i++) addList(pages[pKeys[i]] && pages[pKeys[i]].items);
    const ePages = M.nativeSessionEnginePages || {};
    const eKeys = Object.keys(ePages);
    for (let i = 0; i < eKeys.length; i++) addList(ePages[eKeys[i]] && ePages[eKeys[i]].items);
    nativeCatalogIdx.arr = arr;
    nativeCatalogIdx.len = arr.length;
    nativeCatalogIdx.first = arr.length ? arr[0] : null;
    nativeCatalogIdx.last = arr.length ? arr[arr.length - 1] : null;
    nativeCatalogIdx.pagesSig = pagesSig;
    nativeCatalogIdx.linksSize = linksSize;
    nativeCatalogIdx.byId = byId;
    nativeCatalogIdx.byEngineNativeId = byEngineNativeId;
    nativeCatalogIdx.byLinkedSession = byLinkedSession;
    return nativeCatalogIdx;
  }
  M.nativeSessionLink = function (row) {
    if (!row) return null;
    const idx = ensureSessionNativeIdx();
    const conflicts = (s) => {
      if (s.relocatedHistories?.some(source => source.id === row.id) ||
          (s.hasRelocatedHistory || s.projectRelocationSeq) && !hasNativeIdentity(s)) return true;
      const own = M.nativeHistoryFor(s, row.engine);
      return !!(own && own.id && own.id !== row.id && own.nativeFormat && row.nativeFormat && own.nativeFormat !== row.nativeFormat);
    };
    // A precise source reference wins over older engine/nativeId-only matches.
    if (row.engine && row.id) {
      const exactId = idx.byBindingKey.get(row.engine + '\0' + row.id);
      const exact = exactId ? M.session(exactId) : null;
      if (exact && M.nativeHistoryFor(exact, row.engine)?.id === row.id) return exact;
    }
    const linked = nativeSessionLinks.get(row.id) || row.linkedSessionId;
    if (linked) {
      const target = M.session(linked);
      if (target && !conflicts(target)) return target;
    }
    if (row.engine && row.nativeId) {
      const bucket = idx.byEngineNativeId.get(row.engine + '\0' + row.nativeId);
      if (bucket) {
        for (let i = 0; i < bucket.length; i++) {
          const s = M.session(bucket[i]);
          if (s && !conflicts(s)) return s;
        }
      }
    }
    return null;
  };
  M.nativeSessionFor = function (s) {
    if (!s) return null;
    const cat = ensureNativeCatalogIdx();
    const engine = s.engine || M.sessionEngine(s), binding = M.nativeHistoryFor(s, engine);
    const own = binding && binding.id;
    if (own) return cat.byId.get(own) || { id: own, engine: s.engine };
    const linkedBucket = s.id ? cat.byLinkedSession.get(s.id) : null;
    const nid = (s.nativeIds && s.nativeIds[engine]) || (s.engine === engine ? s.nativeId : null);
    const nidBucket = engine && nid ? cat.byEngineNativeId.get(engine + '\0' + nid) : null;
    if (!linkedBucket && !nidBucket) return null;
    let bestPos = Infinity, bestRow = null;
    const check = (bucket) => {
      if (!bucket) return;
      for (let i = 0; i < bucket.length; i++) {
        const entry = bucket[i];
        if (entry.pos >= bestPos) break;
        const row = entry.row;
        if (row.engine !== engine) continue;
        const linked = M.nativeSessionLink(row);
        if (linked && linked.id === s.id) { bestPos = entry.pos; bestRow = row; break; }
      }
    };
    check(linkedBucket);
    check(nidBucket);
    return bestRow;
  };
  M.nativeSessionRows = () => M.nativeSessions.filter((row) => {
    const linked = M.nativeSessionLink(row);
    // Archived/hidden Huixin references still need a reachable native-history row.
    return !linked || linked.archived || linked.parentSessionId || row.engine !== (linked.engine || M.sessionEngine(linked));
  });
  M.loadNativeSessions = function (options) {
    options = options || {};
    if (nativeSessionsRequest) return nativeSessionsRequest;
    if (options.more && !M.nativeSessionCursor) return Promise.resolve(M.nativeSessions);
    if (!options.force && !options.more && nativeSessionsLoadedAt && Date.now() - nativeSessionsLoadedAt < 30e3) return Promise.resolve(M.nativeSessions);
    const more = !!options.more, cursor = more ? M.nativeSessionCursor : null;
    const silent = !!(options.silent && M.nativeSessionGroupsLoaded && !options.force);
    if (!more) nativeGroupsEpoch++;
    if (!silent) {
      M.nativeSessionsLoading = true;
      M.nativeSessionsForceLoading = !!options.force;
      M.nativeSessionsError = false;
      emit('nativeSessions');
    }
    // One bounded read releases the shared slot even if fetch/body parsing stalls.
    // Racing the whole API promise also prevents late responses from mutating state.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer;
    const expired = new Promise((_, reject) => { timer = setTimeout(() => {
      reject(Object.assign(new Error('本机会话目录读取超时，请重试'), { code: 'NATIVE_DIRECTORY_TIMEOUT' }));
      if (controller) controller.abort();
    }, 20000); });
    const read = Promise.resolve().then(() => api.get('/api/native-sessions' + api.qs({ limit: 30, cursor, refresh: options.force ? 1 : null }), controller ? { signal: controller.signal } : undefined));
    nativeSessionsRequest = Promise.race([read, expired])
      .then((r) => {
        if (!r || !Array.isArray(r.items)) throw new Error('本机会话目录未返回有效列表');
        if (r.groups !== undefined && (!Array.isArray(r.groups) || r.groups.some(g => !g || typeof g.key !== 'string' || !g.key ||
          !(g.project === null || typeof g.project === 'string' && g.project.trim()) || !Number.isSafeInteger(g.count) || g.count < 0))) throw new Error('本机项目目录未返回有效分组');
        if (Array.isArray(r.groups)) {
          const keys = new Set(r.groups.map(g => g.key));
          if (r.items.some(row => row && typeof row.projectKey === 'string' && !keys.has(row.projectKey))) throw new Error('本机项目目录与会话分组不一致');
        }
        const rows = new Map((more ? M.nativeSessions : []).map((row) => [row.id, row]));
        for (const row of r && Array.isArray(r.items) ? r.items : []) {
          if (row && typeof row.id === 'string' && typeof row.engine === 'string') rows.set(row.id,
            nativeSessionLinks.has(row.id) ? Object.assign({}, row, { linkedSessionId: nativeSessionLinks.get(row.id) }) : row);
        }
        M.nativeSessions = Array.from(rows.values());
        if (Array.isArray(r.groups)) {
          const previous = new Map(M.nativeSessionGroups.map((g) => [g.key, g]));
          M.nativeSessionGroups = r.groups;
          M.nativeSessionGroupsLoaded = true;
          const keys = new Set(M.nativeSessionGroups.map((g) => g.key));
          Object.keys(M.nativeSessionPages).forEach((key) => { if (!keys.has(key)) delete M.nativeSessionPages[key]; });
          Object.keys(M.nativeSessionEnginePages || {}).forEach((ck) => {
            const pKey = ck.split(':')[0];
            if (!keys.has(pKey)) delete M.nativeSessionEnginePages[ck];
          });
          M.nativeSessionGroups.forEach((g) => {
            const old = previous.get(g.key), page = M.nativeSessionPages[g.key];
            const changed = options.force || !old || old.updatedAt !== g.updatedAt || old.count !== g.count;
            if (page && changed) page.loadedAt = 0;
            if (changed) {
              Object.keys(M.nativeSessionEnginePages || {}).forEach((ck) => {
                if (ck.startsWith(g.key + ':')) M.nativeSessionEnginePages[ck].loadedAt = 0;
              });
            }
          });
        }
        M.nativeSessionStatuses = Array.isArray(r.statuses) ? r.statuses.filter(s => s && typeof s === 'object') : [];
        M.nativeSessionsTruncated = r.truncated === true;
        M.nativeDirectoryPartial = M.nativeSessionsTruncated || M.nativeSessionStatuses.some(s => s.status === 'partial' || s.status === 'error' || s.status === 'unsupported' || s.truncated);
        // Only a complete all-folder catalog can evict previous folder metadata.
        if (Array.isArray(r.groups) && !more) {
          if (!M.nativeDirectoryPartial || !nativeFolderPreviewAt) nativeFolderPreviewAt = Date.now();
          M.nativeFolderPreview = previewFolders(M.nativeDirectoryPartial ? r.groups.concat(M.nativeFolderPreview) : r.groups);
          saveFolderPreview();
        }
        M.nativeSessionCursor = r && typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
        nativeSessionsLoadedAt = Date.now(); return M.nativeSessions;
      }).catch((err) => {
        if (err && (err.status === 401 || err.status === 403)) {
          M.nativeFolderPreview = [];
          nativeFolderPreviewAt = 0;
          try { sessionStorage.removeItem(NATIVE_FOLDERS_KEY); } catch (_) {}
        }
        if (!silent) M.nativeSessionsError = true;
        nativeSessionsLoadedAt = Date.now(); throw err;
      }).finally(() => {
        clearTimeout(timer);
        nativeSessionsRequest = null; M.nativeSessionsLoading = false; M.nativeSessionsForceLoading = false; emit('nativeSessions');
      });
    return nativeSessionsRequest;
  };
  M.loadNativeSessionGroup = function (key, options) {
    options = options || {};
    if (nativeGroupRequests.has(key)) return nativeGroupRequests.get(key);
    if (!M.nativeSessionGroups.some((g) => g.key === key)) return Promise.reject(new Error('本机会话文件夹已变化，请刷新列表'));
    const page = M.nativeSessionPages[key] || (M.nativeSessionPages[key] = { items: [], cursor: null, loaded: false, loadedAt: 0, loading: false, error: false });
    if (options.more && page.loaded && !page.cursor) return Promise.resolve(page);
    if (!options.force && !options.more && page.loadedAt && Date.now() - page.loadedAt < 30e3) return Promise.resolve(page);
    const epoch = nativeGroupsEpoch, more = !!options.more, cursor = more ? page.cursor : null;
    page.loading = true; page.error = false; page.changed = false; emit('nativeSessions');
    const request = Promise.resolve().then(() => api.get('/api/native-sessions' + api.qs({ projectKey: key, limit: 6, cursor })))
      .then((r) => {
        if (epoch !== nativeGroupsEpoch || M.nativeSessionPages[key] !== page) return page;
        if (!r || !Array.isArray(r.items) || r.items.some((row) => !row || row.projectKey !== key)) throw new Error('文件夹未返回有效会话列表');
        const rows = new Map((more ? page.items : []).map((row) => [row.id, row]));
        r.items.forEach((row) => rows.set(row.id, nativeSessionLinks.has(row.id) ? Object.assign({}, row, { linkedSessionId: nativeSessionLinks.get(row.id) }) : row));
        page.items = Array.from(rows.values()); page.cursor = r.nextCursor || null; page.loaded = true; page.loadedAt = Date.now();
        const all = new Map(M.nativeSessions.map((row) => [row.id, row])); page.items.forEach((row) => all.set(row.id, row)); M.nativeSessions = Array.from(all.values());
        return page;
      }).catch((err) => {
        if (epoch === nativeGroupsEpoch && M.nativeSessionPages[key] === page) { page.error = true; page.changed = err && err.status === 409; page.loadedAt = Date.now(); }
        throw err;
      }).finally(() => { nativeGroupRequests.delete(key); page.loading = false; emit('nativeSessions'); });
    nativeGroupRequests.set(key, request); return request;
  };
  M.loadNativeSessionGroupEngine = function (key, engine, options) {
    options = options || {};
    if (!key || !engine) return Promise.resolve(null);
    const ck = key + ':' + engine;
    if (nativeGroupEngineRequests.has(ck)) return nativeGroupEngineRequests.get(ck);
    if (!M.nativeSessionGroups.some((g) => g.key === key)) return Promise.reject(new Error('本机会话文件夹已变化，请刷新列表'));
    const pages = M.nativeSessionEnginePages || (M.nativeSessionEnginePages = {});
    const page = pages[ck] || (pages[ck] = { items: [], cursor: null, loaded: false, loadedAt: 0, loading: false, error: false });
    if (options.more && page.loaded && !page.cursor) return Promise.resolve(page);
    if (!options.force && !options.more && page.loadedAt && Date.now() - page.loadedAt < 30e3) return Promise.resolve(page);
    const epoch = nativeGroupsEpoch, more = !!options.more, cursor = more ? page.cursor : null;
    page.loading = true; page.error = false; page.changed = false; emit('nativeSessions');
    const request = Promise.resolve().then(() => api.get('/api/native-sessions' + api.qs({ projectKey: key, engine, limit: 10, cursor })))
      .then((r) => {
        if (epoch !== nativeGroupsEpoch || pages[ck] !== page) return page;
        if (!r || !Array.isArray(r.items) || r.items.some((row) => !row || row.projectKey !== key)) throw new Error('文件夹未返回有效会话列表');
        const rows = new Map((more ? page.items : []).map((row) => [row.id, row]));
        r.items.forEach((row) => rows.set(row.id, nativeSessionLinks.has(row.id) ? Object.assign({}, row, { linkedSessionId: nativeSessionLinks.get(row.id) }) : row));
        page.items = Array.from(rows.values()); page.cursor = r.nextCursor || null; page.loaded = true; page.loadedAt = Date.now();
        const all = new Map(M.nativeSessions.map((row) => [row.id, row])); page.items.forEach((row) => all.set(row.id, row)); M.nativeSessions = Array.from(all.values());
        return page;
      }).catch((err) => {
        if (epoch === nativeGroupsEpoch && pages[ck] === page) { page.error = true; page.changed = err && err.status === 409; page.loadedAt = Date.now(); }
        throw err;
      }).finally(() => { nativeGroupEngineRequests.delete(ck); page.loading = false; emit('nativeSessions'); });
    nativeGroupEngineRequests.set(ck, request); return request;
  };
  M.importNativeSession = function (id) {
    if (nativeSessionImports.has(id)) return nativeSessionImports.get(id);
    // Even an existing reference goes through the reader so external new turns are appended.
    const request = Promise.resolve().then(() => api.post('/api/native-sessions/' + enc(id) + '/import', {}))
      .then((r) => {
        const s = r && r.session;
        if (!s || typeof s.id !== 'string' || !Array.isArray(s.messages)) throw new Error('本机会话读取未返回有效历史');
        nativeSessionLinks.set(id, s.id);
        touch(s.id); upsertSession(s);
        M.nativeSessions = M.nativeSessions.map((row) => row.id === id ? Object.assign({}, row, { linkedSessionId: s.id }) : row);
        emit('sessions'); emit('nativeSessions'); return s;
      }).finally(() => nativeSessionImports.delete(id));
    nativeSessionImports.set(id, request); return request;
  };
  // Native transcripts stay in their original source. Only references are stored
  // in Huixin; the currently viewed pages live in this bounded-source memory cache.
  const nativeReferences = new Map(), nativeReferenceRequests = new Map(), nativeSourceLists = new Map();
  const nativeSourceRequests = new Map(), nativeSelections = new Map(), nativeTranscripts = new Map(), nativePageRequests = new Map();
  const nativeTranscriptEvent = (sid) => emit('nativeTranscript', { sid });
  const hasNativeIdentity = (s) => !!(s && (s.nativeId || s.nativeHistory || Object.keys(s.nativeHistories || {}).length || Object.values(s.nativeIds || {}).some(Boolean)));
  const historyContextReasons = new Set(['no_context_sample', 'unsupported_engine', 'last_native_call', 'capacity_only', 'invalid_last_usage', 'info_unavailable', 'invalid_capacity', 'compacted', 'rollback', 'model_changed', 'turn_changed', 'identity_mismatch', 'malformed_record']);
  const nativeContextPath = value => { const text = typeof value === 'string' ? value.replace(/\\/g, '/').replace(/\/+$/, '') : ''; return /^(?:[A-Za-z]:|\/\/)/.test(text) ? text.toLowerCase() : text; };
  // A binding fence survives state polling (which replaces session objects).
  function nativeReadBinding(s, source) {
    if (!s || !source) return null;
    const ref = r => r ? [r.id, r.engine, r.nativeId, nativeContextPath(r.project), r.nativeFormat || null, r.sourceFingerprint || null] : null;
    // A detached transcript is read-only. The next execution gets its own
    // native ID and must not evict the earlier pages being read.
    if (source.relocated) {
      const saved = s.relocatedHistories?.find(row => row.id === source.id);
      return saved ? JSON.stringify([s.id, nativeContextPath(s.project), !!s.archived, s.deletedAt, s.trashedAt, s.purgedAt, ref(saved), saved.sourceRevision]) : null;
    }
    return JSON.stringify([s.id, s.engine, s.accountConnectionId || null, nativeContextPath(s.project),
      !!s.archived, s.deletedAt || null, s.trashedAt || null, s.purgedAt || null,
      s.nativeId || null, s.nativeIds || {}, ref(s.nativeHistory), Object.entries(s.nativeHistories || {}).sort().map(([engine, r]) => [engine, ref(r)]), source.id, source.engine]);
  }
  function purgeNativePage(state) {
    clearHistoricalContext(state); state.messages = []; state.loaded = false; state.preview = false;
    state.nextCursor = null; state.hasMore = false; state.stale = true;
  }
  function nativePreviewImages(list, sourceId, sourceRevision) {
    if (!Array.isArray(list)) return [];
    const images = [];
    for (const a of list.slice(0, 8)) {
      if (!a || a.kind !== 'image' || a.readonly !== true || !/^ni_[a-f0-9]{64}$/.test(a.id) ||
        a.sourceId !== sourceId || a.sourceRevision !== sourceRevision ||
        typeof a.name !== 'string' || !a.name || a.name.length > 512 || /[\u0000-\u001f\u007f]/.test(a.name)) continue;
      const item = {id: a.id, kind: 'image', name: a.name, sourceId, sourceRevision, readonly: true, status: a.status};
      if (a.status === 'available' && ['image/png', 'image/jpeg', 'image/webp'].includes(a.mime) &&
        /^nh_[a-f0-9]{64}$/.test(sourceId) && /^[a-f0-9]{64}$/.test(sourceRevision) &&
        a.preview === '/api/native-sessions/' + sourceId + '/images/' + a.id + '?sourceRevision=' + sourceRevision) {
        item.mime = a.mime; item.preview = a.preview;
      } else if (a.status === 'unavailable') {
        if (typeof a.errorCode === 'string' && /^[a-z0-9_]{1,80}$/.test(a.errorCode)) item.errorCode = a.errorCode;
      } else continue;
      images.push(item);
    }
    return images;
  }
  M.seedNativeReadPreview = function (value) {
    if (!value || value.preview !== true || value.readonly !== true) return false;
    const s = M.session(value.sessionId), source = value.source;
    const bound = s && (s.nativeHistories && s.nativeHistories[s.engine] || s.nativeHistory);
    const safe = text => typeof text === 'string' && text.length > 0 && text.length <= 512 && !/[\u0000-\u001f\u007f]/.test(text);
    const at = Date.parse(value.capturedAt), expires = Date.parse(value.expiresAt), now = Date.now();
    if (!s || s.archived || s.deletedAt || s.trashedAt || s.purgedAt || !bound || !source ||
      !safe(value.sessionId) || value.sessionId.length > 256 || value.sessionId.trim() !== value.sessionId ||
      !/^nh_[a-f0-9]{64}$/.test(value.sourceId) || bound.id !== value.sourceId || source.id !== value.sourceId ||
      !safe(value.sourceRevision) || source.sourceRevision !== value.sourceRevision ||
      value.engine !== s.engine || bound.engine !== value.engine || source.engine !== value.engine ||
      !safe(value.nativeSessionId) || bound.nativeId !== value.nativeSessionId || source.nativeId !== value.nativeSessionId ||
      [s.nativeId, s.nativeIds && s.nativeIds[s.engine]].some(id => id != null && id !== value.nativeSessionId) ||
      !safe(value.project) || nativeContextPath(value.project) !== nativeContextPath(s.project) ||
      nativeContextPath(source.project) !== nativeContextPath(s.project) || bound.project && nativeContextPath(bound.project) !== nativeContextPath(s.project) ||
      (value.accountConnectionId ?? null) !== (s.accountConnectionId ?? null) || s.accountConnectionId && s.accountConnectionId !== 'local-native' ||
      !Number.isFinite(at) || !Number.isFinite(expires) || at > now || expires <= now || expires <= at || expires - at > 300000 ||
      !Array.isArray(value.messages) || !value.messages.length || value.messages.length > 100) return false;
    const second = s.nativeHistory;
    if (second && second.engine === s.engine && (second.id !== bound.id || second.nativeId !== bound.nativeId)) return false;
    let total = 0;
    const messages = [];
    for (const m of value.messages) {
      if (!m || !safe(m.id) || !['user', 'agent'].includes(m.role) || typeof m.text !== 'string' || m.engine !== value.engine || (total += m.text.length) > 65536) return false;
      const images = m.role === 'user' ? nativePreviewImages(m.attachments, value.sourceId, value.sourceRevision) : [];
      if (!m.text && !images.length) return false;
      const clean = {id: m.id, role: m.role, text: m.text, engine: m.engine};
      if (images.length) clean.attachments = images;
      if (safe(m.model)) clean.model = m.model;
      if (typeof m.createdAt === 'string' && Number.isFinite(Date.parse(m.createdAt))) clean.createdAt = m.createdAt;
      if (['commentary', 'final_answer'].includes(m.phase)) clean.phase = m.phase;
      if (m.segment) {
        const seg = m.segment;
        if (![seg.start, seg.end, seg.total].every(n => Number.isSafeInteger(n) && n >= 0) || seg.end > seg.total || seg.start > seg.end || seg.end - seg.start !== m.text.length) return false;
        clean.segment = {start: seg.start, end: seg.end, total: seg.total};
      }
      if (m.kind === 'native_notice' && m.notice && m.notice.origin === 'native_metadata' && m.notice.historical === true && ['api_error', 'task_notification', 'source_record'].includes(m.notice.type)) {
        clean.kind = 'native_notice'; clean.notice = {type: m.notice.type, origin: 'native_metadata', historical: true, title: '历史来源记录', summary: '', result: ''};
      }
      messages.push(clean);
    }
    const old = nativeTranscripts.get(value.sourceId);
    if (nativePageRequests.has(value.sourceId) || old && old.loaded && !old.preview) return false;
    nativeTranscripts.set(value.sourceId, {sourceId: value.sourceId, engine: value.engine, messages, sourceRevision: value.sourceRevision,
      nativeSessionId: value.nativeSessionId, project: value.project, contextSourceRevision: bound.sourceRevision || null,
      loaded: true, loading: false, error: null, preview: true, stale: true, nextCursor: null, hasMore: false,
      historicalContext: null, historicalContextStatus: null, lastUsed: now, previewExpiresAt: expires,
      binding: nativeReadBinding(s, bound)});
    return true;
  };
  function historicalContextStatus(value) {
    return value && ['available', 'unreported', 'invalidated'].includes(value.status) && historyContextReasons.has(value.reason) ? {status: value.status, reason: value.reason} : null;
  }
  function clearHistoricalContext(state, status = {status: 'invalidated', reason: 'identity_mismatch'}) {
    state.historicalContext = null;
    state.historicalContextStatus = status;
    state.contextEpoch = (state.contextEpoch || 0) + 1;
  }
  function historySourceChanged(source, state) {
    return !!(source && state && (source.engine && state.engine && source.engine !== state.engine || source.sourceRevision && state.sourceRevision && source.sourceRevision !== state.sourceRevision && source.sourceRevision !== state.contextSourceRevision ||
      source.nativeId && state.nativeSessionId && source.nativeId !== state.nativeSessionId ||
      source.project && state.project && nativeContextPath(source.project) !== nativeContextPath(state.project)));
  }
  function readHistoricalContext(value, state, revision) {
    if (!value || value.engine !== 'codex' || typeof value.nativeSessionId !== 'string' || !value.nativeSessionId || value.source !== 'codex_history_snapshot' || value.sourceId !== state.sourceId || value.sourceRevision !== revision || value.engine !== state.engine ||
      value.nativeSessionId !== state.nativeSessionId || nativeContextPath(value.project) !== nativeContextPath(state.project)) return null;
    const count = number => Number.isSafeInteger(number) && number >= 0;
    if (value.usedTokens !== null && !count(value.usedTokens) || value.capacityTokens !== null && (!count(value.capacityTokens) || value.capacityTokens === 0) || value.usedTokens === null && value.capacityTokens === null) return null;
    const snapshot = {source: value.source, sourceId: value.sourceId, sourceRevision: revision, engine: value.engine, nativeSessionId: value.nativeSessionId,
      project: typeof value.project === 'string' ? value.project : null, model: typeof value.model === 'string' && value.model ? value.model : null,
      turnId: typeof value.turnId === 'string' && value.turnId ? value.turnId : null, usedTokens: value.usedTokens, capacityTokens: value.capacityTokens,
      observedAt: typeof value.observedAt === 'string' && Number.isFinite(Date.parse(value.observedAt)) ? value.observedAt : null, stale: value.stale === true};
    if (value.usage && typeof value.usage === 'object') {
      const usage = {};
      ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens'].forEach(key => { if (count(value.usage[key])) usage[key] = value.usage[key]; });
      if (Object.keys(usage).length) snapshot.usage = usage;
    }
    return snapshot;
  }
  M.nativeTranscriptSources = function (value) {
    const s = typeof value === 'string' ? M.session(value) : value; if (!s) return [];
    const sources = new Map(), add = (source) => {
      if (!source?.id || !source.engine || sources.get(source.id)?.relocated) return;
      sources.set(source.id, Object.assign({}, sources.get(source.id), source));
    };
    // Keep the original history first, even when the new thread starts.
    const previous = Array.isArray(s.relocatedHistories) ? s.relocatedHistories : [];
    previous.forEach(row => add({ ...row, relocated: true, canResume: false }));
    Object.values(s.nativeHistories || {}).forEach(add); add(s.nativeHistory);
    M.nativeSessions.forEach((row) => { if (M.nativeSessionLink(row)?.id === s.id) add(row); });
    const extra = nativeReferences.get(s.id); if (extra) extra.forEach(add);
    const list = nativeSourceLists.get(s.id); if (list) list.sources.forEach(add);
    return Array.from(sources.values());
  };
  M.loadNativeTranscriptSources = function (sid, options) {
    options = options || {}; const s = M.session(sid); if (!s) return Promise.resolve([]);
    if (nativeSourceRequests.has(sid)) return nativeSourceRequests.get(sid);
    const signature = JSON.stringify([s.nativeIds, s.nativeId, s.engine, Object.keys(s.nativeHistories || {})]);
    const old = nativeSourceLists.get(sid);
    if (!options.force && old && old.signature === signature && Date.now() - old.at < 30e3) return Promise.resolve(M.nativeTranscriptSources(s));
    const state = old || { sources: [], statuses: [], loaded: false }; state.loading = true; state.error = null;
    nativeSourceLists.set(sid, state);
    const request = Promise.resolve().then(() => api.get('/api/native-sessions/for-session/' + enc(sid))).then((r) => {
      if (!r || !Array.isArray(r.sources)) throw new Error('未能读取此会话的原生历史来源');
      r.sources.forEach(source => { const page = nativeTranscripts.get(source.id); if (historySourceChanged(source, page)) { clearHistoricalContext(page); page.stale = true; } });
      state.sources = r.sources; state.statuses = r.statuses || []; state.loaded = true; state.signature = signature; state.at = Date.now();
      return M.nativeTranscriptSources(s);
    }).catch((error) => { state.error = error.message || '原生历史来源读取失败'; state.signature = signature; state.at = Date.now(); throw error; })
      .finally(() => { state.loading = false; nativeSourceRequests.delete(sid); nativeTranscriptEvent(sid); });
    nativeSourceRequests.set(sid, request); return request;
  };
  M.referenceNativeSession = function (id) {
    if (nativeReferenceRequests.has(id)) return nativeReferenceRequests.get(id);
    const request = Promise.resolve().then(() => api.post('/api/native-sessions/' + enc(id) + '/reference', {})).then((r) => {
      const s = r && r.session;
      if (!s || typeof s.id !== 'string' || !Array.isArray(s.messages)) throw new Error('原生会话引用无效');
      touch(s.id); upsertSession(s);
      if (!r.source?.relocated) {
        nativeSessionLinks.set(id, s.id);
        if (r.source) { if (!nativeReferences.has(s.id)) nativeReferences.set(s.id, new Map()); nativeReferences.get(s.id).set(id, r.source); }
        M.nativeSessions = M.nativeSessions.map((row) => row.id === id ? Object.assign({}, row, { linkedSessionId: s.id }) : row);
      }
      nativeSelections.set(s.id, id);
      emit('sessions'); emit('nativeSessions'); nativeTranscriptEvent(s.id); return s;
    }).finally(() => nativeReferenceRequests.delete(id));
    nativeReferenceRequests.set(id, request); return request;
  };
  M.nativeTranscript = function (value) {
    const s = typeof value === 'string' ? M.session(value) : value; if (!s) return null;
    const sources = M.nativeTranscriptSources(s), chosen = nativeSelections.get(s.id);
    const source = sources.find((x) => x.id === chosen) || sources.find((x) => x.engine === (s.engine || M.sessionEngine(s))) || sources[0];
    if (!source) {
      if (!hasNativeIdentity(s)) return null;
      const refs = nativeSourceLists.get(s.id);
      const statuses = refs && refs.statuses || [];
      const unavailable = refs && refs.loaded && !refs.loading ? statuses.map((x) => MH.engineName(x.engine) + '：' + (x.status === 'unsupported' ? '尚未接通历史查看' : '未找到可读取的原生记录')).join('；') : '';
      return { sourceId: null, messages: [], loaded: !!(refs && refs.loaded), loading: !!(refs && refs.loading), error: refs && refs.error || unavailable || null, statuses, nextCursor: null, hasMore: false };
    }
    // Older imports copied the messages but saved no verifiable revision.
    // Only display that copy, never whatever now occupies the old source ID.
    if (source.relocated && !source.sourceRevision) {
      const messages = (s.messages || []).filter(m => m.nativeHistoryId === source.id);
      return { sourceId: source.id, engine: source.engine, messages, copied: true, canResume: false, loaded: true };
    }
    if (!nativeTranscripts.has(source.id)) nativeTranscripts.set(source.id, { sourceId: source.id, engine: source.engine, messages: [], loaded: false, loading: false, error: null, nextCursor: null, hasMore: false, stale: false });
    const state = nativeTranscripts.get(source.id);
    if (state.binding && state.binding !== nativeReadBinding(s, source)) purgeNativePage(state);
    state.lastUsed = Date.now(); return state;
  };
  // Context lookup is cache-only: it neither creates a page nor reads a source.
  M.nativeTranscriptContext = function (value, engine) {
    const session = typeof value === 'string' ? M.session(value) : value; if (!session) return null;
    const sources = M.nativeTranscriptSources(session), chosen = nativeSelections.get(session.id);
    const source = sources.find(row => row.id === chosen) || sources.find(row => row.engine === engine);
    if (!source || source.relocated) return null;
    const state = nativeTranscripts.get(source.id), refs = nativeSourceLists.get(session.id);
    const nativeId = session.nativeIds && session.nativeIds[engine] || (session.engine === engine ? session.nativeId : null) ||
      session.nativeHistories && session.nativeHistories[engine] && session.nativeHistories[engine].nativeId || (session.nativeHistory && session.nativeHistory.engine === engine ? session.nativeHistory.nativeId : null);
    const actualId = state && state.nativeSessionId || source.nativeId || null, project = state && state.project || source.project || null;
    const mismatch = !!(state && state.binding && state.binding !== nativeReadBinding(session, source)) || source.engine !== engine || nativeId && actualId && nativeId !== actualId ||
      session.project && project && nativeContextPath(session.project) !== nativeContextPath(project) || historySourceChanged(source, state);
    const stale = !!(state && state.stale || mismatch);
    const snapshot = !stale && !(state && state.error) && !(refs && refs.error) && state && state.historicalContext ? JSON.parse(JSON.stringify(state.historicalContext)) : null;
    return {sourceId: source.id, sourceRevision: state && state.sourceRevision || source.sourceRevision || null, engine: source.engine,
      nativeSessionId: actualId, project, model: snapshot && snapshot.model || null,
      loaded: !!(state && state.loaded), loading: !!(state && state.loading || refs && refs.loading), error: mismatch ? 'native_history_binding_changed' : state && state.error || refs && refs.error || null,
      stale, preview: !!(state && state.preview), coverage: state && state.coverage || null, loadedMessages: state && Array.isArray(state.messages) ? state.messages.length : 0,
      snapshotStatus: mismatch ? {status: 'invalidated', reason: 'identity_mismatch'} : state && state.historicalContextStatus || null,
      snapshot};
  };
  M.loadNativeTranscript = async function (sid, options) {
    options = options || {}; const s = M.session(sid); if (!s || !hasNativeIdentity(s) && !M.nativeTranscriptSources(s).length) return null;
    let sourceCheckFailed = false;
    // Known opaque references already identify the exact source. Discovery is
    // needed only when no such reference exists; never substitute a latest log.
    const known = M.nativeTranscriptSources(s);
    const exact = known.find(row => row.id === options.sourceId) || known.find(row => row.id === nativeSelections.get(sid)) || known.find(row => row.engine === s.engine) || known[0];
    const direct = exact && /^nh_[a-f0-9]{64}$/.test(exact.id) && exact.nativeId && exact.project;
    if (!direct && !exact?.relocated) {
      try { await M.loadNativeTranscriptSources(sid, { force: !!(options.reset || options.refresh) }); }
      catch (error) { if (!M.nativeTranscriptSources(s).length) throw error; sourceCheckFailed = true; }
    }
    if (options.sourceId) {
      if (!M.nativeTranscriptSources(s).some((x) => x.id === options.sourceId)) throw new Error('此会话未关联所选历史来源');
      nativeSelections.set(sid, options.sourceId);
    }
    const state = M.nativeTranscript(s); if (!state || !state.sourceId || state.copied) return state;
    const source = M.nativeTranscriptSources(s).find((x) => x.id === state.sourceId);
    const changed = historySourceChanged(source, state);
    if (nativePageRequests.has(state.sourceId) && !options.reset && !options.refresh && !changed) return nativePageRequests.get(state.sourceId);
    if (options.reset || options.refresh || changed || sourceCheckFailed) clearHistoricalContext(state, changed ? {status: 'invalidated', reason: 'identity_mismatch'} : null);
    if (changed) state.stale = true;
    if (options.more && state.preview) return state;
    if (options.more ? state.loaded && !state.nextCursor : state.loaded && !state.preview && !options.reset && !options.refresh && !state.stale && Date.now() - (state.checkedAt || 0) < 30000) return state;
    const cursor = options.more ? state.nextCursor : null;
    if (!cursor && state.messages.length) { state.preview = true; state.nextCursor = null; state.hasMore = false; clearHistoricalContext(state, null); }
    const epoch = state.contextEpoch || 0, requestedRevision = source && source.sourceRevision || null;
    const binding = nativeReadBinding(s, source); state.binding = binding;
    const current = () => nativeTranscripts.get(state.sourceId) === state && (state.contextEpoch || 0) === epoch &&
      nativeReadBinding(M.session(sid), source) === binding;
    state.loading = true; state.error = null; nativeTranscriptEvent(sid);
    const request = Promise.resolve().then(() => api.get('/api/native-sessions/' + enc(state.sourceId) + '/messages' + api.qs({ limit: 50, cursor }))).then((r) => {
      if (!current()) return state;
      const liveSource = M.nativeTranscriptSources(M.session(sid)).find(row => row.id === state.sourceId);
      if (source.relocated && (!direct || r?.id !== source.id || r.engine !== source.engine || r.nativeId !== source.nativeId ||
          !r.project || nativeContextPath(r.project) !== nativeContextPath(source.project) ||
          typeof r.sourceRevision !== 'string' || r.sourceRevision !== requestedRevision ||
          source.nativeFormat && source.nativeFormat !== r.nativeFormat)) {
        throw Object.assign(new Error('迁移前的原生记录已变化，请在原目录核对'), { status: 409 });
      }
      if (!liveSource || requestedRevision && liveSource.sourceRevision && requestedRevision !== liveSource.sourceRevision && r && r.sourceRevision !== liveSource.sourceRevision) return state;
      if (!r || !Array.isArray(r.messages) || typeof r.sourceRevision !== 'string' || !r.sourceRevision) throw new Error('原生历史未返回有效页面');
      if (direct && (r.id !== source.id || r.engine !== source.engine || r.nativeId !== source.nativeId || !r.project || nativeContextPath(r.project) !== nativeContextPath(source.project))) throw Object.assign(new Error('原生历史未确认精确来源'), {status: 409});
      if (r.id && r.id !== state.sourceId || r.engine && r.engine !== state.engine || r.nativeId && source && source.nativeId && r.nativeId !== source.nativeId || r.project && source && source.project && nativeContextPath(r.project) !== nativeContextPath(source.project)) throw Object.assign(new Error('原生历史来源绑定已变化'), {status: 409});
      if (cursor && state.sourceRevision && state.sourceRevision !== r.sourceRevision) throw Object.assign(new Error('原生历史已变化，请刷新后查看'), { status: 409 });
      const key = (m) => m.id + ':' + (m.segment ? m.segment.start + '-' + m.segment.end : 'full');
      const seen = new Set(), combined = (cursor ? r.messages.concat(state.messages) : r.messages).filter((m) => { const k = key(m); if (seen.has(k)) return false; seen.add(k); return true; });
      state.messages = combined; state.sourceRevision = r.sourceRevision; state.coverage = r.coverage;
      if (source.relocated) state.canResume = false;
      else if (typeof r.canResume === 'boolean') state.canResume = r.canResume;
      if (r.reason !== undefined) state.reason = r.reason;
      state.nativeSessionId = r.nativeId || source && source.nativeId || null; state.project = r.project || source && source.project || null;
      state.contextSourceRevision = requestedRevision;
      state.historicalContextStatus = historicalContextStatus(r.historicalContextStatus);
      state.historicalContext = readHistoricalContext(r.historicalContext, state, r.sourceRevision);
      if (r.historicalContext && !state.historicalContext) state.historicalContextStatus = {status: 'invalidated', reason: 'malformed_record'};
      if (state.historicalContextStatus && state.historicalContextStatus.status !== 'available') state.historicalContext = null;
      state.loaded = true; state.preview = false; state.checkedAt = Date.now(); state.stale = r.stale === true || r.changed === true;
      if (state.stale) clearHistoricalContext(state);
      state.nextCursor = r.nextCursor || null; state.hasMore = !!state.nextCursor;
      // Evict inactive sources, never serialize a transcript into Huixin state/localStorage.
      const others = Array.from(nativeTranscripts.values()).filter((x) => x !== state && !x.loading).sort((a, b) => a.lastUsed - b.lastUsed);
      while (nativeTranscripts.size > 6 && others.length) nativeTranscripts.delete(others.shift().sourceId);
      return state;
    }).catch((error) => {
      if (!current()) return state;
      state.historicalContext = null; state.historicalContextStatus = null;
      state.error = error.message || '原生历史读取失败';
      if ([401, 403, 404, 409, 410].includes(error.status)) purgeNativePage(state);
      else if (state.messages.length) { state.preview = true; state.stale = true; state.nextCursor = null; state.hasMore = false; }
      throw error;
    }).finally(() => { if (nativePageRequests.get(state.sourceId) === request) { state.loading = false; nativePageRequests.delete(state.sourceId); nativeTranscriptEvent(sid); } });
    nativePageRequests.set(state.sourceId, request); return request;
  };
  M.selectNativeTranscript = (sid, id) => { nativeSelections.set(sid, id); return M.loadNativeTranscript(sid, { sourceId: id }); };
  M.threadMessages = function (s) {
    // Legacy copied previews remain untouched on disk but are not another source
    // of truth in the reader. Huixin-authored messages/tools/usage always remain.
    const messages = M.nativeTranscriptSources(s).length ? (s.messages || []).filter((m) => !m.nativeHistoryId) : s.messages || [];
    const pending = M.pendingUserMessages?.(s, messages);
    return pending?.length ? messages.concat(pending) : messages;
  };
  let lastTasksVersion = null, lastTasksLocalRev = -1;
  let snapshotTaskCount = 0, taskReadSeq = 0, firstTaskRead = null;
  function resetTaskReads() {
    lastTasksVersion = null; lastTasksLocalRev = -1;
    firstTaskRead = null;
    localTaskRev++;
    taskReadSeq++;
  }
  M.refreshTasks = function () {
    if (!M.tasksTruncated) return readTasks();
    if (firstTaskRead && firstTaskRead.rev === localTaskRev) return firstTaskRead.promise;
    const entry = {rev: localTaskRev};
    entry.promise = readTasks().finally(() => {
      if (firstTaskRead === entry) firstTaskRead = null;
    });
    firstTaskRead = entry;
    return entry.promise;
  };
  async function readTasks() {
    const seq = ++taskReadSeq;
    const startTaskRev = localTaskRev;
    const canCond = !!(!M.tasksTruncated && lastTasksVersion && lastTasksLocalRev === startTaskRev && queueSteerReceipts.size === 0);
    const reqOpts = M.tasksTruncated ? {timeoutMs: 20000} : undefined;
    const condUrl = canCond
      ? ('/api/tasks?knownVersion=' + enc(lastTasksVersion) + (lastTasksVersion.startsWith('tv1:') ? '&delta=1' : ''))
      : '/api/tasks';
    let r = await api.get(condUrl, reqOpts);
    if (seq !== taskReadSeq) return false;
    if (r && r.unchanged === true && canCond) {
      if (typeof r.version === 'string') lastTasksVersion = r.version;
      return false;
    }
    if (r && r.delta === true && Array.isArray(r.upserts)) {
      if (!canCond || (r.baseVersion && r.baseVersion !== lastTasksVersion)) {
        r = await api.get('/api/tasks', reqOpts);
        if (seq !== taskReadSeq) return false;
      }
    }
    const isDelta = Boolean(canCond && r && r.delta === true && Array.isArray(r.upserts) && (!r.baseVersion || r.baseVersion === lastTasksVersion));
    if (r?.truncated || (!isDelta && !Array.isArray(r?.tasks))) throw new Error('任务列表不完整，请重新读取');
    const prevTasks = M.tasks;
    const prev = new Map();
    for (let i = 0; i < prevTasks.length; i++) prev.set(prevTasks[i].id, prevTasks[i]);
    let rawTasks;
    if (isDelta) {
      const removedIds = Array.isArray(r.removedIds) && r.removedIds.length ? new Set(r.removedIds) : null;
      const upsertById = new Map();
      for (let i = 0; i < r.upserts.length; i++) {
        const u = r.upserts[i];
        if (u && u.id) upsertById.set(u.id, u);
      }
      rawTasks = [];
      for (let i = 0; i < prevTasks.length; i++) {
        const pt = prevTasks[i];
        if (!pt || (removedIds && removedIds.has(pt.id))) continue;
        if (upsertById.has(pt.id)) {
          rawTasks.push(upsertById.get(pt.id));
          upsertById.delete(pt.id);
        } else {
          rawTasks.push(pt);
        }
      }
      for (const u of upsertById.values()) rawTasks.push(u);
    } else {
      rawTasks = r.tasks;
    }
    const fresh = new Array(rawTasks.length);
    const ids = new Set();
    for (let i = 0; i < rawTasks.length; i++) {
      let task = rawTasks[i];
      const prevTask = prev.get(task.id);
      // 旧快照不能覆盖在途期间的编辑、撤回或插话回执。下一次读取将绕过版本缓存。
      if (prevTask && (addedTasks.get(task.id) || 0) > startTaskRev) {
        fresh[i] = prevTask;
        ids.add(task.id);
        continue;
      }
      if (task !== prevTask) {
        const preview = prevTask ? prevTask._submissionPreview : undefined;
        if (preview) task = Object.assign({}, task, { _submissionPreview: preview });
      }
      const local = queueSteerReceipts.get(task.id);
      if (local) {
        if (task.steerDelivery || task.status !== 'queued') queueSteerReceipts.delete(task.id);
        else if (task.steerDelivery !== local) task = Object.assign({}, task, { steerDelivery: local });
      }
      fresh[i] = task;
      ids.add(task.id);
    }
    // 请求发出后本地刚派发的任务，这次结果里可能还没有
    for (let i = 0; i < prevTasks.length; i++) {
      const t = prevTasks[i];
      if (!ids.has(t.id) && (addedTasks.get(t.id) || 0) > startTaskRev) fresh.push(t);
    }
    M.tasks = fresh.sort((a, b) => {
      const ka = String(a.createdAt || ''), kb = String(b.createdAt || '');
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    const changed = M.tasksTruncated || !tasksListEqual(prevTasks, M.tasks);
    M.tasksTruncated = false;
    lastTasksVersion = typeof r.version === 'string' ? r.version : null;
    lastTasksLocalRev = startTaskRev;
    bumpIdx('tasks');
    if (changed) {
      const transitions = [];
      // 状态变化事件：供状态岛提醒（启动时的首次加载不会触发）
      for (let i = 0; i < M.tasks.length; i++) {
        const t = M.tasks[i];
        const was = prev.get(t.id)?.status;
        if (was && was !== t.status) transitions.push({ task: t, from: was });
      }
      const reconciled = reconcileSubmissionPreviewsFromTasks();
      if (transitions.length || reconciled) emit('tasks');
      else emitOrDeferWhileTyping('tasks');
      for (const change of transitions) emit('task:status', change);
    }
    return changed;
  }
  let workflowsEmittedOnce = false, lastWorkflowsVersion = null, lastWorkflowsLocalRev = -1;
  function workflowsStateSig() {
    let out = '';
    for (let i = 0; i < M.workflows.length; i++) {
      const w = M.workflows[i];
      out += w.id + '\x1f' + (w.rev ?? '') + '\x1f' + (w.updatedAt || '') + '\x1f' + (w.status || '') + '\x1f' + (w.currentStep ?? '') + '\x1f';
      const steps = w.steps || [];
      for (let j = 0; j < steps.length; j++) out += (j ? ',' : '') + (steps[j] && steps[j].status || '');
      out += '\x1e';
    }
    return out;
  }
  M.refreshWorkflows = async function () {
    const startRev = localRev;
    const canCond = !!(workflowsEmittedOnce && lastWorkflowsVersion && lastWorkflowsLocalRev === startRev);
    const beforeSig = workflowsEmittedOnce ? workflowsStateSig() : null;
    const r = await api.get(canCond ? ('/api/workflows?knownVersion=' + enc(lastWorkflowsVersion)) : '/api/workflows');
    if (r && r.unchanged === true && canCond) {
      if (typeof r.version === 'string') lastWorkflowsVersion = r.version;
      return;
    }
    lastWorkflowsVersion = typeof r?.version === 'string' ? r.version : null;
    lastWorkflowsLocalRev = startRev;
    const current = new Map(M.workflows.map((w) => [w.id, w]));
    const seen = new Set();
    const next = (r.workflows || []).map((w) => {
      seen.add(w.id);
      const mine = current.get(w.id);
      return mine && ((touchedWorkflows.get(w.id) || 0) > startRev || newer(mine, w)) ? mine : w;
    });
    M.workflows.forEach((w) => { if (!seen.has(w.id) && (touchedWorkflows.get(w.id) || 0) > startRev) next.push(w); });
    M.workflows = next;
    if (!workflowsEmittedOnce) {
      workflowsEmittedOnce = true;
      emit('workflows');
    } else if (beforeSig !== workflowsStateSig()) {
      emitOrDeferWhileTyping('workflows');
    }
  };
  function acceptWorkflow(result) {
    const wf = result && (result.workflow || result);
    if (!wf || !wf.id) return;
    const i = M.workflows.findIndex((w) => w.id === wf.id);
    if (i >= 0 && newer(M.workflows[i], wf)) return;
    touchedWorkflows.set(wf.id, ++localRev);
    if (i >= 0) M.workflows[i] = wf; else M.workflows.push(wf);
    emit('workflows');
  }
  M.refreshProjects = async function () {
    const location = relocationEpoch;
    const r = await api.get('/api/projects');
    if (location !== relocationEpoch) return;
    M.projects = (r.projects || []).filter((p) => !p.archived);
    M.archivedProjects = (r.projects || []).filter((p) => p.archived);
    emit('projects');
  };
  const profileCatalogs = new Map(), profileRequests = new Map();
  const profileKey = (project, sessionId) => JSON.stringify([project || null, sessionId || null]);
  M.resourceProfiles = (project, sessionId) => profileCatalogs.get(profileKey(project, sessionId))?.data || { prompts: [], roles: [] };
  M.invalidateResourceProfiles = () => { profileCatalogs.clear(); profileRequests.clear(); };
  if (MH.on) MH.on('resourceFilesChanged', M.invalidateResourceProfiles);
  M.loadResourceProfiles = function (project, sessionId) {
    const key = profileKey(project, sessionId);
    if (profileRequests.has(key)) return profileRequests.get(key);
    const cached = profileCatalogs.get(key);
    if (cached && Date.now() - cached.at < 2000) return Promise.resolve(cached.data);
    const request = api.get('/api/resource-profiles' + api.qs({ project, sessionId })).then(data => {
      if (!Array.isArray(data?.roles) || !Array.isArray(data?.prompts)) throw new Error('资源目录响应无效');
      if (profileRequests.get(key) === request) {
        profileCatalogs.delete(key);
        profileCatalogs.set(key, { data, at: Date.now() });
        if (profileCatalogs.size > 48) profileCatalogs.delete(profileCatalogs.keys().next().value);
        emit('resourceProfiles', { project, sessionId });
      }
      return data;
    }).finally(() => { if (profileRequests.get(key) === request) profileRequests.delete(key); });
    profileRequests.set(key, request);
    return request;
  };
  M.readResourceProfile = async function (item, project, sessionId) {
    const response = await api.get('/api/resource-profiles' + api.qs({ project, sessionId,
      scope: item.scope, kind: item.kind, projectId: item.projectId, name: item.name }));
    if (response?.id !== item.id) throw new Error('资源绑定已变化，请重新选择');
    return response;
  };
  M.refreshPrompts = async function () {
    const r = await api.get('/api/prompts');
    M.prompts = r.prompts || [];
    emit('prompts');
  };
  M.refreshSettings = async function () {
    const location = relocationEpoch, settings = await api.get('/api/settings');
    if (location !== relocationEpoch) return;
    replaceSettings(settings);
    emit('settings');
  };
  function confirmCatalogDefaultProject(project) {
    const next = project || null;
    if (M.normPath(M.modelCatalogDefaultProject || '') !== M.normPath(next || '')) {
      M.modelCatalogDefaultProject = next;
      nativeDefaultProjectEpoch++;
    }
  }
  function replaceSettings(settings) {
    const previous = M.settings && M.settings.defaultProject;
    M.settings = settings || {};
    if (M.normPath(previous || '') !== M.normPath(M.settings.defaultProject || '')) confirmCatalogDefaultProject(M.settings.defaultProject);
  }

  /* ---------- Git 信息（项目分支与是否有未提交改动），缓存一分钟 ---------- */
  const gitAt = {};
  M.loadGit = async function (path, force) {
    if (!path) return null;
    const k = M.normPath(path);
    if (!force && gitAt[k] && Date.now() - gitAt[k] < 60e3) return M.git[k] || null;
    gitAt[k] = Date.now();
    try { M.git[k] = await api.get('/api/git' + api.qs({ path })); }
    catch (e) { M.git[k] = { isRepo: false, error: e.message }; }
    emit('git', k);
    return M.git[k];
  };
  M.gitOf = (path) => (path ? M.git[M.normPath(path)] || null : null);
  let gitBatchTimer = null;
  M.loadAllGit = function () {
    clearTimeout(gitBatchTimer);
    gitBatchTimer = null;
    const now = Date.now();
    const groups = M.projectGroups().filter((g) => {
      if (!g || !g.path) return false;
      const k = M.normPath(g.path);
      return !(gitAt[k] && now - gitAt[k] < 60e3);
    });
    if (groups.length <= 2) {
      groups.forEach((g) => M.loadGit(g.path));
      return;
    }
    let idx = 0;
    const step = () => {
      gitBatchTimer = null;
      const end = Math.min(groups.length, idx + 2);
      for (; idx < end; idx++) M.loadGit(groups[idx].path);
      if (idx < groups.length) gitBatchTimer = setTimeout(step, 260);
    };
    gitBatchTimer = setTimeout(step, 180);
  };

  /* ---------- 定时任务 ---------- */
  M.refreshSchedules = async function () {
    try {
      const r = await api.get('/api/schedules');
      M.schedules = r.schedules || [];
      M.schedulesSupported = true;
      M.schedulesError = null;
      emit('schedules');
    } catch (e) {
      if (e.status === 404 || e.status === 501) { M.schedulesSupported = false; emit('schedules'); }
      // 其他失败（5xx、断线）：记下后端原因，页面显示错误和重试，不再停在骨架屏
      else { M.schedulesError = (e && e.message) || '读取定时任务失败'; emit('schedules'); }
    }
    return M.schedules;
  };

  /* ---------- 主动记忆待审核计数 ---------- */
  M.refreshMemoryPending = async function () {
    if (!M.ready || !M.online || typeof api.get !== 'function') return M.memoryPendingCount;
    try {
      const r = await api.get('/api/memory/facts');
      const count = typeof r?.pendingCount === 'number' && Number.isFinite(r.pendingCount)
        ? Math.max(0, Math.floor(r.pendingCount))
        : (Array.isArray(r?.layers?.L1) ? r.layers.L1.filter((f) => f && f.pending).length : 0);
      if (M.memoryPendingCount !== count) {
        M.memoryPendingCount = count;
        emit('memory', { pendingCount: count });
      }
    } catch (_) {
      // 后端未启用记忆接口或网络异常时静默忽略
    }
    return M.memoryPendingCount;
  };

  function deepEqual(a, b) {
    if (a === b) return true;
    if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
    const isArrA = Array.isArray(a);
    if (isArrA !== Array.isArray(b)) return false;
    if (isArrA) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
      return true;
    }
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      const k = ka[i];
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  function tasksListEqual(prev, next) {
    // Diagnostic and dispatch updates can arrive without a status transition.
    // Compare content structurally (no JSON.stringify allocation) so mounted views still see task-only changes.
    if (prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i++) {
      const a = prev[i], b = next[i];
      if (a === b) continue;
      if (!a || !b) return false;
      if (a.id !== b.id || a.status !== b.status || a.executionPhase !== b.executionPhase || a.editedAt !== b.editedAt
        || a.error !== b.error || a.errorCode !== b.errorCode || a.pausedReason !== b.pausedReason
        || a.priority !== b.priority || a.queueRank !== b.queueRank || a.revertedAt !== b.revertedAt
        || a.restartBlockedReason !== b.restartBlockedReason || a.executionEnded !== b.executionEnded
        || a.resumedBy !== b.resumedBy || a.deliveryState !== b.deliveryState || a.deliveryError !== b.deliveryError
        || a.responseMessageId !== b.responseMessageId || a.turnId !== b.turnId
        || a.startedAt !== b.startedAt || a.finishedAt !== b.finishedAt || a.stopRequested !== b.stopRequested) return false;
      if (!deepEqual(a.artifactIds, b.artifactIds)) return false;
      if (!deepEqual(a.input, b.input) || !deepEqual(a.errorInfo, b.errorInfo) || !deepEqual(a.queueReason, b.queueReason) || !deepEqual(a.steerDelivery, b.steerDelivery)) return false;
    }
    return true;
  }

  /* ---------- 轮询：有任务进行时 2 秒，空闲 15 秒 ---------- */
  let pollTimer = null, pollGen = 0, inflight = null, again = false;
  function busyNow() {
    const ti = ensureTasksIdx();
    if (ti.active.length || ti.queued.length) return true;
    for (let i = 0; i < M.sessions.length; i++) {
      if (M.sessions[i] && M.sessions[i].busy) return true;
    }
    for (const c of M.children.values()) {
      if (c && c.busy) return true;
    }
    for (let i = 0; i < M.workflows.length; i++) {
      if (M.workflows[i] && M.workflows[i].status === 'running') return true;
    }
    return false;
  }
  function pollOnce() {
    if (inflight) { again = true; return inflight; }
    inflight = pollBody().finally(() => {
      inflight = null;
      if (again) { again = false; return pollOnce(); }
    });
    return inflight;
  }
  async function pollBody() {
    try {
      await M.refreshTasks();
      // 空闲时也可能有其他窗口创建/归档会话或工作流；重连后不能只凭任务状态判断。并行拉取会话与工作流。
      await Promise.all([M.refreshSessions(), M.refreshWorkflows()]);
      if (!M.online) { M.online = true; emit('online'); }
    } catch (e) {
      if (M.online && e.status === 0) { M.online = false; emit('offline'); }
    }
  }
  let pollDeferredForTyping = false;
  function pollAfterTyping() {
    if (!isTypingShieldActive()) return M.kick();
    if (pollDeferredForTyping) return;
    pollDeferredForTyping = true;
    MH.afterTyping(() => {
      if (!pollDeferredForTyping) return;
      pollDeferredForTyping = false;
      M.kick();
    });
  }
  function schedulePoll(delay) {
    clearTimeout(pollTimer);
    const busy = busyNow();
    if (!document.hidden || busy) {
      pollTimer = setTimeout(pollAfterTyping, delay ?? (busy ? 2000 : 15000));
    }
  }
  M.kick = function () {
    pollDeferredForTyping = false;
    clearTimeout(pollTimer);
    const gen = ++pollGen;
    return pollOnce().then(() => {
      if (gen === pollGen) schedulePoll();
    });
  };
  /* ---------- 外部新装 Skill / MCP 自动增量感知（切回窗口防抖节流 + SSE library:changed） ---------- */
  const LIBRARY_CHECK_MIN_INTERVAL_MS = 15000;
  const LIBRARY_CHECK_DEBOUNCE_MS = 220;
  let libraryCheckLastAt = 0;
  let libraryCheckInFlight = null;
  let libraryCheckTimer = null;
  let libraryLastNoticeAt = 0;
  let libraryLastNoticeStamp = '';

  function notifyLibraryChanged(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const stamp = String(data.scannedAt || data.fingerprint || '');
    const now = Date.now();
    if (stamp && stamp === libraryLastNoticeStamp && now - libraryLastNoticeAt < 4000) return;
    if (!stamp && now - libraryLastNoticeAt < 1200) return;
    libraryLastNoticeStamp = stamp;
    libraryLastNoticeAt = now;
    const detail = Object.assign({ external: true }, data);
    emit('integrations:changed', detail);
    emit('library:changed', detail);
  }
  M.notifyLibraryChanged = notifyLibraryChanged;

  M.checkLibraryChanges = async function (opts) {
    if (!M.ready || !M.online || MH.embed) return null;
    opts = opts || {};
    const force = opts.force === true;
    const now = Date.now();
    if (!force && !opts.bypassThrottle && libraryCheckLastAt && now - libraryCheckLastAt < LIBRARY_CHECK_MIN_INTERVAL_MS) {
      return null;
    }
    if (libraryCheckInFlight) return libraryCheckInFlight;
    libraryCheckLastAt = now;
    const body = force ? { force: true } : {};
    const req = (api.integrations && typeof api.integrations.checkLibraryChanges === 'function')
      ? api.integrations.checkLibraryChanges(body)
      : api.post('/api/library/check-changes', body);
    libraryCheckInFlight = Promise.resolve(req)
      .then((res) => {
        if (res && res.changed === true) {
          notifyLibraryChanged({
            source: 'check-changes',
            synced: res.synced === true,
            scannedAt: res.scannedAt || null,
            summary: res.summary || null
          });
        }
        return res || null;
      })
      .catch(() => null)
      .finally(() => {
        libraryCheckInFlight = null;
      });
    return libraryCheckInFlight;
  };

  function scheduleLibraryChangeCheck() {
    if (!M.ready || !M.online || MH.embed) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (libraryCheckLastAt && Date.now() - libraryCheckLastAt < LIBRARY_CHECK_MIN_INTERVAL_MS) return;
    clearTimeout(libraryCheckTimer);
    libraryCheckTimer = setTimeout(() => {
      libraryCheckTimer = null;
      M.checkLibraryChanges().catch(() => {});
    }, LIBRARY_CHECK_DEBOUNCE_MS);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      // Keep tracking known work. An in-flight poll can still discover a running team.
      if (!busyNow()) clearTimeout(pollTimer);
    } else if (M.ready) {
      M.kick();
      if (!nativeSessionsLoadedAt || Date.now() - nativeSessionsLoadedAt >= 120e3) M.loadNativeSessions({ silent: true }).catch(() => {});
      M.refreshCliVersions().catch(() => {});
      if (M.appUpdate && M.appUpdate.supported && !M.appUpdate.restarting) {
        api.get('/api/app/update-status').then((u) => applyAppUpdate(u)).catch(() => {});
      }
      scheduleLibraryChangeCheck();
    }
  });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', () => {
      scheduleLibraryChangeCheck();
    });
  }

  /* ---------- 当前会话的实时订阅 ---------- */
  let watched = null;
  /* 流式输出期间后端只推「变了的那条消息」（session-patch），其余消息沿用上一份里的对象。
     只有本地这份正好是补丁的基准版本（baseRev）时才能套用；对不上就返回 null，由调用方重新取整份。 */
  function applyArrayPatch(prevArr, patch) {
    const hasPrev = Array.isArray(prevArr);
    const out = hasPrev ? prevArr.slice(0, patch.len) : new Array(patch.len);
    if (out.length < patch.len) out.length = patch.len;
    if (patch.set && typeof patch.set === 'object') {
      for (const k of Object.keys(patch.set)) {
        const idx = Number(k);
        const nextVal = patch.set[k];
        if (hasPrev && idx >= 0 && idx < prevArr.length) {
          const prevVal = prevArr[idx];
          if (prevVal && typeof prevVal === 'object' &&
              (prevVal.status === 'completed' || prevVal.status === 'done') &&
              !prevVal.error && !prevVal.isError &&
              deepEqual(prevVal, nextVal)) {
            out[idx] = prevVal;
            continue;
          }
        }
        out[idx] = nextVal;
      }
    }
    return out;
  }
  function applyMessageDelta(prev, d) {
    if (!prev || !d || d.id !== prev.id) return null;
    const next = Object.assign({}, prev);
    if (d.fields && typeof d.fields === 'object') Object.assign(next, d.fields);
    if (Array.isArray(d.unset)) d.unset.forEach((k) => { delete next[k]; });
    if (typeof d.textAppend === 'string') next.text = (typeof next.text === 'string' ? next.text : '') + d.textAppend;
    if (d.toolsPatch) next.tools = applyArrayPatch(prev.tools, d.toolsPatch);
    if (d.executionPatch) {
      const ep = d.executionPatch;
      const nextExec = Object.assign({}, prev.execution && typeof prev.execution === 'object' ? prev.execution : {});
      if (ep.fields && typeof ep.fields === 'object') Object.assign(nextExec, ep.fields);
      if (Array.isArray(ep.unset)) ep.unset.forEach((k) => { delete nextExec[k]; });
      if (ep.itemsPatch) nextExec.items = applyArrayPatch(prev.execution && prev.execution.items, ep.itemsPatch);
      if (ep.thoughtsPatch) nextExec.thoughts = applyArrayPatch(prev.execution && prev.execution.thoughts, ep.thoughtsPatch);
      if (typeof ep.turnDiffAppend === 'string') nextExec.turnDiff = (typeof nextExec.turnDiff === 'string' ? nextExec.turnDiff : '') + ep.turnDiffAppend;
      next.execution = nextExec;
    }
    return next;
  }
  function applySessionPatch(base, patch) {
    if (!base || isPartialSession(base) || !patch || patch.id !== base.id || !patch.session || !Array.isArray(patch.messages)) return null;
    if (typeof base.rev !== 'number' || base.rev !== patch.baseRev) return null;
    const baseMsgs = base.messages || [];
    // The server checked the whole order against this exact revision. Refuse
    // an ambiguous shape or mismatched target and let the watcher re-fetch.
    if ('messageIndex' in patch || 'messageCount' in patch) {
      const i = patch.messageIndex, edits = patch.deltas;
      if (isPartialSession(base) || !Array.isArray(base.messages) || 'messageIds' in patch ||
          patch.session.id !== base.id || patch.session.rev !== patch.rev ||
          !Number.isSafeInteger(base.rev) || !Number.isSafeInteger(patch.rev) || patch.rev <= base.rev ||
          patch.messageCount !== baseMsgs.length || !Number.isSafeInteger(i) || i < 0 || i >= baseMsgs.length ||
          patch.messages.length || !Array.isArray(edits) || edits.length !== 1 ||
          typeof edits[0]?.id !== 'string' || !edits[0].id || edits[0].id !== baseMsgs[i]?.id) return null;
      const updated = applyMessageDelta(baseMsgs[i], edits[0]);
      if (updated?.id !== edits[0].id) return null;
      return replacePatchedMessage(base, patch.session, i, updated);
    }
    if (!Array.isArray(patch.messageIds)) return null;
    const mids = patch.messageIds;
    // Fast path for the 99% streaming delta case: same message order, 0 replacement messages, 1 delta at/near tail.
    if (patch.messages.length === 0 && Array.isArray(patch.deltas) && patch.deltas.length === 1 && baseMsgs.length === mids.length) {
      const d = patch.deltas[0];
      if (d && d.id) {
        let sameOrder = true, targetIdx = -1;
        for (let i = baseMsgs.length - 1; i >= 0; i--) {
          const bm = baseMsgs[i];
          if (!bm || bm.id !== mids[i]) { sameOrder = false; break; }
          if (bm.id === d.id) targetIdx = i;
        }
        if (sameOrder && targetIdx >= 0) {
          const updated = applyMessageDelta(baseMsgs[targetIdx], d);
          if (!updated) return null;
          return replacePatchedMessage(base, patch.session, targetIdx, updated);
        }
      }
    }
    const byId = new Map();
    for (let i = 0; i < baseMsgs.length; i++) { const m = baseMsgs[i]; if (m && m.id) byId.set(m.id, m); }
    for (let i = 0; i < patch.messages.length; i++) { const m = patch.messages[i]; if (m && m.id) byId.set(m.id, m); }
    if (Array.isArray(patch.deltas)) {
      for (const d of patch.deltas) {
        const updated = d && d.id ? applyMessageDelta(byId.get(d.id), d) : null;
        if (!updated) return null;
        byId.set(updated.id, updated);
      }
    }
    const messages = new Array(mids.length);
    for (let i = 0; i < mids.length; i++) {
      const m = byId.get(mids[i]);
      if (!m) return null;
      messages[i] = m;
    }
    return Object.assign({}, patch.session, { messages });
  }
  M.applySessionPatch = applySessionPatch;
  // SSE and secondary panes share the same membership check. Never relay
  // browser state, text or URLs through the activity notification.
  M.browserActivity = function (id, data) {
    const parent = id && M.session(id);
    if (!parent || parent.archived || !data || typeof data.sessionId !== 'string' || !data.sessionId ||
        (data.sessionId !== id && !Object.values(parent.groupLanes || {}).includes(data.sessionId)) ||
        typeof data.op !== 'string' || !/^[a-zA-Z]{1,32}$/.test(data.op) ||
        typeof data.generation !== 'string' || !data.generation || !Number.isSafeInteger(data.revision) || !Number.isSafeInteger(data.at)) return;
    const { sessionId, op, generation, revision, at } = data;
    emit('browser:activity', { parentSessionId: id, sessionId, op, generation, revision, at });
  };
  M.watch = function (id) {
    if (watched && watched.id === id) return;
    M.unwatch();
    const existing = M.session(id);
    const mine = watched = { id, close: null, base: null, resync: null, started: localRev, hadSession: !!existing };
    const reading = isPartialSession(existing) && sessionHydrations.get(id)?.request;
    if (!reading) return openSessionStream(mine);
    // Sidebar prefetch / cold mount already requested the body. Subscribe
    // from the version actually received, never from a directory summary.
    // A stalled GET must not prevent recovery through the stream.
    const start = () => {
      if (watched !== mine || mine.close !== cancel) return;
      cancel();
      if ((removed.get(id) || 0) > mine.started || !M.session(id)) return;
      openSessionStream(mine);
    };
    const timer = setTimeout(start, 1000);
    const cancel = mine.close = () => clearTimeout(timer);
    reading.then(start, start);
  };
  function pendingInteractionKey(s) {
    const msgs = liveCandidates(s);
    if (!msgs || !msgs.length) return '';
    let key = '';
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || !M.isLiveMessage(m)) continue;
      if (m.approvals) for (const a of m.approvals) {
        if (a?.status === 'pending') key += JSON.stringify([m.id, 'approval', a.id]);
      }
      if (m.userInputs) for (const u of m.userInputs) {
        if (u?.status === 'pending' && u.isBlocking !== false) key += JSON.stringify([m.id, 'input', u.id]);
      }
      if (m.interactionRequests) for (const r of m.interactionRequests) {
        if (r?.status === 'pending' && r.isBlocking !== false) key += JSON.stringify([m.id, 'interaction', r.id]);
      }
    }
    return key;
  }
  function openSessionStream(mine) {
    const id = mine.id, existing = M.session(id);
    const knownRev = existing && isFreshHydrated(existing) && Number.isSafeInteger(existing.rev) ? existing.rev : null;
    // base：这条订阅最近一次从后端收到（或由补丁拼出）的整份会话，补丁以它为基准
    mine.base = knownRev != null ? existing : null;
    mine.emitRaf = 0;
    mine.emitTypingDeferred = false;
    mine.streamOpen = false;
    mine.lastFrameAt = 0;
    mine.pollLagById = new Map();
    const emitStreamSession = (urgent) => {
      if (watched !== mine) return;
      if (urgent || typeof requestAnimationFrame !== 'function') {
        if (mine.emitRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(mine.emitRaf); mine.emitRaf = 0; }
        const live = M.session(id);
        if (live) emit('session', live);
        return;
      }
      if (isTypingShieldActive()) {
        if (mine.emitRaf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(mine.emitRaf); mine.emitRaf = 0; }
        if (!mine.emitTypingDeferred) {
          mine.emitTypingDeferred = true;
          MH.afterTyping(() => {
            mine.emitTypingDeferred = false;
            if (watched !== mine) return;
            const live = M.session(id);
            if (live) emit('session', live);
          });
        }
        return;
      }
      // Keys may have stopped just before the deferred animation frame.
      // That callback reads the latest snapshot, including this patch.
      if (mine.emitRaf || mine.emitTypingDeferred) return;
      mine.emitRaf = requestAnimationFrame(() => {
        mine.emitRaf = 0;
        if (watched !== mine) return;
        if (isTypingShieldActive()) { emitStreamSession(false); return; }
        const live = M.session(id);
        if (live) emit('session', live);
      });
    };
    function publishSnapshot(previous, next) {
      const pending = pendingInteractionKey(next);
      const typing = isTypingShieldActive();
      // Refresh a blocking card when it appears or disappears. While the
      // same card stays open, ordinary text from other lanes can still wait.
      const controlChanged = typing && (pending !== pendingInteractionKey(previous) ||
        (previous?.stopState || null) !== (next.stopState || null));
      const urgent = !previous || previous._summary || previous._staleBody || previous._tailWindow ||
        previous.busy !== next.busy || previous.stopState !== next.stopState ||
        (typing ? controlChanged : !!pending);
      upsertSession(next, true);
      if (controlChanged) emit('session:urgent', next);
      emitStreamSession(urgent);
    }
    const accept = (s) => {
      if (watched !== mine || s.id !== id || (removed.get(id) || 0) > mine.started || mine.hadSession && !M.session(id)) return;
      if (Number.isSafeInteger(mine.base?.rev) && Number.isSafeInteger(s.rev) && s.rev < mine.base.rev) return;
      const prevBase = mine.base;
      sessionLoadErrors.delete(id);
      mine.base = s;
      publishSnapshot(prevBase, s);
      // Refresh any previously hydrated child lanes of this watched thread that went stale in the background.
      if (!s.parentSessionId) {
        const staleKids = M.childrenOf(id).filter(c => c && c._staleBody === true && !sessionHydrations.has(c.id));
        for (const kid of staleKids) M.hydrateSession(kid.id).catch(() => {});
      }
    };
    const resync = (rev) => {
      const target = Number.isSafeInteger(rev) ? rev : -1;
      if (mine.resync) {
        mine.resync.latest = Math.max(mine.resync.latest, target);
        return;
      }
      const read = mine.resync = { latest: target };
      Promise.resolve().then(() => api.get('/api/sessions/' + enc(id))).then((s) => {
        if (watched !== mine || !s || s.id !== id) return;
        if (!mine.base || !newer(mine.base, s)) accept(s);
      }).catch(() => {}).finally(() => {
        mine.resync = null;
        // A newer gap may have arrived after the server took this snapshot.
        // A failed/stale read alone must never start a retry loop.
        if (watched === mine && read.latest > target && (mine.base?.rev ?? -1) < read.latest) resync(read.latest);
      });
    };
    const childReads = new Map();
    function belongsToWatch(child) {
      const parent = M.session(id);
      if (watched !== mine || !parent || !child?.id || child.id === id || !child.parentSessionId || child.panelSideChatOf ||
          (removed.get(child.id) || 0) > mine.started || (removed.get(id) || 0) > mine.started) return false;
      if (child.parentSessionId === id) return true;
      const lane = M.children.get(child.parentSessionId) || M.session(child.parentSessionId);
      if (lane && (lane.parentSessionId !== id || lane.panelSideChatOf || lane.groupLane?.parentSessionId && lane.groupLane.parentSessionId !== id)) return false;
      return groupLaneIds(parent).has(child.parentSessionId) || !!(lane?.groupLane?.memberId || lane?.groupLane?.parentSessionId === id);
    }
    function acceptChild(child) {
      if (!belongsToWatch(child)) return;
      const previous = M.children.get(child.id);
      if (shouldKeepExistingOnUpsert(previous, child)) return;
      publishSnapshot(previous, child);
    }
    function resyncChild(head) {
      const pending = childReads.get(head.id);
      if (pending) { if (head.rev > pending.latest.rev) pending.latest = head; return; }
      const read = { latest:head };
      childReads.set(head.id, read);
      api.get('/api/sessions/' + enc(head.id)).then(child => {
        const current = M.children.get(head.id);
        if (current && (!belongsToWatch(current) || current.parentSessionId !== head.parentSessionId)) return;
        if (child?.id === head.id && child.parentSessionId === head.parentSessionId) acceptChild(child);
      }).catch(() => {}).finally(() => {
        childReads.delete(head.id);
        // The first GET may already be on its way when a later frame arrives.
        // Re-read only for a newer missed frame, never loop on a failed snapshot.
        const current = M.children.get(head.id);
        if (read.latest !== head && belongsToWatch(read.latest) && (!current || belongsToWatch(current) &&
            (isPartialSession(current) || current.rev < read.latest.rev))) resyncChild(read.latest);
      });
    }
    mine.close = api.stream('/api/sessions/' + enc(id) + '/events?patch=1&childPatch=1&delta=1&indexed=1' + (knownRev != null ? '&knownRev=' + knownRev : ''), {
      session(data) {
        if (watched === mine) { mine.streamOpen = true; mine.lastFrameAt = Date.now(); }
        const s = data && data.session;
        if (!s) return;
        accept(s);
      },
      'session-unchanged'(data) {
        if (watched !== mine) return;
        mine.streamOpen = true;
        mine.lastFrameAt = Date.now();
        if (knownRev != null && data?.id === id && data.rev === knownRev && mine.base?.rev > knownRev) return;
        if (!mine.base || !data || data.id !== id || data.rev !== mine.base.rev) resync(data?.rev);
      },
      'child-session'(data) {
        if (watched === mine) { mine.streamOpen = true; mine.lastFrameAt = Date.now(); }
        acceptChild(data?.session);
      },
      'child-session-patch'(data) {
        if (watched === mine) { mine.streamOpen = true; mine.lastFrameAt = Date.now(); }
        const head = data?.session;
        if (!belongsToWatch(head) || data.id !== head.id || data.rev !== head.rev ||
            !Number.isSafeInteger(data.baseRev) || !Number.isSafeInteger(data.rev) || data.rev <= data.baseRev) return;
        const base = M.children.get(head.id);
        if (base && (!belongsToWatch(base) || base.parentSessionId !== head.parentSessionId)) return;
        if (base && isFreshHydrated(base) && base.rev >= data.rev) return;
        const next = base && isFreshHydrated(base) && applySessionPatch(base, data);
        if (next) acceptChild(next);
        else resyncChild(head);
      },
      'session-patch'(data) {
        if (watched === mine) { mine.streamOpen = true; mine.lastFrameAt = Date.now(); }
        if (watched !== mine || !data || data.id !== id) return;
        if (mine.base && typeof data.rev === 'number' && typeof mine.base.rev === 'number' && mine.base.rev >= data.rev) return;
        const next = applySessionPatch(mine.base, data);
        if (next) { accept(next); return; }
        // While a _tailWindow is awaiting background full backfill, safely apply matching-id updates/appends
        // without corrupting indices, and STILL trigger full resync so full reconciliation is never skipped.
        const liveTail = M.session(id);
        if (liveTail && liveTail._tailWindow === true && Array.isArray(liveTail.messages)) {
          const msgs = liveTail.messages.slice();
          const idxById = new Map();
          for (let i = 0; i < msgs.length; i++) if (msgs[i] && msgs[i].id) idxById.set(msgs[i].id, i);
          let changed = false, appended = 0;
          if (Array.isArray(data.messages)) {
            for (let i = 0; i < data.messages.length; i++) {
              const pm = data.messages[i];
              if (!pm || !pm.id) continue;
              const hit = idxById.get(pm.id);
              if (hit != null) { msgs[hit] = pm; changed = true; }
              else { idxById.set(pm.id, msgs.length); msgs.push(pm); changed = true; appended++; }
            }
          }
          if (Array.isArray(data.deltas)) {
            for (let i = 0; i < data.deltas.length; i++) {
              const d = data.deltas[i];
              if (!d || !d.id) continue;
              const hit = idxById.get(d.id);
              if (hit != null) {
                const updated = applyMessageDelta(msgs[hit], d);
                if (updated) { msgs[hit] = updated; changed = true; }
              }
            }
          }
          if (changed || (data.session && typeof data.rev === 'number' && data.rev > (liveTail.rev || 0))) {
            const hw = liveTail.historyWindow
              ? Object.assign({}, liveTail.historyWindow, { total: (Number(liveTail.historyWindow.total) || msgs.length) + appended })
              : { total: msgs.length, start: 0, hasMore: true };
            const patchedTail = Object.assign({}, liveTail, data.session || {}, {
              messages: msgs,
              _tailWindow: true,
              historyWindow: hw
            });
            upsertSession(patchedTail, true);
            emitStreamSession(false);
          }
        }
        // 中间漏了一段，取整份对齐。
        resync(data.rev);
      },
      'browser-activity'(data) {
        if (watched === mine) M.browserActivity(id, data);
      },
      native_commands_updated(data) {
        if (watched === mine && data?.sessionId === id) emit('native_commands_updated', data);
      },
      workflow(data) {
        const wf = data && data.workflow;
        if (!wf) return;
        acceptWorkflow(wf);
      },
      // 后端在后台刷新完模型目录后推送（任何会话的订阅都会收到）
      models(data) { if (data && data.engineId) applyModels(data.engineId, data); },
      persistence(data) { if (data && data.persistence) applyPersistence(data.persistence); },
      memory_updated(data) {
        if (data && typeof data.pendingCount === 'number' && Number.isFinite(data.pendingCount)) {
          M.memoryPendingCount = Math.max(0, Math.floor(data.pendingCount));
        }
        emit('memory', data || { pendingCount: M.memoryPendingCount });
      },
      'library:changed'(data) {
        notifyLibraryChanged(Object.assign({ source: 'sse' }, data && typeof data === 'object' ? data : {}));
      },
      // 撤销某一轮：会话本身另有 session 推送；这里补读任务（revertedAt）并通知审阅区重读产物
      revert(data) { M.refreshTasks().catch(() => {}); emit('revert', Object.assign({ sessionId: id }, data || {})); },
      onOpen() { if (watched === mine) { mine.streamOpen = true; emit('stream', { id, open: true }); } },
      onError() { if (watched !== mine) return; mine.streamOpen = false; emit('stream', { id, open: false }); if (isPartialSession(M.session(id))) M.hydrateSession(id).catch(() => {}); }
    });
  }
  M.unwatch = function () {
    if (watched) {
      if (watched.emitRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(watched.emitRaf);
      watched.close();
      watched = null;
    }
  };

  function refreshSessionDirectory(fromStream, s, prev) {
    if (fromStream && isTypingShieldActive()) {
      emitOrDeferWhileTyping('sessions');
      // A queued task just starting can be the next keystroke's steer target.
      // Reconcile it and stop transitions even during sustained composition.
      const queued = ensureTasksIdx().queued;
      const starting = s.busy && queued.length && (
        queued.some(t => t.sessionId === s.id || (s.parentSessionId && t.sessionId === s.parentSessionId)) ||
        liveCandidates(s)?.some(m => m?.taskId && M.task(m.taskId)?.status === 'queued')
      );
      if (starting || (prev?.stopState || null) !== (s.stopState || null)) M.kick();
      else pollAfterTyping();
      return;
    }
    emit('sessions');
    M.kick();
  }
  function upsertSession(s, fromStream = false) {
    pruneClearedDraftAttachments(s);
    if (isChild(s)) {
      const prevKid = M.children.get(s.id) || null;
      if (shouldKeepExistingOnUpsert(prevKid, s)) return;
      M.children.set(s.id, s);
      trackApprovals(false, s);
      if (!prevKid || prevKid.busy !== s.busy) refreshSessionDirectory(fromStream, s, prevKid);
      return;
    }
    const idx = ensureSessionsIdx();
    let i = idx.posById.has(s.id) ? idx.posById.get(s.id) : -1;
    if (i >= 0 && (!M.sessions[i] || M.sessions[i].id !== s.id)) i = M.sessions.findIndex((x) => x.id === s.id);
    const prev = i >= 0 ? M.sessions[i] : null;
    if (shouldKeepExistingOnUpsert(prev, s)) return;
    const prevAct = prev ? String(M.activityAt(prev)) : '';
    const nextAct = String(M.activityAt(s));
    if (i >= 0) {
      M.sessions[i] = s;
      idx.byId.set(s.id, s);
      if (i === 0) idx.first = s;
      if (i === M.sessions.length - 1) idx.last = s;
      if ((prev.title || '') !== (s.title || '')) bumpIdx('sessionTitles');
      if (prev.nativeId !== s.nativeId || prev.nativeIds !== s.nativeIds || prev.nativeHistory !== s.nativeHistory || prev.nativeHistories !== s.nativeHistories || prev.engine !== s.engine) {
        bumpIdx('sessionNative');
      } else if (sessionNativeIdx.arr === M.sessions) {
        if (i === 0) sessionNativeIdx.first = s;
        if (i === M.sessions.length - 1) sessionNativeIdx.last = s;
      }
    } else {
      M.sessions.unshift(s);
      bumpIdx('sessions');
    }
    const needSort = !prev || prev.pinned !== s.pinned || (prevAct !== nextAct && !(i === 0 && (M.sessions.length < 2 || (!!s.pinned >= !!M.sessions[1].pinned && nextAct >= String(M.activityAt(M.sessions[1]))))));
    if (needSort) sortSessions();
    trackApprovals(false, s);
    reconcileSubmissionPreviews(s);
    const busyChanged = !prev || prev.busy !== s.busy || prev.stopState !== s.stopState;
    if (busyChanged) refreshSessionDirectory(fromStream, s, prev);
  }
  M.upsertSession = upsertSession;

  /* ---------- 新审批/问题提醒：首次加载不提示，新出现的请求只发一次事件 ---------- */
  const knownApprovals = new Set();
  const knownUserInputs = new Set();
  const knownInteractions = new Set();
  // Message membership is stable for a versioned snapshot. Never cache
  // pending decisions: cards and optimistic stop state can change in place.
  const liveByMessages = new WeakMap();
  // Only called after verifying a single edit with unchanged message order.
  // Carry the live subset forward, never an approval or other decision.
  function replacePatchedMessage(base, head, index, updated) {
    const messages = base.messages.slice();
    messages[index] = updated;
    const cached = liveByMessages.get(base.messages);
    if (cached && cached.rev === base.rev && cached.length === messages.length && Number.isSafeInteger(head.rev)) {
      const slot = cached.live.indexOf(base.messages[index]);
      // If membership changed, let liveCandidates rebuild in message order.
      if ((slot >= 0) === M.isLiveMessage(updated)) {
        const live = slot < 0 ? cached.live : cached.live.slice();
        if (slot >= 0) live[slot] = updated;
        liveByMessages.set(messages, { rev: head.rev, length: messages.length, live });
      }
    }
    return Object.assign({}, head, { messages });
  }
  function liveCandidates(session) {
    const messages = session?.messages;
    if (!messages || messages.length < 64 || !Number.isSafeInteger(session.rev)) return messages;
    const cached = liveByMessages.get(messages);
    if (cached?.rev === session.rev && cached.length === messages.length) return cached.live;
    const live = messages.filter(M.isLiveMessage);
    liveByMessages.set(messages, { rev: session.rev, length: messages.length, live });
    return live;
  }
  function trackApprovals(silent, onlySession) {
    const scan = (sess) => {
      const msgs = liveCandidates(sess);
      if (!msgs || !msgs.length) return;
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (!M.isLiveMessage(m)) continue;
        const apprs = m.approvals;
        if (apprs && apprs.length) {
          for (let j = 0; j < apprs.length; j++) {
            const item = apprs[j];
            if (!item || item.status !== 'pending' || knownApprovals.has(item.id)) continue;
            knownApprovals.add(item.id);
            if (!silent) emit('approval:new', { session: sess, message: m, approval: item });
          }
        }
        const uins = m.userInputs;
        if (uins && uins.length) {
          for (let j = 0; j < uins.length; j++) {
            const item = uins[j];
            if (!item || item.status !== 'pending') continue;
            const key = sess.id + ':' + item.id;
            if (knownUserInputs.has(key)) continue;
            knownUserInputs.add(key);
            if (!silent) emit('user-input:new', { session: sess, message: m, request: item });
          }
        }
        const ireqs = m.interactionRequests;
        if (ireqs && ireqs.length) {
          for (let j = 0; j < ireqs.length; j++) {
            const item = ireqs[j];
            if (!item || item.status !== 'pending') continue;
            const key = sess.id + ':' + item.id;
            if (knownInteractions.has(key)) continue;
            knownInteractions.add(key);
            if (!silent) emit('interaction:new', { session: sess, message: m, request: item });
          }
        }
      }
    };
    if (onlySession) { scan(onlySession); return; }
    for (let i = 0; i < M.sessions.length; i++) scan(M.sessions[i]);
    for (const c of M.children.values()) scan(c);
  }

  /* ================= 选择器 ================= */
  M.session = (id) => {
    if (!id) return null;
    const hit = ensureSessionsIdx().byId.get(id);
    if (hit && hit.id === id) return hit;
    return M.children.get(id) || null;
  };
  /** 并行小组的成员会话（按步骤顺序） */
  M.childrenOf = (parentId) => {
    if (!parentId) return [];
    const list = ensureChildrenIdx().byParent.get(parentId);
    return list ? list.slice() : [];
  };
  /** 这个智能体在运行中能不能插话（后端 canSteer；旧后端没有这个字段时按不能处理） */
  M.capabilities = (engine) => {
    const c = M.connection(engine), caps = (c && c.capabilities) || {};
    return engine === 'dsh' ? { ...caps, executionModes: ['native'], restrictionGuarantee: 'none', nativeSubAgents: false } : caps;
  };
  M.subagentCapabilities = (engine) => {
    const caps = M.capabilities(engine);
    if (caps && caps.subagentCapabilities && typeof caps.subagentCapabilities === 'object') return caps.subagentCapabilities;
    if (engine === 'pi') return { supported: true, hostCreate: !!caps.managedSubagents, observable: true, controllable: true, provenance: 'host', detailSource: 'mh-managed', emptyStateNote: null };
    if (engine === 'codex') return { supported: true, hostCreate: false, observable: true, controllable: false, provenance: 'native', detailSource: 'codex-collab-events', emptyStateNote: null };
    if (engine === 'claude') return { supported: true, hostCreate: false, observable: true, controllable: false, provenance: 'native', detailSource: 'claude-task-events', emptyStateNote: null };
    return { supported: engine === 'dsh' ? true : null, hostCreate: false, observable: false, controllable: false, provenance: 'native', detailSource: 'none', emptyStateNote: '该运行时未提供子任务明细' };
  };
  // Native policy is a DSH contract, never a fourth permission for other engines.
  M.modeOptions = (engine) => engine === 'dsh' ? ['native'] : ['read-only', 'project', 'full'];
  // Legacy read-only remains an actual native capability, but is no longer a selectable permission.
  M.selectableModeOptions = (engine) => M.modeOptions(engine).filter(mode => mode !== 'read-only');
  M.executionModes = (engine) => {
    const modes = M.modeOptions(engine), supported = M.capabilities(engine).executionModes;
    if (Array.isArray(supported)) return modes.filter((mode) => supported.includes(mode));
    // Old Pi adapters advertise controlled_tools but omit executionModes. They
    // register read/project file tools, not a full-access shell. Do not manufacture
    // full access from the generic menu. Unknown Pi runtimes fail closed.
    if (engine === 'pi') return M.capabilities(engine).restrictionGuarantee === 'controlled_tools' ? ['read-only', 'project'] : [];
    return modes;
  };
  M.normalizeExecutionMode = (engine, mode) => {
    // Effective permission migration applies to the next request only. Never
    // infer full access from capabilities or rewrite a running attempt here.
    return engine === 'dsh' ? 'native' : mode === 'full' ? 'full' : 'project';
  };
  M.checkedExecutionMode = (engine, mode) => {
    const requested = engine === 'dsh' ? 'native' : !mode || mode === 'read-only' ? 'project' : mode;
    if (M.executionModes(engine).includes(requested)) return requested;
    const controlled = engine === 'pi' && M.capabilities(engine).restrictionGuarantee === 'controlled_tools';
    throw new Error(controlled
      ? '当前 Pi 受控工具后端未支持此执行权限，请在权限菜单中选择已支持的模式；完全访问需要后端执行器支持'
      : MH.engineName(engine) + ' 尚未确认支持所选执行权限，请刷新能力信息后重新选择');
  };
  M.canSteer = (engine) => { const c = M.connection(engine); return !!(c && c.enabled !== false && (c.capabilities ? c.capabilities.canSteer === true : c.canSteer === true)); };
  M.activeMessageTarget = function (session, memberId, engine) {
    if (!session || !M.canSteer(engine)) return null;
    const laneId = memberId && session.groupLanes?.[memberId];
    const parentOwner = session.groupParentMemberId || (!Object.keys(session.groupLanes || {}).length && session.memberId);
    const lane = laneId && (M.session(laneId) || M.children?.get(laneId));
    const messages = session.messages || [];
    const message = messages.findLast(m => {
      if (m.role !== 'agent' || (m.laneSessionId && !m.laneMessageId && !m.turnId)) return false;
      if (laneId) return m.laneSessionId === laneId && (!m.memberId || m.memberId === memberId);
      return !m.laneSessionId && (!memberId || (m.memberId || parentOwner) === memberId);
    });
    const task = message?.taskId && M.task(message.taskId);
    if (!message?.turnId || message.status !== 'streaming' || message.engine !== engine ||
        ['native_command', 'native_review'].includes(message.kind) || (task && task.status !== 'running') ||
        ['stopping', 'unconfirmed'].includes((laneId ? lane : session)?.stopState)) return null;
    return { message, laneSessionId: laneId || null, taskId: message.taskId || null, turnId: message.turnId };
  };
  M.connection = (id) => (id ? ensureConnectionsIdx().byId.get(id) || null : null);
  M.task = (id) => (id ? ensureTasksIdx().byId.get(id) || null : null);
  M.workflow = (id) => (id ? ensureWorkflowsIdx().byId.get(id) || null : null);
  M.prompt = (id) => (id ? ensurePromptsIdx().byId.get(id) || null : null);
  M.normPath = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();
  M.projectByPath = (p) => ensureProjectsIdx().byPath.get(M.normPath(p)) || null;
  M.project = (idOrPath) => {
    if (idOrPath == null || idOrPath === '') return null;
    const idx = ensureProjectsIdx();
    return idx.byId.get(idOrPath) || idx.byPath.get(M.normPath(idOrPath)) || null;
  };
  M.projectLabel = (p) => { const pr = M.projectByPath(p); return (pr && pr.label) || MH.basename(p); };

  /** 侧栏分组：已登记项目 + 会话里出现过的其他路径 */
  M.projectGroups = function (only) {
    const groups = new Map();
    M.projects.forEach((p) => groups.set(M.normPath(p.path), { key: M.normPath(p.path), path: p.path, label: p.label || MH.basename(p.path), project: p, sessions: [] }));
    // 归档的项目连同它的任务一起从项目树里隐藏（任务还在「最近」和搜索里）
    const hidden = new Set((M.archivedProjects || []).map((p) => M.normPath(p.path)));
    M.sessions.filter((s) => !s.archived && (!only || only(s))).forEach((s) => {
      const k = M.normPath(s.project);
      if (hidden.has(k)) return;
      if (!groups.has(k)) groups.set(k, { key: k, path: s.project, label: MH.basename(s.project), project: null, sessions: [] });
      groups.get(k).sessions.push(s);
    });
    groups.forEach((g) => g.sessions.sort((a, b) => (b.pinned - a.pinned) || String(M.activityAt(b)).localeCompare(String(M.activityAt(a)))));
    return Array.from(groups.values());
  };

  // Sidebar-only union: native metadata must not enlarge loadAllGit()/project scanning.
  M.nativeFolderPath = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const sidebarOrderTime = (value) => { const at = Date.parse(value || ''); return Number.isFinite(at) ? new Date(at).toISOString() : ''; };
  // Viewing/importing a native transcript changes its Huixin representation, not its activity.
  // Keep the catalog clock and native identity; real Huixin task/message activity can advance it.
  M.sidebarSessionOrder = function (s) {
    const source = M.nativeSessionFor(s), binding = M.nativeHistoryFor(s, s.engine || M.sessionEngine(s));
    const sourceAt = sidebarOrderTime(source && source.updatedAt || binding && binding.sourceUpdatedAt);
    let activityAt = sidebarOrderTime(M.activityAt(s));
    if (sourceAt) {
      const previewAt = (s.messages || []).filter((m) => m.nativeHistoryId).reduce((at, m) => {
        const time = sidebarOrderTime(m.finishedAt || m.createdAt); return time > at ? time : at;
      }, '');
      // Imports also populate lastActivityAt from transcript timestamps. They are
      // not new Huixin activity, even when a native file's catalog clock is older.
      if (!s.lastActivityAt || sidebarOrderTime(s.lastActivityAt) === previewAt) {
        activityAt = '';
        const advance = (value) => { const at = sidebarOrderTime(value); if (at > activityAt) activityAt = at; };
        (s.messages || []).filter((m) => !m.nativeHistoryId).forEach((m) => { advance(m.createdAt); advance(m.finishedAt); });
        M.sessionTasks(s.id).forEach((t) => { advance(t.startedAt); advance(t.finishedAt); });
      }
    }
    return { updatedAt: sourceAt > activityAt ? sourceAt : activityAt,
      orderKey: source && source.id ? 'native:' + source.id : 'mh:' + s.id };
  };
  M.sidebarProjectGroups = function () {
    const groups = new Map();
    const archivedPaths = new Set((M.archivedProjects || []).map((p) => M.nativeFolderPath(p.path)));
    // 侧栏只列当前空间的会话；看板、定时任务等其他调用方仍拿全部会话
    M.projectGroups(MH.spaces ? MH.spaces.inCurrent : null).forEach((g) => {
      const canonical = M.nativeFolderPath(g.path);
      if (archivedPaths.has(canonical)) return;
      if (!groups.has(canonical)) groups.set(canonical, Object.assign({}, g, { key: canonical ? g.key : '__unassigned', label: canonical ? g.label : '未归属文件夹', sessions: g.sessions.slice(), updatedAt: '' }));
      else groups.get(canonical).sessions.push(...g.sessions);
    });
    let nativeGroups = M.nativeSessionGroups;
    if (!M.nativeSessionGroupsLoaded && !nativeGroups.length) {
      const warm = new Map();
      M.nativeSessions.forEach((row) => {
        const key = M.nativeFolderPath(row.project);
        if (!warm.has(key)) warm.set(key, { key: row.projectKey || null, project: row.project || null, title: row.project ? MH.basename(row.project) : '未归属文件夹', count: 0, updatedAt: row.updatedAt || '' });
        warm.get(key).count++;
      });
      nativeGroups = Array.from(warm.values());
    }
    nativeGroups.forEach((source) => {
      const canonical = M.nativeFolderPath(source.project);
      if (archivedPaths.has(canonical)) return;
      if (!groups.has(canonical)) groups.set(canonical, { key: canonical ? M.normPath(source.project) : '__unassigned', path: source.project || null, label: canonical ? source.title || MH.basename(source.project) : '未归属文件夹', project: null, sessions: [], updatedAt: '' });
      const g = groups.get(canonical); g.nativeKey = source.key; g.nativeCount = source.count;
      if (Array.isArray(source.engines)) g.nativeEngines = source.engines;
      g.updatedAt = sidebarOrderTime(source.updatedAt);
    });
    if (!M.nativeSessionGroupsLoaded || M.nativeDirectoryPartial) M.nativeFolderPreview.forEach(source => {
      const canonical = M.nativeFolderPath(source.project);
      if (!canonical || archivedPaths.has(canonical) || groups.has(canonical)) return;
      groups.set(canonical, { key: M.normPath(source.project), path: source.project, label: source.title,
        project: null, sessions: [], updatedAt: '', nativePreview: true });
    });
    groups.forEach((g) => g.sessions.forEach((s) => { const at = M.sidebarSessionOrder(s).updatedAt; if (at > g.updatedAt) g.updatedAt = at; }));
    groups.forEach((g) => { g.pinned = !!(g.project && g.project.pinned); g.section = g.project && g.project.section || null; });
    return Array.from(groups.values()).sort((a, b) => Number(!!a.section) - Number(!!b.section) || String(a.section || '').localeCompare(String(b.section || ''), 'zh-CN') || Number(b.pinned) - Number(a.pinned) || String(b.updatedAt).localeCompare(String(a.updatedAt)) || String(a.label).localeCompare(String(b.label)) || String(a.path).localeCompare(String(b.path)));
  };
  M.nativeGroupItems = function (g) {
    const page = g.nativeKey && M.nativeSessionPages[g.nativeKey];
    const base = page && page.loaded
      ? page.items
      : M.nativeSessions.filter((row) => row.projectKey && g.nativeKey ? row.projectKey === g.nativeKey : M.nativeFolderPath(row.project) === M.nativeFolderPath(g.path));
    if (!g.nativeKey || !M.nativeSessionEnginePages) return base;
    const prefix = g.nativeKey + ':';
    const engineKeys = Object.keys(M.nativeSessionEnginePages).filter((ck) => ck.startsWith(prefix) && M.nativeSessionEnginePages[ck] && M.nativeSessionEnginePages[ck].loaded);
    if (!engineKeys.length) return base;
    const merged = new Map(base.map((row) => [row.id, row]));
    engineKeys.forEach((ck) => (M.nativeSessionEnginePages[ck].items || []).forEach((row) => merged.set(row.id, row)));
    return Array.from(merged.values());
  };
  M.sidebarProjectRows = function (g, activeId) {
    const rows = new Map(); g.linkedElsewhere = 0; g.linkedHidden = 0;
    const add = (s) => { if (!s.archived && !s.pinned && (s.id === activeId || !M.isDraftSession(s))) rows.set('mh:' + s.id, Object.assign({ kind: 'session', session: s }, M.sidebarSessionOrder(s))); };
    g.sessions.forEach(add);
    M.nativeGroupItems(g).forEach((row) => {
      const linked = M.nativeSessionLink(row);
      if (linked) {
        if (M.nativeFolderPath(linked.project) !== M.nativeFolderPath(g.path)) g.linkedElsewhere++;
        else if (linked.archived || linked.parentSessionId) g.linkedHidden++;
        else if (!linked.parentSessionId) add(linked);
        return;
      }
      rows.set('native:' + row.id, { kind: 'native', native: row, updatedAt: sidebarOrderTime(row.updatedAt), orderKey: 'native:' + row.id });
    });
    return Array.from(rows.values()).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.orderKey.localeCompare(b.orderKey));
  };
  const AGENT_GROUP_ORDER = ['codex', 'claude', 'dsh', 'antigravity', 'cursor', 'grok', 'kimi', 'pi', 'gemini', 'opencode', 'qwen', 'copilot'];
  M.sidebarProjectAgentGroups = function (g, activeId) {
    const list = M.sidebarProjectRows(g, activeId);
    const buckets = new Map();
    const ensure = (engine) => {
      const id = engine || 'mh';
      if (!buckets.has(id)) {
        buckets.set(id, {
          engine: id,
          label: typeof MH.engineShortName === 'function' ? MH.engineShortName(id) : (typeof MH.engineName === 'function' ? MH.engineName(id) : id),
          rows: [],
          nativeCount: 0,
          loadedNativeCount: 0,
          mhOnlyCount: 0,
          updatedAt: '',
          hasActive: false
        });
      }
      return buckets.get(id);
    };
    list.forEach((row) => {
      const eng = row.kind === 'native' ? row.native.engine : M.sessionEngine(row.session);
      const b = ensure(eng);
      b.rows.push(row);
      if (row.kind === 'native') {
        b.loadedNativeCount++;
        const linked = M.nativeSessionLink(row.native);
        if (linked && linked.id === activeId) b.hasActive = true;
      } else {
        if (row.session.id === activeId) b.hasActive = true;
        if (M.nativeSessionFor(row.session)) b.loadedNativeCount++;
        else b.mhOnlyCount++;
      }
      const at = String(row.updatedAt || '');
      if (at > b.updatedAt) b.updatedAt = at;
    });
    if (Array.isArray(g.nativeEngines)) {
      g.nativeEngines.forEach((info) => {
        if (!info || !info.engine || !info.count) return;
        const b = ensure(info.engine);
        b.nativeCount = Math.max(b.nativeCount, info.count);
        const at = sidebarOrderTime(info.updatedAt);
        if (at > b.updatedAt) b.updatedAt = at;
      });
    }
    const orderRank = (eng) => { const i = AGENT_GROUP_ORDER.indexOf(eng); return i >= 0 ? i : 999; };
    return Array.from(buckets.values()).map((b) => {
      b.count = Math.max(b.rows.length, b.nativeCount + b.mhOnlyCount);
      return b;
    }).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || (orderRank(a.engine) - orderRank(b.engine)) || String(a.engine).localeCompare(String(b.engine)));
  };

  M.lastAgent = function (s) {
    if (s?._summary) return s._lastAgent || null;
    const ms = (s && s.messages) || [];
    let cached = null;
    for (let i = ms.length - 1; i >= 0; i--) { if (ms[i].role === 'agent') { cached = ms[i]; break; } }
    if (s?._staleBody && s._lastAgent) {
      return cached && cached.id === s._lastAgent.id
        ? Object.assign({}, cached, s._lastAgent, { text: cached.text || s._lastAgent.text || '' })
        : s._lastAgent;
    }
    return cached;
  };
  M.nativeAgentState = function (status, source) {
    if (source === 'antigravity-native' && ['idle','stopping','killed'].includes(status)) return status;
    if (['running', 'inProgress', 'in_progress'].includes(status)) return 'running';
    if (['completed', 'done'].includes(status)) return 'done';
    if (['failed', 'errored', 'error'].includes(status)) return 'failed';
    if (['interrupted', 'cancelled', 'canceled', 'shutdown'].includes(status)) return 'interrupted';
    if (['pending', 'pendingInit', 'queued'].includes(status)) return 'queued';
    if (['waiting', 'waitingForInput', 'waiting-for-user'].includes(status)) return 'waiting';
    return 'unknown';
  };
  M.nativeAgentLabel = state => ({ running: '进行中', done: '已完成', idle: '空闲', stopping: '停止中', killed: '已终止', failed: '失败', interrupted: '已中断', queued: '等待启动', waiting: '等待中', unknown: '状态未知' }[state] || '状态未知');
  // Only parent-scoped native collaboration observations create native members.
  // Tool completion is deliberately unrelated to the child's lifecycle.
  const observationsByItems = new WeakMap();
  const nativeCollaborationSources = new Set(['codex-native','claude-native','antigravity-native']);
  const nativeMemberTitle = value => typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g,' ').trim().slice(0,160) : '';
  function collaborationItems(message, revisioned) {
    const items = message.execution?.items;
    if (!items?.length) return [];
    // Unchanged messages in versioned transport snapshots retain their execution
    // array across patches. Local, unversioned records may be edited in place.
    const cached = revisioned && observationsByItems.get(items);
    if (cached) return cached;
    const found = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index], source = item.collaboration?.source;
      if (nativeCollaborationSources.has(source)) found.push({item, index});
    }
    if (revisioned) observationsByItems.set(items, found);
    return found;
  }
  M.nativeAgentsOf = function (session, versioned = Number.isSafeInteger(session?.rev)) {
    const byId = new Map(), lastStates = new Map();
    (session?.messages || []).forEach((message, messageIndex) => {
      if (message.role !== 'agent') return;
      const parent = message.nativeRun?.nativeId || message.nativeId || session.nativeIds?.[message.engine] || (session.engine === message.engine ? session.nativeId : null);
      const found = collaborationItems(message, versioned);
      if (!found.length) return;
      const observations = found.length === 1 ? found : [...found].sort((a, b) =>
        (a.item.collaboration.observedOrder ?? a.index) - (b.item.collaboration.observedOrder ?? b.index));
      const parentEndedAbnormally = !M.isLiveMessage(message) && session.stopState !== 'unconfirmed' && ['failed', 'interrupted'].includes(message.status);
      observations.forEach(({ item, index }) => {
        const c = item.collaboration;
        if (c.source === 'claude-native') {
          const callId = c.toolCallId || item.id;
          if (typeof callId !== 'string' || !callId) return;
          const parentKey = parent || c.sessionId || session.id;
          const id = encodeURIComponent(JSON.stringify(['claude-native', parentKey, callId]));
          if (!byId.has(id)) byId.set(id, { id, kind: 'native', provenance: 'native', controllable: false, ownerSessionId: session.id, parentNativeId: parentKey,
            nativeThreadId: callId, engine: message.engine || 'claude', title: c.description || (c.subagentType ? 'Claude 子代理 · ' + c.subagentType : 'Claude 子代理 ' + callId.slice(0, 12)),
            state: 'running', rawStatus: null, message: null, prompt: null, model: null, effort: null, observations: [] });
          const row = byId.get(id);
          row.rawStatus = c.status || item.status || row.rawStatus || 'running';
          row.state = M.nativeAgentState(row.rawStatus);
          if (parentEndedAbnormally && ['running', 'queued'].includes(row.state)) {
            row.state = message.status === 'interrupted' ? 'interrupted' : 'failed';
          }
          if (c.description) row.title = c.description;
          if (c.prompt != null) row.prompt = c.prompt;
          if (c.model != null) row.model = c.model;
          if (c.message != null) row.message = c.message;
          row.observations.push({ messageId: message.id, itemId: item.id, tool: c.tool || 'Task', toolStatus: item.status,
            agentStatus: row.rawStatus, message: c.message ?? null, observedOrder: c.observedOrder ?? null, messageIndex, itemIndex: index });
          return;
        }
        if (!parent || c.threadId !== parent || c.senderThreadId && c.senderThreadId !== parent) return;
        const antigravity = c.source === 'antigravity-native';
        if (antigravity && (message.engine !== 'antigravity' || !['manage_subagents','invoke_subagent','swarm'].includes(c.tool))) return;
        const states = c.agentsStates && typeof c.agentsStates === 'object' && !Array.isArray(c.agentsStates) ? c.agentsStates : {};
        const recipients = [...new Set([...(Array.isArray(c.receiverThreadIds) ? c.receiverThreadIds : []), ...Object.keys(states)])];
        recipients.forEach(threadId => {
          if (typeof threadId !== 'string' || !threadId || threadId === parent) return;
          const id = encodeURIComponent(JSON.stringify([c.source, parent, threadId]));
          if (!byId.has(id)) byId.set(id, { id, kind: 'native', provenance: 'native', controllable: false, ownerSessionId: session.id, parentNativeId: parent,
            nativeThreadId: threadId, engine: message.engine, source:c.source, title: '子智能体 ' + threadId.slice(0, 12), state: 'unknown', rawStatus: null,
            message: null, prompt: null, model: null, effort: null, observations: [] });
          const row = byId.get(id), state = Object.prototype.hasOwnProperty.call(states, threadId) ? states[threadId] : null;
          if (c.source === 'codex-native' && c.agentPath) row.title = nativeMemberTitle(c.agentPath) || row.title;
          if (state && !(antigravity && row.state === 'killed')) {
            const previous = lastStates.get(id), order = Number.isSafeInteger(c.observedOrder) ? c.observedOrder : null;
            if (!(previous?.messageIndex === messageIndex && previous.order !== null && order === null)) {
              const conflictingLegacy = previous?.messageIndex === messageIndex && previous.order === null && order === null && previous.status !== state.status;
              row.rawStatus = conflictingLegacy ? null : state.status || null;
              row.state = M.nativeAgentState(row.rawStatus, c.source); row.message = conflictingLegacy ? null : state.message ?? null;
              if (antigravity) {
                const role = nativeMemberTitle(state.role);
                if (role) row.role = role;
                row.title = nativeMemberTitle(state.title) || role || row.title;
              }
              lastStates.set(id, { messageIndex, order, status: conflictingLegacy ? null : state.status });
            }
          }
          if (!antigravity && parentEndedAbnormally && ['running', 'queued'].includes(row.state)) {
            row.state = message.status === 'interrupted' ? 'interrupted' : 'unknown';
          }
          if (c.prompt != null) row.prompt = c.prompt;
          if (c.model != null) row.model = c.model;
          if (c.reasoningEffort != null) row.effort = c.reasoningEffort;
          row.observations.push({ messageId: message.id, itemId: item.id, tool: c.tool, toolStatus: item.status,
            agentStatus: state?.status || null, message: state?.message ?? null, observedOrder: c.observedOrder ?? null, messageIndex, itemIndex: index });
        });
      });
    });
    return [...byId.values()];
  };
  function mergeLaneObservation(message, mirror, revisioned) {
    if (message.engine !== mirror.engine || message.nativeId && mirror.nativeId && message.nativeId !== mirror.nativeId) return message;
    const original = collaborationItems(message, revisioned), copy = collaborationItems(mirror, revisioned);
    if (!original.length && !copy.length) return message;
    const items = new Map();
    for (const observations of [original,copy]) {
      for (const {item} of observations) {
        const c = item.collaboration;
        if (!item.id || !nativeCollaborationSources.has(c?.source)) continue;
        const key = JSON.stringify([c.source,item.id]), previous = items.get(key);
        const order = Number.isSafeInteger(c.observedOrder) ? c.observedOrder : -1;
        if (!previous || order > (previous.collaboration.observedOrder ?? -1)) items.set(key,item);
      }
    }
    const settled = message.finishedAt ? message : mirror.finishedAt ? mirror : message;
    return {...settled,id:message.id,nativeId:message.nativeId || mirror.nativeId,execution:{items:[...items.values()]}};
  }
  // A group member runs in its own Relay session. Group mirrors can carry
  // the same native activity before the lane transcript itself is hydrated.
  const groupLanesByOwner = new WeakMap();
  function groupLaneIds(owner) {
    const cached = groupLanesByOwner.get(owner);
    if (cached && cached.rev === owner.rev) return cached.ids;
    const ids = new Set(Object.values(owner.groupLanes || {}));
    for (const m of owner.messages || []) {
      if (m?.role === 'agent' && typeof m.laneSessionId === 'string' && m.laneSessionId) ids.add(m.laneSessionId);
    }
    if (Number.isSafeInteger(owner.rev)) groupLanesByOwner.set(owner,{rev:owner.rev,ids});
    return ids;
  }
  const agentProjectionCache = new WeakMap();
  M.agentProjection = function (root) {
    const kids = [], native = [], laneIds = new Set();
    if (!root?.id) return {kids,native,laneIds,total:0};
    const byParent = new Map();
    for (const c of M.children.values()) {
      if (!c.parentSessionId || c.panelSideChatOf === c.parentSessionId) continue;
      if (!byParent.has(c.parentSessionId)) byParent.set(c.parentSessionId,[]);
      byParent.get(c.parentSessionId).push(c);
    }
    const owners = [root], seen = new Set([root.id]), mirrored = new Map();
    let truncated = false, fullyBound = true;
    for (let i=0;i<owners.length;i++) {
      const owner = owners[i];
      const children = (byParent.get(owner.id) || []).sort((a,b) => (a.stepIndex ?? 99) - (b.stepIndex ?? 99));
      const declared = groupLaneIds(owner);
      for (const c of children) {
        if (seen.has(c.id)) continue;
        if (owners.length >= 257) { truncated = true; break; }
        if (c.groupLane?.parentSessionId && c.groupLane.parentSessionId !== owner.id) continue;
        if (c.groupLane?.parentSessionId === owner.id || c.groupLane?.memberId || declared.has(c.id)) laneIds.add(c.id);
        else kids.push(c);
        seen.add(c.id); owners.push(c);
      }
      for (const id of declared) {
        if (seen.has(id)) continue;
        fullyBound = false;
        if (M.session(id) || !byParent.has(id)) continue;
        if (owners.length >= 257) { truncated = true; break; }
        // Grandchild updates can arrive before the lane directory entry.
        seen.add(id); laneIds.add(id); owners.push({id,parentSessionId:owner.id});
      }
    }
    const versionedOwners = owners.every(owner => Number.isSafeInteger(owner.rev));
    const cacheable = fullyBound && !truncated && versionedOwners;
    const cache = cacheable && agentProjectionCache.get(root);
    if (cache && cache.owners.length === owners.length && owners.every((owner,i) => cache.owners[i] === owner && cache.revisions[i] === owner.rev)) return cache.result;
    for (const owner of owners) {
      const declared = groupLaneIds(owner);
      for (const m of owner.messages || []) {
        if (!m.laneSessionId || !m.laneMessageId) continue;
        const child = M.children.get(m.laneSessionId) || M.session(m.laneSessionId);
        if (child && (child.parentSessionId !== owner.id || child.panelSideChatOf ||
            child.groupLane?.parentSessionId && child.groupLane.parentSessionId !== owner.id)) continue;
        if (!declared.has(m.laneSessionId) && child?.groupLane?.parentSessionId !== owner.id) continue;
        if (!mirrored.has(m.laneSessionId)) mirrored.set(m.laneSessionId,new Map());
        mirrored.get(m.laneSessionId).set(m.laneMessageId,m);
      }
    }
    function append(owner, source, versioned) {
      for (const row of M.nativeAgentsOf(source, versioned)) {
        if (native.length >= 1024) { truncated = true; break; }
        native.push({...row, ownerSessionId:owner, sourceId:row.id,
          id:owner === root.id ? row.id : encodeURIComponent(owner) + '|' + row.id});
      }
    }
    for (const owner of owners) {
      const originals = (owner.messages || []).filter(m => !m.laneSessionId);
      const copies = mirrored.get(owner.id);
      if (copies?.size) {
        const positions = new Map(originals.map((m,index) => [m.id,index]));
        for (const [id,copy] of copies) {
          if (positions.has(id)) {
            const index = positions.get(id);
            originals[index] = mergeLaneObservation(originals[index],copy,versionedOwners);
          } else originals.push({...copy,id});
        }
        mirrored.delete(owner.id);
      }
      append(owner.id,{...owner,messages:originals});
    }
    // A fresh group delta may beat the child-session list. Its persisted
    // lane mapping and message identity still pin the mirror to one owner.
    for (const [owner,copies] of mirrored) {
      if (M.children.has(owner) || native.length >= 1024) continue;
      append(owner,{id:owner,messages:Array.from(copies,([id,copy]) => ({...copy,id}))},versionedOwners);
    }
    const result = {kids,native,laneIds,total:kids.length+native.length,truncated};
    if (cacheable) agentProjectionCache.set(root,{owners,revisions:owners.map(owner => owner.rev),result});
    return result;
  };
  M.nativeAgent = (session, id) => {
    const rows = M.agentProjection(session).native;
    const exact = rows.find(row => row.id === id);
    if (exact) return exact;
    // Earlier bookmarks lack the Relay owner. Honor them only if unambiguous.
    const legacy = rows.filter(row => row.sourceId === id);
    return legacy.length === 1 ? legacy[0] : null;
  };
  M.queueScopeIds = function (sid) {
    const ids = new Set();
    if (!sid) return ids;
    ids.add(sid);
    const s = M.session(sid);
    const lanes = s && s.groupLanes && typeof s.groupLanes === 'object' ? Object.values(s.groupLanes) : [];
    for (let i = 0; i < lanes.length; i++) {
      const lid = lanes[i];
      if (typeof lid === 'string' && lid) ids.add(lid);
    }
    return ids;
  };
  M.sessionTasks = (sid) => {
    if (!sid) return [];
    const list = ensureTasksIdx().bySession.get(sid);
    return list ? list.slice() : [];
  };
  M.groupSessionTasks = (sid) => {
    const ids = M.queueScopeIds(sid);
    if (ids.size === 1) return M.sessionTasks(sid);
    const ti = ensureTasksIdx();
    const out = [];
    let nonEmptyBuckets = 0;
    for (const id of ids) {
      const bucket = ti.bySession.get(id);
      if (!bucket || !bucket.length) continue;
      nonEmptyBuckets++;
      for (let i = 0; i < bucket.length; i++) out.push(bucket[i]);
    }
    if (nonEmptyBuckets > 1) {
      const pos = ti.posById;
      out.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
    }
    return out;
  };
  M.sessionWorkflows = (sid) => {
    if (!sid) return [];
    const list = ensureWorkflowsIdx().bySession.get(sid);
    return list ? list.slice() : [];
  };
  M.activeTask = () => ensureTasksIdx().active[0] || null;
  /** 后端可以同时运行多个任务（设置里的并发数）：所有正在执行的任务 */
  M.activeTasks = () => ensureTasksIdx().active.slice();
  M.queuedTasks = () => ensureTasksIdx().queued.slice();

  /** 回复是否仍在运行（审批只有在运行中的回复里才有效；后端被强杀后遗留的 pending 不算） */
  M.isLiveMessage = (m) => !!m && (m.status === 'streaming' || m.status === 'stopping');
  /** 执行项、计划步骤的“进行中”取值（Codex 用 inProgress，ACP 用 in_progress） */
  const RUNNING = new Set(['running', 'in_progress', 'inProgress', 'pending']);
  M.isRunningStatus = (st) => RUNNING.has(st);
  /** 单遍扫描会话中活跃消息的待审批/待问答/待交互请求，避免 sessionStatus 重复遍历全部历史消息三遍 */
  function scanSessionPending(sess) {
    let hasApproval = false, blockingInteraction = null, hasBlockingInput = false;
    const msgs = liveCandidates(sess);
    if (!msgs || !msgs.length) return { hasApproval, blockingInteraction, hasBlockingInput };
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!M.isLiveMessage(m)) continue;
      if (!hasApproval && m.approvals && m.approvals.length) {
        for (let j = 0; j < m.approvals.length; j++) {
          if (m.approvals[j] && m.approvals[j].status === 'pending') { hasApproval = true; break; }
        }
      }
      if (!blockingInteraction && m.interactionRequests && m.interactionRequests.length) {
        for (let j = 0; j < m.interactionRequests.length; j++) {
          const r = m.interactionRequests[j];
          if (r && r.status === 'pending' && r.isBlocking !== false) {
            blockingInteraction = { session: sess, message: m, request: r };
            break;
          }
        }
      }
      if (!hasBlockingInput && m.userInputs && m.userInputs.length) {
        for (let j = 0; j < m.userInputs.length; j++) {
          const r = m.userInputs[j];
          if (r && r.status === 'pending' && r.isBlocking !== false) { hasBlockingInput = true; break; }
        }
      }
      if (hasApproval && blockingInteraction && hasBlockingInput) break;
    }
    return { hasApproval, blockingInteraction, hasBlockingInput };
  }
  function collectPending(s, field, propName) {
    const out = [];
    const visit = (sess) => {
      const msgs = liveCandidates(sess);
      if (!msgs || !msgs.length) return;
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (!M.isLiveMessage(m)) continue;
        const list = m[field];
        if (!list || !list.length) continue;
        for (let j = 0; j < list.length; j++) {
          const item = list[j];
          if (item && item.status === 'pending') out.push({ session: sess, message: m, [propName]: item });
        }
      }
    };
    if (s) { visit(s); return out; }
    for (let i = 0; i < M.sessions.length; i++) visit(M.sessions[i]);
    for (const c of M.children.values()) visit(c);
    return out;
  }
  /** 待审批：[{session, message, approval}] */
  M.pendingApprovals = function (s) { return collectPending(s, 'approvals', 'approval'); };
  /** 待回答的问题与权限审批分开，非阻塞问题仍可展示，但不把任务标为等待。 */
  M.pendingUserInputs = function (s) { return collectPending(s, 'userInputs', 'request'); };
  M.pendingInteractions = function (s) { return collectPending(s, 'interactionRequests', 'request'); };
  /** 入口只引导用户查看原始请求；权限、表单与外部验证不能合并成自动批准。 */
  M.interactionInfo = function (request) {
    const r = request || {};
    if (r.kind === 'permissions') return { label: '等你确认权限', action: '查看权限', summary: r.reason || '智能体申请额外权限，请核对范围', hint: '查看完整权限范围后决定是否允许' };
    if (r.kind === 'mcpForm') return { label: '等你填写表单', action: '填写表单', summary: r.message || '外部工具需要补充信息', hint: '查看所需信息后填写或拒绝请求' };
    if (r.kind === 'mcpUrl') return { label: '等你完成外部验证', action: '查看验证请求', summary: r.message || '外部服务请求在浏览器中完成交互', hint: '同意请求不表示外部验证已经完成' };
    return { label: '等你处理请求', action: '查看请求', summary: r.message || r.reason || '查看智能体的交互请求', hint: '请打开任务查看完整请求' };
  };

  M.STATUS = {
    running: { label: '执行中', tone: 'run' },
    stopping: { label: '正在停止', tone: 'run' },
    waiting: { label: '等你审批', tone: 'wait' },
    queued: { label: '排队中', tone: '' },
    paused: { label: '已暂停', tone: 'wait' },
    failed: { label: '失败', tone: 'err' },
    interrupted: { label: '已中断', tone: 'wait' },
    done: { label: '已完成', tone: 'ok' },
    idle: { label: '未开始', tone: '' }
  };

  M.sessionStatus = function (s) {
    if (!s) return { key: 'idle', ...M.STATUS.idle };
    const last = M.lastAgent(s);
    const ts = ensureTasksIdx().bySession.get(s.id) || [];
    const pick = (k) => Object.assign({ key: k }, M.STATUS[k]);
    if (s.stopState === 'unconfirmed') return Object.assign(pick('stopping'), { label: '结束待核对' });
    // Stop SSE may arrive before the next task poll updates its phase.
    if (s.stopState === 'stopping' || last?.status === 'stopping') return pick('stopping');
    const waitingForInput = () => Object.assign(pick('waiting'), { label: '等你回答', kind: 'userInput' });
    const waitingForInteraction = (x) => Object.assign(pick('waiting'), { label: M.interactionInfo(x.request).label, kind: 'interaction' });
    if (isPartialSession(s) && s._pending) {
      if (s._pending.approvals > 0) return pick('waiting');
      if (s._pending.blockingInteractions > 0) return Object.assign(pick('waiting'), {label:'等待处理工具请求', kind:'interaction'});
      if (s._pending.blockingInputs > 0) return waitingForInput();
    }
    if (!(s._staleBody && s._pending)) {
      const selfPending = scanSessionPending(s);
      if (selfPending.hasApproval) return pick('waiting');
      if (selfPending.blockingInteraction) return waitingForInteraction(selfPending.blockingInteraction);
      if (selfPending.hasBlockingInput) return waitingForInput();
    }
    let active = null;
    for (let i = ts.length - 1; i >= 0; i--) {
      if (ts[i].status === 'running' || ts[i].status === 'stopping') { active = ts[i]; break; }
    }
    if (active?.executionPhase === 'unconfirmed') return Object.assign(pick('stopping'), { label: '结束待核对', phase: 'unconfirmed' });
    if (active?.executionPhase === 'stop-requested') return Object.assign(pick('stopping'), { phase: 'stop-requested' });
    if (active?.executionPhase === 'waiting-for-user') return Object.assign(pick('waiting'), { label: '等待人工处理', phase: 'waiting-for-user' });
    if (active?.executionPhase === 'waiting-for-children') return Object.assign(pick('running'), { label: '等待子智能体', phase: 'waiting-for-children' });
    if (active?.executionPhase === 'retrying') return Object.assign(pick('running'), { label: '等待重试', phase: 'retrying' });
    if (active?.executionPhase === 'preparing') return Object.assign(pick('running'), { label: '准备中', phase: 'preparing' });
    // 并行小组进行中：父会话自己没有任务，状态看成员
    const kids = s.parentSessionId ? null : ensureChildrenIdx().byParent.get(s.id);
    let childFailed = false, childCompleted = false, childQueued = false;
    if (kids && kids.length) {
      let childBlockingInteraction = null, childHasBlockingInput = false, childRunning = false;
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i];
        if (isPartialSession(c)) {
          const st = M.sessionStatus(c);
          if (st.key === 'waiting') return st;
        }
        if (!(c._staleBody && c._pending)) {
          const cp = scanSessionPending(c);
          if (cp.hasApproval) return pick('waiting');
          if (!childBlockingInteraction && cp.blockingInteraction) childBlockingInteraction = cp.blockingInteraction;
          if (cp.hasBlockingInput) childHasBlockingInput = true;
        }
        const l = M.lastAgent(c);
        if (!childRunning && (c.busy || (l && (l.status === 'streaming' || l.status === 'stopping')))) childRunning = true;
        if (!childQueued) {
          const cts = ensureTasksIdx().bySession.get(c.id);
          if (cts && cts.length) {
            for (let j = 0; j < cts.length; j++) {
              if (cts[j].status === 'queued') { childQueued = true; break; }
            }
          }
        }
        if (l && l.status === 'failed') childFailed = true;
        else if (l && l.status === 'completed') childCompleted = true;
      }
      if (childBlockingInteraction) return waitingForInteraction(childBlockingInteraction);
      if (childHasBlockingInput) return waitingForInput();
      if (childRunning) return pick('running');
    }
    if (s.busy || (last && last.status === 'streaming')) return pick('running');
    for (let i = 0; i < ts.length; i++) if (ts[i].status === 'queued') return pick('queued');
    if (childQueued) return pick('queued');
    if (!s.parentSessionId && s.groupLanes && typeof s.groupLanes === 'object') {
      const laneIds = Object.values(s.groupLanes);
      let laneQueued = false;
      for (let i = 0; i < laneIds.length; i++) {
        const lts = laneIds[i] ? ensureTasksIdx().bySession.get(laneIds[i]) : null;
        if (!lts || !lts.length) continue;
        for (let j = 0; j < lts.length; j++) {
          if (lts[j].status === 'running' || lts[j].status === 'stopping') return pick('running');
          if (lts[j].status === 'queued') laneQueued = true;
        }
      }
      if (laneQueued) return pick('queued');
    }
    if (M.submissionInFlight(s.id)) return Object.assign(pick('running'), { label: '正在发送', phase: 'submitting' });
    const wfs = ensureWorkflowsIdx().bySession.get(s.id);
    const wf = wfs && wfs.length ? wfs[wfs.length - 1] : null;
    if (wf && wf.status === 'running') return pick('queued');
    if (wf && wf.status === 'paused') return pick('paused');
    if (last && last.status === 'failed') return pick('failed');
    if (last && last.status === 'interrupted') return pick('interrupted');
    const lastTask = ts.length ? ts[ts.length - 1] : null;
    if (lastTask && (lastTask.status === 'interrupted' || lastTask.status === 'paused')) return pick('interrupted');
    if (lastTask && lastTask.status === 'failed') return pick('failed');
    if (last && last.status === 'completed') return pick('done');
    const msgs = s.messages;
    const historical = msgs && msgs.length ? msgs[msgs.length - 1] : null;
    if (!ts.length && !wf && (historical && historical.nativeHistoryId && !historical.taskId || !historical && (s.nativeHistory || Object.keys(s.nativeHistories || {}).length))) {
      return Object.assign(pick('idle'), { label: '历史' });
    }
    if (childFailed) return pick('failed');
    if (childCompleted) return pick('done');
    return pick('idle');
  };

  /** 最近一次真实活动的时间：后端有 lastActivityAt 就用它，否则取这个会话最近结束的任务；
      团队并行群聊同时覆盖子泳道的最新真实活动时间。不用 updatedAt，避免草稿、置顶导致未读误报。 */
  M.activityAt = function (s) {
    if (!s) return '';
    let at = s.lastActivityAt ? String(s.lastActivityAt) : '';
    if (!at) {
      const ts = ensureTasksIdx().bySession.get(s.id);
      if (ts && ts.length) {
        for (let i = 0; i < ts.length; i++) {
          const x = ts[i].finishedAt || ts[i].startedAt || '';
          if (x && x > at) at = x;
        }
      }
    }
    if (!s.parentSessionId) {
      const kids = ensureChildrenIdx().byParent.get(s.id);
      if (kids && kids.length) {
        for (let i = 0; i < kids.length; i++) {
          const c = kids[i];
          if (!c) continue;
          let cat = c.lastActivityAt ? String(c.lastActivityAt) : '';
          if (!cat) {
            const cts = ensureTasksIdx().bySession.get(c.id);
            if (cts && cts.length) {
              for (let j = 0; j < cts.length; j++) {
                const x = cts[j].finishedAt || cts[j].startedAt || '';
                if (x && x > cat) cat = x;
              }
            }
          }
          if (cat && cat > at) at = cat;
        }
      }
      if (s.groupLanes && typeof s.groupLanes === 'object') {
        const laneIds = Object.values(s.groupLanes);
        for (let i = 0; i < laneIds.length; i++) {
          const lid = laneIds[i];
          if (!lid) continue;
          const lc = M.children.get(lid);
          if (lc && lc.lastActivityAt && String(lc.lastActivityAt) > at) at = String(lc.lastActivityAt);
          const lts = ensureTasksIdx().bySession.get(lid);
          if (lts && lts.length) {
            for (let j = 0; j < lts.length; j++) {
              const x = lts[j].finishedAt || lts[j].startedAt || '';
              if (x && x > at) at = x;
            }
          }
        }
      }
    }
    return at || s.createdAt || '';
  };
  M.isUnread = function (s) {
    if (!s) return false;
    if (s.unread) return true; // 用户手动「标记为未读」（后端 session.unread）
    const seen = M.ui && M.ui.seen ? M.ui.seen[s.id] : null;
    const count = isPartialSession(s) && typeof s._messageCount === 'number' ? s._messageCount : ((s.messages && s.messages.length) || 0);
    const last = count ? M.lastAgent(s) : null;
    if (last && last.status === 'completed') {
      if (!seen) return true;
      return String(M.activityAt(s)) > String(seen);
    }
    if (!s.parentSessionId) {
      const kids = ensureChildrenIdx().byParent.get(s.id);
      const laneIds = s.groupLanes && typeof s.groupLanes === 'object' ? Object.values(s.groupLanes) : null;
      if ((kids && kids.length) || (laneIds && laneIds.length)) {
        if (last && (last.status === 'failed' || last.status === 'interrupted' || last.status === 'streaming' || last.status === 'stopping')) {
          return false;
        }
        const visited = new Set();
        let anyChildCompleted = false;
        let latestCompletedAt = '';
        const checkChild = (c) => {
          if (!c || visited.has(c.id)) return;
          visited.add(c.id);
          const cl = M.lastAgent(c);
          if (cl && cl.status === 'completed') {
            anyChildCompleted = true;
            const cat = String(M.activityAt(c) || '');
            if (cat > latestCompletedAt) latestCompletedAt = cat;
          }
        };
        if (kids) for (let i = 0; i < kids.length; i++) checkChild(kids[i]);
        if (laneIds) {
          for (let i = 0; i < laneIds.length; i++) {
            const lid = laneIds[i];
            if (!lid) continue;
            const lc = M.children.get(lid);
            if (lc) checkChild(lc);
            else {
              const lts = ensureTasksIdx().bySession.get(lid);
              if (lts && lts.length) {
                const lt = lts[lts.length - 1];
                if (lt && lt.status === 'completed') {
                  anyChildCompleted = true;
                  const cat = String(lt.finishedAt || lt.startedAt || '');
                  if (cat > latestCompletedAt) latestCompletedAt = cat;
                }
              }
            }
          }
        }
        if (anyChildCompleted) {
          if (!seen) return true;
          const refAt = latestCompletedAt || String(M.activityAt(s) || '');
          return refAt > String(seen);
        }
      }
    }
    return false;
  };
  /** 还没发过消息、也没有任务和工作流的会话（新任务页留下的草稿位） */
  /* 空白草稿：没有消息、任务、团队，也没有起过名字和草稿文字（后端默认标题是「新会话」）；起过名字的空任务照常显示在侧栏 */
  M.isDraftSession = (s) => !!s && !s.hasRelocatedHistory && !s.relocatedHistories?.length && (!s.title || s.title === '新会话') && !(isPartialSession(s) && typeof s._hasDraft === 'boolean' ? s._hasDraft : String(s.draft || '').trim()) && !(isPartialSession(s) && typeof s._messageCount === 'number' ? s._messageCount : (s.messages || []).length) && !M.sessionTasks(s.id).length && !M.sessionWorkflows(s.id).length;

  let seenTimer = null;
  let pendingSeen = {};
  const manualUnreadHeld = new Set();
  function scheduleSeenSync(delay) {
    clearTimeout(seenTimer);
    seenTimer = setTimeout(() => {
      const seen = pendingSeen;
      pendingSeen = {};
      api.patch('/api/ui', { seen }).catch(() => {
        Object.keys(seen).forEach((sid) => {
          if (!pendingSeen[sid] || String(seen[sid]) > String(pendingSeen[sid])) pendingSeen[sid] = seen[sid];
        });
      });
    }, delay);
  }
  function seenTargetsOf(id) {
    const out = [id];
    const s = M.session(id);
    if (!s || s.parentSessionId) return out;
    const seen = new Set(out);
    const kids = ensureChildrenIdx().byParent.get(s.id);
    if (kids) for (let i = 0; i < kids.length; i++) if (kids[i] && kids[i].id && !seen.has(kids[i].id)) { seen.add(kids[i].id); out.push(kids[i].id); }
    if (s.groupLanes && typeof s.groupLanes === 'object') {
      Object.values(s.groupLanes).forEach((lid) => { if (lid && !seen.has(lid)) { seen.add(lid); out.push(lid); } });
    }
    return out;
  }
  function seenActivityAt(s, tid) {
    let act = s ? String(M.activityAt(s) || '') : '';
    const sid = (s && s.id) || tid;
    if (!sid) return act;
    const ti = ensureTasksIdx();
    const scanTasks = (sessionId) => {
      const ts = ti.bySession.get(sessionId);
      if (!ts || !ts.length) return;
      for (let i = 0; i < ts.length; i++) {
        const t = ts[i];
        if (!t || (t.status !== 'interrupted' && t.status !== 'paused')) continue;
        const x = String(t.pausedAt || t.finishedAt || t.updatedAt || '');
        if (x && x > act) act = x;
      }
    };
    scanTasks(sid);
    if (s && !s.parentSessionId) {
      const kids = ensureChildrenIdx().byParent.get(sid);
      if (kids && kids.length) {
        for (let i = 0; i < kids.length; i++) {
          if (kids[i] && kids[i].id) scanTasks(kids[i].id);
        }
      }
      if (s.groupLanes && typeof s.groupLanes === 'object') {
        for (const lid of Object.values(s.groupLanes)) {
          if (lid && lid !== sid) scanTasks(lid);
        }
      }
    }
    return act;
  }
  function seenStampFor(s, nowIso, floorIso) {
    const act = seenActivityAt(s);
    let stamp = nowIso || new Date().toISOString();
    if (act && act > stamp) stamp = act;
    if (floorIso && floorIso > stamp) stamp = floorIso;
    return stamp;
  }
  M.markSeen = function (id, options) {
    if (!id) return;
    const force = Boolean(options && options.force);
    if (manualUnreadHeld.has(id) && !force) return;
    if (force) manualUnreadHeld.delete(id);
    const targets = seenTargetsOf(id);
    const nowIso = new Date().toISOString();
    const root = M.session(id);
    const rootStamp = seenStampFor(root, nowIso);
    let changed = false, needSync = false;
    M.ui = M.ui || { seen: {}, dismissed: {} };
    M.ui.seen = M.ui.seen || {};
    for (let i = 0; i < targets.length; i++) {
      const tid = targets[i];
      if (force) manualUnreadHeld.delete(tid);
      const s = M.session(tid);
      let clearedManual = false;
      if (s && s.unread) {
        clearedManual = true;
        changed = true;
        s.unread = false;
        M.patchSession(tid, { unread: false }, { compact: true }).catch(() => {});
      }
      const act = seenActivityAt(s, tid);
      const existing = M.ui.seen[tid] ? String(M.ui.seen[tid]) : '';
      if (!clearedManual && existing && (!act || existing >= act)) continue;
      const stamp = seenStampFor(s, nowIso, rootStamp);
      if (!existing || existing < stamp) {
        M.ui.seen[tid] = stamp;
        seenLocal[tid] = stamp;
        pendingSeen[tid] = stamp;
        needSync = true;
        changed = true;
      }
    }
    if (!changed) return;
    if (needSync) {
      try { localStorage.setItem(LS_SEEN, JSON.stringify(seenLocal)); } catch (e) { /* 忽略 */ }
      scheduleSeenSync(600);
    }
    emit('seen', id);
  };
  M.setSessionUnread = async function (id, unread) {
    if (!id) return false;
    const wantUnread = Boolean(unread);
    if (!wantUnread) {
      manualUnreadHeld.delete(id);
      M.markSeen(id, { force: true });
      return false;
    }
    M.ui = M.ui || { seen: {}, dismissed: {} };
    M.ui.seen = M.ui.seen || {};
    const targets = seenTargetsOf(id);
    const clearPatch = {};
    manualUnreadHeld.add(id);
    for (let i = 0; i < targets.length; i++) {
      const tid = targets[i];
      manualUnreadHeld.add(tid);
      delete M.ui.seen[tid];
      delete seenLocal[tid];
      delete pendingSeen[tid];
      clearPatch[tid] = null;
    }
    try { localStorage.setItem(LS_SEEN, JSON.stringify(seenLocal)); } catch (e) { /* 忽略 */ }
    const root = M.session(id);
    if (root) root.unread = true;
    emit('seen', id);
    if (root) emit('sessions');
    const ops = [];
    if (Object.keys(clearPatch).length) {
      ops.push(api.patch('/api/ui', { seen: clearPatch }).catch(() => {}));
    }
    if (root) {
      ops.push(M.patchSession(id, { unread: true }, { compact: true }).catch(() => {}));
    }
    if (ops.length) await Promise.all(ops);
    return true;
  };
  M.markAllSeen = function (ids) {
    const list = Array.isArray(ids) ? ids : (M.sessions || []).filter((s) => s && !s.archived && !s.parentSessionId && M.isUnread(s)).map((s) => s.id);
    if (!list.length) return 0;
    let changed = 0, needSync = false;
    const nowIso = new Date().toISOString();
    const visited = new Set();
    M.ui = M.ui || { seen: {}, dismissed: {} };
    M.ui.seen = M.ui.seen || {};
    for (let i = 0; i < list.length; i++) {
      const id = list[i];
      if (!id) continue;
      manualUnreadHeld.delete(id);
      const root = M.session(id);
      const rootStamp = seenStampFor(root, nowIso);
      const targets = seenTargetsOf(id);
      for (let j = 0; j < targets.length; j++) {
        const tid = targets[j];
        if (!tid || visited.has(tid)) continue;
        visited.add(tid);
        manualUnreadHeld.delete(tid);
        const s = M.session(tid);
        let clearedManual = false;
        if (s && s.unread) {
          clearedManual = true;
          s.unread = false;
          changed++;
          M.patchSession(tid, { unread: false }, { compact: true }).catch(() => {});
        }
        const act = seenActivityAt(s, tid);
        const existing = M.ui.seen[tid] ? String(M.ui.seen[tid]) : '';
        if (!clearedManual && existing && (!act || existing >= act)) continue;
        const stamp = seenStampFor(s, nowIso, rootStamp);
        if (!existing || existing < stamp) {
          M.ui.seen[tid] = stamp;
          seenLocal[tid] = stamp;
          pendingSeen[tid] = stamp;
          needSync = true;
          changed++;
        }
      }
    }
    if (!changed) return 0;
    if (needSync) {
      try { localStorage.setItem(LS_SEEN, JSON.stringify(seenLocal)); } catch (e) { /* 忽略 */ }
      scheduleSeenSync(200);
    }
    emit('seen', list);
    return changed;
  };

  /** 可用于派发的智能体：已启用的接入，附可用性说明 */
  const agentsMemo = {
    conns: null, connsLen: -1, connsVer: -1,
    harnesses: null, harnessesLen: -1, harnessesVer: -1,
    cliVersions: null, cliVer: -1,
    order: null, settingsVer: -1,
    result: null
  };
  M.agents = function () {
    const conns = M.connections || [];
    const harnesses = M.harnesses || [];
    const order = (M.settings && M.settings.agentOrder) || [];
    const cliVersions = M.cliVersions || null;
    if (agentsMemo.result
      && agentsMemo.conns === conns && agentsMemo.connsLen === conns.length && agentsMemo.connsVer === idxVer.connections
      && agentsMemo.harnesses === harnesses && agentsMemo.harnessesLen === harnesses.length && agentsMemo.harnessesVer === idxVer.harnesses
      && agentsMemo.cliVersions === cliVersions && agentsMemo.cliVer === idxVer.cliVersions
      && agentsMemo.order === order && agentsMemo.settingsVer === idxVer.settings) {
      return agentsMemo.result;
    }
    const list = conns.filter((c) => c.enabled !== false);
    list.sort((a, b) => {
      const ia = order.indexOf(a.id), ib = order.indexOf(b.id);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      return 0;
    });
    const out = list.map((c) => {
      const h = harnesses.find((x) => x.id === c.id);
      const auth = (h && h.auth) || c.auth || null;
      const versionInfo = M.cliVersionOf(c.id, c);
      let state = 'ok', note = '';
      if (c.found === false || versionInfo && versionInfo.found === false) { state = 'missing'; note = c.protocol === 'pi-sdk' ? 'Pi 运行环境尚未就绪' : '未检测到 CLI'; }
      else if (auth && /needs_login|logged_out|unauth|revoked/i.test(auth.status || '')) { state = 'login'; note = '需要登录'; }
      else if (c.found == null) { state = 'unknown'; note = '正在检测'; }
      return { id: c.id, name: MH.engineName(c.id), conn: c, harness: h || null, auth, state, note,
        version: versionInfo ? versionInfo.installed || '' : c.versionText || (h && h.versionText) || '', versionInfo };
    });
    agentsMemo.conns = conns; agentsMemo.connsLen = conns.length; agentsMemo.connsVer = idxVer.connections;
    agentsMemo.harnesses = harnesses; agentsMemo.harnessesLen = harnesses.length; agentsMemo.harnessesVer = idxVer.harnesses;
    agentsMemo.cliVersions = cliVersions; agentsMemo.cliVer = idxVer.cliVersions;
    agentsMemo.order = order; agentsMemo.settingsVer = idxVer.settings;
    agentsMemo.result = out;
    return out;
  };
  M.agentUsable = (id) => { const a = M.agents().find((x) => x.id === id); return !!a && (a.state === 'ok' || a.state === 'unknown'); };

  M.teams = () => (M.settings.teams || []);

  /* ---------- 执行过程的一句话描述（侧栏、状态岛、实时行共用） ---------- */
  const firstPath = (it) => {
    const f = (it.files && it.files[0]) || (it.diffs && it.diffs[0]) || (it.locations && it.locations[0]) || (it.reads && it.reads[0]);
    if (f) return MH.basename(f.path || f.name || '');
    // 运行中的工具摘要只有 detail（每行一个路径），没有 files
    const d = String(it.detail || '').split('\n').map((x) => x.trim()).filter(Boolean)[0];
    return d ? MH.basename(d) : '';
  };
  M.itemTitle = function (it) {
    if (!it) return '';
    const t = it.type || it.kind || '';
    const nfiles = Math.max((it.files || []).length, (it.diffs || []).length, String(it.detail || '').split('\n').filter((x) => x.trim()).length * (it.files || it.diffs ? 0 : 1));
    if (t === 'commandExecution' || t === 'execute') return '运行 ' + (it.command || String(it.title || '命令').replace(/^命令\s*/, ''));
    if (t === 'fileChange' || t === 'edit' || t === 'delete' || t === 'move') return (t === 'delete' ? '删除 ' : '修改 ') + (nfiles > 1 ? nfiles + ' 个文件' : firstPath(it) || '文件');
    if (t === 'read') return '读取 ' + (firstPath(it) || it.title || '文件');
    if (t === 'search') return '搜索 ' + (it.title || '');
    if (t === 'fetch' || t === 'webSearch') return '联网 ' + (it.title || '');
    if (t === 'mcpToolCall' || t === 'mcp') return '调用工具 ' + (it.title || '');
    if (t === 'think') return '思考';
    if (t === 'contextCompaction') return '压缩上下文';
    return it.title || '调用工具';
  };
  M.liveText = function (msg) {
    if (!msg) return '';
    const ex = msg.execution || {};
    const items = ex.items || [];
    const running = items.filter((it) => M.isRunningStatus(it.status));
    if (running.length) return M.itemTitle(running[running.length - 1]);
    if (msg.text) return '正在回复';
    const plan = ex.plan && ex.plan.steps && ex.plan.steps.find((x) => x.status === 'in_progress' || x.status === 'inProgress');
    if (plan) return plan.step;
    if (items.length) return M.itemTitle(items[items.length - 1]);
    if (ex.thoughts && ex.thoughts.length) return '正在思考';
    return '';
  };
  /** 会话中正在进行的协作流程：{ workflow, index, total, step } */
  M.workflowProgress = function (s) {
    const wf = M.sessionWorkflows(s.id).filter((w) => w.status === 'running' || w.status === 'paused').slice(-1)[0];
    if (!wf) return null;
    const index = M.focusStep(wf);
    return { workflow: wf, index, total: wf.steps.length, step: wf.steps[index] };
  };
  /** 要展示的当前步骤：currentStep 指向已完成或已跳过的步骤时，取继续时会执行的那一步（与后端 resume 的选择一致）。所有页面共用，避免各报各的步骤号 */
  M.focusStep = function (wf) {
    const steps = (wf && wf.steps) || [];
    if (!steps.length) return 0;
    let cur = Math.max(0, Math.min(wf.currentStep || 0, steps.length - 1));
    const done = (st) => st && (st.status === 'completed' || st.status === 'skipped');
    if (done(steps[cur]) && wf.status !== 'completed') {
      let i = steps.findIndex((st, j) => j > cur && !done(st) && st.status !== 'cancelled');
      if (i < 0) i = steps.findIndex((st) => !done(st) && st.status !== 'cancelled');
      if (i >= 0) cur = i;
    }
    return cur;
  };
  /** 仅界面模式下所有“派发任务”按钮共用的提示 */
  M.noModelTip = '仅界面模式不会派发任务';
  /** 同名任务的区分信息：标题与别的任务重复时返回精确时间，仍重复再加 id 尾号；不重复返回空串 */
  const disambigCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  M.sessionDisambig = function (s, list) {
    if (!s) return '';
    const pool = list || M.sessions;
    const title = s.title || '';
    let bucket = null;
    if (disambigCache && Array.isArray(pool)) {
      let rec = disambigCache.get(pool);
      const firstTitle = pool.length ? (pool[0] && pool[0].title || '') : '';
      const lastTitle = pool.length ? (pool[pool.length - 1] && pool[pool.length - 1].title || '') : '';
      const ver = pool === M.sessions ? idxVer.sessionTitles : 0;
      if (!rec || rec.len !== pool.length || rec.ver !== ver || rec.first !== firstTitle || rec.last !== lastTitle) {
        const byTitle = new Map();
        for (let i = 0; i < pool.length; i++) {
          const item = pool[i];
          if (!item) continue;
          const tk = item.title || '';
          let b = byTitle.get(tk);
          if (!b) { b = []; byTitle.set(tk, b); }
          b.push(item);
        }
        rec = { len: pool.length, ver, first: firstTitle, last: lastTitle, byTitle };
        disambigCache.set(pool, rec);
      }
      bucket = rec.byTitle.get(title) || null;
    }
    const same = bucket
      ? (bucket.length <= 1 ? [] : bucket.filter((x) => x !== s))
      : pool.filter((x) => x !== s && (x.title || '') === title);
    if (!same.length) return '';
    const stamp = (x) => { const iso = x.createdAt || x.updatedAt; if (!iso) return ''; const d = new Date(iso); return isFinite(d.getTime()) ? (d.getMonth() + 1) + '/' + d.getDate() + ' ' + MH.clockTime(iso) : ''; };
    const mine = stamp(s);
    const tail = '#' + String(s.id || '').slice(-4);
    return mine && !same.some((x) => stamp(x) === mine) ? mine : (mine ? mine + ' ' : '') + tail;
  };
  M.stepLabel = (step) => (step && (step.title || step.role)) || (step ? MH.engineName(step.engine) : '');
  /** 会话的主要智能体（最近一次回复的引擎，没有回复时用会话引擎） */
  M.sessionEngine = function (s) { const a = M.lastAgent(s); return (a && a.engine) || (s && s.engine) || 'codex'; };
  /** 会话里参与过的智能体（去重，按首次出现顺序） */
  M.sessionEngines = function (s) {
    const out = [];
    ((s && s.messages) || []).forEach((m) => { if (m.role === 'agent' && m.engine && !out.includes(m.engine)) out.push(m.engine); });
    if (!out.length && s && s.engine) out.push(s.engine);
    return out;
  };

  /** 需要你处理的事项：审批、待回答问题、失败、中断、暂停与未读完成 */
  M.attentionItems = function () {
    const out = [];
    M.pendingApprovals().forEach((x) => out.push({ kind: 'approval', id: 'ap:' + x.approval.id, session: x.session, message: x.message, approval: x.approval, at: x.message.createdAt || M.activityAt(x.session) }));
    M.pendingUserInputs().forEach((x) => out.push({ kind: 'userInput', id: 'ui:' + x.request.id, session: x.session, message: x.message, request: x.request, at: x.request.createdAt || x.message.createdAt || M.activityAt(x.session) }));
    M.pendingInteractions().forEach((x) => out.push({ kind: 'interaction', id: 'ir:' + x.request.id, session: x.session, message: x.message, request: x.request, at: x.request.createdAt || x.message.createdAt || M.activityAt(x.session) }));
    M.sessions.forEach((s) => {
      if (s.archived) return;
      const st = M.sessionStatus(s);
      // 用真实活动时间做键：改草稿、滚动不会让已处理的事项重新冒出来
      const at = M.activityAt(s);
      const key = s.id + '@' + at;
      if ((st.key === 'failed' || st.key === 'interrupted' || st.key === 'paused') && !M.ui.dismissed[key]) out.push({ kind: st.key, id: 'st:' + key, dismissKey: key, session: s, at });
      else if (st.key === 'done' && M.isUnread(s)) out.push({ kind: 'done', id: 'dn:' + key, session: s, at });
    });
    return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  };
  M.attentionCount = () => M.attentionItems().filter((x) => x.kind !== 'done').length;
  M.dismiss = function (key) {
    M.ui.dismissed[key] = new Date().toISOString();
    api.patch('/api/ui', { dismissed: { [key]: M.ui.dismissed[key] } }).catch(() => {});
    emit('seen');
  };

  /* ================= 操作 ================= */
  // Pi context configuration is metadata only. Composer mounts/selections may
  // prefetch it; the context hover card itself never performs a request.
  let piContextPolicyRequest = null;
  const piContextPolicyKey = () => JSON.stringify([M.settings.piContextPolicy || null, M.modelSources.map(source => [source.id, source.revision]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
  M.piContextPolicyMeta = { status: 'idle', key: null, models: [], error: null };
  M.invalidatePiContextPolicyMeta = function () {
    const key = piContextPolicyKey();
    if (M.piContextPolicyMeta.key === key) return false;
    M.piContextPolicyMeta = { status: 'idle', key, models: [], error: null };
    return true;
  };
  M.loadPiContextPolicyMeta = function (options) {
    const key = piContextPolicyKey();
    if (piContextPolicyRequest && piContextPolicyRequest.key === key) return piContextPolicyRequest.request;
    if (!(options && options.force) && M.piContextPolicyMeta.key === key && ['ready', 'error'].includes(M.piContextPolicyMeta.status)) return Promise.resolve(M.piContextPolicyMeta);
    M.piContextPolicyMeta = { status: 'loading', key, models: [], error: null };
    const request = Promise.resolve().then(() => api.get('/api/pi/context-policy')).then(data => {
      if (!data || !Array.isArray(data.models)) throw new Error('未返回模型上下文资料');
      if (piContextPolicyKey() === key && piContextPolicyRequest && piContextPolicyRequest.request === request) {
        M.piContextPolicyMeta = { status: 'ready', key, models: data.models, policy: data.policy, error: null };
        emit('piContextPolicyMeta');
      }
      return M.piContextPolicyMeta;
    }).catch(error => {
      if (piContextPolicyKey() === key && piContextPolicyRequest && piContextPolicyRequest.request === request) {
        M.piContextPolicyMeta = { status: 'error', key, models: [], error: error && error.message || '读取上下文配置失败' };
        emit('piContextPolicyMeta');
      }
      return M.piContextPolicyMeta;
    }).finally(() => { if (piContextPolicyRequest && piContextPolicyRequest.request === request) piContextPolicyRequest = null; });
    piContextPolicyRequest = { key, request };
    return request;
  };
  if (typeof MH.on === 'function') {
    ['settings', 'modelSources'].forEach(event => MH.on(event, () => { if (M.invalidatePiContextPolicyMeta()) emit('piContextPolicyMeta'); }));
  }
  M.modelSource = (id) => M.modelSources.find((s) => s.id === id) || null;
  M.piBindingLocked = (session) => !!(session && ((session.nativeIds && session.nativeIds.pi) || (session.engine === 'pi' && session.nativeId)));
  let modelSourcesRequest = null, modelSourcesEpoch = 0;
  M.loadModelSources = function (options) {
    if (options && options.cached && M.modelSourcesLoaded) return Promise.resolve(M.modelSources);
    if (modelSourcesRequest) return modelSourcesRequest;
    const epoch = modelSourcesEpoch;
    const request = Promise.resolve().then(async () => {
      const r = await api.get('/api/model-sources');
      if (epoch !== modelSourcesEpoch) return M.modelSources;
      const next = r.sources || [];
      for (const previous of M.modelSources) {
        const current = next.find((s) => s.id === previous.id);
        if (!current || current.revision !== previous.revision) {
          delete M.sourceModels[previous.id];
          sourceModelRequests.delete(previous.id);
        }
      }
      M.modelSources = next;
      M.modelSourcesLoaded = true;
      emit('modelSources');
      return M.modelSources;
    }).finally(() => { if (modelSourcesRequest === request) modelSourcesRequest = null; });
    modelSourcesRequest = request;
    return request;
  };
  if (MH.on) MH.on('model-sources', () => { modelSourcesEpoch++; modelSourcesRequest = null; M.modelSourcesLoaded = false; });
  let reasoningProfilesRequest = null;
  M.loadReasoningProfiles = function () {
    if (M.reasoningProfiles) return Promise.resolve(M.reasoningProfiles);
    if (!reasoningProfilesRequest) reasoningProfilesRequest = api.get('/api/model-sources/reasoning-profiles').then((r) => {
      if (!r || !Array.isArray(r.profiles)) throw new Error('模型思考强度资料格式无效');
      M.reasoningProfiles = r.profiles;
      return M.reasoningProfiles;
    }).finally(() => { reasoningProfilesRequest = null; });
    return reasoningProfilesRequest;
  };
  const piReasoningAttempts = new Map();
  M.piReasoningAutoState = sourceId => piReasoningAttempts.get(sourceId) || null;
  M.ensurePiReasoning = async function (sourceId, options) {
    if (!sourceId) return null;
    if (!M.modelSourcesLoaded) await M.loadModelSources({ cached: true });
    const source = M.modelSource(sourceId);
    if (!source) throw new Error('模型来源已变化，请重新选择模型');
    const previous = piReasoningAttempts.get(sourceId);
    if (previous && previous.revision === source.revision) {
      if (previous.status === 'loading' || !options || !options.retry) return previous.promise;
    }
    const needsMatch = (source.models || []).some(model => {
      const config = model.reasoning || {}, fullSnap = model.reasoningSnapshot, snapshot = fullSnap && fullSnap.capability;
      const alreadyFrozenUnknown = Boolean(fullSnap && typeof fullSnap.fingerprint === 'string' && snapshot && snapshot.match === 'unknown');
      return !['manual', 'disabled'].includes(config.mode) && !config.profileId && !alreadyFrozenUnknown && (!snapshot || snapshot.match === 'unknown');
    });
    if (!needsMatch) return source;
    const revision = source.revision, attempt = { revision, status: 'loading', message: '', promise: null };
    const promise = Promise.resolve().then(async () => {
      try {
        const result = await api.post('/api/model-sources/reasoning/auto', { id: sourceId, expectedRevision: revision });
        if (!result || typeof result.changed !== 'boolean' || !result.source || result.source.id !== sourceId || !Array.isArray(result.updatedModelIds) ||
          new Set(result.updatedModelIds).size !== result.updatedModelIds.length || result.updatedModelIds.some(id => typeof id !== 'string' || !(source.models || []).some(model => model.id === id)) ||
          result.changed !== !!result.updatedModelIds.length || !Number.isSafeInteger(result.source.revision) ||
          (result.changed ? result.source.revision <= revision : result.source.revision !== revision)) throw new Error('自动匹配结果未确认，请刷新后核对');
        // A response to an older list/catalog read cannot resurrect the pre-migration revision.
        modelSourcesEpoch++; modelSourcesRequest = null; M.modelSourcesLoaded = false;
        delete M.sourceModels[sourceId]; sourceModelRequests.delete(sourceId);
        await M.loadModelSources();
        const confirmed = M.modelSource(sourceId);
        if (!confirmed || confirmed.revision !== result.source.revision) throw new Error('自动匹配后模型来源已变化，请刷新后核对');
        const same = (a, b) => a === b || !!(a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b) &&
          Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.hasOwn(b, key) && same(a[key], b[key])));
        if (!result.updatedModelIds.every(id => {
          const returned = (result.source.models || []).find(model => model.id === id), actual = (confirmed.models || []).find(model => model.id === id);
          const snapshot = actual && actual.reasoningSnapshot, capability = snapshot && snapshot.capability;
          return returned && actual && snapshot && capability && capability.match !== 'unknown' && Array.isArray(capability.levels) && capability.levels.length &&
            same(returned.reasoningSnapshot, snapshot) && same(returned.reasoning, actual.reasoning);
        })) throw new Error('自动匹配能力保存结果未确认，请刷新后核对');
        attempt.status = 'ready'; attempt.confirmedRevision = confirmed.revision;
        if (piReasoningAttempts.get(sourceId) === attempt) attempt.revision = confirmed.revision;
        if (confirmed.revision !== revision) emit('piReasoningAuto', { sourceId, fromRevision: revision, toRevision: confirmed.revision });
        return confirmed;
      } catch (error) {
        attempt.status = error && error.status === 409 && /model_source_in_use/.test(error.code || error.message || '') ? 'deferred' : 'error';
        attempt.message = error && error.message || '自动匹配未完成';
        throw error;
      }
    });
    attempt.promise = promise;
    piReasoningAttempts.set(sourceId, attempt);
    emit('models', 'pi');
    return promise;
  };
  M.saveModelsReasoning = async function (sourceId, changes, expectedRevision) {
    const source = M.modelSource(sourceId);
    if (!source || source.revision !== expectedRevision) throw new Error('模型来源已变化，请刷新后重新校准');
    if (!Array.isArray(changes) || !changes.length || changes.length > (source.models || []).length) throw new Error('请选择需要保存的模型配置');
    const targets = new Map();
    for (const change of changes) {
      if (!change || typeof change.modelId !== 'string' || targets.has(change.modelId) || !(source.models || []).some(m => m.id === change.modelId) || !change.reasoning || typeof change.reasoning !== 'object' || Array.isArray(change.reasoning)) throw new Error('模型校准目标无效或重复，请刷新后重试');
      // Capture the same JSON metadata that is sent, so editor changes during I/O cannot alter confirmation.
      targets.set(change.modelId, JSON.parse(JSON.stringify(change.reasoning)));
    }
    // Only public source metadata is sent. Omitted credential keeps the existing saved key.
    const body = { id: source.id, expectedRevision: source.revision, name: source.name, kind: source.kind, baseUrl: source.baseUrl, api: source.api,
      executionTopology: source.executionTopology, models: source.models.map((m) => ({ id: m.id, name: m.name || m.id,
        ...(targets.has(m.id) ? { reasoning: targets.get(m.id) } : m.reasoning ? { reasoning: m.reasoning } : {}) })) };
    const result = await api.post('/api/model-sources', body);
    // Retire requests started before this write; a late GET must not restore the old revision.
    modelSourcesEpoch++; modelSourcesRequest = null; M.modelSourcesLoaded = false;
    delete M.sourceModels[sourceId]; sourceModelRequests.delete(sourceId);
    await M.loadModelSources();
    const confirmed = M.modelSource(sourceId);
    const same = (a, b) => a === b || !!(a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b) &&
      Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((key) => Object.hasOwn(b, key) && same(a[key], b[key])));
    // Re-saving an unchanged calibration is a legitimate idempotent write with the same revision.
    if (!result || !result.source || result.source.id !== sourceId || !confirmed || confirmed.revision !== result.source.revision || confirmed.revision < expectedRevision ||
      !Array.from(targets).every(([id, reasoning]) => { const target = (confirmed.models || []).find(m => m.id === id); return target && same(reasoning, target.reasoning); })) throw new Error('模型思考强度保存结果未确认，请刷新来源后核对');
    await M.refreshModels('pi', null, sourceId);
    emit('modelSources');
    return M.modelSource(sourceId);
  };
  M.saveModelReasoning = function (sourceId, modelId, reasoning, expectedRevision) {
    return M.saveModelsReasoning(sourceId, [{ modelId, reasoning }], expectedRevision);
  };
  const nativeModelCatalogs = new Map(), nativeModelRequests = new Map(), nativeDiscoveryAttempts = new Map();
  const nativeConnectionEpochs = new Map(), invalidatedNativeBindings = new Map();
  let nativeDefaultProjectEpoch = 0;
  function publicConnectionIdentity(connection) {
    if (!connection) return null;
    // Compare only already-public executable/configuration identity, never auth state.
    return JSON.stringify({ engine: connection.engine || connection.engineId || connection.id,
      protocol: connection.protocol || null, command: connection.command || null, acpCommand: connection.acpCommand || null,
      args: connection.args || null, acpArgs: connection.acpArgs || null, enabled: connection.enabled !== false,
      version: connection.version || null, versionText: connection.versionText || null, agentVersion: connection.agentVersion || null,
      bindingVersion: connection.bindingVersion || null });
  }
  function invalidateNativeConnections(previous, next) {
    const before = new Map(previous.map((connection) => [connection.id, connection]));
    const after = new Map(next.map((connection) => [connection.id, connection]));
    for (const engine of new Set([...before.keys(), ...after.keys()])) {
      const oldConnection = before.get(engine), newConnection = after.get(engine);
      const installationChanged = oldConnection && newConnection && typeof oldConnection.found === 'boolean' && typeof newConnection.found === 'boolean' && oldConnection.found !== newConnection.found;
      if (engine === 'pi' || !installationChanged && publicConnectionIdentity(oldConnection) === publicConnectionIdentity(newConnection)) continue;
      const blocked = invalidatedNativeBindings.get(engine) || new Set();
      const retire = (catalog) => { const binding = catalog && catalog.nativeMetadata && catalog.nativeMetadata.bindingVersion; if (typeof binding === 'string' && binding) blocked.add(binding); };
      retire(M.models[engine]);
      for (const [key, catalog] of nativeModelCatalogs) if (key.startsWith(engine + '\n')) { retire(catalog); nativeModelCatalogs.delete(key); }
      for (const [key, request] of nativeModelRequests) if (request.engine === engine) nativeModelRequests.delete(key);
      for (const key of nativeDiscoveryAttempts.keys()) if (key.startsWith(engine + '\n')) nativeDiscoveryAttempts.delete(key);
      invalidatedNativeBindings.set(engine, blocked);
      nativeConnectionEpochs.set(engine, (nativeConnectionEpochs.get(engine) || 0) + 1);
      delete M.models[engine];
      emit('models', engine);
    }
  }
  const nativeProject = (project) => project || M.modelCatalogDefaultProject || M.settings.defaultProject || '';
  const nativeCatalogKey = (engine, project) => engine + '\n' + M.normPath(nativeProject(project));
  function nativeCatalog(engine, project) {
    const keyed = nativeModelCatalogs.get(nativeCatalogKey(engine, project));
    // Exact session/project capabilities override a later generic directory.
    if (keyed && keyed.catalogScope === 'project') return keyed;
    const shared = nativeModelCatalogs.get(engine + '\n*');
    if (shared) return shared;
    if (keyed) return keyed;
    const current = M.models[engine];
    return current && (current.catalogScope === 'engine' || M.normPath(nativeProject(current.project)) === M.normPath(nativeProject(project))) ? current : null;
  }
  M.modelCatalog = (engine, sourceId, project) => engine === 'pi' ? M.sourceModels[sourceId] : nativeCatalog(engine, project);
  M.codexModelSelectionIssue = function (id, project) {
    if (!id) return '';
    const catalog = M.modelCatalog('codex', null, project);
    if (catalog?.catalogSource !== 'codex-model-list-rpc' || catalog.catalogScope !== 'project' ||
        catalog.status !== 'ready' || catalog.complete !== true || catalog.stale || catalog.error ||
        catalog.identityVerification === 'pending' || !Array.isArray(catalog.models)) return '';
    if (catalog.discovery?.error || catalog.discovery?.status !== (catalog.models.length ? 'ready' : 'empty')) return '';
    const now = Date.now();
    if (!(Date.parse(catalog.fetchedAt) <= now && now <= Date.parse(catalog.catalogExpiresAt))) return '';
    return catalog.models.some(row => row.id === id || row.model === id) ? '' :
      '当前 Codex 模型目录未列出「' + id + '」，请选择默认模型或目录中的其他模型。';
  };
  M.modelCatalogEpoch = (engine) => nativeConnectionEpochs.get(engine) || 0;
  const sourceModelRequests = new Map();
  async function loadSourceModels(sourceId, refresh) {
    if (!sourceId) return null;
    const previous = M.sourceModels[sourceId];
    if (sourceModelRequests.has(sourceId)) return sourceModelRequests.get(sourceId);
    if (!refresh && previous && previous.status === 'ready') return previous;
    const marker = Object.assign({}, previous || { models: [] }, { status: previous && previous.models.length ? 'refreshing' : 'loading', error: null });
    M.sourceModels[sourceId] = marker;
    emit('models', 'pi');
    const request = Promise.resolve().then(async () => {
      try {
        const r = await api.get('/api/engines/pi/models' + api.qs({ sourceConnectionId: sourceId }));
        if (M.sourceModels[sourceId] === marker) M.sourceModels[sourceId] = { ...r, status: 'ready', models: (r.models || []).filter((m) => !m.hidden) };
      } catch (error) {
        if (M.sourceModels[sourceId] === marker) M.sourceModels[sourceId] = Object.assign({}, previous || { models: [] }, { status: previous && previous.models.length ? 'ready' : 'error', error: error.message });
        if (refresh) throw error;
      } finally {
        if (sourceModelRequests.get(sourceId) === request) sourceModelRequests.delete(sourceId);
        emit('models', 'pi');
      }
      return M.sourceModels[sourceId];
    });
    sourceModelRequests.set(sourceId, request);
    return request;
  }
  async function loadPiModels(sourceId, refresh, options) {
    if (sourceId && options && (options.discover || options.automaticReasoning)) {
      try { await M.ensurePiReasoning(sourceId, { retry: !!options.retryReasoning }); }
      catch (_) { /* The retained per-source auto state is surfaced beside its metadata below. No retry. */ }
    }
    const catalog = await loadSourceModels(sourceId, refresh);
    if (catalog && sourceId) {
      const state = M.piReasoningAutoState(sourceId);
      catalog.autoReasoning = state ? { status: state.status, message: state.message, revision: state.revision } : null;
      emit('models', 'pi');
    }
    return catalog;
  }
  M.loadRuntimes = async function () {
    const r = await api.get('/api/runtimes');
    M.runtimes = r.runtimes || [];
    M.runtimeWarnings = r.warnings || [];
    emit('runtimes');
    return M.runtimes;
  };
  M.releaseRuntime = async function (sid) {
    const r = await api.post('/api/sessions/' + enc(sid) + '/runtime/release', {});
    await M.loadRuntimes();
    return r;
  };
  const prewarmCooldowns = new Map();
  M.prewarmRuntime = function (opts) {
    if (!opts || typeof opts !== 'object' || M.noModelCalls) return Promise.resolve(null);
    const engine = String(opts.engine || '').trim();
    if (engine !== 'antigravity') return Promise.resolve(null);
    const key = engine + '|' + (opts.sessionId || '') + '|' + (opts.cwd || '') + '|' + (opts.executionMode || 'full');
    const now = Date.now();
    if (now - (prewarmCooldowns.get(key) || 0) < 30000) return Promise.resolve(null);
    prewarmCooldowns.set(key, now);
    if (prewarmCooldowns.size > 32) {
      const oldest = prewarmCooldowns.keys().next().value;
      if (oldest !== undefined) prewarmCooldowns.delete(oldest);
    }
    const payload = {
      engine,
      ...(opts.sessionId ? { sessionId: String(opts.sessionId) } : {}),
      ...(opts.cwd ? { cwd: String(opts.cwd) } : {}),
      ...(opts.executionMode ? { executionMode: String(opts.executionMode) } : {}),
    };
    return api.post('/api/runtimes/prewarm', payload).catch(() => null);
  };
  M.loadModels = function (engine, project, sourceId, options) {
    if (engine === 'pi') return loadPiModels(sourceId, false, options);
    if (!options || !options.discover) return loadNativeModels(engine, project);
    const key = nativeCatalogKey(engine, project), epoch = nativeConnectionEpochs.get(engine) || 0;
    const prior = nativeDiscoveryAttempts.get(key);
    if (prior && prior.epoch === epoch) {
      // A lost discovery response may already be in the server cache. Never
      // replay the live request just because the picker was opened again.
      if (nativeCatalog(engine, project)?.offline) return loadNativeModels(engine, project);
      return prior.promise.then(() => nativeCatalog(engine, project));
    }
    return loadNativeModels(engine, project).then((catalog) => {
      if (epoch !== (nativeConnectionEpochs.get(engine) || 0)) return nativeCatalog(engine, project);
      const discovery = catalog && catalog.discovery;
      if (!catalog || catalog.models.length || !discovery || !discovery.canDiscover || !['not_started', 'running'].includes(discovery.status)) return catalog;
      const pending = nativeDiscoveryAttempts.get(key);
      if (pending && pending.epoch === epoch) return pending.promise;
      // Automatic metadata discovery is only requested by a new draft or an explicit picker action.
      // Retain even a failed attempt until the binding changes; refresh remains the explicit retry.
      const active = nativeModelRequests.get(key);
      const attempt = { epoch, promise: active ? active.promise.catch(() => nativeCatalog(engine, project)) : requestNativeModels(engine, project, false, true) };
      nativeDiscoveryAttempts.set(key, attempt);
      return attempt.promise;
    });
  };
  function loadNativeModels(engine, project) {
    const cur = nativeCatalog(engine, project);
    if (cur && cur.status === 'ready' && cur.identityVerification !== 'pending') return Promise.resolve(cur);
    const key = nativeCatalogKey(engine, project);
    if (nativeModelRequests.has(key)) {
      const pending = nativeModelRequests.get(key);
      return pending.refresh ? pending.promise.catch(() => nativeCatalog(engine, project)) : pending.promise;
    }
    // Scope is learned from the actual response. Share one read while it is unknown;
    // project-scoped engines then perform a separate read for the second project.
    const other = [...nativeModelRequests.values()].find((entry) => entry.engine === engine);
    if (other) return other.promise.then((catalog) => catalog && catalog.catalogScope === 'engine' ? catalog : loadNativeModels(engine, project), () => loadNativeModels(engine, project));
    return requestNativeModels(engine, project, false);
  }
  function requestNativeModels(engine, project, refresh, discover) {
    const key = nativeCatalogKey(engine, project), previous = nativeCatalog(engine, project);
    const marker = Object.assign({}, previous || { models: [], currentModel: null, currentEffort: null }, { status: previous && previous.models.length ? 'refreshing' : 'loading', error: null, project: nativeProject(project) || null });
    nativeModelCatalogs.set(key, marker); M.models[engine] = marker;
    if (previous && previous.catalogScope === 'engine') nativeModelCatalogs.set(engine + '\n*', marker);
    const entry = { engine, project, refresh, promise: null, epoch: nativeConnectionEpochs.get(engine) || 0,
      defaultEpoch: nativeDefaultProjectEpoch, requestProject: nativeProject(project) || null };
    function restoreMarker(notify) {
      if (nativeModelCatalogs.get(key) !== marker) return;
      if (previous) nativeModelCatalogs.set(key, previous); else nativeModelCatalogs.delete(key);
      if (M.models[engine] === marker) { if (previous) M.models[engine] = previous; else delete M.models[engine]; }
      if (notify) emit('models', engine);
    }
    const request = Promise.resolve().then(async () => {
      try {
        if (entry.epoch !== (nativeConnectionEpochs.get(engine) || 0)) { if (refresh) throw new Error('模型接入配置已变化，请重新打开模型列表'); return nativeCatalog(engine, project); }
        const result = refresh || discover ? await api.post('/api/engines/' + enc(engine) + '/models/' + (refresh ? 'refresh' : 'discover'), project ? { project } : {})
          : await api.get('/api/engines/' + enc(engine) + '/models' + api.qs({ project }));
        if (entry.epoch !== (nativeConnectionEpochs.get(engine) || 0)) { if (refresh) throw new Error('模型接入配置已变化，请重新打开模型列表'); return nativeCatalog(engine, project); }
        if (!project && entry.defaultEpoch !== nativeDefaultProjectEpoch && !result.project) {
          restoreMarker(true);
          if (refresh) throw new Error('模型目录的默认项目已变化，请重新打开模型列表');
          return nativeCatalog(engine, project);
        }
        if (!project && result.project && entry.defaultEpoch === nativeDefaultProjectEpoch) confirmCatalogDefaultProject(result.project);
        const cause = refresh && (result.error || result.discovery?.error);
        if (nativeModelCatalogs.get(key) === marker && (!cause || result.models?.length || result.identityVerification === 'pending')) {
          const actualProject = project || result.project || entry.requestProject;
          if (nativeCatalogKey(engine, actualProject) !== key) restoreMarker();
          applyModels(engine, result, actualProject, true);
        }
        if (refresh) {
          if (cause) throw new Error(typeof cause === 'string' ? cause : cause.message || '模型目录读取失败');
          if (result.identityVerification === 'pending') throw new Error('正在核实本机接入，本次尚未刷新模型目录');
          if (result.discovery && !['ready', 'empty'].includes(result.discovery.status)) throw new Error('未完成本次模型目录刷新，请检查智能体接入后重试');
        }
      } catch (error) {
        if (nativeModelCatalogs.get(key) === marker) {
          const failed = Object.assign({}, previous || { models: [], currentModel: null, currentEffort: null }, { status: previous && previous.models.length ? 'ready' : 'error', error: error.message, offline: error.status === 0, project: entry.requestProject });
          if (discover) failed.discovery = { status: 'failed', canDiscover: false };
          nativeModelCatalogs.set(key, failed);
          if (nativeModelCatalogs.get(engine + '\n*') === marker) nativeModelCatalogs.set(engine + '\n*', failed);
          if (M.models[engine] === marker) M.models[engine] = failed;
          emit('models', engine);
        }
        if (refresh) throw error;
      } finally { if (nativeModelRequests.get(key) === entry) nativeModelRequests.delete(key); }
      return nativeCatalog(engine, project);
    });
    entry.promise = request; nativeModelRequests.set(key, entry);
    emit('models', engine);
    return request;
  }
  /** 模型目录（含 cached、fetchedAt：后端先返回缓存，过期后在后台刷新并推送 models 事件） */
  function applyModels(engine, r, project, currentConnectionRead) {
    // Discovery broadcasts its old snapshot as "running" before the actual
    // list arrives. Keep the HTTP marker so the refresh can publish its reply.
    if (!currentConnectionRead && r.discovery?.status === 'running' &&
        nativeModelRequests.get(nativeCatalogKey(engine, project || r.project))?.refresh) return;
    const blocked = invalidatedNativeBindings.get(engine), binding = r.nativeMetadata && r.nativeMetadata.bindingVersion;
    if (!currentConnectionRead && (nativeConnectionEpochs.get(engine) || 0) > 0 && (typeof binding !== 'string' || !binding)
      && (r.catalogScope === 'project' || !r.catalogScope && r.project)) return;
    if (typeof binding === 'string' && blocked && blocked.has(binding)) {
      if (!currentConnectionRead) return;
      // A new cache-only GET confirms the binding after a connection is switched back.
      blocked.delete(binding);
    }
    const prev = M.models[engine];
    const targetProject = project || r.project || nativeProject(project) || null;
    const identityPending = r.identityVerification === 'pending';
    const models = (r.models || []).filter((model) => model && !model.hidden).map((model) => identityPending ? { id: model.id, model: model.id, name: model.name || model.id } : model);
    const catalog = Object.assign({}, r, {
      status: r.error && !models.length ? 'error' : 'ready', models, currentModel: identityPending ? null : r.currentModel || null, currentEffort: identityPending ? null : r.currentEffort || null,
      error: typeof r.error === 'string' ? r.error : r.error && r.error.message || null,
      errorCode: r.error && typeof r.error === 'object' ? r.error.code || null : r.errorCode || null,
      fetchedAt: r.fetchedAt || r.catalogFetchedAt || null, cached: !!r.cached, project: targetProject
    });
    nativeModelCatalogs.set(nativeCatalogKey(engine, targetProject), catalog);
    if (catalog.catalogScope === 'engine') nativeModelCatalogs.set(engine + '\n*', catalog);
    else nativeModelCatalogs.delete(engine + '\n*');
    if (!prev || catalog.catalogScope === 'engine' || M.normPath(nativeProject(prev.project)) === M.normPath(nativeProject(targetProject))) M.models[engine] = catalog;
    emit('models', engine);
  }
  /** 强制重新读取模型目录：期间保留旧列表，只把状态标成正在刷新 */
  M.refreshModels = async function (engine, project, sourceId, options) {
    if (engine === 'pi') return loadPiModels(sourceId, true, options);
    const pending = nativeModelRequests.get(nativeCatalogKey(engine, project));
    if (pending) { if (pending.refresh) return pending.promise; await pending.promise; }
    const next = nativeModelRequests.get(nativeCatalogKey(engine, project));
    if (next && next.refresh) return next.promise;
    return requestNativeModels(engine, project, true);
  };
  const modelInfoIdxCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  M.modelInfo = function (engine, modelId, sourceId, project) {
    const cat = M.modelCatalog(engine, sourceId, project);
    const models = cat && cat.models;
    if (!models || !models.length || !modelId) return null;
    if (modelInfoIdxCache) {
      let rec = modelInfoIdxCache.get(models);
      const first = models[0], last = models[models.length - 1];
      if (!rec || rec.len !== models.length || rec.first !== first || rec.last !== last) {
        const map = new Map();
        for (let i = 0; i < models.length; i++) {
          const m = models[i];
          if (!m) continue;
          if (m.id && !map.has(m.id)) map.set(m.id, m);
          if (m.model && !map.has(m.model)) map.set(m.model, m);
        }
        rec = { len: models.length, first, last, map };
        modelInfoIdxCache.set(models, rec);
      }
      return rec.map.get(modelId) || null;
    }
    return models.find((m) => m.id === modelId || m.model === modelId) || null;
  };

  M.browseFolder = async function (opts) {
    const D = typeof window !== 'undefined' && window.mhDesktop;
    if (D && typeof D.pickFolder === 'function') {
      try {
        const picked = await D.pickFolder(opts || {});
        if (picked && picked.error !== 'unsupported') return picked;
      } catch (_) {
        // 桌面壳不可用时自动回退到本机服务接口
      }
    }
    return api.post('/api/system/browse-folder', {});
  };
  M.createProject = async function (body) {
    let p;
    try { p = await api.post('/api/projects', body); }
    catch (error) {
      if (!error || error.status !== 409) throw error;
      await M.refreshProjects();
      const previous = M.projects.concat(M.archivedProjects || []).find((project) => M.nativeFolderPath(project.path) === M.nativeFolderPath(body.path));
      if (!previous || !previous.archived) throw error;
      p = previous.trashedAt && !previous.purgedAt ? (await M.restoreTrashedProject(previous.id)).project : await M.patchProject(previous.id, { archived: false });
    }
    await M.refreshProjects();
    return p;
  };
  const defaultWorkspaceRequests = new Map();
  M.ensureDefaultWorkspace = function () {
    const key = M.settings.defaultProject || null;
    if (defaultWorkspaceRequests.has(key)) return defaultWorkspaceRequests.get(key);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => {
      reject(new Error('默认项目文件夹准备超时，请重试'));
      if (controller) controller.abort();
    }, 20000); });
    const read = Promise.resolve().then(() => api.post('/api/projects/default-workspace', {}, controller ? {signal: controller.signal} : undefined));
    const request = Promise.race([read, timeout]).then(result => {
      if ((M.settings.defaultProject || null) !== key) throw new Error('默认项目设置已变化，请重新选择');
      const p = result && result.project;
      if (!p || typeof p.id !== 'string' || !p.id || typeof p.path !== 'string' || !p.path.trim() ||
        !/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/)/i.test(p.path) || /[\u0000-\u001f\u007f]/.test(p.path) || p.archived || p.trashedAt || p.purgedAt) throw new Error('默认项目未返回有效工作文件夹');
      if (Object.prototype.hasOwnProperty.call(result, 'configuredDefault') ? result.configuredDefault !== key : key && M.nativeFolderPath(p.path.trim()) !== M.nativeFolderPath(String(key).trim())) throw new Error('默认项目设置已变化，请重新选择');
      const existing = M.projectByPath(p.path);
      if (!existing) { M.projects = M.projects.concat(p); emit('projects'); }
      return existing || p;
    }).finally(() => {
      clearTimeout(timer);
      if (defaultWorkspaceRequests.get(key) === request) defaultWorkspaceRequests.delete(key);
    });
    defaultWorkspaceRequests.set(key, request);
    return request;
  };
  M.patchProject = async function (id, body) { const p = await api.patch('/api/projects/' + enc(id), body); await M.refreshProjects(); if (body.archived === true) await M.refreshSettings(); return p; };
  const locationChecks = new Map();
  M.relocateProject = async function (expectedPath, path) {
    const key = nativeContextPath(expectedPath);
    if (!key || path !== undefined && !String(path).trim()) throw new Error('请选择项目文件夹');
    const checking = path === undefined;
    if (checking && locationChecks.has(key)) return locationChecks.get(key);
    const generation = bootGeneration;
    const request = (async () => {
      const result = await api.post('/api/projects/relocate', checking ? { expectedPath } : { expectedPath, path }, { timeoutMs: 30000 });
      if (result?.status === 'unchanged') {
        if (generation === bootGeneration) emit('project:available', { expectedPath });
        return result;
      }
      if (checking && ['missing', 'replaced'].includes(result?.status)) return result;
      if (result?.status !== 'relocated' || typeof result.project?.path !== 'string' || !result.project.path.trim()) {
        throw new Error('未能确认项目的新位置，请刷新后核对');
      }
      if (generation !== bootGeneration) return result;
      const next = result.project.path, locations = new Set([key, nativeContextPath(next)]), moved = new Set();
      relocationEpoch++;
      M.invalidateResourceProfiles();
      // The native catalog still belongs to its original cwd. Only the
      // read-only references saved by the server should survive the move.
      for (const s of [...M.sessions, ...M.children.values()]) {
        if (!locations.has(nativeContextPath(s.project))) continue;
        moved.add(s.id);
        nativeReferences.delete(s.id); nativeSourceLists.delete(s.id); nativeSelections.delete(s.id);
      }
      for (const [sourceId, sid] of nativeSessionLinks) if (moved.has(sid)) nativeSessionLinks.delete(sourceId);
      const refreshed = await Promise.allSettled([M.refreshProjects(), M.refreshSessions(), M.refreshSettings()]);
      if (generation !== bootGeneration) return result;
      if (refreshed.some(r => r.status === 'rejected')) result.refreshError = '文件夹已重新关联，部分信息刷新失败，请刷新后再发送';
      if (nativeContextPath(MH.state?.compose?.project) === key) {
        MH.state.compose.project = next;
        MH.save?.();
      }
      M.loadGit(next, true);
      const reload = () => generation === bootGeneration && M.loadNativeSessions({ force: true });
      // A catalog already being fetched may still contain pre-move links.
      Promise.resolve(nativeSessionsRequest).then(reload, reload)
        .catch(() => MH.toast('原生会话目录刷新失败，请在侧栏重试'));
      emit('project:relocated', { expectedPath, ...result });
      return result;
    })().finally(() => {
      if (locationChecks.get(key) === request) locationChecks.delete(key);
    });
    if (checking) locationChecks.set(key, request);
    return request;
  };
  const sidebarProjectWrites = new Map();
  M.saveSidebarProjectName = function (projectPath, label) {
    const name = String(label || '').trim();
    if (!name || name.length > 80) return Promise.reject(new Error('请输入有效的项目显示名称'));
    return M.updateSidebarProject(projectPath, { label: name });
  };
  M.updateSidebarProject = function (projectPath, patch) {
    const canonical = M.nativeFolderPath(projectPath);
    if (!canonical) return Promise.reject(new Error('项目工作目录未知'));
    if (patch && 'section' in patch && patch.section !== null && (typeof patch.section !== 'string' || !patch.section.trim() || patch.section.trim().length > 80)) return Promise.reject(new Error('分区名称应为 1 至 80 个字符'));
    const previous = sidebarProjectWrites.get(canonical) || Promise.resolve();
    // The previous caller keeps its own rejection; a later independent edit is retryable.
    const write = previous.catch(() => {}).then(async () => {
      const find = () => M.projects.concat(M.archivedProjects || []).find((p) => M.nativeFolderPath(p.path) === canonical);
      let project = find();
      if (project && project.archived) throw new Error('项目已归档，请先在项目设置中恢复');
      const fields = Object.assign({}, patch || {});
      if (typeof fields.section === 'string') fields.section = fields.section.trim();
      const update = () => Object.keys(fields).every((key) => project[key] === fields[key]) ? project : M.patchProject(project.id, fields);
      if (project) return update();
      try { return await M.createProject(Object.assign({ path: projectPath }, fields)); }
      catch (error) {
        if (!error || error.status !== 409) throw error;
        await M.refreshProjects(); project = find();
        if (!project || project.archived) throw error;
        return update();
      }
    }).finally(() => { if (sidebarProjectWrites.get(canonical) === write) sidebarProjectWrites.delete(canonical); });
    sidebarProjectWrites.set(canonical, write); return write;
  };
  M.archiveProjectChats = async function (id) {
    const result = await api.post('/api/projects/' + enc(id) + '/archive-chats', {});
    const refreshed = await Promise.allSettled([M.refreshSessions(), M.loadNativeSessions({ force: true })]);
    const failures = refreshed.filter((r) => r.status === 'rejected');
    if (failures.length) result.refreshError = '归档已保存，但列表刷新失败：' + failures.map((r) => r.reason.message).join('；');
    return result;
  };
  M.archivedProjectChats = (id, cursor) => api.get('/api/projects/' + enc(id) + '/archived-chats' + api.qs({ cursor, limit: 30 }));
  M.restoreProjectChat = async function (id, body) {
    const result = await api.post('/api/projects/' + enc(id) + '/restore-chat', body);
    const refreshed = await Promise.allSettled([M.refreshSessions(), M.loadNativeSessions({ force: true })]);
    const failures = refreshed.filter((r) => r.status === 'rejected');
    if (failures.length) result.refreshError = '恢复已保存，但列表刷新失败：' + failures.map((r) => r.reason.message).join('；');
    return result;
  };
  M.revealProject = (id) => api.post('/api/projects/' + enc(id) + '/reveal', {});
  M.trashProject = async function (id) {
    const result = await api.post('/api/projects/' + enc(id) + '/trash', {});
    const refreshed = await Promise.allSettled([M.refreshProjects(), M.refreshSettings(), M.refreshSessions(), M.loadNativeSessions({ force: true })]);
    const failures = refreshed.filter((r) => r.status === 'rejected');
    if (failures.length) result.refreshError = '项目已移入回收站，但列表刷新失败：' + failures.map((r) => r.reason.message).join('；');
    return result;
  };
  M.projectTrash = () => api.get('/api/project-trash');
  M.patchProjectTrashSettings = (body) => api.patch('/api/project-trash/settings', body);
  M.restoreTrashedProject = async function (id) {
    const result = await api.post('/api/projects/' + enc(id) + '/restore', {});
    const refreshed = await Promise.allSettled([M.refreshProjects(), M.refreshSessions(), M.loadNativeSessions({ force: true })]);
    const failures = refreshed.filter((r) => r.status === 'rejected');
    if (failures.length) result.refreshError = '项目已恢复，但列表刷新失败：' + failures.map((r) => r.reason.message).join('；');
    return result;
  };
  const cleanupTrash = async (route) => {
    const result = await api.post(route, {});
    const refreshed = await Promise.allSettled([M.refreshProjects(), M.refreshSettings(), M.refreshSessions(), M.loadNativeSessions({ force: true })]);
    const failures = refreshed.filter((r) => r.status === 'rejected');
    if (failures.length) result.refreshError = '会话内容已清理，但列表刷新失败：' + failures.map((r) => r.reason.message).join('；');
    return result;
  };
  M.purgeTrashedProject = (id) => cleanupTrash('/api/projects/' + enc(id) + '/purge');
  M.emptyProjectTrash = () => cleanupTrash('/api/project-trash/purge');
  M.trashCleanupSummary = (result) => {
    if (!result || result.scope !== 'project-session-content' || !Number.isInteger(result.clearedProjects) || result.clearedProjects < 0 || !Number.isInteger(result.deletedMhSessions) || result.deletedMhSessions < 0 || !Number.isInteger(result.nativeSessionsDeleted) || result.nativeSessionsDeleted < 0) throw new Error('内容删除范围或计数未确认，请刷新核对');
    return '已彻底删除 ' + result.deletedMhSessions + ' 个彗心会话及 ' + result.nativeSessionsDeleted + ' 个原生会话的记录，项目源码文件夹保留。' + (result.refreshError || '');
  };

  M.createSession = async function (body, options) {
    const s = await api.post('/api/sessions', body, options);
    touch(s.id);
    upsertSession(s);
    emit('sessions');
    return s;
  };
  function isValidRebindReceipt(r, id, expectedTargetRevision) {
    if (!r || typeof r !== 'object' || !isCompleteSessionBinding(r.session, id)) return false;
    if (typeof r.changed !== 'boolean') return false;
    const bind = r.session.piBinding || r.session;
    if (typeof bind.sourceConnectionId !== 'string' || !bind.sourceConnectionId.trim()) return false;
    if (typeof bind.model !== 'string' || !bind.model.trim()) return false;
    const rev = bind.sourceConnectionRevision ?? r.session.sourceConnectionRevision;
    if (!Number.isSafeInteger(rev) || rev < 1) return false;
    if (r.toRevision != null) {
      if (!Number.isSafeInteger(r.toRevision) || rev !== r.toRevision) return false;
    } else if (r.changed === true) {
      return false;
    }
    if (Number.isSafeInteger(expectedTargetRevision) && expectedTargetRevision >= 1) {
      if (rev !== expectedTargetRevision || (r.toRevision != null && r.toRevision !== expectedTargetRevision)) return false;
    }
    return true;
  }
  function isCompleteSessionBinding(s, id) {
    if (!s || typeof s !== 'object' || s.id !== id) return false;
    if (typeof s.engine !== 'string' || !s.engine.trim()) return false;
    if (s.engine === 'pi') {
      const bind = s.piBinding || s;
      if (typeof bind.sourceConnectionId !== 'string' || !bind.sourceConnectionId.trim()) return false;
      if (typeof bind.model !== 'string' || !bind.model.trim()) return false;
      const rev = bind.sourceConnectionRevision ?? s.sourceConnectionRevision;
      if (!Number.isSafeInteger(rev) || rev < 1) return false;
      return true;
    }
    if (s.executionMode != null && (typeof s.executionMode !== 'string' || !s.executionMode.trim())) return false;
    return Boolean((typeof s.executionMode === 'string' && s.executionMode.trim()) || Object.prototype.hasOwnProperty.call(s, 'model'));
  }
  /** Pi 对话绑定的模型来源被改过之后，经用户确认，让原对话按现在的设置继续（聊天记录和上下文保留） */
  M.rebindPiSource = async function (id, payloadOrOptions, maybeOptions) {
    const isPayload = payloadOrOptions && typeof payloadOrOptions === 'object'
      && (Object.prototype.hasOwnProperty.call(payloadOrOptions, 'targetRevision')
        || Object.prototype.hasOwnProperty.call(payloadOrOptions, 'expectedTargetRevision')
        || Object.prototype.hasOwnProperty.call(payloadOrOptions, 'expectedRevision'));
    const rawTarget = isPayload
      ? (payloadOrOptions.targetRevision ?? payloadOrOptions.expectedTargetRevision ?? payloadOrOptions.expectedRevision)
      : null;
    const targetRevision = Number.isSafeInteger(rawTarget) && rawTarget >= 1 ? rawTarget : null;
    const body = targetRevision != null ? { targetRevision } : {};
    const options = isPayload ? maybeOptions : payloadOrOptions;
    let r;
    try {
      r = await api.post('/api/sessions/' + enc(id) + '/pi-source/rebind', body, options);
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.code === 'LOCAL_REQUEST_CANCELLED' || options?.signal?.aborted)) {
        reconcileSwitchSession(id, { timeoutMs: 8000 }).catch(() => {});
        throw err;
      }
      if (err && (err.status === 0 || ['LOCAL_REQUEST_TIMEOUT', 'LOCAL_RECEIPT_UNKNOWN'].includes(err.code))) {
        const rec = await reconcileSwitchSession(id, { timeoutMs: 8000 });
        err.reconciled = rec.verified;
        err.session = rec.session;
      }
      throw err;
    }
    if (!isValidRebindReceipt(r, id, targetRevision)) {
      const rec = await reconcileSwitchSession(id, { timeoutMs: 8000 });
      const err = new MH.ApiError(0, rec.verified
        ? '来源更新回执不完整或与当前对话不匹配，已重新读取当前会话状态；请核对后再发送'
        : '来源更新回执无效，且重新读取当前会话状态失败；当前绑定待核对，请刷新后再发送', {
        code: 'REBIND_RECEIPT_INVALID',
        reconciled: rec.verified,
        session: rec.session,
      });
      err.reconciled = rec.verified;
      err.session = rec.session;
      throw err;
    }
    touch(id); upsertSession(r.session); emit('sessions');
    return r;
  };
  async function reconcileSwitchSession(id, options) {
    const budgetMs = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 8000;
    const deadline = Date.now() + budgetMs;
    const stepOpts = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      return Object.assign({ timeoutMs: Math.min(remaining, Math.max(50, Math.ceil(budgetMs / 2))) }, options?.signal ? { signal: options.signal } : {});
    };
    const firstOpts = stepOpts();
    if (firstOpts) {
      try {
        const status = await api.get('/api/sessions/' + enc(id) + '/switch-execution', firstOpts);
        if (status && isCompleteSessionBinding(status.session, id)) {
          touch(id); upsertSession(status.session); emit('sessions');
          return { session: status.session, verified: true, operation: status.operation || null };
        }
      } catch (_) {}
    }
    const secondOpts = stepOpts();
    if (secondOpts) {
      try {
        const fresh = await api.get('/api/sessions/' + enc(id), secondOpts);
        if (isCompleteSessionBinding(fresh, id)) {
          touch(id); upsertSession(fresh); emit('sessions');
          return { session: fresh, verified: true, operation: null };
        }
      } catch (_) {}
    }
    return { session: null, verified: false, operation: null };
  }
  function isValidSwitchReceipt(r, id, body) {
    if (!r || typeof r !== 'object' || !isCompleteSessionBinding(r.session, id)) return false;
    if (r.replayed === true) return typeof r.operationId === 'string' && r.operationId.length > 0;
    const req = body || {};
    if (req.engine && r.session.engine !== req.engine) return false;
    if (req.executionMode && r.session.executionMode !== req.executionMode) return false;
    if (r.session.engine === 'pi' || req.engine === 'pi') {
      const bind = r.session.piBinding || r.session;
      if (req.sourceConnectionId && bind.sourceConnectionId !== req.sourceConnectionId) return false;
      if (req.model && bind.model !== req.model) return false;
      const rev = bind.sourceConnectionRevision ?? r.session.sourceConnectionRevision;
      if (!Number.isSafeInteger(rev) || rev < 1) return false;
      if (req.sourceConnectionRevision != null && rev !== req.sourceConnectionRevision) return false;
    } else if (Object.prototype.hasOwnProperty.call(req, 'model') && req.model != null && req.model !== '') {
      if (r.session.model !== req.model) return false;
    }
    return true;
  }
  M.switchExecutionBinding = async function (id, body, options) {
    const reconcileBudgetMs = Number.isFinite(options?.reconcileTimeoutMs) && options.reconcileTimeoutMs > 0 ? options.reconcileTimeoutMs : 8000;
    let r;
    try {
      r = await api.post('/api/sessions/' + enc(id) + '/switch-execution', body || {}, options);
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.code === 'LOCAL_REQUEST_CANCELLED' || options?.signal?.aborted)) {
        reconcileSwitchSession(id, { timeoutMs: reconcileBudgetMs }).catch(() => {});
        throw err;
      }
      if (err && (err.status === 0 || ['LOCAL_REQUEST_TIMEOUT', 'LOCAL_RECEIPT_UNKNOWN'].includes(err.code))) {
        const rec = await reconcileSwitchSession(id, { timeoutMs: reconcileBudgetMs });
        err.reconciled = rec.verified;
        err.session = rec.session;
      }
      throw err;
    }
    if (!isValidSwitchReceipt(r, id, body)) {
      const rec = await reconcileSwitchSession(id, { timeoutMs: reconcileBudgetMs });
      const err = new MH.ApiError(0, rec.verified
        ? '模型切换回执不完整或与请求目标不一致，已重新读取当前会话状态；请核对当前绑定后再发送'
        : '模型切换回执无效，且重新读取当前会话状态失败；当前绑定待核对，请刷新后再发送', {
        code: 'SWITCH_RECEIPT_INVALID',
        reconciled: rec.verified,
        session: rec.session,
      });
      err.reconciled = rec.verified;
      err.session = rec.session;
      throw err;
    }
    touch(id); upsertSession(r.session); emit('sessions');
    return r;
  };
  M.getSwitchExecutionStatus = function (id, options) {
    return api.get('/api/sessions/' + enc(id) + '/switch-execution', options);
  };
  M.cancelSwitchExecution = async function (id, body, options) {
    let payload = {};
    let reqOpts = options;
    if (body && typeof body === 'object' && ('clientRequestId' in body || 'operationId' in body)) {
      payload = {
        ...(body.operationId ? { operationId: body.operationId } : {}),
        ...(body.clientRequestId ? { clientRequestId: body.clientRequestId } : {}),
      };
    } else if (body && typeof body === 'object' && options === undefined) {
      reqOpts = body;
    }
    const r = await api.post('/api/sessions/' + enc(id) + '/switch-execution/cancel', payload, reqOpts);
    if (r && isCompleteSessionBinding(r.session, id)) { touch(id); upsertSession(r.session); emit('sessions'); }
    return r;
  };
  M.reconcileDelivery = function (id, query) {
    return api.get('/api/sessions/' + enc(id) + '/delivery-status' + api.qs(query || {}));
  };
  M.patchSession = async function (id, patch, options) {
    const compact = !!(options && options.compact);
    const wasWatched = compact && watched?.id === id;
    const s = await api.patch('/api/sessions/' + enc(id) + (compact ? '?compact=1' : ''), patch);
    if (compact && s && s.compact === true) {
      const cur = M.session(id);
      if (cur) {
        if (Number.isSafeInteger(s.rev) && Number.isSafeInteger(cur.rev) && s.rev < cur.rev) return cur;
        // 已读或草稿回执不含正文。跨版本时保留原基准，等待在途补丁或轮询快照补齐中间内容。
        const base = watched?.id === id ? watched.base : null;
        const skipsBody = (wasWatched || watched?.id === id) && Number.isSafeInteger(s.rev) &&
          Number.isSafeInteger(cur.rev) && s.rev > cur.rev + 1;
        if (!skipsBody) touch(id);
        const wasDraft = M.isDraftSession(cur);
        const prevUnread = !!cur.unread;
        const prevPinned = !!cur.pinned;
        if ('draft' in s) { cur.draft = s.draft; if (isPartialSession(cur)) cur._hasDraft = !!String(s.draft || '').trim(); }
        if ('unread' in s) cur.unread = s.unread;
        if ('scrollTop' in s) cur.scrollTop = s.scrollTop;
        if ('pinned' in s) cur.pinned = s.pinned;
        if ('model' in s) cur.model = s.model;
        if ('effort' in s) cur.effort = s.effort;
        if ('sourceConnectionId' in s) cur.sourceConnectionId = s.sourceConnectionId;
        if ('sourceConnectionRevision' in s) cur.sourceConnectionRevision = s.sourceConnectionRevision;
        if ('enginePrefs' in s) {
          if (s.enginePrefs && typeof s.enginePrefs === 'object') cur.enginePrefs = s.enginePrefs;
          else delete cur.enginePrefs;
        }
        if ('memberModels' in s) {
          if (s.memberModels && typeof s.memberModels === 'object' && Object.keys(s.memberModels).length) cur.memberModels = s.memberModels;
          else delete cur.memberModels;
        }
        if (!skipsBody) {
          if (typeof s.rev === 'number' && (typeof cur.rev !== 'number' || s.rev > cur.rev)) cur.rev = s.rev;
          if (s.updatedAt) cur.updatedAt = s.updatedAt;
          if (base && base !== cur && s.rev === base.rev + 1) {
            base.rev = s.rev;
            if (s.updatedAt) base.updatedAt = s.updatedAt;
            if ('model' in s) base.model = s.model;
            if ('effort' in s) base.effort = s.effort;
            if ('sourceConnectionId' in s) base.sourceConnectionId = s.sourceConnectionId;
            if ('sourceConnectionRevision' in s) base.sourceConnectionRevision = s.sourceConnectionRevision;
            if ('enginePrefs' in s) {
              if (s.enginePrefs && typeof s.enginePrefs === 'object') base.enginePrefs = s.enginePrefs;
              else delete base.enginePrefs;
            }
            if ('memberModels' in s) {
              if (s.memberModels && typeof s.memberModels === 'object' && Object.keys(s.memberModels).length) base.memberModels = s.memberModels;
              else delete base.memberModels;
            }
          }
        }
        const nowDraft = M.isDraftSession(cur);
        if (wasDraft !== nowDraft || prevUnread !== !!cur.unread || prevPinned !== !!cur.pinned) {
          emit('sessions');
        }
        return cur;
      }
    }
    touch(id);
    upsertSession(s);
    emit('sessions');
    return s;
  };
  M.deleteSession = async function (id) {
    await api.del('/api/sessions/' + enc(id));
    manualUnreadHeld.delete(id);
    acceptedFollowups.delete(id);
    waitingSubmissions.delete(id);
    const revision = ++localRev;
    removed.set(id, revision);
    M.sessions = M.sessions.filter((s) => s.id !== id);
    M.children.delete(id);
    Array.from(M.children.values()).forEach((c) => { if (c.parentSessionId === id) { removed.set(c.id, revision); M.children.delete(c.id); } });
    emit('sessions');
  };
  M.resetSession = async function (id) {
    const s = await api.post('/api/sessions/' + enc(id) + '/reset', {});
    acceptedFollowups.delete(id);
    waitingSubmissions.delete(id);
    await M.refreshSessions();
    return s;
  };
  M.forkSession = async function (sessionId, opts) {
    if (!sessionId) throw new Error('缺少会话 ID');
    const o = opts && typeof opts === 'object' ? opts : {};
    const body = {};
    if (o.messageId) body.messageId = String(o.messageId);
    if (typeof o.title === 'string' && o.title.trim()) body.title = o.title.trim();
    const res = await api.post('/api/sessions/' + enc(sessionId) + '/fork', body);
    const forked = res && res.session && res.session.id ? res.session : res;
    if (forked && forked.id) {
      touch(forked.id);
      upsertSession(forked);
      emit('sessions');
      M.kick();
    } else {
      await M.refreshSessions().catch(() => {});
    }
    return forked;
  };

  M.newRequestId = () => 'cr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);

  // 网络错误不代表后端没有入队。保留同一提交意图的 ID，直到确认结果或输入改变。
  // 同一标签页刷新后用 SHA-256 指纹找回 ID；sessionStorage 从不保存正文或附件内容。
  const submissions = new Map();
  MH.localPreviewUrls = MH.localPreviewUrls || new Set();
  const previewBlobByFile = typeof WeakMap === 'function' ? new WeakMap() : null;
  function inferPreviewMime(file) {
    const raw = file && (file.mime || (file.file && file.file.type));
    if (typeof raw === 'string' && raw) return raw;
    if (file && file.kind === 'image') {
      const name = String(file.name || '');
      if (/\.jpe?g$/i.test(name)) return 'image/jpeg';
      if (/\.webp$/i.test(name)) return 'image/webp';
      return 'image/png';
    }
    return null;
  }
  function releaseEntryBlobs(entry, keepSet) {
    if (!entry || !entry.blobUrls) return;
    for (const url of Array.from(entry.blobUrls)) {
      if (keepSet && keepSet.has(url)) continue;
      entry.blobUrls.delete(url);
      MH.localPreviewUrls.delete(url);
      try { if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url); } catch (_) {}
    }
  }
  function steerKey(sessionId, memberId) {
    return 'steer:' + sessionId + (memberId ? ':' + encodeURIComponent(memberId) : '');
  }
  function previewEntries(sessionId) {
    return [...submissions.values()].filter(entry => entry.preview && entry.previewSessionId === sessionId);
  }
  M.submissionInFlight = sessionId => previewEntries(sessionId).some(entry => entry.pendingOnly || entry.promise) ||
    ['send', 'steer'].some(kind => submissions.get(kind + ':' + sessionId)?.promise);
  const waitingSubmissions = new Map();
  const acceptedFollowups = new Map();
  M.setWaitingSubmissions = (sessionId, entries) => {
    if (!sessionId) return;
    if (entries?.length) waitingSubmissions.set(sessionId, entries.map(row => ({
      id: 'waiting:' + row.id, role: 'user', text: row.text || '', createdAt: row.createdAt,
      attachments: (row.files || []).map(f => ({ id: f.id, name: f.name, kind: f.kind, mime: f.mime })), submissionPending: true
    })));
    else if (!waitingSubmissions.delete(sessionId)) return;
    emit('tasks', { urgent: true });
  };
  const previewFiles = (files, entry) => {
    const activeBlobs = new Set();
    const mapped = (files || []).map(file => {
      if (typeof file === 'string') return { id: file, name: '附件', kind: 'file' };
      const id = file.id || null;
      const kind = file.kind || 'file';
      const mime = inferPreviewMime(file);
      let preview = typeof file.preview === 'string' ? file.preview : undefined;
      if (!preview && kind === 'image' && typeof id === 'string' && /^a_[a-f0-9]{16}$/.test(id)) {
        preview = '/api/files/' + id;
      } else if (!preview && kind === 'image' && file.file && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        let blobUrl = previewBlobByFile ? previewBlobByFile.get(file.file) : null;
        if (!blobUrl || !MH.localPreviewUrls.has(blobUrl)) {
          try {
            blobUrl = URL.createObjectURL(file.file);
            if (previewBlobByFile && typeof file.file === 'object') previewBlobByFile.set(file.file, blobUrl);
          } catch (_) { blobUrl = null; }
        }
        if (blobUrl) {
          MH.localPreviewUrls.add(blobUrl);
          if (entry) {
            entry.blobUrls = entry.blobUrls || new Set();
            entry.blobUrls.add(blobUrl);
          }
          activeBlobs.add(blobUrl);
          preview = blobUrl;
        }
      }
      return {
        id,
        key: file.key || id || null,
        name: file.name || '附件',
        kind,
        mime,
        bytes: file.bytes || file.size || 0,
        ...(preview ? { preview } : {})
      };
    });
    if (entry) releaseEntryBlobs(entry, activeBlobs);
    return mapped;
  };
  function isDefiniteRejection(err) {
    if (typeof MH.isDefiniteRejection === 'function') return MH.isDefiniteRejection(err);
    if (!err || typeof err !== 'object') return false;
    const body = err.body && typeof err.body === 'object' ? err.body : null;
    const code = err.code || (body && (body.errorCode || body.code)) || '';
    if (code === 'STEER_DELIVERY_UNKNOWN') return false;
    if (err.receiptUnknown === true || (body && body.receiptUnknown === true)) return false;
    if (err.deliveryState === 'accepted' || err.deliveryState === 'unknown'
      || (body && (body.deliveryState === 'accepted' || body.deliveryState === 'unknown'))) return false;
    if (err.receiptUnknown === false || (body && body.receiptUnknown === false)) return true;
    if (err.accepted === false || (body && body.accepted === false)) return true;
    if (err.taskCreated === false || (body && body.taskCreated === false)) return true;
    if (err.nativeAccepted === false || (body && body.nativeAccepted === false)) return true;
    if (err.deliveryState === 'rejected' || (body && body.deliveryState === 'rejected')) return true;
    if (code === 'MODEL_DISCOVERY_CLEANUP_REQUIRED' || code === 'MODEL_DISCOVERY_CLEANUP_FAILED') return true;
    if (Number.isInteger(err.status) && err.status >= 400 && err.status < 500 && err.name !== 'AbortError') return true;
    return false;
  }
  // Text and File objects stay in memory; the replay record only identifies
  // the request, its content fingerprint and (for a follow-up) its native turn.
  M.beginSubmissionPreview = function (sessionId, input, kind = 'send') {
    if (!['send', 'steer'].includes(kind)) return null;
    const key = kind === 'steer' ? steerKey(sessionId, input.memberId) : kind + ':' + sessionId;
    const rawFiles = input.attachments || [];
    const signature = JSON.stringify([String(input.text || '').trim(), rawFiles.map(f => typeof f === 'string' ? f : (f.key || f.id || f.name)), input.expectedTurnId || null]);
    let entry = submissions.get(key);
    if (!entry || entry.previewSignature !== signature) {
      if (entry) releaseEntryBlobs(entry);
      entry = { signature: null, pendingOnly: true, id: M.newRequestId(), promise: null, blobUrls: new Set() };
      submissions.set(key, entry);
    }
    const files = previewFiles(rawFiles, entry);
    entry.previewSessionId = sessionId;
    entry.previewSignature = signature;
    entry.preview = { id: 'pending:' + entry.id, role: 'user', text: String(input.text || '').trim(), attachments: files,
      createdAt: entry.preview?.createdAt || new Date().toISOString(), submissionPending: true };
    if (typeof MH.clearTyping === 'function') MH.clearTyping();
    emit('tasks', { urgent: true });
    return entry.preview.id;
  };
  M.failSubmissionPreview = function (sessionId, id, error, dispatched) {
    const found = [...submissions.entries()].find(([, e]) => e.previewSessionId === sessionId && e.preview?.id === id);
    const [key, entry] = found || [];
    if (!entry?.preview || entry.preview.id !== id) { emit('tasks', { urgent: true }); return; }
    const definiteRejected = isDefiniteRejection(error);
    const unknown = dispatched && !definiteRejected && (
      error?.status === 0
      || error?.status >= 500
      || error?.name === 'AbortError'
      || error?.receiptUnknown === true
      || error?.body?.receiptUnknown === true
      || error?.deliveryState === 'unknown'
      || error?.body?.deliveryState === 'unknown'
      || error?.code === 'STEER_DELIVERY_UNKNOWN'
      || error?.body?.code === 'STEER_DELIVERY_UNKNOWN'
    );
    if (unknown) {
      entry.preview.submissionPending = false;
      entry.preview.submissionError = '发送结果待核对，请查看原任务后重试';
      scheduleSubmissionReconcile(sessionId);
    } else {
      releaseEntryBlobs(entry);
      delete entry.preview;
      if (entry.pendingOnly || definiteRejected) {
        if (submissions.get(key) === entry) submissions.delete(key);
        if (definiteRejected) clearSubmissionRecord(key, entry.id);
      }
    }
    emit('tasks', { urgent: true });
  };
  const submissionReconcileTimers = new Map();
  async function reconcilePendingSubmissions(sessionId, opts) {
    if (!sessionId || !M.online) return { checked: false, found: false };
    const entries = [...submissions.entries()].filter(([, e]) =>
      e && !e.promise && e.preview && e.preview.submissionError && e.previewSessionId === sessionId
    );
    if (!entries.length) return { checked: false, found: false };
    let foundAny = false;
    let notDeliveredCount = 0;
    let canReplayAll = true;
    for (const [key, entry] of entries) {
      if (typeof M.reconcileDelivery === 'function' && entry.id) {
        try {
          const r = await M.reconcileDelivery(sessionId, { clientRequestId: entry.id });
          if (r && r.found === true) {
            clearMatchedSubmissionEntry(key, entry, sessionId);
            foundAny = true;
            continue;
          }
          if (r && r.found === false) {
            notDeliveredCount++;
            if (r.canReplaySafely === false) canReplayAll = false;
            if (opts && opts.userInitiated && r.canReplaySafely !== false) {
              // User explicitly checked and server confirms not delivered:
              // remove the ghost bubble while keeping entry.id for safe idempotent replay.
              releaseEntryBlobs(entry);
              delete entry.preview;
            }
            continue;
          }
        } catch (_) {}
      }
    }
    if (foundAny) {
      emit('tasks', { urgent: true });
      if (typeof M.hydrateSession === 'function') M.hydrateSession(sessionId, { force: true }).catch(() => {});
      if (typeof M.refreshTasks === 'function') M.refreshTasks().catch(() => {});
      return { checked: true, found: true };
    }
    if (opts && opts.userInitiated) {
      if (notDeliveredCount > 0) emit('tasks', { urgent: true });
      if (typeof M.hydrateSession === 'function') M.hydrateSession(sessionId, { force: true }).catch(() => {});
      if (typeof M.refreshTasks === 'function') M.refreshTasks().catch(() => {});
      return { checked: true, found: false, notDelivered: notDeliveredCount > 0, canReplaySafely: canReplayAll };
    }
    return { checked: true, found: false, notDelivered: notDeliveredCount > 0 };
  }
  M.reconcilePendingSubmissions = reconcilePendingSubmissions;
  function scheduleSubmissionReconcile(sessionId, attempt = 0) {
    if (!sessionId || typeof setTimeout !== 'function' || submissionReconcileTimers.has(sessionId)) return;
    const delays = [1800, 4500, 9000];
    if (attempt >= delays.length) return;
    const timer = setTimeout(() => {
      submissionReconcileTimers.delete(sessionId);
      const stillPending = previewEntries(sessionId).some((e) => e.preview && e.preview.submissionError);
      if (!stillPending || !M.online) return;
      reconcilePendingSubmissions(sessionId).then((res) => {
        if (!res?.found && previewEntries(sessionId).some((e) => e.preview && e.preview.submissionError)) {
          scheduleSubmissionReconcile(sessionId, attempt + 1);
        }
      }).catch(() => {});
    }, delays[attempt]);
    submissionReconcileTimers.set(sessionId, timer);
  }
  function clearMatchedSubmissionEntry(key, entry, sessionId) {
    releaseEntryBlobs(entry);
    delete entry.preview;
    if (!entry.promise && submissions.get(key) === entry) {
      submissions.delete(key);
      clearSubmissionRecord(key, entry.id);
    }
    emit('compose:submission-reconciled', { sessionId, requestId: entry.id });
  }
  function reconcileSubmissionPreviews(session) {
    if (!session || !session.id || !submissions.size) return false;
    const msgs = Array.isArray(session.messages) ? session.messages : [];
    if (!msgs.length) return false;
    let userIds = null;
    let reconciled = false;
    for (const [key, entry] of Array.from(submissions.entries())) {
      if (!entry || entry.promise || !entry.preview || !entry.preview.submissionError || entry.previewSessionId !== session.id) continue;
      if (!userIds) {
        userIds = new Set();
        for (let i = 0; i < msgs.length; i++) {
          const m = msgs[i];
          if (!m || m.role !== 'user') continue;
          if (m.clientRequestId) userIds.add(m.clientRequestId);
          if (m.steerRequestId) userIds.add(m.steerRequestId);
        }
      }
      if (userIds.has(entry.id)) {
        clearMatchedSubmissionEntry(key, entry, session.id);
        reconciled = true;
      }
    }
    if (reconciled) emit('tasks', { urgent: true });
    return reconciled;
  }
  function reconcileSubmissionPreviewsFromTasks() {
    if (!submissions.size || !Array.isArray(M.tasks) || !M.tasks.length) return false;
    let taskReqIds = null;
    let reconciled = false;
    for (const [key, entry] of Array.from(submissions.entries())) {
      if (!entry || entry.promise || !entry.preview || !entry.preview.submissionError) continue;
      if (!taskReqIds) {
        taskReqIds = new Set();
        for (let i = 0; i < M.tasks.length; i++) {
          const t = M.tasks[i];
          if (!t) continue;
          if (t.input?.clientRequestId) taskReqIds.add(t.input.clientRequestId);
          if (t.groupTurn?.parentClientRequestId) taskReqIds.add(t.groupTurn.parentClientRequestId);
        }
      }
      if (taskReqIds.has(entry.id)) {
        clearMatchedSubmissionEntry(key, entry, entry.previewSessionId);
        reconciled = true;
      }
    }
    return reconciled;
  }
  M.pendingQueuePreview = function (session, tasks) {
    const entry = submissions.get('send:' + session.id);
    if (!entry?.preview || entry.preview.submissionError) return null;
    if (tasks.some(t => t.input?.clientRequestId === entry.id || t.groupTurn?.parentClientRequestId === entry.id)) return null;
    const user = session.messages?.find(m => m.role === 'user' && m.clientRequestId === entry.id);
    if (!user) return entry.preview;
    if (!user.groupFirstTaskId || !Object.keys(session.groupLanes || {}).length || tasks.some(t => t.id === user.groupFirstTaskId)) return null;
    // The parent delta can precede both the task list and HTTP acknowledgement.
    // Keep the same row until a real lane starts or the queue owns its display.
    const mirrors = session.messages.filter(m => m.role === 'agent' && m.groupTurn?.triggerUserMessageId === user.id);
    if (mirrors.some(m => m.laneMessageId || m.startedAt || m.text || m.status !== 'streaming' ||
        m.deliveryState && m.deliveryState !== 'queued')) return null;
    return { ...entry.preview, acceptedUserId: user.id, mirrorIds: mirrors.map(m => m.id) };
  };
  M.pendingUserMessages = function (session, messages) {
    const actual = messages || session.messages || [], out = [];
    const ti = ensureTasksIdx();
    const previews = previewEntries(session.id);
    const accepted = acceptedFollowups.get(session.id);
    const waiting = waitingSubmissions.get(session.id);
    const canShow = t => !t.input?.handoff && !t.resumedBy && t.status !== 'cancelled' && t.status !== 'interrupted'
      && (t.status !== 'completed' || t._submissionPreview) && (!t.groupTurn || t._submissionPreview);
    // Settled tasks can still acknowledge an optimistic row. Only discard
    // them early when no such row needs to be matched to a request id.
    const tasks = (ti.bySession.get(session.id) || []).filter(t => !t.workflowId && (previews.length || canShow(t)));
    for (const laneId of Object.values(session.groupLanes || {})) {
      if (laneId !== session.id) tasks.push(...(ti.bySession.get(laneId) || []).filter(t => !t.workflowId && t._submissionPreview));
    }
    if (!accepted && !previews.length && !tasks.length) return waiting?.slice() || out;
    const represented = new Set(), userClientIds = new Set(), userSteerIds = new Set();
    for (let i = 0; i < actual.length; i++) {
      const m = actual[i];
      if (!m) continue;
      if (m.role === 'agent') {
        if (m.taskId) represented.add(m.taskId);
      } else if (m.role === 'user') {
        if (m.taskId) represented.add(m.taskId);
        if (m.clientRequestId) userClientIds.add(m.clientRequestId);
        if (m.steerRequestId) userSteerIds.add(m.steerRequestId);
      }
    }
    if (accepted) {
      for (const [requestId, message] of accepted) {
        if (userSteerIds.has(requestId)) accepted.delete(requestId);
        else out.push(message);
      }
      if (!accepted.size) acceptedFollowups.delete(session.id);
    }
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      if (userClientIds.has(task.groupTurn?.parentClientRequestId || task.input?.clientRequestId)) represented.add(task.id);
    }
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      if (represented.has(task.id) || !canShow(task)) continue;
      const preview = task._submissionPreview, input = task.input || {}, ids = input.attachments || [];
      if (!String(input.text || '').trim() && !ids.length) continue;
      const meta = task._submissionPreview?.attachments || (session.draftAttachments || []);
      out.push({ id: 'task-user:' + task.id, role: 'user', text: preview?.text ?? input.text ?? '', createdAt: task.createdAt,
        taskId: task.id, queueReason: task.queueReason || null, executionPhase: task.executionPhase || null,
        engine: task.engine || input.engine || session.engine || null,
        waitingForTurn: task.status === 'queued', attachments: preview?.attachments || ids.map(id => {
          const found = meta.find(f => f.id === id);
          if (!found) return { id, name: '附件', kind: 'file' };
          if (found.kind === 'image' && !found.preview && /^a_[a-f0-9]{16}$/.test(id)) {
            return { ...found, mime: inferPreviewMime(found), preview: '/api/files/' + id };
          }
          return found;
        }),
        ...(task.status === 'failed' ? { submissionError: task.error || '发送失败，请在当前对话中查看或重试' } : {}) });
    }
    for (const entry of previews) {
      if (!userClientIds.has(entry.id) && !userSteerIds.has(entry.id) &&
          !tasks.some(t => (t.input?.clientRequestId === entry.id || t.groupTurn?.parentClientRequestId === entry.id) &&
            (!t.groupTurn || t._submissionPreview))) out.push(entry.preview);
    }
    return waiting?.length ? out.concat(waiting) : out;
  };
  const SUBMISSION_STORAGE = 'mh-v05-pending-submissions-v1';
  let persistenceWarningShown = false;
  M.submissionPersistence = null;
  function noteMemoryOnly() {
    M.submissionPersistence = false;
    if (!persistenceWarningShown && MH.toast) {
      persistenceWarningShown = true;
      MH.toast('浏览器无法保存提交记录；如果发送结果不明，请先查看任务，再刷新或重试', { icon: 'info' });
    }
  }
  function readSubmissionRecords() {
    try {
      const storage = window.sessionStorage;
      if (!storage) return null;
      const parsed = JSON.parse(storage.getItem(SUBMISSION_STORAGE) || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) { return null; }
  }
  function writeSubmissionRecord(key, entry) {
    try {
      const records = readSubmissionRecords();
      if (!records) { noteMemoryOnly(); return; }
      records[key] = { id: entry.id, fingerprint: entry.fingerprint, ...(entry.nativeTurn ? { nativeTurn: entry.nativeTurn } : {}) };
      window.sessionStorage.setItem(SUBMISSION_STORAGE, JSON.stringify(records));
      M.submissionPersistence = true;
    } catch (e) { noteMemoryOnly(); }
  }
  function clearSubmissionRecord(key, id) {
    try {
      const records = readSubmissionRecords();
      if (!records || !records[key] || (id && records[key].id !== id)) return;
      delete records[key];
      window.sessionStorage.setItem(SUBMISSION_STORAGE, JSON.stringify(records));
    } catch (e) { noteMemoryOnly(); }
  }
  async function restoreSubmissionRecord(key, entry, retryId) {
    try {
      if (!window.crypto || !window.crypto.subtle || typeof TextEncoder !== 'function') { noteMemoryOnly(); return; }
      entry.fingerprint = await submissionFingerprint(entry.signature);
      if (submissions.get(key) !== entry) return;
      const records = readSubmissionRecords();
      const saved = records && records[key];
      if (!retryId && saved && saved.fingerprint === entry.fingerprint && typeof saved.id === 'string' && saved.id) entry.id = saved.id;
      writeSubmissionRecord(key, entry);
    } catch (e) { noteMemoryOnly(); }
  }
  function submissionSignature(input) {
    return JSON.stringify(input, (key, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.keys(value).sort().reduce((out, k) => { out[k] = value[k]; return out; }, Object.create(null));
    });
  }
  async function submissionFingerprint(signature) {
    const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature));
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  }
  async function matchesPendingRecord(key, body, record) {
    if (!record?.id) return false;
    const signature = submissionSignature(body);
    if (submissions.get(key)?.signature === signature && submissions.get(key).id === record.id) return true;
    return !!(record.fingerprint && window.crypto?.subtle && typeof TextEncoder === 'function' &&
      record.fingerprint === await submissionFingerprint(signature));
  }
  M.pendingSendReplay = async function (sessionId, body) {
    const key = 'send:' + sessionId;
    return matchesPendingRecord(key, body, readSubmissionRecords()?.[key] || submissions.get(key));
  };
  M.pendingSteerReplay = async function (sessionId, input) {
    const key = steerKey(sessionId, input.memberId);
    const record = readSubmissionRecords()?.[key] || submissions.get(key);
    const target = record?.nativeTurn;
    if (!target?.expectedTurnId) return null;
    const body = {
      text: input.text, ...target,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.references?.length ? { references: input.references } : {}),
      ...(input.sshHostIds?.length ? { sshHostIds: input.sshHostIds } : {}),
      ...(input.collaborationMode ? { collaborationMode: input.collaborationMode } : {}),
      ...(input.literalBody === true ? { literalBody: true } : {}),
    };
    return await matchesPendingRecord(key, body, record) ? { ...target, id: record.id } : null;
  };
  function postSubmission(kind, sessionId, path, input, options) {
    const body = Object.assign({}, input);
    const key = kind === 'steer' ? steerKey(sessionId, body.memberId) : kind + ':' + sessionId;
    if (typeof body.clientRequestId === 'string' && body.clientRequestId) {
      submissions.delete(key);
      clearSubmissionRecord(key);
      return Promise.resolve().then(() => api.post(path, body, options?.requestOptions)).then(result => {
        options?.validateResult?.(result);
        return result;
      });
    }
    delete body.clientRequestId;
    const signature = submissionSignature(options?.identity || body);
    const tracker = options?.submissionTracker;
    const previous = tracker?.previous;
    const retryId = previous?.key === key && previous.signature === signature ? previous.id : null;
    if (tracker?.replayOnlyNotice && !retryId) {
      return Promise.reject(Object.assign(new Error(tracker.replayOnlyNotice), { deliveryState: 'rejected' }));
    }
    let entry = submissions.get(key);
    if (entry?.pendingOnly) { entry.signature = signature; entry.pendingOnly = false; }
    else if (!entry || entry.signature !== signature || (retryId && entry.id !== retryId)) {
      entry = { signature, id: M.newRequestId(), promise: null, ...(['send', 'steer'].includes(kind) && entry?.preview ? { preview: entry.preview, previewSignature: entry.previewSignature, previewSessionId: sessionId } : {}) };
      submissions.set(key, entry);
    }
    if (entry.promise) {
      if (tracker) tracker.current = entry.receipt;
      return entry.promise;
    }
    if (kind === 'steer') entry.nativeTurn = {
      expectedTurnId: body.expectedTurnId,
      ...(body.memberId !== undefined ? { memberId: body.memberId } : {}),
      ...(body.laneSessionId ? { laneSessionId: body.laneSessionId } : {}),
      ...(body.expectedTaskId ? { expectedTaskId: body.expectedTaskId } : {})
    };
    if (retryId) entry.id = retryId;
    entry.receipt = { key, signature, id: entry.id };
    if (tracker) tracker.current = entry.receipt;
    const clear = () => {
      if (submissions.get(key) === entry) submissions.delete(key);
      clearSubmissionRecord(key, entry.id);
    };
    entry.promise = Promise.resolve().then(async () => {
      await restoreSubmissionRecord(key, entry, retryId);
      entry.receipt.id = entry.id;
      body.clientRequestId = entry.id;
      options?.onRequestId?.(entry.id);
      return api.post(path, body, options?.requestOptions);
    }).then((result) => {
      options?.validateResult?.(result);
      clear();
      return result;
    }).catch((err) => {
      const explicitRejected = isDefiniteRejection(err);
      // 4xx 或后端已明确判定未受理/未投递(rejected / accepted:false / receiptUnknown:false) 是确定拒绝；断线、取消接收、未知和已受理待落盘保留原 clientRequestId 以便幂等重试。
      if (explicitRejected || !(err && (err.status === 0 || err.status >= 500 || err.name === 'AbortError' || err.receiptUnknown === true || err.body?.receiptUnknown === true || err.code === 'STEER_DELIVERY_UNKNOWN' || err.body?.code === 'STEER_DELIVERY_UNKNOWN'))) {
        releaseEntryBlobs(entry);
        clear();
      }
      throw err;
    }).finally(() => { entry.promise = null; });
    return entry.promise;
  }

  function invalidSubmissionReceipt(kind) {
    return Object.assign(new Error('未收到有效的' + (kind === 'workflow' ? '工作流' : '任务') + '回执，结果待核对；草稿和附件已保留，请先查看原任务，原样重试会沿用同一请求编号'),
      { status: 0, code: 'SUBMISSION_ACK_UNKNOWN', deliveryState: 'unknown' });
  }
  function validateSubmissionReceipt(value, sessionId, kind) {
    const record = kind === 'workflow' ? value : value?.task;
    if (!record || typeof record.id !== 'string' || !record.id.trim() || record.sessionId !== sessionId) throw invalidSubmissionReceipt(kind);
  }

  /** 派发任务（异步队列）。返回 task */
  M.send = async function (sessionId, input, options) {
    const body = Object.assign({}, input);
    const { previewId: suppliedPreview, submissionTracker, ...requestOptions } = options || {};
    let entry = submissions.get('send:' + sessionId);
    const previewId = suppliedPreview && entry?.preview?.id === suppliedPreview ? suppliedPreview : M.beginSubmissionPreview(sessionId, {
      text: body.text, attachments: (body.attachments || []).map(id => M.session(sessionId)?.draftAttachments?.find(file => file.id === id) || id) });
    entry = submissions.get('send:' + sessionId);
    const preview = entry?.preview;
    let r;
    try { r = await postSubmission('send', sessionId, '/api/sessions/' + enc(sessionId) + '/tasks', body,
      { requestOptions, submissionTracker, validateResult: value => validateSubmissionReceipt(value, sessionId, 'send') }); }
    catch (error) { M.failSubmissionPreview(sessionId, previewId, error, true); throw error; }
    if (r && r.task) {
      if (preview) r.task._submissionPreview = preview;
      const s = M.session(sessionId);
      if (s && !body.keepDraft) {
        const sentIds = Array.isArray(body.attachments)
          ? body.attachments.concat(Array.isArray(body.references) ? body.references : [])
          : (s.draftAttachments || []).map((a) => a.id);
        if (sentIds.length) {
          noteClearedDraftAttachments(sessionId, sentIds);
          touch(sessionId);
        }
      }
      touchTask(r.task.id);
      const existing = M.tasks.find((t) => t.id === r.task.id);
      if (!existing) M.tasks.push(r.task);
      else if (preview) existing._submissionPreview = preview;
      emit('tasks');
    }
    M.kick();
    return r && r.task;
  };
  /** 停止：0ms 乐观更新停止中状态以即时响应点击，避免多次重复点击；带精确任务作用域防误停后续插队消息；后端确认失败时回滚并提示 */
  const stoppingSessions = new Map();
  // 乐观更新会把 running/streaming 改成 stopping，重按时只要没有新执行就复用原请求。
  // 新一轮可以先于上一轮 HTTP 回执到达，按钮和实际发送必须使用同一判断。
  function pendingStop(sessionId, laneSessionId, requestedIds) {
    const flight = stoppingSessions.get(laneSessionId || sessionId);
    if (!flight || flight.sessionId !== sessionId) return null;
    if (requestedIds && requestedIds.size) {
      return requestedIds.size === flight.taskIds.size && [...requestedIds].every(id => flight.taskIds.has(id)) ? flight : null;
    }
    const s = M.session(sessionId);
    if (!s) return flight;
    const newMessage = (s.messages || []).some(m => m && m.role === 'agent' && m.status === 'streaming' &&
      (!laneSessionId || m.laneSessionId === laneSessionId) &&
      !(m.taskId ? flight.taskIds.has(m.taskId) : flight.messageIds.has(m.id || m)));
    if (newMessage) return null;
    const newTask = M.tasks.some(t => t && (t.status === 'running' || t.status === 'starting') &&
      flight.scopeSessionIds.has(t.sessionId) && !flight.taskIds.has(t.id));
    return newTask ? null : flight;
  }
  M.stoppingInFlight = (sessionId, laneSessionId) => !!pendingStop(sessionId, laneSessionId);
  M.stop = (sessionId, opts) => {
    if (!sessionId) return Promise.resolve(null);
    opts = opts && typeof opts === 'object' ? opts : {};
    const laneSessionId = typeof opts.laneSessionId === 'string' && opts.laneSessionId ? opts.laneSessionId : null;
    const explicitTaskId = typeof opts.taskId === 'string' && opts.taskId ? opts.taskId : null;
    const flightKey = laneSessionId || sessionId;
    const s = M.session(sessionId);
    const prevStopState = s ? s.stopState : null;
    const targetMsgs = [];
    const targetTaskIds = new Set();
    if (explicitTaskId) targetTaskIds.add(explicitTaskId);
    if (!explicitTaskId && Array.isArray(opts.expectedTaskIds)) {
      opts.expectedTaskIds.forEach((tid) => { if (typeof tid === 'string' && tid) targetTaskIds.add(tid); });
    }
    const prior = pendingStop(sessionId, laneSessionId, targetTaskIds);
    if (prior) return prior.req;
    const scoped = targetTaskIds.size > 0;
    const changedTasks = [];
    const laneIds = s && s.groupLanes && typeof s.groupLanes === 'object' ? Object.values(s.groupLanes).filter(Boolean) : [];
    const managedChildIds = new Set(
      s ? Object.values(s.managedInvocations || {}).flatMap(inv => (inv && inv.children || []).map(c => c && c.sessionId)).filter(Boolean) : []
    );
    const scopeSessionIds = laneSessionId
      ? new Set([laneSessionId])
      : new Set([sessionId].concat(laneIds).concat(Array.from(managedChildIds)).filter(Boolean));
    if (s && s.stopState !== 'unconfirmed') {
      (s.messages || []).forEach((m) => {
        if (!m || m.role !== 'agent' || m.status !== 'streaming') return;
        if (laneSessionId && m.laneSessionId !== laneSessionId && (!explicitTaskId || m.taskId !== explicitTaskId)) return;
        if (scoped && !targetTaskIds.has(m.taskId)) return;
        targetMsgs.push({ msg: m, taskId: m.taskId });
        if (m.taskId) targetTaskIds.add(m.taskId);
      });
      targetMsgs.forEach(({ msg }) => { msg.status = 'stopping'; });
      let remaining = (s.messages || []).some((m) => m && m.role === 'agent' && m.status === 'streaming');
      for (const t of M.tasks) {
        if (!t || !scopeSessionIds.has(t.sessionId)) continue;
        if (t.status === 'running' || t.status === 'starting') {
          if (scoped && !targetTaskIds.has(t.id)) { remaining = true; continue; }
          if (t.id) targetTaskIds.add(t.id);
          changedTasks.push({ task: t, prev: t.status, stopRequested: t.stopRequested });
          t.status = 'stopping'; t.stopRequested = true;
        } else if (!laneSessionId && !scoped && t.status === 'queued' && (managedChildIds.has(t.sessionId) || (t.sessionId !== sessionId && t.groupTurn && t.groupTurn.kind === 'handoff'))) {
          // 取消托管子代理与自动接力排队，绝不误取消群聊里用户插队/后续发送的消息
          changedTasks.push({ task: t, prev: t.status });
          t.status = 'cancelled';
        }
      }
      if (!remaining) s.stopState = 'stopping';
      if (changedTasks.length) localTaskRev++;
    }
    const body = {};
    if (laneSessionId) body.laneSessionId = laneSessionId;
    if (explicitTaskId) body.expectedTaskId = explicitTaskId;
    else if (targetTaskIds.size) body.expectedTaskIds = Array.from(targetTaskIds);
    const req = api.post('/api/sessions/' + enc(sessionId) + '/stop', body, { timeoutMs: 15000 }).then((r) => {
      if (r && r.confirmed === false && r.error) { const err = new Error('没能确认已停止：' + r.error); err.unconfirmed = true; throw err; }
      return r;
    }).catch((err) => {
      if (err.code === 'LOCAL_REQUEST_TIMEOUT') err.message = '等待停止回执超时，正在核对任务状态';
      if (s && !err.unconfirmed && M.session(sessionId) === s && stoppingSessions.get(flightKey)?.req === req) {
        const stillCurrent = pendingStop(sessionId, laneSessionId)?.req === req;
        stoppingSessions.delete(flightKey);
        if (stillCurrent && s.stopState === 'stopping' && prevStopState !== 'stopping') s.stopState = prevStopState;
        targetMsgs.forEach(({ msg, taskId }) => { if (msg.status === 'stopping' && msg.taskId === taskId) msg.status = 'streaming'; });
        for (const { task, prev, stopRequested } of changedTasks) {
          if (task.status !== (prev === 'queued' ? 'cancelled' : 'stopping')) continue;
          task.status = prev;
          if (prev !== 'queued') {
            if (stopRequested === undefined) delete task.stopRequested;
            else task.stopRequested = stopRequested;
          }
        }
        if (changedTasks.length) localTaskRev++;
        emit('session', s);
        emit('tasks');
      }
      throw err;
    }).finally(() => {
      if (stoppingSessions.get(flightKey)?.req === req) stoppingSessions.delete(flightKey);
      M.kick();
    });
    stoppingSessions.set(flightKey, {
      req, sessionId, scopeSessionIds, taskIds: targetTaskIds, messageIds: new Set(targetMsgs.map(({ msg }) => msg.id || msg)),
    });
    if (s && s.stopState !== 'unconfirmed') {
      emit('session', s);
      emit('tasks');
    }
    return req;
  };
  /** 「结束待核对」的出口：用户确认上一轮已经结束。带上页面看到的最后一条回复，
      页面过期（另一个窗口已经处理、对话已经往后走）时后端拒绝，不会误解除别的回合 */
  M.confirmExecutionEnded = function (sessionId) {
    const s = M.session(sessionId), last = s ? M.lastAgent(s) : null;
    return api.post('/api/sessions/' + enc(sessionId) + '/execution-ended', last && last.id ? { expectedAgentMessageId: last.id } : {}).finally(M.kick);
  };
  /** 这段对话和它的并行成员里，哪些停在「结束待核对」 */
  M.unconfirmedSessions = function (s) {
    if (!s) return [];
    return [s].concat(s.parentSessionId ? [] : M.childrenOf(s.id)).filter((x) => x && x.stopState === 'unconfirmed');
  };
  /** 排队原因指向一段「结束待核对」的对话时，这个占用不会自己消失，要用户去那段对话确认。
      返回 { sid, own 是否就是自己这段对话, title, text }，不是这种情况返回 null */
  M.unconfirmedBlock = function (reason, ownSessionId) {
    const sid = reason && typeof reason === 'object' && typeof reason.unconfirmedSessionId === 'string' ? reason.unconfirmedSessionId : '';
    if (!sid) return null;
    const holder = M.session(sid), own = sid === ownSessionId;
    const title = holder && holder.title ? String(holder.title) : '';
    return { sid, own, title, text: own ? '上一轮结束待核对，确认已结束后才会发送' : '等「' + (title || '另一段对话') + '」确认上一轮已结束，不会自动解除' };
  };
  M.cancelTask = (taskId) => {
    const t = M.task(taskId);
    if (t && (t.status === 'queued' || t.status === 'running')) {
      t.status = t.status === 'queued' ? 'cancelled' : 'stopping';
      if (t.status === 'stopping') t.stopRequested = true;
      touchTask(taskId);
      emit('tasks');
    }
    return api.post('/api/tasks/' + enc(taskId) + '/cancel', {}).finally(M.kick);
  };
  /** 发送队列（输入框上方）：本地先更新再让后端确认，失败时 kick 拉回真实状态 */
  const mergeTasks = (list) => { (list || []).forEach((t) => { const i = M.tasks.findIndex((x) => x.id === t.id); if (i >= 0) M.tasks[i] = Object.assign({}, t, M.tasks[i]._submissionPreview ? { _submissionPreview: M.tasks[i]._submissionPreview } : {}); else M.tasks.push(t); touchTask(t.id); }); emit('tasks'); };
  // 输入框核验 /recall 成功后才发出此事件；随后的刷新必须读取撤回后的队列。
  if (MH.on) MH.on('compose:queued-recalled', data => {
    const task = M.task(data?.taskId);
    if (task?.status !== 'queued' || !M.queueScopeIds(data.sessionId).has(task.sessionId)) return;
    mergeTasks([{...task, status: 'cancelled', queueReason: null}]);
  });
  const cmpQueueRank = (a, b) => String(a.queueRank || a.createdAt).localeCompare(String(b.createdAt)) || String(a.createdAt).localeCompare(String(b.createdAt));
  M.queueOf = (sid) => {
    const ids = M.queueScopeIds ? M.queueScopeIds(sid) : new Set([sid]);
    const bySession = ensureTasksIdx().bySession;
    const out = [];
    for (const id of ids) {
      const bucket = bySession.get(id);
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const t = bucket[i];
        if (t && t.status === 'queued' && !t.workflowId) out.push(t);
      }
    }
    if (out.length > 1) out.sort(cmpQueueRank);
    return out;
  };
  M.composerQueueState = function (session) {
    if (!session) return { list: [], sessionTasks: [], hasActiveTurn: false, showTray: false, queuedTaskIds: new Set() };
    const scope = M.queueScopeIds(session.id);
    const ti = ensureTasksIdx();
    const sessionTasks = [], list = [];
    let hasRunningScopeTask = false, nonEmptyBuckets = 0;
    for (const id of scope) {
      const bucket = ti.bySession.get(id);
      if (!bucket || !bucket.length) continue;
      nonEmptyBuckets++;
      for (let i = 0; i < bucket.length; i++) {
        const t = bucket[i];
        if (!t) continue;
        sessionTasks.push(t);
        if (t.status === 'queued' && !t.workflowId) list.push(t);
        else if (t.status === 'running' || t.status === 'stopping' || t.status === 'preparing') hasRunningScopeTask = true;
      }
    }
    if (nonEmptyBuckets > 1) {
      const pos = ti.posById;
      sessionTasks.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
    }
    if (list.length > 1) list.sort(cmpQueueRank);
    const queuedTaskIds = new Set();
    for (let i = 0; i < list.length; i++) queuedTaskIds.add(list[i].id);
    let laneBusy = false;
    for (const lid of scope) {
      if (lid === session.id) continue;
      const ls = (M.children && M.children.get(lid)) || M.session(lid);
      if (ls && (ls.busy || ls.stopState === 'unconfirmed' || ls.stopState === 'stopping')) { laneBusy = true; break; }
    }
    let hasStreamingMsg = false;
    if (!session.busy && session.stopState !== 'unconfirmed' && session.stopState !== 'stopping' && !laneBusy && !hasRunningScopeTask && Array.isArray(session.messages)) {
      for (let i = session.messages.length - 1; i >= 0; i--) {
        const m = session.messages[i];
        if (m && m.role === 'agent' && (m.status === 'streaming' || m.status === 'stopping') && (!m.taskId || !queuedTaskIds.has(m.taskId))) {
          hasStreamingMsg = true;
          break;
        }
      }
    }
    const hasActiveTurn = !!(session.busy || session.stopState === 'unconfirmed' || session.stopState === 'stopping' || laneBusy || hasRunningScopeTask || hasStreamingMsg);
    const blockedByOtherRunningTask = ti.active.length > 0
      && list.some((t) => t && t.queueReason && typeof t.queueReason === 'object' && t.queueReason.code);
    const showTray = list.length > 0 && (
      hasActiveTurn
      || blockedByOtherRunningTask
      || list.length > 1
      || list.some((t) => (t && t.queueReason && t.queueReason.code === 'session-busy') || M.queueSteerBlocked(t))
    );
    const pendingPreview = hasActiveTurn ? M.pendingQueuePreview?.(session, sessionTasks) : null;
    return { list, sessionTasks, hasActiveTurn, showTray, queuedTaskIds, pendingPreview };
  };
  M.reorderQueue = async function (sessionId, order) {
    const r = await api.put('/api/sessions/' + enc(sessionId) + '/queue', { order }).finally(M.kick);
    if (r && r.tasks) mergeTasks(r.tasks);
    return r;
  };
  M.prioritizeQueued = async function (taskId, body) {
    const t = await api.post('/api/tasks/' + enc(taskId) + '/prioritize', body).finally(M.kick);
    if (t && t.id) mergeTasks([t]);
    return t;
  };
  const queueMoves = new Map();
  function moveQueuedTask(taskId, action) {
    const pending = queueMoves.get(taskId);
    if (pending) return pending.action === action ? pending.promise : Promise.reject(new Error('这条消息的操作正在处理中'));
    const original = M.task(taskId);
    if (!original || original.status !== 'queued') return Promise.reject(new Error('这条消息已离开队列'));
    const promise = api.post('/api/tasks/' + enc(taskId) + '/' + action, {}).then(r => {
      if (r?.task?.id !== taskId || r.task.sessionId !== original.sessionId || typeof r.stopped !== 'boolean'
        || (action === 'guide' && r.mode !== 'checkpoint')
        || (r.tasks != null && (!Array.isArray(r.tasks) || r.tasks.some(t => !t?.id || t.sessionId !== original.sessionId)))) {
        throw Object.assign(new Error('收到的队列操作回执不完整，请核对任务状态'), { code: 'QUEUE_ACK_UNKNOWN', status: 0 });
      }
      mergeTasks([...(r.tasks || []).filter(t => t.id !== taskId), r.task]);
      touch(r.task.sessionId);
      return r;
    }).finally(() => { queueMoves.delete(taskId); M.kick(); });
    queueMoves.set(taskId, { action, promise });
    return promise;
  }
  M.preemptQueued = taskId => moveQueuedTask(taskId, 'preempt');
  M.guideQueued = taskId => moveQueuedTask(taskId, 'guide');
  M.editQueued = async function (taskId, body) {
    const t = await api.patch('/api/tasks/' + enc(taskId) + '/queued', typeof body === 'string' ? { text: body } : body).finally(M.kick);
    if (t && t.id) mergeTasks([t]);
    return t;
  };
  const queueSteerRequests = new Map(), queueSteerReceipts = new Map();
  M.queueSteerBlocked = (task) => !!(task && (task.steering || ['submitting', 'unknown'].includes(task.steerDelivery?.state)));
  const steerExplicitState = (err) => {
    const ds = err?.body?.deliveryState ?? err?.deliveryState;
    if (ds === 'accepted' || err?.body?.nativeAccepted === true || err?.nativeAccepted === true) return 'accepted';
    if (ds === 'rejected' || err?.body?.nativeAccepted === false || err?.nativeAccepted === false) return 'rejected';
    if (ds === 'unknown' || err?.code === 'STEER_DELIVERY_UNKNOWN' || err?.body?.code === 'STEER_DELIVERY_UNKNOWN') return 'unknown';
    return null;
  };
  const steerUnknown = (err) => {
    const explicit = steerExplicitState(err);
    if (explicit === 'accepted' || explicit === 'rejected') return false;
    if (explicit === 'unknown') return true;
    return !!(err && (err.status === 0 || err.status >= 500 || err.name === 'AbortError'));
  };
  M.steerQueued = function (taskId, expectedTurnId) {
    if (queueSteerRequests.has(taskId)) return queueSteerRequests.get(taskId);
    const t = M.task(taskId);
    if (!t) return Promise.reject(new Error('这条排队消息已不存在，请刷新后查看'));
    if (M.queueSteerBlocked(t)) return Promise.reject(Object.assign(new Error('引导结果待核对，请先查询回执，不会重复发送'), { code: 'STEER_DELIVERY_UNKNOWN' }));
    const live = M.lastAgent(M.session(t.sessionId));
    const turnId = expectedTurnId || live && live.turnId;
    if (!turnId) return Promise.reject(new Error('尚未取得当前轮次标识，请保留排队并稍后刷新'));
    const body = { expectedTurnId: turnId };
    const receipt = { state: 'submitting', requestId: null, expectedTurnId: turnId };
    queueSteerReceipts.set(taskId, receipt);
    mergeTasks([Object.assign({}, t, { steerDelivery: receipt })]);
    const request = postSubmission('queue-steer', taskId, '/api/tasks/' + enc(taskId) + '/steer', body, {
      identity: { expectedTurnId: turnId, input: t.input },
      onRequestId: (requestId) => { receipt.requestId = requestId; mergeTasks([Object.assign({}, M.task(taskId) || t, { steerDelivery: receipt })]); },
      validateResult: (result) => {
        if (!['accepted', 'submitting', 'unknown'].includes(result?.task?.steerDelivery?.state)) {
          throw Object.assign(new Error('未收到有效的引导回执，请先核对结果'), { status: 0, code: 'STEER_DELIVERY_UNKNOWN' });
        }
      },
    }).then((r) => {
      queueSteerReceipts.delete(taskId);
      if (r && r.task) mergeTasks([r.task]);
      touch(t.sessionId);
      return r;
    }, (err) => {
      const explicit = steerExplicitState(err);
      if (explicit === 'accepted') {
        queueSteerReceipts.delete(taskId);
        err.deliveryState = 'accepted';
        err.nativeAccepted = true;
        err.persistencePending = true;
        if (err.body?.task) mergeTasks([err.body.task]);
        else {
          const acceptedDelivery = Object.assign({}, receipt, err.body?.delivery || {}, { state: 'accepted', persistencePending: true });
          mergeTasks([Object.assign({}, M.task(taskId) || t, { status: 'cancelled', steerDelivery: acceptedDelivery })]);
        }
        touch(t.sessionId);
      } else if (explicit === 'rejected') {
        queueSteerReceipts.delete(taskId);
        err.deliveryState = 'rejected';
        err.nativeAccepted = false;
        if (err.body?.task) mergeTasks([err.body.task]);
        else if (err.body?.delivery) mergeTasks([Object.assign({}, M.task(taskId) || t, { steerDelivery: err.body.delivery })]);
        else {
          const restored = Object.assign({}, M.task(taskId) || t);
          if (restored.steerDelivery && restored.steerDelivery.requestId === receipt.requestId && restored.steerDelivery.state === 'submitting') {
            delete restored.steerDelivery;
          } else {
            restored.steerDelivery = Object.assign({}, receipt, { state: 'rejected', nativeAccepted: false });
          }
          mergeTasks([restored]);
        }
      } else if (err.body?.task) {
        queueSteerReceipts.delete(taskId);
        mergeTasks([err.body.task]);
      } else if (steerUnknown(err)) {
        err.deliveryState = 'unknown';
        const unknown = Object.assign({}, receipt, { state: 'unknown' });
        queueSteerReceipts.set(taskId, unknown);
        mergeTasks([Object.assign({}, M.task(taskId) || t, { steerDelivery: unknown })]);
      } else {
        queueSteerReceipts.delete(taskId);
        mergeTasks([Object.assign({}, M.task(taskId) || t, { steerDelivery: { ...receipt, state: 'rejected' } })]);
      }
      throw err;
    }).finally(() => { queueSteerRequests.delete(taskId); M.kick(); });
    queueSteerRequests.set(taskId, request);
    return request;
  };
  M.resolveQueuedSteer = async function (taskId, body) {
    const r = await api.post('/api/tasks/' + enc(taskId) + '/steer/resolve', body);
    queueSteerReceipts.delete(taskId);
    submissions.delete('queue-steer:' + taskId); clearSubmissionRecord('queue-steer:' + taskId, body.requestId);
    if (r?.task) mergeTasks([r.task]);
    else localTaskRev++;
    M.kick(); return r;
  };
  M.steerReceiptFor = function (session, memberId) {
    const laneId = memberId && session?.groupLanes?.[memberId];
    const lane = laneId && (M.session(laneId) || M.children?.get(laneId));
    const receipt = session?.steerDelivery;
    const memberReceipt = lane?.steerDelivery ||
      (receipt && (!memberId || (receipt.memberId || session.groupLane?.memberId || session.groupParentMemberId || session.memberId) === memberId) ? receipt : null);
    const local = session?.id && submissions.get(steerKey(session.id, memberId))?.uncertainDelivery;
    if (local && session.messages?.some(m => m.role === 'user' && m.steerRequestId === local.requestId)) return null;
    if (local && local.requestId !== memberReceipt?.requestId) return local;
    return memberReceipt && memberId && !memberReceipt.memberId ? { ...memberReceipt, memberId } : memberReceipt;
  };
  M.checkSteerDelivery = async function (sessionId, memberId) {
    const laneId = memberId && M.session(sessionId)?.groupLanes?.[memberId];
    const session = await api.get('/api/sessions/' + enc(laneId || sessionId));
    upsertSession(session); emit('session', session); return session;
  };
  M.resolveSteerDelivery = async function (sessionId, body) {
    const r = await api.post('/api/sessions/' + enc(sessionId) + '/steer/resolve', body);
    const key = steerKey(sessionId, body.memberId);
    submissions.delete(key); clearSubmissionRecord(key, body.requestId);
    const session = M.session(sessionId);
    if (session && r?.delivery) {
      session.steerDelivery = body.memberId ? { ...r.delivery, memberId: body.memberId } : r.delivery;
      emit('session', session);
    }
    const lane = body.memberId && session?.groupLanes?.[body.memberId];
    const child = lane && M.session(lane);
    if (child?.steerDelivery?.requestId === body.requestId && r?.delivery) child.steerDelivery = r.delivery;
    M.kick(); return r;
  };
  const resumeRequests = new Map();
  M.resumeTask = function (taskId, text) {
    // The parent attempt is the action identity across panes, tabs and reloads.
    // A further continuation must target the returned child, never overwrite this parent.
    const body = { clientRequestId: 'mh-resume:' + taskId };
    if (text) body.text = text;
    const signature = JSON.stringify(body);
    const existing = resumeRequests.get(taskId);
    if (existing && existing.signature === signature) return existing.promise;
    const entry = { signature, promise: null };
    entry.promise = Promise.resolve().then(() => api.post('/api/tasks/' + enc(taskId) + '/resume', body)).then((r) => {
      if (r && r.task) {
        touchTask(r.task.id);
        const index = M.tasks.findIndex((t) => t.id === r.task.id);
        if (index < 0) M.tasks.push(r.task); else M.tasks[index] = r.task;
        emit('tasks');
      }
      return r;
    }).finally(() => {
      if (resumeRequests.get(taskId) === entry) resumeRequests.delete(taskId);
      M.kick();
    });
    resumeRequests.set(taskId, entry);
    return entry.promise;
  };
  M.respond = (sessionId, approvalId, decision) => api.post('/api/sessions/' + enc(sessionId) + '/approvals/' + enc(approvalId), { decision });

  M.handoffPreview = (sessionId, body) => api.post('/api/sessions/' + enc(sessionId) + '/handoff/preview', body);
  /** 交给另一个智能体：带 toEngine 时后端返回 202 {task, handoffMessage}，先写交接卡片，再按普通任务排队执行 */
  M.handoff = async function (sessionId, body) {
    const r = await postSubmission('handoff', sessionId, '/api/sessions/' + enc(sessionId) + '/handoff', body);
    touch(sessionId);
    if (r && r.task) {
      touchTask(r.task.id);
      if (!M.tasks.some((t) => t.id === r.task.id)) M.tasks.push(r.task);
      emit('tasks');
    }
    M.kick();
    return r;
  };
  /** 运行中插话：后端把这句话（及可选附件/引用）送进正在进行的回合。不支持或已经没有运行中的回合时返回 409 {fallback: 'queue'}，
      这时抛出的错误带 fallback，调用方改为排到下一轮 */
  M.steer = async function (sessionId, text, expectedTurnId, extra) {
    const live = M.lastAgent(M.session(sessionId));
    const turnId = expectedTurnId || live && live.turnId;
    if (!turnId) throw Object.assign(new Error('当前轮次标识尚未确认，请保留草稿并稍后刷新'), { fallback: 'queue' });
    const attachments = Array.isArray(extra?.attachments) ? extra.attachments.filter(Boolean) : [];
    const references = Array.isArray(extra?.references) ? extra.references.filter(Boolean) : [];
    const sshHostIds = Array.isArray(extra?.sshHostIds) ? extra.sshHostIds.filter(Boolean) : [];
    const collaborationMode = extra?.collaborationMode === 'plan' || extra?.collaborationMode === 'default' ? extra.collaborationMode : null;
    const body = {
      text,
      expectedTurnId: turnId,
      ...(attachments.length ? { attachments } : {}),
      ...(references.length ? { references } : {}),
      ...(sshHostIds.length ? { sshHostIds } : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
      ...(extra?.literalBody === true ? { literalBody: true } : {}),
      ...(extra && extra.memberId !== undefined ? { memberId: extra.memberId } : {}),
      ...(extra?.laneSessionId ? { laneSessionId: extra.laneSessionId } : {}),
      ...(extra?.expectedTaskId ? { expectedTaskId: extra.expectedTaskId } : {}),
      ...(extra?.expectedQuestionItemId ? { expectedQuestionItemId: extra.expectedQuestionItemId, expectedReplyId: extra.expectedReplyId } : {}),
    };
    const key = steerKey(sessionId, extra?.memberId), entry = submissions.get(key);
    const previewId = extra?.previewId && extra.previewId === entry?.preview?.id ? extra.previewId :
      M.beginSubmissionPreview(sessionId, {
        text, expectedTurnId: turnId, memberId: extra?.memberId,
        attachments: attachments.map(id => M.session(sessionId)?.draftAttachments?.find(f => f.id === id) || id)
      }, 'steer');
    let requestId = null;
    const validMessage = message => message?.role === 'user' && typeof message.id === 'string' && !!message.id &&
      message.steerRequestId === requestId && (!message.expectedTurnId || message.expectedTurnId === turnId) &&
      (!extra?.expectedQuestionItemId || (message.steerQuestionItemId === extra.expectedQuestionItemId && message.steerReplyId === extra.expectedReplyId)) &&
      (!extra?.memberId || !message.memberId || message.memberId === extra.memberId) &&
      (!extra?.laneSessionId || ((message.laneSessionId || sessionId) === extra.laneSessionId &&
        message.memberId === extra.memberId && message.expectedTurnId === turnId));
    function showAccepted(message) {
      const session = M.session(sessionId);
      if (session && validMessage(message) && !session.messages?.some(m => m.id === message.id && m.steerRequestId === requestId)) {
        let accepted = acceptedFollowups.get(sessionId);
        if (!accepted) acceptedFollowups.set(sessionId, accepted = new Map());
        accepted.set(requestId, message);
      }
      if (session) emit('session', session);
    }
    try {
      const r = await postSubmission('steer', sessionId, '/api/sessions/' + enc(sessionId) + '/steer', body, {
        submissionTracker: extra?.submissionTracker,
        requestOptions: extra?.signal ? { signal: extra.signal } : undefined,
        onRequestId: id => { requestId = id; },
        validateResult: (result) => {
          if (!validMessage(result?.message) || (result.delivery?.requestId && result.delivery.requestId !== requestId) ||
              (result.delivery?.state && result.delivery.state !== 'accepted') ||
              (result.delivery?.expectedTurnId && result.delivery.expectedTurnId !== turnId) ||
              (result.delivery?.messageId && result.delivery.messageId !== result.message.id)) {
            throw Object.assign(new Error('未收到有效的引导回执，请先核对结果'), { status: 0, code: 'STEER_DELIVERY_UNKNOWN' });
          }
        }
      });
      const steerSentIds = attachments.concat(references);
      if (steerSentIds.length) noteClearedDraftAttachments(sessionId, steerSentIds);
      touch(sessionId);
      showAccepted(r.message);
      return r.message;
    } catch (e) {
      const explicit = steerExplicitState(e);
      if (explicit === 'accepted') {
        const steerSentIds = attachments.concat(references);
        if (steerSentIds.length) noteClearedDraftAttachments(sessionId, steerSentIds);
        touch(sessionId);
        M.failSubmissionPreview(sessionId, previewId, e, false);
        delete e.fallback;
        e.deliveryState = 'accepted';
        e.nativeAccepted = true;
        e.persistencePending = true;
        e.message = '引导已由引擎受理，本地记录暂未落盘；存储恢复后可重试保存，不会重复投递';
        const session = M.session(sessionId);
        if (session) {
          session.steerDelivery = Object.assign({ state: 'accepted', requestId, expectedTurnId: turnId, persistencePending: true }, e.body?.delivery || {},
            extra?.memberId ? { memberId: extra.memberId } : {});
          showAccepted(e.body?.message);
        }
      } else if (explicit === 'rejected') {
        M.failSubmissionPreview(sessionId, previewId, e, false);
        e.deliveryState = 'rejected';
        e.nativeAccepted = false;
        if (e && e.body && e.body.fallback) e.fallback = e.body.fallback;
        const session = M.session(sessionId);
        if (session && session.steerDelivery?.requestId === requestId && session.steerDelivery?.state === 'submitting') {
          delete session.steerDelivery;
          emit('session', session);
        }
      } else {
        M.failSubmissionPreview(sessionId, previewId, e, true);
        if (!steerUnknown(e) && e && e.body && e.body.fallback) e.fallback = e.body.fallback;
        else if (steerUnknown(e)) {
          delete e.fallback;
          e.deliveryState = 'unknown';
          e.message = '引导回执待核对，草稿已保留。请刷新对话查看回执，确认前不要重新发送或改为排队';
          const session = M.session(sessionId);
          const unknownReceipt = { state: 'unknown', requestId, expectedTurnId: turnId, ...(extra?.memberId ? { memberId: extra.memberId } : {}) };
          const uncertainEntry = submissions.get(key);
          if (uncertainEntry?.id === requestId) uncertainEntry.uncertainDelivery = unknownReceipt;
          if (session && (!session.steerDelivery || session.steerDelivery.requestId === requestId || !['submitting', 'unknown'].includes(session.steerDelivery.state))) {
            session.steerDelivery = unknownReceipt;
            emit('session', session);
          }
        }
      }
      throw e;
    } finally { M.kick(); }
  };
  /** 撤销某一轮的文件改动：先预览（哪些能撤、有没有冲突），确认后执行 */
  M.revertPreview = (taskId) => api.get('/api/tasks/' + enc(taskId) + '/revert/preview');
  M.revert = async function (taskId) {
    const r = await api.post('/api/tasks/' + enc(taskId) + '/revert', {});
    await M.refreshTasks().catch(() => {});
    M.kick();
    return r;
  };

  M.createWorkflow = async function (body, options) {
    const { submissionTracker, ...requestOptions } = options || {};
    const wf = await postSubmission('workflow', body && body.sessionId, '/api/workflows', body,
      { requestOptions, submissionTracker, validateResult: value => validateSubmissionReceipt(value, body?.sessionId, 'workflow') });
    const session = M.session(body && body.sessionId);
    if (session) {
      const sentIds = [...(body.attachments || []), ...(body.references || [])];
      noteClearedDraftAttachments(session.id, sentIds);
      touch(session.id);
    }
    acceptWorkflow(wf);
    M.kick();
    return wf;
  };
  M.workflowAction = async function (id, action) {
    const r = await api.post('/api/workflows/' + enc(id) + '/' + action, {});
    acceptWorkflow(r);
    M.kick();
    return r;
  };
  M.workflowStep = async function (id, index, op, body) {
    const base = '/api/workflows/' + enc(id) + '/steps';
    let r;
    if (op === 'patch') r = await api.patch(base + '/' + index, body);
    else if (op === 'skip') r = await api.post(base + '/' + index + '/skip', {});
    else if (op === 'insert') r = await api.post(base, body);
    else if (op === 'delete') r = await api.del(base + '/' + index);
    acceptWorkflow(r);
    M.kick();
    return r;
  };

  const uploadRequestIds = new WeakMap();
  M.upload = async function (sessionId, file, opts) {
    let requests = uploadRequestIds.get(file);
    if (!requests) { requests = new Map(); uploadRequestIds.set(file, requests); }
    if (!requests.has(sessionId)) requests.set(sessionId, M.newRequestId());
    const clientRequestId = requests.get(sessionId);
    let meta;
    if (file.size > api.maxBufferedAttachmentBytes) {
      opts?.onPhase?.('uploading');
      meta = await api.postAttachmentFile(sessionId, file, clientRequestId, opts?.signal);
    } else {
      opts?.onPhase?.('reading');
      const data = await api.fileToBase64(file, {signal: opts?.signal});
      opts?.onPhase?.('uploading');
      meta = await api.post('/api/sessions/' + enc(sessionId) + '/attachments',
        { name: file.name, mime: file.type || 'application/octet-stream', data, clientRequestId }, {signal: opts?.signal});
    }
    if (!meta || typeof meta.id !== 'string' || !meta.id.trim() || meta.sessionId != null && meta.sessionId !== sessionId) {
      throw Object.assign(new Error('附件回执不完整，请保留原文件并核对；重试会使用同一上传编号'), {status: 0, code: 'UPLOAD_ACK_UNKNOWN'});
    }
    if (opts && opts.isCancelled && opts.isCancelled()) {
      await M.removeAttachment(sessionId, meta.id);
      return meta;
    }
    rememberAttachment(sessionId, meta);
    return meta;
  };
  function rememberAttachment(sessionId, meta) {
    const s = M.session(sessionId);
    if (!s || !meta || !meta.id) return;
    M.unmarkSubmittedAttachments(sessionId, [meta.id]);
    s.draftAttachments = (s.draftAttachments || []).filter((a) => a.id !== meta.id).concat([meta]);
    emit('draft:attachment', { sessionId, attachment: meta });
  }
  M.removeAttachment = async function (sessionId, attId) {
    noteClearedDraftAttachments(sessionId, [attId]);
    const s = await api.del('/api/sessions/' + enc(sessionId) + '/attachments/' + enc(attId));
    upsertSession(s);
    emit('draft:attachment:removed', { sessionId, id: attId });
    return s;
  };
  M.addReference = async function (sessionId, path) {
    const meta = await api.post('/api/sessions/' + enc(sessionId) + '/references', { path });
    rememberAttachment(sessionId, meta);
    return meta;
  };
  M.projectFiles = (sessionId, q) => api.get('/api/sessions/' + enc(sessionId) + '/project-files' + api.qs({ q }));
  M.artifacts = (sessionId) => api.get('/api/sessions/' + enc(sessionId) + '/artifacts');

  M.patchSettings = async function (patch) {
    replaceSettings(await api.patch('/api/settings', patch));
    emit('settings');
    return M.settings;
  };

  M.createPrompt = async function (body) { const p = await api.post('/api/prompts', body); await M.refreshPrompts(); return p; };
  M.updatePrompt = async function (id, body) { const p = await api.patch('/api/prompts/' + enc(id), body); await M.refreshPrompts(); return p; };
  M.deletePrompt = async function (id) { await api.del('/api/prompts/' + enc(id)); await M.refreshPrompts(); };

  M.persistence = null;
  function normalizePersistence(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.status !== 'string' || typeof raw.writable !== 'boolean') return null;
    const err = raw.lastError && typeof raw.lastError === 'object' ? raw.lastError : null;
    const code = err && typeof err.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(err.code) ? err.code : '';
    return {
      status: raw.status,
      writable: raw.writable,
      retryable: raw.retryable === true,
      lastError: code ? {
        code,
        operation: typeof err.operation === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(err.operation) ? err.operation : '',
        at: typeof err.at === 'string' ? err.at : '',
      } : null,
    };
  }
  function applyPersistence(raw) {
    const next = normalizePersistence(raw);
    if (!next) return null;
    const prev = M.persistence;
    const same = Boolean(prev)
      && prev.status === next.status
      && prev.writable === next.writable
      && prev.retryable === next.retryable
      && (prev.lastError ? prev.lastError.code : '') === (next.lastError ? next.lastError.code : '')
      && (prev.lastError ? prev.lastError.at : '') === (next.lastError ? next.lastError.at : '');
    M.persistence = next;
    if (!same) emit('persistence', next);
    return next;
  }
  M.setPersistence = applyPersistence;
  M.refreshPersistence = async function () {
    const value = await api.get('/api/persistence');
    const next = applyPersistence(value);
    if (!next) throw new Error('服务没有返回有效的保存状态');
    return next;
  };
  M.retryPersistence = async function () {
    await api.post('/api/persistence/retry', { confirmedByUser: true });
    return M.refreshPersistence();
  };
  if (typeof MH.on === 'function') {
    MH.on('api:persistence', (value) => applyPersistence(value));
  }

  /* ================= 彗心本机热更新推送与一键重启 ================= */
  let appUpdateClose = null, knownBootId = null, toastedUpdateKey = null, updateToastShown = false, reloadingForUpdate = false;
  M.isLegacyDesktopShell = function () {
    return Boolean(typeof window !== 'undefined' && window.mhDesktop && typeof window.mhDesktop.browserLayout !== 'function');
  };
  M.upgradeDesktopShell = async function () {
    const D = typeof window !== 'undefined' && window.mhDesktop;
    if (!D || typeof D.respondClosePrompt !== 'function') {
      throw new Error('当前窗口不支持自动切换新版桌面壳');
    }
    const res = await api.post('/api/app/relaunch-desktop', {});
    if (!res || res.scheduled === false) throw new Error('后端未能启动新版桌面窗口');
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('mh_just_updated', '1'); } catch (_) {}
    D.respondClosePrompt({ action: 'quit', remember: false, stopBackend: 'none' });
    return { upgraded: true };
  };
  function reloadAfterUpdate(opts) {
    if (reloadingForUpdate) return;
    reloadingForUpdate = true;
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('mh_just_updated', '1'); } catch (_) {}
    const D = typeof window !== 'undefined' && window.mhDesktop;
    const desktopChanged = Boolean((opts && opts.desktopChanged) || (M.appUpdate && M.appUpdate.desktopChanged));
    if (D && M.isLegacyDesktopShell() && typeof D.respondClosePrompt === 'function') {
      // Running inside an older packaged Huixin.exe that lacks the native browser bridge:
      // ask the freshly booted backend to launch the live workspace Electron shell, then quit this old shell without stopping the backend.
      M.upgradeDesktopShell().catch(() => {
        if (typeof D.relaunch === 'function') D.relaunch();
        else if (typeof D.cmd === 'function') D.cmd('reloadHard');
        else if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
      });
      return;
    }
    if (D && desktopChanged && typeof D.relaunch === 'function') {
      D.relaunch();
      return;
    }
    if (D && typeof D.cmd === 'function') {
      D.cmd('reloadHard');
      return;
    }
    if (typeof location !== 'undefined' && typeof location.reload === 'function') location.reload();
  }
  function applyAppUpdate(next, opts) {
    if (!next || typeof next !== 'object') return;
    if (next.bootId) {
      if (knownBootId && next.bootId !== knownBootId) { reloadAfterUpdate(); return; }
      knownBootId = next.bootId;
    }
    M.appUpdate = Object.assign({}, M.appUpdate, {
      supported: next.supported === true,
      canRestart: next.canRestart === true,
      canRelaunchDesktop: next.canRelaunchDesktop === true,
      available: next.available === true,
      restarting: M.appUpdate && M.appUpdate.restarting ? true : next.restarting === true,
      bootId: next.bootId || knownBootId || null,
      fingerprint: next.fingerprint || null,
      backendChanged: next.backendChanged === true,
      frontendChanged: next.frontendChanged === true,
      desktopChanged: next.desktopChanged === true,
      changedCount: Number(next.changedCount) || 0,
      changedFiles: Array.isArray(next.changedFiles) ? next.changedFiles.slice() : [],
      detectedAt: next.detectedAt || null,
    });
    if (!M.appUpdate.available) {
      updateToastShown = false;
      toastedUpdateKey = null;
    }
    emit('app-update', M.appUpdate);
    const key = M.appUpdate.fingerprint || String(M.appUpdate.changedCount || '');
    if (M.appUpdate.available && !M.appUpdate.restarting && !(opts && opts.silent) && !updateToastShown && key !== toastedUpdateKey) {
      updateToastShown = true;
      toastedUpdateKey = key;
      if (MH.toast) MH.toast('检测到彗心有更新，点击右上角「更新重启」立即生效', {
        key: 'mh-app-update',
        position: 'top',
        duration: 2400,
        dismissOnOutsideClick: true,
      });
    }
  }
  function startAppUpdateStream() {
    if (appUpdateClose || typeof api.stream !== 'function' || typeof EventSource === 'undefined') return;
    appUpdateClose = api.stream('/api/app/update-events', {
      update(data) { applyAppUpdate(data); },
      'library:changed'(data) {
        notifyLibraryChanged(Object.assign({ source: 'sse' }, data && typeof data === 'object' ? data : {}));
      },
    });
  }
  M.checkAppUpdate = async function () {
    const data = await api.get('/api/app/update-status');
    applyAppUpdate(data);
    return M.appUpdate;
  };
  const RESTART_POLL_TIMEOUT_MS = 120000;
  M.RESTART_POLL_TIMEOUT_MS = RESTART_POLL_TIMEOUT_MS;
  M.restartApp = async function (opts) {
    const force = Boolean(opts && opts.force);
    const resumeAfterRestart = opts?.resumeAfterRestart === undefined ? !force : opts.resumeAfterRestart === true;
    const fallbackTaskIds = Array.isArray(opts && opts.fallbackTaskIds)
      ? opts.fallbackTaskIds.slice()
      : (M.tasks || [])
        .filter((t) => t && ['running', 'starting', 'queued'].includes(t.status) && t.id)
        .sort((a, b) => {
          const rank = (s) => (s === 'queued' ? 1 : 0);
          return rank(a.status) - rank(b.status) || String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
        })
        .map((t) => t.id);
    let res;
    try {
      res = await api.post('/api/app/restart', { force, resumeAfterRestart });
    } catch (err) {
      // 旧版在调用重启前拒绝未知字段。回执不明时绝不重复提交重启。
      if (err?.status !== 400 || err.body?.error !== 'invalid_restart_body'
          || err.body.restarting || err.body.accepted || err.body.receiptUnknown) throw err;
      res = await api.post('/api/app/restart', { force });
    }
    const previousBootId = (res && res.previousBootId) || knownBootId || (M.appUpdate && M.appUpdate.bootId) || null;
    const resumableIds = res && Array.isArray(res.resumableTaskIds)
      ? res.resumableTaskIds
      : fallbackTaskIds;
    if (res?.recoveryManaged !== true && resumeAfterRestart && previousBootId && resumableIds.length) {
      try {
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.setItem('mh_restart_resume', JSON.stringify({
            taskIds: resumableIds,
            previousBootId,
            at: Date.now(),
          }));
        }
      } catch (_) {}
    } else {
      try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem('mh_restart_resume'); } catch (_) {}
    }
    const desktopChanged = Boolean(M.appUpdate && M.appUpdate.desktopChanged);
    M.appUpdate = Object.assign({}, M.appUpdate, { restarting: true });
    if (appUpdateClose) { try { appUpdateClose(); } catch (_) {} appUpdateClose = null; }
    emit('app-update', M.appUpdate);
    const timeoutMs = Number.isFinite(opts?.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : RESTART_POLL_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        const resp = await fetch('/api/health', { cache: 'no-store' });
        if (!resp.ok) continue;
        const health = await resp.json();
        if (health && health.ok === true && (!previousBootId || (health.bootId && health.bootId !== previousBootId))) {
          reloadAfterUpdate({ desktopChanged });
          return { restarted: true, bootId: health.bootId || null };
        }
      } catch (_) {
        // 旧进程正在退出、新进程正在监听端口，继续轮询
      }
    }
    M.appUpdate = Object.assign({}, M.appUpdate, { restarting: false });
    emit('app-update', M.appUpdate);
    startAppUpdateStream();
    throw new Error('重启超时，请检查本机彗心服务是否已重新启动');
  };
})();
