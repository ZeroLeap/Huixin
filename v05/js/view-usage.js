/* 彗心 v05 · 用量（2026-11-16 独立页改版，对标 EasyCLIProxyAPI 用量控制台）
   页头（标题 + 总览 / 调用明细 / 模型统计 / 智能体 + 状态 + 刷新）→ 筛选（今天 / 7 天 / 30 天 / 全部 + 智能体 / 模型 / 结果）→ 各视图：
   总览 = KPI 带 → Token 趋势 + Token 构成（含调用结果、耗时小卡）→ 使用分布（日历 + 时段）→ 按智能体 + 按任务 → 按空间；
   口径与证据只放悬停提示和页底「口径说明」，不撑高卡片。路由 #/usage(/detail|/models|/agents)。
   数据：GET /api/usage（totals、engines、models、daily、timeZone、undatedTurns）、GET /api/quota（只在智能体视图读取）。
   字段为 null 表示未知，不当 0；没有 daily 的旧服务按 computeDaily 的 legacy 规则从会话消息推算。
   图表为手写 SVG，只用设计令牌。computeDaily 的导出和语义保持不变（标题栏 usage-peek 依赖它）。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const A = MH.actions;
  const kit = () => MH.stKit;

  const U = { status: 'idle', data: null, error: null, at: null };
  const Q = { status: 'idle', data: null, error: null };
  const UI = { range: 7, space: 'all', dimension: 'engine', engine: 'all', model: 'all', reqModel: 'all', reqSource: 'all', table: false, view: 'overview', result: 'all', page: 0, pageSize: 50, notes: false };
  const RANGES = [['today', '今天'], [7, '7 天'], [30, '30 天'], ['all', '全部']];
  const MAX_ALL_DAYS = 60;
  let ctx = null, paint = null, sched = null, seed = null, chartW = 0, chartH = 240, days = [], pendingSwap = null;

  function run() { if (sched) sched.run(); }
  /* 空间筛选：用量控制台默认统计「全部空间」（与顶部标题栏用量卡片口径一致）；
     用户有团队空间时，可在筛选栏主动切到「个人空间」或单个团队空间（GET /api/usage?spaceId=…）。未知仍写「未知」，不当 0。 */
  const allSpaces = () => (MH.spaces && typeof MH.spaces.list === 'function' ? MH.spaces.list() : []) || [];
  const spaceCurrent = () => (MH.spaces && typeof MH.spaces.current === 'function' ? MH.spaces.current() : null) || null;
  const activeSpaceObj = () => (UI.space !== 'all' && UI.space !== 'personal' && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(UI.space) : null);
  function activeSpaceId() {
    if (UI.space === 'all') return null;
    if (UI.space === 'personal') return 'personal';
    const list = allSpaces();
    if (list.length && !activeSpaceObj()) { UI.space = 'all'; return null; }
    return UI.space;
  }
  function matchesSpace(s) {
    const want = activeSpaceId();
    if (!want) return true;
    const sid = MH.spaces && typeof MH.spaces.sessionSpaceId === 'function' ? MH.spaces.sessionSpaceId(s) : (s && s.spaceId) || null;
    return want === 'personal' ? !sid : sid === want;
  }
  function spaceFilterLabel() {
    const want = activeSpaceId();
    if (!want) return '全部空间';
    if (want === 'personal') return '个人空间';
    const sp = activeSpaceObj();
    if (sp && sp.name) return sp.name;
    const row = Array.isArray(U.data && U.data.bySpace) && U.data.bySpace.find((r) => r && r.spaceId === want);
    return (row && row.name) || '团队空间';
  }
  let scopeOf = null; // U.data 属于哪个空间筛选（null = 全部空间）
  let usageRead = 0;
  function loadUsage(force) {
    const want = activeSpaceId();
    if (U.status === 'loading' && scopeOf === want) return;
    if (scopeOf !== want) U.data = null;
    scopeOf = want;
    const read = ++usageRead;
    U.status = 'loading';
    run();
    const request = want ? MH.api.get('/api/usage?spaceId=' + encodeURIComponent(want))
      : MH.usagePeek && MH.usagePeek.load ? MH.usagePeek.load(force) : MH.api.get('/api/usage');
    request.then((r) => { if (read !== usageRead || activeSpaceId() !== want) return; U.data = r; U.status = 'ready'; U.error = null; U.at = new Date().toISOString(); },
      (e) => { if (read !== usageRead || activeSpaceId() !== want) return; U.status = 'error'; U.error = (e && e.message) || '读取用量失败'; }).finally(run);
  }
  function loadQuota(refresh) {
    if (Q.status === 'loading') return;
    if (!MH.api || typeof MH.api.get !== 'function') return;
    Q.status = 'loading';
    run();
    const req = MH.usagePeek && typeof MH.usagePeek.loadQuota === 'function'
      ? MH.usagePeek.loadQuota(!!refresh)
      : MH.api.get('/api/quota' + (refresh ? '?refresh=1' : '')).then((r) => { MH.emit('quota:updated', r); return r; });
    Promise.resolve(req).then((r) => { if (r) { Q.data = r; Q.status = 'ready'; Q.error = null; } },
      (e) => { Q.status = 'error'; Q.error = (e && e.message) || '读取配额失败'; }).finally(run);
  }

  // 标题栏小卡片读的是全部空间用量：只在当前页面也是「全部空间」时同步更新
  MH.on('usage:updated', (r) => { if (activeSpaceId()) return; U.data = r; scopeOf = null; U.status = 'ready'; U.error = null; U.at = new Date().toISOString(); run(); });
  MH.on('usage:error', () => { if (activeSpaceId()) return; U.status = 'error'; U.error = '读取用量失败'; run(); });
  MH.on('usage:stale', () => { if (ctx && ctx.alive) loadUsage(); });
  MH.on('quota:updated', (r) => { if (r) { Q.data = r; Q.status = 'ready'; Q.error = null; run(); } });

  /* ---------------- 每日用量（后端汇总为主要来源；语义不要改） ---------------- */
  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const number = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
  function turnUsage(u) {
    if (!u || typeof u !== 'object') return null;
    const i = number(u.inputTokens), o = number(u.outputTokens), t = number(u.totalTokens);
    if ([i, o, t, number(u.cachedInputTokens), number(u.cacheWriteInputTokens), number(u.reasoningOutputTokens)].every((v) => v == null)) return null;
    return { input: i, output: o, total: t != null ? t : i != null && o != null ? i + o : null,
      partial: u.usageComplete === false || t == null && (i == null || o == null) };
  }
  function dateKey(value, zone) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    if (!zone) return dayKey(date);
    const p = Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map((x) => [x.type, x.value]));
    return p.year + '-' + p.month + '-' + p.day;
  }
  function isUsageMessage(message) {
    return message?.role === 'agent' && !(message.kind === 'native_command' && message.protocol === 'codex'
      && message.nativeCommand === 'goal' && message.usage == null);
  }
  function computeDaily(n, snapshot) {
    const source = snapshot || U.data || (MH.usagePeek && MH.usagePeek.current && MH.usagePeek.current()) || {};
    const zone = source.timeZone || null, key = dateKey(new Date(), zone);
    const [year, month, day] = key.split('-').map(Number), today = new Date(year, month - 1, day);
    const list = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      list.push({ key: dayKey(d), date: d, ago: i, total: 0, input: 0, output: 0, turns: 0, unknownTurns: 0, partialTurns: 0, by: {} });
    }
    const idx = new Map(list.map((d, i) => [d.key, i]));
    if (Array.isArray(source.daily)) {
      let older = 0;
      source.daily.forEach((row) => {
        const i = idx.get(row.day), totals = row.totals || {};
        if (i == null) { older += (totals.recordedTurns || 0) + (totals.unknownTurns || 0); return; }
        const d = list[i];
        d.total = number(totals.totalTokens); d.input = number(totals.inputTokens); d.output = number(totals.outputTokens);
        d.turns = (totals.recordedTurns || 0) + (totals.unknownTurns || 0);
        d.unknownTurns = totals.unknownTurns || 0; d.partialTurns = totals.partialTurns || 0;
        (row.engines || []).forEach((e) => { if (number(e.totalTokens) != null) d.by[e.engine || 'unknown'] = e.totalTokens; });
      });
      return { days: list, undated: source.undatedTurns || 0, older, timeZone: zone, source: 'server' };
    }
    const byTask = new Map((M.tasks || []).map((t) => [t.id, t]));
    const byMsg = new Map();
    (M.tasks || []).forEach((t) => { if (t.responseMessageId) byMsg.set(t.responseMessageId, t); });
    let undated = 0, older = 0;
    const seen = new Set(), sessions = new Map((M.sessions || []).map((s) => [s.id, s]));
    if (M.children && typeof M.children.values === 'function') for (const s of M.children.values()) sessions.set(s.id, s);
    sessions.forEach((s) => (s.messages || []).forEach((m) => {
      if (!isUsageMessage(m)) return;
      const t = (m.taskId && byTask.get(m.taskId)) || byMsg.get(m.id);
      if (t && t.sessionId !== s.id) return;
      const identity = m.taskId ? 'task:' + m.taskId : m.id ? 'message:' + s.id + ':' + m.id : null;
      if (identity && seen.has(identity)) return;
      if (identity) seen.add(identity);
      const u = turnUsage(m.usage);
      const at = [m.finishedAt, t && t.finishedAt, m.startedAt, t && t.startedAt, m.createdAt, t && t.createdAt].find((stamp) => stamp && Number.isFinite(new Date(stamp).getTime()));
      if (!at) { undated++; return; }
      const i = idx.get(dateKey(at, zone));
      if (i == null) { older++; return; }
      const d = list[i];
      if (!d.turns) { d.total = null; d.input = null; d.output = null; }
      d.turns++;
      if (!u) { d.unknownTurns++; return; }
      if (u.total != null) d.total = (d.total || 0) + u.total;
      if (u.input != null) d.input = (d.input || 0) + u.input;
      if (u.output != null) d.output = (d.output || 0) + u.output;
      if (u.partial) d.partialTurns++;
      const e = m.engine || s.engine || 'unknown';
      if (u.total != null) d.by[e] = (d.by[e] || 0) + u.total;
    }));
    return { days: list, undated, older, timeZone: zone, source: 'legacy_snapshot' };
  }
  function dayLabel(d, long) {
    const t = new Date(); t.setHours(0, 0, 0, 0);
    const diff = d.ago != null ? d.ago : Math.round((t - d.date) / 864e5);
    if (long) return (d.date.getMonth() + 1) + '月' + d.date.getDate() + '日 ' + WEEK[d.date.getDay()] + (diff === 0 ? '（今天）' : '');
    if (diff === 0) return '今天';
    if (diff === 1) return '昨天';
    return (d.date.getMonth() + 1) + '/' + d.date.getDate();
  }

  /* ---------------- 按筛选汇总（与后端 addTurnUsage 同一规则：只累加已知值，全未知才是 null） ---------------- */
  const FIELDS = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens'];
  const DETAIL = ['cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens'];
  const INPUT_FIELDS = ['promptInputTokens', 'freshInputTokens', 'cacheHitReadTokens', 'cacheHitInputTokens'];
  const UNKNOWN_FIELDS = ['cacheHitUnknownTurns', 'inputUnknownTurns', 'inputBreakdownUnknownTurns', 'outputUnknownTurns'];
  function blank() {
    return { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheWriteInputTokens: null, reasoningOutputTokens: null,
      promptInputTokens: null, freshInputTokens: null, cacheHitReadTokens: null, cacheHitInputTokens: null,
      cacheHitUnknownTurns: 0, inputUnknownTurns: 0, inputBreakdownUnknownTurns: 0, outputUnknownTurns: 0,
      turnCountKnown: true, cacheCoverageKnown: true, cacheSampleInvalid: false,
      recordedTurns: 0, partialTurns: 0, unknownTurns: 0, costUsd: null, costKnown: true, costSeen: false, noBreakdown: false };
  }
  const plus = (acc, k, v) => { if (v != null) acc[k] = (acc[k] || 0) + v; };
  /** 一轮消息的原生用量 */
  function addTurn(acc, usage) {
    const src = usage && typeof usage === 'object' ? usage : null;
    const v = (k) => src ? number(src[k]) : null;
    const i = v('inputTokens'), o = v('outputTokens'), t = v('totalTokens');
    if (i == null && o == null && t == null && DETAIL.every((k) => v(k) == null)) { acc.unknownTurns++; UNKNOWN_FIELDS.forEach(k => acc[k]++); return; }
    acc.recordedTurns++;
    plus(acc, 'inputTokens', i); plus(acc, 'outputTokens', o);
    const pi = src.usageSource === 'pi_turn', meta = src.cacheAccounting;
    const cacheEvidence = pi && meta?.version === 1 && meta.basis === 'provider_request_observer' && number(meta.requestCount) > 0 && meta.coverageComplete === true ? meta : null;
    const observed = (key, known) => cacheEvidence?.[known] === true ? number(cacheEvidence[key]) : null;
    const hasKnownSource = src.usageSource === 'pi_turn' || ['codex_turn_total', 'codex_last_call', 'grok_prompt', 'grok_last_call', 'native_turn', 'native_result'].includes(src.usageSource);
    const rawRead = v('cachedInputTokens'), rawWrite = v('cacheWriteInputTokens');
    const sum = values => values.every(x => x != null) && Number.isSafeInteger(values.reduce((a, b) => a + b, 0)) ? values.reduce((a, b) => a + b, 0) : null;
    const nativeExclusive = (src.usageSource === 'native_result' || src.usageSource === 'native_turn')
      && typeof src.inputIncludesCached !== 'boolean'
      && i != null && o != null && t != null
      && ((rawRead != null && rawRead > 0) || (rawWrite != null && rawWrite > 0))
      && sum([i, rawRead ?? 0, rawWrite ?? 0, o]) === t;
    const includesCached = typeof src.inputIncludesCached === 'boolean' ? src.inputIncludesCached : src.usageSource === 'pi_turn' ? false : nativeExclusive ? false : hasKnownSource ? true : null;
    const read = pi ? observed('cachedInputTokens', 'readKnown') : rawRead != null ? rawRead : hasKnownSource && i != null ? 0 : null;
    const write = pi ? observed('cacheWriteInputTokens', 'writeKnown') : rawWrite != null ? rawWrite : hasKnownSource && i != null ? 0 : null;
    DETAIL.forEach((k) => plus(acc, k, pi && k === 'cachedInputTokens' ? read : pi && k === 'cacheWriteInputTokens' ? write : v(k)));
    const sdkExactPrompt = pi && i != null && o != null && t != null
      && ((rawRead != null && rawRead > 0) || (rawWrite != null && rawWrite > 0))
      && sum([i, rawRead ?? 0, rawWrite ?? 0, o]) === t
      ? sum([i, rawRead ?? 0, rawWrite ?? 0])
      : null;
    const prompt = pi ? (observed('promptInputTokens', 'promptKnown') ?? sdkExactPrompt) : includesCached === true ? i : includesCached === false ? sum([i, read, write]) : null;
    const total = t != null ? t : prompt != null ? sum([prompt, o]) : null;
    plus(acc, 'totalTokens', total);
    if (src.usageComplete === false || total == null) acc.partialTurns++;
    const conflict = prompt != null && (read != null && read > prompt || read != null && write != null && read + write > prompt);
    const fresh = pi && meta ? observed('freshInputTokens', 'freshKnown') : includesCached === false ? i : includesCached === true && prompt != null && read != null && write != null && !conflict ? prompt - read - write : null;
    const cacheComplete = !pi || cacheEvidence?.complete === true && src.usageComplete !== false;
    const hitKnown = prompt != null && read != null && !conflict && cacheComplete;
    plus(acc, 'promptInputTokens', prompt); plus(acc, 'freshInputTokens', fresh);
    if (hitKnown) { plus(acc, 'cacheHitReadTokens', read); plus(acc, 'cacheHitInputTokens', prompt); }
    else acc.cacheHitUnknownTurns++;
    if (prompt == null) acc.inputUnknownTurns++;
    if (prompt == null || fresh == null || read == null || write == null || conflict || sum([fresh, read, write]) !== prompt || !cacheComplete) acc.inputBreakdownUnknownTurns++;
    if (o == null) acc.outputUnknownTurns++;
    acc.costKnown = false;
  }
  function turnAccounting(usage) {
    const result = blank();
    addTurn(result, usage);
    return result;
  }
  /** 一条后端汇总记录（totals、engines[i]、daily[i].totals）。没有缓存字段的键说明这份数据没有细分，不是 0 */
  function addRec(acc, r) {
    if (!r) return;
    const turnCounts = ['recordedTurns', 'unknownTurns'], coverageCounts = turnCounts.concat('partialTurns', 'cacheHitUnknownTurns');
    if (turnCounts.some(key => number(r[key]) === null)) acc.turnCountKnown = false;
    if (coverageCounts.some(key => number(r[key]) === null)) acc.cacheCoverageKnown = false;
    const sample = cacheCoverageFacts(r);
    if (sample.conflict) acc.cacheSampleInvalid = true;
    if (!sample.coverageKnown) acc.cacheCoverageKnown = false;
    if ((number(r.cacheHitReadTokens) === null) !== (number(r.cacheHitInputTokens) === null)) acc.cachePairIncomplete = true;
    FIELDS.concat(INPUT_FIELDS).forEach((k) => plus(acc, k, number(r[k])));
    const turns = (number(r.recordedTurns) || 0) + (number(r.unknownTurns) || 0);
    UNKNOWN_FIELDS.forEach(k => { acc[k] += number(r[k]) == null ? turns : number(r[k]); });
    if (r.cachedInputTokens === undefined && r.cacheWriteInputTokens === undefined) acc.noBreakdown = true;
    acc.recordedTurns += r.recordedTurns || 0; acc.partialTurns += r.partialTurns || 0; acc.unknownTurns += r.unknownTurns || 0;
    if (typeof r.costUsd === 'number' && isFinite(r.costUsd)) { acc.costUsd = (acc.costUsd || 0) + r.costUsd; acc.costSeen = true; }
    else if (r.recordedTurns || r.unknownTurns) acc.costKnown = false;
  }
  function finish(acc) {
    if (!acc.costKnown || !acc.costSeen) acc.costUsd = null;
    acc.turns = acc.recordedTurns + acc.unknownTurns;
    // 范围里一轮都没有：用量就是 0，不是未知
    if (!acc.turns && acc.turnCountKnown) FIELDS.concat(INPUT_FIELDS).forEach((k) => { acc[k] = 0; });
    return acc;
  }
  const zoneOf = () => (U.data && U.data.timeZone) || null;
  function keyToDate(key) { const [y, m, d] = String(key).split('-').map(Number); return new Date(y, m - 1, d); }
  function todayKey() { return dateKey(new Date(), zoneOf()); }
  function startKey(n) { const d = keyToDate(todayKey()); d.setDate(d.getDate() - (n - 1)); return dayKey(d); }
  const rangeDays = () => (UI.range === 'today' ? 1 : UI.range === 'all' ? null : UI.range);
  const engineOf = (r) => (r && r.engine) || 'unknown';
  const pickEngine = (e) => UI.engine === 'all' || UI.engine === e;

  /** 本地会话里的每一轮（去重规则同 computeDaily 的 legacy 分支）；团队子会话归到最上层的任务 */
  function collectTurns() {
    const zone = zoneOf();
    const byTask = new Map((M.tasks || []).map((t) => [t.id, t]));
    const byMsg = new Map();
    (M.tasks || []).forEach((t) => { if (t.responseMessageId) byMsg.set(t.responseMessageId, t); });
    const sessions = new Map((M.sessions || []).map((s) => [s.id, s]));
    if (M.children && typeof M.children.values === 'function') for (const s of M.children.values()) sessions.set(s.id, s);
    const seen = new Set(), out = [];
    sessions.forEach((s) => (s.messages || []).forEach((m) => {
      if (!isUsageMessage(m) || m.laneSessionId) return;
      // 与后端一致：按回合所在会话自己的 spaceId 归属
      if (!matchesSpace(s)) return;
      const t = (m.taskId && byTask.get(m.taskId)) || byMsg.get(m.id);
      if (t && t.sessionId !== s.id) return;
      const identity = m.taskId ? 'task:' + m.taskId : m.id ? 'message:' + s.id + ':' + m.id : null;
      if (identity && seen.has(identity)) return;
      if (identity) seen.add(identity);
      const at = [m.finishedAt, t && t.finishedAt, m.startedAt, t && t.startedAt, m.createdAt, t && t.createdAt].find((stamp) => stamp && Number.isFinite(new Date(stamp).getTime())) || null;
      let root = s;
      for (let i = 0; i < 8 && root.parentSessionId && sessions.get(root.parentSessionId); i++) root = sessions.get(root.parentSessionId);
      out.push({ root, s, m, t: t || null, engine: m.engine || s.engine || 'unknown', at, day: at ? dateKey(at, zone) : null, usage: m.usage });
    }));
    return out;
  }
  /** 时间范围内的回合；「全部」包含没有时间的回合 */
  function turnsInRange(list) {
    const n = rangeDays();
    if (n == null) return list;
    const from = startKey(n), to = todayKey();
    return list.filter((x) => x.day && x.day >= from && x.day <= to);
  }
  const modelDimension = () => UI.dimension === 'model';
  const dimensionLabel = () => modelDimension() ? '模型' : '智能体';
  const selectedKey = () => modelDimension() ? UI.model : UI.engine;
  const modelKey = row => row && typeof row.key === 'string' && row.key ? row.key : null;
  const modelLabel = row => row && typeof row.model === 'string' && row.model.trim() ? row.modelName || row.model : '未记录模型';
  function modelDetail(row) {
    const evidence = { confirmed: '引擎确认', 'engine-reported': '引擎确认', 'catalog-current': '发起时目录记录', recorded: '历史模型记录', unknown: '模型未知', mixed: '含不同模型依据' }[row.basis];
    return engineLabel(row.engine) + ' · ' + (row.sourceName || row.sourceConnectionId || '来源未记录') +
      (row.sourceConnectionId && row.sourceName ? '（' + row.sourceConnectionId + '）' : '') +
      (Number.isSafeInteger(row.sourceConnectionRevision) ? ' · v' + row.sourceConnectionRevision : '') +
      (evidence ? ' · ' + evidence : '');
  }
  function knownModels() {
    const d = U.data || {}, rows = new Map();
    const add = list => (Array.isArray(list) ? list : []).forEach(row => { if (modelKey(row) && !rows.has(row.key)) rows.set(row.key, row); });
    add(d.models); (d.daily || []).forEach(row => add(row.models)); add(d.undated && d.undated.models);
    return Array.from(rows.values());
  }
  function modelDataReady() {
    const d = U.data || {}, n = rangeDays();
    if (!Array.isArray(d.models)) return false;
    if (n == null) return true;
    if (!Array.isArray(d.daily)) return false;
    const from = startKey(n), to = todayKey();
    return d.daily.every(row => row.day < from || row.day > to || Array.isArray(row.models));
  }
  const bucketKey = row => modelDimension() ? modelKey(row) : engineOf(row);
  const bucketRows = row => modelDimension() ? row.models || [] : row.engines || [];
  const pickBucket = row => selectedKey() === 'all' || bucketKey(row) === selectedKey();
  const bucketLabel = key => { const row = modelDimension() && knownModels().find(row => row.key === key); return modelDimension() ? row ? modelLabel(row) + ' · ' + modelDetail(row) : '未记录模型' : engineLabel(key); };
  const bucketClass = key => seriesCls(modelDimension() ? (knownModels().find(row => row.key === key) || {}).engine : key);
  function hasServerUsage() { const totals = U.data && U.data.totals || {}; return number(totals.recordedTurns) != null || number(totals.unknownTurns) != null || FIELDS.some(key => number(totals[key]) != null); }
  function unknownScope() { return { ...blank(), turns: 0, unavailable: true }; }
  function promptInput(t) { return !t.unavailable ? number(t.promptInputTokens) : null; }
  // Paired counters describe eligible samples; coverage is a separate fact.
  function cacheCoverageFacts(t) {
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const read = count(t.cacheHitReadTokens), input = count(t.cacheHitInputTokens);
    const recorded = count(t.recordedTurns), unknown = count(t.unknownTurns), partial = count(t.partialTurns), missing = count(t.cacheHitUnknownTurns);
    const sum = recorded !== null && unknown !== null ? recorded + unknown : null;
    const total = t.turnCountKnown === false || !Number.isSafeInteger(sum) ? null : sum;
    const invalidValue = key => t[key] != null && count(t[key]) === null;
    const invalid = t.cacheSampleInvalid === true || ['cacheHitReadTokens', 'cacheHitInputTokens', 'recordedTurns', 'unknownTurns', 'partialTurns', 'cacheHitUnknownTurns'].some(invalidValue)
      || sum !== null && !Number.isSafeInteger(sum) || read !== null && input !== null && read > input
      || total !== null && missing !== null && missing > total || recorded !== null && partial !== null && partial > recorded
      || unknown !== null && missing !== null && missing < unknown;
    const coverageKnown = !t.unavailable && !invalid && !t.cachePairIncomplete && t.cacheCoverageKnown !== false && total !== null && missing !== null && partial !== null
      && (read !== null && input !== null || missing === total);
    const known = coverageKnown ? total - missing : null;
    const conflict = invalid || known === 0 && input !== null && input > 0;
    const rate = !t.unavailable && !conflict && !t.cachePairIncomplete && read !== null && input !== null && input > 0 ? (Math.round(read / input * 1000) / 10) + '%' : null;
    const complete = coverageKnown && !conflict && missing === 0 && unknown === 0 && partial === 0;
    const overall = complete && read !== null && input !== null ? input === 0 ? '—' : rate || '未知' : '未知';
    const coverage = conflict ? '缓存口径无效或冲突' : coverageKnown ? '缓存口径已知 ' + known + '/' + total + ' 轮 · 未知 ' + missing + ' 轮（缺失或无效）' : '缓存覆盖轮次未知';
    return { read, input, rate, overall, coverage, conflict, partial, coverageKnown };
  }
  function cacheHitText(t) { return cacheCoverageFacts(t).overall; }
  function cacheCoverageText(t) {
    const f = cacheCoverageFacts(t), parts = [];
    if (f.overall === '未知' && f.rate !== null) parts.push('已知样本命中率', f.rate, '已知样本缓存读取 ' + f.read + ' token', '样本逻辑输入 ' + f.input + ' token');
    parts.push(f.coverage);
    if (f.partial > 0) parts.push(f.partial + ' 轮用量不完整');
    if (f.overall === '未知') parts.push('总体命中率未知');
    return parts.join(' · ');
  }
  /** 当前筛选下的汇总；模型身份只使用后端提供的冻结分组。 */
  function scopeTotals(turns) {
    const d = U.data || {}, n = rangeDays(), acc = blank();
    if (modelDimension() && !modelDataReady()) return unknownScope();
    if (n == null) {
      if (modelDimension()) (d.models || []).forEach(row => { if (pickBucket(row)) addRec(acc, row); });
      else if (!Array.isArray(d.daily) && !hasServerUsage()) turns.forEach(x => { if (pickEngine(x.engine)) addTurn(acc, x.usage); });
      else addRec(acc, UI.engine === 'all' ? d.totals : (d.engines || []).find(x => engineOf(x) === UI.engine));
      acc.source = 'all';
    } else if (Array.isArray(d.daily)) {
      const from = startKey(n), to = todayKey();
      d.daily.forEach(row => {
        if (row.day < from || row.day > to) return;
        if (!modelDimension() && UI.engine === 'all') addRec(acc, row.totals || {});
        else bucketRows(row).forEach(x => { if (pickBucket(x)) addRec(acc, x); });
      });
      acc.source = 'daily';
    } else {
      turnsInRange(turns).forEach(x => { if (pickEngine(x.engine)) addTurn(acc, x.usage); });
      acc.source = 'legacy';
    }
    return finish(acc);
  }
  function modelTotals() {
    if (!modelDataReady()) return [];
    const d = U.data || {}, n = rangeDays(), map = new Map();
    const add = row => {
      const key = modelKey(row); if (!key || !pickBucket(row)) return;
      if (!map.has(key)) map.set(key, { ...blank(), key, model: row.model, modelName: row.modelName, engine: row.engine,
        sourceConnectionId: row.sourceConnectionId, sourceConnectionRevision: row.sourceConnectionRevision, sourceName: row.sourceName, basis: row.basis });
      else if (map.get(key).basis !== row.basis) map.get(key).basis = 'mixed';
      addRec(map.get(key), row);
    };
    if (n == null) (d.models || []).forEach(add);
    else { const from = startKey(n), to = todayKey(); (d.daily || []).forEach(row => { if (row.day >= from && row.day <= to) (row.models || []).forEach(add); }); }
    return Array.from(map.values()).map(finish);
  }
  /** 当前筛选下各智能体的汇总 */
  function engineTotals(turns) {
    const d = U.data || {}, n = rangeDays(), map = new Map();
    const get = (e) => { if (!map.has(e)) map.set(e, blank()); return map.get(e); };
    if (n == null) {
      if (!Array.isArray(d.daily) && !hasServerUsage()) turns.forEach(x => addTurn(get(x.engine), x.usage));
      else (d.engines || []).forEach(x => addRec(get(engineOf(x)), x));
    }
    else if (Array.isArray(d.daily)) {
      const from = startKey(n);
      d.daily.forEach((row) => { if (row.day >= from && row.day <= todayKey()) (row.engines || []).forEach((x) => addRec(get(engineOf(x)), x)); });
    } else turnsInRange(turns).forEach((x) => addTurn(get(x.engine), x.usage));
    return Array.from(map.entries()).filter(([e]) => pickEngine(e)).map(([engine, acc]) => Object.assign(finish(acc), { engine }));
  }
  /** 筛选菜单里的智能体：后端累计 + 每日 + 本地回合里出现过的 */
  function knownEngines(turns) {
    const d = U.data || {}, set = new Set();
    (d.engines || []).forEach((x) => set.add(engineOf(x)));
    (d.daily || []).forEach((row) => (row.engines || []).forEach((x) => set.add(engineOf(x))));
    turns.forEach((x) => set.add(x.engine));
    return Array.from(set).sort((a, b) => (a === 'unknown') - (b === 'unknown') || engineLabel(a).localeCompare(engineLabel(b)));
  }
  const engineLabel = (e) => (!e || e === 'unknown' ? '未记录智能体' : MH.engineName(e));
  /** 系列色跟着智能体走，不跟名次走 */
  const SERIES = { pi: 1, codex: 1, claude: 1, antigravity: 1, grok: 1, gemini: 1, kimi: 1, qwen: 1 };
  const seriesCls = (e) => 'us-k-' + (SERIES[e] ? e : 'other');

  /* ---------------- 格式 ---------------- */
  const r1 = (v) => Math.round(v * 10) / 10;
  const fmt = (n) => (n == null ? '未知' : kit().compact(n));
  const full = (n) => (n == null ? '' : kit().num(n) + ' token');
  const pctText = (p) => (p == null ? '未知' : p === 0 || p * 100 >= 10 ? Math.round(p * 100) + '%' : r1(p * 100) + '%');
  const rangeLabel = () => (RANGES.find((x) => x[0] === UI.range) || RANGES[1])[1];
  const VIEWS = [['overview', '总览'], ['detail', '调用明细'], ['models', '模型统计'], ['agents', '按智能体']];
  const VIEW_KEYS = VIEWS.map((v) => v[0]);
  const detailView = () => UI.view === 'detail';
  const scopeLabel = () => selectedKey() === 'all' ? '全部' + dimensionLabel() : modelDimension() ? modelLabel(knownModels().find((row) => row.key === UI.model) || {}) : engineLabel(UI.engine);
  /** 口径小按钮：悬停看完整说明，点击展开页底「口径说明」 */
  function infoBtn(text, label) {
    return '<button class="us-info" type="button" data-action="us-notes" data-tip="' + esc(text) + '" aria-label="' + esc((label ? label + '口径：' : '口径：') + text) + '">' + MH.icon('info') + '</button>';
  }
  /** 缓存口径全文（悬停提示与口径说明共用；内容即 cacheCoverageText，只把第一项接成一句） */
  const cacheTipText = (t) => cacheCoverageText(t).replace('已知样本命中率 · ', '已知样本命中率 ');

  /* ---------------- 本机已加载回合的结果与耗时（成功率、整轮平均输出、时段） ---------------- */
  function turnMatchesFilter(x, selectedModel) {
    if (!pickEngine(x.engine)) return false;
    if (!modelDimension() || UI.model === 'all') return true;
    if (!selectedModel || x.engine !== selectedModel.engine) return false;
    const m = x.m, evidence = m.resolvedModel;
    let model;
    if (Object.hasOwn(m, 'resolvedModel')) {
      model = ['engine-reported', 'catalog-current'].includes(evidence?.source) ? evidence.model : null;
    } else {
      model = [m.confirmedModel, m.model, !m.contextUsage?.bindingConflict && m.contextUsage?.model]
        .find(value => typeof value === 'string' && value.trim());
    }
    // Same frozen source/model key as the server's aggregate. Two connections
    // with the same model name can have different usage and response times.
    const bindings = [m.nativeRun, m, m.piContextSnapshot?.binding];
    const source = bindings.find(b => typeof b?.sourceConnectionId === 'string' && b.sourceConnectionId)?.sourceConnectionId || null;
    const revision = source && bindings.find(b => b?.sourceConnectionId === source &&
      Number.isSafeInteger(b.sourceConnectionRevision) && b.sourceConnectionRevision > 0)?.sourceConnectionRevision || null;
    return (typeof model === 'string' && model.trim() || null) === (selectedModel.model || null) &&
      source === (selectedModel.sourceConnectionId || null) && revision === (selectedModel.sourceConnectionRevision ?? null);
  }
  function localStats(turns) {
    const selected = modelDimension() && UI.model !== 'all' ? knownModels().find(row => row.key === UI.model) : null;
    const list = turnsInRange(turns).filter(x => turnMatchesFilter(x, selected));
    const s = { list, n: list.length, ok: 0, failed: 0, stopped: 0, live: 0, ms: [], out: 0, sec: 0 };
    list.forEach((x) => {
      s[resultOf(x)]++;
      const f = turnFacts(x);
      if (f.ms != null) s.ms.push(f.ms);
      if (f.output != null && f.ms != null && f.ms >= 1000) { s.out += f.output; s.sec += f.ms / 1000; }
    });
    const done = s.ok + s.failed + s.stopped;
    s.rate = done ? s.ok / done : null;
    s.speed = s.sec > 0 ? s.out / s.sec : null;
    const sorted = s.ms.slice().sort((a, b) => a - b), n = sorted.length;
    s.avg = n ? sorted.reduce((a, b) => a + b, 0) / n : null;
    s.median = n ? (n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2) : null;
    s.max = n ? sorted[n - 1] : null;
    return s;
  }
  function basisText(s, t) {
    if (!s.n) return '没有已加载的回合';
    const all = t && !t.unavailable && Number.isSafeInteger(t.turns) && t.turns > s.n ? '/' + t.turns : '';
    return '已加载 ' + s.n + all + ' 轮';
  }

  /* ---------------- 页头（标题 + 视图标签 + 状态 + 刷新）、筛选、KPI 带 ---------------- */
  function head() {
    const busy = U.status === 'loading';
    let live = '';
    if (U.status === 'error' && U.data) live = '<span class="us-live is-err" role="status"><i></i>读取用量失败，显示已缓存用量</span>';
    else if (U.status === 'loading' && U.data) live = '<span class="us-live"><span class="spinner spinner-sm"></span>正在刷新</span>';
    else if (U.at && U.status === 'ready') live = '<span class="us-live is-ok"><i></i>' + esc(MH.clockTime(U.at)) + ' 更新</span>';
    const tabs = '<nav class="us-tabs" role="tablist" aria-label="用量视图" data-glide="pill" data-glide-key="us-tabs">' + VIEWS.map(([v, label]) =>
      '<button class="us-tab" type="button" role="tab" data-action="us-view" data-view="' + v + '" data-k="view-' + v + '" aria-selected="' + (UI.view === v) + '">' + label + '</button>').join('') + '</nav>';
    return {
      key: 'head',
      html: '<header class="us-head" data-g="head"><div class="us-head-title">' + MH.sym('mod-usage', 28, 'chart') + '<h1 class="page-h1">用量</h1></div>' + tabs +
        '<div class="us-head-aside">' + live + '<button class="icon-btn us-refresh" type="button" data-action="us-refresh" data-k="refresh" data-tip="刷新" aria-label="刷新用量"' + (busy ? ' disabled' : '') + '>' +
        (busy && !U.data ? '<span class="spinner spinner-sm"></span>' : MH.icon('refresh')) + '</button></div></header>'
    };
  }
  function picker(action, k, icon, label, aria) {
    return '<button class="us-pick" type="button" data-action="' + action + '" data-k="' + k + '" aria-haspopup="menu" aria-expanded="false" aria-label="' + esc(aria) + '">' +
      icon + '<span class="us-pick-val">' + esc(label) + '</span>' + MH.icon('chevron-down', 'us-pick-chev') + '</button>';
  }
  function spacePickerHtml() {
    const hasTeams = allSpaces().length > 0 || (Array.isArray(U.data && U.data.bySpace) && U.data.bySpace.length > 1) || !!activeSpaceId();
    if (!hasTeams) return '';
    const want = activeSpaceId(), sp = activeSpaceObj(), label = spaceFilterLabel();
    const ic = want === 'personal' ? MH.icon('user')
      : sp && MH.spaces && typeof MH.spaces.teamGlyph === 'function' ? MH.spaces.teamGlyph(sp)
      : MH.icon('globe');
    return picker('us-space', 'f-space', ic, label, '按空间筛选，当前：' + label);
  }
  function filtersGroup() {
    const seg = '<div class="segmented us-range" role="group" aria-label="时间范围" data-glide="pill" data-glide-key="us-range">' + RANGES.map(([v, label]) =>
      '<button type="button" data-action="us-range" data-n="' + v + '" data-k="range-' + v + '" aria-pressed="' + (UI.range === v) + '">' + label + '</button>').join('') + '</div>';
    const zone = zoneOf();
    const spacePick = spacePickerHtml();
    if (detailView() && hasServerRequests()) {
      const reqs = allServerRequests();
      const mName = UI.reqModel === 'all' ? '全部模型' : UI.reqModel;
      const sName = UI.reqSource === 'all' ? '全部来源' : UI.reqSource;
      const r = RESULTS.find((x) => x[0] === UI.result) || RESULTS[0];
      const parts = [
        seg,
        ...(spacePick ? [spacePick] : []),
        picker('us-req-model', 'f-req-model', MH.icon('layers'), mName, '按模型筛选，当前：' + mName),
        picker('us-req-source', 'f-req-source', MH.icon('server'), sName, '按来源筛选，当前：' + sName),
        picker('us-result', 'f-result', MH.icon('filter'), r[1], '按结果筛选，当前：' + r[1])
      ];
      const totalN = Math.max(Number(U.data && U.data.totalRequests) || 0, reqs.length);
      const note = '<span class="us-filter-note">' + esc('共 ' + totalN + ' 条请求记录' + (zone ? ' · ' + zone : '')) + '</span>';
      return { key: 'filters', html: '<div class="us-filters" data-g="filters">' + parts.join('') + note + '</div>' };
    }
    const curE = !modelDimension() && UI.engine !== 'all' ? UI.engine : null;
    const eName = curE ? engineLabel(curE) : '全部智能体';
    const parts = [seg, ...(spacePick ? [spacePick] : []), picker('us-engine', 'f-engine', curE ? MH.tile(curE, 16) : MH.icon('users'), eName, '按智能体筛选，当前：' + eName)];
    if (UI.view === 'overview' || UI.view === 'models') {
      const row = modelDimension() && UI.model !== 'all' ? knownModels().find((x) => x.key === UI.model) : null;
      const mName = row ? modelLabel(row) : '全部模型';
      parts.push(picker('us-model', 'f-model', MH.icon('layers'), mName, '按模型筛选，当前：' + mName));
    }
    if (detailView()) {
      const r = RESULTS.find((x) => x[0] === UI.result) || RESULTS[0];
      parts.push(picker('us-result', 'f-result', MH.icon('filter'), r[1], '按结果筛选，当前：' + r[1]));
    }
    const right = UI.view === 'overview' || detailView() ? hydrateHtml() : '';
    return { key: 'filters', html: '<div class="us-filters" data-g="filters">' + parts.join('') + (right || (zone ? '<span class="us-filter-note">按 ' + esc(zone) + ' 归日</span>' : '')) + '</div>' };
  }
  /* 成功率、耗时、时段与调用明细来自会话消息；侧栏里的旧会话只有目录摘要。
     由用户点按读取这个范围里最近活跃的会话（最多 HYDRATE_MAX 个，4 个并行，逐个走 M.hydrateSession），不自动拉全部历史。 */
  const HY = { busy: false, done: 0, total: 0, failed: 0 };
  const HYDRATE_MAX = 40;
  function coldSessions() {
    if (!M.hydrateSession) return [];
    const n = rangeDays(), from = n == null ? null : startKey(n), zone = zoneOf(), list = [];
    const add = (s) => {
      if (!s || s._summary !== true || s._messageCount === 0) return;
      if (!matchesSpace(s)) return;
      const at = (M.activityAt ? M.activityAt(s) : s.lastActivityAt) || s.updatedAt || '';
      if (from && (!at || (dateKey(at, zone) || '') < from)) return;
      list.push({ s, at });
    };
    (M.sessions || []).forEach(add);
    if (M.children && typeof M.children.values === 'function') for (const s of M.children.values()) add(s);
    return list.sort((a, b) => String(b.at).localeCompare(String(a.at))).map((x) => x.s);
  }
  function hydrateHtml() {
    if (HY.busy) return '<span class="us-hy" role="status"><span class="spinner spinner-sm"></span>正在读取会话 ' + HY.done + '/' + HY.total + '</span>';
    const cold = coldSessions();
    if (!cold.length) return '';
    const n = Math.min(HYDRATE_MAX, cold.length);
    return '<button class="us-hy us-hy-btn" type="button" data-action="us-hydrate" data-k="hydrate" data-tip="' + esc('成功率、耗时、时段和调用明细来自会话消息。这个范围还有 ' + cold.length + ' 个会话只加载了摘要' + (cold.length > n ? '，本次读取最近的 ' + n + ' 个' : '')) + '">' +
      MH.icon('download') + '读取 ' + n + ' 个会话的明细</button>';
  }
  function kpiGroup(t, s) {
    if (!t) {
      const sk = '<div class="us-kpi is-skel"><span class="skeleton" style="width:52%;height:12px"></span><span class="skeleton" style="width:64%;height:24px"></span><span class="skeleton" style="width:78%;height:11px"></span></div>';
      return { key: 'kpi', html: '<section class="us-card us-kpis" data-g="kpi" aria-label="用量概览" aria-busy="true">' + sk.repeat(6) + '</section>' };
    }
    s = s || { n: 0 };
    const cell = (label, val, sub, o) => {
      o = o || {};
      const unknown = val === '未知' || val === '—';
      return '<div class="us-kpi"' + (o.tip ? ' title="' + esc(o.tip) + '"' : '') + '><div class="us-kpi-label"><i class="us-kdot ' + (o.dot || '') + '"></i>' + esc(label) + '</div>' + (o.info ? infoBtn(o.info, label) : '') +
        '<div class="us-kpi-val tnum' + (unknown ? ' is-unknown' : o.tone ? ' ' + o.tone : '') + '">' + esc(val) + '</div><div class="us-kpi-sub">' + (sub || '') + '</div></div>';
    };
    const turnsSub = t.unavailable ? '模型维度尚未返回' : [t.partialTurns ? t.partialTurns + ' 轮用量不完整' : '', t.unknownTurns ? t.unknownTurns + ' 轮没有返回用量' : ''].filter(Boolean).join(' · ') ||
      (t.turns ? '都返回了用量' : '这个范围没有回合');
    const inp = promptInput(t) ?? (!t.unavailable ? number(t.inputTokens) : null);
    const totalSub = t.unavailable || inp == null && t.outputTokens == null ? rangeLabel() + ' · ' + scopeLabel() :
      (promptInput(t) == null ? '输入 ' : '含缓存 ') + fmt(inp) + ' · 输出 ' + fmt(t.outputTokens);
    const cache = cacheCoverageFacts(t), hit = cache.overall;
    const covered = cache.coverageKnown ? '（' + (t.turns - t.cacheHitUnknownTurns) + '/' + t.turns + ' 轮）' : '';
    const cacheSub = hit === '未知' && cache.rate !== null ? '<span>已知样本命中率</span> <b>' + esc(cache.rate) + '</b>' + esc(covered)
      : hit === '未知' ? esc(cache.conflict ? '缓存口径无效或冲突' : '覆盖不完整，见口径') : esc('缓存读取 ÷ 完整输入');
    const basis = basisText(s, t), has = s.n > 0;
    const rateSub = has && (s.failed || s.stopped) ? esc('失败 ' + s.failed + ' · 中断 ' + s.stopped) : esc(basis);
    const c = t.costUsd;
    const cost = c == null ? '—' : '$' + c.toFixed(c >= 100 ? 0 : c >= 1 ? 2 : 4);
    return {
      key: 'kpi',
      html: '<section class="us-card us-kpis" data-g="kpi" aria-label="' + esc(rangeLabel() + '用量概览') + '">' +
        cell('回合数', t.unavailable || t.turnCountKnown === false || !Number.isSafeInteger(t.turns) ? '未知' : String(t.turns), esc(turnsSub), { dot: 'is-neutral' }) +
        cell('Token 总量', fmt(t.totalTokens), esc(totalSub), { dot: 'is-accent', tone: 'is-accent', tip: full(t.totalTokens) }) +
        cell('整轮平均输出', s.speed == null ? '—' : r1(s.speed) + ' t/s', esc(basis), { dot: 'us-k-speed', info: '输出 token ÷ 整轮耗时（开始到结束，含工具执行、审批与等待），不代表纯模型生成速度。只统计本机已加载会话里输出与耗时都已知的回合；' + basis + '。' }) +
        cell('成功率', s.rate == null ? '—' : r1(s.rate * 100) + '%', rateSub, { dot: 'is-ok', tone: 'is-ok', info: '成功 ÷（成功 + 失败 + 中断），进行中的回合不计入；来自本机已加载的会话消息，' + basis + '。' }) +
        cell('缓存命中率', hit, cacheSub, { dot: 'us-k-read', info: '缓存读取 ÷ 完整逻辑输入。' + cacheTipText(t) }) +
        cell('费用', cost, esc(t.unavailable ? '模型维度尚未返回' : c == null ? (t.turns ? '智能体未返回计价' : '没有回合') : '智能体原生返回'), { dot: 'us-k-usage' }) +
        '</section>'
    };
  }

  /* ---------------- Token 趋势 ---------------- */
  /** 「全部」要画的天数：daily（或旧服务的本地回合）覆盖到的最早一天到今天，最多 60 天 */
  function allSpan(turns) {
    const d = U.data || {}, today = todayKey();
    const keys = Array.isArray(d.daily) ? d.daily.map((r) => r.day) : turns.map((x) => x.day);
    const first = keys.filter((k) => k && k <= today).sort()[0];
    if (!first) return 7;
    const n = Math.round((keyToDate(today) - keyToDate(first)) / 864e5) + 1;
    return Math.max(7, Math.min(MAX_ALL_DAYS, n));
  }
  function displayDaily(n, turns) {
    const res = computeDaily(n), d = U.data || {}, keys = new Set(res.days.map(row => row.key));
    const counts = rows => rows.filter(pickBucket).reduce((sum, row) => sum + (row.recordedTurns || 0) + (row.unknownTurns || 0), 0);
    const byDay = new Map((Array.isArray(d.daily) ? d.daily : []).map(row => [row.day, row]));
    const days = res.days.map(day => {
      const acc = blank(), by = {};
      if (Array.isArray(d.daily)) {
        const row = byDay.get(day.key);
        if (row) {
          const rows = bucketRows(row).filter(pickBucket);
          if (!modelDimension() && UI.engine === 'all') addRec(acc, row.totals);
          else rows.forEach(row => addRec(acc, row));
          rows.forEach(row => { const key = bucketKey(row); if (key && number(row.totalTokens) != null) by[key] = (by[key] || 0) + row.totalTokens; });
        }
      } else turns.forEach(turn => {
        if (turn.day !== day.key || !pickEngine(turn.engine)) return;
        const one = blank(); addTurn(one, turn.usage); addTurn(acc, turn.usage);
        if (one.totalTokens != null) by[turn.engine] = (by[turn.engine] || 0) + one.totalTokens;
      });
      finish(acc);
      return { ...day, total: acc.totalTokens, input: promptInput(acc) ?? number(acc.inputTokens), output: acc.outputTokens, turns: acc.turns, unknownTurns: acc.unknownTurns, partialTurns: acc.partialTurns, by };
    });
    let undated = res.undated, older = res.older, undatedUnknown = false;
    if (Array.isArray(d.daily)) {
      older = d.daily.reduce((sum, row) => row.day < days[0].key && !keys.has(row.day) ? sum + (!modelDimension() && UI.engine === 'all' ? (row.totals?.recordedTurns || 0) + (row.totals?.unknownTurns || 0) : counts(bucketRows(row))) : sum, 0);
      if (modelDimension() || UI.engine !== 'all') {
        const records = modelDimension() ? d.undated && d.undated.models : d.undated && d.undated.engines;
        undatedUnknown = d.undatedTurns > 0 && !Array.isArray(records);
        undated = undatedUnknown ? null : counts(Array.isArray(records) ? records : []);
      }
    }
    return { ...res, days, undated, older, undatedUnknown };
  }
  /** 模型维度下，范围内有一天缺模型细分就不能画按日数据 */
  function modelDailyMissing(n) {
    const daily = U.data && U.data.daily;
    return modelDimension() && (!Array.isArray(daily) || daily.some(row => row.day >= startKey(n) && row.day <= todayKey() && !Array.isArray(row.models)));
  }
  function niceStep(max, count) {
    if (!(max > 0)) return 1;
    const raw = max / count;
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / pow;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
  }
  /** 堆叠柱：每段一个智能体（或模型），段间留 2.5px 底色缝，顶部圆角 + 高光细线 + 均值虚线 */
  function chartSvg(list, order, width, height) {
    const H = Math.max(180, Math.round(height || 240)), top = 22, bottom = 28, left = 46, right = 12;
    const pw = Math.max(120, width - left - right), ph = H - top - bottom;
    const max = list.reduce((m, d) => Math.max(m, d.value || 0), 0);
    const step = niceStep(max, 4);
    const ticks = [0];
    while (ticks[ticks.length - 1] < max && ticks.length < 7) ticks.push(r1(ticks[ticks.length - 1] + step));
    if (ticks.length < 2) ticks.push(step);
    const topV = ticks[ticks.length - 1];
    const slot = pw / list.length;
    const bw = Math.min(34, Math.max(5, Math.floor(slot * 0.50)));
    const base = top + ph;
    const every = Math.max(1, Math.ceil(44 / slot));
    const last = list.length - 1;
    let grid = '', cols = '', hits = '', labels = '';
    ticks.forEach((t) => {
      const yy = Math.round(top + ph - (t / topV) * ph) + 0.5;
      grid += '<line class="us-grid' + (t === 0 ? ' is-base' : '') + '" x1="' + left + '" x2="' + (width - right) + '" y1="' + yy + '" y2="' + yy + '"/>' +
        '<text class="us-tick" x="' + (left - 8) + '" y="' + (yy + 4) + '" text-anchor="end">' + esc(kit().compact(t)) + '</text>';
    });
    const nonZero = list.filter((d) => d.value > 0);
    let avgLine = '';
    if (list.length > 2 && nonZero.length > 1) {
      const avg = list.reduce((a, d) => a + (d.value || 0), 0) / list.length;
      if (avg > 0 && avg < topV) {
        const ay = r1(top + ph - (avg / topV) * ph);
        avgLine = '<line class="us-avg-line" x1="' + left + '" x2="' + (width - right) + '" y1="' + ay + '" y2="' + ay + '"/>' +
          '<text class="us-avg-lbl" x="' + (width - right - 2) + '" y="' + r1(ay - 5) + '" text-anchor="end">日均 ' + esc(kit().compact(Math.round(avg))) + '</text>';
      }
    }
    list.forEach((d, i) => {
      const cx = left + slot * i + slot / 2, x = r1(cx - bw / 2);
      if (d.value > 0) {
        const hAll = Math.max(4, (d.value / topV) * ph);
        const segs = d.segs.filter((s) => s.v > 0);
        let y = base, out = '';
        segs.forEach((s, j) => {
          const h = (s.v / d.value) * hAll, isTop = j === segs.length - 1;
          const gap = isTop || h < 5 ? 0 : 2.5, hh = Math.max(1.5, h - gap), yt = r1(y - h);
          if (isTop) {
            const r = Math.min(6, bw / 2, hh);
            out += '<path class="us-seg ' + s.cls + '" d="M' + x + ',' + r1(y) + 'V' + r1(yt + r) + 'A' + r + ',' + r + ' 0 0 1 ' + r1(x + r) + ',' + yt +
              'H' + r1(x + bw - r) + 'A' + r + ',' + r + ' 0 0 1 ' + r1(x + bw) + ',' + r1(yt + r) + 'V' + r1(y) + 'Z"/>';
            if (bw >= 12 && hh >= 6) {
              out += '<line class="us-seg-rim" x1="' + r1(x + r) + '" x2="' + r1(x + bw - r) + '" y1="' + r1(yt + 1) + '" y2="' + r1(yt + 1) + '"/>';
            }
          } else out += '<rect class="us-seg ' + s.cls + '" x="' + x + '" y="' + r1(y - hh) + '" width="' + bw + '" height="' + r1(hh) + '" rx="2"/>';
          y -= h;
        });
        if (list.length <= 10 && bw >= 16) {
          const ly = Math.max(11, r1(y - 6));
          out += '<text class="us-col-val" x="' + r1(cx) + '" y="' + ly + '" text-anchor="middle">' + esc(kit().compact(d.value)) + '</text>';
        }
        cols += '<g class="us-col" data-bar="' + i + '">' + out + '</g>';
      } else {
        cols += '<g class="us-col" data-bar="' + i + '"><rect class="us-bar-zero" x="' + x + '" y="' + (base - 2) + '" width="' + bw + '" height="2" rx="1"/></g>';
      }
      hits += '<rect class="us-hit" data-i="' + i + '" x="' + r1(left + slot * i) + '" y="' + top + '" width="' + r1(slot) + '" height="' + (ph + bottom) + '" tabindex="0" role="img" aria-label="' +
        esc(dayLabel(d, true) + '：' + (d.value ? kit().num(d.value) + ' token' : d.value == null && d.turns ? '总量未知' : '没有用量')) + '"/>';
      if (i % every === last % every) {
        labels += '<text class="us-xlabel' + (i === last ? ' is-today' : '') + '" x="' + r1(cx) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(dayLabel(d)) + '</text>';
      }
    });
    return '<svg class="us-chart" width="' + width + '" height="' + H + '" viewBox="0 0 ' + width + ' ' + H + '" role="group" aria-label="每日 token 用量，' + list.length + ' 天，按' + dimensionLabel() + '堆叠">' +
      grid + avgLine + cols + labels + hits + '</svg>';
  }
  function tableHtml(list) {
    const rows = list.slice().reverse().filter((d) => d.turns || d.value).map((d) => {
      const by = d.segs.filter((s) => s.v > 0).map((s) => s.name + ' ' + kit().compact(s.v)).join('、');
      const v = (n) => n == null ? '未知' : kit().num(n);
      return '<tr><th scope="row">' + esc(dayLabel(d, true)) + '</th><td>' + esc(v(d.value)) + '</td><td>' + esc(v(d.input)) +
        '</td><td>' + esc(v(d.output)) + '</td><td>' + (d.turns || '—') + '</td><td class="us-td-by">' + esc(by || '—') + '</td></tr>';
    }).join('');
    return '<div class="us-table-wrap"><table class="us-table"><thead><tr><th scope="col">日期</th><th scope="col">合计</th><th scope="col">输入</th><th scope="col">输出</th><th scope="col">回合</th><th scope="col">按' + dimensionLabel() + '</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="6" class="us-td-by">这个范围没有用量</td></tr>') + '</tbody></table></div>';
  }
  /** 图例：短名（模型带来源），完整归属放在 title */
  const bucketShort = (key) => {
    if (!modelDimension()) return engineLabel(key);
    const row = knownModels().find((x) => x.key === key);
    return row ? modelLabel(row) + (row.sourceName ? ' · ' + row.sourceName : '') : '未记录模型';
  };
  function legendHtml(order) {
    return '<div class="us-legend">' + order.map((e) => '<span class="us-legend-item ' + bucketClass(e) + '" title="' + esc(bucketLabel(e)) + '"><i class="us-sw"></i>' + esc(bucketShort(e)) + '</span>').join('') + '</div>';
  }
  function hbarsHtml(rows) {
    const list = rows.filter((r) => r.turns).sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0));
    const max = list.reduce((m, r) => Math.max(m, r.totalTokens || 0), 0);
    if (!list.length) return '';
    return '<div class="us-hbars" role="list" aria-label="今天各' + dimensionLabel() + '的用量">' + list.map((r) => {
      const pct = max && r.totalTokens ? Math.max(1.5, (r.totalTokens / max) * 100) : 0;
      const name = modelDimension() ? modelLabel(r) + ' · ' + modelDetail(r) : engineLabel(r.engine);
      return '<div class="us-hbar ' + seriesCls(r.engine) + '" role="listitem">' + MH.tile(r.engine, 20) + '<span class="us-hbar-name" title="' + esc(name) + '">' + esc(name) + '</span>' +
        '<span class="us-hbar-track" aria-hidden="true"><i style="width:' + r1(pct) + '%"></i></span>' +
        '<span class="us-hbar-val" title="' + esc(full(r.totalTokens)) + '">' + esc(fmt(r.totalTokens)) + '<span>' + r.turns + ' 轮</span></span></div>';
    }).join('') + '</div>';
  }
  function dimSeg() {
    return '<div class="segmented us-dim" role="group" aria-label="统计维度" data-glide="pill" data-glide-key="us-dim">' + [['engine', '按智能体'], ['model', '按模型']].map(([value, label]) =>
      '<button type="button" data-action="us-dimension" data-dimension="' + value + '" data-k="dim-' + value + '" aria-pressed="' + (UI.dimension === value) + '">' + label + '</button>').join('') + '</div>';
  }
  function trendCard(turns, engRows) {
    const tbl = (show) => show ? '<button class="icon-btn icon-btn-sm" type="button" data-action="us-table" data-k="table" aria-pressed="' + UI.table + '" data-tip="' + (UI.table ? '显示图表' : '以表格显示') + '" aria-label="以表格显示">' + MH.icon(UI.table ? 'chart' : 'list') + '</button>' : '';
    const card = (note, aside, body, foot) => '<section class="us-card us-trend" data-g="trend" aria-labelledby="us-t-trend"><div class="us-card-head"><h2 class="us-card-title" id="us-t-trend">Token 趋势' +
      (note ? '<span class="us-card-note">' + note + '</span>' : '') + '</h2><div class="us-card-aside">' + dimSeg() + aside + '</div></div>' + body + (foot ? '<p class="us-foot">' + foot + '</p>' : '') + '</section>';
    if (UI.range === 'today') {
      days = [];
      const body = hbarsHtml(engRows);
      return card('今天 · 按' + dimensionLabel(), '', body || '<div class="us-chart-empty">' + MH.icon('chart') + '<span>今天还没有用量</span></div>', '');
    }
    const n = UI.range === 'all' ? allSpan(turns) : UI.range;
    if (modelDailyMissing(n)) return card('按模型', '', '<div class="us-chart-empty">模型每日维度尚未返回，无法绘制这个范围的趋势。</div>');
    const res = displayDaily(n, turns);
    const totals = new Map();
    res.days.forEach((d) => Object.keys(d.by).forEach((e) => { totals.set(e, (totals.get(e) || 0) + d.by[e]); }));
    const order = Array.from(totals.keys()).sort((a, b) => totals.get(b) - totals.get(a));
    days = res.days.map((d) => {
      const segs = order.filter((e) => d.by[e] > 0).map((e) => ({ e, v: d.by[e], cls: bucketClass(e), name: bucketShort(e) }));
      const known = segs.reduce((s, x) => s + x.v, 0);
      if (d.total > known) segs.push({ e: 'other', v: d.total - known, cls: 'us-k-other', name: '未归属' });
      return Object.assign({}, d, { value: d.total, segs });
    });
    const any = days.some((d) => d.value > 0);
    const sum = days.reduce((s, d) => s + (d.value || 0), 0);
    const hasTurns = days.some((d) => d.turns);
    let body;
    const more = !hasTurns && res.older && UI.range !== 'all' ? '<button class="link-btn" type="button" data-action="us-range" data-n="all">查看全部</button>' : '';
    if (!any) body = '<div class="us-chart-empty">' + MH.icon('chart') + '<span>' + (hasTurns ? days.some((d) => d.turns && d.value == null) ? '已记录回合，但总量未知' : '已记录回合，合计 0 token' : '最近 ' + n + ' 天没有记录到用量' + (more ? '，更早有 ' + res.older + ' 轮' : '')) + '</span>' + more + '</div>';
    else if (UI.table) body = tableHtml(days);
    else body = (order.length ? legendHtml(order) : '') + '<div class="us-chart-wrap" data-chart>' + chartSvg(days, order, chartW || estimateWidth(), chartH) + '<div class="us-tip" role="status" hidden></div></div>';
    const notes = [];
    if (res.undatedUnknown) notes.push('未定日' + dimensionLabel() + '细分尚未返回，无法判断筛选后的无时间回合数');
    if (res.undated) notes.push(res.undated + ' 轮没有时间，未计入图表');
    if (UI.range === 'all' && res.older) notes.push('超过 ' + MAX_ALL_DAYS + ' 天的 ' + res.older + ' 轮未画出');
    const partial = days.reduce((s, d) => s + (d.partialTurns || 0), 0);
    if (partial) notes.push(partial + ' 轮用量不完整');
    return card(any ? esc('合计 ' + kit().compact(sum) + ' · ' + n + ' 天') : n + ' 天', tbl(any), body, notes.length ? esc(notes.join('；')) : '');
  }

  /* ---------------- Token 构成 ---------------- */
  function compCard(t) {
    const read = number(t.cachedInputTokens), write = number(t.cacheWriteInputTokens), inp = promptInput(t) ?? (!t.unavailable ? number(t.inputTokens) : null), out = number(t.outputTokens), fresh = number(t.freshInputTokens);
    const strictInp = promptInput(t);
    const missing = t.unknownTurns;
    const completeRecorded = t.turnCountKnown !== false && t.recordedTurns > 0 && !t.partialTurns &&
      t.inputBreakdownUnknownTurns === missing && t.outputUnknownTurns === missing && t.inputUnknownTurns === missing;
    const totalConflict = completeRecorded
      && strictInp != null && out != null && number(t.totalTokens) != null && t.totalTokens !== strictInp + out;
    const split = !t.unavailable && completeRecorded &&
      !totalConflict && [strictInp, fresh, read, write, out].every(value => value != null) && Number.isSafeInteger(strictInp + out) && Number.isSafeInteger(fresh + read + write) && fresh + read + write === strictInp;
    const cache = cacheCoverageFacts(t);
    const breakdownUnknown = t.turnCountKnown !== false && Number.isSafeInteger(t.turns)
      ? Math.max(
          Number.isSafeInteger(t.inputBreakdownUnknownTurns) ? t.inputBreakdownUnknownTurns : t.turns,
          Number.isSafeInteger(t.outputUnknownTurns) ? t.outputUnknownTurns : t.turns,
          Number.isSafeInteger(t.inputUnknownTurns) ? t.inputUnknownTurns : t.turns,
          Number.isSafeInteger(missing) ? missing : 0
        )
      : null;
    const sampleTurns = breakdownUnknown != null && t.turns > 0 ? Math.max(0, t.turns - breakdownUnknown) : 0;
    const sampleSplit = !split && !t.unavailable && !totalConflict && !cache.conflict && sampleTurns > 0 &&
      [fresh, read, write, out].every(value => value != null) && Number.isSafeInteger(fresh + read + write + out) && (fresh + read + write + out) > 0;
    const hasRing = split || sampleSplit;
    const parts = [['uncached', '未缓存输入', !totalConflict ? fresh : null], ['read', '缓存读取', read], ['write', '缓存写入', write], ['output', '输出', out]];
    const drawn = parts.filter(part => hasRing && part[2] > 0);
    const sum = drawn.reduce((s, p) => s + p[2], 0);
    const SIZE = 164, R = 57, SW = 12.5, C = 2 * Math.PI * R, GAP = drawn.length > 1 ? 4.5 : 0, mid = SIZE / 2;
    let ticks = '';
    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * Math.PI * 2, maj = i % 5 === 0;
      ticks += '<line class="us-donut-tick' + (maj ? ' is-maj' : '') + '" x1="' + r1(mid + Math.cos(a) * 71) + '" y1="' + r1(mid + Math.sin(a) * 71) +
        '" x2="' + r1(mid + Math.cos(a) * (maj ? 77.5 : 74.5)) + '" y2="' + r1(mid + Math.sin(a) * (maj ? 77.5 : 74.5)) + '"/>';
    }
    let off = 0, arcs = '';
    drawn.forEach((p) => {
      const len = (p[2] / sum) * C;
      const dash = Math.max(1.5, len - GAP);
      arcs += '<circle class="us-arc us-k-' + p[0] + '" r="' + R + '" cx="' + mid + '" cy="' + mid + '" stroke-width="' + SW + '" stroke-dasharray="' + r1(dash) + ' ' + r1(C) + '" stroke-dashoffset="' + r1(-off) + '"/>';
      off += len;
    });
    const share = split && sum ? read / sum : null;
    const sampleCenterVal = sampleSplit ? (cache.rate != null ? cache.rate : (sum ? pctText(read / sum) : null)) : null;
    const centerVal = split ? pctText(share) : (sampleCenterVal || '未知');
    const centerLabel = sampleSplit ? (cache.rate != null ? '已知样本命中率' : '已知样本缓存占比') : '缓存占已记录总量';
    const centerUnknown = !(split || sampleCenterVal);
    const center = '<div class="us-donut-mid"><div class="us-donut-val tnum' + (centerUnknown ? ' is-unknown' : '') + '">' + esc(centerVal) + '</div><div class="us-donut-label">' + esc(centerLabel) + '</div></div>';
    const donut = '<div class="us-donut"><svg width="' + SIZE + '" height="' + SIZE + '" viewBox="0 0 ' + SIZE + ' ' + SIZE + '" role="img" aria-label="' + esc('Token 构成：' + parts.map((p) => p[1] + ' ' + fmt(p[2])).join('，')) + '">' +
      ticks + '<circle class="us-donut-track" r="' + R + '" cx="' + mid + '" cy="' + mid + '" stroke-width="' + SW + '"/>' + arcs + '</svg>' + center + '</div>';
    const rows = '<div class="us-crows">' + parts.map((p) => {
      const v = p[2], pct = hasRing && v != null && sum ? v / sum : null;
      return '<div class="us-crow us-k-' + p[0] + '"><div class="us-crow-top"><i class="us-sw"></i><span class="us-crow-name">' + esc(p[1]) + '</span>' +
        '<span class="us-crow-val tnum' + (v == null ? ' is-unknown' : '') + '" title="' + esc(full(v)) + '">' + esc(fmt(v)) + '</span><span class="us-crow-pct tnum">' + esc(pct == null ? '' : pctText(pct)) + '</span></div>' +
        '<div class="us-crow-bar" aria-hidden="true"><i style="width:' + (pct == null ? 0 : r1(Math.max(pct > 0 ? 1 : 0, pct * 100))) + '%"></i></div></div>';
    }).join('') + '</div>';
    const badge = sampleSplit
      ? '<span class="us-comp-badge" title="' + esc('基于 ' + sampleTurns + '/' + t.turns + ' 轮有完整细分的已知样本绘制') + '">' + esc(sampleTurns + '/' + t.turns + ' 轮样本') + '</span>'
      : '';
    const note = totalConflict ? '分项与总量不一致，构成未知' : split && missing ? '已记录 ' + t.recordedTurns + '/' + t.turns + ' 轮' :
      !hasRing && (t.turns || t.unavailable) ? '部分回合细分不完整，构成未知' : '';
    const mini = (label, v, tip) => '<div class="us-kpi"' + (tip ? ' title="' + esc(tip) + '"' : '') + '><div class="us-kpi-label">' + esc(label) + '</div><div class="us-kpi-val tnum' + (v === '未知' ? ' is-unknown' : '') + '">' + esc(v) + '</div></div>';
    return '<section class="us-card us-compc" data-g="comp" aria-labelledby="us-t-comp"><div class="us-card-head"><h2 class="us-card-title" id="us-t-comp">Token 构成<span class="us-card-note">' + esc(rangeLabel()) + '</span></h2>' +
      (badge || (note ? '<span class="us-comp-note">' + esc(note) + '</span>' : '')) + '</div>' +
      (sum || [read, write, out].some(x => x != null && x > 0) ? '<div class="us-comp">' + donut + rows + '</div>' : '<div class="us-chart-empty">' + MH.icon('chart') + '<span>' + (t.turns ? '这个范围的 token 构成未知' : '这个范围没有用量') + '</span></div>') +
      '<div class="us-minis">' + mini('输入', fmt(inp), '完整逻辑输入（含缓存）· 缓存读取 ' + fmt(read) + ' · 缓存写入 ' + fmt(write)) + mini('输出', fmt(out), '推理输出 ' + fmt(t.reasoningOutputTokens)) +
      mini('推理', fmt(t.reasoningOutputTokens)) + mini('缓存写入', fmt(write)) + '</div></section>';
  }
  /** 两张淡底小卡：调用结果、调用耗时（本机已加载的回合） */
  function statsCard(s, t) {
    const has = s.n > 0;
    const cell = (label, val, cls) => '<div class="us-stat-cell"><span>' + esc(label) + '</span><b class="tnum' + (cls ? ' ' + cls : '') + '">' + esc(val) + '</b></div>';
    const box = (icon, title, cells) => '<div class="us-stat"><div class="us-stat-head">' + MH.icon(icon) + '<span>' + title + '</span></div><div class="us-stat-row">' + cells + '</div></div>';
    return '<div class="us-stats" title="' + esc('来自本机已加载的会话消息 · ' + basisText(s, t)) + '">' +
      box('check-circle', '调用结果', cell('成功', has ? String(s.ok) : '—', has ? 'is-ok' : '') + cell('失败', has ? String(s.failed) : '—', has && s.failed ? 'is-err' : '') + cell('中断', has ? String(s.stopped) : '—')) +
      box('clock', '整轮耗时', cell('平均', has ? durShort(s.avg) : '—') + cell('中位', has ? durShort(s.median) : '—') + cell('最长', has ? durShort(s.max) : '—')) + '</div>';
  }
  /** 小卡里的短耗时：秒 / 分（一位小数）/ 时 */
  function durShort(ms) {
    if (ms == null) return '—';
    const s = ms / 1000;
    return s < 60 ? (s < 10 ? r1(s) : Math.round(s)) + ' 秒' : s < 3600 ? r1(s / 60) + ' 分' : r1(s / 3600) + ' 时';
  }
  function duoGroup(t, turns, engRows, s) {
    return { key: 'duo', html: '<div class="us-duo" data-g="duo">' + trendCard(turns, engRows) + '<div class="us-side">' + compCard(t) + statsCard(s, t) + '</div></div>' };
  }

  /* ---------------- 使用分布：日历（每日 token）+ 时段（星期 × 小时的回合数） ---------------- */
  const WEEK_MON = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const WD = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  let clockFmt = null, clockZone = null;
  function clockOf(at, zone) {
    const d = new Date(at);
    if (!Number.isFinite(d.getTime())) return null;
    if (!zone) return { h: d.getHours(), w: (d.getDay() + 6) % 7 };
    if (!clockFmt || clockZone !== zone) { clockFmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23', weekday: 'short' }); clockZone = zone; }
    const p = Object.fromEntries(clockFmt.formatToParts(d).map((x) => [x.type, x.value]));
    return { h: Number(p.hour) % 24, w: WD[p.weekday] != null ? WD[p.weekday] : 0 };
  }
  const level = (v, max) => (!(v > 0) || !(max > 0) ? 0 : Math.min(4, 1 + Math.floor(Math.sqrt(v / max) * 3.999)));
  function distGroup(turns, s) {
    const WEEKS = 53, today = keyToDate(todayKey()), dow = (today.getDay() + 6) % 7, n = (WEEKS - 1) * 7 + dow + 1;
    let cal;
    if (modelDailyMissing(n)) cal = '<div class="us-chart-empty is-short">模型每日维度尚未返回，无法绘制日历。</div>';
    else {
      const res = displayDaily(n, turns), max = res.days.reduce((m, d) => Math.max(m, d.total || 0), 0);
      const starts = [];
      for (let w = 0; w < WEEKS; w++) {
        const first = res.days[w * 7];
        if (!first) break;
        const m = first.date.getMonth();
        if (!starts.length || starts[starts.length - 1].m !== m) starts.push({ w, m });
      }
      // 第一列多半是上个月的尾巴：离下一个月太近就不标，避免两个月名挤在一起
      if (starts.length > 1 && starts[1].w - starts[0].w < 3) starts.shift();
      const months = starts.map((x) => '<span style="grid-column:' + (x.w + 1) + ' / span 3">' + (x.m + 1) + '月</span>').join('');
      const cells = res.days.map((d) => {
        const unknown = d.turns && d.total == null;
        const tip = dayLabel(d, true) + ' · ' + (d.turns ? (unknown ? '总量未知' : kit().compact(d.total || 0) + ' token') + ' · ' + d.turns + ' 轮' : '没有用量');
        return '<i class="us-cal-c' + (unknown ? ' is-unknown' : ' l' + level(d.total, max)) + (d.ago === 0 ? ' is-today' : '') + '" data-tip="' + esc(tip) + '"></i>';
      }).join('');
      const active = res.days.filter((d) => d.turns).length;
      cal = '<div class="us-cal"><div class="us-cal-months" style="grid-template-columns:repeat(' + WEEKS + ',minmax(0,1fr))" aria-hidden="true">' + months + '</div>' +
        '<div class="us-cal-week" aria-hidden="true"><span>一</span><span></span><span>三</span><span></span><span>五</span><span></span><span>日</span></div>' +
        '<div class="us-cal-grid" role="img" aria-label="' + esc('近一年每日 token 用量日历，' + active + ' 天有用量') + '">' + cells + '</div></div>';
    }
    // 时段：本机已加载、有时间的回合
    const grid = Array.from({ length: 7 }, () => new Array(24).fill(0)), zone = zoneOf();
    let counted = 0;
    s.list.forEach((x) => { if (!x.at) return; const c = clockOf(x.at, zone); if (!c) return; grid[c.w][c.h]++; counted++; });
    const hmax = grid.reduce((m, row) => Math.max(m, ...row), 0);
    const hours =
      '<div class="us-hours"><div class="us-hours-axis" aria-hidden="true">' + [0, 6, 12, 18].map((h) => '<span style="grid-column:' + (h + 1) + ' / span 3">' + h + '</span>').join('') + '</div>' +
      '<div class="us-cal-week" aria-hidden="true">' + WEEK_MON.map((w, i) => '<span>' + (i % 2 === 0 || i === 6 ? w.slice(1) : '') + '</span>').join('') + '</div>' +
      '<div class="us-hours-grid" role="img" aria-label="' + esc('按星期和小时的回合数，' + counted + ' 轮') + '">' + grid.map((row, w) => row.map((v, h) =>
        '<i class="us-cal-c l' + level(v, hmax) + '" data-tip="' + esc(WEEK_MON[w] + ' ' + pad(h) + ':00–' + pad((h + 1) % 24) + ':00 · ' + (v ? v + ' 轮' : '没有回合')) + '"></i>').join('')).join('') + '</div></div>';
    const scale = '<span class="us-scale" aria-hidden="true">少<i class="us-cal-c l0"></i><i class="us-cal-c l1"></i><i class="us-cal-c l2"></i><i class="us-cal-c l3"></i><i class="us-cal-c l4"></i>多</span>';
    return {
      key: 'dist',
      html: '<section class="us-card us-sect us-distc" data-g="dist" aria-labelledby="us-t-dist"><div class="us-card-head"><h2 class="us-card-title" id="us-t-dist">使用分布</h2><div class="us-card-aside">' + scale + '</div></div>' +
        '<div class="us-dist"><div class="us-dist-block"><div class="us-dist-label">日历<span>' + esc(modelDimension() && UI.model !== 'all' ? scopeLabel() : '近一年 · 每日 Token · 不受时间筛选影响') + '</span></div>' + cal + '</div>' +
        '<div class="us-dist-block"><div class="us-dist-label">时段<span>' + esc(rangeLabel() + ' · 回合数 · 已加载 ' + counted + ' 轮') + '</span></div>' + hours + '</div></div></section>'
    };
  }

  /* ---------------- 按智能体 / 按任务（总览底部并排） ---------------- */
  function card(key, title, note, aside, body, foot) {
    return {
      key,
      html: '<section class="us-card us-sect" data-g="' + key + '" aria-labelledby="us-t-' + key + '"><div class="us-card-head"><h2 class="us-card-title" id="us-t-' + key + '">' + title +
        (note ? '<span class="us-card-note">' + note + '</span>' : '') + '</h2>' + (aside ? '<div class="us-card-aside">' + aside + '</div>' : '') + '</div>' + body +
        (foot ? '<p class="us-foot">' + foot + '</p>' : '') + '</section>'
    };
  }
  function agentsGroup(rows) {
    const list = rows.slice().sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0) || b.turns - a.turns);
    const sum = list.reduce((s, r) => s + (r.totalTokens || 0), 0);
    const numCell = (v, cls) => '<span class="is-num' + (cls ? ' ' + cls : '') + (v === '未知' ? ' is-dim' : '') + '" role="cell">' + esc(v) + '</span>';
    const headRow = '<div class="us-tbl-row us-tbl-head" aria-hidden="true"><span>' + dimensionLabel() + '</span><span class="is-num">总量</span><span>占比</span><span class="is-num is-opt2">输入</span><span class="is-num is-opt2">输出</span><span class="is-num">回合</span><span class="is-num is-opt">未返回</span></div>';
    const body = list.length ? '<div class="us-tbl us-agents-tbl" role="table" aria-label="按' + dimensionLabel() + '">' + headRow + list.map((r) => {
      const p = sum && r.totalTokens ? r.totalTokens / sum : r.totalTokens === 0 ? 0 : null;
      const rowInp = promptInput(r) ?? number(r.inputTokens);
      const name = modelDimension() ? modelLabel(r) + ' · ' + modelDetail(r) : engineLabel(r.engine);
      return '<div class="us-tbl-row ' + seriesCls(r.engine) + '" role="row"><span class="us-who" role="cell">' + MH.tile(r.engine, 22) + '<span class="us-who-name" title="' + esc(name) + '">' + esc(name) + '</span></span>' +
        '<span class="is-num is-strong" role="cell" title="' + esc(full(r.totalTokens)) + '">' + esc(fmt(r.totalTokens)) + '</span>' +
        '<span class="us-share" role="cell"><span class="us-share-track" aria-hidden="true"><i style="width:' + (p ? r1(Math.max(1.5, p * 100)) : 0) + '%"></i></span><span class="us-share-pct">' + esc(p == null ? '' : pctText(p)) + '</span></span>' +
        numCell(fmt(rowInp), 'is-opt2') + numCell(fmt(r.outputTokens), 'is-opt2') + numCell(String(r.turns)) +
        '<span class="is-num is-opt' + (r.unknownTurns ? '' : ' is-dim') + '" role="cell"' + (r.partialTurns ? ' title="' + esc(r.partialTurns + ' 轮用量不完整') + '"' : '') + '>' + esc(r.unknownTurns ? r.unknownTurns + ' 轮' : '—') + '</span></div>';
    }).join('') + '</div>' : '<div class="us-tbl-empty">这个范围没有' + dimensionLabel() + '用量</div>';
    const partial = list.reduce((s, r) => s + r.partialTurns, 0);
    return card('agents', '按' + dimensionLabel(), esc(rangeLabel() + ' · ' + list.length + ' 个'), '', body, partial ? esc(partial + ' 轮用量不完整') : '');
  }
  function tasksGroup(turns) {
    if (modelDimension()) return card('tasks', '按任务', '', '', '<div class="us-tbl-empty">当前模型维度只包含后端汇总；未提供任务归属，不从局部会话推算。</div>');
    const map = new Map();
    turnsInRange(turns).forEach((x) => {
      if (!pickEngine(x.engine)) return;
      const id = x.root.id;
      if (!map.has(id)) map.set(id, { s: x.root, total: null, turns: 0, engines: new Set(), last: null });
      const r = map.get(id), u = blank();
      addTurn(u, x.usage);
      r.turns++; r.engines.add(x.engine);
      if (u.totalTokens != null) r.total = (r.total || 0) + u.totalTokens;
      if (x.at && (!r.last || x.at > r.last)) r.last = x.at;
    });
    const list = Array.from(map.values()).sort((a, b) => (b.total || 0) - (a.total || 0) || String(b.last).localeCompare(String(a.last)));
    const top = list.slice(0, 8);
    const when = (iso) => (!iso ? '—' : MH.ago ? MH.ago(iso) : MH.clockTime(iso));
    const headRow = '<div class="us-tbl-row us-tbl-head" aria-hidden="true"><span>任务</span><span>智能体</span><span class="is-num">总量</span><span class="is-num is-opt">回合</span><span class="is-num is-opt">最后</span></div>';
    const body = top.length ? '<div class="us-tbl us-tasks-tbl" role="table" aria-label="按任务">' + headRow + top.map((r) => {
      const eng = Array.from(r.engines);
      return '<div class="us-tbl-row" role="row"><span role="cell" style="min-width:0"><a class="us-task-link" href="#/task/' + encodeURIComponent(r.s.id) + '">' + esc(r.s.title || '未命名任务') + '</a></span>' +
        '<span class="us-tiles" role="cell">' + eng.slice(0, 3).map((e) => MH.tile(e, 20)).join('') + '</span>' +
        '<span class="is-num is-strong" role="cell" title="' + esc(full(r.total)) + '">' + esc(fmt(r.total)) + '</span>' +
        '<span class="is-num is-opt" role="cell">' + r.turns + '</span><span class="is-num is-opt" role="cell">' + esc(when(r.last)) + '</span></div>';
    }).join('') + '</div>' : '<div class="us-tbl-empty">' + (turns.length ? '这个范围没有任务用量' : '本机还没有加载到带用量的任务') + '</div>';
    return card('tasks', '按任务', esc(list.length > 8 ? '前 8 个 · 共 ' + list.length + ' 个' : list.length + ' 个'), '', body, '');
  }
  function pairGroup(engRows, turns) {
    return { key: 'pair', html: '<div class="us-pair" data-g="pair">' + agentsGroup(engRows).html + tasksGroup(turns).html + '</div>' };
  }

  /* ---------------- 智能体视图：每个智能体一张卡 ---------------- */
  function agentCardsGroup(rows) {
    const list = rows.filter((r) => r.turns).sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0) || b.turns - a.turns);
    const sum = list.reduce((s, r) => s + (r.totalTokens || 0), 0);
    const d14 = computeDaily(14).days;
    const spark = (e) => {
      const vals = d14.map((d) => d.by[e] || 0), max = Math.max(0, ...vals), w = 112, h = 34, bw = w / vals.length;
      if (!(max > 0)) return '<span class="us-agent-spark is-empty">近 14 天没有用量</span>';
      return '<svg class="us-agent-spark" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="近 14 天每日用量">' + vals.map((v, i) => {
        const hh = v > 0 ? Math.max(2, (v / max) * h) : 2;
        return '<rect' + (v > 0 ? '' : ' class="is-zero"') + ' x="' + r1(i * bw + 1) + '" y="' + r1(h - hh) + '" width="' + r1(bw - 2) + '" height="' + r1(hh) + '" rx="1.5"/>';
      }).join('') + '</svg>';
    };
    const stat = (label, v) => '<div><span>' + esc(label) + '</span><b' + (v === '未知' || v === '—' ? ' class="is-unknown"' : '') + '>' + esc(v) + '</b></div>';
    const body = list.length ? '<div class="us-agent-grid">' + list.map((r) => {
      const p = sum && r.totalTokens ? r.totalTokens / sum : null;
      const inp = promptInput(r) ?? number(r.inputTokens);
      return '<article class="us-card us-agent ' + seriesCls(r.engine) + '">' +
        '<div class="us-agent-head">' + MH.tile(r.engine, 28) + '<span class="us-agent-name">' + esc(engineLabel(r.engine)) + '</span>' + (p != null ? '<span class="us-agent-share">' + esc(pctText(p)) + '</span>' : '') + '</div>' +
        '<div class="us-agent-main"><div class="us-agent-num"><div class="us-agent-val" title="' + esc(full(r.totalTokens)) + '">' + esc(fmt(r.totalTokens)) + '</div><div class="us-agent-sub">' + esc(rangeLabel() + ' · ' + r.turns + ' 轮') + '</div></div>' + spark(r.engine) + '</div>' +
        '<div class="us-agent-bar" aria-hidden="true"><i style="width:' + (p ? r1(Math.max(1.5, p * 100)) : 0) + '%"></i></div>' +
        '<div class="us-agent-stats">' + stat('输入', fmt(inp)) + stat('输出', fmt(r.outputTokens)) + stat('缓存命中', cacheHitText(r)) + stat('未返回', r.unknownTurns ? r.unknownTurns + ' 轮' : '—') + '</div></article>';
    }).join('') + '</div>' : '<div class="us-card"><div class="us-tbl-empty">这个范围没有智能体用量</div></div>';
    return { key: 'agents', html: '<section class="us-agents" data-g="agents" aria-label="按智能体"><div class="us-sect-head"><h2 class="us-card-title">按智能体<span class="us-card-note">' + esc(rangeLabel() + ' · ' + list.length + ' 个') + '</span></h2><span class="us-sect-aside">柱形为近 14 天每日用量</span></div>' + body + '</section>' };
  }

  /* ---------------- 模型统计视图 ---------------- */
  function modelsGroup() {
    if (!modelDataReady()) return card('models', '模型统计', '', '', '<div class="us-tbl-empty">模型维度尚未返回完整的当前范围数据，请刷新或更新后端；不会用本机局部会话重建。</div>');
    const list = modelTotals().filter((r) => r.turns).sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0) || b.turns - a.turns);
    const sum = list.reduce((s, r) => s + (r.totalTokens || 0), 0);
    const numCell = (v, cls, tip) => '<span class="is-num' + (cls ? ' ' + cls : '') + (v === '未知' || v === '—' ? ' is-dim' : '') + '" role="cell"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' + esc(v) + '</span>';
    const headRow = '<div class="us-tbl-row us-tbl-head" aria-hidden="true"><span>模型</span><span class="is-num">回合</span><span class="is-num">Token</span><span>占比</span><span class="is-num is-opt2">输入</span><span class="is-num is-opt2">输出</span><span class="is-num is-opt">缓存读取</span><span class="is-num">缓存命中率</span></div>';
    const body = list.length ? '<div class="us-tbl us-models-tbl" role="table" aria-label="模型统计">' + headRow + list.map((r) => {
      const p = sum && r.totalTokens ? r.totalTokens / sum : r.totalTokens === 0 ? 0 : null;
      const inp = promptInput(r) ?? number(r.inputTokens);
      const f = cacheCoverageFacts(r), hit = f.overall;
      return '<div class="us-tbl-row ' + seriesCls(r.engine) + '" role="row"><span class="us-who" role="cell">' + MH.tile(r.engine, 24) + '<span class="us-m-name"><span class="us-who-name" title="' + esc(modelLabel(r)) + '">' + esc(modelLabel(r)) + '</span>' +
        '<span class="us-m-sub" title="' + esc(modelDetail(r)) + '">' + esc(modelDetail(r)) + '</span></span></span>' +
        numCell(String(r.turns), '', r.unknownTurns ? r.unknownTurns + ' 轮没有返回用量' : '') +
        '<span class="is-num is-strong" role="cell" title="' + esc(full(r.totalTokens)) + '">' + esc(fmt(r.totalTokens)) + '</span>' +
        '<span class="us-share" role="cell"><span class="us-share-track" aria-hidden="true"><i style="width:' + (p ? r1(Math.max(1.5, p * 100)) : 0) + '%"></i></span><span class="us-share-pct">' + esc(p == null ? '' : pctText(p)) + '</span></span>' +
        numCell(fmt(inp), 'is-opt2') + numCell(fmt(r.outputTokens), 'is-opt2') + numCell(fmt(r.cachedInputTokens), 'is-opt') +
        numCell(hit, '', hit === '未知' ? cacheTipText(r) : '') + '</div>';
    }).join('') + '</div>' : '<div class="us-tbl-empty">这个范围没有模型用量</div>';
    const partial = list.reduce((s, r) => s + r.partialTurns, 0);
    return card('models', '模型统计', esc(rangeLabel() + ' · ' + list.length + ' 个'), '', body, partial ? esc(partial + ' 轮用量不完整') : '');
  }

  /* ---------------- 调用明细：每一轮一行（时间 / 任务 / 模型 / 结果 / Token / 缓存 / 耗时 / 速度） ----------------
     数据来自本机已加载的会话消息（与「按任务」同一份，同一轮只算一次）。 */
  const RESULTS = [['all', '全部结果'], ['ok', '成功'], ['failed', '失败'], ['stopped', '中断或停止'], ['live', '进行中']];
  const resultOf = (x) => {
    const st = (x.m && x.m.status) || (x.t && x.t.status) || '';
    if (st === 'completed') return 'ok';
    if (st === 'failed') return 'failed';
    if (['cancelled', 'interrupted', 'stopped', 'paused'].includes(st)) return 'stopped';
    if (['streaming', 'running', 'stopping', 'queued'].includes(st)) return 'live';
    return 'ok';
  };
  const RESULT_PILL = { ok: ['is-ok', '成功'], failed: ['is-err', '失败'], stopped: ['is-wait', '已中断'], live: ['is-run', '进行中'] };
  const hasServerRequests = () => Boolean(U.data && Array.isArray(U.data.requests));
  let hmsFmt = null, hmsZone = null;
  function hmsOfIso(iso, zone) {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '—';
    if (!zone) return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    if (!hmsFmt || hmsZone !== zone) {
      hmsFmt = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
      hmsZone = zone;
    }
    return hmsFmt.format(d);
  }
  function fmtReqTok(n) {
    if (n == null || !Number.isFinite(n)) return '—';
    if (n < 1000) return String(Math.round(n));
    if (n < 1e6) {
      const v = Math.round((n / 1e3) * 10) / 10;
      return (Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)) + 'K';
    }
    const v = n < 1e7 ? Math.round((n / 1e6) * 100) / 100 : Math.round((n / 1e6) * 10) / 10;
    return String(v) + 'M';
  }
  function fmtReqSec(ms) {
    if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
    const s = ms / 1000;
    if (s < 10) return s.toFixed(2) + ' s';
    if (s < 100) return s.toFixed(1) + ' s';
    const m = Math.floor(s / 60), rem = Math.round(s % 60);
    return m + 'm ' + pad(rem) + 's';
  }
  function allServerRequests() {
    const base = hasServerRequests() ? U.data.requests : [];
    const byId = new Map();
    base.forEach((r) => { if (r && r.id) byId.set(r.id, r); });
    const zone = zoneOf();
    const sessions = new Map((M.sessions || []).map((s) => [s.id, s]));
    if (M.children && typeof M.children.values === 'function') for (const s of M.children.values()) sessions.set(s.id, s);
    sessions.forEach((s) => {
      if (!matchesSpace(s)) return;
      (s.messages || []).forEach((m) => {
        if (!m || m.role !== 'agent' || m.laneSessionId) return;
        const obsList = m.execution && Array.isArray(m.execution.cacheObservations) ? m.execution.cacheObservations : [];
        if (!obsList.length) return;
        const effort = m.confirmedEffort || m.effort || s.effort || null;
        const engine = m.engine || s.engine || 'pi';
        obsList.forEach((obs) => {
          if (!obs || !obs.requestId) return;
          const prev = byId.get(obs.requestId);
          if (prev && prev.status !== 'live') return;
          const c = (obs.usage && obs.usage.counts) || {};
          const parts = [number(c.fresh), number(c.read), number(c.write)];
          const prompt = number(c.prompt) ?? (parts.every(value => value != null) ? number(parts.reduce((a, b) => a + b, 0)) : null);
          const outTok = number(c.output);
          const totTok = prompt != null && outTok != null ? number(prompt + outTok) : null;
          const readTok = number(c.read);
          const lat = obs.latency || {};
          const durMs = typeof lat.totalMs === 'number' && isFinite(lat.totalMs) && lat.totalMs >= 0 ? lat.totalMs : null;
          const textSample = Object.hasOwn(lat, 'firstOutputTextMs') ? lat.firstOutputTextMs
            : obs.usage?.ttft?.clientFirstTextMs ?? (lat.firstModelEventKind === 'text' ? lat.firstModelEventMs : null);
          const ttftMs = Number.isFinite(textSample) && textSample >= 0 ? textSample : null;
          const tps = outTok != null && outTok > 0 && durMs != null && durMs > 0 ? Math.round((outTok / (durMs / 1000)) * 10) / 10 : null;
          const st = (obs.bodyState === 'reading' || obs.bodyState === 'not_started')
            ? (['streaming', 'stopping'].includes(m.status) ? 'live' : ['interrupted', 'cancelled'].includes(m.status) ? 'stopped' : 'failed')
            : ['cancelled', 'interrupted'].includes(obs.bodyState) ? 'stopped'
            : ((obs.httpStatus != null && obs.httpStatus >= 400) || ['transport_failed', 'discarded_error'].includes(obs.bodyState)) ? 'failed' : 'ok';
          const srcId = (obs.identity && obs.identity.sourceId) || m.sourceConnectionId || s.sourceConnectionId || null;
          const srcObj = srcId && M.modelSource ? M.modelSource(srcId) : null;
          const srcName = (srcObj && srcObj.name) || m.modelSourceName || (prev && prev.sourceName) || srcId || (engine === 'pi' ? '未记录来源' : '原生账户');
          const atIso = obs.startedAt || (prev && prev.at) || m.finishedAt || m.startedAt || m.createdAt || null;
          byId.set(obs.requestId, {
            id: obs.requestId,
            kind: 'request',
            at: atIso,
            day: atIso ? dateKey(atIso, zone) : null,
            engine,
            model: (obs.identity && obs.identity.model) || m.confirmedModel || m.model || '未记录模型',
            effort,
            sourceId: srcId,
            sourceName: srcName,
            status: st,
            httpStatus: obs.httpStatus ?? null,
            totalTokens: totTok,
            inputTokens: prompt,
            outputTokens: outTok,
            reasoningTokens: number(obs.usage && obs.usage.reasoningTokens),
            cachedReadTokens: readTok,
            cacheWriteTokens: number(c.write),
            ttftMs,
            durationMs: durMs,
            tps,
            costUsd: prev ? prev.costUsd : null
          });
        });
      });
    });
    return Array.from(byId.values()).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || String(b.id || '').localeCompare(String(a.id || '')));
  }
  const reqModelOf = (r) => (r && typeof r.model === 'string' && r.model.trim() ? r.model.trim() : '未记录模型');
  const reqSourceOf = (r) => (r && typeof r.sourceName === 'string' && r.sourceName.trim() ? r.sourceName.trim() : (r && r.sourceId) || '未记录来源');
  function knownReqModels(reqs) {
    const counts = new Map();
    (reqs || []).forEach((r) => { const k = reqModelOf(r); counts.set(k, (counts.get(k) || 0) + 1); });
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id, count]) => ({ id, count }));
  }
  function knownReqSources(reqs) {
    const counts = new Map();
    (reqs || []).forEach((r) => { const k = reqSourceOf(r); counts.set(k, (counts.get(k) || 0) + 1); });
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id, count]) => ({ id, count }));
  }
  function filteredServerRequests(reqs) {
    const n = rangeDays(), zone = zoneOf();
    const from = n == null ? null : startKey(n), to = n == null ? null : todayKey();
    return (reqs || []).filter((r) => {
      if (from != null) {
        const d = r.day || (r.at ? dateKey(r.at, zone) : null);
        if (!d || d < from || d > to) return false;
      }
      if (UI.reqModel !== 'all' && reqModelOf(r) !== UI.reqModel) return false;
      if (UI.reqSource !== 'all' && reqSourceOf(r) !== UI.reqSource) return false;
      if (UI.result !== 'all' && (r.status || 'ok') !== UI.result) return false;
      return true;
    });
  }
  function requestCachePercent(r) {
    if (!(number(r.inputTokens) > 0) || number(r.cachedReadTokens) == null || r.cachedReadTokens > r.inputTokens) return null;
    return ((r.cachedReadTokens / r.inputTokens) * 100).toFixed(2) + '%';
  }
  function serverDetailGroup() {
    const all = allServerRequests(), rows = filteredServerRequests(all), size = UI.pageSize;
    const pages = Math.max(1, Math.ceil(rows.length / size));
    if (UI.page >= pages) UI.page = pages - 1;
    const slice = rows.slice(UI.page * size, UI.page * size + size);
    const zone = zoneOf();
    const th = (label, cls, tip) => '<span' + (cls ? ' class="' + cls + '"' : '') + (tip ? ' data-tip="' + esc(tip) + '"' : '') + '>' + label + '</span>';
    const headRow = '<div class="us-tbl-row us-tbl-head" aria-hidden="true">' +
      th('时间', 'is-center') + th('模型', 'is-center') + th('来源', 'is-center') + th('结果', 'is-center') +
      th('Token', 'is-center') + th('缓存', 'is-center', '缓存读取 ÷ 输入 Token') +
      th('耗时', 'is-center', '请求从发出开始计时，原生整轮从执行开始计时。首字计至收到首段正文。') + th('输出速度', 'is-center', '本行输出 Token ÷ 请求或整轮耗时') +
      th('本次费用', 'is-center') + '</div>';
    let prevDay = null;
    const body = slice.length ? '<div class="us-req-scroll"><div class="us-tbl us-req-tbl" role="table" aria-label="请求明细">' + headRow + slice.map((r) => {
      const iso = r.at, hasAt = Boolean(iso && Number.isFinite(Date.parse(iso)));
      const day = hasAt ? (r.day || dateKey(iso, zone)) : null;
      const slashDay = day ? day.replace(/-/g, '/') : '';
      const hms = hasAt ? hmsOfIso(iso, zone) : '—';
      const showDay = Boolean(slashDay && day !== prevDay);
      if (day) prevDay = day;
      const timeCell = '<span class="us-r-time" role="cell" title="' + esc(hasAt ? (slashDay ? slashDay + ' ' : '') + hms : '') + '"><b>' + esc(hms) + '</b>' + (showDay ? '<span>' + esc(slashDay) + '</span>' : '') + '</span>';
      const mName = reqModelOf(r), effort = r.effort ? String(r.effort).trim() : '';
      const modelCell = '<span class="us-r-model" role="cell"><b title="' + esc(mName) + '">' + esc(mName) + '</b>' +
        (effort ? '<i class="us-r-effort">' + esc(effort) + '</i>' : '') + '</span>';
      const sName = reqSourceOf(r);
      const srcCell = '<span class="us-r-src" role="cell" title="' + esc(sName) + '"><span>' + esc(sName) + '</span></span>';
      const stKey = RESULT_PILL[r.status] ? r.status : 'ok', pill = RESULT_PILL[stKey];
      const pillTip = r.httpStatus != null ? 'HTTP ' + r.httpStatus : '';
      const resCell = '<span class="us-r-cell" role="cell"' + (pillTip ? ' title="' + esc(pillTip) + '"' : '') + '><span class="us-d-pill ' + pill[0] + '">' + pill[1] + '</span></span>';
      const hasTok = r.totalTokens != null || r.inputTokens != null || r.outputTokens != null;
      const tokCell = !hasTok ? '<span class="us-r-cell is-dim" role="cell">—</span>'
        : '<span class="us-r-tok" role="cell" title="' + esc([r.totalTokens != null ? '总计 ' + full(r.totalTokens) : '', r.inputTokens != null ? '输入 ' + full(r.inputTokens) : '', r.outputTokens != null ? '输出 ' + full(r.outputTokens) : '', r.reasoningTokens > 0 ? '推理 ' + full(r.reasoningTokens) : ''].filter(Boolean).join(' · ')) + '">' +
          '<b>' + esc(fmtReqTok(r.totalTokens)) + '</b>' +
          '<span class="us-rt-in">↑ ' + esc(fmtReqTok(r.inputTokens)) + '</span>' +
          '<span class="us-rt-out-row"><span class="us-rt-out">↓ ' + esc(fmtReqTok(r.outputTokens)) + '</span>' +
          (r.reasoningTokens != null && r.reasoningTokens > 0 ? '<span class="us-rt-reason">' + MH.icon('info', 'ic-xs') + esc(fmtReqTok(r.reasoningTokens)) + '</span>' : '') +
          '</span></span>';
      const cachePct = requestCachePercent(r), hasCache = cachePct != null;
      const cacheTip = hasCache ? ('缓存读取 ' + full(r.cachedReadTokens) + ' / 输入 ' + full(r.inputTokens) + (r.cacheWriteTokens > 0 ? ' · 缓存写入 ' + full(r.cacheWriteTokens) : '')) : '';
      const cacheCell = !hasCache ? '<span class="us-r-cell is-dim" role="cell">—</span>'
        : '<span class="us-r-cache" role="cell" title="' + esc(cacheTip) + '"><b>' + esc(cachePct) + '</b><span class="us-rc-read' + (r.cachedReadTokens > 0 ? ' is-hit' : '') + '">' + MH.icon('database', 'ic-xs') + esc(fmtReqTok(r.cachedReadTokens)) + '</span></span>';
      const hasLat = r.ttftMs != null || r.durationMs != null;
      const latCell = !hasLat ? '<span class="us-r-cell is-dim" role="cell">—</span>'
        : '<span class="us-r-lat" role="cell">' +
          (r.ttftMs != null ? '<span class="us-rl-line" title="' + (r.kind === 'turn' ? '整轮执行开始至收到首段正文' : '请求发出至收到首段正文') + '"><i>' + (r.kind === 'turn' ? '整轮首字' : '请求首字') + '</i><b>' + esc(fmtReqSec(r.ttftMs)) + '</b></span>' : '') +
          (r.durationMs != null ? '<span class="us-rl-line"><i>耗时</i><b>' + esc(fmtReqSec(r.durationMs)) + '</b></span>' : '') +
          '</span>';
      const tpsCell = r.tps != null && Number.isFinite(r.tps)
        ? '<span class="us-r-tps" role="cell"><b>' + esc(r.tps.toFixed(1) + ' t/s') + '</b></span>'
        : '<span class="us-r-cell is-dim" role="cell">—</span>';
      const hasCost = typeof r.costUsd === 'number' && isFinite(r.costUsd);
      const costCell = hasCost
        ? '<span class="us-r-cost" role="cell"><b>$' + esc(r.costUsd.toFixed(r.costUsd >= 100 ? 0 : r.costUsd >= 1 ? 2 : 4)) + '</b></span>'
        : '<span class="us-r-cost is-unpriced" role="cell"><b>—</b><span>未定价</span></span>';
      return '<div class="us-tbl-row" role="row">' + timeCell + modelCell + srcCell + resCell + tokCell + cacheCell + latCell + tpsCell + costCell + '</div>';
    }).join('') + '</div></div>' : '<div class="us-tbl-empty">' + (all.length ? '这个范围没有符合筛选条件的请求记录' : '还没有记录到模型请求') + '</div>';
    const from = rows.length ? UI.page * size + 1 : 0, to = UI.page * size + slice.length;
    const foot = rows.length ? '<div class="us-dfoot"><div class="us-dfoot-left"><span class="us-dfoot-count">显示第 ' + from + ' - ' + to + ' 条，共 ' + rows.length + ' 条符合筛选</span>' +
      '<button class="btn btn-plain btn-sm us-csv-btn" type="button" data-action="us-csv" data-k="csv">' + MH.icon('download', 'ic-sm') + '导出筛选结果 CSV</button></div>' +
      '<div class="us-dfoot-actions">' +
      '<button class="us-pick us-pick-sm" type="button" data-action="us-pagesize" data-k="pagesize" aria-haspopup="menu" aria-expanded="false" aria-label="' + esc('每页条数，当前 ' + size) + '"><span class="us-pick-val">' + size + ' 条/页</span>' + MH.icon('chevron-down', 'us-pick-chev') + '</button>' +
      '<div class="us-pager"><button class="btn btn-plain btn-sm" type="button" data-action="us-page" data-d="-1" data-k="page-prev"' + (UI.page ? '' : ' disabled') + '>' + MH.icon('chevron-left', 'ic-sm') + '上一页</button>' +
      '<span class="us-pager-n">' + (UI.page + 1) + ' / ' + pages + '</span><button class="btn btn-plain btn-sm" type="button" data-action="us-page" data-d="1" data-k="page-next"' + (UI.page < pages - 1 ? '' : ' disabled') + '>下一页' + MH.icon('chevron-right', 'ic-sm') + '</button></div></div></div>' : '';
    return { key: 'detail', html: '<section class="us-card us-sect us-req-card" data-g="detail" aria-label="调用明细">' + body + foot + '</section>' };
  }
  function serverCsvOf() {
    const cell = (v) => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const head = ['时间', '模型', '推理强度', '来源', '结果', 'HTTP状态', '总Token', '输入Token', '输出Token', '推理Token', '缓存命中率', '缓存读取', '缓存写入', '首字耗时(秒)', '总耗时(秒)', '输出速度(t/s)', '本次费用(USD)', '统计口径'];
    const lines = filteredServerRequests(allServerRequests()).map((r) => {
      const pct = requestCachePercent(r) || '';
      const stKey = RESULT_PILL[r.status] ? r.status : 'ok';
      return [
        r.at || '',
        reqModelOf(r),
        r.effort || '',
        reqSourceOf(r),
        RESULT_PILL[stKey][1],
        r.httpStatus ?? '',
        r.totalTokens,
        r.inputTokens,
        r.outputTokens,
        r.reasoningTokens,
        pct,
        r.cachedReadTokens,
        r.cacheWriteTokens,
        r.ttftMs == null ? '' : (r.ttftMs / 1000).toFixed(2),
        r.durationMs == null ? '' : (r.durationMs / 1000).toFixed(2),
        r.tps == null ? '' : r.tps.toFixed(1),
        typeof r.costUsd === 'number' && isFinite(r.costUsd) ? r.costUsd : '',
        r.kind === 'turn' ? '整轮' : '单次请求'
      ].map(cell).join(',');
    });
    return '\ufeff' + [head.join(',')].concat(lines).join('\r\n');
  }
  function detailRows(turns) {
    return turnsInRange(turns).filter((x) => pickEngine(x.engine) && (UI.result === 'all' || resultOf(x) === UI.result))
      .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  }
  function turnFacts(x) {
    const acc = blank(); addTurn(acc, x.usage);
    const has = acc.recordedTurns > 0, u = x.usage || {};
    const start = Date.parse((x.m && x.m.startedAt) || (x.t && x.t.startedAt) || '');
    const end = Date.parse((x.m && x.m.finishedAt) || (x.t && x.t.finishedAt) || '');
    const ms = isFinite(start) && isFinite(end) && end >= start ? end - start : null;
    const out = has ? number(acc.outputTokens) : null;
    const prompt = has ? number(acc.promptInputTokens) : null, read = has ? number(acc.cachedInputTokens) : null;
    const hitInput = number(acc.cacheHitInputTokens), hitRead = number(acc.cacheHitReadTokens);
    return {
      total: has ? number(acc.totalTokens) : null, input: prompt != null ? prompt : has ? number(acc.inputTokens) : null, output: out,
      reasoning: has ? number(u.reasoningOutputTokens) : null, read, hit: !acc.cacheHitUnknownTurns && !acc.partialTurns && hitInput > 0 && hitRead != null && hitRead <= hitInput ? hitRead / hitInput : null,
      ms, speed: out && ms && ms >= 1000 ? out / (ms / 1000) : null, partial: has && acc.partialTurns > 0
    };
  }
  function secText(ms) { if (ms == null) return '—'; const s = ms / 1000; return s < 60 ? (s < 10 ? r1(s) : Math.round(s)) + ' s' : Math.floor(s / 60) + ' 分 ' + Math.round(s % 60) + ' 秒'; }
  function whenCell(iso) {
    if (!iso) return '<span class="us-d-time"><b>—</b><span>没有时间</span></span>';
    const d = new Date(iso), key = dateKey(iso, zoneOf()), today = todayKey();
    const y = keyToDate(today); y.setDate(y.getDate() - 1);
    const hms = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    const [yy, mm, dd] = key.split('-');
    const day = key === today ? '今天' : key === dayKey(y) ? '昨天' : yy === today.slice(0, 4) ? Number(mm) + '/' + Number(dd) : yy + '/' + Number(mm) + '/' + Number(dd);
    return '<span class="us-d-time"><b>' + hms + '</b><span>' + esc(day) + '</span></span>';
  }
  function detailGroup(turns) {
    if (hasServerRequests()) return serverDetailGroup();
    const rows = detailRows(turns), size = UI.pageSize;
    const pages = Math.max(1, Math.ceil(rows.length / size));
    if (UI.page >= pages) UI.page = pages - 1;
    const slice = rows.slice(UI.page * size, UI.page * size + size);
    const th = (label, cls, tip) => '<span' + (cls ? ' class="' + cls + '"' : '') + (tip ? ' data-tip="' + esc(tip) + '"' : '') + '>' + label + '</span>';
    const headRow = '<div class="us-tbl-row us-tbl-head" aria-hidden="true">' + th('时间') + th('任务') + th('智能体 · 模型') + th('结果') + th('Token', 'is-num') +
      th('缓存', 'is-num is-opt', '缓存读取 ÷ 完整逻辑输入') + th('整轮耗时', 'is-num is-opt2', '开始到结束，含工具执行、审批与等待') + th('整轮平均输出', 'is-num is-opt', '输出 token ÷ 整轮耗时，不代表纯模型生成速度') + '</div>';
    const body = slice.length ? '<div class="us-tbl us-detail-tbl" role="table" aria-label="调用明细">' + headRow + slice.map((x) => {
      const f = turnFacts(x), res = resultOf(x), pill = RESULT_PILL[res];
      const model = (x.m && (x.m.confirmedModel || x.m.model)) || (x.t && (x.t.confirmedModel || x.t.model)) || '';
      const effort = (x.m && x.m.effort) || (x.t && x.t.effort) || '';
      const sub = x.s !== x.root ? (x.s.title || '成员子任务') : M.projectLabel ? M.projectLabel(x.root.project) : '';
      const tok = f.total == null ? '<span class="is-num is-dim" role="cell">' + (x.usage ? '未知' : '未返回') + '</span>'
        : '<span class="is-num us-d-tok" role="cell" title="' + esc(full(f.total)) + '"><b>' + esc(kit().compact(f.total)) + '</b>' +
          '<span>' + MH.icon('arrow-up', 'ic-xs') + esc(fmt(f.input)) + ' ' + MH.icon('arrow-down', 'ic-xs') + esc(fmt(f.output)) + '</span></span>';
      const cache = f.hit == null ? '<span class="is-num is-opt is-dim" role="cell">—</span>'
        : '<span class="is-num is-opt us-d-tok" role="cell"><b>' + esc(pctText(f.hit)) + '</b><span>读 ' + esc(kit().compact(f.read)) + '</span></span>';
      return '<div class="us-tbl-row" role="row">' + '<span role="cell">' + whenCell(x.at) + '</span>' +
        '<span class="us-d-task" role="cell"><a class="us-task-link" href="#/task/' + encodeURIComponent(x.root.id) + '">' + esc(x.root.title || '未命名任务') + '</a><span>' + esc(sub || '') + '</span></span>' +
        '<span class="us-who" role="cell">' + MH.tile(x.engine, 22) + '<span class="us-d-model"><span class="us-who-name" title="' + esc(model || '默认模型') + '">' + esc(model || '默认模型') + '</span><span>' + esc(engineLabel(x.engine)) +
        (effort ? '<i class="us-chip">' + esc(MH.effortLabel(effort)) + '</i>' : '') + '</span></span></span>' +
        '<span role="cell"><span class="us-d-pill ' + pill[0] + '">' + pill[1] + '</span></span>' + tok + cache +
        '<span class="is-num is-opt2" role="cell">' + esc(secText(f.ms)) + '</span>' +
        '<span class="is-num is-opt' + (f.speed == null ? ' is-dim' : '') + '" role="cell">' + esc(f.speed == null ? '—' : r1(f.speed) + ' t/s') + '</span></div>';
    }).join('') + '</div>' : '<div class="us-tbl-empty">' + (turns.length ? '这个范围没有符合条件的调用' : '本机还没有加载到调用记录') + (coldSessions().length ? '<div class="us-tbl-empty-act">' + hydrateHtml() + '</div>' : '') + '</div>';
    const from = rows.length ? UI.page * size + 1 : 0, to = UI.page * size + slice.length;
    const foot = rows.length ? '<div class="us-dfoot"><span class="us-dfoot-count">第 ' + from + '–' + to + ' 条，共 ' + rows.length + ' 条</span><div class="us-dfoot-actions">' +
      '<button class="btn btn-plain btn-sm" type="button" data-action="us-csv" data-k="csv">' + MH.icon('download', 'ic-sm') + '导出 CSV</button>' +
      '<button class="us-pick us-pick-sm" type="button" data-action="us-pagesize" data-k="pagesize" aria-haspopup="menu" aria-expanded="false" aria-label="' + esc('每页条数，当前 ' + size) + '"><span class="us-pick-val">每页 ' + size + ' 条</span>' + MH.icon('chevron-down', 'us-pick-chev') + '</button>' +
      '<div class="us-pager"><button class="btn btn-plain btn-sm" type="button" data-action="us-page" data-d="-1" data-k="page-prev"' + (UI.page ? '' : ' disabled') + '>' + MH.icon('chevron-left', 'ic-sm') + '上一页</button>' +
      '<span class="us-pager-n">' + (UI.page + 1) + ' / ' + pages + '</span><button class="btn btn-plain btn-sm" type="button" data-action="us-page" data-d="1" data-k="page-next"' + (UI.page < pages - 1 ? '' : ' disabled') + '>下一页' + MH.icon('chevron-right', 'ic-sm') + '</button></div></div></div>' : '';
    return card('detail', '调用明细', esc(rangeLabel() + ' · ' + rows.length + ' 条'), '', body + foot, '');
  }
  function csvOf(turns) {
    if (hasServerRequests()) return serverCsvOf();
    const cell = (v) => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const head = ['时间', '任务', '智能体', '模型', '推理强度', '结果', '总 token', '输入', '输出', '推理输出', '缓存读取', '缓存命中率', '整轮耗时（秒）', '整轮平均输出（t/s）'];
    const lines = detailRows(turns).map((x) => {
      const f = turnFacts(x);
      return [x.at || '', x.root.title || '', engineLabel(x.engine), (x.m && (x.m.confirmedModel || x.m.model)) || (x.t && x.t.model) || '', (x.m && x.m.effort) || '',
        RESULT_PILL[resultOf(x)][1], f.total, f.input, f.output, f.reasoning, f.read, f.hit == null ? '' : r1(f.hit * 100) + '%', f.ms == null ? '' : r1(f.ms / 1000), f.speed == null ? '' : r1(f.speed)].map(cell).join(',');
    });
    return '\ufeff' + [head.join(',')].concat(lines).join('\r\n');
  }

  /** 按空间（后端 bySpace，累计口径，不受时间筛选影响）；选择「全部空间」且有团队空间时显示 */
  function spacesGroup() {
    const d = U.data || {};
    if (activeSpaceId() || !Array.isArray(d.bySpace) || d.bySpace.length < 2) return null;
    // 只累加已知值：全未知保持 null（显示「未知」），不当 0
    const rows = d.bySpace.map((r) => { const t = blank(); addRec(t, r.totals || {}); return { r, t: finish(t) }; });
    const sum = rows.reduce((s, x) => s + (x.t.totalTokens || 0), 0);
    const headRow = '<div class="us-tbl-row us-tbl-head" aria-hidden="true"><span>空间</span><span class="is-num">总量</span><span>占比</span><span class="is-num">回合</span></div>';
    const body = '<div class="us-tbl us-space-tbl" role="table" aria-label="按空间">' + headRow + rows.map(({ r, t }) => {
      const sp = r.spaceId && MH.spaces ? MH.spaces.byId(r.spaceId) : null;
      const icon = r.spaceId ? (sp ? MH.spaces.teamGlyph(sp) : '<span class="sp-glyph" style="--tc:var(--text-4)">' + esc(MH.spaces.glyphOf(r.name)) + '</span>') : '<span class="rail-me">' + MH.icon('user') + '</span>';
      const p = sum && t.totalTokens ? t.totalTokens / sum : t.totalTokens === 0 ? 0 : null;
      return '<div class="us-tbl-row" role="row"><span class="us-space-who" role="cell">' + icon + '<span>' + esc(r.name || (r.spaceId ? '团队空间' : '个人空间')) + '</span></span>' +
        '<span class="is-num is-strong" role="cell" title="' + esc(full(t.totalTokens)) + '">' + esc(t.turns ? fmt(t.totalTokens) : '—') + '</span>' +
        '<span class="us-share" role="cell"><span class="us-share-track" aria-hidden="true"><i style="width:' + (p ? r1(Math.max(1.5, p * 100)) : 0) + '%"></i></span><span class="us-share-pct">' + esc(p == null || !t.turns ? '' : pctText(p)) + '</span></span>' +
        '<span class="is-num' + (t.turns ? '' : ' is-dim') + '" role="cell"' + (t.unknownTurns ? ' title="' + esc(t.unknownTurns + ' 轮没有返回用量') + '"' : '') + '>' + t.turns + '</span></div>';
    }).join('') + '</div>';
    return card('spaces', '按空间', '累计 · ' + rows.length + ' 个', '', body, '按对话所在的空间归属，累计全部时间，不受筛选影响。');
  }

  /* ---------------- 账户配额 ---------------- */
  function loginCmd(engine) {
    const h = (M.harnesses || []).find((x) => x.id === engine);
    return (h && h.loginCmd) || (engine === 'codex' ? 'codex login' : engine === 'grok' ? 'grok login' : engine === 'antigravity' ? 'agy' : '');
  }
  function quotaProblem(acc) {
    const e = acc.error || {};
    const msg = String(e.message || ''), code = String(e.code || '');
    const name = acc.engine && acc.engine !== 'unknown' ? MH.engineName(acc.engine) : '账户';
    if (/token_revoked|invalidated oauth|401 unauthorized/i.test(msg) || code === 'AUTH_EXPIRED') return { text: name + ' 登录已失效，请在终端重新登录', cmd: loginCmd(acc.engine), tone: 'wait', settings: true };
    if (code === 'NOT_LOGGED_IN') return { text: name + ' 还没有登录，请在终端登录', cmd: loginCmd(acc.engine), tone: 'wait', settings: true };
    if (/timeout|timed out|aborted/i.test(msg) || code === 'TIMEOUT') return { text: '查询超时，稍后再试', retry: true };
    if (code === 'UNSUPPORTED' || code === 'QUOTA_UNSUPPORTED') return { text: '这个智能体没有可查询的账户配额' };
    if (code === 'NO_RATE_LIMITS' || code === 'NO_GROK_QUOTA' || code === 'NO_ANTIGRAVITY_QUOTA') return { text: '账户没有返回配额信息', retry: true };
    if (/ENOTFOUND|ECONNREFUSED|fetch failed|network/i.test(msg)) return { text: '连不上账户服务，检查网络后重试', retry: true };
    return { text: '查询失败：' + (msg ? msg.split('\n')[0].slice(0, 120) : code || '未知原因'), retry: true };
  }
  function resetText(w) {
    const iso = w.resetsAtIso || (w.resetsAt ? new Date(Number(w.resetsAt) * 1000).toISOString() : null);
    if (!iso) return '';
    const diff = Date.parse(iso) - Date.now();
    if (!isFinite(diff)) return '';
    if (diff <= 0) return '已到重置时间';
    const mins = Math.round(diff / 60000);
    if (mins < 60) return mins + ' 分钟后重置';
    const hours = Math.round(mins / 60);
    if (hours < 48) return hours + ' 小时后重置';
    return Math.round(hours / 24) + ' 天后重置';
  }
  function winLabel(w) {
    const qh = MH.usagePeek && MH.usagePeek.quotaHelpers;
    if (qh && qh.windowTitle) return qh.windowTitle(w);
    const mins = Number(w && w.windowDurationMins);
    if (mins === 10080 || w?.windowLabel === '7d') return '每周限额';
    if (mins === 300 || w?.windowLabel === '5h') return '5 小时限额';
    const m = String(w.windowLabel || '').match(/^(\d+(?:\.\d+)?)([mhd])$/);
    if (m) return m[1] + ' ' + { m: '分钟', h: '小时', d: '天' }[m[2]] + '限额';
    if (w.kind === 'period') return '本周期限额';
    return w.kind === 'secondary' ? '长周期限额' : '短周期限额';
  }
  function quotaDataNow() {
    if (Q.data) return Q.data;
    if (MH.usagePeek && typeof MH.usagePeek.quota === 'function') {
      const cached = MH.usagePeek.quota();
      if (cached && ((cached.accounts || []).length || cached.fetchedAt)) return cached;
    }
    if (U.data && Array.isArray(U.data.accounts) && U.data.accounts.length) {
      return { accounts: U.data.accounts, fetchedAt: U.data.quotaFetchedAt || null };
    }
    return null;
  }
  function accountCredBadge(engine) {
    const qh = MH.usagePeek && MH.usagePeek.quotaHelpers;
    const c = qh && qh.credOf ? qh.credOf(engine) : null;
    if (!c || !c.detail) return '';
    const txt = [c.email, c.source].filter(Boolean).join(' · ') || c.detail;
    return '<span class="us-acct-cred" title="' + esc('本机凭证：' + c.detail) + '">' + MH.icon('key', 'ic-xs') + '<span>' + esc(txt) + '</span></span>';
  }
  function planBadgeForQuota(acc, id) {
    if (!acc || !MH.planBadge || typeof MH.planBadge.render !== 'function') return '';
    let target = acc;
    if (id === 'antigravity' && MH.agyAccounts && typeof MH.agyAccounts.snapshot === 'function') {
      const snap = MH.agyAccounts.snapshot();
      const list = Array.isArray(snap.accounts) ? snap.accounts : [];
      const accId = acc.accountId ? String(acc.accountId).trim() : '';
      const email = acc.email ? String(acc.email).trim().toLowerCase() : '';
      let matched = null;
      if (accId) matched = list.find((a) => a && a.id === accId) || null;
      if (!matched && email) matched = list.find((a) => a && a.email && String(a.email).trim().toLowerCase() === email) || null;
      if (matched) target = Object.assign({}, acc, matched);
    }
    return MH.planBadge.render(target, { compact: true });
  }
  function accountBlock(acc) {
    const k = kit();
    const qh = MH.usagePeek && MH.usagePeek.quotaHelpers;
    const id = acc.engine && acc.engine !== 'unknown' ? acc.engine : null;
    const name = id ? MH.engineName(id) : '未知账户';
    const wins = acc.windows || [];
    const names = new Set(wins.map((w) => w.name));
    let body = '';
    if (wins.length) {
      body = wins.map((w) => {
        const info = qh && qh.remainingInfo ? qh.remainingInfo(w) : (() => {
          const used = w.usedPercent != null ? Number(w.usedPercent) : null;
          const rem = w.remainingPercent != null ? Number(w.remainingPercent) : (used == null ? null : Math.max(0, Math.round((100 - used) * 10) / 10));
          const reached = Boolean(w.reached || (rem != null && rem <= 0));
          return { used, rem, reached, text: rem == null ? '未知' : reached ? '已用完' : '剩余 ' + (Math.round(rem * 10) / 10) + '%' };
        })();
        const label = (names.size > 1 && w.name ? w.name + ' · ' : '') + winLabel(w);
        const low = info.rem != null && info.rem <= 15;
        const pct = info.rem == null ? 0 : Math.min(100, Math.max(info.rem > 0 ? 1.5 : 0, info.rem));
        const tip = [label, info.text, info.used != null ? '已用 ' + (Math.round(info.used * 10) / 10) + '%' : '', resetText(w), w.groupDescription || w.description || ''].filter(Boolean).join(' · ');
        return '<div class="us-win' + (names.size > 1 ? ' is-named' : '') + '" title="' + esc(tip) + '"><span class="us-win-label">' + esc(label) + '</span>' +
          '<div class="us-meter' + (info.reached ? ' is-full' : low ? ' is-low' : '') + '" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + (info.rem == null ? 0 : info.rem) + '" aria-label="' + esc(name + ' ' + label + ' ' + info.text) + '"><i style="width:' + pct + '%"></i></div>' +
          '<span class="us-win-val' + (info.reached ? ' is-full' : low ? ' is-low' : '') + '">' + esc(info.text) + '</span><span class="us-win-reset">' + esc(resetText(w)) + '</span></div>';
      }).join('');
    } else {
      const p = quotaProblem(acc);
      body = '<div class="us-qerr' + (p.tone === 'wait' ? ' is-wait' : '') + '" role="alert">' + MH.icon(p.tone === 'wait' ? 'alert-circle' : 'info', 'us-qerr-ic') +
        '<div class="us-qerr-main"><div class="us-qerr-text">' + esc(p.text) + '</div>' +
        (p.cmd && k.cmd ? '<div class="us-qerr-cmd">' + k.cmd(p.cmd, '复制登录命令') + (p.settings && id ? '<a class="link-btn" href="#/settings/agents/' + encodeURIComponent(id) + '">' + esc(name) + ' 设置</a>' : '') + '</div>' : '') + '</div>' +
        (p.retry ? '<button class="btn btn-secondary btn-sm" type="button" data-action="us-quota-retry">' + MH.icon('refresh') + '重试</button>' : '') + '</div>';
    }
    const extraParts = [];
    const credLabel = qh && qh.creditsLabel ? qh.creditsLabel(acc) : null;
    if (credLabel) extraParts.push('<span class="us-acct-pill">' + esc(credLabel) + '</span>');
    if (acc.resetCredits && Number(acc.resetCredits.availableCount) > 0) {
      extraParts.push('<span class="us-acct-pill">可用重置 ' + esc(String(acc.resetCredits.availableCount)) + ' 次</span>');
    }
    if (Array.isArray(acc.products) && acc.products.length) {
      acc.products.forEach((p) => {
        if (p && p.product && p.usedPercent != null) extraParts.push('<span class="us-acct-pill">' + esc(p.product + ' 已用 ' + Math.round(p.usedPercent) + '%') + '</span>');
      });
    }
    const u = acc.usage;
    const stats = u ? [u.todayTokens != null ? '今天 ' + k.compact(u.todayTokens) : '', u.peakDailyTokens != null ? '单日最高 ' + k.compact(u.peakDailyTokens) : '',
      u.lifetimeTokens != null ? '累计 ' + k.compact(u.lifetimeTokens) : ''].filter(Boolean) : [];
    const srcText = qh && qh.sourceTitle ? qh.sourceTitle(acc) : (acc.planLabel ? '你的 ' + acc.planLabel + ' 套餐' : '');
    const planBadgeHtml = planBadgeForQuota(acc, id);
    const resetHtml = qh && typeof qh.resetCreditsHtml === 'function' ? qh.resetCreditsHtml(acc) : '';
    return '<div class="us-acct">' +
      '<div class="us-acct-head">' + (id ? MH.tile(id, 24) : '<span class="tile tile-24 st-src-tile">' + MH.icon('user') + '</span>') +
      '<span class="us-acct-name">' + esc(name) + '</span>' +
      planBadgeHtml +
      (srcText ? '<span class="pill pill-outline">' + esc('额度来源：' + srcText) + '</span>' : '') +
      (id ? accountCredBadge(id) : '') +
      (id === 'antigravity' && acc.email ? '<span class="us-acct-cred">' + MH.icon('user', 'ic-xs') + '<span>' + esc(acc.email) + '</span></span>' : '') +
      (id === 'antigravity' ? '<button class="btn btn-plain btn-sm" type="button" data-action="us-agy-accounts">切换账号</button>' : '') +
      (id ? '<a class="link-btn us-acct-link" href="#/settings/agents/' + encodeURIComponent(id) + '">管理凭证</a>' : '') +
      (acc.fetchedAt ? '<span class="us-acct-time">' + esc(MH.clockTime(acc.fetchedAt)) + ' 查询</span>' : '') + '</div>' +
      '<div class="us-acct-body">' + body + '</div>' +
      (extraParts.length ? '<div class="us-acct-extras">' + extraParts.join('') + '</div>' : '') +
      (resetHtml ? '<div class="us-acct-rc">' + resetHtml + '</div>' : '') +
      (stats.length ? '<div class="us-acct-stats">账户统计 ' + esc(stats.join(' · ')) + '<span class="t-4">（含彗心之外的用量）</span></div>' : '') + '</div>';
  }
  function credOverviewHtml() {
    const qh = MH.usagePeek && MH.usagePeek.quotaHelpers;
    const installed = (M.harnesses || []).filter((h) => h && h.found);
    const items = installed.map((h) => {
      const id = h.id, name = MH.engineName(id);
      if (id === 'pi') {
        const srcs = (M.modelSources || []).filter((s) => s && s.enabled !== false);
        return '<a class="us-cred-item" href="#/settings/sources">' + MH.tile(id, 20) +
          '<div class="us-cred-main"><div class="us-cred-top"><b>' + esc(name) + '</b><span class="us-cred-st' + (srcs.length ? ' is-ok' : '') + '">' + esc(srcs.length ? srcs.length + ' 个 API 来源' : '未配置来源') + '</span></div>' +
          '<div class="us-cred-sub">' + esc(srcs.length ? '密钥加密保存在本机来源库' : '前往「模型来源」添加 API Key') + '</div></div></a>';
      }
      const c = qh && qh.credOf ? qh.credOf(id) : { ok: false, needsLogin: false, detail: (h.auth && h.auth.detail) || '' };
      const stCls = c.ok ? ' is-ok' : c.needsLogin ? ' is-wait' : '';
      const stLabel = c.ok ? '已登录' : c.needsLogin ? '未登录' : '状态未知';
      const desc = c.detail ? ([c.email, c.source].filter(Boolean).join(' · ') || c.detail) : (c.needsLogin ? '未发现本机登录凭证' : '由命令行自行管理');
      return '<a class="us-cred-item" href="#/settings/agents/' + encodeURIComponent(id) + '">' + MH.tile(id, 20) +
        '<div class="us-cred-main"><div class="us-cred-top"><b>' + esc(name) + '</b><span class="us-cred-st' + stCls + '">' + esc(stLabel) + '</span></div>' +
        '<div class="us-cred-sub" title="' + esc(desc) + '">' + esc(desc) + '</div></div></a>';
    });
    if (!items.length) return '';
    return '<div class="us-creds"><div class="us-creds-head"><span>本机智能体凭证</span><a class="link-btn" href="#/settings/agents">前往智能体管理</a></div>' +
      '<div class="us-creds-grid">' + items.join('') + '</div></div>';
  }
  function quotaStripGroup(compact) {
    const qd = quotaDataNow();
    const loading = Q.status === 'loading';
    const accounts = (qd && Array.isArray(qd.accounts)) ? qd.accounts.filter(Boolean) : [];
    if (compact) {
      if (!accounts.length && Q.status === 'idle') return null;
      const qh = MH.usagePeek && MH.usagePeek.quotaHelpers;
      let body = '';
      if (accounts.length) {
        const cardsHtml = accounts.map((acc) => {
          const id = acc.engine && acc.engine !== 'unknown' ? acc.engine : null;
          const name = id ? MH.engineName(id) : '账户';
          const srcText = qh && qh.sourceTitle ? qh.sourceTitle(acc) : (acc.planLabel ? acc.planLabel : (acc.email || ''));
          const winsArr = Array.isArray(acc.windows) ? acc.windows : [];
          const winNames = new Set(winsArr.map((w) => w.name));
          const credText = qh && qh.creditsLabel ? qh.creditsLabel(acc) : null;
          const acts = '<span class="us-qmini-acts">' +
            (credText ? '<span class="us-qmini-cred">' + esc(credText) + '</span>' : '') +
            (id === 'antigravity' ? '<button class="us-qmini-switch" type="button" data-action="us-agy-accounts">切换账号</button>' : '') +
            '</span>';
          let inner = '';
          if (winsArr.length) {
            inner = '<div class="us-qmini-wins">' + winsArr.slice(0, 3).map((w) => {
              const info = qh && qh.remainingInfo ? qh.remainingInfo(w) : (() => {
                const used = w.usedPercent != null ? Number(w.usedPercent) : null;
                const rem = w.remainingPercent != null ? Number(w.remainingPercent) : (used == null ? null : Math.max(0, Math.round((100 - used) * 10) / 10));
                const reached = Boolean(w.reached || (rem != null && rem <= 0));
                return { rem, reached, text: rem == null ? '未知' : reached ? '已用完' : '剩余 ' + (Math.round(rem * 10) / 10) + '%' };
              })();
              const low = info.rem != null && info.rem <= 15;
              const pct = info.rem == null ? 0 : Math.min(100, Math.max(info.rem > 0 ? 2 : 0, info.rem));
              const lbl = (winNames.size > 1 && w.name ? w.name + ' · ' : '') + winLabel(w);
              return '<div class="us-qmini-win' + (winNames.size > 1 ? ' is-named' : '') + '" title="' + esc(lbl + ' · ' + info.text) + '"><span class="us-qmini-lbl">' + esc(lbl) + '</span>' +
                '<span class="us-meter' + (info.reached ? ' is-full' : low ? ' is-low' : '') + '"><i style="width:' + pct + '%"></i></span>' +
                '<b class="us-qmini-val' + (info.reached ? ' is-full' : low ? ' is-low' : '') + '">' + esc(info.text) + '</b></div>';
            }).join('') + '</div>';
          } else {
            const p = quotaProblem(acc);
            inner = '<div class="us-qmini-note' + (p.tone === 'wait' ? ' is-wait' : '') + '"><span>' + esc(p.text) + '</span>' +
              (id ? '<a class="link-btn" href="#/settings/agents/' + encodeURIComponent(id) + '">去配置</a>' : '') + '</div>';
          }
          const planBadgeHtml = planBadgeForQuota(acc, id);
          return '<div class="us-qmini-acct">' +
            '<div class="us-qmini-head">' + (id ? MH.tile(id, 18) : '') + '<b>' + esc(name) + '</b>' +
            planBadgeHtml +
            (srcText ? '<span class="us-qmini-src" title="' + esc(srcText) + '">' + esc(srcText) + '</span>' : '') +
            acts + '</div>' + inner + '</div>';
        }).join('');
        body = '<div class="us-qmini-list">' + cardsHtml + '</div>';
      } else if (loading) {
        body = '<div class="us-qstrip-loading"><span class="spinner spinner-sm"></span><span>正在查询 Codex / Grok / Antigravity 账号配额…</span></div>';
      } else if (Q.status === 'error') {
        body = '<div class="us-qmini-note"><span>读取账号配额失败：' + esc(Q.error || '请稍后重试') + '</span><button class="btn btn-plain btn-sm" type="button" data-action="us-quota-retry">重试</button></div>';
      } else {
        return null;
      }
      const note = loading && accounts.length ? '<span class="spinner spinner-sm"></span>刷新中' : qd && qd.fetchedAt ? esc(MH.clockTime(qd.fetchedAt) + ' 更新') : '';
      const aside = '<button class="icon-btn icon-btn-sm" type="button" data-action="us-quota-retry" data-k="qstrip-refresh" data-tip="刷新账号配额" aria-label="刷新账号配额"' + (loading ? ' disabled' : '') + '>' + MH.icon('refresh') + '</button>' +
        '<button class="btn btn-plain btn-sm" type="button" data-action="us-view" data-view="agents">查看全部配额</button>';
      return {
        key: 'acct-quotas',
        html: '<section class="us-card us-sect us-qstrip" data-g="acct-quotas" aria-labelledby="us-t-acct-quotas"><div class="us-card-head"><h2 class="us-card-title" id="us-t-acct-quotas">账号配额状态' +
          (note ? '<span class="us-card-note">' + note + '</span>' : '') + '</h2><div class="us-card-aside">' + aside + '</div></div>' + body + '</section>'
      };
    }
    let body;
    if (!qd) body = Q.status === 'error' ? kit().errorBlock('读取账号配额失败', Q.error, 'us-quota-retry') : loading ? kit().skeletonRows(2, 'is-quota') : '<div class="us-qstrip-loading"><span>可查询 Codex、Grok 与 Antigravity 的实时配额与剩余额度。</span><button class="btn btn-secondary btn-sm" type="button" data-action="us-quota-retry">' + MH.icon('refresh') + '立即查询</button></div>';
    else if (!accounts.length) body = kit().empty('gauge', '暂无可查询配额的账号', '目前支持查询 Codex、Grok 与 Antigravity 账号配额。');
    else body = '<div class="us-accts' + (loading ? ' is-refreshing' : '') + '">' + accounts.map(accountBlock).join('') + '</div>';
    const note = loading && qd ? '<span class="spinner spinner-sm"></span>正在查询' : qd && qd.fetchedAt ? esc(MH.clockTime(qd.fetchedAt) + ' 更新') : '';
    const btn = '<button class="icon-btn icon-btn-sm" type="button" data-action="us-quota-retry" data-k="qrefresh" data-tip="重新查询" aria-label="重新查询账号配额"' + (loading ? ' disabled' : '') + '>' + MH.icon('refresh') + '</button>';
    return card('acct-quotas', '账号配额状态', note, btn, body, '');
  }

  /* ---------------- 口径说明（页底折叠，各视图各自的条目） ---------------- */
  function notesGroup(scope) {
    const zone = zoneOf(), items = [];
    if (UI.view !== 'detail') {
      items.push(['归日', '按真实回合时间归日' + (zone ? '（' + esc(zone) + '）' : '') + '；没有时间的回合只计入「全部」。']);
      items.push(['Token', 'Token、缓存与费用来自后端汇总；智能体没有返回的值显示为未知，不当作 0。']);
    }
    if (UI.view === 'overview' && scope) {
      items.push(['缓存命中率', '缓存读取 ÷ 完整逻辑输入（含缓存）。当前范围：' + cacheTipText(scope).split(' · ').map((x) => '<span>' + esc(x) + '</span>').join(' · ') + '。']);
      items.push(['成功率与时段', '来自本机已加载的会话消息，团队成员的回合计入所在任务；没有加载的会话不计入。']);
      items.push(['按任务', '按本机已加载的会话消息汇总，同一轮只算一次。']);
    }
    if (UI.view === 'models') items.push(['模型', '按回合记录的模型归属汇总；同一模型 ID 在不同来源或版本下分开统计，未记录模型单列。']);
    if (UI.view === 'agents') items.push(['按智能体', '各智能体累计 token 与缓存统计；账号登录凭证与实时额度可直接在对话顶部点击对应智能体查看。']);
    if (UI.view === 'detail') {
      if (hasServerRequests()) {
        items.push(['请求记录', '按后端采集的每一次上游模型 HTTP 请求逐条记录（涵盖主对话与子代理的全部调用）；没有单次请求观测的历史回合按整轮一条兜底。']);
        items.push(['Token 与缓存', '输入 Token 含完整上下文（未缓存输入 + 缓存读取 + 缓存写入）；缓存命中率 = 缓存读取 ÷ 输入 Token。']);
        items.push(['耗时与输出速度', '请求首字从发出请求计至收到首段正文，原生整轮首字从执行开始计至收到首段正文。耗时和输出速度按本行的请求或整轮计算。']);
      } else {
        items.push(['调用', '每一轮智能体回复算一条，按本机已加载的会话汇总；团队成员的调用计入所在任务。']);
        items.push(['整轮耗时', '开始到结束，包含准备、工具执行、人工审批及问题等待、多次上游请求和收尾。']);
        items.push(['整轮平均输出', '输出 token ÷ 整轮耗时，不代表首字延迟或纯模型生成速度；输出 token 可能包含推理。']);
      }
    }
    return {
      key: 'notes',
      html: '<details class="us-notes" data-g="notes"' + (UI.notes ? ' open' : '') + '><summary>' + MH.icon('info') + '<span>口径说明</span>' + MH.icon('chevron-down', 'us-notes-chev') + '</summary><dl>' +
        items.map(([k, v]) => '<div><dt>' + k + '</dt><dd>' + v + '</dd></div>').join('') + '</dl></details>'
    };
  }

  /* ---------------- 组装 ---------------- */
  function groups() {
    const g = [head()];
    const d = U.data;
    if (!d) {
      if (U.status === 'error') g.push(card('usage', '用量', '', '', kit().errorBlock('读取用量失败', U.error, 'us-retry')));
      else {
        g.push(kpiGroup(null));
        g.push({ key: 'duo', html: '<div class="us-duo" data-g="duo"><section class="us-card"><div class="us-chart-skel skeleton"></div></section><section class="us-card"><div class="us-chart-skel skeleton"></div></section></div>' });
      }
      return g;
    }
    const turns = collectTurns();
    if (!modelDimension() && UI.engine !== 'all' && !knownEngines(turns).includes(UI.engine)) UI.engine = 'all';
    if (modelDimension() && UI.model !== 'all' && Array.isArray(d.models) && !knownModels().some(row => row.key === UI.model)) UI.model = 'all';
    if (hasServerRequests()) {
      const reqs = allServerRequests();
      if (UI.reqModel !== 'all' && !knownReqModels(reqs).some((x) => x.id === UI.reqModel)) UI.reqModel = 'all';
      if (UI.reqSource !== 'all' && !knownReqSources(reqs).some((x) => x.id === UI.reqSource)) UI.reqSource = 'all';
    }
    g.push(filtersGroup());
    if (UI.view === 'detail') { g.push(detailGroup(turns)); g.push(notesGroup(null)); return g; }
    if (UI.view === 'models') { g.push(modelsGroup()); g.push(notesGroup(null)); return g; }
    const legacy = !modelDimension() && !Array.isArray(d.daily) && !hasServerUsage() ? blank() : null;
    if (legacy) turns.forEach(turn => addTurn(legacy, turn.usage));
    const t = legacy ? finish(legacy) : d.totals || {};
    const none = t.recordedTurns === 0 && t.unknownTurns === 0, unknownOnly = t.recordedTurns === 0 && number(t.unknownTurns) > 0;
    const scopedSpace = activeSpaceId();
    const emptyBlock = () => none
      ? { key: 'usage', html: '<div class="us-bare" data-g="usage">' + kit().empty('chart', scopedSpace ? '「' + spaceFilterLabel() + '」还没有用量记录' : '还没有用量记录', (scopedSpace ? '当前筛选为「' + spaceFilterLabel() + '」，切换为「全部空间」可查看所有对话的汇总。' : '智能体完成任务后，这里会按天、按智能体和按任务显示 token 用量。') + (M.noModelCalls ? '当前是仅界面模式，不会产生新的用量。' : ''),
        (scopedSpace ? '<button class="btn btn-plain btn-sm" type="button" data-action="us-space-all">查看全部空间</button>' : '') +
        '<button class="btn btn-primary btn-sm" type="button" data-action="new-task">' + MH.icon('compose') + '新建任务</button>') + '</div>' }
      : { key: 'usage', html: '<div class="us-bare" data-g="usage">' + kit().empty('chart', '智能体没有返回用量', '已完成 ' + t.unknownTurns + ' 轮，但这些回合没有带回 token 用量，所以无法统计。') + '</div>' };
    if (UI.view === 'agents') {
      g.push(quotaStripGroup(false));
      g.push(none || unknownOnly ? emptyBlock() : agentCardsGroup(engineTotals(turns)));
      g.push(notesGroup(null));
      return g;
    }
    let scope = null;
    if (modelDimension() && !modelDataReady()) {
      g.push(kpiGroup(unknownScope(), localStats(turns)));
      const qs = quotaStripGroup(true);
      if (qs) g.push(qs);
      g.push(card('model-status', '按模型', '', '', '<div class="us-tbl-empty">模型维度尚未返回完整的当前范围数据，请刷新或更新后端；不会用本机局部会话重建。</div>'));
    } else if (none || unknownOnly) {
      const qs = quotaStripGroup(true);
      if (qs) g.push(qs);
      g.push(emptyBlock());
    } else {
      scope = scopeTotals(turns);
      const engRows = modelDimension() ? modelTotals() : engineTotals(turns), s = localStats(turns);
      g.push(kpiGroup(scope, s));
      const qs = quotaStripGroup(true);
      if (qs) g.push(qs);
      g.push(duoGroup(scope, turns, engRows, s));
      g.push(distGroup(turns, s));
      g.push(pairGroup(engRows, turns));
    }
    const sg = spacesGroup();
    if (sg) g.push(sg);
    if (!none && !unknownOnly) g.push(notesGroup(scope));
    return g;
  }
  function repaint() {
    if (!ctx || !ctx.alive) return;
    if (kit().menuInside(ctx.host)) { setTimeout(run, 400); return; }
    hideTip();
    const pageEl = ctx.host.querySelector('.us-page');
    paint.paint(pageEl, groups());
    if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(ctx.host);
    if (pendingSwap && pageEl) {
      const { scope, dir } = pendingSwap;
      pendingSwap = null;
      if (MH.motion && typeof MH.motion.swapPane === 'function') {
        if (scope === 'trend') {
          const targets = pageEl.querySelectorAll('.us-trend .us-chart-wrap, .us-trend .us-hbars, .us-trend .us-table-wrap, [data-g="pair"]');
          if (targets.length) targets.forEach((el) => MH.motion.swapPane(el, dir));
          else {
            const duo = pageEl.querySelector('[data-g="duo"]');
            if (duo) MH.motion.swapPane(duo, dir);
          }
        } else {
          const bodyNodes = pageEl.querySelectorAll(':scope > [data-g]:not([data-g="head"]):not([data-g="filters"])');
          bodyNodes.forEach((el) => MH.motion.swapPane(el, dir));
        }
      }
    }
    observe();
  }
  function estimateWidth() {
    const v = MH.$('#view');
    const w = v ? v.clientWidth : 1100;
    const wrap = Math.min(1360, w - (w <= 1100 ? 56 : 80));
    const narrow = wrap < 960;
    return Math.max(260, Math.round((narrow ? wrap : (wrap - 16) * 1.7 / 2.7) - 40));
  }

  /* ---------------- 悬停提示 ---------------- */
  let tipLeaveTimer = 0;
  function tipEl() { return ctx && ctx.host.querySelector('.us-tip'); }
  function hideTip(immediate) {
    if (tipLeaveTimer) { clearTimeout(tipLeaveTimer); tipLeaveTimer = 0; }
    const t = tipEl();
    if (t && !t.hidden) {
      const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
      if (immediate || reduced || !t.classList) {
        if (t.classList) t.classList.remove('is-leaving');
        t.hidden = true;
      } else {
        t.classList.add('is-leaving');
        tipLeaveTimer = setTimeout(() => {
          tipLeaveTimer = 0;
          t.classList.remove('is-leaving');
          t.hidden = true;
        }, 140);
      }
    }
    if (!ctx) return;
    MH.$$('.us-col.is-hover', ctx.host).forEach((b) => b.classList.remove('is-hover'));
    MH.$$('.us-chart.is-hovering', ctx.host).forEach((b) => b.classList.remove('is-hovering'));
  }
  function showTip(i) {
    if (tipLeaveTimer) { clearTimeout(tipLeaveTimer); tipLeaveTimer = 0; }
    const d = days[i], t = tipEl();
    if (!d || !t) return;
    if (t.classList) t.classList.remove('is-leaving');
    const k = kit();
    const wrap = t.parentNode;
    const svg = wrap.querySelector('.us-chart');
    if (svg) svg.classList.add('is-hovering');
    MH.$$('.us-col', wrap).forEach((b) => b.classList.toggle('is-hover', b.dataset.bar === String(i)));
    const segs = d.segs.slice().sort((a, b) => b.v - a.v);
    t.innerHTML = '<div class="us-tip-date">' + esc(dayLabel(d, true)) + '</div>' +
      '<div class="us-tip-val">' + esc(d.value == null ? '未知' : k.num(d.value)) + '<span>token</span></div>' +
      (segs.length ? '<div class="us-tip-rows">' + segs.map((s) => '<div class="us-tip-row ' + s.cls + '"><i class="us-sw"></i><span class="us-tip-name">' + esc(s.name) + '</span><span class="us-tip-num">' + esc(k.compact(s.v)) + '</span></div>').join('') + '</div>' : '') +
      '<div class="us-tip-sub">' + esc(d.turns ? d.turns + ' 轮 · 输入 ' + fmt(d.input) + ' · 输出 ' + fmt(d.output) + (d.partialTurns ? ' · ' + d.partialTurns + ' 轮用量不完整' : '') : '这一天没有用量') + '</div>';
    t.hidden = false;
    const hit = wrap.querySelector('.us-hit[data-i="' + i + '"]');
    const bar = wrap.querySelector('.us-col[data-bar="' + i + '"]');
    const wr = wrap.getBoundingClientRect();
    const hr = hit.getBoundingClientRect();
    const br = bar ? bar.getBoundingClientRect() : hr;
    const tw = t.offsetWidth, th = t.offsetHeight;
    let left = hr.left - wr.left + hr.width / 2 - tw / 2;
    left = Math.max(0, Math.min(left, wr.width - tw));
    let top = br.top - wr.top - th - 10;
    if (top < 0) top = 4;
    t.style.left = Math.round(left) + 'px';
    t.style.top = Math.round(top) + 'px';
    const barCx = hr.left - wr.left + hr.width / 2;
    const ox = tw > 0 ? Math.max(12, Math.min(Math.max(12, tw - 12), Math.round(barCx - left))) + 'px' : '50%';
    t.style.setProperty('--origin', ox + ' 100%');
    t.style.setProperty('--pop-y', '6px');
  }

  let ro = null, observed = null;
  function observe() {
    if (!ctx || typeof ResizeObserver === 'undefined') return;
    const el = ctx.host.querySelector('.us-trend .us-chart-wrap');
    if (el === observed) return;
    if (ro) ro.disconnect();
    observed = el;
    if (!el) return;
    ro = new ResizeObserver(() => measure());
    ro.observe(el);
  }
  function measure() {
    if (!ctx) return;
    const el = ctx.host.querySelector('.us-trend .us-chart-wrap');
    if (!el) return;
    const w = el.clientWidth, h = el.clientHeight;
    let dirty = false;
    if (w > 0 && Math.abs(w - chartW) > 2) { chartW = Math.round(w); dirty = true; }
    if (h > 0 && Math.abs(h - chartH) > 2) { chartH = Math.round(h); dirty = true; }
    if (dirty) run();
  }
  function ensureQuota() {
    if (Q.status !== 'loading' && (!Q.data || !Q.data.fetchedAt || Date.now() - Date.parse(Q.data.fetchedAt) > 60e3)) loadQuota(false);
  }
  const viewOf = (params) => (params && VIEW_KEYS.includes(params.id) ? params.id : 'overview');

  MH.views.usage = {
    title: () => '用量',
    canUpdate() {
      return Boolean(ctx && ctx.alive && ctx.host && ctx.host.isConnected);
    },
    render(params) {
      // #/usage/detail、#/usage/models、#/usage/agents 直接打开对应视图（标题栏用量卡片的入口）
      if (params) { const v = viewOf(params); if (v !== UI.view) { UI.view = v; UI.page = 0; } }
      chartW = chartW || estimateWidth();
      seed = groups();
      return '<div class="page-scroll"><div class="page-wrap us-page">' + seed.map((x) => x.html).join('') + '</div></div>';
    },
    mount(host) {
      const k = kit();
      paint = k.painter();
      sched = k.scheduler(repaint);
      paint.seed(seed);
      ctx = { host, alive: true, offs: [] };
      const hitOf = (e) => e.target.closest && e.target.closest('.us-hit');
      const over = (e) => { const h = hitOf(e); if (h) showTip(+h.dataset.i); };
      const out = (e) => { const h = hitOf(e); if (h && (!e.relatedTarget || !e.relatedTarget.closest || !e.relatedTarget.closest('.us-hit'))) hideTip(); };
      const focus = (e) => { const h = hitOf(e); if (h) showTip(+h.dataset.i); };
      const blur = (e) => { if (hitOf(e)) hideTip(); };
      const key = (e) => {
        const h = hitOf(e);
        if (!h || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
        e.preventDefault();
        const n = host.querySelector('.us-hit[data-i="' + (+h.dataset.i + (e.key === 'ArrowRight' ? 1 : -1)) + '"]');
        if (n) n.focus();
      };
      const toggle = (e) => { if (e.target && e.target.classList && e.target.classList.contains('us-notes')) UI.notes = e.target.open; };
      host.addEventListener('pointerover', over);
      host.addEventListener('pointerout', out);
      host.addEventListener('focusin', focus);
      host.addEventListener('focusout', blur);
      host.addEventListener('keydown', key);
      host.addEventListener('toggle', toggle, true);
      ctx.offs.push(() => {
        if (tipLeaveTimer) { clearTimeout(tipLeaveTimer); tipLeaveTimer = 0; }
        host.removeEventListener('pointerover', over);
        host.removeEventListener('pointerout', out);
        host.removeEventListener('focusin', focus);
        host.removeEventListener('focusout', blur);
        host.removeEventListener('keydown', key);
        host.removeEventListener('toggle', toggle, true);
      });
      ['sessions', 'tasks', 'harnesses', 'theme', 'online', 'agy-accounts:updated'].forEach((evt) => ctx.offs.push(MH.on(evt, run)));
      // 单个会话推送（流式输出、读取会话明细）很频繁：合并成每 0.6 秒最多重画一次
      let sessT = null;
      ctx.offs.push(MH.on('session', () => { if (!sessT) sessT = setTimeout(() => { sessT = null; run(); }, 600); }), () => clearTimeout(sessT));
      const onResize = () => measure();
      window.addEventListener('resize', onResize);
      ctx.offs.push(() => window.removeEventListener('resize', onResize));
      observe();
      if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(host, { instant: true });
      requestAnimationFrame(measure);
      loadUsage();
      if (UI.view === 'overview' || UI.view === 'agents') ensureQuota();
    },
    unmount() {
      if (!ctx) return;
      ctx.alive = false;
      pendingSwap = null;
      ctx.offs.forEach((f) => f());
      if (ro) { ro.disconnect(); ro = null; observed = null; }
      if (sched) sched.cancel();
      ctx = null;
    },
    update(params) {
      let changed = false;
      if (params) {
        const v = viewOf(params);
        if (v !== UI.view) {
          const prevIdx = VIEW_KEYS.indexOf(UI.view), nextIdx = VIEW_KEYS.indexOf(v);
          if (!pendingSwap && prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
            pendingSwap = { scope: 'view', dir: nextIdx > prevIdx ? 1 : -1 };
          }
          const tabsBar = ctx && ctx.host && ctx.host.querySelector('.us-tabs');
          if (tabsBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(tabsBar);
          UI.view = v; UI.page = 0;
          changed = true;
        }
      }
      if (changed) { sched.cancel(); repaint(); }
      loadUsage();
      if (UI.view === 'overview' || UI.view === 'agents') ensureQuota();
    }
  };

  A['us-hydrate'] = () => {
    if (HY.busy) return;
    const list = coldSessions().slice(0, HYDRATE_MAX);
    if (!list.length) return;
    Object.assign(HY, { busy: true, done: 0, total: list.length, failed: 0 });
    run();
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const s = list[next++];
        try { await M.hydrateSession(s.id); } catch (e) { HY.failed++; }
        HY.done++; run();
      }
    };
    Promise.all(Array.from({ length: Math.min(4, list.length) }, worker)).then(() => {
      HY.busy = false; run();
      if (HY.failed) MH.toast(HY.failed + ' 个会话读取失败，其余已加载', { icon: 'alert-circle' });
    });
  };
  A['us-refresh'] = () => { loadUsage(true); };
  A['us-retry'] = () => loadUsage(true);
  A['us-quota-retry'] = () => loadQuota(true);
  A['us-agy-accounts'] = () => {
    if (MH.agyAccounts && typeof MH.agyAccounts.openManagerModal === 'function') MH.agyAccounts.openManagerModal();
    else location.hash = '#/settings/agents/antigravity';
  };
  A['us-range'] = (el) => {
    const raw = el.dataset.n, v = /^\d+$/.test(raw) ? +raw : raw;
    if (UI.range === v) return;
    const prevIdx = RANGES.findIndex((r) => r[0] === UI.range);
    const nextIdx = RANGES.findIndex((r) => r[0] === v);
    const dir = prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx ? (nextIdx > prevIdx ? 1 : -1) : 0;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(el);
    UI.range = v; UI.page = 0;
    pendingSwap = { scope: 'body', dir };
    if (sched) { sched.cancel(); repaint(); }
    else { if (el.closest('.segmented')) MH.stKit.pressSeg(el); run(); }
  };
  A['us-dimension'] = el => {
    const dimension = el.dataset.dimension;
    if (!['engine', 'model'].includes(dimension) || UI.dimension === dimension) return;
    const dims = ['engine', 'model'];
    const dir = dims.indexOf(dimension) > dims.indexOf(UI.dimension) ? 1 : -1;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(el);
    UI.dimension = dimension;
    // 两个维度的筛选互斥：切到模型就清掉智能体筛选，反之亦然
    if (dimension === 'model') UI.engine = 'all'; else UI.model = 'all';
    pendingSwap = { scope: 'trend', dir };
    if (sched) { sched.cancel(); repaint(); }
    else { if (el.closest && el.closest('.segmented') && kit().pressSeg) kit().pressSeg(el); run(); }
  };
  A['us-model'] = el => {
    const cur = modelDimension() ? UI.model : 'all';
    const items = [{ id: 'all', title: '全部模型', desc: '合并所有已记录模型的用量', checked: cur === 'all' }, { type: 'sep' }].concat(knownModels().map(row => ({ id: row.key, title: modelLabel(row), desc: modelDetail(row), checked: cur === row.key })));
    MH.menu.open(el, { items, width: 340, align: 'start', label: '按模型筛选', onSelect: item => {
      if (!item || item.type) return;
      if (item.id !== 'all') { UI.dimension = 'model'; UI.engine = 'all'; }
      if (item.id === UI.model && (item.id === 'all' || modelDimension())) return;
      UI.model = item.id; run();
    } });
  };
  A['us-table'] = () => { UI.table = !UI.table; run(); };
  A['us-view'] = (el) => {
    const v = el.dataset.view;
    if (!VIEW_KEYS.includes(v) || UI.view === v) return;
    const prevIdx = VIEW_KEYS.indexOf(UI.view), nextIdx = VIEW_KEYS.indexOf(v);
    const dir = prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx ? (nextIdx > prevIdx ? 1 : -1) : 0;
    const tabsBar = (ctx && ctx.host && ctx.host.querySelector('.us-tabs')) || el;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(tabsBar);
    pendingSwap = { scope: 'view', dir };
    const route = MH.state && MH.state.route;
    if (MH.go && route && route.name === 'usage') {
      if (v === 'overview' || v === 'agents') ensureQuota();
      MH.go(v === 'overview' ? '#/usage' : '#/usage/' + v);
      return;
    }
    UI.view = v; UI.page = 0;
    if (v === 'overview' || v === 'agents') ensureQuota();
    if (sched) { sched.cancel(); repaint(); } else run();
  };
  A['us-notes'] = () => {
    const n = ctx && ctx.host.querySelector('.us-notes');
    if (!n) return;
    n.open = true; UI.notes = true;
    n.scrollIntoView({ block: 'nearest', behavior: MH.motion && MH.motion.reduced && MH.motion.reduced() ? 'auto' : 'smooth' });
  };
  A['us-req-model'] = (el) => {
    const list = knownReqModels(allServerRequests());
    const items = [{ id: 'all', title: '全部模型', desc: '显示全部模型的请求记录', checked: UI.reqModel === 'all' }, { type: 'sep' }]
      .concat(list.map((m) => ({ id: m.id, title: m.id, desc: m.count + ' 条请求', checked: UI.reqModel === m.id })));
    MH.menu.open(el, {
      items, width: 280, align: 'start', label: '按模型筛选',
      onSelect: (it) => { if (!it || it.type || it.id === UI.reqModel) return; UI.reqModel = it.id; UI.page = 0; run(); }
    });
  };
  A['us-req-source'] = (el) => {
    const list = knownReqSources(allServerRequests());
    const items = [{ id: 'all', title: '全部来源', desc: '显示全部来源的请求记录', checked: UI.reqSource === 'all' }, { type: 'sep' }]
      .concat(list.map((s) => ({ id: s.id, title: s.id, desc: s.count + ' 条请求', checked: UI.reqSource === s.id })));
    MH.menu.open(el, {
      items, width: 260, align: 'start', label: '按来源筛选',
      onSelect: (it) => { if (!it || it.type || it.id === UI.reqSource) return; UI.reqSource = it.id; UI.page = 0; run(); }
    });
  };
  A['us-result'] = (el) => {
    MH.menu.open(el, { items: RESULTS.map(([id, title]) => ({ id, title, checked: UI.result === id })), width: 180, align: 'start', label: '按结果筛选',
      onSelect: (it) => { if (!it || it.type || it.id === UI.result) return; UI.result = it.id; UI.page = 0; run(); } });
  };
  A['us-pagesize'] = (el) => {
    MH.menu.open(el, { items: [20, 50, 100].map((n) => ({ id: String(n), title: '每页 ' + n + ' 条', checked: UI.pageSize === n })), width: 150, align: 'end', label: '每页条数',
      onSelect: (it) => { if (!it || it.type || +it.id === UI.pageSize) return; UI.pageSize = +it.id; UI.page = 0; run(); } });
  };
  A['us-page'] = (el) => { UI.page = Math.max(0, UI.page + Number(el.dataset.d || 0)); run(); const p = ctx && ctx.host.querySelector('[data-g="detail"]'); if (p) p.scrollIntoView({ block: 'start', behavior: 'smooth' }); };
  A['us-csv'] = () => {
    const text = csvOf(collectTurns());
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    a.download = '彗心-调用明细-' + todayKey() + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    MH.toast('已导出调用明细', { icon: 'check-circle' });
  };
  A['us-space-all'] = () => {
    if (UI.space === 'all') return;
    UI.space = 'all'; UI.page = 0; loadUsage(true);
  };
  A['us-space'] = (el) => {
    const cur = activeSpaceId() || 'all', here = spaceCurrent();
    const list = allSpaces();
    const bySpaceRows = Array.isArray(U.data && U.data.bySpace) ? U.data.bySpace.filter((r) => r && r.spaceId) : [];
    const seenIds = new Set(list.map((sp) => sp.id));
    const extras = bySpaceRows.filter((r) => !seenIds.has(r.spaceId)).map((r) => ({ id: r.spaceId, name: r.name || '团队空间' }));
    const teamItems = list.concat(extras).map((sp) => ({
      id: sp.id,
      title: sp.name || '团队空间',
      desc: (here && here.id === sp.id ? '当前所在空间 · ' : '') + '只看该团队空间的用量',
      icon: MH.spaces && typeof MH.spaces.teamGlyph === 'function' ? MH.spaces.teamGlyph(sp) : MH.icon('users'),
      checked: cur === sp.id
    }));
    const items = [
      { id: 'all', title: '全部空间', desc: '合并个人空间与全部团队空间（与标题栏一致）', icon: MH.icon('globe'), checked: cur === 'all' },
      { type: 'sep' },
      { id: 'personal', title: '个人空间', desc: (!here ? '当前所在空间 · ' : '') + '只看个人空间的用量', icon: MH.icon('user'), checked: cur === 'personal' }
    ].concat(teamItems);
    MH.menu.open(el, {
      items, width: 272, align: 'start', label: '按空间筛选',
      onSelect: (it) => {
        if (!it || it.type || it.id === UI.space) return;
        UI.space = it.id; UI.page = 0; loadUsage(true);
      }
    });
  };
  A['us-engine'] = (el) => {
    const list = knownEngines(collectTurns()), cur = modelDimension() ? 'all' : UI.engine;
    const items = [{ id: 'all', title: '全部智能体', desc: '合并所有智能体的用量', icon: MH.icon('users'), checked: cur === 'all' }, { type: 'sep' }]
      .concat(list.map((e) => ({ id: e, title: engineLabel(e), icon: MH.tile(e, 20), checked: cur === e })));
    MH.menu.open(el, {
      items, width: 248, align: 'start', label: '按智能体筛选',
      onSelect: (it) => {
        if (!it || it.type) return;
        if (it.id !== 'all' && modelDimension()) { UI.dimension = 'engine'; UI.model = 'all'; }
        else if (it.id === UI.engine) return;
        UI.engine = it.id; UI.page = 0; run();
      }
    });
  };
  // 标题栏用量小卡片复用同一套每日计算
  MH.usagePeek = Object.assign(MH.usagePeek || {}, { computeDaily, turnAccounting, isUsageMessage });
})();
