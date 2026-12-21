/* 彗心 v05 · 新任务页：问候 + 团队与快捷卡 + 输入舱 + 需要关注的动态。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;

  let composer = null, offs = [], host = null, lastAgent = null;

  /** 问候随时段变化，像 Claude 的「Good evening」 */
  const spaceNow = () => (MH.spaces && MH.spaces.current()) || null;
  /** 需要关注的动态只列当前空间的会话（个人空间 = 不属于任何团队） */
  const here = (s) => !MH.spaces || MH.spaces.inCurrent(s.parentSessionId ? M.session(s.parentSessionId) || s : s);
  function heroTitle() {
    const h = new Date().getHours();
    const hello = h < 5 ? '夜深了' : h < 11 ? '早上好' : h < 13 ? '中午好' : h < 18 ? '下午好' : '晚上好';
    const sp = spaceNow();
    if (sp) return esc(sp.name) + '，今天交给谁？';
    if (MH.embed) return hello + '，做点什么？';
    return hello + '，想让智能体做点什么？';
  }

  /* ---------- 需要关注 ----------
     状态用图块右下角的徽标表达（形状随状态变化），能直接处理的事放一个胶囊按钮在行尾：审批、重试、继续。 */
  const MAX_ROWS = 4;
  const RANK = { wait: 0, err: 1, pause: 1, run: 2, queue: 3, ok: 4, sched: 5 };
  const firstLine = (s) => String(s || '').split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';
  /** 回复的第一句，去掉 Markdown 记号 */
  const gist = (md) => firstLine(String(md || '').replace(/```[\s\S]*?```/g, ' ').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[#>*_`~|]/g, ' ').replace(/\s+/g, ' '));
  const titleOf = (s) => s.title || '新任务';
  /** 并行小组的成员会话不在侧栏里：写成「父任务 · 成员角色」 */
  function whereOf(s) {
    const p = s.parentSessionId ? M.session(s.parentSessionId) : null;
    // 等你处理的事不按空间过滤（错过审批代价大）；来自别的空间时在前面写上空间名
    const root = p || s;
    const other = MH.spaces && MH.spaces.supported() && !here(s) ? (MH.spaces.byId(MH.spaces.sessionSpaceId(root)) || { name: '个人空间' }).name + ' · ' : '';
    if (other) return other + (p ? titleOf(p) : titleOf(s));
    if (!p) return titleOf(s);
    const f = (p.messages || []).find((m) => m.role === 'fanout' && (m.children || []).some((c) => c.sessionId === s.id));
    const c = f && f.children.find((x) => x.sessionId === s.id);
    return titleOf(p) + ' · ' + ((c && c.role) || MH.engineName(M.sessionEngine(s)));
  }
  // 继续/重试会派发模型任务：仅界面模式下禁用并说明，和看板一致
  const DISPATCH = new Set(['home-wf', 'home-resume']);
  const btn = (cls, action, label, data) => {
    const off = DISPATCH.has(action) && M.noModelCalls;
    return '<button class="btn ' + cls + ' btn-sm" type="button" data-action="' + action + '"' +
      Object.keys(data).map((k) => ' data-' + k + '="' + esc(data[k]) + '"').join('') +
      (off ? ' aria-disabled="true" data-tip="' + esc(M.noModelTip) + '"' : '') + '>' + esc(label) + '</button>';
  };

  function attention() {
    const out = [];
    const taken = new Set();
    M.pendingInteractions().forEach((x) => {
      const s = x.session, request = x.request;
      const engine = x.message.engine || M.sessionEngine(s);
      const info = M.interactionInfo(request);
      taken.add(s.id);
      out.push({
        key: 'ir:' + request.id, kind: 'wait', engine, href: '#/task/' + s.id, label: info.label, at: request.createdAt || x.message.createdAt,
        title: '<b>' + esc(MH.engineName(engine)) + '</b> ' + esc(info.label),
        sub: esc(firstLine(info.summary)) + '<span class="att-dot">·</span>' + esc(whereOf(s)),
        actions: '<a class="btn btn-tint btn-sm" href="#/task/' + esc(s.id) + '">' + esc(info.action) + '</a>'
      });
    });
    M.pendingUserInputs().forEach((x) => {
      const s = x.session, request = x.request;
      const engine = x.message.engine || M.sessionEngine(s);
      const question = (request.questions || [])[0];
      taken.add(s.id);
      out.push({
        key: 'ui:' + request.id, kind: 'wait', engine, href: '#/task/' + s.id, label: '等你回答', at: request.createdAt || x.message.createdAt,
        title: '<b>' + esc(MH.engineName(engine)) + '</b> 等你回答',
        sub: esc(firstLine(question && question.question) || '打开任务回答问题后继续') + '<span class="att-dot">·</span>' + esc(whereOf(s)),
        actions: '<a class="btn btn-tint btn-sm" href="#/task/' + esc(s.id) + '">去回答</a>'
      });
    });
    M.pendingApprovals().forEach((x) => {
      const s = x.session, a = x.approval;
      const engine = x.message.engine || M.sessionEngine(s);
      taken.add(s.id);
      const what = a.command ? '<span class="att-mono">' + esc(firstLine(a.command)) + '</span>' : esc(firstLine(a.reason) || MH.approvalSummary(a));
      out.push({
        key: 'ap:' + a.id, kind: 'wait', engine, href: '#/task/' + s.id, label: '等你审批', at: s.updatedAt,
        title: '<b>' + esc(MH.engineName(engine)) + '</b> 想要' + esc(a.action || '执行一个操作'),
        sub: what + '<span class="att-dot">·</span>' + esc(whereOf(s)),
        actions: btn('btn-plain', 'home-approve', '拒绝', { sid: s.id, approval: a.id, decision: 'reject' }) +
          (a.canAllow === false ? '' : btn('btn-tint', 'home-approve', '允许', { sid: s.id, approval: a.id, decision: 'allow_once' }))
      });
    });
    M.sessions.forEach((s) => {
      if (s.archived || taken.has(s.id) || !here(s)) return;
      const st = M.sessionStatus(s);
      const engine = M.sessionEngine(s);
      const href = '#/task/' + s.id;
      // 与看板用同一个键（真实活动时间），在一处忽略，另一处也不再出现
      const dismissKey = s.id + '@' + M.activityAt(s);
      if (st.key === 'paused') {
        const prog = M.workflowProgress(s);
        if (!prog) return;
        const wf = prog.workflow, step = prog.step || {};
        const t = step.taskId ? M.task(step.taskId) : null;
        const failed = step.status === 'failed' || (t && t.status === 'failed');
        const reason = firstLine(t && t.error) || firstLine(wf.error);
        out.push({
          key: 'wf:' + wf.id, kind: failed ? 'err' : 'pause', engine: step.engine || engine, href, label: '团队任务已暂停', at: wf.updatedAt || s.updatedAt,
          title: '「' + esc(titleOf(s)) + '」已暂停',
          sub: '第 ' + (prog.index + 1) + '/' + prog.total + ' 步' + (step.role || step.title ? '「' + esc(step.role || step.title) + '」' : '') + (failed ? '失败' : '') +
            (reason && reason.indexOf('第 ') !== 0 ? '<span class="att-dot">·</span>' + esc(reason) : ''),
          actions: btn('btn-tint', 'home-wf', failed ? '重试此步' : '继续', { id: wf.id, op: 'resume' }).replace('<button ', M.noModelCalls ? '<button disabled data-tip="仅界面模式（--no-model-calls）不能派发任务" ' : '<button ')
        });
      } else if ((st.key === 'failed' || st.key === 'interrupted') && !M.ui.dismissed[dismissKey]) {
        const last = M.lastAgent(s);
        const t = M.sessionTasks(s.id).slice(-1)[0];
        const failed = st.key === 'failed';
        out.push({
          key: (failed ? 'err:' : 'int:') + s.id, kind: failed ? 'err' : 'pause', engine, href, label: st.label, at: s.updatedAt,
          title: '「' + esc(titleOf(s)) + '」' + (failed ? '运行失败' : '已中断'),
          sub: esc(firstLine((last && last.error) || (t && t.error)) || st.label),
          actions: (t ? btn('btn-tint', 'home-resume', failed ? '重试' : '继续', { task: t.id }) : '') +
            '<button class="icon-btn icon-btn-sm att-x" type="button" data-action="home-dismiss" data-key="' + esc(dismissKey) + '" data-tip="不再提示" aria-label="不再提示">' + MH.icon('x') + '</button>'
        });
      } else if (st.key === 'running' || st.key === 'stopping' || st.key === 'queued') {
        const prog = M.workflowProgress(s);
        const queued = st.key === 'queued';
        const live = queued ? '排队中，等前面的任务完成' : M.liveText(M.lastAgent(s));
        out.push({
          key: 'run:' + s.id, kind: queued ? 'queue' : 'run', engine: prog && prog.step ? prog.step.engine : engine, href, label: st.label, at: s.updatedAt,
          title: '<b>' + esc(MH.engineName(prog && prog.step ? prog.step.engine : engine)) + '</b> ' + (queued ? '等待处理' : '正在处理') + '「' + esc(titleOf(s)) + '」',
          sub: (prog ? '<span class="att-step">第 ' + (prog.index + 1) + '/' + prog.total + ' 步</span>' : '') + esc(live)
        });
      } else if (st.key === 'done' && M.isUnread(s)) {
        const last = M.lastAgent(s);
        out.push({
          key: 'done:' + s.id, kind: 'ok', engine, href, label: '已完成', at: s.updatedAt,
          title: '「' + esc(titleOf(s)) + '」已完成', sub: esc(gist(last && last.text) || MH.engineName(engine))
        });
      }
    });
    const next = (M.schedules || []).filter((x) => x.enabled !== false && x.nextRunAt).sort((a, b) => String(a.nextRunAt).localeCompare(String(b.nextRunAt)))[0];
    if (next && new Date(next.nextRunAt).getTime() - Date.now() < 864e5) {
      out.push({
        key: 'sch:' + next.id, kind: 'sched', href: '#/schedules/' + next.id, label: '定时任务', at: '',
        title: '定时任务「' + esc(next.name || '未命名') + '」', sub: '将在 ' + esc(MH.clockTime(next.nextRunAt)) + ' 运行'
      });
    }
    out.sort((a, b) => (RANK[a.kind] - RANK[b.kind]) || String(b.at || '').localeCompare(String(a.at || '')));
    return out;
  }

  function attRow(x) {
    const icon = x.kind === 'sched' ? MH.sym('mod-schedules', 32, 'clock-repeat') : MH.badgedTile(x.engine, 32, x.kind, x.label);
    const time = x.at && x.kind !== 'run' && x.kind !== 'queue' ? MH.ago(x.at) : '';
    if (x.kind === 'sched') {
      // 定时任务只是“接下来会发生”的提醒：整行安静一些，右侧不放箭头
      return '<div class="att-row is-quiet"><span class="att-ic">' + icon + '</span>' +
        '<span class="att-main"><a class="att-link" href="' + esc(x.href) + '"><span class="att-title">' + x.title + '</span></a><span class="att-sub">' + x.sub + '</span></span>' +
        '<span class="att-side"><span class="att-time">接下来</span></span></div>';
    }
    return '<div class="att-row">' +
      '<span class="att-ic">' + icon + '</span>' +
      '<span class="att-main"><a class="att-link" href="' + esc(x.href) + '"><span class="att-title">' + x.title + '</span></a>' +
      '<span class="att-sub">' + x.sub + '</span></span>' +
      '<span class="att-side">' + (time ? '<span class="att-time">' + esc(time) + '</span>' : '') +
      (x.actions ? '<span class="att-actions">' + x.actions + '</span>' : MH.icon('chevron-right', 'att-go')) + '</span></div>';
  }

  /** 输入舱上方的团队入口；点一下切换目标，再点一次切回原来的智能体。 */
  function startsHtml() {
    const cur = composer && composer.state ? composer.state.target : null;
    const sp = spaceNow();
    if (sp) {
      // 团队模式：成员卡片。头像动作表达状态，第二行是他现在在做什么，第三行是智能体和模型；点一下交给他
      const SP = MH.spaces;
      const mems = (sp.members || []).map((m) => {
        const on = !!(composer && composer.state && composer.state.memberId === m.id);
        const st = SP.memberState(sp, m);
        const doing = st.key === 'idle' ? (st.session ? '空闲 · 上次：' + (st.session.title || '新对话') : '空闲') : st.word + ' · ' + ((st.session && st.session.title) || '新对话');
        const tag = m.id === sp.leadMemberId && sp.mode === 'lead' ? '<span class="ht-tag is-lead">统筹</span>' : m.role ? '<span class="ht-tag">' + esc(m.role) + '</span>' : '';
        return '<button class="ht-card' + (on ? ' is-on' : '') + ' is-' + st.key + '" type="button" data-action="home-member" data-id="' + esc(m.id) + '" aria-pressed="' + on + '">' +
          '<span class="ht-top">' + SP.avatar(m, 30, st.key) + '<span class="ht-name"><b>' + esc(m.name) + '</b>' + tag + '</span>' + (on ? MH.icon('check', 'ht-check') : '') + '</span>' +
          '<span class="ht-doing">' + esc(doing) + '</span>' +
          '<span class="ht-model">' + MH.tile(m.engine, 14) + '<span>' + esc(MH.engineName(m.engine) + ' · ' + (SP.modelLabel(m) || '默认模型')) + '</span></span></button>';
      });
      mems.push('<button class="ht-card is-add" type="button" data-action="space-add-member" data-id="' + esc(sp.id) + '">' + MH.icon('user-plus') + '<span>' + (mems.length ? '添加 / 管理成员' : '添加第一位成员') + '</span></button>');
      return mems.join('');
    }
    // 个人空间：团队只从左侧模块栏切换进入，首页不再放团队快捷入口
    if (MH.spaces && MH.spaces.supported()) return '';
    const runs = (steps) => {
      const out = [];
      steps.forEach((x) => { const last = out[out.length - 1]; if (x.group && last && last.group === x.group) last.n++; else out.push({ group: x.group || null, n: 1 }); });
      return out;
    };
    const teams = M.teams().slice(0, 3).map((t) => {
      const on = !!(cur && cur.kind === 'team' && cur.id === t.id);
      const together = runs(t.steps).some((r) => r.n > 1);
      const tip = t.steps.map((x) => MH.engineName(x.engine) + (x.role ? ' ' + x.role : '')).join(' → ') + (together ? '（含同时进行的步骤）' : '');
      return '<button class="home-start' + (on ? ' is-on' : '') + '" type="button" data-action="home-quick" data-kind="team" data-id="' + esc(t.id) + '" aria-pressed="' + on + '" data-tip="' + esc(tip) + '">' +
        MH.icon(on ? 'check' : 'users') + '<span class="home-start-label">' + esc(t.name) + '</span></button>';
    });
    if (!teams.length) teams.push('<a class="home-start is-ghost" href="#/teams">' + MH.icon('users') + '<span class="home-start-label">组建协作团队</span></a>');
    return teams.join('');
  }
  function renderStarts() {
    const box = host && host.querySelector('.home-starts');
    if (!box) return;
    const html = startsHtml();
    // 浏览器会规范化头像和 SVG 标记，比较原始模板以保留未变化的焦点与点击目标。
    if (box._h !== html) { box.innerHTML = html; box._h = html; }
    const n = box.querySelectorAll('.home-start, .ht-card').length;
    box.toggleAttribute('data-overflow', n > 2 && !box.classList.contains('home-team'));
    box.hidden = !n;
  }

  /** 首页动态：需要关注的事；没有就不显示。行按 key 增量更新，出现和消失都有动画 */
  const IDEAS = [
    { icon: 'layers', tone: 'mod-usage', title: '看懂这个项目', text: '通读这个项目，说明整体结构、关键模块和启动方式，列出你觉得最需要注意的三个地方。' },
    { icon: 'search', tone: 'mod-usage', title: '找出潜在问题', text: '检查这个项目里最可能出错的地方（边界条件、错误处理、并发），按严重程度列出，并给出修改建议。' },
    { icon: 'shield-check', tone: 'mod-usage', title: '补上测试', text: '找出这个项目里缺少测试的关键逻辑，补上测试并运行，告诉我结果。' },
    { icon: 'git-diff', tone: 'mod-usage', title: '审查最近的改动', text: '审查这个项目最近的改动，指出可能的缺陷和回归风险，给出具体修改建议。' }
  ];
  const ideasHtml = () => '<div class="home-ideas" role="list">' + IDEAS.map((x, i) =>
    '<button class="home-idea glow-card" type="button" role="listitem" data-action="home-idea" data-i="' + i + '" style="--i:' + i + '">' +
    '<span class="home-idea-top">' + MH.sym(x.tone, 34, x.icon) + MH.icon('arrow-up-right', 'home-idea-go') + '</span>' +
    '<span class="home-idea-title">' + esc(x.title) + '</span><span class="home-idea-text">' + esc(x.text) + '</span></button>').join('') + '</div>';
  MH.actions['home-idea'] = function (el) { const x = IDEAS[+el.dataset.i]; if (composer && x) composer.setText(x.text); };

  function renderFeed() {
    const box = host && host.querySelector('.home-feed');
    if (!box) return;
    const att = attention();
    const mode = att.length ? 'att' : 'empty';
    if (box.dataset.mode !== mode) {
      box.dataset.mode = mode;
      box.innerHTML = mode === 'empty' ? '' : '<div class="glist-head"></div><div class="glist att-list" role="list"></div>';
      box.hidden = mode === 'empty';
    }
    if (mode === 'empty') return;
    // 计数只算真正要你动手的（和工作台、模块栏徽标一致）；运行中、排队、新完成和即将运行的定时任务只是提醒
    const actionable = att.filter((x) => !['sched', 'run', 'queue', 'ok'].includes(x.kind)).length;
    const head = '<span class="glist-label">' + (actionable ? '需要你处理' : '动态') + '</span>' + (actionable ? '<span class="glist-count">' + actionable + '</span>' : '') +
      '<a class="glist-more" href="#/workbench">' + (att.length > MAX_ROWS ? '查看全部' : '工作台') + MH.icon('chevron-right') + '</a>';
    const headEl = box.querySelector('.glist-head');
    if (headEl && headEl.innerHTML !== head) headEl.innerHTML = head;
    const rows = att.slice(0, MAX_ROWS).map((x) => ({ key: x.key, html: attRow(x) }));
    MH.motion.keyed(box.querySelector('.att-list'), rows, { offset: 3 });
  }

  const busyLabel = (el) => { el.classList.add('is-busy'); el.innerHTML = '<span class="spinner"></span>' + esc(el.textContent); };
  function rowButtons(el) { const row = el.closest('.att-row'); return row ? MH.$$('button', row) : [el]; }
  function failed(el, label, btns) {
    return (err) => { MH.toast(err.message || '操作失败'); btns.forEach((b) => { b.disabled = false; }); el.classList.remove('is-busy'); el.textContent = label; };
  }
  MH.actions['home-approve'] = function (el) {
    const btns = rowButtons(el), label = el.textContent;
    btns.forEach((b) => { b.disabled = true; });
    busyLabel(el);
    M.respond(el.dataset.sid, el.dataset.approval, el.dataset.decision)
      .then(() => { MH.toast(el.dataset.decision === 'reject' ? '已拒绝' : '已允许', { icon: 'check-circle' }); M.kick(); })
      .catch(failed(el, label, btns));
  };
  MH.actions['home-resume'] = function (el) {
    const btns = rowButtons(el), label = el.textContent;
    btns.forEach((b) => { b.disabled = true; });
    busyLabel(el);
    M.resumeTask(el.dataset.task).then(() => MH.toast('已重新加入队列', { icon: 'check-circle' })).catch(failed(el, label, btns));
  };
  MH.actions['home-wf'] = function (el) {
    const btns = rowButtons(el), label = el.textContent;
    btns.forEach((b) => { b.disabled = true; });
    busyLabel(el);
    M.workflowAction(el.dataset.id, el.dataset.op).then(() => MH.toast('团队任务已继续', { icon: 'check-circle' })).catch(failed(el, label, btns));
  };
  MH.actions['home-dismiss'] = function (el) { M.dismiss(el.dataset.key); };

  function noticeHtml() {
    if (!M.projects.length && !M.sessions.length) {
      return '<div class="home-notice">' + MH.icon('folder-plus') + '<div class="grow"><b>先添加一个项目</b><span>智能体只会在你选择的文件夹里读写文件。</span></div>' +
        '<button class="btn btn-primary btn-sm" type="button" data-action="new-project">新建项目</button></div>';
    }
    const agents = M.agents();
    if (M.connectionsLoaded && !agents.some((a) => a.state === 'ok' || a.state === 'unknown')) {
      return '<div class="home-notice is-warn">' + MH.icon('alert-triangle') + '<div class="grow"><b>' + (agents.length ? '智能体尚未就绪' : '先接入一个智能体') + '</b><span>' +
        (agents.length ? '检查已接入智能体的安装或登录状态后，再开始任务。' : '接入 Codex、Claude Code 或其他智能体后，就能在这里开始任务。') + '</span></div>' +
        '<a class="btn btn-secondary btn-sm" href="#/settings/agents">查看智能体</a></div>';
    }
    return '';
  }

  function refreshParts() {
    if (!host) return;
    renderFeed();
    renderStarts();
    const n = host.querySelector('.home-notice-slot');
    const notice = noticeHtml();
    if (n && n.innerHTML !== notice) n.innerHTML = notice;
    const t = host.querySelector('.home-title');
    if (t && t.innerHTML !== heroTitle()) t.innerHTML = heroTitle();
  }

  MH.actions['home-member'] = function (el) {
    if (!composer) return;
    MH.emit('compose:member', el.dataset.id);
    renderStarts();
  };
  MH.actions['home-quick'] = function (el) {
    if (!composer) return;
    const cur = composer.state.target;
    if (el.dataset.kind === 'team') {
      if (cur.kind === 'team' && cur.id === el.dataset.id) composer.setTarget({ kind: 'agent', id: lastAgent || M.settings.defaultEngine || 'codex' });
      else {
        if (cur.kind === 'agent') lastAgent = cur.id;
        composer.setTarget({ kind: 'team', id: el.dataset.id });
      }
    } else composer.applyPrompt(el.dataset.id);
    renderStarts();
  };

  /** 团队模式的首页：团队名和协作方式、成员卡片、在场条、输入舱、团队里需要关注的事 */
  function teamRender(sp) {
    const SP = MH.spaces, mode = SP.MODES[sp.mode] || SP.MODES.mention;
    const lead = sp.mode === 'lead' ? SP.member(sp, sp.leadMemberId) : null;
    const folders = sp.folders || [];
    const how = sp.mode === 'free'
      ? '直接发消息，成员在同一对话里同时收到并实时并行回应，可边干活边监工'
      : sp.mode === 'lead'
        ? (lead ? '消息先交给 ' + lead.name + '，由它分派给其他成员' : '固定流程 · 统筹分派')
        : sp.mode === 'relay'
          ? '按协作模板的步骤依次接力'
          : '点一位成员，消息就交给他；@多位或全体时在群里实时并行回复';
    return '<div class="home page-scroll is-team"><div class="home-center">' +
      '<div class="home-hero ht-hero">' + SP.teamGlyph(sp, 'is-lg') +
      '<div class="ht-hero-main"><h1 class="home-title">' + heroTitle() + '</h1>' +
      '<p class="ht-sub">' + MH.icon(mode.icon, 'ic-sm') + '<span>' + esc(mode.title) + '</span><span class="ht-dot">·</span><span>' + esc(how) + '</span>' +
      (folders.length ? '<span class="ht-dot">·</span>' + MH.icon('folder', 'ic-sm') + '<span>' + esc(folders.length === 1 ? SP.folderLabel(folders[0]) : folders.length + ' 个文件夹') + '</span>' : '') + '</p></div></div>' +
      '<div class="home-notice-slot">' + noticeHtml() + '</div>' +
      '<div class="home-starts home-team" role="group" aria-label="团队成员"></div>' +
      '<div class="ws-presence" data-presence="home" hidden></div>' +
      '<div class="home-composer"></div>' +
      '<div class="home-feed"></div>' +
      '</div></div>';
  }

  MH.views.home = {
    title: () => (spaceNow() ? spaceNow().name : '新任务'),
    render: () => spaceNow() ? teamRender(spaceNow()) :
      '<div class="home page-scroll"><div class="home-center">' +
      '<div class="home-hero"><span class="home-mark" aria-hidden="true">' + MH.brandMark(30) + '</span>' +
      '<h1 class="home-title">' + heroTitle() + '</h1></div>' +
      '<p class="home-sub"><span>在项目里直接提问、修改或并行协作</span><span>·</span><span>输入 <code>/</code> 呼出指令</span><span>·</span><span>输入 <code>@</code> 引用文件</span></p>' +
      '<div class="home-notice-slot">' + noticeHtml() + '</div>' +
      '<div class="home-starts" role="group" aria-label="快速开始"></div>' +
      ideasHtml() +
      '<div class="home-composer"></div>' +
      '<div class="home-feed"></div>' +
      '</div></div>',
    mount(el) {
      host = el;
      composer = MH.composer.create(el.querySelector('.home-composer'), { mode: 'home' });
      // 动画与阅读、键盘顺序一致；动态更新不重建输入舱或快捷卡。
      ['.home-hero', '.home-starts', '.home-ideas', '.ws-presence', '.home-composer'].forEach((sel, i) => { const x = el.querySelector(sel); if (x) MH.motion.enter(x, i); });
      refreshParts();
      if (MH.teamMode && typeof MH.teamMode.sync === 'function') MH.teamMode.sync(true);
      setTimeout(() => composer && composer.focus(), 30);
      const refresh = () => refreshParts();
      offs = ['sessions', 'tasks', 'workflows', 'schedules', 'seen', 'projects', 'connections', 'harnesses', 'prompts', 'settings', 'spaces'].map((e) => MH.on(e, refresh))
        .concat([MH.on('compose:changed', refresh)]);
    },
    unmount() {
      offs.forEach((f) => f());
      offs = [];
      if (composer) composer.destroy();
      composer = null;
      host = null;
    },
    update() { if (composer) composer.focus(); }
  };
})();
