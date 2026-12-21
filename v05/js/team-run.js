/* 对话里的团队：智能体提议的团队卡片（```mh-team）+ 团队运行视图（编排头部、成员行、交接、总结）。
   提议卡片在真实对话里可保存 / 开始 / 编辑；运行视图由演示模式驱动，也可以给真实工作流复用。 */
(function () {
  'use strict';
  const esc = MH.esc;
  const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh'];
  const effortLabel = (e) => (e ? (MH.effortLabel ? MH.effortLabel(e) : e) : '默认强度');
  const engineName = (e) => (MH.engineName ? MH.engineName(e) : e);
  // 卡片会随设置/SSE重画；保留原提议与本会话内编辑的对应关系。
  // saved 状态每次仍须由真实 settings.teams 确认，缓存不代表后端保存成功。
  const PROPOSALS_KEY = 'mh-v05-team-proposals';
  const proposalRecords = new Map(), proposalOrigins = new Map();
  const copy = (value) => JSON.parse(JSON.stringify(value));
  try {
    const saved = JSON.parse(localStorage.getItem(PROPOSALS_KEY) || '[]');
    if (Array.isArray(saved)) saved.slice(-32).forEach((r) => {
      const normalized = r && r.proposal ? parse(JSON.stringify(r.proposal)) : null;
      if (normalized && typeof r.id === 'string' && typeof r.origin === 'string' && typeof r.scope === 'string' && typeof r.cardKey === 'string' && r.stableCard === true && typeof r.savedTeamId === 'string') {
        r.proposal = normalized;
        proposalRecords.set(r.id, r); proposalOrigins.set(r.origin, r.id);
      }
    });
  } catch (error) { /* 不可用的界面缓存不影响真实团队读写 */ }
  function persistProposals() {
    try { localStorage.setItem(PROPOSALS_KEY, JSON.stringify([...proposalRecords.values()].filter((r) => r.savedTeamId && r.stableCard).slice(-32))); }
    catch (error) { /* 存储不可用时，本窗口仍保留卡片编辑 */ }
  }
  function proposalRecord(p, suppliedCardKey) {
    const route = MH.state.route || {}, scope = route.name === 'task' ? route.params.id : route.name || '';
    let cardKey = suppliedCardKey || p._proposalCardKey || '';
    const stableCard = !!cardKey && !cardKey.startsWith('unscoped:');
    if (p._proposalKey && proposalRecords.has(p._proposalKey)) {
      const existing = proposalRecords.get(p._proposalKey);
      if (existing.scope === scope && existing.cardKey === cardKey) return existing;
    }
    // 非消息 Markdown 未传稳定卡片身份时，仅保留当前 DOM 卡片，不合并别的同文卡片。
    if (!cardKey) cardKey = 'unscoped:' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2);
    const origin = JSON.stringify([scope, cardKey, p.name, p.desc, p.goal, p.steps]);
    const known = proposalOrigins.get(origin);
    if (known) return proposalRecords.get(known);
    const id = 'proposal-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    const record = { id, origin, scope, cardKey, stableCard, proposal: copy(p), savedTeamId: null };
    proposalRecords.set(id, record); proposalOrigins.set(origin, id);
    if (proposalRecords.size > 256) {
      const oldest = proposalRecords.values().next().value;
      proposalRecords.delete(oldest.id); proposalOrigins.delete(oldest.origin);
    }
    return record;
  }
  function confirmedTeam(p, savedTeamId) {
    const T = MH._teams;
    if (!T || !T.cleanTeam) return null;
    const expectedId = savedTeamId || p.teamId;
    return MH.model.teams().find((team) => (!expectedId || team.id === expectedId) && JSON.stringify(T.cleanTeam({ id: team.id, name: p.name, desc: p.desc, steps: p.steps })) === JSON.stringify(T.cleanTeam(team))) || null;
  }

  /** 解析 ```mh-team 代码块内容；不合法返回 null */
  function parse(text) {
    let p;
    try { p = JSON.parse(String(text || '').trim()); } catch (e) { return null; }
    if (!p || typeof p !== 'object' || !Array.isArray(p.steps) || !p.steps.length) return null;
    const steps = p.steps.slice(0, 12).map((s) => ({
      engine: String((s && s.engine) || '').trim().slice(0, 48),
      memberId: s && s.memberId ? String(s.memberId).slice(0, 48) : null,
      ...(s?.memberId && s.memberSpaceId ? { memberSpaceId: String(s.memberSpaceId) } : {}),
      role: String((s && s.role) || '').trim().slice(0, 24),
      model: s && s.model ? String(s.model).slice(0, 256) : null,
      effort: s && s.effort ? String(s.effort).slice(0, 24) : null,
      executionMode: s && ['read-only', 'project', 'full'].includes(s.executionMode) ? s.executionMode : 'read-only',
      sourceConnectionId: s && s.sourceConnectionId ? String(s.sourceConnectionId).slice(0, 128) : null,
      sourceConnectionRevision: s && Number.isInteger(s.sourceConnectionRevision) ? s.sourceConnectionRevision : null,
      group: s && s.group ? String(s.group).trim().slice(0, 48) : '',
      instruction: String((s && s.instruction) || '').slice(0, 4000)
    })).filter((s) => s.engine);
    if (!steps.length) return null;
    return { name: String(p.name || '协作团队').slice(0, 40), desc: String(p.desc || '').slice(0, 200), goal: String(p.goal || '').slice(0, 4000), steps };
  }
  const enc = (p) => esc(JSON.stringify(p));
  const dec = (el) => { try { return JSON.parse(el.dataset.proposal); } catch (e) { return null; } };

  function modelOptions(engine, cur, step) {
    const cat = MH.model && MH.model.models && MH.model.models[engine];
    const source = engine === 'pi' ? MH.model.modelSource(step && step.sourceConnectionId) : null;
    const models = engine === 'pi' ? (source && source.models || []) : cat && cat.models || [];
    const list = models.map((m) => typeof m === 'string' ? { v: m, l: m } : { v: m.id || m.model, l: m.name || m.model || m.id });
    if (cur && !list.some((x) => x.v === cur)) list.unshift({ v: cur, l: cur });
    return '<option value="">默认模型</option>' + list.map((o) => '<option value="' + esc(o.v) + '"' + (o.v === cur ? ' selected' : '') + '>' + esc(o.l) + '</option>').join('');
  }
  function sourceOptions(step) {
    return '<option value="">选择模型来源</option>' + (MH.model.modelSources || []).map((s) => '<option value="' + esc(s.id) + '"' + (s.id === step.sourceConnectionId ? ' selected' : '') + '>' + esc(s.name || s.id) + '</option>').join('');
  }
  function modeOptions(step) {
    const modes = MH.model.capabilities(step.engine).executionModes;
    return Object.entries(MH.MODE_INFO).map(([id, mode]) => '<option value="' + id + '"' + (id === step.executionMode ? ' selected' : '') + (Array.isArray(modes) && !modes.includes(id) ? ' disabled' : '') + '>' + esc(mode.label) + '</option>').join('');
  }
  function engineOptions(cur) {
    const agents = MH.model && MH.model.agents ? MH.model.agents() : [];
    const ids = agents.map((a) => a.id);
    if (cur && !ids.includes(cur)) ids.unshift(cur);
    return ids.map((id) => '<option value="' + esc(id) + '"' + (id === cur ? ' selected' : '') + '>' + esc(engineName(id)) + '</option>').join('');
  }

  /** 提议卡片。o.state: 'new' | 'saved' | 'running'；o.editing；o.demo 时按钮不连后端 */
  function proposalHtml(p, o) {
    o = o || {};
    if (!o.demo) {
      const record = proposalRecord(p, o.cardKey);
      p = copy(o.direct ? p : record.proposal); p._proposalKey = record.id; p._proposalCardKey = record.cardKey;
      const saved = confirmedTeam(p, record.savedTeamId);
      if (saved) {
        p.teamId = saved.id; p.steps = copy(saved.steps);
        record.proposal = copy(p);
        if (record.savedTeamId !== saved.id) { record.savedTeamId = saved.id; persistProposals(); }
        o = Object.assign({}, o, { state: o.state === 'running' ? 'running' : 'saved' });
      } else if (o.state === 'saved') o = Object.assign({}, o, { state: 'new' });
    }
    const route = MH.state && MH.state.route;
    const space = MH._teams && MH._teams.currentSpace(route && route.name === 'task' ? route.params.id : null);
    const rows = p.steps.map((original, i) => { const s = MH._teams ? MH._teams.effectiveSpaceStep(original, space) : original; const locked = s.memberId ? ' disabled title="跟随空间成员配置"' : ''; return o.editing
      ? '<div class="tp-row is-edit" data-i="' + i + '"><span class="tp-n">' + (i + 1) + '</span>' +
        (space || s.memberId ? '<select class="select tp-in" data-f="memberId" aria-label="第 ' + (i + 1) + ' 步空间成员">' + MH._teams.memberOptions(space, s.memberId, s.memberSpaceId) + '</select>' : '') +
        '<input class="input tp-in" data-f="role" value="' + esc(s.role) + '" placeholder="角色" aria-label="第 ' + (i + 1) + ' 位成员角色">' +
        '<select class="select tp-in" data-f="engine" aria-label="智能体"' + locked + '>' + engineOptions(s.engine) + '</select>' +
        (s.engine === 'pi' ? '<select class="select tp-in" data-f="sourceConnectionId" aria-label="模型来源"' + locked + '>' + sourceOptions(s) + '</select>' : '') +
        '<select class="select tp-in" data-f="model" aria-label="模型"' + locked + '>' + modelOptions(s.engine, s.model, s) + '</select>' +
        '<select class="select tp-in" data-f="effort" aria-label="推理强度"' + locked + '>' + EFFORTS.map((e) => '<option value="' + e + '"' + ((s.effort || '') === e ? ' selected' : '') + '>' + esc(effortLabel(e)) + '</option>').join('') + '</select>' +
        '<select class="select tp-in" data-f="executionMode" aria-label="权限模式"' + locked + '>' + modeOptions(s) + '</select></div>'
      : '<div class="tp-row" data-i="' + i + '"><span class="tp-n">' + (i + 1) + '</span>' + MH.tile(s.engine, 22) +
        '<span class="tp-who"><b>' + esc(s.role || engineName(s.engine)) + '</b><span>' + esc(engineName(s.engine)) + ' · ' + esc(s.model || '默认模型') + ' · ' + esc(effortLabel(s.effort)) + ' · ' + esc(MH.modeLabel(s.executionMode)) + '</span></span>' +
        '<span class="tp-task" title="' + esc(s.instruction) + '">' + esc(s.instruction || '') + '</span></div>'; }).join('');
    const st = o.state || 'new';
    const badge = st === 'saved' ? '<span class="tp-badge">' + MH.icon('check', 'ic-sm') + '已保存</span>' : st === 'running' ? '<span class="tp-badge is-run">已提交工作流</span>' : '<span class="tp-badge is-new">团队提议</span>';
    return '<div class="tp-card' + (o.editing ? ' is-editing' : '') + '" data-proposal="' + enc(p) + '"' + (o.demo ? ' data-demo="1"' : '') + ' data-state="' + st + '">' +
      '<div class="tp-head">' + MH.icon('users', 'tp-ic') + '<span class="tp-title"><b>' + esc(p.name) + '</b>' + (p.desc ? '<span>' + esc(p.desc) + '</span>' : '') + '</span>' + badge + '</div>' +
      '<div class="tp-rows">' + rows + '</div>' +
      '<div class="tp-err" role="alert" hidden></div>' +
      '<div class="tp-foot">' + (o.editing
        ? '<button class="btn btn-plain btn-sm" type="button" data-action="tp-edit-cancel">取消</button><span class="grow"></span><button class="btn btn-primary btn-sm" type="button" data-action="tp-edit-done">完成编辑</button>'
        : '<button class="btn btn-plain btn-sm" type="button" data-action="tp-edit"' + (st !== 'new' ? ' disabled' : '') + '>' + MH.icon('pencil', 'ic-sm') + '编辑</button><span class="grow"></span>' +
          '<button class="btn btn-plain btn-sm" type="button" data-action="tp-save"' + (st !== 'new' ? ' disabled' : '') + '>保存团队</button>' +
          '<button class="btn btn-primary btn-sm" type="button" data-action="tp-start"' + (st === 'running' ? ' disabled' : '') + '>' + MH.icon('play', 'ic-sm') + '用它开始</button>') + '</div></div>';
  }
  function swap(card, p, o) {
    if (card.dataset.demo !== '1') {
      const record = proposalRecord(p); p._proposalKey = record.id; p._proposalCardKey = record.cardKey; record.proposal = copy(p);
    }
    const t = document.createElement('div'); t.innerHTML = proposalHtml(p, Object.assign({ demo: card.dataset.demo === '1', state: card.dataset.state, direct: true }, o));
    const n = t.firstChild; card.replaceWith(n); return n;
  }
  function readEdits(card, p) {
    card.querySelectorAll('.tp-row.is-edit').forEach((r) => {
      const s = p.steps[+r.dataset.i];
      r.querySelectorAll('[data-f]').forEach((x) => { s[x.dataset.f] = x.value || (x.dataset.f === 'role' ? '' : null); });
      const route = MH.state && MH.state.route;
      Object.assign(s, MH._teams.effectiveSpaceStep(s, MH._teams.currentSpace(route && route.name === 'task' ? route.params.id : null)));
    });
    return p;
  }
  function fail(card, msg) { const e = card.querySelector('.tp-err'); if (e) { e.textContent = msg; e.hidden = false; } }
  function teamProblem(p) {
    const route = MH.state && MH.state.route;
    const space = MH._teams.currentSpace(route && route.name === 'task' ? route.params.id : null);
    if (p.steps.some(step => step.memberId && !MH._teams.spaceMember(step, space))) return '步骤绑定的成员不在当前空间，请重新选择';
    const steps = p.steps.map(step => MH._teams.effectiveSpaceStep(step, space));
    const sourceProblem = MH._teams.teamSourceProblem({ ...p, steps });
    if (sourceProblem) return sourceProblem;
    for (const [i, step] of steps.entries()) {
      const agent = MH.model.agents().find((a) => a.id === step.engine);
      if (!agent || agent.state === 'missing') return '第 ' + (i + 1) + ' 步：引擎不可用';
      const modes = MH.model.capabilities(step.engine).executionModes;
      if (Array.isArray(modes) && !modes.includes(step.executionMode)) return '第 ' + (i + 1) + ' 步：当前引擎不支持此权限模式';
    }
    return '';
  }
  async function saveTeam(p) {
    const T = MH._teams;
    if (!T || !T.upsertTeam) throw new Error('团队保存功能尚未就绪');
    const route = MH.state && MH.state.route;
    const space = T.currentSpace(route && route.name === 'task' ? route.params.id : null);
    if (p.steps.some(step => step.memberId && !T.spaceMember(step, space))) throw new Error('步骤绑定的成员不在当前空间，请重新选择');
    p.steps = p.steps.map(step => T.effectiveSpaceStep(step, space));
    if (p.steps.some((s) => s.engine === 'pi')) await MH.model.loadModelSources();
    const problem = teamProblem(p);
    if (problem) throw new Error(problem);
    const team = T.cleanTeam({ id: p.teamId || T.newTeamId(), name: p.name, desc: p.desc, steps: p.steps });
    await T.upsertTeam(team);
    const saved = MH.model.teams().find((t) => t.id === team.id);
    if (!saved) throw new Error('服务器未确认保存团队');
    return saved;
  }
  const A = MH.actions;
  A['tp-edit'] = async (el) => { const c = el.closest('.tp-card'); try { if (c.dataset.demo !== '1') await MH.model.loadModelSources(); if (c.isConnected !== false) swap(c, dec(c), { editing: true }); } catch (error) { fail(c, error.message); } };
  A['tp-edit-cancel'] = (el) => { const c = el.closest('.tp-card'); swap(c, dec(c), { editing: false }); };
  A['tp-edit-done'] = (el) => { const c = el.closest('.tp-card'); swap(c, readEdits(c, dec(c)), { editing: false }); };
  document.addEventListener('change', (event) => {
    const field = event.target;
    if (!field.matches('.tp-card [data-f="engine"], .tp-card [data-f="sourceConnectionId"], .tp-card [data-f="memberId"]')) return;
    const card = field.closest('.tp-card'), row = field.closest('.tp-row'), p = readEdits(card, dec(card)), step = p.steps[+row.dataset.i];
    if (field.dataset.f === 'memberId') {
      const route = MH.state && MH.state.route;
      const space = MH._teams.currentSpace(route && route.name === 'task' ? route.params.id : null);
      step.memberSpaceId = step.memberId ? space?.id : null;
      swap(card, p, { editing: true }); return;
    }
    step.model = null; step.effort = null;
    if (field.dataset.f === 'engine') { step.sourceConnectionId = null; step.sourceConnectionRevision = null; }
    else { const source = MH.model.modelSource(step.sourceConnectionId); step.sourceConnectionRevision = source ? source.revision : null; }
    swap(card, p, { editing: true });
  });
  A['tp-save'] = async (el) => {
    const c = el.closest('.tp-card'); const p = dec(c);
    if (c.dataset.demo === '1') { swap(c, p, { state: 'saved' }); return; }
    if (c.dataset.busy === '1') return;
    c.dataset.busy = '1';
    c.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try { const t = await saveTeam(p); p.teamId = t.id; p.steps = t.steps; swap(c, p, { state: 'saved' }); MH.toast('已保存团队「' + t.name + '」', { icon: 'check-circle' }); }
    catch (err) { delete c.dataset.busy; c.querySelectorAll('button').forEach((b) => { b.disabled = false; }); fail(c, err.message); }
  };
  A['tp-start'] = async (el) => {
    const c = el.closest('.tp-card'); const p = dec(c);
    if (c.dataset.demo === '1') { MH.emit('demo:start-team', p); return; }
    if (c.dataset.busy === '1') return;
    if (p.steps.some((s) => s.executionMode === 'full')) {
      MH.confirmFullAccess(() => submitTeam(el, c, p)); return;
    }
    return submitTeam(el, c, p);
  };
  async function submitTeam(el, c, p) {
    if (c.dataset.busy === '1') return;
    c.dataset.busy = '1';
    c.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      if (p.steps.some((s) => s.engine === 'pi')) await MH.model.loadModelSources();
      const problem = teamProblem(p);
      if (problem) throw new Error(problem);
      const saved = p.teamId ? MH.model.teams().find((t) => t.id === p.teamId) : await saveTeam(p);
      if (!saved) throw new Error('团队模板已移除，请重新保存');
      if (p.teamId && JSON.stringify(MH._teams.cleanTeam({ id: p.teamId, name: p.name, desc: p.desc, steps: p.steps })) !== JSON.stringify(MH._teams.cleanTeam(saved))) throw new Error('团队模板已更新，请从团队页确认后开始');
      const teamId = saved.id;
      p.teamId = teamId;
      p.steps = saved.steps;
      const r = MH.state.route;
      const sid = r.name === 'task' ? r.params.id : null;
      const goal = p.goal || (sid ? lastUserText(sid) : '');
      if (!sid || !goal) { MH.emit('compose:target', { kind: 'team', id: teamId }); swap(c, p, { state: 'saved' }); return; }
      const space = MH._teams.currentSpace(sid);
      if (saved.steps.some(step => step.memberId && !MH._teams.spaceMember(step, space))) throw new Error('步骤绑定的成员不在当前空间，请重新选择');
      const steps = saved.steps.map(step => MH._teams.effectiveSpaceStep(step, space)).map((step) => ({ engine: step.engine, memberId: step.memberId || null, model: step.model || null, effort: step.effort || null,
        ...(step.memberSpaceId ? { memberSpaceId: step.memberSpaceId } : {}),
        ...(step.requirements ? { requirements: step.requirements } : {}),
        executionMode: step.executionMode, role: step.role || '', group: step.group || '',
        ...(step.engine === 'pi' ? { sourceConnectionId: step.sourceConnectionId, sourceConnectionRevision: step.sourceConnectionRevision } : {}),
        text: String(step.instruction || '') + '\n\n' + MH._teams.TASK_LABEL + '\n' + goal }));
      const workflow = await MH.model.createWorkflow({ sessionId: sid, teamId, name: p.name, goal, steps, autoStart: true });
      if (!workflow || !workflow.id) throw new Error('服务器未确认创建工作流');
      swap(c, p, { state: 'running' });
      MH.go('#/teams/run/' + encodeURIComponent(workflow.id));
    } catch (err) { delete c.dataset.busy; c.querySelectorAll('button').forEach((b) => { b.disabled = false; }); fail(c, err.message); }
  }
  function lastUserText(sid) {
    const s = MH.model.session(sid); const msgs = (s && s.messages) || [];
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user' && msgs[i].text) return String(msgs[i].text).replace(/^[/／](team-new|建团队|create-team)\s*/i, '');
    return '';
  }

  /* ---------- 团队运行视图（命令式，适合流式更新） ---------- */
  const STATE_TXT = { waiting: '等待', running: '进行中', done: '完成', failed: '失败' };
  function createRun(host, team) {
    const el = document.createElement('div');
    el.className = 'tr-run';
    el.innerHTML = '<div class="tr-head">' +
      '<span class="tr-avatars">' + team.steps.map((s) => MH.tile(s.engine, 20)).join('') + '</span>' +
      '<span class="tr-title"><b>' + esc(team.name) + '</b><span class="tr-sub">' + team.steps.length + ' 位成员接力</span></span>' +
      '<span class="tr-prog" aria-live="polite"><span class="tr-prog-txt">准备中</span><span class="tr-bar"><i></i></span></span></div>' +
      '<div class="tr-members" role="list"></div>';
    host.appendChild(el);
    const list = el.querySelector('.tr-members');
    const rows = [];
    function progress() {
      const done = rows.filter((r) => r.state === 'done').length, run = rows.find((r) => r.state === 'running');
      el.querySelector('.tr-prog-txt').textContent = done === team.steps.length ? '全部完成' : run ? '第 ' + (rows.indexOf(run) + 1) + '/' + team.steps.length + ' 步 · ' + (run.step.role || engineName(run.step.engine)) : done + '/' + team.steps.length;
      el.querySelector('.tr-bar i').style.width = (done / team.steps.length * 100) + '%';
    }
    const api = {
      el,
      addMember(i, task) {
        const s = team.steps[i];
        const r = document.createElement('div');
        r.className = 'tr-member is-waiting'; r.setAttribute('role', 'listitem');
        r.style.setProperty('--d', (i * 70) + 'ms');
        r.innerHTML = '<button class="tr-m-head" type="button" aria-expanded="false">' +
          '<span class="tr-state" aria-hidden="true"></span>' + MH.tile(s.engine, 20) +
          '<span class="tr-m-who"><b>' + esc(s.role || engineName(s.engine)) + '</b><span>' + esc(engineName(s.engine)) + (s.model ? ' · ' + esc(s.model) : '') + '</span></span>' +
          '<span class="tr-m-task">' + esc(task || s.instruction || '') + '</span>' +
          '<span class="tr-m-st">' + STATE_TXT.waiting + '</span>' + MH.icon('chevron-right', 'tr-chev') + '</button>' +
          '<div class="tr-m-body"><div class="tr-m-inner"><div class="tr-m-out"></div><div class="tr-m-files"></div></div></div>';
        list.appendChild(r);
        const h = r.querySelector('.tr-m-head');
        h.addEventListener('click', () => { const open = !r.classList.contains('is-open'); r.classList.toggle('is-open', open); h.setAttribute('aria-expanded', open); });
        const row = { el: r, step: s, state: 'waiting', text: '' };
        rows[i] = row; progress();
        return row;
      },
      setState(i, state) {
        const r = rows[i]; r.state = state;
        r.el.className = r.el.className.replace(/\bis-(waiting|running|done|failed)\b/g, '').trim() + ' is-' + state;
        r.el.querySelector('.tr-m-st').textContent = STATE_TXT[state];
        if (state === 'running') { r.el.classList.add('is-open'); r.el.querySelector('.tr-m-head').setAttribute('aria-expanded', 'true'); }
        if (state === 'done') { r.el.classList.remove('is-open'); r.el.querySelector('.tr-m-head').setAttribute('aria-expanded', 'false'); }
        progress();
      },
      append(i, chunk) {
        const r = rows[i]; r.text += chunk;
        r.el.querySelector('.tr-m-out').innerHTML = MH.md && MH.md.render ? MH.md.render(r.text) : esc(r.text);
      },
      file(i, path, adds, dels) {
        const f = document.createElement('div'); f.className = 'tr-file';
        f.innerHTML = MH.icon('file', 'ic-sm') + '<span class="tr-file-path">' + esc(path) + '</span><span class="tr-add">+' + adds + '</span><span class="tr-del">−' + dels + '</span>';
        rows[i].el.querySelector('.tr-m-files').appendChild(f);
      },
      handoff(i, j, note) {
        const h = document.createElement('div'); h.className = 'tr-handoff';
        h.innerHTML = '<span class="tr-ho-line"></span>' + MH.tile(team.steps[i].engine, 14) + MH.icon('arrow-right', 'tr-ho-arrow') + MH.tile(team.steps[j].engine, 14) + '<span>' + esc(note) + '</span>';
        rows[i].el.after(h);
      },
      summary(md) {
        const s = document.createElement('div'); s.className = 'tr-summary';
        s.innerHTML = '<div class="tr-sum-head">' + MH.icon('check-circle', 'ic-sm') + '<b>团队总结</b></div><div class="tr-sum-body">' + (MH.md && MH.md.render ? MH.md.render(md) : esc(md)) + '</div>';
        el.appendChild(s); el.classList.add('is-complete');
      }
    };
    return api;
  }

  /* ================= 对话里的团队接力轨道（团队方案 C 第一期） =================
     只读真实数据：workflow.steps 的状态、任务的开始结束时间、回复消息的 usage 和执行记录；拿不到的写「未知」。
     几何按像素算：节点外圈 44px，连线 2px 圆头，端点落在外圈竖边中点；并行小组用三次曲线分叉、汇合。 */
  const HALF = 22, CW = 104, RH = 102;
  const KIND = { completed: 'done', running: 'run', failed: 'err', skipped: 'skip', queued: 'queue', cancelled: 'cancel', paused: 'pause', interrupted: 'pause', pending: 'todo' };
  const META = { run: '进行中', wait: '等你处理', err: '失败', pause: '已暂停', queue: '排队中', skip: '已跳过', cancel: '已取消', todo: '未开始', done: '已完成' };
  const BADGE = { done: 'ok', err: 'err', wait: 'wait', pause: 'pause', queue: 'queue' };
  // 状态切换的过渡：记下每个节点、每段线上一次的状态；变了就记时刻，之后整块重绘时用负的 animation-delay 接着播，不从头重播。
  // 第一次看到（打开任务时已有的状态）不播动画。
  const railSeen = new Map(), railStamp = new Map(), railLive = new Set();
  function fresh(key, state) {
    const prev = railSeen.get(key);
    railSeen.delete(key); railSeen.set(key, state);
    if (railSeen.size > 3000) railSeen.delete(railSeen.keys().next().value);
    if (prev !== undefined && prev !== state) railStamp.set(key, Date.now());
    const t = railStamp.get(key), age = t == null ? Infinity : Date.now() - t;
    return age < 900 ? ' style="--t:-' + Math.round(age) + 'ms"' : '';
  }
  const px = (n) => Math.round(n * 10) / 10;
  function columnsOf(wf) {
    const out = [];
    (wf.steps || []).forEach((x, i) => {
      const last = out[out.length - 1];
      if (x.group && last && last.group === x.group) last.items.push({ i });
      else out.push({ group: x.group || null, items: [{ i }] });
    });
    return out;
  }
  const roleOf = (x) => (x && x.memberSnapshot && x.memberSnapshot.name) || (x && (x.role || x.title)) || engineName(x && x.engine);
  /** 一步现在怎样：状态（done/run/wait/err/pause/queue/skip/cancel/todo）、任务、回复、用时、token、文件 */
  function stepView(wf, i) {
    const M = MH.model, x = wf.steps[i] || {};
    const task = x.taskId && M.task ? M.task(x.taskId) : null;
    const host = M.session ? (x.sessionId && M.session(x.sessionId)) || M.session(wf.sessionId) : null;
    const reply = task && task.responseMessageId && host ? (host.messages || []).find((m) => m.id === task.responseMessageId) || null : null;
    let kind = KIND[x.status] || 'todo';
    if (kind === 'run') {
      const solo = !!x.sessionId || wf.steps.filter((y) => y.status === 'running').length <= 1;
      if (task && task.status === 'queued') kind = 'queue';
      else if (host && solo && ((M.pendingApprovals && M.pendingApprovals(host).length) || (M.pendingUserInputs && M.pendingUserInputs(host).length) || (M.pendingInteractions && M.pendingInteractions(host).length))) kind = 'wait';
    }
    if (kind === 'todo' && wf.status === 'paused' && M.focusStep && M.focusStep(wf) === i) kind = 'pause';
    const t0 = task && task.startedAt ? Date.parse(task.startedAt) : NaN, t1 = task && task.finishedAt ? Date.parse(task.finishedAt) : NaN;
    const ms = isFinite(t0) ? (isFinite(t1) ? t1 - t0 : (kind === 'run' || kind === 'wait' ? Date.now() - t0 : null)) : null;
    return { x, i, task, host, reply, kind, ms, usage: (reply && reply.usage) || null };
  }
  /** 这一步交接过来的那段线：目标在跑 → 流动；目标开始过 → 已完成；跳过 → 虚线；其余 → 未开始 */
  function edgeOf(v) {
    if (v.kind === 'run' || v.kind === 'wait' || v.kind === 'queue') return 'run';
    if (v.kind === 'done' || v.kind === 'err' || (v.kind === 'pause' && v.task)) return 'ok';
    if (v.kind === 'skip') return 'skip';
    return 'todo';
  }
  const finished = (v) => v.kind === 'done' || v.kind === 'skip';
  function curve(x1, y1, x2, y2) {
    if (Math.abs(y1 - y2) < .5) return 'M' + px(x1) + ' ' + px(y1) + 'L' + px(x2) + ' ' + px(y2);
    const k = (x2 - x1) * .6;
    return 'M' + px(x1) + ' ' + px(y1) + 'C' + px(x1 + k) + ' ' + px(y1) + ' ' + px(x2 - k) + ' ' + px(y2) + ' ' + px(x2) + ' ' + px(y2);
  }
  function ringHtml(engine, kind, style, label) {
    const badge = BADGE[kind];
    let tile = badge && MH.badgedTile ? MH.badgedTile(engine, 32, badge, label) : MH.tile(engine, 32);
    if (badge && !style) tile = tile.replace('class="tile-badge ', 'class="tile-badge is-still ');
    return '<span class="tr-ring' + (kind === 'run' ? ' run-halo' : '') + (style ? ' is-fresh' : '') + '"' + style + '>' + tile + '</span>';
  }
  /** 头部的状态胶囊 */
  function chipHtml(wf, views) {
    const M = MH.model, n = wf.steps.length;
    const done = views.filter(finished).length;
    if (wf.status === 'completed') {
      const span = spanMs(views);
      return '<span class="tr-chip is-ok">' + MH.icon('check') + '全部完成' + (span ? ' · ' + esc(MH.duration(span)) : '') + '</span>';
    }
    if (wf.status === 'cancelled') return '<span class="tr-chip">已取消 · 完成 ' + done + '/' + n + '</span>';
    if (wf.status === 'idle') return '<span class="tr-chip">等待开始</span>';
    const wait = views.find((v) => v.kind === 'wait');
    if (wait) return '<span class="tr-chip is-wait"><span class="tr-chip-dot"></span>第 ' + (wait.i + 1) + ' 步等你处理</span>';
    if (wf.status === 'paused') {
      const err = views.find((v) => v.kind === 'err');
      return '<span class="tr-chip ' + (err ? 'is-err' : 'is-wait') + '"><span class="tr-chip-dot"></span>已暂停' + (err ? ' · 第 ' + (err.i + 1) + ' 步失败' : '') + '</span>';
    }
    const live = views.filter((v) => v.kind === 'run' || v.kind === 'queue');
    const at = live.length ? live[0].i : (M.focusStep ? M.focusStep(wf) : 0);
    const col = columnsOf(wf).find((c) => c.items.some((it) => it.i === at));
    const label = col && col.items.length > 1 ? '第 ' + (col.items[0].i + 1) + '–' + (col.items[col.items.length - 1].i + 1) + '/' + n + ' 步 · ' + col.group
      : '第 ' + (at + 1) + '/' + n + ' 步 · ' + roleOf(wf.steps[at]);
    return '<span class="tr-chip is-run"><span class="tr-chip-dot"></span>' + esc(label) + '</span>';
  }
  /** 团队实际工作时长：各步运行区间的并集（并行的一组不重复计算，暂停等待的时间不算）；进行中的步骤算到现在 */
  function spanMs(views) {
    const iv = views.map((v) => {
      const a = v.task && v.task.startedAt ? Date.parse(v.task.startedAt) : NaN;
      const b = v.task && v.task.finishedAt ? Date.parse(v.task.finishedAt) : (v.kind === 'run' || v.kind === 'wait' ? Date.now() : NaN);
      return isFinite(a) && isFinite(b) && b > a ? [a, b] : null;
    }).filter(Boolean).sort((x, y) => x[0] - y[0]);
    if (!iv.length) return null;
    let total = 0, [s, e] = iv[0];
    for (const [a, b] of iv.slice(1)) { if (a > e) { total += e - s; s = a; e = b; } else e = Math.max(e, b); }
    return total + e - s;
  }
  function chainText(wf) {
    return columnsOf(wf).map((c) => c.items.map((it) => roleOf(wf.steps[it.i])).join(' + ')).join(' → ');
  }
  /** 轨道本体：节点、并行小组底板、SVG 连线（含运行段的流动光点） */
  function trackHtml(wf, views) {
    const cols = columnsOf(wf), n = cols.length;
    const maxK = Math.max(1, ...cols.map((c) => c.items.length)), grp = maxK > 1;
    const D = n > 1 ? Math.max(128, Math.min(196, (660 - CW) / (n - 1))) : 0;
    const yMid = grp ? (maxK - 1) / 2 * RH + HALF + 24 : HALF;
    const H = Math.round(yMid + (maxK - 1) / 2 * RH + HALF + 40 + (grp ? 10 : 0)), W = Math.round(CW + (n - 1) * D);
    cols.forEach((c, ci) => { c.x = CW / 2 + ci * D; c.items.forEach((it, j) => { it.x = c.x; it.y = yMid + (j - (c.items.length - 1) / 2) * RH; it.v = views[it.i]; }); });
    const segs = [], flows = [];
    const seg = (key, d, state) => {
      const st = fresh('seg:' + wf.id + ':' + key, state);
      segs.push('<path class="tr-seg is-' + state + (st && (state === 'ok' || state === 'run') ? ' is-fresh' : '') + '" pathLength="100" d="' + d + '"' + (state === 'ok' || state === 'run' ? st : '') + '/>');
    };
    for (let ci = 0; ci < n - 1; ci++) {
      const A = cols[ci], B = cols[ci + 1], ax = A.x + HALF + 1, bx = B.x - HALF - 1;
      if (A.items.length === 1 && B.items.length === 1) {
        const d = curve(ax, A.items[0].y, bx, B.items[0].y), st = edgeOf(B.items[0].v);
        seg(ci + ':' + B.items[0].i, d, st);
        if (st === 'run') flows.push(d);
        continue;
      }
      const jx = (ax + bx) / 2, aDone = A.items.every((a) => finished(a.v));
      const bEdges = B.items.map((b) => edgeOf(b.v));
      const agg = bEdges.includes('run') ? 'run' : bEdges.includes('ok') ? 'ok' : bEdges.every((e) => e === 'skip') ? 'skip' : 'todo';
      const lefts = A.items.map((a) => { const d = curve(ax, a.y, jx, yMid); seg(ci + ':L' + a.i, d, finished(a.v) ? agg : 'todo'); return d; });
      B.items.forEach((b, j) => {
        const d = curve(jx, yMid, bx, b.y), st = aDone ? bEdges[j] : 'todo';
        seg(ci + ':R' + b.i, d, st);
        if (st === 'run') flows.push(A.items.length === 1 ? lefts[0] + d.replace(/^M/, 'L') : d);
      });
    }
    const flowHtml = flows.map((d) => '<path class="tr-flow is-tail" pathLength="100" d="' + d + '"/><path class="tr-flow" pathLength="100" d="' + d + '"/>').join('');
    let nextShown = false;
    const nodes = [], plates = [];
    cols.forEach((c) => {
      if (c.items.length > 1) {
        const top = c.items[0].y - HALF - 24, h = (c.items.length - 1) * RH + 84 + 24;
        plates.push('<div class="tr-grp" style="left:' + px(c.x - CW / 2) + 'px;top:' + px(top) + 'px;width:' + CW + 'px;height:' + px(h) + 'px"><span class="tr-grp-label">' + esc(c.group) + '</span></div>');
      }
      c.items.forEach((it) => {
        const v = it.v, x = v.x, isNext = v.kind === 'todo' && !nextShown && views.some((u) => u.i < v.i && u.kind !== 'todo');
        if (isNext) nextShown = true;
        const meta = v.kind === 'done' ? (MH.duration(v.ms) || META.done) : isNext ? '接下来' : META[v.kind];
        const style = fresh('node:' + wf.id + ':' + v.i, v.kind);
        const tip = '第 ' + (v.i + 1) + ' 步 · ' + roleOf(x) + ' · ' + engineName(x.engine) + ' · ' + (v.kind === 'done' ? '已完成' : meta);
        nodes.push('<button class="tr-node is-' + v.kind + (isNext ? ' is-next' : '') + '" type="button" style="left:' + px(it.x - CW / 2) + 'px;top:' + px(it.y - HALF) + 'px;width:' + CW + 'px"' +
          ' data-action="tr-jump" data-wf="' + esc(wf.id) + '" data-i="' + v.i + '" data-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
          ringHtml(x.engine, v.kind, style, META[v.kind]) + '<span class="tr-role">' + esc(roleOf(x)) + '</span><span class="tr-meta">' + esc(meta) + '</span></button>');
      });
    });
    return '<div class="tr-track-wrap"><div class="tr-track" style="width:' + W + 'px;height:' + H + 'px">' + plates.join('') +
      '<svg class="tr-lines" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true" focusable="false">' + segs.join('') + flowHtml + '</svg>' + nodes.join('') + '</div></div>';
  }
  function miniHtml(wf, views) {
    return '<span class="tr-mini" aria-hidden="true">' + columnsOf(wf).map((c, ci) => {
      const edge = ci ? '<i class="is-' + (c.items.some((it) => edgeOf(views[it.i]) === 'run') ? 'run' : c.items.some((it) => edgeOf(views[it.i]) === 'ok') ? 'ok' : 'todo') + '"></i>' : '';
      const tiles = c.items.map((it) => MH.tile(wf.steps[it.i].engine, c.items.length > 1 ? 14 : 18)).join('');
      return edge + (c.items.length > 1 ? '<span class="tr-mini-grp">' + tiles + '</span>' : tiles);
    }).join('') + '</span>';
  }
  /** 签名：步骤状态、任务状态、等审批，以及展开状态（由调用方加） */
  function railSig(wf) {
    return [wf.id, wf.status, wf.currentStep, wf.name, (wf.steps || []).map((x, i) => { const v = stepView(wf, i); return [v.kind, x.engine, roleOf(x), x.group || '', v.task ? v.task.status + (v.task.finishedAt || '') : ''].join('/'); }).join(',')].join('|');
  }
  /** 默认收起：打开任务时团队已经结束；看着它跑完的，保持展开让用户看到最后一步完成 */
  function railOpenDefault(wf) {
    if (wf.status === 'running' || wf.status === 'paused' || wf.status === 'idle') { railLive.add(wf.id); return true; }
    return railLive.has(wf.id);
  }
  /** 对话里的接力轨道卡。o.open：展开（undefined 时按默认）；o.key：展开状态的 ui 键 */
  function railHtml(wf, o) {
    o = o || {};
    const M = MH.model;
    const team = wf.teamId && M.teams ? M.teams().find((t) => t.id === wf.teamId) : null;
    const name = (team && team.name) || wf.name || '协作团队';
    const views = wf.steps.map((x, i) => stepView(wf, i));
    // 团队空间里的接力默认收成一行（成员身份已在每条回复上），等你处理或暂停时才自动展开
    const host = M.session ? M.session(wf.sessionId) : null;
    const inSpace = !!(host && host.spaceId && MH.spaces && MH.spaces.byId(host.spaceId));
    const needsYou = wf.status === 'paused' || views.some((v) => v.kind === 'wait' || v.kind === 'err');
    const open = o.open == null ? (inSpace ? needsYou : railOpenDefault(wf)) : o.open;
    const ended = wf.status === 'completed' || wf.status === 'cancelled';
    const label = esc('协作团队「' + name + '」：' + chainText(wf));
    if (!open) {
      const n = wf.steps.length, done = views.filter(finished).length, span = spanMs(views);
      const live = views.find((v) => v.kind === 'run' || v.kind === 'queue');
      const sum = wf.status === 'completed' ? n + ' 步全部完成' + (span ? ' · 用时 ' + MH.duration(span) : '')
        : wf.status === 'cancelled' ? '已取消 · 完成 ' + done + '/' + n + ' 步'
          : wf.status === 'idle' ? '等待开始 · 共 ' + n + ' 步'
            : '第 ' + ((live ? live.i : done) + 1) + '/' + n + ' 步' + (live ? ' · ' + roleOf(live.x) + ' 进行中' : '') + ' · 完成 ' + done + '/' + n;
      return '<section class="tr-rail is-collapsed" data-wf="' + esc(wf.id) + '" aria-label="' + label + '">' +
        '<button class="tr-sum-line" type="button" data-action="th-rail-toggle" data-key="' + esc(o.key || '') + '" aria-expanded="false">' + MH.tile('team', 20) +
        '<span class="tr-sum-text"><b>' + esc(name) + '</b><span>' + esc(sum) + '</span></span>' + miniHtml(wf, views) + MH.icon('chevron-right', 'tr-rail-chev') + '</button>' +
        '</section>';
    }
    return '<section class="tr-rail" data-wf="' + esc(wf.id) + '" aria-label="' + label + '">' +
      '<header class="tr-rail-head">' + MH.tile('team', 24) + '<span class="tr-rail-title"><b>' + esc(name) + '</b><span>' + esc(chainText(wf)) + '</span></span>' + chipHtml(wf, views) +
      '<span class="tr-rail-acts">' + ((ended || inSpace) && o.key ? '<button class="icon-btn icon-btn-sm" type="button" data-action="th-rail-toggle" data-key="' + esc(o.key) + '" aria-expanded="true" aria-label="收起" data-tip="收起成一行">' + MH.icon('chevron-right', 'tr-rail-chev') + '</button>' : '') + '</span></header>' +
      trackHtml(wf, views) + '</section>';
  }

  const miniOf = (wf) => miniHtml(wf, wf.steps.map((x, i) => stepView(wf, i)));

  MH.teamRun = { parse, proposalHtml, createRun, railHtml, railSig, stepView, columnsOf, roleOf, ringHtml, chipHtml, spanMs, chainText, miniOf, finished };
})();
