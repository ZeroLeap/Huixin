/* 任务概览：点标题栏的清单按钮弹出的小卡片（参考 ChatGPT），不长期占对话宽度。
   汇总变更、任务、计划、子智能体、后台进程、来源、输出内容；每一行点了都在右栏打开对应页签，卡片随即收起。
   数据全部从会话里已有的消息、执行记录、工作流和产物列表推出来。 */
(function () {
  'use strict';
  const M = MH.model, esc = MH.esc;
  /* 两种显示：常驻（pinned，记在本机，默认开）——右栏关着、对话区够宽时一直挂在对话右上角；
     右栏打开或窗口太窄时常驻卡让开，点标题栏清单按钮临时弹出（pop），点外面 / Esc / 点了某一行就收起。 */
  const KEY = 'mh-v05-overview';
  let pinned = (function () { try { return localStorage.getItem(KEY) !== '0'; } catch (e) { return true; } })();
  let on = false;      // 现在有没有显示（常驻或弹出）
  let pop = false;     // 临时弹出
  let mode = '';       // '' | 'float'（宽：浮在对话栏右侧空白里）| 'dock'（中等：对话让出右侧）| 'pop'
  let card = null, thread = null, ro = null, sig = '', more = false, subsExpanded = false, raf = 0;
  // 降低停靠阈值以适配常规 1440px / 1536px 桌面窗口（含左侧栏 + 最右侧团队成员条），有任务/子智能体等内容时自动出现
  const FLOAT_MIN = 1240, DOCK_MIN = 860;
  const panelOpen = () => !!(MH.panel && MH.panel.isOpen && MH.panel.isOpen());
  function hasOverviewContent(d) {
    if (!d) return false;
    return !!(d.changes || d.subs.length || (d.swarm && d.swarm.available) || d.plan || d.workflow || d.bg.length || d.arts.length || d.src.length);
  }
  const lanesOn = () => !!(thread && thread.classList.contains('is-lanes'));
  function modeOf(d) {
    if (!thread) return '';
    const w = thread.clientWidth;
    if (pinned && !panelOpen() && !lanesOn() && w >= DOCK_MIN && (!d || hasOverviewContent(d))) return w >= FLOAT_MIN ? 'float' : 'dock';
    return pop ? 'pop' : '';
  }
  /** 统一的数量说法：进行中 · 排队 · 完成（只写非零的；全零时写总数） */
  function countText(c) {
    const parts = [];
    if (c.run) parts.push(c.run + ' 进行中');
    if (c.queued) parts.push(c.queued + ' 排队');
    if (c.failed) parts.push(c.failed + ' 失败');
    if (c.interrupted) parts.push(c.interrupted + ' 中断');
    if (c.cancelled) parts.push(c.cancelled + ' 取消');
    if (c.paused) parts.push(c.paused + ' 暂停');
    if (c.stopping) parts.push(c.stopping + ' 正在停止');
    if (c.waiting) parts.push(c.waiting + ' 等待中');
    if (c.unknown) parts.push(c.unknown + ' 状态未知');
    if (c.idle) parts.push(c.idle + ' 空闲');
    if (c.killed) parts.push(c.killed + ' 终止');
    if (c.done) parts.push(c.done + ' 完成');
    return parts.length ? parts.join(' · ') : (c.total || 0) + ' 个';
  }

  const RUN = /^(inProgress|in_progress|running|pending)$/;
  const BG_RE = /commandExecution|execute/;
  const WEB_RE = /fetch|webSearch/;
  function planOf(s) {
    const msgs = s.messages || [], managed = s.managedPlan;
    const managedIndex = managed && msgs.findIndex(m => m.role === 'agent' && (managed.ownerTaskId && m.taskId === managed.ownerTaskId || managed.ownerTurnId && m.turnId === managed.ownerTurnId));
    const project = (p, from) => p.steps.length ? { from, explanation: p.explanation || '', steps: p.steps.map((x) => ({ text: x.step || x.title || '', st: x.status === 'completed' ? 'done' : /failed|errored/.test(x.status || '') ? 'fail' : RUN.test(x.status || '') && x.status !== 'pending' ? 'run' : 'todo' })) } : null;
    for (let index = msgs.length - 1; index >= 0; index--) {
      const m = msgs[index];
      const p = m.role === 'agent' && m.execution && m.execution.plan;
      if (managed && Array.isArray(managed.steps) && managedIndex >= index) return project(managed, 'Pi 的受管计划');
      if (p && Array.isArray(p.steps)) return project(p, MH.engineName(m.engine) + ' 的模型计划');
    }
    if (managed && Array.isArray(managed.steps)) return project(managed, 'Pi 的受管计划');
    return null;
  }
  function childState(child) {
    const state = M.sessionStatus(child).key;
    if (!child.busy && !['running', 'waiting', 'stopping', 'queued'].includes(state) && M.sessionTasks) {
      const list = M.sessionTasks(child.id);
      const latest = list && list.length ? list[list.length - 1] : null;
      if (latest && ['cancelled', 'canceled', 'paused'].includes(latest.status)) return latest.status;
    }
    return state;
  }
  const FALLBACK_GLYPHS = [
    '<svg class="ov-sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#4f8df9"><circle cx="5.5" cy="5.5" r="2.6" fill="currentColor" fill-opacity=".9"/><circle cx="10.5" cy="5.5" r="2.6" fill="currentColor" fill-opacity=".68"/><circle cx="5.5" cy="10.5" r="2.6" fill="currentColor" fill-opacity=".68"/><circle cx="10.5" cy="10.5" r="2.6" fill="currentColor" fill-opacity=".9"/></svg>',
    '<svg class="ov-sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#3ecf6e"><path d="M8 1.8v12.4M1.8 8h12.4M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    '<svg class="ov-sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#8b7cf6"><path d="M5.6 2.5v11M10.4 2.5v11M2.5 5.6h11M2.5 10.4h11" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>',
    '<svg class="ov-sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#a855f7"><path d="M8 2l2.2 2.2L8 6.4 5.8 4.2 8 2Zm4 3.8L14.2 8 12 10.2 9.8 8 12 5.8ZM4 5.8L6.2 8 4 10.2 1.8 8 4 5.8ZM8 9.6l2.2 2.2L8 14l-2.2-2.2L8 9.6Z" fill="currentColor"/></svg>',
    '<svg class="ov-sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#f59e0b"><path d="M8 1.8L9.6 6.4 14.2 8 9.6 9.6 8 14.2 6.4 9.6 1.8 8 6.4 6.4 8 1.8Z" fill="currentColor"/></svg>'
  ];
  function subGlyph(role, index) {
    if (typeof MH.subagentGlyph === 'function') return MH.subagentGlyph(role, index);
    return FALLBACK_GLYPHS[Math.abs(Number(index) || 0) % FALLBACK_GLYPHS.length];
  }
  function cleanSubTitle(raw) {
    const t = String(raw || '').trim();
    return t.replace(/^子(?:代理|任务)\s*#?\d+\s*[:：·\-]\s*/, '') || t || '子智能体';
  }
  function childLiveOut(c) {
    const last = M.lastAgent ? M.lastAgent(c) : null;
    if (!last) return '';
    if (MH.msg && typeof MH.msg.liveActivityText === 'function' && (last.status === 'streaming' || last.status === 'stopping')) {
      const act = MH.msg.liveActivityText(last);
      if (act) return act;
    }
    const txt = String(last.text || '').replace(/\s+/g, ' ').trim();
    return last.status === 'streaming' && txt ? txt.slice(-140) : '';
  }
  function safeSourceThumb(a) {
    if (!a || a.kind !== 'image' || a.status === 'unavailable') return null;
    if (typeof a.id === 'string' && /^a_[a-f0-9]{16}$/.test(a.id) && (!a.preview || a.preview === '/api/files/' + a.id)) {
      const url = '/api/files/' + a.id;
      return MH.msg && MH.msg.isImageFailed && MH.msg.isImageFailed(url) ? null : url;
    }
    if (typeof a.preview === 'string' && a.preview.startsWith('blob:') && MH.localPreviewUrls && MH.localPreviewUrls.has(a.preview)) {
      return a.preview;
    }
    if (typeof a.preview === 'string') {
      const native = /^\/api\/native-sessions\/(nh_[a-f0-9]{64})\/images\/(ni_[a-f0-9]{64})\?sourceRevision=([a-f0-9]{64})$/.exec(a.preview);
      if (native && a.status === 'available' && a.readonly === true && a.id === native[2] && a.sourceId === native[1] && a.sourceRevision === native[3]) {
        return a.preview;
      }
    }
    return null;
  }
  function inferImageMime(a) {
    if (a && ['image/png', 'image/jpeg', 'image/webp'].includes(a.mime)) return a.mime;
    const name = String((a && (a.name || a.path)) || '').toLowerCase();
    if (/\.jpe?g$/.test(name)) return 'image/jpeg';
    if (/\.webp$/.test(name)) return 'image/webp';
    return 'image/png';
  }
  function data(s) {
    const projection = M.agentProjection?.(s);
    if (MH.swarm && typeof MH.swarm.watch === 'function') MH.swarm.watch(s);
    const swarm = MH.swarm && typeof MH.swarm.get === 'function' ? MH.swarm.get(s.id) : null;
    const subs = (projection?.kids || M.childrenOf?.(s.id) || []).map((c, idx) => ({
      id: c.id,
      ownerSessionId:c.parentSessionId,
      engine: c.engine,
      role: c.managedOrigin && c.managedOrigin.role || null,
      index: c.managedOrigin && c.managedOrigin.index != null ? c.managedOrigin.index : idx,
      title: cleanSubTitle(c.title || MH.engineName(c.engine)),
      st: childState(c),
      liveOut: childLiveOut(c)
    }));
    const rawNative = projection?.native || M.nativeAgentsOf?.(s) || [];
    const nativeList = MH.swarm && typeof MH.swarm.mergedNativeAgents === 'function'
      ? MH.swarm.mergedNativeAgents(s, rawNative)
      : rawNative;
    nativeList.forEach((row, idx) => subs.push({
      ...row,
      nativeId: row.id,
      title: cleanSubTitle(row.title),
      index: subs.length + idx,
      st: row.state,
      liveOut: row.state === 'running' && row.message ? String(row.message).replace(/\s+/g, ' ').trim().slice(-140) : ''
    }));
    // 单次线性扫描：直接收集后台命令、用户附件与网页来源，不再为全量历史工具构造中间 items 数组
    const bg = [], src = [], webSrc = [];
    const msgs = s.messages || [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m) continue;
      if (m.role === 'user') {
        const atts = m.attachments;
        if (atts && atts.length) {
          for (let j = 0; j < atts.length; j++) {
            const a = atts[j];
            if (!a || typeof a !== 'object') continue;
            const thumb = safeSourceThumb(a);
            const name = a.name || a.path || '附件';
            src.push({
              icon: a.kind === 'image' ? 'image' : 'file',
              text: name,
              path: a.path || a.name || '',
              mid: m.id,
              thumb,
              image: thumb ? {
                id: a.id || '',
                mime: inferImageMime(a),
                name: a.name || '图片',
                src: thumb,
                readonly: a.readonly === true,
                sourceId: a.sourceId || '',
                sourceRevision: a.sourceRevision || '',
              } : null,
            });
          }
        }
      } else if (m.role === 'agent' && m.execution && m.execution.items) {
        const list = m.execution.items;
        const streaming = m.status === 'streaming';
        for (let j = 0; j < list.length; j++) {
          const it = list[j];
          if (!it) continue;
          const kind = it.type || it.kind || '';
          if (!kind) continue;
          if ((it.background || (streaming && RUN.test(it.status || ''))) && BG_RE.test(kind)) {
            bg.push({ text: it.command || it.title || '命令', mid: m.id });
          }
          if (WEB_RE.test(kind)) {
            webSrc.push({ icon: 'globe', text: it.url || it.title || '网页', url: it.url, mid: m.id });
          }
        }
      }
    }
    for (let i = 0; i < webSrc.length; i++) src.push(webSrc[i]);
    const stat = MH.panel && MH.panel.changeStat ? MH.panel.changeStat(s) : { files: MH.panel && MH.panel.changeCount ? MH.panel.changeCount(s) : 0, adds: 0, dels: 0 };
    const changes = stat.files;
    // 卡片标题跟 ChatGPT 一样写项目名（任务标题已经在标题栏里），没有项目时退回任务标题
    const project = s.project ? (M.projectLabel ? M.projectLabel(s.project) : MH.basename(s.project)) : '';
    const wfs = M.sessionWorkflows ? M.sessionWorkflows(s.id) : null;
    const workflow = wfs && wfs.length ? wfs[wfs.length - 1] : null;
    return { arts: MH.panel && MH.panel.artList ? MH.panel.artList(s.id) : [], plan: planOf(s), workflow, subs, swarm, bg, src, changes, stat, project, title: s.title || '新任务' };
  }
  // 运行中用基础层的彗星转圈（颜色跟随运行色）；其余状态是圆点
  /* 图标规则（参考 Claude / ChatGPT / Codex）：
     - 计划步骤是「清单」，完成的那一项带一个细对勾，其余留空位对齐；进行中靠文字流光，不加转圈；
     - 任务列表、状态行、插话标题都是普通文字，不带状态图标，状态靠文字颜色 / 流光表达；
     - 输出内容、来源这类「是什么东西」的列表保留文件类型图标。 */
  const stIc = (st) => '<span class="ov-check" aria-hidden="true">' + (st === 'done' ? MH.icon('check') : '') + '</span>';
  const stTxt = (st) => 'ov-txt' + (st === 'run' ? ' shimmer' : '');
  function sec(title, body, extra) { return '<section class="ov-sec"><h3 class="ov-h">' + esc(title) + (extra || '') + '</h3>' + body + '</section>'; }
  const cleanTaskText = (x, s) => {
    const src = String((x && x.input && x.input.text) || '');
    const sess = s || (x && x.sessionId && M.session ? M.session(x.sessionId) : null);
    const stripped = MH.msg && typeof MH.msg.stripMemberBrief === 'function' ? MH.msg.stripMemberBrief(src, sess) : src;
    return String(stripped || src).replace(/\s+/g, ' ').trim();
  };
  /** 一行可以点的条目：左边图标 / 缩略图，文字，右边可选的数字或箭头 */
  function rowBtn(act, attrs, lead, text, tail, mono) {
    return '<li><button class="ov-row" type="button" data-action="' + act + '"' + attrs + ' title="' + esc(text) + '">' + lead +
      '<span class="ov-txt' + (mono ? ' mono' : '') + '">' + esc(text) + '</span>' + (tail || '') + '</button></li>';
  }
  function summarizeSwarm(swarm, subs) {
    const hasSwarmMembers = Boolean(swarm && Array.isArray(swarm.members) && swarm.members.length);
    if (MH.swarm && typeof MH.swarm.summarize === 'function') {
      const s = MH.swarm.summarize(swarm, hasSwarmMembers ? undefined : { members: subs });
      if (s && typeof s === 'object') return s;
    }
    const rawMembers = (swarm && Array.isArray(swarm.members) && swarm.members.length)
      ? swarm.members
      : (Array.isArray(subs) ? subs : []);
    const postsArr = (swarm && Array.isArray(swarm.posts)) ? swarm.posts : [];
    const doneAgents = new Set();
    let coordDone = false;
    for (let i = 0; i < postsArr.length; i++) {
      const p = postsArr[i];
      if (!p) continue;
      if (p.isDone && p.agent) doneAgents.add(p.agent);
      if (p.agent === 'coordinator') coordDone = Boolean(p.isDone);
    }
    const normState = (m) => {
      const st = String((m && (m.state || m.st)) || '').toLowerCase();
      if (st === 'run' || st === 'working') return 'running';
      if (st === 'completed') return 'done';
      return st || 'unknown';
    };
    const isMon = (m) => Boolean(m && (m.isMonitor || m.role === 'monitor' || /^monitor(?:-\d+)?$/.test(String(m.name || m.title || ''))));
    const isPostedDone = (m) => Boolean(m && (m.postedDone || (m.swarmMember && m.swarmMember.postedDone) || (m.name && doneAgents.has(m.name)) || (m.title && doneAgents.has(m.title))));

    const nonMonitor = rawMembers.filter((m) => !isMon(m));
    const monitors = rawMembers.length - nonMonitor.length;
    const workMembers = nonMonitor.length ? nonMonitor : rawMembers;
    let running = 0, stopping = 0, waiting = 0, idle = 0, failed = 0, activeDone = 0, retiredDone = 0, retiredAborted = 0;
    for (let i = 0; i < workMembers.length; i++) {
      const m = workMembers[i];
      const st = normState(m);
      if (st === 'running') running++;
      else if (st === 'stopping') stopping++;
      else if (st === 'waiting' || st === 'queued') waiting++;
      else if (st === 'idle') idle++;
      else if (st === 'failed' || st === 'interrupted') failed++;
      else if (st === 'done') activeDone++;
      else if (st === 'killed' || m.killed === true) {
        if (isPostedDone(m)) retiredDone++;
        else retiredAborted++;
      }
    }
    const activeRunning = running + stopping;
    const explicitCompleted = Boolean(swarm && swarm.status === 'completed' && !swarm.active && activeRunning === 0);
    const allWorkFinished = workMembers.length > 0 && activeRunning === 0 && waiting === 0 && (activeDone + retiredDone > 0) &&
      workMembers.every((m) => {
        const st = normState(m);
        return st === 'done' || st === 'killed' || m.killed === true;
      });
    const allAborted = workMembers.length > 0 && activeRunning === 0 && waiting === 0 && (activeDone + retiredDone === 0) && retiredAborted === workMembers.length;
    const isLive = Boolean(!explicitCompleted && ((swarm && swarm.active) || activeRunning > 0));
    const isCompleted = Boolean(!isLive && (explicitCompleted || coordDone || allWorkFinished));
    const phase = isLive ? 'running' : isCompleted ? 'completed' : allAborted ? 'ended' : (waiting > 0 || (swarm && swarm.status === 'waiting')) ? 'waiting' : 'idle';

    const usableTotal = workMembers.length - retiredAborted;
    const total = usableTotal > 0 ? usableTotal : workMembers.length;
    let done = activeDone + retiredDone;
    if (isCompleted && total > 0) done = total;
    else if (done > total) done = total;

    let pct = total > 0 ? Math.round((done * 100) / total) : (isCompleted ? 100 : isLive ? 18 : 0);
    if (isCompleted) pct = 100;
    else if (isLive && done < total) pct = Math.min(99, Math.max(pct, 6));
    else pct = Math.max(0, Math.min(100, pct));

    const postCount = (swarm && swarm.counts && Number(swarm.counts.posts)) || postsArr.length || 0;
    const badgeTone = isLive ? 'live' : isCompleted ? 'done' : 'idle';
    const badgeText = isLive
      ? (activeRunning > 0 ? activeRunning + ' 运行中' : '运行中')
      : isCompleted ? '协作完成' : phase === 'ended' ? '已结束' : phase === 'waiting' ? '等待中' : '待命中';
    const shortBadgeText = isLive
      ? (activeRunning > 0 ? activeRunning + ' 运行中' : '运行中')
      : isCompleted ? '已完成' : phase === 'ended' ? '已结束' : phase === 'waiting' ? '等待中' : '待命中';
    const ratioText = total > 0 ? (done + '/' + total + (isCompleted ? ' 已完成' : ' 完成')) : '';
    const metaText = [ratioText, postCount ? postCount + ' 条消息' : ''].filter(Boolean).join(' · ');

    return {
      phase,
      isLive,
      isCompleted,
      badgeTone,
      badgeText,
      shortBadgeText,
      done,
      total,
      pct,
      ratioText,
      metaText,
      postCount,
      running: activeRunning,
      waiting,
      idle,
      failed,
      activeDone,
      retiredDone,
      retiredAborted,
      monitors,
      totalMembers: rawMembers.length,
    };
  }
  function isRetiredDoneSub(x, swarm) {
    if (!x || x.st !== 'killed') return false;
    if (x.postedDone || (x.swarmMember && x.swarmMember.postedDone)) return true;
    const posts = swarm && Array.isArray(swarm.posts) ? swarm.posts : null;
    if (!posts || !posts.length) return false;
    const name = x.title || (x.swarmMember && x.swarmMember.name) || '';
    if (!name) return false;
    for (let i = 0; i < posts.length; i++) {
      if (posts[i] && posts[i].isDone && posts[i].agent === name) return true;
    }
    return false;
  }

  function cardHtml(d, o) {
    o = o || {};
    const openAct = o.demo ? 'demo-dock' : 'ov-open';
    const head = d.project || d.title || '任务概览';
    let h = o.demo ? '' : '<div class="ov-top"><span class="ov-title" title="' + esc(d.project ? d.project + ' · ' + (d.title || '') : head) + '">' + esc(head) + '</span>' +
      '<button class="icon-btn icon-btn-xs ov-pin' + (pinned ? ' is-on' : '') + '" type="button" data-action="ov-pin" aria-pressed="' + pinned + '" data-tip="' + (pinned ? '取消自动常驻（之后点标题栏清单按钮展开）' : '自动常驻右侧（有任务或子智能体时自动显示，右栏打开时自动让开）') + '" aria-label="自动常驻任务概览">' + MH.icon('pin') + '</button>' +
      '<button class="icon-btn icon-btn-xs" type="button" data-action="ov-open" data-tab="plan" data-tip="在右栏打开计划与队列" aria-label="在右栏打开计划与队列">' + MH.icon('panel-right') + '</button></div>';
    // 变更：一行入口（ChatGPT 写法：变更 +增加 −删除），点开右栏的变更页签；还没读到行数时写文件数
    if (d.changes) {
      const st = d.stat || { files: d.changes, adds: 0, dels: 0 };
      const tail = st.adds || st.dels
        ? '<span class="ov-diff" title="' + esc(st.files + ' 个文件') + '"><span class="is-add">+' + st.adds.toLocaleString('en-US') + '</span><span class="is-del">−' + st.dels.toLocaleString('en-US') + '</span></span>'
        : '<span class="ov-count">' + d.changes + ' 个文件</span>';
      h += '<ul class="ov-list ov-lead">' + rowBtn(openAct, ' data-tab="changes"', '<span class="ov-ic">' + MH.icon('git-diff') + '</span>', '变更', tail + MH.icon('chevron-right', 'ov-go')) + '</ul>';
    }
    // 发送进度只在消息旁展示。完整队列由右栏的计划页签按需加载。
    if (d.subs.length || (d.swarm && d.swarm.available)) {
      const run = d.subs.filter((x) => x.st === 'running' || x.st === 'run').length;
      const done = d.subs.filter((x) => x.st === 'done' || x.st === 'completed').length;
      const failed = d.subs.filter(x => x.st === 'failed').length, interrupted = d.subs.filter(x => x.st === 'interrupted').length;
      const queued = d.subs.filter(x => x.st === 'queued').length, waiting = d.subs.filter(x => x.st === 'waiting').length;
      const cancelled = d.subs.filter(x => x.st === 'cancelled' || x.st === 'canceled').length;
      const paused = d.subs.filter(x => x.st === 'paused').length, stopping = d.subs.filter(x => x.st === 'stopping').length;
      const idle = d.subs.filter(x => x.st === 'idle').length, killed = d.subs.filter(x => x.st === 'killed').length;
      const unknown = d.subs.length - run - done - failed - interrupted - queued - waiting - cancelled - paused - stopping - idle - killed;
      const activeWorking = run + stopping;
      const isSwarm = Boolean(d.swarm && d.swarm.available);
      const swSummary = isSwarm ? summarizeSwarm(d.swarm, d.subs) : null;
      const isSwarmLive = Boolean(swSummary && swSummary.isLive);
      const isSwarmCompleted = Boolean(swSummary && swSummary.isCompleted);
      const expanded = o.subsExpanded != null ? Boolean(o.subsExpanded) : subsExpanded;
      const headStat = d.subs.length && d.subs.length === done ? '' : countText({ run, queued, waiting, done, failed, interrupted, cancelled, paused, stopping, unknown, idle, killed, total: d.subs.length });
      const subStLabel = (st, retiredDone) => retiredDone ? '已归档'
        : (st === 'running' || st === 'run') ? '进行中' : (st === 'done' || st === 'completed') ? '已完成'
        : st === 'queued' ? '排队中' : st === 'failed' ? '失败' : st === 'interrupted' ? '已中断' : st === 'idle' ? '空闲' : st === 'killed' ? '已终止'
        : (st === 'cancelled' || st === 'canceled') ? '已取消' : st === 'waiting' ? '等待中' : st === 'stopping' ? '停止中' : '待核对';
      const subRank = (st, retiredDone) => (st === 'running' || st === 'run') ? 0
        : st === 'stopping' ? 1
        : (st === 'queued' || st === 'waiting') ? 2
        : (st === 'failed' || st === 'interrupted') ? 3
        : (st === 'done' || st === 'completed') ? 4
        : st === 'idle' ? 5
        : retiredDone ? 6
        : 7;
      const sortedSubs = d.subs
        .map((x, order) => ({ x, order, retiredDone: isSwarm && isRetiredDoneSub(x, d.swarm) }))
        .sort((a, b) => (subRank(a.x.st, a.retiredDone) - subRank(b.x.st, b.retiredDone)) || (b.order - a.order))
        .map((item) => item.x);
      const subRowHtml = (x, idx) => {
        const actAttr = o.demo ? ' data-action="demo-dock"' : x.nativeId ? ' data-action="ov-sub-native" data-native="' + esc(x.nativeId) + '"' : ' data-action="ov-sub" data-sid="' + esc(x.id) + '"';
        const isLive = x.st === 'running' || x.st === 'run' || x.st === 'stopping';
        const retiredDone = isSwarm && isRetiredDoneSub(x, d.swarm);
        const visualSt = retiredDone ? 'done' : x.st;
        const glyph = x.isSwarm && MH.swarm && MH.swarm.workerGlyphHtml
          ? MH.swarm.workerGlyphHtml(x.title, visualSt, idx)
          : subGlyph(x.role, x.index != null ? x.index : idx);
        return '<li><button class="ov-sa-row' + (isLive ? ' is-running' : '') + (retiredDone ? ' is-retired-done' : '') + '" type="button"' + actAttr + ' title="' + esc(x.title) + '">' +
          glyph +
          '<span class="ov-sa-title' + (isLive ? ' shimmer' : '') + '">' + esc(x.title) + '</span>' +
          '<span class="ov-sa-st is-' + esc(visualSt) + '">' + esc(subStLabel(x.st, retiredDone)) + '</span></button></li>';
      };
      const posts = swSummary ? swSummary.postCount : 0;
      if (isSwarm && (isSwarmCompleted || swSummary.phase === 'ended')) {
        // 已完成/已结束的蜂群默认收起为单行紧凑摘要，带明确语义徽章与 100% 进度条，不挤占下方「输出内容」与「来源」
        const hubIcon = MH.swarm && MH.swarm.hubSvg ? MH.swarm.hubSvg(false, 16) : MH.icon('users', 'ic-xs');
        const badgeCls = isSwarmCompleted ? 'is-done' : 'is-idle';
        const badgeLbl = swSummary.shortBadgeText || (isSwarmCompleted ? '已完成' : '已结束');
        const summaryMeta = swSummary.total > 0
          ? (swSummary.done + '/' + swSummary.total + (isSwarmCompleted ? ' 已完成' : ' 完成') + (posts ? ' · ' + posts + ' 条消息' : ''))
          : (posts ? (isSwarmCompleted ? '全部完成 · ' : '') + posts + ' 条消息' : (isSwarmCompleted ? '全部完成' : '已结束'));
        const toggleAttrs = d.subs.length
          ? ' data-action="ov-subs-toggle" aria-expanded="' + expanded + '" data-tip="' + (expanded ? '收起蜂群成员详情' : '展开查看蜂群成员状态') + '"'
          : ' data-action="' + openAct + '" data-tab="agents" data-tip="在右栏打开蜂群看板"';
        const compactBar = '<div class="ov-swarm-compact">' +
          '<button class="ov-swarm-summary-btn" type="button"' + toggleAttrs + '>' +
          '<span class="ov-swarm-head">' + hubIcon + '<span class="ov-swarm-summary-text">' +
          '<span class="ov-swarm-title-row"><span class="ov-swarm-name">蜂群协作</span><span class="ov-count ' + badgeCls + '">' + esc(badgeLbl) + '</span></span>' +
          '<span class="ov-swarm-meta tnum">' + esc(summaryMeta) + '</span></span></span>' +
          (d.subs.length ? MH.icon('chevron-down', 'ov-chev') : '') + '</button>' +
          '<button class="ov-swarm-board-btn is-settled is-compact" type="button" data-action="' + openAct + '" data-tab="agents" aria-label="打开蜂群看板" data-tip="在右栏打开蜂群看板"><span>看板' + (posts ? ' · ' + posts : '') + '</span>' + MH.icon('chevron-right', 'ov-go') + '</button></div>' +
          '<div class="ov-swarm-progress is-compact" aria-hidden="true"><div class="ov-swarm-progress-fill ' + badgeCls + '" style="width:' + Math.max(0, Math.min(100, swSummary.pct)) + '%"></div></div>';
        let detailHtml = '';
        if (expanded && sortedSubs.length) {
          const shownSubs = sortedSubs.slice(0, 10);
          detailHtml = '<ul class="ov-sa-list">' + shownSubs.map(subRowHtml).join('') + '</ul>' +
            (sortedSubs.length > shownSubs.length ? '<button class="ov-more" type="button" data-action="' + openAct + '" data-tab="agents">查看全部（' + d.subs.length + '）</button>' : '');
        }
        h += '<section class="ov-sec ov-sec-swarm is-settled ' + badgeCls + (expanded ? ' is-expanded' : '') + '">' + compactBar + detailHtml + '</section>';
      } else if (isSwarm) {
        // 运行中或待命中的蜂群：标题栏严格单行（短胶囊「N 运行中」或「待命中」），下方以细进度条 + N/M 完成汇报进度
        const activeRows = sortedSubs.filter((x) => x.st === 'running' || x.st === 'run' || x.st === 'stopping');
        const waitingRows = sortedSubs.filter((x) => x.st === 'waiting' || x.st === 'queued' || x.st === 'idle');
        const primaryRows = activeRows.length ? activeRows.slice(0, 4) : (waitingRows.length ? waitingRows.slice(0, 4) : sortedSubs.slice(0, 4));
        const shownSubs = expanded ? sortedSubs.slice(0, 10) : primaryRows;
        const hiddenRest = Math.max(0, sortedSubs.length - shownSubs.length);
        const restToggle = !expanded && hiddenRest > 0
          ? '<button class="ov-subs-rest" type="button" data-action="ov-subs-toggle" aria-expanded="false"><span>其余 ' + hiddenRest + ' 项</span>' + MH.icon('chevron-down', 'ov-chev') + '</button>'
          : expanded && sortedSubs.length > primaryRows.length
            ? (sortedSubs.length > shownSubs.length ? '<button class="ov-more" type="button" data-action="' + openAct + '" data-tab="agents">查看全部（' + d.subs.length + '）</button>' : '') +
              '<button class="ov-subs-rest is-expanded" type="button" data-action="ov-subs-toggle" aria-expanded="true"><span>收起非活跃成员</span>' + MH.icon('chevron-down', 'ov-chev') + '</button>'
            : '';
        const toneCls = isSwarmLive ? 'is-live' : 'is-idle';
        const pillText = swSummary.shortBadgeText || (isSwarmLive ? (swSummary.running ? swSummary.running + ' 运行中' : '运行中') : '待命中');
        const ratioLabel = swSummary.total > 0 ? (swSummary.done + '/' + swSummary.total + ' 完成') : (swSummary.pct + '%');
        const progressBarHtml = '<div class="ov-swarm-meta-bar">' +
          '<div class="ov-swarm-progress" aria-hidden="true"><div class="ov-swarm-progress-fill ' + toneCls + '" style="width:' + Math.max(0, Math.min(100, swSummary.pct)) + '%"></div></div>' +
          '<span class="ov-swarm-ratio tnum">' + esc(ratioLabel) + '</span></div>';
        const rowsHtml = progressBarHtml +
          (shownSubs.length ? '<ul class="ov-sa-list">' + shownSubs.map(subRowHtml).join('') + '</ul>' : '') +
          restToggle +
          '<button class="ov-swarm-board-btn ' + (isSwarmLive ? 'is-live' : 'is-settled') + '" type="button" data-action="' + openAct + '" data-tab="agents"><span>打开蜂群看板' + (posts ? ' · ' + posts + ' 条消息' : '') + '</span>' + MH.icon('chevron-right', 'ov-go') + '</button>';
        const secHeadLead = MH.swarm && MH.swarm.hubSvg
          ? '<span class="ov-swarm-head">' + MH.swarm.hubSvg(isSwarmLive, 16) + '<span>蜂群协作</span></span>'
          : '<span class="ov-swarm-head"><span>蜂群协作</span></span>';
        h += '<section class="ov-sec ov-sec-swarm ' + toneCls + (expanded ? ' is-expanded' : '') + '"><button class="ov-subs ov-h" type="button" data-action="' + openAct + '" data-tab="agents" data-tip="在右栏查看全部蜂群成员">' + secHeadLead +
          '<span class="ov-count ' + toneCls + '">' + esc(pillText) + '</span></button>' + rowsHtml + '</section>';
      } else {
        const defaultLimit = activeWorking === 0 && sortedSubs.length > 4 ? 3 : 8;
        const shownSubs = expanded ? sortedSubs.slice(0, 8) : sortedSubs.slice(0, defaultLimit);
        const restToggle = activeWorking === 0 && sortedSubs.length > 4
          ? (expanded
            ? (sortedSubs.length > shownSubs.length ? '<button class="ov-more" type="button" data-action="' + openAct + '" data-tab="agents">查看全部（' + d.subs.length + '）</button>' : '') +
              '<button class="ov-subs-rest is-expanded" type="button" data-action="ov-subs-toggle" aria-expanded="true"><span>收起</span>' + MH.icon('chevron-down', 'ov-chev') + '</button>'
            : '<button class="ov-subs-rest" type="button" data-action="ov-subs-toggle" aria-expanded="false"><span>其余 ' + (sortedSubs.length - shownSubs.length) + ' 项</span>' + MH.icon('chevron-down', 'ov-chev') + '</button>')
          : (sortedSubs.length > shownSubs.length ? '<button class="ov-more" type="button" data-action="' + openAct + '" data-tab="agents">查看全部（' + d.subs.length + '）</button>' : '');
        const rowsHtml = '<ul class="ov-sa-list">' + shownSubs.map(subRowHtml).join('') + '</ul>' + restToggle;
        h += '<section class="ov-sec"><button class="ov-subs ov-h" type="button" data-action="' + openAct + '" data-tab="agents" data-tip="在右栏查看全部子智能体"><span>子智能体</span>' +
          (headStat ? '<span class="ov-count">' + esc(headStat) + '</span>' : '') + '</button>' + rowsHtml + '</section>';
      }
    }
    if (d.plan) {
      const done = d.plan.steps.filter((x) => x.st === 'done').length;
      const allDone = done === d.plan.steps.length;
      const taskIcon = '<svg class="ov-task-ic" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.1 4.6l1.35 1.35 2.45-2.6M2.1 10.7l1.35 1.35 2.45-2.6M8.2 4.7h5.6M8.2 10.8h5.6" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      h += '<section class="ov-sec ov-sec-plan"><button class="ov-plan-btn' + (allDone ? ' is-all-done' : '') + '" type="button" data-action="' + openAct + '" data-tab="plan" data-tip="在右栏查看目标任务">' +
        '<span class="ov-plan-top">' + taskIcon + '<span class="ov-plan-title">目标任务</span><span class="ov-count">' + done + '/' + d.plan.steps.length + '</span></span>' +
        (allDone ? '' : '<ol class="ov-plan">' + d.plan.steps.slice(0, 6).map((x) => '<li class="is-' + x.st + '">' + stIc(x.st) + '<span class="' + stTxt(x.st) + '">' + esc(x.text) + '</span></li>').join('') +
        (d.plan.steps.length > 6 ? '<span class="ov-more-note">还有 ' + (d.plan.steps.length - 6) + ' 步</span>' : '') + '</ol>') + '</button></section>';
    }
    if (d.workflow) h += sec('团队工作流', '<button type="button" class="ov-plan-btn" data-action="' + openAct + '" data-tab="plan">' + esc(d.workflow.name || '协作团队') + ' · ' + esc(d.workflow.status || '未开始') + '</button>');
    if (d.bg.length) h += sec('后台进程', '<ul class="ov-list">' + d.bg.slice(0, 4).map((x) => rowBtn(o.demo ? 'demo-dock' : 'ov-goto', ' data-mid="' + esc(x.mid || '') + '"', '<span class="ov-ic">' + MH.icon('terminal') + '</span>', x.text, '', true)).join('') + '</ul>');
    if (d.arts.length) {
      const shown = more ? d.arts : d.arts.slice(0, 5);
      const artLead = (a) => {
        if (a.thumb) return '<img class="ov-thumb is-img" src="' + esc(a.thumb) + '" alt="" loading="lazy" decoding="async">';
        if (a.type !== 'web' && typeof MH.fileBadge === 'function') return '<span class="ov-thumb is-ft">' + MH.fileBadge(a.name, 'ov-ft-badge') + '</span>';
        return '<span class="ov-thumb is-ic">' + MH.icon(a.type === 'image' || a.type === 'svg' ? 'image' : a.type === 'web' ? 'globe' : 'file') + '</span>';
      };
      h += sec('输出内容', '<ul class="ov-list">' + shown.map((a) => rowBtn(o.demo ? 'demo-art' : 'ov-art', ' data-id="' + esc(a.id) + '"', artLead(a), a.name)).join('') + '</ul>' +
        (d.arts.length > 5 ? '<button class="ov-more" type="button" data-action="' + (o.demo ? 'demo-dock' : 'ov-open') + '" data-tab="files">' + MH.icon('layers') + '查看全部（' + d.arts.length + '）</button>' : ''), '<span class="ov-count">' + d.arts.length + '</span>');
    }
    if (d.src.length) {
      const shown = more ? d.src : d.src.slice(0, 4);
      const srcLead = (x) => {
        if (x.thumb) return '<img class="ov-thumb is-img" src="' + esc(x.thumb) + '" alt="" loading="lazy" decoding="async">';
        if (!x.url && typeof MH.fileBadge === 'function') return '<span class="ov-thumb is-ft">' + MH.fileBadge(x.path || x.text, 'ov-ft-badge') + '</span>';
        return '<span class="ov-ic">' + MH.icon(x.icon) + '</span>';
      };
      const srcRow = (x) => {
        const act = o.demo ? 'demo-dock' : x.url ? 'ov-url' : x.image ? 'ov-img' : 'ov-goto';
        const attrs = x.url
          ? ' data-url="' + esc(x.url) + '"'
          : x.image
            ? ' data-mid="' + esc(x.mid || '') + '" data-image-id="' + esc(x.image.id) + '" data-image-src="' + esc(x.image.src) + '" data-image-name="' + esc(x.image.name) + '" data-image-mime="' + esc(x.image.mime) + '"' +
              (x.image.readonly ? ' data-image-readonly="true" data-image-source="' + esc(x.image.sourceId) + '" data-image-revision="' + esc(x.image.sourceRevision) + '"' : '')
            : ' data-mid="' + esc(x.mid || '') + '"';
        return '<li' + (x.thumb ? ' class="has-thumb"' : '') + '><button class="ov-row' + (x.thumb ? ' has-thumb' : '') + '" type="button" data-action="' + act + '"' + attrs + ' title="' + esc(x.text) + '">' +
          srcLead(x) + '<span class="ov-txt">' + esc(x.text) + '</span></button></li>';
      };
      h += sec('来源', '<ul class="ov-list">' + shown.map(srcRow).join('') + '</ul>' +
        (d.src.length > 4 ? '<button class="ov-more" type="button" data-action="ov-more">' + MH.icon('link') + (more ? '收起' : '查看全部（' + d.src.length + '）') + '</button>' : ''), '<span class="ov-count">' + d.src.length + '</span>');
    }
    return h + (h.indexOf('ov-sec') < 0 && !d.changes ? '<div class="ov-empty mh-empty is-compact"><span class="mh-empty-desc">暂时没有进行中的消息、变更、子智能体或来源。智能体工作时会出现在这里。</span></div>' : '');
  }
  function planHtml(d) {
    if (!d.plan) return '<div class="pn-empty mh-empty is-compact"><span class="pn-empty-ic mh-empty-ic">' + MH.icon('plan') + '</span><b class="mh-empty-title">还没有模型计划</b><span class="mh-empty-desc">智能体通过结构化计划事件或计划工具更新后，会在这里列出每一步和进度。</span></div>';
    const done = d.plan.steps.filter((x) => x.st === 'done').length;
    return '<div class="pl-dock"><div class="pl-dock-head"><b>' + esc(d.plan.from) + '</b><span>' + done + '/' + d.plan.steps.length + ' 完成</span></div><ol class="ov-plan is-big">' +
      d.plan.steps.map((x, i) => '<li class="is-' + x.st + '">' + stIc(x.st) + '<span class="pl-n">' + (i + 1) + '</span><span class="' + stTxt(x.st) + '">' + esc(x.text) + '</span></li>').join('') + '</ol></div>';
  }
  function workflowHtml(workflow) {
    if (!workflow) return '';
    return '<section class="pl-group"><div class="pl-dock-head"><b>团队工作流 · ' + esc(workflow.name || '协作团队') + '</b></div><ol class="ov-plan">' +
      (workflow.steps || []).map(step => '<li><span>' + esc((step.role || MH.engineName(step.engine)) + ' · ' + (TASK_ST[step.status]?.[1] || step.status || '未开始')) + '</span></li>').join('') + '</ol></section>';
  }
  function compactPlanSig(p) {
    if (!p) return '';
    const steps = p.steps || [];
    let out = (p.from || '') + '\x1f' + steps.length;
    for (let i = 0; i < steps.length; i++) {
      const x = steps[i];
      out += '\x1e' + (x.st || '') + '\x1f' + (x.text || '');
    }
    return out;
  }
  function compactWorkflowSig(wf) {
    if (!wf) return '';
    const steps = wf.steps || [];
    let out = (wf.id || '') + '\x1f' + (wf.name || '') + '\x1f' + (wf.status || '') + '\x1f' + steps.length;
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      out += '\x1e' + ((st && (st.role || st.engine)) || '') + '\x1f' + ((st && st.status) || '');
    }
    return out;
  }
  const planSig = (s) => compactPlanSig(planOf(s));

  /* ===== 任务队列：这个任务（含并行小组成员）在后端的执行任务，按 进行中 / 排队中 / 最近 分组 ===== */
  const LIVE = new Set(['running', 'stopping', 'queued']);
  const TASK_ST = { running: ['run', '执行中'], stopping: ['run', '正在停止'], queued: ['todo', '排队中'], completed: ['done', '已完成'], failed: ['fail', '失败'], interrupted: ['stop', '已中断'], cancelled: ['stop', '已取消'], canceled: ['stop', '已取消'], paused: ['stop', '已暂停'] };
  function taskState(task) {
    const label = { preparing: '准备中', 'waiting-for-user': '等待人工处理', 'waiting-for-children': '等待子智能体', retrying: '等待重试', 'stop-requested': '正在停止', unconfirmed: '结束待核对' }[task.executionPhase];
    return label && ['running', 'stopping'].includes(task.status) ? ['run', label] : TASK_ST[task.status] || ['todo', task.status || '未知'];
  }
  function queueReason(t) {
    if (t?.steerDelivery?.state === 'unknown') return '引导结果待核对，不会自动派发或重复发送';
    if (t?.steerDelivery?.state === 'submitting') return '等待引导受理回执';
    const r = t && t.queueReason, n = r && Number(r.limit) > 0 ? '（' + Number(r.limit) + ' 个）' : '';
    if (!r || !r.code) return '等待前面的任务完成后自动开始';
    const held = typeof M.unconfirmedBlock === 'function' ? M.unconfirmedBlock(r, t.sessionId) : null;
    if (held) return held.text;
    if (r.code === 'session-busy') return '等当前这一轮完成后自动发送';
    if (r.code === 'global-limit') return '同时执行已满' + n + '，空闲后自动开始';
    if (r.code === 'engine-limit') return (r.engine ? MH.engineName(r.engine) + ' ' : '') + '同时执行已满' + n + '，空闲后自动开始';
    if (r.code === 'source-limit') return '该模型来源同时执行已满' + n + '，空闲后自动开始';
    if (r.code === 'account-limit') return '该账号同时执行已满' + n + '，空闲后自动开始';
    if (r.code === 'project-write') return '等同一项目里正在改文件的任务结束后自动开始';
    return '等待前面的任务完成后自动开始';
  }
  function tasksOf(s) {
    if (!s) return [];
    const invs = s.managedInvocations;
    const managedChildIds = new Set();
    if (invs) {
      const vals = Object.values(invs);
      for (let i = 0; i < vals.length; i++) {
        const ch = vals[i] && vals[i].children;
        if (!ch) continue;
        for (let j = 0; j < ch.length; j++) if (ch[j] && ch[j].sessionId) managedChildIds.add(ch[j].sessionId);
      }
    }
    const ids = new Set([s.id]);
    const kids = M.childrenOf ? M.childrenOf(s.id) : null;
    if (kids) {
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i];
        if (c && !c.managedOrigin && !managedChildIds.has(c.id)) ids.add(c.id);
      }
    }
    const out = [];
    if (typeof M.sessionTasks === 'function') {
      for (const id of ids) {
        const list = M.sessionTasks(id);
        for (let i = 0; i < list.length; i++) {
          const t = list[i];
          if (t && !t.workflowId && !t.managedOrigin && !managedChildIds.has(t.sessionId)) out.push(t);
        }
      }
      return out;
    }
    const all = M.tasks;
    if (!all || !all.length) return [];
    for (let i = 0; i < all.length; i++) {
      const t = all[i];
      if (t && !t.workflowId && !t.managedOrigin && !managedChildIds.has(t.sessionId) && ids.has(t.sessionId)) out.push(t);
    }
    return out;
  }
  function taskGroups(s) {
    const all = tasksOf(s);
    const at = (t) => String(t.finishedAt || t.startedAt || t.createdAt || '');
    return {
      live: all.filter((t) => t.status === 'running' || t.status === 'stopping'),
      queued: all.filter((t) => t.status === 'queued').sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))),
      recent: all.filter((t) => !LIVE.has(t.status)).sort((a, b) => at(b).localeCompare(at(a))).slice(0, 8),
      total: all.length
    };
  }
  /** 右栏页签上的数字：进行中 + 排队中 */
  const activeCount = (s) => tasksOf(s).filter((t) => LIVE.has(t.status)).length;
  const clock = (iso) => { const d = iso ? new Date(iso) : null; return d && !isNaN(d) ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''; };
  function taskRow(t, s) {
    const st = taskState(t);
    const inp = t.input || {};
    const raw = cleanTaskText(t, s);
    const text = raw ? raw.slice(0, 160) : t.workflowId ? '团队步骤' : '（仅附件）';
    const engine = t.engine || inp.engine || s.engine;
    let pos = '';
    if (t.status === 'queued' && M.queueOf) { const i = M.queueOf(t.sessionId).findIndex(q => q.id === t.id); if (i >= 0) pos = '本对话第 ' + (i + 1) + ' 位'; }
    const meta = [engine ? MH.engineName(engine) : '', t.model || inp.model || '', t.workflowId ? '团队第 ' + ((t.stepIndex | 0) + 1) + ' 步' : '', st[1], pos,
      t.status === 'queued' ? '提交于 ' + clock(t.createdAt) : clock(t.startedAt || t.createdAt) ? (t.status === 'running' ? '开始于 ' : '') + clock(t.finishedAt || t.startedAt || t.createdAt) : ''].filter(Boolean).join(' · ');
    const err = st[0] === 'fail' && t.error ? String(t.error.message || t.error).slice(0, 200) : '';
    const note = t.status === 'queued' ? queueReason(t) : err;
    const act = t.status === 'queued' && !t.workflowId && !(M.queueSteerBlocked && M.queueSteerBlocked(t)) ? '<button class="btn btn-ghost btn-sm pl-task-btn" type="button" data-action="pn-task-cancel" data-task="' + esc(t.id) + '" aria-label="取消这条排队任务">取消</button>' : '';
    return '<li class="pl-task is-' + st[0] + '" data-task-row="' + esc(t.id) + '">' +
      '<span class="pl-task-main"><span class="pl-task-text' + (st[0] === 'run' ? ' shimmer' : '') + '" title="' + esc(raw || text) + '">' + esc(text) + '</span>' +
      '<span class="pl-task-meta">' + esc(meta) + '</span>' + (note ? '<span class="pl-task-note' + (err ? ' is-err' : '') + '">' + esc(note) + '</span>' : '') + '</span>' + act + '</li>';
  }
  function tasksHtml(s) {
    const g = taskGroups(s), plan = planOf(s), workflow = (M.sessionWorkflows ? M.sessionWorkflows(s.id) : []).slice(-1)[0];
    if (!g.total && !plan && !workflow) return '<div class="pn-empty"><span class="pn-empty-ic">' + MH.icon('list') + '</span><b>还没有任务</b><span>模型计划、用户消息队列和团队工作流将在这里分别显示。</span></div>';
    const group = (title, list, extra) => list.length ? '<section class="pl-group"><div class="pl-dock-head"><b>' + esc(title) + '</b><span>' + (extra || list.length + ' 个') + '</span></div><ol class="pl-tasks">' + list.map((t) => taskRow(t, s)).join('') + '</ol></section>' : '';
    let h = '<div class="pl-dock"><div class="pl-dock-head"><b>消息队列</b><span>用户消息的执行记录</span></div>';
    h += group('进行中', g.live);
    h += group('排队中', g.queued, g.queued.length + ' 个 · 按顺序自动开始');
    if (plan) {
      const done = plan.steps.filter((x) => x.st === 'done').length;
      h += '<section class="pl-group"><div class="pl-dock-head"><b>' + esc(plan.from) + '</b><span>' + done + '/' + plan.steps.length + ' 完成</span></div><ol class="ov-plan is-big">' +
        plan.steps.map((x, i) => '<li class="is-' + x.st + '">' + stIc(x.st) + '<span class="pl-n">' + (i + 1) + '</span><span class="' + stTxt(x.st) + '">' + esc(x.text) + '</span></li>').join('') + '</ol></section>';
    }
    if (!g.live.length && !g.queued.length) h += '<div class="pl-idle">当前没有正在执行或排队的任务。</div>';
    h += group('最近任务', g.recent, g.total > g.recent.length ? '最近 ' + g.recent.length + ' 个，共 ' + g.total + ' 个' : '');
    h += workflowHtml(workflow);
    return h + '</div>';
  }
  function compactTaskListSig(list) {
    if (!list || !list.length) return '';
    let out = String(list.length);
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      const inp = t.input;
      const txt = inp && inp.text != null ? (typeof inp.text === 'string' ? inp.text : String(inp.text)) : '';
      const r = t.queueReason;
      const qr = r ? (r.code || '') + ':' + (r.limit || '') + ':' + (r.engine || '') + ':' + (r.unconfirmedSessionId || '') : '';
      const err = t.error ? String(t.error.message || t.error).slice(0, 200) : '';
      out += '\x1e' +
        (t.id || '') + '\x1f' +
        (t.status || '') + '\x1f' +
        (t.executionPhase || '') + '\x1f' +
        qr + '\x1f' +
        ((t.steerDelivery && t.steerDelivery.state) || '') + '\x1f' +
        (t.steering ? '1' : '0') + '\x1f' +
        (t.queueRank || '') + '\x1f' +
        err + '\x1f' +
        (t.startedAt || '') + '\x1f' +
        (t.finishedAt || '') + '\x1f' +
        (t.createdAt || '') + '\x1f' +
        (t.responseMessageId || '') + '\x1f' +
        (t.workflowId || '') + '\x1f' +
        (t.stepIndex ?? '') + '\x1f' +
        (t.engine || (inp && inp.engine) || '') + '\x1f' +
        (t.model || (inp && inp.model) || '') + '\x1f' +
        (t.sessionId || '') + '\x1f' +
        txt.length + '\x1f' +
        txt.slice(0, 180) +
        (txt.length > 180 ? '\x1f' + txt.slice(-60) : '');
    }
    return out;
  }
  function taskSig(s) {
    if (!s) return '';
    const wfs = M.sessionWorkflows ? M.sessionWorkflows(s.id) : null;
    const wf = wfs && wfs.length ? wfs[wfs.length - 1] : null;
    return compactTaskListSig(tasksOf(s)) + '\x1d' + compactPlanSig(planOf(s)) + '\x1d' + compactWorkflowSig(wf);
  }
  function cardSig(d) {
    let out = (d.project || '') + '\x1f' + (d.title || '') + '\x1f' +
      (d.changes || 0) + '\x1f' +
      (d.stat ? (d.stat.files || 0) + ':' + (d.stat.adds || 0) + ':' + (d.stat.dels || 0) : '') + '\x1f' +
      (more ? '1' : '0') + (subsExpanded ? '1' : '0') + (pinned ? '1' : '0') + '\x1d' +
      compactPlanSig(d.plan) + '\x1d' +
      compactWorkflowSig(d.workflow) + '\x1d';
    const arts = d.arts || [];
    out += '\x1d' + arts.length;
    for (let i = 0; i < arts.length; i++) {
      const a = arts[i];
      out += '\x1e' + (a.id || '') + '\x1f' + (a.name || '') + '\x1f' + (a.type || '') + '\x1f' + (a.thumb || '');
    }
    const subs = d.subs || [];
    out += '\x1d' + (d.swarm ? ((d.swarm.available ? '1' : '0') + ':' + (d.swarm.active ? '1' : '0') + ':' + (d.swarm.status || '') + ':' + (d.swarm.revision || '1') + ':' + (d.swarm.counts && d.swarm.counts.posts || 0)) : '') + '\x1d' + subs.length;
    for (let i = 0; i < subs.length; i++) {
      const x = subs[i];
      out += '\x1e' + (x.id || '') + '\x1f' + (x.nativeId || '') + '\x1f' + (x.st || '') + '\x1f' +
        (x.title || '') + '\x1f' + (x.liveOut || '') + '\x1f' +
        (x.role || '') + '\x1f' + (x.index ?? '');
    }
    const bg = d.bg || [];
    out += '\x1d' + bg.length;
    for (let i = 0; i < bg.length; i++) {
      const x = bg[i];
      out += '\x1e' + (x.mid || '') + '\x1f' + (x.text || '');
    }
    const src = d.src || [];
    out += '\x1d' + src.length;
    for (let i = 0; i < src.length; i++) {
      const x = src[i];
      const img = x.image;
      out += '\x1e' + (x.icon || '') + '\x1f' + (x.text || '') + '\x1f' + (x.path || '') + '\x1f' +
        (x.url || '') + '\x1f' + (x.mid || '') + '\x1f' + (x.thumb || '') +
        (img ? '\x1f' + (img.id || '') + ':' + (img.mime || '') + ':' + (img.name || '') + ':' + (img.src || '') + ':' + (img.readonly ? '1' : '0') + ':' + (img.sourceId || '') + ':' + (img.sourceRevision || '') : '');
    }
    return out;
  }

  function taskId() { const r = MH.state && MH.state.route; return r && r.name === 'task' ? r.params.id : null; }
  /** 常驻：贴合标题栏下方、避开滚动条停靠在对话区右上角；弹出：紧贴标题栏下方右对齐。高度不超过对话区，底部给输入舱留位 */
  function place() {
    if (!card || !thread || !on) return;
    // Read-then-write separation: collect all layout metrics before mutating styles to avoid forced synchronous reflows.
    const btn = thread.querySelector('.th-ov-btn'), head = thread.querySelector('.th-head'), foot = thread.querySelector('.th-foot');
    const tr = thread.getBoundingClientRect();
    const br = btn && mode === 'pop' ? btn.getBoundingClientRect() : null;
    const headH = head ? head.offsetHeight : 52;
    const mrail = mode !== 'pop' ? thread.querySelector('.th-mrail:not([hidden])') : null;
    const railH = mrail ? mrail.offsetHeight : 0;
    const footH = mode === 'pop' ? 0 : (foot ? foot.offsetHeight : 120);
    const threadH = thread.clientHeight;
    const cw = br ? (card.offsetWidth || 300) : 0;

    const top = headH + railH + (br ? 4 : 8);
    const right = br ? Math.max(16, Math.round(tr.right - br.right - 2)) : 20;
    const bottom = mode === 'pop' ? 16 : footH + 12;
    card.style.top = top + 'px';
    card.style.right = right + 'px';
    card.style.maxHeight = Math.max(160, threadH - top - bottom) + 'px';
    if (card.style && typeof card.style.setProperty === 'function') {
      if (br) {
        const cardLeft = tr.right - right - cw;
        const btnCx = br.left + br.width / 2;
        const ox = Math.max(18, Math.min(Math.max(18, cw - 18), Math.round(btnCx - cardLeft)));
        card.style.setProperty('--origin', ox + 'px 0%');
        card.style.setProperty('--pop-x', '4px');
        card.style.setProperty('--pop-y', '-12px');
      } else {
        card.style.setProperty('--origin', '100% 0%');
        card.style.setProperty('--pop-x', '8px');
        card.style.setProperty('--pop-y', '-6px');
      }
    }
  }
  function setPop(v, focusBack) {
    pop = !!v;
    if (!pop && card && card.contains(document.activeElement) && focusBack !== false) { const b = thread && thread.querySelector('.th-ov-btn'); if (b) b.focus({ preventScroll: true }); }
    update(true);
  }
  function update(force, repositionOnly) {
    const id = taskId();
    const t = id ? document.querySelector('#view .thread') : null;
    if (t !== thread) {
      if (ro) { ro.disconnect(); ro = null; }
      thread = t; card = null; sig = ''; pop = false; mode = ''; more = false; subsExpanded = false;
      if (thread) {
        card = document.createElement('aside');
        card.className = 'ov-card'; card.setAttribute('aria-label', '任务概览');
        card.addEventListener('error', (e) => {
          const img = e.target;
          if (!img || img.tagName !== 'IMG' || !img.classList.contains('ov-thumb')) return;
          if (MH.msg && MH.msg.markImageFailed) MH.msg.markImageFailed(img.getAttribute('src'));
          const wrap = document.createElement('span');
          wrap.className = 'ov-thumb is-ft';
          wrap.innerHTML = typeof MH.fileBadge === 'function' ? MH.fileBadge('image.png', 'ov-ft-badge') : MH.icon('image');
          img.replaceWith(wrap);
        }, true);
        thread.appendChild(card);
        if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(() => schedule('place')); ro.observe(thread); }
      }
    }
    if (!thread || !card) return;
    // 仅尺寸变化触发重排且停靠模式未越界时，直接重算位置，跳过全量消息/产物/子智能体扫描
    if (repositionOnly && !force && t === thread && on) {
      const w = thread.clientWidth;
      const nextMode = pinned && !panelOpen() && !lanesOn() && w >= DOCK_MIN ? (w >= FLOAT_MIN ? 'float' : 'dock') : (pop ? 'pop' : '');
      if (nextMode === mode) {
        place();
        return;
      }
    }
    const s = M.session(id);
    const threadW = thread.clientWidth;
    const maybeVisible = pop || (pinned && !panelOpen() && !lanesOn() && threadW >= DOCK_MIN);
    const d = s && maybeVisible ? data(s) : null;
    const next = maybeVisible ? modeOf(d) : '';
    if (next !== mode) { mode = next; force = true; }
    // 常驻能显示时就不需要「弹出」状态了（例如关掉右栏后）
    if (mode === 'float' || mode === 'dock') pop = false;
    on = !!mode;
    thread.classList.toggle('has-ov', on);
    thread.classList.toggle('ov-float', mode === 'float');
    thread.classList.toggle('ov-dock', mode === 'dock');
    card.classList.toggle('is-pop', mode === 'pop');
    card.classList.toggle('is-pinned', mode === 'float' || mode === 'dock');
    if (mode === 'pop') card.setAttribute('role', 'dialog'); else card.removeAttribute('role');
    const b = thread.querySelector('.th-ov-btn');
    if (b) {
      b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', on); b.setAttribute('aria-expanded', on);
      b.dataset.tip = mode === 'pop' ? '收起任务概览' : on ? '任务概览（自动常驻中，点击取消）' : pinned ? '展开任务概览（有任务或子智能体时会自动常驻）' : '展开任务概览';
    }
    if (!on || !s || !d) {
      if (card.innerHTML) {
        const reduced = !!((MH.motion && MH.motion.reduced && MH.motion.reduced()) || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches));
        if (thread && !reduced) {
          thread.querySelectorAll(':scope > .ov-card.is-leaving').forEach((g) => g.remove());
          const ghost = card.cloneNode(true);
          ghost.removeAttribute('role');
          ghost.setAttribute('aria-hidden', 'true');
          ghost.inert = true;
          ghost.classList.add('is-leaving');
          ghost.querySelectorAll('[id],[data-action],[role]').forEach((n) => {
            n.removeAttribute('id'); n.removeAttribute('data-action'); n.removeAttribute('role');
          });
          thread.appendChild(ghost);
          setTimeout(() => { if (ghost.isConnected) ghost.remove(); }, 180);
        }
        card.innerHTML = ''; sig = '';
      }
      return;
    }
    const g = cardSig(d);
    const changed = !!(force || g !== sig);
    if (changed) { sig = g; card.innerHTML = cardHtml(d); place(); }
    else if (repositionOnly) { place(); }
  }
  let forceNext = false, placeNext = false, streamTimer = 0, streamDueAt = 0, lastUpdateAt = 0, typingDeferred = false;
  const runScheduled = () => {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; lastUpdateAt = Date.now(); const f = forceNext, p = placeNext; forceNext = false; placeNext = false; update(f, p); });
  };
  const schedule = (force, fromStream, delayMs) => {
    if (force === true) {
      forceNext = true;
      typingDeferred = false;
      if (streamTimer) { clearTimeout(streamTimer); streamTimer = 0; streamDueAt = 0; }
      runScheduled();
      return;
    }
    // 键入/IME 组合期间让位主线程，避免后台事件与尺寸波动触发概览卡片重扫
    if (typeof MH.typingActive === 'function' && MH.typingActive() && typeof MH.afterTyping === 'function') {
      if (force === 'place') placeNext = true;
      if (streamTimer) { clearTimeout(streamTimer); streamTimer = 0; streamDueAt = 0; }
      if (!typingDeferred) {
        typingDeferred = true;
        MH.afterTyping(() => {
          typingDeferred = false;
          runScheduled();
        });
      }
      return;
    }
    if (force === 'place') {
      placeNext = true;
      if (streamTimer) { clearTimeout(streamTimer); streamTimer = 0; streamDueAt = 0; }
      runScheduled();
      return;
    }
    if (raf) return;
    if (fromStream) {
      const now = Date.now();
      const wait = delayMs || 250;
      const elapsed = now - lastUpdateAt;
      if (elapsed < wait) {
        const due = lastUpdateAt + wait;
        if (!streamTimer || due < streamDueAt) {
          if (streamTimer) clearTimeout(streamTimer);
          streamDueAt = due;
          streamTimer = setTimeout(() => { streamTimer = 0; streamDueAt = 0; schedule(false, false); }, Math.max(0, due - now));
        }
        return;
      }
    }
    if (streamTimer) { clearTimeout(streamTimer); streamTimer = 0; streamDueAt = 0; }
    runScheduled();
  };
  const isCurrentBusy = () => {
    const id = taskId();
    const cur = id && M.session ? M.session(id) : null;
    return Boolean(cur && cur.busy);
  };
  let lastRelSig = '';
  function overviewRelevantSig(id) {
    if (!id) return '';
    const s = M.session(id);
    if (!s) return 'missing:' + id;
    const msgs = s.messages || [];
    const last = msgs.length ? msgs[msgs.length - 1] : null;
    const lastKey = last ? (last.id || '') + ':' + (last.status || '') + ':' + (typeof last.text === 'string' ? last.text.length : 0) + ':' + (last.artifacts ? last.artifacts.length : 0) : '';
    let out = id + ':' + (s.rev ?? '') + ':' + (s.busy ? 1 : 0) + ':' + (s.stopState || '') + ':' + (s.updatedAt || '') + ':' + msgs.length + ':' + lastKey;
    const kids = typeof M.childrenOf === 'function' ? M.childrenOf(id) : [];
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (c) out += '|C:' + c.id + ':' + (c.rev ?? '') + ':' + (c.busy ? 1 : 0) + ':' + (c.stopState || '');
    }
    if (typeof M.sessionTasks === 'function') {
      const ts = M.sessionTasks(id);
      for (let i = 0; i < ts.length; i++) {
        const t = ts[i];
        if (t) out += '|T:' + t.id + ':' + (t.status || '') + ':' + (t.executionPhase || '') + ':' + (t.queueRank ?? '') + ':' + (t.revertedAt || '');
      }
    }
    if (typeof M.sessionWorkflows === 'function') {
      const wfs = M.sessionWorkflows(id);
      for (let i = 0; i < wfs.length; i++) {
        const w = wfs[i];
        if (w) out += '|W:' + w.id + ':' + (w.rev ?? '') + ':' + (w.status || '') + ':' + (w.currentStep ?? '');
      }
    }
    return out;
  }
  ['route', 'panel', 'ws-strip'].forEach((e) => MH.on(e, () => { lastRelSig = ''; schedule(false, false); }));
  ['sessions', 'tasks', 'workflows'].forEach((e) => MH.on(e, () => {
    const id = taskId();
    if (!id && !thread) return;
    const nextSig = overviewRelevantSig(id);
    if (nextSig && nextSig === lastRelSig) return;
    lastRelSig = nextSig;
    schedule(false, isCurrentBusy(), 160);
  }));
  MH.on('artifacts', (ev) => {
    const id = taskId();
    if (!id && !thread) return;
    if (ev && ev.sessionId && id && ev.sessionId !== id) return;
    lastRelSig = '';
    schedule(false, isCurrentBusy(), 160);
  });
  MH.on('swarm', (ev) => { if (!ev || !ev.sid || ev.sid === taskId()) schedule(false, false); });
  MH.on('session', (s) => {
    const id = taskId();
    if (!id && !thread) return;
    if (s && id && s.id !== id && s.parentSessionId !== id) return;
    schedule(false, !!(s && s.busy), 250);
  });
  // 纯内存测试里没有 DOM 事件：只在浏览器里挂
  if (typeof window.addEventListener === 'function') window.addEventListener('resize', () => { if (taskId() || thread) schedule('place'); });
  // 弹出时：点卡片外面、按 Esc 收起（点标题栏按钮本身由 ov-toggle 处理）；常驻卡不受影响
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('pointerdown', (e) => {
      if (mode !== 'pop' || !card) return;
      if (card.contains(e.target) || (e.target.closest && e.target.closest('.th-ov-btn')) || (e.target.closest && e.target.closest('.menu'))) return;
      setPop(false, false);
    }, true);
    document.addEventListener('keydown', (e) => { if (mode === 'pop' && e.key === 'Escape' && !(MH.menu && MH.menu.isOpen())) { e.preventDefault(); setPop(false); } });
  }

  const A = MH.actions;
  // 点了某一行：弹出的卡片收起；常驻卡会因为右栏打开而自动让开
  const pick = (fn) => (el, e) => { const id = taskId(); if (!id || !MH.panel) return; if (mode === 'pop') setPop(false, false); fn(id, el, e); };
  /** 标题栏清单按钮：常驻中 → 取消常驻；否则弹出 / 收起（右栏开着时就是 ChatGPT 那样的临时展开） */
  A['ov-toggle'] = () => {
    if (mode === 'float' || mode === 'dock') { pinned = false; try { localStorage.setItem(KEY, '0'); } catch (e) { /* 忽略 */ } update(true); MH.toast && MH.toast('已取消常驻，点清单按钮可再展开', { icon: 'info' }); return; }
    setPop(!pop);
    if (pop && card) { const f = card.querySelector('button'); if (f) f.focus({ preventScroll: true }); }
  };
  A['ov-pin'] = () => {
    pinned = !pinned;
    try { localStorage.setItem(KEY, pinned ? '1' : '0'); } catch (e) { /* 忽略 */ }
    if (!pinned) pop = false;
    update(true);
  };
  function animateCardToggle(mutate) {
    const reduced = !!((MH.motion && MH.motion.reduced && MH.motion.reduced()) || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches));
    const prevH = !reduced && card && card.offsetHeight ? card.offsetHeight : 0;
    mutate();
    update(true);
    if (prevH && card && card.isConnected && typeof card.animate === 'function') {
      const nextH = card.offsetHeight;
      if (nextH && nextH !== prevH) {
        const prevOv = card.style.overflow;
        card.style.overflow = 'hidden';
        const anim = card.animate([{ height: prevH + 'px' }, { height: nextH + 'px' }], { duration: 210, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
        anim.onfinish = anim.oncancel = () => { card.style.overflow = prevOv; };
      }
    }
  }
  A['ov-more'] = () => animateCardToggle(() => { more = !more; });
  A['ov-subs-toggle'] = () => animateCardToggle(() => { subsExpanded = !subsExpanded; });
  A['ov-open'] = pick((id, el) => MH.panel.open(id, el.dataset.tab || 'plan'));
  A['ov-sub'] = pick((id, el) => MH.panel.open(id, 'agent', { agent: el.dataset.sid }));
  A['ov-sub-native'] = pick((id, el) => MH.panel.open(id, 'agent', { nativeAgent: el.dataset.native }));
  A['ov-art'] = pick((id, el) => MH.panel.open(id, 'preview', { art: el.dataset.id }));
  A['ov-url'] = pick((id, el) => MH.panel.open(id, 'browser', { url: el.dataset.url }));
  A['ov-img'] = (el) => {
    if (mode === 'pop') setPop(false, false);
    if (MH.actions['msg-image-preview'] && el.dataset.imageSrc) {
      MH.actions['msg-image-preview'](el);
    } else if (el.dataset.mid && MH.actions['pn-goto']) {
      MH.actions['pn-goto']({ dataset: { mid: el.dataset.mid } });
    }
  };
  A['ov-goto'] = pick((id, el) => { if (el.dataset.mid && MH.actions['pn-goto']) MH.actions['pn-goto']({ dataset: { mid: el.dataset.mid } }); });

  MH.overview = { data, cardHtml, planHtml, planSig, tasksHtml, taskSig, activeCount, countText, isOn: () => on, isPinned: () => pinned, update, close: () => setPop(false) };
})();
