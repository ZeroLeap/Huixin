/* 彗心 v05 · 旗舰工作台（#/workbench）
   学习并内化高质感通透浅色工作台（纸面微点防刺眼、45° 斜纹图表、环形流水线、柔彩极光信息卡），
   深度融合彗心多智能体实时调度、Token 与缓存分析、快捷指令速启、待办审批与 Windows 后台定时托管。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const A = MH.actions;

  const TAB_ORDER = ['summary', 'attention', 'launch', 'activity'];
  const ACT_FILTER_ORDER = ['all', 'chat', 'schedule', 'attention'];

  const S = {
    tab: 'summary',        // summary | attention | launch | activity
    range: 7,              // 1 | 7 | 30
    metric: 'tokens',      // tokens | turns
    actFilter: 'all',      // all | chat | schedule | attention
    stageFilter: null,     // null | queued | wait | run | done
    agent: null,
    project: null,
    draft: '',
    usage: null,
    sysSched: null,
    host: null,
    offs: [],
    raf: null,
    dismissedRecap: false
  };

  const DEFAULT_RECIPES = [
    { id: '__r1', cmd: '/巡检', name: '代码变更巡检', prompt: '检查当前项目最近的未提交改动与近期提交，总结关键变更、潜在风险与需要补充的测试。' },
    { id: '__r2', cmd: '/排错', name: '异常日志排查', prompt: '梳理当前项目的报错与测试失败点，先定位根因并给出最小化修复方案。' },
    { id: '__r3', cmd: '/优化', name: '结构与性能审阅', prompt: '审查当前项目的核心模块，按优先级列出 3 项最具性价比的架构或性能优化建议。' },
    { id: '__r4', cmd: '/复盘', name: '今日进展摘要', prompt: '汇总当前项目今天完成的改动、遗留待办与下一步行动清单，输出精炼的站会简报。' }
  ];

  function fmtTokens(n) {
    if (n == null || !isFinite(n)) return '0';
    if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\.00$/, '') + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(Math.round(n));
  }

  function scheduleRender() {
    if (!S.host || S.raf) return;
    S.raf = requestAnimationFrame(() => {
      S.raf = null;
      if (S.host) paint();
    });
  }

  function loadRemoteData() {
    const curUsage = MH.usagePeek && MH.usagePeek.current ? MH.usagePeek.current() : null;
    if (curUsage) S.usage = curUsage;
    const reqUsage = MH.usagePeek && MH.usagePeek.load ? MH.usagePeek.load() : MH.api.get('/api/usage');
    reqUsage.then((r) => { S.usage = r; scheduleRender(); }).catch(() => {});
    if (M.schedulesSupported !== false) {
      if (typeof M.refreshSchedules === 'function') M.refreshSchedules().catch(() => {});
      MH.api.get('/api/schedules/system-status').then((r) => { S.sysSched = r; scheduleRender(); }).catch(() => {});
    }
  }

  function ensureQuickDefaults() {
    const agents = M.agents ? M.agents() : [];
    const okAgent = agents.find((a) => a.state === 'ok') || agents[0];
    if (!S.agent || !agents.some((a) => a.id === S.agent)) {
      S.agent = (M.settings && M.settings.defaultEngine) || (okAgent && okAgent.id) || 'codex';
    }
    const groups = M.projectGroups ? M.projectGroups() : [];
    if (!S.project || !groups.some((g) => M.normPath(g.path) === M.normPath(S.project))) {
      S.project = (M.settings && M.settings.defaultProject) || (groups[0] && groups[0].path) || '';
    }
  }

  /* ---------------- 数据聚合 ---------------- */
  function collectUsage(rangeDays) {
    const u = S.usage || (MH.usagePeek && MH.usagePeek.current && MH.usagePeek.current()) || null;
    const now = new Date();
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (rangeDays - 1)).getTime();
    const out = { total: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, reasoning: 0, turns: 0, byEngine: {} };

    if (u && Array.isArray(u.daily) && u.daily.length) {
      u.daily.forEach((row) => {
        const dMs = Date.parse(row.day + 'T00:00:00');
        if (isFinite(dMs) && dMs < cutoff) return;
        const t = row.totals || {};
        out.total += Number(t.totalTokens) || 0;
        out.input += Number(t.inputTokens) || 0;
        out.output += Number(t.outputTokens) || 0;
        out.cached += Number(t.cachedInputTokens) || 0;
        out.cacheWrite += Number(t.cacheWriteInputTokens) || 0;
        out.reasoning += Number(t.reasoningOutputTokens) || 0;
        out.turns += (Number(t.recordedTurns) || 0) + (Number(t.unknownTurns) || 0);
        (row.engines || []).forEach((e) => {
          const id = e.engine || 'unknown';
          if (!out.byEngine[id]) out.byEngine[id] = { engine: id, tokens: 0, turns: 0 };
          out.byEngine[id].tokens += Number(e.totalTokens) || 0;
          out.byEngine[id].turns += (Number(e.recordedTurns) || 0) + (Number(e.unknownTurns) || 0);
        });
      });
    }

    // 兜底：若服务端尚未返回 daily，则从会话消息汇总真实记录
    if (!out.total && !out.turns) {
      (M.sessions || []).forEach((s) => {
        (s.messages || []).forEach((m) => {
          if (!m || m.role !== 'agent') return;
          const at = Date.parse(m.finishedAt || m.createdAt || s.updatedAt || '');
          if (isFinite(at) && at < cutoff) return;
          const eng = m.engine || M.sessionEngine(s) || 'codex';
          if (!out.byEngine[eng]) out.byEngine[eng] = { engine: eng, tokens: 0, turns: 0 };
          out.byEngine[eng].turns += 1;
          out.turns += 1;
          const mu = m.usage;
          if (mu) {
            const tot = Number(mu.totalTokens) || ((Number(mu.inputTokens) || 0) + (Number(mu.outputTokens) || 0));
            out.total += tot;
            out.input += Number(mu.inputTokens) || 0;
            out.output += Number(mu.outputTokens) || 0;
            out.cached += Number(mu.cachedInputTokens) || 0;
            out.cacheWrite += Number(mu.cacheWriteInputTokens) || 0;
            out.reasoning += Number(mu.reasoningOutputTokens) || 0;
            out.byEngine[eng].tokens += tot;
          }
        });
      });
    }
    return out;
  }

  function collectAttention() {
    const out = [];
    const seen = new Set();
    (M.pendingInteractions ? M.pendingInteractions() : []).forEach((x) => {
      const s = x.session, req = x.request;
      const engine = (x.message && x.message.engine) || M.sessionEngine(s);
      const info = M.interactionInfo ? M.interactionInfo(req) : { label: '等你确认', summary: '', action: '去处理' };
      seen.add(s.id);
      out.push({
        kind: 'wait', bucket: 'confirm', engine, sid: s.id, title: (MH.engineName(engine) + ' · ' + info.label),
        sub: (info.summary || s.title || '等待处理'), at: req.createdAt || s.updatedAt,
        href: '#/task/' + encodeURIComponent(s.id),
        actions: '<a class="btn btn-primary btn-sm" href="#/task/' + esc(s.id) + '">' + esc(info.action || '去处理') + '</a>'
      });
    });
    (M.pendingUserInputs ? M.pendingUserInputs() : []).forEach((x) => {
      const s = x.session, req = x.request;
      const engine = (x.message && x.message.engine) || M.sessionEngine(s);
      const q = (req.questions || [])[0];
      seen.add(s.id);
      out.push({
        kind: 'wait', bucket: 'confirm', engine, sid: s.id, title: (MH.engineName(engine) + ' 等你回答'),
        sub: (q && q.question) || s.title || '打开任务回答后继续', at: req.createdAt || s.updatedAt,
        href: '#/task/' + encodeURIComponent(s.id),
        actions: '<a class="btn btn-primary btn-sm" href="#/task/' + esc(s.id) + '">去回答</a>'
      });
    });
    (M.pendingApprovals ? M.pendingApprovals() : []).forEach((x) => {
      const s = x.session, a = x.approval;
      const approvalSid = (x.message && x.message.laneSessionId) || s.id;
      const engine = (x.message && x.message.engine) || M.sessionEngine(s);
      seen.add(s.id);
      out.push({
        kind: 'wait', bucket: 'confirm', engine, sid: s.id,
        title: MH.engineName(engine) + ' 申请：' + (a.action || '执行操作'),
        sub: a.command || a.reason || s.title || '等待批准', at: s.updatedAt,
        href: '#/task/' + encodeURIComponent(s.id),
        actions: '<button class="btn btn-secondary btn-sm" type="button" data-action="wb-approve" data-sid="' + esc(approvalSid) + '" data-approval="' + esc(a.id) + '" data-decision="reject">拒绝</button>' +
          (a.canAllow === false ? '' : '<button class="btn btn-primary btn-sm" type="button" data-action="wb-approve" data-sid="' + esc(approvalSid) + '" data-approval="' + esc(a.id) + '" data-decision="allow_once">允许</button>')
      });
    });
    (M.sessions || []).forEach((s) => {
      if (!s || s.archived || seen.has(s.id)) return;
      const st = M.sessionStatus(s);
      if (st.key === 'failed' || st.key === 'interrupted' || st.key === 'paused') {
        const engine = M.sessionEngine(s);
        const last = M.lastAgent ? M.lastAgent(s) : null;
        const t = M.sessionTasks ? M.sessionTasks(s.id).slice(-1)[0] : null;
        out.push({
          kind: st.key === 'failed' ? 'err' : 'wait', bucket: 'alert', engine, sid: s.id,
          title: '「' + (s.title || '新任务') + '」' + (st.key === 'failed' ? '运行失败' : st.key === 'paused' ? '已暂停' : '已中断'),
          sub: (last && last.error) || (t && t.error) || st.label, at: s.updatedAt,
          href: '#/task/' + encodeURIComponent(s.id),
          actions: (t && !M.noModelCalls ? '<button class="btn btn-secondary btn-sm" type="button" data-action="wb-resume" data-task="' + esc(t.id) + '">重试</button>' : '') +
            '<a class="btn btn-ghost btn-sm" href="#/task/' + esc(s.id) + '">查看</a>'
        });
      }
    });
    out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    return out;
  }

  function collectSnapshot() {
    const rangeDays = S.range;
    const cutoff = Date.now() - rangeDays * 86400e3;
    const sessions = (M.sessions || []).filter((s) => s && !s.archived && !s.parentSessionId);
    const inRange = sessions.filter((s) => {
      const t = Date.parse(s.updatedAt || s.createdAt || '');
      return !isFinite(t) || t >= cutoff;
    });
    const buckets = { queued: [], wait: [], run: [], done: [] };
    sessions.forEach((s) => {
      const k = M.sessionStatus(s).key;
      if (k === 'running' || k === 'stopping') buckets.run.push(s);
      else if (k === 'waiting' || k === 'paused' || k === 'failed' || k === 'interrupted') buckets.wait.push(s);
      else if (k === 'queued') buckets.queued.push(s);
      else buckets.done.push(s);
    });
    const queuedTasks = M.queuedTasks ? M.queuedTasks() : [];
    const attention = collectAttention();
    const usage = collectUsage(rangeDays);
    const schedules = (M.schedules || []).slice();
    const enabledSchedules = schedules.filter((x) => x && x.enabled)
      .sort((a, b) => (Date.parse(a.nextRunAt || '') || Infinity) - (Date.parse(b.nextRunAt || '') || Infinity));
    const agents = M.agents ? M.agents() : [];
    const readyAgents = agents.filter((a) => a.state === 'ok');
    const projects = M.projectGroups ? M.projectGroups() : [];
    const prompts = (M.prompts || []).slice();
    return {
      sessions, inRange, buckets, queuedTasks, attention, usage, schedules, enabledSchedules, agents, readyAgents, projects, prompts
    };
  }

  function buildActivity(snap) {
    const items = [];
    snap.sessions.forEach((s) => {
      const st = M.sessionStatus(s);
      const engine = M.sessionEngine(s);
      const proj = s.project ? M.projectLabel(s.project) : '未指定项目';
      let tone = 'slate', pill = '已完成', cat = 'chat', stage = 'done';
      if (st.key === 'running' || st.key === 'stopping') { tone = 'blue'; pill = '运行中'; stage = 'run'; }
      else if (st.key === 'waiting') { tone = 'amber'; pill = '待确认'; cat = 'attention'; stage = 'wait'; }
      else if (st.key === 'paused') { tone = 'amber'; pill = '已暂停'; cat = 'attention'; stage = 'wait'; }
      else if (st.key === 'failed' || st.key === 'interrupted') { tone = 'red'; pill = st.key === 'failed' ? '失败' : '已中断'; cat = 'attention'; stage = 'wait'; }
      else if (st.key === 'queued') { tone = 'slate'; pill = '排队中'; stage = 'queued'; }
      else { tone = 'green'; pill = '已完成'; stage = 'done'; }
      items.push({
        id: 'sess:' + s.id,
        sessionId: s.id,
        pinned: !!s.pinned,
        cat, stage, engine, tone, pill,
        title: s.title || '新任务',
        actor: MH.engineName(engine),
        project: proj,
        at: s.updatedAt || s.createdAt || '',
        href: '#/task/' + encodeURIComponent(s.id)
      });
    });
    snap.schedules.forEach((sch) => {
      const last = sch.lastRun;
      if (!last) return;
      const eng = (sch.target && sch.target.type === 'team') ? 'team' : ((sch.target && sch.target.engine) || 'codex');
      const tone = last.status === 'completed' ? 'green' : last.status === 'failed' ? 'red' : last.status === 'running' ? 'blue' : 'violet';
      const pill = last.status === 'completed' ? '定时完成' : last.status === 'failed' ? '定时失败' : last.status === 'running' ? '定时运行' : '定时记录';
      items.push({
        id: 'sch:' + sch.id + ':' + last.id,
        scheduleId: sch.id,
        cat: last.status === 'failed' ? 'attention' : 'schedule',
        stage: last.status === 'running' ? 'run' : last.status === 'failed' ? 'wait' : 'done',
        engine: eng, tone, pill,
        title: '定时 · ' + (sch.name || '未命名任务'),
        actor: eng === 'team' ? '协作团队' : MH.engineName(eng),
        project: sch.project ? M.projectLabel(sch.project) : '',
        at: last.at || sch.updatedAt || '',
        href: last.sessionId && M.session(last.sessionId) ? '#/task/' + encodeURIComponent(last.sessionId) : '#/schedules/' + encodeURIComponent(sch.id)
      });
    });
    items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    return items;
  }

  /* ---------------- 局部渲染片段 ---------------- */
  function ringSvg(count, total, tone) {
    const r = 13, c = 2 * Math.PI * r;
    const pct = total > 0 ? Math.min(1, Math.max(count > 0 ? 0.16 : 0, count / total)) : 0;
    const offset = c * (1 - pct);
    return '<div class="wb-ring is-' + tone + '">' +
      '<svg viewBox="0 0 32 32" aria-hidden="true">' +
      '<circle class="wb-ring-bg" cx="16" cy="16" r="' + r + '"/>' +
      '<circle class="wb-ring-fg" cx="16" cy="16" r="' + r + '" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '"/>' +
      '</svg><span class="wb-ring-num">' + count + '</span></div>';
  }

  function engineMiniTiles(sessions) {
    const seen = [];
    (sessions || []).forEach((s) => {
      const e = M.sessionEngine(s);
      if (e && !seen.includes(e) && seen.length < 3) seen.push(e);
    });
    if (!seen.length) return '';
    return '<span class="wb-stage-tiles">' + seen.map((e) => MH.tile(e, 19)).join('') + '</span>';
  }

  function nextRunText(isoStr) {
    const ms = Date.parse(isoStr || '');
    if (!isFinite(ms)) return '等待计算';
    const d = new Date(ms), now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    const tmr = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    if (sameDay(d, now)) return '今天 ' + hm;
    if (sameDay(d, tmr)) return '明天 ' + hm;
    const w = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
    return w + ' ' + hm;
  }

  function rangeLabel(r) { return r === 1 ? '今天' : r === 30 ? '最近 30 天' : '最近 7 天'; }

  function topBarHtml(snap) {
    const liveRun = snap.buckets.run.length;
    const liveCls = !M.online ? 'is-off' : liveRun ? 'is-busy' : '';
    const liveTxt = !M.online ? '离线' : liveRun ? liveRun + ' 运行中' : '实时';
    const showAgents = (snap.readyAgents.length ? snap.readyAgents : snap.agents).slice(0, 3);
    const tabs = [
      ['summary', 'workbench', '总览', 0],
      ['attention', 'bell', '待我处理', snap.attention.length],
      ['launch', 'zap', '快捷调用', 0],
      ['activity', 'activity', '动态', 0]
    ];
    return '<header class="wb-top">' +
      '<div class="wb-top-row">' +
        '<div class="wb-title-wrap"><span class="wb-title-ic">' + MH.icon('workbench') + '</span><h1 class="wb-title">工作台</h1></div>' +
        '<div class="wb-top-meta">' +
          '<span class="wb-updated">' + MH.icon('clock') + '<span>刚刚同步</span></span>' +
          (showAgents.length ? '<span class="wb-avatars" title="已接入智能体">' + showAgents.map((a) => MH.tile(a.id, 22)).join('') + '</span>' : '') +
          '<span class="wb-live-pill ' + liveCls + '"><span class="wb-live-dot" aria-hidden="true"></span>' + esc(liveTxt) + '</span>' +
          '<div class="wb-top-btns">' +
            '<button class="wb-top-btn" type="button" data-action="wb-export" data-tip="复制 Markdown 工作简报">' + MH.icon('export') + '<span>导出简报</span></button>' +
            '<button class="wb-top-btn is-primary" type="button" data-action="new-task">' + MH.icon('plus') + '<span>新任务</span></button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<nav class="wb-tabs" role="tablist" aria-label="工作台视图" data-glide="line" data-glide-key="wb-tabs">' +
        tabs.map(([id, ic, label, badge]) =>
          '<button class="wb-tab" type="button" role="tab" aria-selected="' + (S.tab === id) + '" data-action="wb-tab" data-tab="' + id + '">' +
          MH.icon(ic) + '<span>' + esc(label) + '</span>' + (badge > 0 ? '<span class="wb-tab-badge">' + badge + '</span>' : '') + '</button>'
        ).join('') +
      '</nav></header>';
  }

  function overviewHtml(snap) {
    const u = snap.usage;
    const hitRate = u.input > 0 ? Math.round((u.cached / u.input) * 100) : 0;
    const activeCount = snap.buckets.run.length + snap.attention.length;
    return '<section class="wb-sec">' +
      '<div class="wb-sec-head"><h2 class="wb-sec-title">核心概览</h2>' +
      '<button class="wb-pill-btn" type="button" data-action="wb-range" aria-haspopup="menu">' + MH.icon('clock') + '<span>' + esc(rangeLabel(S.range)) + '</span>' + MH.icon('chevron-down') + '</button></div>' +
      '<div class="wb-kpis">' +
        '<button class="wb-kpi" type="button" data-action="wb-tab" data-tab="activity">' +
          '<div class="wb-kpi-head"><span class="wb-kpi-label">对话与任务</span><span class="wb-kpi-ic is-blue">' + MH.icon('file-text') + '</span></div>' +
          '<div class="wb-kpi-val">' + snap.inRange.length + '</div>' +
          '<div class="wb-kpi-foot"><span class="wb-delta">↗ ' + (u.turns || snap.inRange.length) + ' 轮执行</span><span>累计 ' + snap.sessions.length + ' 个会话</span></div>' +
        '</button>' +
        '<button class="wb-kpi" type="button" data-action="wb-tab" data-tab="attention">' +
          '<div class="wb-kpi-head"><span class="wb-kpi-label">运行与待确认</span><span class="wb-kpi-ic ' + (snap.attention.length ? 'is-red' : 'is-amber') + '">' + MH.icon('briefcase') + '</span></div>' +
          '<div class="wb-kpi-val">' + activeCount + '</div>' +
          '<div class="wb-kpi-foot">' +
            (snap.attention.length
              ? '<span class="wb-delta is-warn">' + snap.attention.length + ' 项待处理</span><span>点击直接审批或重试</span>'
              : '<span class="wb-delta">' + (snap.buckets.run.length ? snap.buckets.run.length + ' 个运行中' : '全部畅通') + '</span><span>零阻塞审批</span>') +
          '</div>' +
        '</button>' +
        '<a class="wb-kpi" href="#/usage">' +
          '<div class="wb-kpi-head"><span class="wb-kpi-label">Token 与缓存命中</span><span class="wb-kpi-ic is-violet">' + MH.icon('layers') + '</span></div>' +
          '<div class="wb-kpi-val">' + esc(fmtTokens(u.total)) + '</div>' +
          '<div class="wb-kpi-foot">' +
            (hitRate > 0 ? '<span class="wb-delta">↗ 缓存命中 ' + hitRate + '%</span><span>查看用量明细</span>' : '<span class="wb-delta is-dim">统计中</span><span>点击进入用量台</span>') +
          '</div>' +
        '</a>' +
      '</div></section>';
  }

  function pipelineHtml(snap) {
    const qCnt = snap.queuedTasks.length || snap.buckets.queued.length;
    const wCnt = snap.attention.length || snap.buckets.wait.length;
    const rCnt = snap.buckets.run.length;
    const dCnt = snap.buckets.done.length;
    const total = Math.max(1, qCnt + wCnt + rCnt + dCnt);
    const stages = [
      { id: 'queued', tone: 'slate', count: qCnt, name: '排队中', sub: qCnt ? '依次等待执行' : '当前无排队', list: snap.buckets.queued },
      { id: 'wait', tone: 'amber', count: wCnt, name: '待处理', sub: wCnt ? '审批或异常' : '全部畅通', list: snap.buckets.wait },
      { id: 'run', tone: 'blue', count: rCnt, name: '运行中', sub: rCnt ? '正在执行' : '随时可派发', list: snap.buckets.run },
      { id: 'done', tone: 'green', count: dCnt, name: '已完成', sub: '已落盘归档', list: snap.buckets.done }
    ];
    return '<section class="wb-sec">' +
      '<div class="wb-sec-head"><h2 class="wb-sec-title">任务流水线</h2>' +
      '<span class="wb-sec-sub">' + MH.icon('server') + '<span>' + (rCnt + wCnt + qCnt) + ' 个进行中 · 共 ' + snap.sessions.length + ' 条任务</span></span></div>' +
      '<div class="wb-pipeline">' +
        stages.map((st) =>
          '<button class="wb-stage' + (S.stageFilter === st.id ? ' is-active' : '') + '" type="button" data-action="wb-stage" data-stage="' + st.id + '">' +
            ringSvg(st.count, total, st.tone) +
            '<div class="wb-stage-main"><span class="wb-stage-name">' + esc(st.name) + '</span><span class="wb-stage-sub">' + esc(st.sub) + '</span></div>' +
            engineMiniTiles(st.list) +
          '</button>'
        ).join('') +
      '</div></section>';
  }

  function chartsHtml(snap) {
    const u = snap.usage;
    const cached = Math.max(0, u.cached);
    const freshIn = Math.max(0, u.input - cached);
    const outAndReason = Math.max(0, u.output + u.reasoning + u.cacheWrite);
    const sum = cached + freshIn + outAndReason;
    let p1 = 50, p2 = 34, p3 = 16;
    if (sum > 0) {
      p1 = Math.round((cached / sum) * 100);
      p2 = Math.round((freshIn / sum) * 100);
      p3 = Math.max(0, 100 - p1 - p2);
    }
    const w1 = Math.max(24, p1), w2 = Math.max(24, p2), w3 = Math.max(24, p3);
    const gridCols = w1 + 'fr ' + w2 + 'fr ' + w3 + 'fr';

    const capCard = '<div class="wb-card">' +
      '<div class="wb-card-head"><div><div class="wb-card-title">上下文与缓存构成</div><div class="wb-card-sub">' + esc(rangeLabel(S.range)) + ' · 缓存复用越高越省费用</div></div>' +
      '<a class="wb-pill-btn" href="#/usage">' + MH.icon('chart') + '<span>详情</span></a></div>' +
      '<div class="wb-cap-hero"><span class="wb-cap-big">' + esc(fmtTokens(u.total || sum)) + '</span><span class="wb-cap-unit">总计 Token</span></div>' +
      '<div class="wb-cap-cols" style="grid-template-columns:' + gridCols + '">' +
        '<div class="wb-cap-col"><div class="wb-cap-col-top"><span class="wb-cap-pct">' + (sum ? p1 : 0) + '%</span><span class="wb-cap-val">' + esc(fmtTokens(cached)) + '</span></div></div>' +
        '<div class="wb-cap-col"><div class="wb-cap-col-top"><span class="wb-cap-pct">' + (sum ? p2 : 0) + '%</span><span class="wb-cap-val">' + esc(fmtTokens(freshIn)) + '</span></div></div>' +
        '<div class="wb-cap-col"><div class="wb-cap-col-top"><span class="wb-cap-pct">' + (sum ? p3 : 0) + '%</span><span class="wb-cap-val">' + esc(fmtTokens(outAndReason)) + '</span></div></div>' +
      '</div>' +
      '<div class="wb-cap-bar' + (sum ? '' : ' is-empty') + '">' +
        (sum
          ? '<span class="wb-cap-seg is-blue" style="width:' + Math.max(4, p1) + '%" title="缓存命中 ' + esc(fmtTokens(cached)) + '"></span>' +
            '<span class="wb-cap-seg is-orange" style="width:' + Math.max(4, p2) + '%" title="新增输入 ' + esc(fmtTokens(freshIn)) + '"></span>' +
            '<span class="wb-cap-seg is-hatch" style="width:' + Math.max(4, p3) + '%" title="输出与推理 ' + esc(fmtTokens(outAndReason)) + '"></span>'
          : '<span class="wb-cap-seg is-idle" style="width:100%" title="最近 7 天暂无 Token 消耗"></span>') +
      '</div>' +
      (sum
        ? '<div class="wb-cap-legend">' +
            '<span class="wb-leg"><i class="wb-leg-dot is-blue"></i>缓存命中</span>' +
            '<span class="wb-leg"><i class="wb-leg-dot is-orange"></i>新增输入</span>' +
            '<span class="wb-leg"><i class="wb-leg-dot is-gray"></i>输出与写入</span>' +
          '</div>'
        : '<div class="wb-cap-empty-hint">最近 7 天暂无 Token 消耗，发起首条对话后自动统计占比</div>') +
      '</div>';

    // 右图：智能体产出分布（45° 斜纹柱图）
    let rows = Object.values(u.byEngine || {}).map((e) => ({
      engine: e.engine,
      val: S.metric === 'turns' ? e.turns : e.tokens,
      tokens: e.tokens,
      turns: e.turns
    }));
    const fallbackIds = (snap.agents.length ? snap.agents.map((a) => a.id) : ['pi', 'codex', 'claude', 'grok']);
    fallbackIds.forEach((id) => {
      if (!rows.some((r) => r.engine === id)) rows.push({ engine: id, val: 0, tokens: 0, turns: 0 });
    });
    rows.sort((a, b) => b.val - a.val);
    rows = rows.slice(0, 4);
    // 将第一名放在第 3 根高亮蓝柱位（经典视觉重心），其余顺排
    const maxVal = Math.max(1, ...rows.map((r) => r.val));
    const totalVal = rows.reduce((acc, r) => acc + r.val, 0);
    const ordered = rows.length === 4 ? [rows[2], rows[1], rows[0], rows[3]] : rows;
    let topIdx = -1;
    if (totalVal > 0) {
      topIdx = ordered.findIndex((r) => r.val === maxVal && r.val > 0);
      // 优先给视觉主位（第 3 根蓝色主柱）加顶标，并列最高时只显示一枚焦点徽标
      if (ordered[2] && ordered[2].val === maxVal && ordered[2].val > 0) topIdx = 2;
    }
    const shortEngine = (id) => {
      const n = MH.engineName(id);
      return n === 'Claude Code' ? 'Claude' : n;
    };
    const avgPct = totalVal > 0 ? Math.round((ordered.reduce((a, r) => a + (r.val / maxVal) * 100, 0) / ordered.length)) : 55;
    const targetTop = Math.max(14, Math.min(78, 100 - Math.round(avgPct * 0.85)));

    const perfCard = '<div class="wb-card">' +
      '<div class="wb-card-head"><div><div class="wb-card-title">智能体产出分布</div><div class="wb-card-sub">多引擎协作占比 · ' + (S.metric === 'turns' ? '按执行轮次' : '按 Token 消耗') + '</div></div>' +
      '<button class="wb-pill-btn" type="button" data-action="wb-metric"><span>' + (S.metric === 'turns' ? '按轮次' : '按 Token') + '</span>' + MH.icon('chevrons-ud') + '</button></div>' +
      '<div class="wb-perf-body' + (totalVal > 0 ? '' : ' is-empty') + '">' +
        (totalVal > 0 ? '<div class="wb-target-line" style="top:calc(22px + ' + targetTop + '%)"><span class="wb-target-label">均值线</span></div>' : '') +
        '<div class="wb-bars">' +
          ordered.map((r, idx) => {
            const share = totalVal > 0 ? Math.round((r.val / totalVal) * 100) : 0;
            const hPct = totalVal > 0 ? Math.max(18, Math.round((r.val / maxVal) * 90)) : 22;
            const isTop = idx === topIdx;
            const lbl = totalVal > 0 ? (S.metric === 'turns' ? (r.turns + ' 轮') : (share + '%')) : '待命';
            const fillCls = totalVal > 0 ? ('c-' + (idx % 4)) : 'is-idle';
            return '<div class="wb-bar-col" title="' + esc(MH.engineName(r.engine) + ' · ' + fmtTokens(r.tokens) + ' Token · ' + r.turns + ' 轮') + '">' +
              '<div class="wb-bar-fill ' + fillCls + '" style="height:' + hPct + '%">' +
                (isTop ? '<span class="wb-bar-callout">★ ' + esc(S.metric === 'turns' ? r.turns + ' 轮' : fmtTokens(r.tokens)) + '</span>' : '') +
                '<span class="wb-bar-pct">' + esc(lbl) + '</span>' +
              '</div></div>';
          }).join('') +
        '</div>' +
        '<div class="wb-bar-labels">' +
          ordered.map((r) => '<div class="wb-bar-lbl" title="' + esc(MH.engineName(r.engine)) + '">' + MH.tile(r.engine, 17) + '<span>' + esc(shortEngine(r.engine)) + '</span></div>').join('') +
        '</div>' +
      '</div></div>';

    return '<section class="wb-charts">' + capCard + perfCard + '</section>';
  }

  function quickLaunchHtml(snap, expanded) {
    ensureQuickDefaults();
    const projLabel = S.project ? M.projectLabel(S.project) : '选择项目';
    const promptChips = (snap.prompts.length ? snap.prompts.slice(0, expanded ? 12 : 5) : DEFAULT_RECIPES);
    const bar = '<div class="wb-quick">' +
      '<div class="wb-quick-bar">' +
        '<button class="wb-quick-pick" type="button" data-action="wb-pick-agent" aria-haspopup="menu">' + MH.tile(S.agent, 17) + '<span>' + esc(MH.engineName(S.agent)) + '</span>' + MH.icon('chevron-down') + '</button>' +
        '<button class="wb-quick-pick" type="button" data-action="wb-pick-project" aria-haspopup="menu">' + MH.icon('folder') + '<span>' + esc(projLabel) + '</span>' + MH.icon('chevron-down') + '</button>' +
        '<input class="wb-quick-input" id="wb-quick-input" type="text" placeholder="输入指令直接派发给智能体，或点下方提示词一键启动…" value="' + esc(S.draft) + '">' +
        '<button class="wb-quick-send" type="button" data-action="wb-dispatch">' + MH.icon('send') + '<span>派发</span></button>' +
      '</div>' +
      '<div class="wb-chips"><span class="wb-chips-label">快捷提示词</span>' +
        promptChips.slice(0, 6).map((p) => {
          const pName = p.name || p.title || p.cmd || p.shortcut || '';
          const pCmd = p.cmd || (p.shortcut ? '/' + String(p.shortcut).replace(/^\/+/, '') : '');
          if (!pName) return '';
          return '<button class="wb-chip" type="button" data-action="wb-chip" data-pid="' + esc(p.id) + '">' +
            (pCmd ? '<span class="wb-chip-cmd">' + esc(pCmd) + '</span>' : '') +
            '<span>' + esc(pName) + '</span></button>';
        }).join('') +
        '<a class="wb-chip" href="#/prompts">' + MH.icon('library', 'ic-xs') + '<span>提示词库</span></a>' +
      '</div></div>';

    if (!expanded) return '<section class="wb-sec"><div class="wb-sec-head"><h2 class="wb-sec-title">快捷调用台</h2><span class="wb-sec-sub">选好智能体与项目，一键复用常用提示词</span></div>' + bar + '</section>';

    const cards = promptChips.map((p) =>
      '<button class="wb-prompt-card" type="button" data-action="wb-chip" data-pid="' + esc(p.id) + '">' +
        '<div class="wb-prompt-top"><span class="wb-prompt-name">' + esc(p.name) + '</span>' +
        (p.cmd ? '<span class="wb-chip-cmd">' + esc(p.cmd) + '</span>' : '<span class="wb-status-pill is-blue">快捷模板</span>') + '</div>' +
        '<div class="wb-prompt-desc">' + esc(p.desc || p.prompt || '') + '</div>' +
      '</button>'
    ).join('');
    return '<section class="wb-sec"><div class="wb-sec-head"><h2 class="wb-sec-title">一键快捷派发</h2><a class="wb-up-link" href="#/prompts/new">+ 新建提示词</a></div>' + bar +
      '<div class="wb-prompt-grid">' + cards + '</div></section>';
  }

  function activityHtml(snap, limit) {
    const all = buildActivity(snap);
    const stageScoped = S.stageFilter ? all.filter((it) => it.stage === S.stageFilter) : all;
    const catCounts = { all: stageScoped.length, chat: 0, schedule: 0, attention: 0 };
    stageScoped.forEach((it) => { if (catCounts[it.cat] != null) catCounts[it.cat]++; });
    const filtered = S.actFilter === 'all' ? stageScoped : stageScoped.filter((it) => it.cat === S.actFilter);
    const list = limit ? filtered.slice(0, limit) : filtered.slice(0, 30);
    const filters = [['all', '全部'], ['chat', '对话'], ['schedule', '定时'], ['attention', '待处理']];
    const hasFilter = !!(S.stageFilter || S.actFilter !== 'all');
    const body = list.length
      ? '<div class="wb-act-list">' + list.map((it) =>
          '<a class="wb-act-row" href="' + esc(it.href) + '">' +
            MH.tile(it.engine, 28) +
            '<div class="wb-act-main"><div class="wb-act-title"><b>' + esc(it.title) + '</b></div>' +
            '<div class="wb-act-sub">' + esc((it.at ? MH.ago(it.at) : '刚刚') + (it.project ? ' · ' + it.project : '') + ' · ' + it.actor) + '</div></div>' +
            '<span class="wb-status-pill is-' + it.tone + '">' + esc(it.pill) + '</span>' +
            (it.sessionId
              ? '<button class="icon-btn icon-btn-xs" type="button" data-action="wb-pin" data-sid="' + esc(it.sessionId) + '" data-tip="' + (it.pinned ? '取消置顶' : '置顶对话') + '">' + MH.icon('pin', 'ic-sm') + '</button>'
              : '<span class="t-4">' + MH.icon('chevron-right', 'ic-sm') + '</span>') +
          '</a>'
        ).join('') + '</div>'
      : '<div class="mh-empty is-compact">' +
          '<div class="mh-empty-ic" aria-hidden="true">' + MH.icon(hasFilter ? 'search' : 'activity') + '</div>' +
          '<div class="mh-empty-title">' + (hasFilter ? '当前筛选下暂无动态' : '还没有执行动态') + '</div>' +
          '<div class="mh-empty-desc">' + (hasFilter ? '按 Esc 或清除筛选查看全部执行轨迹。' : '新建对话或启用定时任务后，这里会实时汇聚执行轨迹。') + '</div>' +
          '<div class="mh-empty-actions">' +
            (hasFilter
              ? '<button class="btn btn-secondary btn-sm" type="button" data-action="wb-clear-filters">清除筛选</button>'
              : '<button class="btn btn-primary btn-sm" type="button" data-action="new-task">' + MH.icon('plus') + '新建对话</button>') +
          '</div></div>';

    return '<section class="wb-sec">' +
      '<div class="wb-sec-head">' +
        '<h2 class="wb-sec-title">最近动态' + (S.stageFilter ? ' · 已筛选' : '') + '</h2>' +
        '<div style="display:flex;align-items:center;gap:10px">' +
          (S.stageFilter ? '<button class="wb-pill-btn" type="button" data-action="wb-clear-stage">清除筛选</button>' : '') +
          '<div class="wb-seg-group" role="group" aria-label="动态筛选" data-glide="pill" data-glide-key="wb-act-filter">' +
            filters.map(([id, label]) => {
              const cnt = catCounts[id] || 0;
              return '<button class="wb-seg-btn" type="button" aria-pressed="' + (S.actFilter === id) + '" data-action="wb-act-filter" data-filter="' + id + '">' +
                esc(label) + (cnt > 0 ? '<span class="t-4 tnum" style="margin-left:4px;font-size:11px">' + cnt + '</span>' : '') + '</button>';
            }).join('') +
          '</div>' +
          (limit && filtered.length > limit ? '<button class="wb-up-link" type="button" data-action="wb-tab" data-tab="activity">查看全部</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="wb-act-card">' + body + '</div></section>';
  }

  function attentionTabHtml(snap) {
    if (!snap.attention.length) {
      return '<div class="mh-empty is-card">' +
        '<div class="mh-empty-ic" aria-hidden="true">' + MH.icon('check-circle') + '</div>' +
        '<div class="mh-empty-title">当前没有需要人工介入的事项</div>' +
        '<div class="mh-empty-desc">所有审批、问题与定时任务均运行顺畅，智能体会在后台继续推进。</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-primary btn-sm" type="button" data-action="wb-tab" data-tab="summary">返回总览</button></div></div>';
    }
    const renderCards = (items) => '<div class="wb-att-list">' + items.map((it) =>
      '<div class="wb-att-card">' +
        MH.tile(it.engine, 30) +
        '<div class="wb-att-main"><div class="wb-att-title">' + esc(it.title) + '</div><div class="wb-att-sub">' + esc(it.sub) + '</div></div>' +
        '<div class="wb-att-acts">' + it.actions + '</div>' +
      '</div>'
    ).join('') + '</div>';
    const confirmItems = snap.attention.filter((it) => it.bucket !== 'alert');
    const alertItems = snap.attention.filter((it) => it.bucket === 'alert');
    if (confirmItems.length && alertItems.length) {
      return '<section class="wb-sec"><div class="wb-sec-head"><h2 class="wb-sec-title">需要确认（' + confirmItems.length + '）</h2><span class="wb-sec-sub">审批与提问，优先处理</span></div>' + renderCards(confirmItems) + '</section>' +
        '<section class="wb-sec"><div class="wb-sec-head"><h2 class="wb-sec-title">异常或已暂停（' + alertItems.length + '）</h2><span class="wb-sec-sub">可一键重试或打开排查</span></div>' + renderCards(alertItems) + '</section>';
    }
    const title = confirmItems.length ? '需要确认（' + confirmItems.length + '）' : '异常或已暂停（' + alertItems.length + '）';
    return '<section class="wb-sec"><div class="wb-sec-head"><h2 class="wb-sec-title">' + title + '</h2></div>' + renderCards(snap.attention) + '</section>';
  }

  function asideHtml(snap) {
    const onlineCls = !M.online ? 'is-off' : M.noModelCalls ? 'is-preview' : '';
    const onlineTxt = !M.online ? '已断开' : M.noModelCalls ? '仅界面预览' : '在线';
    const hitRate = snap.usage.input > 0 ? Math.round((snap.usage.cached / snap.usage.input) * 100) : 0;
    const totalTasks = snap.sessions.length;
    const doneTasks = snap.buckets.done.length;
    const healthPct = hitRate > 0 ? hitRate : (totalTasks > 0 ? Math.round((doneTasks / totalTasks) * 100) : 100);
    const barTitle = hitRate > 0 ? '上下文缓存命中率' : '任务完成率';
    const fillW = Math.max(12, Math.min(82, healthPct));
    const remTicks = 10;
    const warmTicks = Math.min(3, Math.max(1, Math.round((100 - healthPct) / 25)));

    const hero = '<section class="wb-hero">' +
      '<div class="wb-hero-banner"><a class="wb-hero-edit" href="#/settings/general" data-tip="工作台与外观设置" aria-label="打开设置">' + MH.icon('pencil') + '</a></div>' +
      '<div class="wb-hero-body">' +
        '<div class="wb-hero-emblem">' + MH.brandMark(28) + '</div>' +
        '<div class="wb-hero-name"><span>彗心智能工作台</span><span class="wb-hero-check" title="本地隐私优先">' + MH.icon('badge-check') + '</span></div>' +
        '<div class="wb-hero-sub"><span>@huixin</span><span class="wb-online-pill ' + onlineCls + '">' + esc(onlineTxt) + '</span></div>' +
        '<div class="wb-hero-acts">' +
          '<button class="wb-hero-act" type="button" data-action="new-task">' + MH.icon('message') + '<span>新对话</span></button>' +
          '<a class="wb-hero-act" href="#/prompts">' + MH.icon('library') + '<span>提示词</span></a>' +
          '<a class="wb-hero-act" href="#/schedules">' + MH.icon('clock-repeat') + '<span>定时</span></a>' +
        '</div>' +
        '<div class="wb-hero-stats">' +
          '<div class="wb-mini-tile"><span class="wb-mini-k">就绪智能体</span><span class="wb-mini-v">' + snap.readyAgents.length + ' / ' + Math.max(snap.agents.length, snap.readyAgents.length) + ' 在线</span></div>' +
          '<div class="wb-mini-tile"><span class="wb-mini-k">托管项目</span><span class="wb-mini-v">' + snap.projects.length + ' 个目录</span></div>' +
        '</div>' +
        '<div class="wb-rhythm">' +
          '<div class="wb-rhythm-head"><span class="wb-rhythm-k">' + esc(barTitle) + '</span><span class="wb-rhythm-v">' + healthPct + '%</span></div>' +
          '<div class="wb-rhythm-bar">' +
            '<span class="wb-rhythm-fill" style="width:' + fillW + '%"></span>' +
            '<span class="wb-rhythm-ticks">' + Array.from({ length: remTicks }, (_, i) => '<i' + (i < warmTicks ? ' class="is-warm"' : '') + '></i>').join('') + '</span>' +
          '</div>' +
        '</div>' +
      '</div></section>';

    // 即将执行的定时任务
    const upIcons = [['is-blue', 'clock-repeat'], ['is-amber', 'zap'], ['is-green', 'shield-check']];
    const osBadge = S.sysSched && S.sysSched.enabled
      ? '<span class="wb-status-pill is-green">系统托管中</span>'
      : '<a class="wb-up-link" href="#/schedules">配置定时 →</a>';
    const upBody = snap.enabledSchedules.length
      ? snap.enabledSchedules.slice(0, 3).map((sch, i) => {
          const [tone, ic] = upIcons[i % upIcons.length];
          const modeTxt = sch.target && sch.target.type === 'team' ? '团队接力' : ((sch.target && sch.target.executionMode) === 'project' ? '需审批' : '自主执行');
          return '<a class="wb-up-item" href="#/schedules/' + esc(sch.id) + '">' +
            '<span class="wb-up-ic ' + tone + '">' + MH.icon(ic) + '</span>' +
            '<div class="wb-up-main"><span class="wb-up-name">' + esc(sch.name) + '</span>' +
            '<span class="wb-up-time">' + esc(nextRunText(sch.nextRunAt) + ' · ' + modeTxt) + '</span></div></a>';
        }).join('')
      : '<a class="wb-up-item" href="#/schedules/new">' +
          '<span class="wb-up-ic is-blue">' + MH.icon('plus') + '</span>' +
          '<div class="wb-up-main"><span class="wb-up-name">新建第一个定时任务</span>' +
          '<span class="wb-up-time">支持 Windows 后台静默托管、自主执行</span></div></a>';

    const upcoming = '<section class="wb-upcoming">' +
      '<div class="wb-up-head"><span class="wb-up-title">即将执行</span>' + osBadge + '</div>' +
      '<div class="wb-up-list">' + upBody + '</div></section>';

    const recap = S.dismissedRecap ? '' : '<section class="wb-recap">' +
      '<span class="wb-recap-ic">' + MH.icon('sparkles') + '</span>' +
      '<div class="wb-recap-title">工作台智能复盘</div>' +
      '<div class="wb-recap-desc">' + esc(rangeLabel(S.range)) + '共处理 <b>' + snap.inRange.length + '</b> 个任务，消耗 <b>' + esc(fmtTokens(snap.usage.total)) + '</b> Token，当前有 <b>' + snap.enabledSchedules.length + '</b> 个启用中的定时任务。</div>' +
      '<div class="wb-recap-acts">' +
        '<button class="wb-recap-primary" type="button" data-action="wb-recap">' + MH.icon('sparkles') + '<span>生成工作复盘</span></button>' +
        '<button class="wb-recap-ghost" type="button" data-action="wb-export">复制简报</button>' +
      '</div></section>';

    return '<aside class="wb-aside" aria-label="工作台状态与即将执行">' + hero + upcoming + recap + '</aside>';
  }

  function paint(swapOpts) {
    if (!S.host) return;
    const snap = collectSnapshot();
    const scrollEl = S.host.querySelector('.wb-scroll');
    const prevTop = scrollEl ? scrollEl.scrollTop : 0;
    const prevFocus = document.activeElement && document.activeElement.id === 'wb-quick-input';
    const selStart = prevFocus ? document.activeElement.selectionStart : null;
    const selEnd = prevFocus ? document.activeElement.selectionEnd : null;

    let leftBody = '';
    if (S.tab === 'attention') leftBody = attentionTabHtml(snap);
    else if (S.tab === 'launch') leftBody = quickLaunchHtml(snap, true);
    else if (S.tab === 'activity') leftBody = activityHtml(snap, 0);
    else leftBody = overviewHtml(snap) + pipelineHtml(snap) + chartsHtml(snap) + quickLaunchHtml(snap, false) + activityHtml(snap, 5);

    S.host.innerHTML = '<div class="wb-root"><div class="wb-scroll"><div class="wb-shell">' +
      '<div class="wb-main">' + topBarHtml(snap) + '<div class="wb-body" data-wb-body>' + leftBody + '</div></div>' +
      asideHtml(snap) +
      '</div></div></div>';

    const nextScroll = S.host.querySelector('.wb-scroll');
    if (nextScroll && prevTop) nextScroll.scrollTop = prevTop;
    const inp = S.host.querySelector('#wb-quick-input');
    if (inp) {
      inp.addEventListener('input', (e) => { S.draft = e.target.value; });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); dispatchQuick(); } });
      if (prevFocus) { inp.focus(); if (selStart != null) inp.setSelectionRange(selStart, selEnd); }
    }
    if (MH.motion && typeof MH.motion.syncGliders === 'function') {
      MH.motion.syncGliders(S.host, swapOpts && swapOpts.instant ? { instant: true } : undefined);
    }
    if (swapOpts && swapOpts.target && MH.motion && typeof MH.motion.swapPane === 'function') {
      const targetEl = S.host.querySelector(swapOpts.target);
      if (targetEl) MH.motion.swapPane(targetEl, swapOpts.dir || 0);
    }
  }

  function buildMarkdownReport() {
    const snap = collectSnapshot();
    const lines = [
      '# 彗心工作台简报（' + rangeLabel(S.range) + '）',
      '',
      '- **对话与任务**：' + snap.inRange.length + ' 个（累计 ' + snap.sessions.length + '）',
      '- **执行状态**：运行中 ' + snap.buckets.run.length + ' · 待处理 ' + snap.attention.length + ' · 已完成 ' + snap.buckets.done.length,
      '- **Token 用量**：' + fmtTokens(snap.usage.total) + '（缓存命中 ' + (snap.usage.input > 0 ? Math.round((snap.usage.cached / snap.usage.input) * 100) : 0) + '%）',
      '- **定时任务**：' + snap.enabledSchedules.length + ' 个已启用',
      ''
    ];
    if (snap.sessions.length) {
      lines.push('## 最近任务');
      snap.sessions.slice(0, 6).forEach((s) => {
        lines.push('- [' + M.sessionStatus(s).label + '] ' + (s.title || '新任务') + '（' + MH.engineName(M.sessionEngine(s)) + '）');
      });
    }
    return lines.join('\n');
  }

  async function dispatchQuick(overrideText) {
    ensureQuickDefaults();
    const text = String(overrideText != null ? overrideText : S.draft).trim();
    if (!text) {
      const inp = S.host && S.host.querySelector('#wb-quick-input');
      if (inp) inp.focus();
      MH.toast('先输入要执行的指令，或点一个快捷提示词');
      return;
    }
    if (M.noModelCalls || !S.project) {
      MH.state.compose = Object.assign({}, MH.state.compose || {}, { text, engine: S.agent, project: S.project || '' });
      MH.save();
      S.draft = '';
      MH.go('#/home');
      setTimeout(() => { MH.emit('compose:focus'); }, 80);
      MH.toast(M.noModelCalls ? '仅界面模式：已填入对话输入舱' : '请先在输入舱选择一个项目目录', { icon: 'info' });
      return;
    }
    try {
      const sess = await M.createSession({ project: S.project, engine: S.agent, title: text.split('\n')[0].slice(0, 36) });
      await M.enqueueTask({ sessionId: sess.id, text, engine: S.agent, attachments: [] });
      S.draft = '';
      MH.toast('已派发给 ' + MH.engineName(S.agent), { icon: 'check-circle' });
      MH.go('#/task/' + encodeURIComponent(sess.id));
    } catch (err) {
      MH.toast((err && err.message) || '派发失败', { icon: 'alert-circle' });
    }
  }

  /* ---------------- 交互动作 ---------------- */
  A['wb-tab'] = (el) => {
    const nextTab = el.dataset.tab || 'summary';
    const prevTab = S.tab;
    const prevIdx = TAB_ORDER.indexOf(prevTab);
    const nextIdx = TAB_ORDER.indexOf(nextTab);
    const dir = prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx ? (nextIdx > prevIdx ? 1 : -1) : 0;
    const tabsBar = S.host && S.host.querySelector('.wb-tabs');
    if (tabsBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(tabsBar);
    S.tab = nextTab;
    S.stageFilter = null;
    paint(nextTab !== prevTab ? { target: '[data-wb-body]', dir } : undefined);
  };
  A['wb-metric'] = () => { S.metric = S.metric === 'tokens' ? 'turns' : 'tokens'; paint(); };
  A['wb-act-filter'] = (el) => {
    const nextFilter = el.dataset.filter || 'all';
    if (S.actFilter === nextFilter) return;
    const prevIdx = ACT_FILTER_ORDER.indexOf(S.actFilter);
    const nextIdx = ACT_FILTER_ORDER.indexOf(nextFilter);
    const dir = prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx ? (nextIdx > prevIdx ? 1 : -1) : 0;
    const bar = (el && el.closest && el.closest('.wb-seg-group')) || (S.host && S.host.querySelector('.wb-seg-group'));
    if (bar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(bar);
    S.actFilter = nextFilter;
    paint({ target: '.wb-act-card', dir });
  };
  A['wb-clear-stage'] = () => { S.stageFilter = null; paint(); };
  A['wb-clear-filters'] = () => { S.stageFilter = null; S.actFilter = 'all'; paint(); };
  A['wb-stage'] = (el) => {
    const st = el.dataset.stage;
    if (st === 'wait') {
      const prevIdx = TAB_ORDER.indexOf(S.tab);
      const nextIdx = TAB_ORDER.indexOf('attention');
      const tabsBar = S.host && S.host.querySelector('.wb-tabs');
      if (tabsBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(tabsBar);
      S.tab = 'attention';
      paint({ target: '[data-wb-body]', dir: nextIdx > prevIdx ? 1 : -1 });
      return;
    }
    S.stageFilter = S.stageFilter === st ? null : st;
    paint();
  };
  A['wb-range'] = (el) => {
    MH.menu.open(el, {
      width: 150, align: 'end', label: '统计周期',
      items: [[1, '今天'], [7, '最近 7 天'], [30, '最近 30 天']].map(([v, title]) => ({ id: String(v), title, checked: S.range === v })),
      onSelect: (it) => { S.range = Number(it.id) || 7; paint(); }
    });
  };
  A['wb-pick-agent'] = (el) => {
    const agents = M.agents ? M.agents() : [];
    const items = agents.map((a) => ({
      id: a.id, title: MH.engineName(a.id),
      desc: a.state === 'ok' ? (a.version || '就绪') : a.state === 'login' ? '需要登录' : '未安装',
      icon: MH.tile(a.id, 20), checked: S.agent === a.id
    }));
    MH.menu.open(el, { items, width: 260, label: '选择智能体', onSelect: (it) => { S.agent = it.id; paint(); } });
  };
  A['wb-pick-project'] = (el) => {
    const groups = M.projectGroups ? M.projectGroups() : [];
    const items = groups.map((g) => ({
      id: g.path, title: g.label, desc: g.path, icon: MH.icon('folder'),
      checked: M.normPath(g.path) === M.normPath(S.project || '')
    }));
    if (!items.length) items.push({ type: 'html', html: '<div class="menu-empty">还没有项目</div>' });
    items.push({ type: 'sep' }, { id: '__add', title: '新建项目…', icon: MH.icon('folder-plus') });
    MH.menu.open(el, {
      items, width: 340, label: '选择项目',
      onSelect: (it) => { if (it.id === '__add') { MH.actions['new-project'](); return; } S.project = it.id; paint(); }
    });
  };
  A['wb-chip'] = (el) => {
    const pid = el.dataset.pid;
    const p = (M.prompts || []).find((x) => x.id === pid) || DEFAULT_RECIPES.find((x) => x.id === pid);
    if (!p) return;
    S.draft = p.prompt || p.name;
    paint();
    const inp = S.host && S.host.querySelector('#wb-quick-input');
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  };
  A['wb-dispatch'] = () => dispatchQuick();
  A['wb-pin'] = (el, e) => {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const s = M.session(el.dataset.sid);
    if (s && typeof MH.toggleSessionPin === 'function') MH.toggleSessionPin(s);
  };
  A['wb-approve'] = (el) => {
    el.disabled = true;
    M.respond(el.dataset.sid, el.dataset.approval, el.dataset.decision)
      .then(() => { MH.toast(el.dataset.decision === 'reject' ? '已拒绝' : '已允许', { icon: 'check-circle' }); M.kick(); scheduleRender(); })
      .catch((err) => { el.disabled = false; MH.toast((err && err.message) || '操作失败'); });
  };
  A['wb-resume'] = (el) => {
    el.disabled = true;
    M.resumeTask(el.dataset.task)
      .then(() => { MH.toast('已重新加入执行队列', { icon: 'check-circle' }); scheduleRender(); })
      .catch((err) => { el.disabled = false; MH.toast((err && err.message) || '重试失败'); });
  };
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(() => true, () => false);
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Promise.resolve(ok);
    } catch (_) {
      return Promise.resolve(false);
    }
  }
  A['wb-export'] = (el) => {
    const md = buildMarkdownReport();
    copyText(md).then((ok) => {
      if (!ok) { MH.toast('复制失败，请检查剪贴板权限'); return; }
      if (el) {
        if (!el.classList.contains('is-copied')) el.dataset.origHtml = el.innerHTML;
        el.classList.add('is-copied');
        el.innerHTML = MH.icon('check', 'ic-xs') + '<span>已复制</span>';
        clearTimeout(el._wbCopyT);
        el._wbCopyT = setTimeout(() => {
          el.classList.remove('is-copied');
          if (el.dataset.origHtml != null) el.innerHTML = el.dataset.origHtml;
        }, 1600);
      }
      MH.toast('已复制 Markdown 工作简报到剪贴板', { icon: 'check-circle' });
    });
  };
  A['wb-recap'] = () => {
    const md = buildMarkdownReport();
    const prompt = '请基于以下彗心工作台统计，为我输出一份精炼的中文工作复盘（含核心成果、瓶颈与下一步建议）：\n\n' + md;
    dispatchQuick(prompt);
  };

  /* ---------------- 视图注册 ---------------- */
  MH.views.workbench = {
    title: () => '工作台',
    render: () => '<div class="wb-root"></div>',
    mount(el) {
      S.host = el;
      ensureQuickDefaults();
      paint({ instant: true });
      loadRemoteData();
      const refresh = () => scheduleRender();
      const onKey = (e) => {
        if (e.key !== 'Escape') return;
        if ((MH.menu && MH.menu.isOpen()) || document.querySelector('.modal-layer, .palette-layer')) return;
        const inp = S.host && S.host.querySelector('#wb-quick-input');
        if (inp && document.activeElement === inp && (inp.value || S.draft)) {
          e.preventDefault();
          S.draft = '';
          inp.value = '';
          return;
        }
        if (S.stageFilter || S.actFilter !== 'all') {
          e.preventDefault();
          S.stageFilter = null;
          S.actFilter = 'all';
          paint();
          MH.toast('已清除动态筛选');
        }
      };
      document.addEventListener('keydown', onKey);
      S.offs = ['sessions', 'tasks', 'workflows', 'schedules', 'projects', 'connections', 'prompts', 'usage:updated', 'online', 'theme']
        .map((ev) => MH.on(ev, refresh));
      S.offs.push(() => document.removeEventListener('keydown', onKey));
    },
    unmount() {
      S.offs.forEach((f) => f());
      S.offs = [];
      if (S.raf) { cancelAnimationFrame(S.raf); S.raf = null; }
      S.host = null;
    },
    update() { loadRemoteData(); scheduleRender(); }
  };
})();
