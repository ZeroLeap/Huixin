/* 彗心 v05 · 协作团队：团队列表（#/teams）、团队编辑器（#/teams/:id）、运行监视器（#/teams/run/:workflowId）。
   团队模板存放在 settings.teams；开始任务时后端把模板展开成工作流，每一步在同一个任务对话里按顺序接力。
   这里只读写后端数据，不做任何本地伪造；展开状态等界面细节只存在内存里。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;

  const MAX_TEAMS = 24, MAX_STEPS = 12;
  const LIM = { name: 40, desc: 200, role: 24, instruction: 4000, group: 48 };
  const TASK_LABEL = '用户任务：';

  /* ================= 角色预设：一句职责 + 默认执行方式 + 指令 ================= */
  const ROLES = [
    {
      id: '规划', icon: 'plan', mode: 'project', prefer: ['grok', 'claude', 'codex'],
      duty: '拆解任务，写清步骤、风险和验收标准',
      instruction: '只读，不修改任何文件。阅读相关代码，把用户任务拆成可执行的步骤：每步写清要改的文件或模块、做法和验收标准；再列出风险和需要用户确认的问题。不要写实现代码。'
    },
    {
      id: '调研', icon: 'search', mode: 'project', prefer: ['grok', 'claude', 'codex'],
      duty: '查阅代码和资料，整理事实与出处',
      instruction: '只读，不修改任何文件。围绕用户任务查阅项目代码、文档和配置，整理成三部分：已确认的事实（附文件路径或出处）、仍不确定的点、可选方案及取舍。不要动手实现。'
    },
    {
      id: '实现', icon: 'file-code', mode: 'project', prefer: ['codex', 'claude', 'grok'],
      duty: '按需求修改代码并自查，说明改了哪些文件',
      instruction: '按用户任务和前面步骤的结论修改代码。改动保持最小、聚焦，不做无关重构；完成后运行相关的构建或测试自查。最后列出改了哪些文件、各做了什么，以及没做完或有疑问的地方。'
    },
    {
      id: '测试', icon: 'bug', mode: 'project', prefer: ['codex', 'claude', 'grok'],
      duty: '补充并运行测试，报告失败用例和复现步骤',
      instruction: '针对前面步骤的改动补充或更新测试并运行。只修改测试代码和测试数据，不改业务代码；发现缺陷时写清复现步骤和失败输出。最后汇报新增了哪些用例，以及通过和失败的数量。'
    },
    {
      id: '审查', icon: 'shield-check', mode: 'project', prefer: ['claude', 'codex', 'grok'],
      duty: '审查前面的改动，先给结论再列问题',
      instruction: '只读，不修改任何文件。审查前面步骤的改动：先给结论（可以合并或需要修改），再按严重程度列出问题，每条附文件和行号、原因与修改建议。只列影响正确性、安全或可维护性的问题，不挑风格。'
    },
    {
      id: '汇总', icon: 'list', mode: 'project', prefer: ['claude', 'grok', 'codex'],
      duty: '汇总各步结果，写成五段式交付说明',
      instruction: '只读，不修改任何文件。把前面各步的结果整理成最终答复，固定分五段：已核实的事实、推断、已完成的改动（附文件列表）、待你确认、未解决的问题。没有内容的段落写「无」，不要编造。'
    }
  ];
  /* 只在推荐模板里用到的角色（不出现在角色菜单里，但职责说明同样可用） */
  const EXTRA_ROLES = [
    {
      id: '方案', icon: 'flow', mode: 'project', prefer: ['claude', 'codex', 'grok'],
      duty: '基于调研结论给出可执行方案和取舍',
      instruction: '只读，不修改任何文件。基于上一步的调研结论给出实施方案：推荐做法与理由、具体改动清单（文件或模块）、风险与回退办法、需要用户先确认的问题。给出至少一个备选方案并说明取舍。'
    },
    {
      id: '复核', icon: 'shield', mode: 'project', prefer: ['codex', 'grok', 'claude'],
      duty: '独立复审同一范围，再对照前一位的结论',
      instruction: '只读，不修改任何文件。你是第二位审查者：先不参考上一位的结论，独立审查同一范围，列出你发现的问题（附文件和行号）；然后对照上一位的结论，标出双方一致、只有一方发现、意见相左的地方，最后给出合并建议。'
    }
  ];
  const roleInfo = (role) => ROLES.concat(EXTRA_ROLES).find((r) => r.id === String(role || '').trim()) || null;
  const isPresetText = (text) => { const t = String(text || '').trim(); return !t || ROLES.concat(EXTRA_ROLES).some((r) => r.instruction === t); };
  function reviewLoopEligible(team) {
    const steps = team && team.steps;
    if (!Array.isArray(steps) || steps.length !== 2 || !steps.every((s) => s.engine && !s.group) || (steps[1].executionMode && !['read-only', 'project'].includes(steps[1].executionMode))) return false;
    const reviewerCaps = M.capabilities ? M.capabilities(steps[1].engine) || {} : {};
    if (Array.isArray(reviewerCaps.executionModes) && !reviewerCaps.executionModes.includes('read-only')) return false;
    if (steps[1].engine === 'pi') {
      const guarantee = reviewerCaps.restrictionGuarantee;
      return guarantee === 'controlled_tools' || guarantee === 'native_policy';
    }
    const guarantee = M.capabilities && M.capabilities(steps[1].engine).restrictionGuarantee;
    if (guarantee && guarantee !== 'controlled_tools' && guarantee !== 'native_policy') return false;
    return true;
  }
  const sourceOf = (id) => M.modelSource ? M.modelSource(id) : (M.modelSources || []).find((s) => s.id === id);
  const sourceLabel = (step) => (sourceOf(step.sourceConnectionId) || {}).name || step.sourceConnectionId || '选择模型来源';
  function currentSpace(sessionId) {
    const SP = MH.spaces;
    if (!SP) return null;
    if (sessionId) { const session = M.session(sessionId); return session && session.spaceId ? SP.byId(session.spaceId) : null; }
    return SP.current();
  }
  function spaceMember(step, space) {
    if (!space || !step.memberId || (step.memberSpaceId && step.memberSpaceId !== space.id)) return null;
    if (!step.memberSpaceId && MH.spaces?.list?.().some(other => other.id !== space.id && other.members?.some(member => member.id === step.memberId))) return null;
    return (space.members || []).find(member => member.id === step.memberId) || null;
  }
  function effectiveSpaceStep(step, space) {
    // A server workflow step is already resolved. Its frozen input must never
    // be recomputed from today's member profile, including an explicit null.
    if (Object.prototype.hasOwnProperty.call(step, 'memberSnapshot')) return { ...step };
    const member = spaceMember(step, space);
    if (!member) return { ...step };
    const out = { ...step };
    ['engine', 'model', 'effort', 'executionMode', 'sourceConnectionId', 'sourceConnectionRevision'].forEach(key => { out[key] = member[key] ?? null; });
    return out;
  }
  function memberOptions(space, memberId, memberSpaceId) {
    const members = space && space.members || [];
    const missing = memberId && !spaceMember({ memberId, memberSpaceId }, space);
    return '<option value="">不绑定空间成员</option>' + (missing ? '<option value="' + esc(memberId) + '" selected disabled>原成员归属待确认，请重新选择</option>' : '') + members.map(member => '<option value="' + esc(member.id) + '"' + (!missing && member.id === memberId ? ' selected' : '') + '>' + esc(member.name + ' · ' + MH.engineName(member.engine)) + '</option>').join('');
  }
  function stepModeProblem(step, teamScope) {
    const protectedMode = !!teamScope || !!step.memberId || !!step.spaceId || !!(step.memberSnapshot && step.memberSnapshot.spaceId);
    const mode = step.engine !== 'dsh' && step.executionMode === 'native' ? 'native' : normalizeMode(step.engine, step.executionMode, protectedMode);
    if (step.engine === 'dsh') return mode === 'native' ? '' : 'DSH 仅支持原生策略；由 DSH 配置控制';
    if (mode === 'native') return '当前引擎不支持 DSH 原生策略，请重新选择';
    const caps = M.capabilities ? M.capabilities(step.engine) || {} : {};
    if (step.engine === 'pi' && mode === 'full' && (!Array.isArray(caps.executionModes) || !caps.executionModes.includes('full'))) return 'Pi 当前不支持完全访问；请使用请求批准';
    if (Array.isArray(caps.executionModes) && !caps.executionModes.includes(mode)) return MH.engineName(step.engine) + ' 当前不支持这个执行方式，请重新选择';
    return '';
  }
  const modeOptions = (engine, protectedMode) => engine === 'dsh' ? ['native'] : protectedMode ? ['read-only', 'project', 'full'] : ['project', 'full'];
  function normalizeMode(engine, mode, protectedMode) {
    if (protectedMode && mode === 'read-only') return mode;
    return engine === 'dsh' ? 'native' : mode === 'full' ? 'full' : 'project';
  }
  function stepSourceProblem(step, teamScope) {
    const modeProblem = stepModeProblem(step, teamScope);
    if (modeProblem) return modeProblem;
    if (step.engine !== 'pi') return '';
    const source = sourceOf(step.sourceConnectionId);
    if (!source) return '请为 Pi 选择有效的模型来源';
    if (step.sourceConnectionRevision != null && step.sourceConnectionRevision !== source.revision) return '模型来源已更新，请重新选择来源和模型';
    if (!step.model || !(source.models || []).some((m) => (typeof m === 'string' ? m : m.id) === step.model)) return '请从这一步的来源选择模型';
    return '';
  }
  function teamSourceProblem(team) {
    for (const [i, step] of ((team && team.steps) || []).entries()) {
      const problem = stepSourceProblem(step);
      if (problem) return '第 ' + (i + 1) + ' 步：' + problem;
    }
    return '';
  }
  function sourceBinding(step) {
    if (step.engine !== 'pi') return {};
    const source = sourceOf(step.sourceConnectionId);
    return { sourceConnectionId: step.sourceConnectionId || null, sourceConnectionRevision: step.sourceConnectionRevision == null ? (source && source.revision) : step.sourceConnectionRevision };
  }
  function workflowStepBinding(step) {
    return step.engine === 'pi' ? { ...sourceBinding(step), accountConnectionId: null } : { sourceConnectionId: null, sourceConnectionRevision: null, accountConnectionId: null };
  }
  function selectStepSource(step, source) {
    step.sourceConnectionId = source.id; step.sourceConnectionRevision = source.revision;
    step.model = null; step.effort = null;
  }

  /* 执行方式就是每一步真正的边界 */
  const BOUNDARY = {
    'read-only': { text: '只读，不修改项目文件', icon: 'eye' },
    project: { text: '可以修改项目文件，需要时请你审批', icon: 'pencil' },
    full: { text: '完全访问，跳过逐项审批直接执行', icon: 'zap' },
    native: { text: '由 DSH 配置控制；彗心不提供只读或项目沙箱保证', icon: 'terminal' }
  };
  function boundaryOf(mode, engine) {
    if (engine === 'dsh') return BOUNDARY.native;
    if (engine === 'pi' && mode === 'read-only') {
      const guarantee = M.capabilities && M.capabilities('pi').restrictionGuarantee;
      return { text: guarantee === 'controlled_tools' ? '仅开放受控读取工具；不提供操作系统沙箱'
        : guarantee === 'native_policy' ? '使用引擎报告的只读策略；隔离范围以引擎能力为准' : '只读限制尚未验证；不能仅靠指令保障', icon: 'eye' };
    }
    return BOUNDARY[mode] || BOUNDARY['read-only'];
  }

  /* 推荐模板：添加后成为普通团队（团队 id 与模板 id 相同，用来判断是否已添加） */
  const STARTERS = [
    { id: 'plan-build-review', name: '规划 → 实现 → 审查', desc: '先出方案再动手，最后由另一个智能体独立审查', roles: ['规划', '实现', '审查'] },
    { id: 'build-test-review', name: '实现 → 测试 → 审查', desc: '写完就测，测完再审，适合修缺陷和小功能', roles: ['实现', '测试', '审查'] },
    { id: 'research-plan', name: '调研 → 方案', desc: '先摸清现状再给方案，全程只读', roles: ['调研', '方案'] },
    { id: 'double-review', name: '双人复核', desc: '两个不同的智能体各自独立审查，互相印证', roles: ['审查', '复核'], distinct: true },
    { id: 'build-summary', name: '实现 → 汇总', desc: '做完后按五段式写交付说明，方便你逐项确认', roles: ['实现', '汇总'] },
    // groups 与 roles 一一对应：相邻、同名的几步同时进行（并行小组）
    { id: 'build-parallel-check', name: '实现 → 同时审查和测试 → 汇总', desc: '实现后由两位智能体同时审查和测试，再把两份结论汇总', roles: ['实现', '审查', '测试', '汇总'], groups: [null, '审查和测试', '审查和测试', null] }
  ];

  /* ================= 状态文字 ================= */
  const STEP_WORD = { completed: '已完成', running: '进行中', queued: '排队中', pending: '等待中', paused: '已暂停', failed: '失败', skipped: '已跳过', cancelled: '已取消' };
  const STEP_KIND = { completed: 'done', running: 'live', queued: 'queue', pending: 'todo', paused: 'wait', failed: 'err', skipped: 'skip', cancelled: 'off' };
  const WF_STATUS = {
    running: { key: 'running', label: '运行中', tone: 'run' },
    paused: { key: 'paused', label: '已暂停', tone: 'wait' },
    idle: { key: 'idle', label: '未开始', tone: '' },
    completed: { key: 'done', label: '已完成', tone: 'ok' },
    cancelled: { key: 'cancelled', label: '已取消', tone: '' }
  };
  const wfStatus = (wf) => WF_STATUS[wf && wf.status] || { key: 'idle', label: (wf && wf.status) || '未知', tone: '' };

  /* ================= 小工具 ================= */
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const newTeamId = () => 'team-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const firstLine = (s) => String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
  const pad2 = (n) => String(n).padStart(2, '0');
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* 隐私模式下忽略 */ } };

  function errText(err) {
    if (!err) return '操作失败';
    const msg = String(err.message || '');
    if (err.status === 404 && /^not found$/i.test(msg.trim())) return '当前版本的彗心本机服务暂不支持这个操作，请更新后再试';
    return msg || '操作失败';
  }

  /* ---------- 智能体 ---------- */
  const AGENT_HINT = { codex: '适合实现、改代码和运行命令', claude: '适合审查和通读大量代码', grok: '适合规划、调研和快速分析' };
  const agentOf = (id) => M.agents().find((a) => a.id === id) || null;
  /** 不可用原因；可用（或仍在检测）时返回空串 */
  function agentProblem(id) {
    if (!id) return '还没有选择智能体';
    const a = agentOf(id);
    if (!a) return MH.engineName(id) + ' 没有启用';
    if (a.state === 'missing') return a.name + (id === 'pi' ? ' SDK 未就绪' : ' 未检测到 CLI');
    if (a.state === 'login') return a.name + ' 需要登录';
    return '';
  }
  function usableAgents() {
    const list = M.agents();
    const ok = list.filter((a) => a.state === 'ok');
    return ok.length ? ok : list.filter((a) => a.state === 'unknown');
  }
  function pickAgent(prefer, exclude) {
    const ids = usableAgents().map((a) => a.id).filter((id) => !(exclude || []).includes(id));
    for (const p of prefer || []) if (ids.includes(p)) return p;
    return ids[0] || '';
  }
  function agentDesc(a) {
    const info = MH.ENGINE_INFO[a.id] || {};
    const parts = [info.vendor, AGENT_HINT[a.id]].filter(Boolean);
    parts.push(a.state === 'ok' ? (a.version || '已就绪') : a.note || '');
    return parts.filter(Boolean).join(' · ');
  }

  /* ---------- 模型目录 ---------- */
  const catalogError = (cat) => { const e = cat && cat.error; return !e ? '' : typeof e === 'string' ? e : (e.message || e.code || '读取失败'); };
  function modelName(engine, id) {
    if (!id) return '';
    const m = M.modelInfo(engine, id);
    return (m && (m.name || m.model)) || id;
  }
  /** 当前步骤实际会用到的模型（未指定时取目录里的默认模型），用来列出可选强度 */
  function effectiveModel(engine, id) {
    const cat = M.models[engine];
    if (!cat || !cat.models || !cat.models.length) return null;
    return (id && M.modelInfo(engine, id)) || cat.models.find((m) => m.isDefault) ||
      (cat.currentModel && M.modelInfo(engine, cat.currentModel)) || cat.models[0];
  }
  const EFFORT_DESC = {
    minimal: '几乎不推理，最快', low: '更快，适合明确的小改动', medium: '速度和深度均衡',
    high: '多想一步，适合复杂问题', xhigh: '更深入，耗时和用量明显增加', max: '最深入，耗时和用量最高', ultra: '最深入，耗时和用量最高'
  };
  function reloadModels(engine) {
    if (typeof M.refreshModels === 'function') return M.refreshModels(engine);
    delete M.models[engine];
    return M.loadModels(engine, null, null, { discover: true });
  }

  /* ---------- 工作流 ---------- */
  function stepTask(step) { return step && step.taskId ? M.task(step.taskId) : null; }
  /** 步骤的实际状态：后端步骤状态为准，任务已开始但步骤仍是排队时按进行中显示 */
  function stepStatus(step) {
    const s = (step && step.status) || 'pending';
    if (s === 'queued') {
      const t = stepTask(step);
      if (t && (t.status === 'running' || t.status === 'stopping')) return 'running';
    }
    return s;
  }
  const stepKind = (step) => STEP_KIND[stepStatus(step)] || 'todo';
  /** 拆开「指令 + 用户任务」，这一步特有的部分是指令 */
  function splitText(text) {
    const s = String(text || '');
    const i = s.indexOf('\n\n' + TASK_LABEL + '\n');
    if (i < 0) return { instruction: '', task: s.trim() };
    return { instruction: s.slice(0, i).trim(), task: s.slice(i + TASK_LABEL.length + 3).trim() };
  }
  const stepLine = (step) => { const p = splitText(step && step.text); return firstLine(p.instruction) || firstLine(p.task) || '（没有指令）'; };
  const stepName = (step, i) => (step && step.memberSnapshot && step.memberSnapshot.name) || (step && (step.role || step.title)) || '第 ' + (i + 1) + ' 步';
  /** 这一步的回复：并行小组的成员在自己的子会话里回复（任务的 sessionId 或步骤的 sessionId），其余在团队任务的会话里 */
  function stepSessionId(wf, step) {
    const t = stepTask(step);
    return (t && t.sessionId) || (step && step.sessionId) || (wf && wf.sessionId) || '';
  }
  function stepReply(wf, step) {
    const t = stepTask(step);
    const taskId = t ? t.id : step && step.taskId;
    const s = M.session(stepSessionId(wf, step));
    if (!taskId || !s) return null;
    const ms = s.messages || [];
    return (t && t.responseMessageId && ms.find((m) => m.id === t.responseMessageId)) || ms.find((m) => m.role === 'agent' && m.taskId === taskId) || null;
  }
  /** 正在执行的步骤等待什么；同一步同时有审批和提问时优先显示审批。 */
  function stepWaitDetails(wf, step) {
    const t = stepTask(step);
    if (!t || !(t.status === 'running' || t.status === 'stopping')) return null;
    const s = M.session(stepSessionId(wf, step));
    if (!s) return null;
    const belongs = (x) => !x.message.taskId || x.message.taskId === t.id;
    if (M.pendingApprovals(s).some(belongs)) return { kind: 'approval', label: '等你审批', hint: '允许或拒绝后它会接着工作。', action: '去审批', sessionId: s.id };
    const interaction = (M.pendingInteractions ? M.pendingInteractions(s) : []).find((x) => belongs(x) && x.request.isBlocking !== false);
    if (interaction) return Object.assign({ kind: 'interaction', sessionId: s.id }, M.interactionInfo(interaction.request));
    if (M.pendingUserInputs(s).some((x) => belongs(x) && x.request.isBlocking !== false)) return { kind: 'userInput', label: '等你回答', hint: '回答问题后它会接着工作。', action: '去回答', sessionId: s.id };
    return null;
  }
  const stepAsk = (wf, step) => !!stepWaitDetails(wf, step);
  function groupWaitLabel(wf, group) {
    const waits = group.idx.map((i) => stepWaitDetails(wf, wf.steps[i])).filter(Boolean);
    const wait = waits.find((x) => x.kind === 'approval') || waits.find((x) => x.kind === 'interaction') || waits[0];
    return wait ? wait.label : '等你处理';
  }
  /** 排队原因。后端给出 queueReason 时照它说；旧后端没有这个字段时，只在设置的并发上限和正在执行的任务能说明白时推断，
      推不出来就只写「排队中」，不猜原因。返回 { full 是否知道原因, text 短句, hint 一句说明, href 能点到的那个任务 } */
  function queueInfo(step) {
    const t = stepTask(step);
    if (!t || t.status !== 'queued') return null;
    const r = t.queueReason;
    const eng = t.engine || step.engine;
    const sessionOf = (id) => { const x = id && M.task(id); return x && x.sessionId ? '#/task/' + x.sessionId : ''; };
    const held = typeof M.unconfirmedBlock === 'function' ? M.unconfirmedBlock(r, t.sessionId) : null;
    if (held) return { full: true, text: '排队中（等确认上一轮结束）', hint: held.text, href: '#/task/' + held.sid };
    if (r && r.code === 'session-busy') return { full: true, text: '排队中（等上一轮结束）', hint: '等这个任务里的上一轮结束' };
    if (r && r.code === 'global-limit') return { full: true, text: '排队中（同时执行已满）', hint: '同时执行已满' + (r.limit ? '（' + r.limit + ' 个）' : '') + '，有空位后自动开始' };
    if (r && r.code === 'engine-limit') return { full: true, text: '排队中（同时执行已满）', hint: MH.engineName(r.engine || eng) + ' 同时执行已满' + (r.limit ? '（' + r.limit + ' 个）' : '') + '，有空位后自动开始' };
    if (r && r.code === 'project-write') return { full: true, text: '排队中（等改文件的任务）', hint: '等同一项目里正在改文件的任务结束', href: sessionOf(r.blockingTaskId) };
    if (r && r.code) return { full: false, text: '排队中', hint: '等前面的任务结束后开始' };
    // 旧后端：按设置和正在执行的任务推断（同一个任务里有一轮正在执行时，是在等它，而不是并发已满）
    const set = M.settings || {};
    const capAll = Math.max(1, Number(set.maxConcurrentTasks) || 1);
    const capEng = Math.max(1, Number(set.maxConcurrentPerEngine) || 1);
    const act = M.activeTasks();
    if (act.some((x) => x.sessionId === t.sessionId)) return { full: true, text: '排队中（等上一轮结束）', hint: '等这个任务里的上一轮结束' };
    if (act.length >= capAll) return { full: true, text: '排队中（同时执行已满）', hint: '同时执行已满（' + capAll + ' 个），有空位后自动开始' };
    if (eng && act.filter((x) => x.engine === eng).length >= capEng) {
      return { full: true, text: '排队中（同时执行已满）', hint: MH.engineName(eng) + ' 同时执行已满（' + capEng + ' 个），有空位后自动开始' };
    }
    return { full: false, text: '排队中', hint: '等前面的任务结束后开始' };
  }
  /** 后端记下的并行小组运行（新后端才有 parallelRuns、activeGroupId、pendingParallelResult；没有时返回 null，按步骤状态推断） */
  function parallelRunOf(wf, g) {
    const runs = wf && Array.isArray(wf.parallelRuns) ? wf.parallelRuns : [];
    if (!runs.length || !g) return null;
    const ids = g.idx.map((i) => wf.steps[i] && wf.steps[i].id).filter(Boolean);
    // 同一个小组可能运行过几次（例如改过成员），取最后一次
    for (let j = runs.length - 1; j >= 0; j--) {
      const r = runs[j];
      if (r && Array.isArray(r.stepIds) && r.stepIds.some((id) => ids.includes(id))) return r;
    }
    return null;
  }
  const groupIsActive = (wf, g) => { const r = parallelRunOf(wf, g); return !!(r && wf.activeGroupId && r.id === wf.activeGroupId); };
  const groupIsPending = (wf, g) => { const r = parallelRunOf(wf, g); return !!(r && wf.pendingParallelResult && r.id === wf.pendingParallelResult); };

  /* ================= 并行小组：相邻、group 相同的几步同时执行，都完成后结果一起交给下一步 ================= */
  /** 把步骤切成段：单独一步，或一个小组。key(s) 默认取 group 名（和后端一致：相邻且同名才是同一组）；
      编辑器传入自己的组标识，改名时不会把组拆散。isGroup 只在至少两位成员时为真 */
  function segmentsOf(steps, key) {
    const k = key || ((s) => (s && s.group) || '');
    const out = [];
    (steps || []).forEach((s, i) => {
      const g = k(s), last = out[out.length - 1];
      if (g && last && last.key === g) { last.end = i; last.idx.push(i); }
      else out.push({ key: g, name: g ? String((s && s.group) || '').trim() : '', start: i, end: i, idx: [i] });
    });
    out.forEach((x) => { x.isGroup = !!x.key && x.idx.length > 1; });
    return out;
  }
  const segAt = (steps, i, key) => segmentsOf(steps, key).find((g) => i >= g.start && i <= g.end) || null;
  /** 整组的状态：有人在等审批 > 有人在跑 > 排队 > 失败 > 暂停 > 全部完成；成员各自的状态另外显示 */
  function groupKind(kinds) {
    for (const k of ['ask', 'live', 'queue', 'err', 'wait']) if (kinds.includes(k)) return k;
    if (kinds.length && kinds.every((k) => k === 'done' || k === 'skip')) return kinds.includes('done') ? 'done' : 'skip';
    if (kinds.length && kinds.every((k) => k === 'off' || k === 'skip' || k === 'done')) return 'off';
    return 'todo';
  }
  const GROUP_WORD = { ask: '等你处理', live: '同时进行中', queue: '排队中', err: '有成员失败', wait: '已暂停', done: '已完成', skip: '已跳过', off: '已取消', todo: '等待中' };
  function stepDuration(step) {
    const t = stepTask(step);
    if (!t || !t.startedAt) return null;
    const end = t.finishedAt ? new Date(t.finishedAt).getTime() : (t.status === 'running' || t.status === 'stopping' ? Date.now() : null);
    return end ? Math.max(0, end - new Date(t.startedAt).getTime()) : null;
  }
  const doneCount = (wf) => wf.steps.filter((x) => x.status === 'completed').length;
  const finished = (s) => s && (s.status === 'completed' || s.status === 'skipped');
  /** 当前要关注的步骤：运行中就是后端的 currentStep；停下来时，如果 currentStep 指向已完成或已跳过的步骤
      （例如完成后又追加了步骤），改指向接下来真正要执行的那一步 */
  function curIndex(wf) {
    const n = wf.steps.length;
    const at = Math.max(0, Math.min(wf.currentStep || 0, n - 1));
    if (wf.status === 'running' || wf.status === 'completed' || !finished(wf.steps[at])) return at;
    for (let i = at + 1; i < n; i++) if (!finished(wf.steps[i])) return i;
    for (let i = 0; i < at; i++) if (!finished(wf.steps[i])) return i;
    return at;
  }
  /** 放在整次运行里看的状态：团队暂停时，停在的那一步（还没开始）显示为「已暂停」，停在小组上时整组都算；
      正在执行但停在审批上的显示为「等你审批」 */
  function kindIn(wf, step, i) {
    const k = stepKind(step);
    if (k === 'live' && stepAsk(wf, step)) return 'ask';
    if (k !== 'todo' || !wf || wf.status !== 'paused') return k;
    const at = curIndex(wf);
    if (i === at) return 'wait';
    const g = segAt(wf.steps, at);
    return g && g.isGroup && i >= g.start && i <= g.end ? 'wait' : k;
  }
  function wordIn(wf, step, i) {
    const k = kindIn(wf, step, i);
    if (k === 'ask') return stepWaitDetails(wf, step).label;
    if (k === 'wait') return STEP_WORD.paused;
    return STEP_WORD[stepStatus(step)] || stepStatus(step);
  }
  const teamOfWf = (wf) => (wf && wf.teamId ? M.teams().find((t) => t.id === wf.teamId) : null);
  const wfTitle = (wf) => { const s = wf && M.session(wf.sessionId); return (s && s.title) || (wf && (wf.goal ? firstLine(wf.goal).slice(0, 40) : wf.name)) || '团队任务'; };
  /** 一次运行的状态胶囊：图标形状和文字一起区分（转圈、时钟、暂停、叹号、对勾），不只靠颜色 */
  function runPill(wf) {
    const at = curIndex(wf), st = stepStatus(wf.steps[at]);
    const p = (tone, icon, label) => '<span class="pill tm-pill' + (tone ? ' pill-' + tone : '') + '">' + icon + esc(label) + '</span>';
    if (wf.status === 'running') {
      const g = segAt(wf.steps, at) || { idx: [at] };
      const kinds = g.idx.map((i) => kindIn(wf, wf.steps[i], i));
      if (kinds.includes('ask')) return p('wait', MH.icon('shield'), groupWaitLabel(wf, g));
      if (!kinds.includes('live') && (st === 'queued' || kinds.includes('queue'))) return p('', MH.icon('clock'), '排队中');
      return p('run', '<span class="spinner" aria-hidden="true"></span>', '运行中');
    }
    if (wf.status === 'paused') return st === 'failed' ? p('err', MH.icon('alert-circle'), '失败，已暂停') : p('wait', MH.icon('pause'), '已暂停');
    if (wf.status === 'completed') return p('ok', MH.icon('check'), '已完成');
    if (wf.status === 'cancelled') return p('', MH.icon('x'), '已取消');
    return p('', MH.icon('circle-dashed'), '未开始');
  }
  /** 「今天 08:50」「昨天 08:50」「10月12日 08:50」，跨年时带年份 */
  function whenText(iso) {
    const t = iso ? new Date(iso) : null;
    if (!t || !isFinite(t.getTime())) return '';
    const now = new Date(), hm = MH.clockTime(iso);
    if (t.toDateString() === now.toDateString()) return '今天 ' + hm;
    if (t.toDateString() === new Date(now.getTime() - 864e5).toDateString()) return '昨天 ' + hm;
    return (t.getFullYear() !== now.getFullYear() ? t.getFullYear() + '年' : '') + (t.getMonth() + 1) + '月' + t.getDate() + '日 ' + hm;
  }

  /* ================= 动效：苹果式弹簧（tokens.css 的 --spring-*）；减少动态效果时只做淡入淡出 ================= */
  function reducedMotion() {
    const m = document.documentElement.dataset.motion;
    if (m === 'reduced') return true;
    if (m === 'full') return false;
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }
  function spring(name) {
    const s = getComputedStyle(document.documentElement);
    return { easing: s.getPropertyValue('--spring-' + name).trim() || 'cubic-bezier(.22, 1, .36, 1)', duration: parseFloat(s.getPropertyValue('--dur-' + name)) || 420 };
  }
  /** frames 是关键帧；name 选弹簧（smooth 展开、snappy 位移和列表、bouncy 小元素）。减少动态效果时只保留透明度 */
  function play(el, frames, name, opts) {
    if (!el || !el.animate) return null;
    try {
      if (reducedMotion()) {
        const fade = frames.map((f) => ({ opacity: f.opacity != null ? f.opacity : 1 }));
        return fade.some((f) => f.opacity !== 1) ? el.animate(fade, { duration: 160, easing: 'ease-out' }) : null;
      }
      return el.animate(frames, Object.assign(spring(name || 'snappy'), opts || {}));
    } catch (e) { return null; }
  }
  /** 改动前后对比位置（FLIP）：挪动的条目滑到新位置，新出现的条目淡入 */
  function flip(host, selector, keyAttr, mutate) {
    const before = new Map();
    if (host) MH.$$(selector, host).forEach((el) => { const r = el.getBoundingClientRect(); before.set(el.getAttribute(keyAttr), { x: r.left, y: r.top }); });
    const result = mutate();
    if (!host || !before.size || document.hidden) return result;
    MH.$$(selector, host).forEach((el) => {
      const was = before.get(el.getAttribute(keyAttr));
      if (!was) { play(el, [{ opacity: 0, transform: 'translateY(-6px) scale(.98)' }, { opacity: 1, transform: 'none' }], 'snappy'); return; }
      const r = el.getBoundingClientRect();
      const dx = was.x - r.left, dy = was.y - r.top;
      if ((Math.abs(dx) > 1 || Math.abs(dy) > 1) && !reducedMotion()) play(el, [{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }], 'snappy');
    });
    return result;
  }
  /** 删除前淡出：退场要快，不用弹簧 */
  function leave(el) {
    const a = el && play(el, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.97)' }], 'smooth', { duration: 170, easing: 'cubic-bezier(.4, 0, 1, 1)' });
    return a ? a.finished.catch(() => {}) : Promise.resolve();
  }
  /** 展开、收起：先量旧高度，做改动，再用弹簧从旧高度过渡到新高度（减少动态效果时直接到位） */
  function resize(el, mutate) {
    const h0 = el ? el.getBoundingClientRect().height : 0;
    mutate();
    if (!el || !el.isConnected || document.hidden || reducedMotion()) return;
    const h1 = el.getBoundingClientRect().height;
    if (Math.abs(h1 - h0) < 1) return;
    const prev = el.style.overflow;
    el.style.overflow = 'hidden';
    const a = play(el, [{ height: h0 + 'px' }, { height: h1 + 'px' }], 'smooth');
    const done = () => { el.style.overflow = prev; };
    if (a) a.finished.then(done, done); else done();
  }

  /* ================= 流水线：图块 + 细连线 + 角色名 ================= */
  /* 状态写在图块右下角的徽标上（形状各不相同，不只靠颜色）；未开始、跳过、取消只把图块调淡 */
  const BADGE_OF = { done: 'ok', live: 'run', queue: 'queue', wait: 'pause', err: 'err', ask: 'wait' };
  /* 记住每个图块上一次的状态：只有状态真的变了徽标才弹出来（图块换成新元素），弹出后 0.9 秒内不打断，
     之后标成 is-calm，局部重绘不会让它反复跳动；第一次出现时不弹 */
  const seenKind = new Map();
  function agentTile(engine, size, kind, key, label) {
    let calm = true;
    if (key) {
      const prev = seenKind.get(key), now = Date.now();
      if (!prev || prev.kind !== kind) { seenKind.set(key, { kind, at: prev ? now : 0 }); calm = !prev; }
      else calm = now - prev.at > 900;
    }
    const badge = BADGE_OF[kind] || '';
    const html = MH.badgedTile ? MH.badgedTile(engine || 'mh', size, badge, badge ? label : '') : MH.tile(engine || 'mh', size);
    const dim = kind === 'todo' || kind === 'skip' || kind === 'off';
    return '<span class="tm-tile' + (calm ? ' is-calm' : '') + (dim ? ' is-dim' : '') + '" data-k="' + esc((engine || 'mh') + ':' + (kind || 'none')) + '">' + html + '</span>';
  }
  /** 并行小组的图块：分叉符号，状态徽标和智能体图块一样（只在状态变化时弹出） */
  function groupTile(size, kind, key, label) {
    let calm = true;
    if (key) {
      const prev = seenKind.get(key), now = Date.now();
      if (!prev || prev.kind !== kind) { seenKind.set(key, { kind, at: prev ? now : 0 }); calm = !prev; }
      else calm = now - prev.at > 900;
    }
    const badge = BADGE_OF[kind] || '';
    const dim = kind === 'todo' || kind === 'skip' || kind === 'off';
    return '<span class="tm-tile' + (calm ? ' is-calm' : '') + (dim ? ' is-dim' : '') + '" data-k="' + esc('grp:' + (kind || 'none')) + '">' +
      '<span class="tile-wrap"><span class="tile tile-' + size + ' tm-gtile" role="img" aria-label="同时进行的小组">' + MH.icon('split') + '</span>' +
      (badge ? '<span class="tile-badge is-' + badge + '" role="img" aria-label="' + esc(label || '') + '">' + (badge === 'run' ? '' : MH.statusGlyph(badge)) + '</span>' : '') + '</span></span>';
  }
  /* 小组成员的图块比单独一步小一号，排成一列：按链条图块大小取 [成员图块, 成员行距] */
  const MEMBER_GEO = { 48: [40, 12], 44: [36, 10], 40: [28, 6], 36: [28, 6], 32: [24, 6], 28: [20, 4], 24: [16, 4] };
  const memberGeo = (size) => MEMBER_GEO[size] || [Math.max(16, Math.round(size * 0.7)), Math.max(4, Math.round(size / 7))];
  /**
   * steps: [{engine, role, group}]；o.size 图块大小，o.max 最多显示几段（小组算一段），o.kind(step,i) 状态，o.word(step,i) 状态文字，
   * o.warn 标出不可用的智能体，o.labels 是否显示角色名，o.sub(step,i) 角色名下面的第二行（例如智能体名），
   * o.nav 动作名：每个成员变成可点的按钮（data-action=o.nav，data-index=序号），o.current 当前步骤的序号，
   * o.key 用来记住状态（只有状态变化时徽标才弹出），o.groupKey(step) 认组用的标识（默认 group 名），
   * o.memberHref(step,i) 小组成员点开去哪里（例如它的子会话），o.caption 在小组下面写组名。
   * 并行小组画成一列成员：左边分叉、右边汇合。连线由相邻两个节点各画一半，所以宽度不同的小组也能接上；
   * 完成的一段带绿色，通往正在工作的成员的一段有流动的光。
   */
  function pipeHtml(steps, o) {
    o = o || {};
    const size = o.size || 28;
    const labels = o.labels !== false;
    const segs = segmentsOf(steps, o.groupKey);
    const max = o.max || segs.length;
    const shown = segs.length > max ? segs.slice(0, max - 1) : segs;
    const restFrom = shown.length < segs.length ? shown[shown.length - 1].end + 1 : steps.length;
    const rest = steps.length - restFrom;
    const kinds = steps.map((s, i) => (o.kind ? o.kind(s, i) : ''));
    const sk = shown.map((g) => (g.isGroup ? groupKind(g.idx.map((i) => kinds[i])) : kinds[g.start]));
    const [mt, mg] = memberGeo(size);
    const grows = shown.filter((g) => g.isGroup).map((g) => g.idx.length);
    const axis = grows.length ? Math.max(size / 2, (Math.max(...grows) * mt + (Math.max(...grows) - 1) * mg) / 2) : size / 2;
    const total = shown.length + (rest > 0 ? 1 : 0);
    // 一段连线的状态：通往正在工作的成员是 flow，从完成的成员出来是 done
    const link = (a, b) => (b === 'live' || b === 'ask' ? 'flow' : a === 'done' ? 'done' : '');
    const linksOf = (j) => {
      const prev = j > 0 ? link(sk[j - 1], sk[j]) : null;
      const next = j < total - 1 ? link(sk[j], j + 1 < shown.length ? sk[j + 1] : '') : null;
      return (prev != null ? ' has-in' + (prev ? ' in-' + prev : '') : '') + (next != null ? ' has-out' + (next ? ' out-' + next : '') : '');
    };
    const tipOf = (s, i, word, warn) => ['第 ' + (i + 1) + ' 步', s.role || s.title || MH.engineName(s.engine), MH.engineName(s.engine), word, warn].filter(Boolean).join(' · ');
    const one = (i, links) => {
      const s = steps[i], kind = kinds[i];
      const warn = o.warn ? agentProblem(s.engine) : '';
      const role = s.role || s.title || MH.engineName(s.engine);
      const word = kind && o.word ? o.word(s, i) : '';
      const sub = labels && o.sub ? o.sub(s, i) : '';
      const tip = tipOf(s, i, word, warn);
      const cls = 'tm-node' + (kind ? ' is-' + kind : '') + (warn ? ' is-warn' : '') + (o.current === i ? ' is-current' : '') + links;
      const inner = '<span class="tm-node-tile">' + agentTile(s.engine, size, warn && !kind ? 'err' : kind, o.key ? o.key + ':' + (s.id || i) : '', word || warn) + '</span>' +
        (labels ? '<span class="tm-node-role">' + esc(role) + '</span>' + (sub ? '<span class="tm-node-sub">' + esc(sub) + '</span>' : '') : '');
      if (o.nav) {
        return '<li class="' + cls + '"><button class="tm-node-btn" type="button" data-action="' + o.nav + '" data-index="' + i + '" data-tip="' + esc(tip) + '" aria-label="' + esc(tip + '，跳到这一步') + '">' + inner + '</button></li>';
      }
      return '<li class="' + cls + '" data-tip="' + esc(tip) + '">' + inner + '</li>';
    };
    const group = (g, j, links) => {
      const active = g.idx.some((i) => kinds[i] === 'live' || kinds[i] === 'queue' || kinds[i] === 'ask');
      const cur = o.current != null && o.current >= g.start && o.current <= g.end;
      const n = g.idx.length;
      const members = g.idx.map((i, j) => {
        const s = steps[i], k = kinds[i];
        // 分叉线从中轴画到这一行：在中轴上方、下方还是正好在中轴上，离中轴几行
        const d = (n - 1) / 2 - j, side = d > 0 ? ' is-up' : d < 0 ? ' is-down' : ' is-mid';
        const warn = o.warn ? agentProblem(s.engine) : '';
        const role = s.role || s.title || MH.engineName(s.engine);
        const word = k && o.word ? o.word(s, i) : '';
        const sub = labels && o.sub ? o.sub(s, i) : '';
        const tip = tipOf(s, i, word, warn);
        const inner = '<span class="tm-gm-tile">' + agentTile(s.engine, mt, warn && !k ? 'err' : k, o.key ? o.key + ':' + (s.id || i) : '', word || warn) + '</span>' +
          (labels ? '<span class="tm-gm-text"><span class="tm-gm-role">' + esc(role) + '</span>' + (sub ? '<span class="tm-gm-sub">' + esc(sub) + '</span>' : '') + '</span>' : '');
        const href = o.memberHref ? o.memberHref(s, i) : '';
        let body;
        if (href) body = '<a class="tm-gm-btn" href="' + esc(href) + '" data-tip="' + esc(tip + ' · 打开这位成员的对话') + '" aria-label="' + esc(tip + '，打开这位成员的对话') + '">' + inner + '</a>';
        else if (o.nav) body = '<button class="tm-gm-btn" type="button" data-action="' + o.nav + '" data-index="' + i + '" data-tip="' + esc(tip) + '" aria-label="' + esc(tip + '，跳到这一步') + '">' + inner + '</button>';
        else body = '<span class="tm-gm-btn" data-tip="' + esc(tip) + '">' + inner + '</span>';
        return '<li class="tm-gm' + side + (k ? ' is-' + k : '') + (warn ? ' is-warn' : '') + (o.current === i ? ' is-current' : '') + '" style="--d:' + Math.abs(d) + '">' + body + '</li>';
      }).join('');
      const label = '同时进行' + (g.name ? '「' + g.name + '」' : '') + '：' + g.idx.map((i) => (steps[i].role ? steps[i].role + ' ' : '') + MH.engineName(steps[i].engine)).join('、');
      return '<li class="tm-node tm-gnode' + (sk[j] ? ' is-' + sk[j] : '') + (active ? ' is-active' : '') + (cur ? ' is-current' : '') + links + '" style="--n:' + g.idx.length + '">' +
        '<ul class="tm-gm-list" aria-label="' + esc(label) + '">' + members + '</ul>' +
        (o.caption && labels ? '<span class="tm-gnode-cap">' + MH.icon('split') + '<span>' + esc(g.name || '同时进行') + '</span></span>' : '') + '</li>';
    };
    const nodes = shown.map((g, j) => (g.isGroup ? group(g, j, linksOf(j)) : one(g.start, linksOf(j)))).join('');
    const more = rest > 0 ? '<li class="tm-node is-more' + linksOf(shown.length) + '" data-tip="' + esc('还有 ' + rest + ' 步：' + steps.slice(restFrom).map((s) => s.role || MH.engineName(s.engine)).join('、')) + '">' +
      '<span class="tm-node-tile"><span class="tm-more">+' + rest + '</span></span>' + (labels ? '<span class="tm-node-role">更多</span>' : '') + '</li>' : '';
    const order = segs.map((g) => (g.isGroup ? '同时：' + g.idx.map((i) => (steps[i].role ? steps[i].role + ' ' : '') + MH.engineName(steps[i].engine)).join('、') : (steps[g.start].role ? steps[g.start].role + ' ' : '') + MH.engineName(steps[g.start].engine))).join('，');
    return '<ol class="tm-pipe' + (labels ? '' : ' is-bare') + (size >= 36 ? ' is-lg' : '') + (grows.length ? ' has-grp' : '') + '" style="--tile:' + size + 'px' +
      (grows.length ? ';--mt:' + mt + 'px;--mg:' + mg + 'px;--axis:' + axis + 'px' : '') + '" aria-label="' + esc('成员顺序：' + order) + '">' + nodes + more + '</ol>';
  }

  /* ================= 局部刷新：只在内容变化时改 DOM，并尽量保住焦点 ================= */
  function focusKey(el) {
    if (!el || !el.dataset) return '';
    return [el.dataset.action || el.dataset.field || '', el.dataset.id || '', el.dataset.index || '', el.dataset.op || '', el.dataset.key || ''].join('|');
  }
  /* ---------- 局部更新用的小型 DOM 合并：没变的节点原样保留（转圈不重来、焦点和滚动位置不丢）；
     带 data-k / data-flip / data-key 的子元素按 key 对应，其余按顺序对应 ---------- */
  const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute('data-k') || n.getAttribute('data-flip') || n.getAttribute('data-key') : null);
  const sameNode = (a, b) => a.nodeType === b.nodeType && (a.nodeType !== 1 || (a.tagName === b.tagName && keyOf(a) === keyOf(b)));
  function syncAttrs(a, b) {
    Array.from(a.attributes).forEach((x) => { if (!b.hasAttribute(x.name)) a.removeAttribute(x.name); });
    Array.from(b.attributes).forEach((x) => { if (a.getAttribute(x.name) !== x.value) a.setAttribute(x.name, x.value); });
  }
  function morphNode(a, b, added) {
    if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
    syncAttrs(a, b);
    if (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') {
      // 正在输入的框不动；其余的把值同步成新内容
      const v = a.tagName === 'TEXTAREA' ? b.textContent : (b.getAttribute('value') || '');
      if (document.activeElement !== a && a.value !== v) a.value = v;
      return;
    }
    morphChildren(a, b, added);
  }
  function morphChildren(a, b, added) {
    const had = a.childNodes.length > 0;
    const byKey = new Map();
    Array.from(a.childNodes).forEach((n) => { const k = keyOf(n); if (k != null) byKey.set(k, n); });
    const used = new Set();
    let cursor = a.firstChild;
    Array.from(b.childNodes).forEach((nb) => {
      const k = keyOf(nb);
      let match = null;
      if (k != null) { const m = byKey.get(k); if (m && sameNode(m, nb)) { match = m; byKey.delete(k); } }
      else if (cursor && keyOf(cursor) == null && sameNode(cursor, nb)) match = cursor;
      if (match) {
        if (match === cursor) cursor = cursor.nextSibling; else a.insertBefore(match, cursor);
        morphNode(match, nb, added);
        used.add(match);
      } else {
        a.insertBefore(nb, cursor);
        used.add(nb);
        if (had && nb.nodeType === 1) added.push(nb);
      }
    });
    Array.from(a.childNodes).forEach((n) => { if (!used.has(n)) a.removeChild(n); });
  }
  /**
   * 把区块更新成 html；内容没变就什么也不做。o.enter(el) 会对「原本已有内容的列表里新加入的元素」调用一次，用来做入场动效。
   * 有菜单挂在区块里时先记下，菜单关掉后再补上。
   */
  function patch(el, html, o) {
    if (!el || el._tmHtml === html) return false;
    const menuAnchor = MH.menu.isOpen() && MH.menu.anchor();
    if (menuAnchor && menuAnchor.nodeType === 1 && el.contains(menuAnchor)) { el._tmDefer = html; el._tmDeferOpts = o; return false; }
    const ae = document.activeElement;
    const key = ae && el.contains(ae) ? focusKey(ae) : '';
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const added = [];
    morphChildren(el, tpl.content, added);
    el._tmHtml = html;
    el._tmDefer = null;
    // 焦点所在的元素被换掉时，找回对应的新元素
    if (key && !el.contains(document.activeElement)) {
      const again = MH.$$('[data-action], [data-field]', el).find((x) => focusKey(x) === key);
      if (again) again.focus({ preventScroll: true });
    }
    if (o && o.enter && !document.hidden) added.forEach((n) => o.enter(n));
    return true;
  }
  /* 菜单关掉后补上被推迟的刷新 */
  function flushDeferred(root) {
    if (!root) return;
    MH.$$('[data-region]', root).forEach((el) => { if (el._tmDefer != null && !(MH.menu.isOpen() && el.contains(MH.menu.anchor()))) patch(el, el._tmDefer, el._tmDeferOpts); });
  }

  /* 本文件后面几段共用的内部工具（不是公共接口） */
  MH._teams = {
    currentSpace, spaceMember, effectiveSpaceStep, memberOptions,
    ROLES, EXTRA_ROLES, STARTERS, BOUNDARY, STEP_WORD, MAX_TEAMS, MAX_STEPS, LIM, TASK_LABEL,
    roleInfo, isPresetText, reviewLoopEligible, boundaryOf, sourceOf, sourceLabel, stepModeProblem, modeOptions, normalizeMode, stepSourceProblem, teamSourceProblem, sourceBinding, workflowStepBinding, selectStepSource, clone, newTeamId, firstLine, pad2, lsGet, lsSet, errText,
    agentOf, agentProblem, usableAgents, pickAgent, agentDesc, catalogError, modelName, effectiveModel, EFFORT_DESC, reloadModels,
    stepTask, stepStatus, stepKind, splitText, stepLine, stepName, stepReply, stepSessionId, stepAsk, stepWaitDetails, groupWaitLabel, queueInfo, stepDuration, doneCount, curIndex, kindIn, wordIn, teamOfWf, wfTitle, wfStatus, runPill, whenText,
    segmentsOf, segAt, groupKind, GROUP_WORD, parallelRunOf, groupIsActive, groupIsPending,
    pipeHtml, agentTile, groupTile, patch, flushDeferred, reducedMotion, play, flip, leave, resize
  };
})();

/* ---------- 团队读写 · 列表页 ---------- */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const T = MH._teams;

  /* ================= 区块：render 时记下 HTML，mount 时登记，之后只在变化时重写 ================= */
  const seed = {};
  T.region = function (name, html, tag, attrs) {
    seed[name] = html;
    const t = tag || 'div';
    return '<' + t + ' data-region="' + name + '"' + (attrs ? ' ' + attrs : '') + '>' + html + '</' + t + '>';
  };
  T.seedRegions = function (root) {
    MH.$$('[data-region]', root).forEach((el) => { if (seed[el.dataset.region] != null) el._tmHtml = seed[el.dataset.region]; });
  };
  T.R = (root, name) => (root ? root.querySelector('[data-region="' + name + '"]') : null);

  /* ================= 团队读写：整表写回 settings.teams ================= */
  function cleanStep(s) {
    const out = {
      engine: String(s.engine || '').trim(),
      memberId: s.memberId || null,
      ...(s.memberId && s.memberSpaceId ? { memberSpaceId: s.memberSpaceId } : {}),
      ...(s.requirements ? { requirements: T.clone(s.requirements) } : {}),
      role: String(s.role || '').trim().slice(0, T.LIM.role),
      model: s.model || null,
      effort: s.effort || null,
      executionMode: s.engine === 'dsh' ? 'native' : s.executionMode === 'read-only' && (s.memberId || s.spaceId || s.memberSnapshot && s.memberSnapshot.spaceId) ? 'read-only' : s.executionMode === 'full' ? 'full' : 'project',
      instruction: String(s.instruction || '').replace(/\r\n/g, '\n').slice(0, T.LIM.instruction)
    };
    // 并行小组的组名：相邻、同名的几步同时执行（和后端一样去掉首尾空白、最多 48 字）；不在小组里的步骤不写这个字段
    const group = String(s.group || '').trim().slice(0, T.LIM.group);
    if (group) out.group = group;
    if (s.engine === 'pi') Object.assign(out, T.sourceBinding(s));
    return out;
  }
  function cleanTeam(t) {
    return {
      id: t.id,
      name: String(t.name || '').trim().slice(0, T.LIM.name),
      desc: String(t.desc || '').trim().slice(0, T.LIM.desc),
      steps: (t.steps || []).slice(0, T.MAX_STEPS).map(cleanStep)
    };
  }
  async function writeTeams(list) { await M.patchSettings({ teams: list.map(cleanTeam) }); return M.teams(); }
  let teamWrites = Promise.resolve();
  function changeTeams(change) {
    const pending = teamWrites.then(() => writeTeams(change(M.teams().map(T.clone))));
    teamWrites = pending.catch(() => {});
    return pending;
  }
  /** 写入一个团队：已存在就替换，否则插在 afterId 之后（或末尾）。每次都以服务器上最新的整表为底，不覆盖别处的修改 */
  function upsertTeam(team, afterId) {
    const copy = T.clone(team);
    return changeTeams((list) => {
      const i = list.findIndex((x) => x.id === copy.id);
      if (i >= 0) list[i] = copy;
      else {
        if (list.length >= T.MAX_TEAMS) throw new Error('最多只能有 ' + T.MAX_TEAMS + ' 个团队，先删除不用的团队');
        const j = afterId ? list.findIndex((x) => x.id === afterId) : -1;
        if (j >= 0) list.splice(j + 1, 0, copy); else list.push(copy);
      }
      return list;
    });
  }
  const removeTeam = (id) => changeTeams((list) => list.filter((x) => x.id !== id));

  function newStep(role, exclude) {
    const r = T.roleInfo(role);
    const engine = T.pickAgent(r ? r.prefer : ['codex', 'claude', 'grok'], exclude) || T.pickAgent(r ? r.prefer : []);
    return { engine, role: role || '', model: null, effort: null, executionMode: T.normalizeMode(engine, r ? r.mode : 'project'), instruction: r ? r.instruction : '' };
  }
  function blankTeam() {
    const a = newStep('实现');
    const b = newStep('审查', [a.engine]);
    return { id: T.newTeamId(), name: '新团队', desc: '', steps: [a, b] };
  }
  function copyOf(team) {
    const c = T.clone(team);
    c.id = T.newTeamId();
    c.name = String(team.name || '团队').slice(0, T.LIM.name - 3) + ' 副本';
    return c;
  }
  function noAgentToast() {
    MH.toast('还没有可用的智能体，先在设置里安装或登录一个', { action: { label: '去设置', run: () => MH.go('#/settings/agents') } });
  }
  /** 新建或复制后保存；返回是否成功 */
  async function createTeam(team, afterId) {
    if (M.teams().length >= T.MAX_TEAMS) { MH.toast('最多只能有 ' + T.MAX_TEAMS + ' 个团队，先删除不用的团队'); return false; }
    if (!team.steps.some((s) => s.engine)) { noAgentToast(); return false; }
    try { await upsertTeam(team, afterId); }
    catch (err) { MH.toast(T.errText(err)); return false; }
    if (!M.teams().some((x) => x.id === team.id)) { MH.toast('没有保存成功：团队至少需要一个成员'); return false; }
    return true;
  }
  /** 删除团队：o.before 在真正删除前调用（可等待），o.after 删除成功后调用，o.onError 删除失败时调用 */
  function confirmDelete(team, o) {
    o = o || {};
    const used = (M.schedules || []).filter((s) => s.target && s.target.type === 'team' && s.target.teamId === team.id);
    MH.confirm({
      title: '删除团队「' + team.name + '」？',
      desc: '只删除这个团队模板，已经运行过的任务和记录不受影响。' + (used.length ? '有 ' + used.length + ' 个定时任务在用这个团队，删除后它们到时会运行失败。' : ''),
      ok: '删除', danger: true,
      onOk: async () => {
        try {
          if (o.before) await o.before();
          await removeTeam(team.id);
          MH.toast('已删除团队「' + team.name + '」', { icon: 'check-circle' });
          if (o.after) o.after();
        } catch (err) {
          if (o.onError) o.onError(err);
          MH.toast(T.errText(err));
        }
      }
    });
  }
  async function startWith(id) {
    const original = M.teams().find((t) => t.id === id), space = T.currentSpace();
    if (original && original.steps.some(step => step.memberId && !T.spaceMember(step, space))) { MH.toast('步骤绑定的成员不在当前空间，请重新选择'); return; }
    const team = original && { ...original, steps: original.steps.map(step => T.effectiveSpaceStep(step, space)) };
    if (team && team.steps.some((s) => s.engine === 'pi')) {
      try { await M.loadModelSources(); } catch (e) { MH.toast('无法读取模型来源，请重试后再开始'); return; }
      const problem = T.teamSourceProblem(team);
      if (problem) { MH.toast(problem); return; }
    }
    MH.state.compose.target = { kind: 'team', id };
    MH.save();
    MH.actions['new-task']();
  }
  T.openReviewLoop = function (team) {
    const space = T.currentSpace();
    if (team.steps.some(step => step.memberId && !T.spaceMember(step, space))) { MH.toast('步骤绑定的成员不在当前空间，请重新选择'); return; }
    team = { ...team, steps: team.steps.map(step => T.effectiveSpaceStep(step, space)) };
    if (!T.reviewLoopEligible(team)) { MH.toast('自动审查接力需要两位顺序成员和只读审查能力；Pi 可以使用两个独立成员会话。'); return; }
    const projects = space ? (space.folders || []).map(path => ({ path, label: M.projectLabel(path) })) : M.projects || [];
    if (!projects.length) { MH.toast('请先添加一个项目，再开始自动审查接力。'); return; }
    const frozen = T.clone(team);
    MH.modal({ title: '自动审查接力', width: 600, className: 'tm-modal',
      desc: MH.engineName(frozen.steps[0].engine) + ' 实现 → ' + MH.engineName(frozen.steps[1].engine) + ' 审查。审查轮固定使用只读；普通请求批准任务不视为只读。发现问题时回到原实现会话修正，再次审查。',
      body: '<div class="tm-edit"><label for="tm-loop-project">项目</label><select class="select" id="tm-loop-project">' + projects.map((p) => '<option value="' + esc(p.path) + '">' + esc(p.label || M.projectLabel(p.path)) + '</option>').join('') + '</select>' +
        '<label for="tm-loop-goal">交给团队的任务</label><textarea class="textarea" id="tm-loop-goal" rows="5" maxlength="4000" placeholder="描述目标、改动范围和验收标准"></textarea>' +
        '<label for="tm-loop-rounds">最多审查几轮</label><select class="select" id="tm-loop-rounds">' + [1,2,3,4,5].map((n) => '<option value="' + n + '"' + (n===2?' selected':'') + '>' + n + ' 轮' + (n===1?'（不自动返修）':'') + '</option>').join('') + '</select>' +
        '<p class="tm-edit-hint">轮数包含首次审查。达到上限、审查结论无法识别或执行失败时会暂停，请你决定如何继续。</p></div><p class="field-error" role="alert" hidden></p>',
      foot: '<button class="btn btn-secondary" data-close>取消</button><button class="btn btn-primary" data-loop-create>创建并开始</button>',
      onMount(dlg, close) {
        const project = dlg.querySelector('#tm-loop-project'), goal = dlg.querySelector('#tm-loop-goal'), rounds = dlg.querySelector('#tm-loop-rounds');
        const button = dlg.querySelector('[data-loop-create]'), error = dlg.querySelector('.field-error');
        let saving = false, session = null, workflow = null;
        if (goal && typeof goal.focus === 'function') goal.focus();
        if (goal && typeof goal.addEventListener === 'function') {
          goal.addEventListener('input', () => {
            if (error) error.hidden = true;
            if (typeof goal.removeAttribute === 'function') goal.removeAttribute('aria-invalid');
          });
        }
        const submitLoop = async () => {
          if (saving) return;
          const text = goal.value.trim(), maxRounds = Number(rounds.value);
          if (!text || !Number.isInteger(maxRounds) || maxRounds<1 || maxRounds>5) {
            error.textContent='请填写任务，并选择 1 至 5 轮审查。';error.hidden=false;
            if (!text && goal) { if (typeof goal.setAttribute === 'function') goal.setAttribute('aria-invalid', 'true'); if (typeof goal.focus === 'function') goal.focus(); }
            return;
          }
          saving=true;button.disabled=true;error.hidden=true;
          try {
            if ((T.currentSpace() && T.currentSpace().id || null) !== (space && space.id || null)) throw new Error('当前空间已变化，请关闭后重新开始');
            if (frozen.steps.some((s) => s.engine === 'pi')) await M.loadModelSources();
            if (!dlg.isConnected) return;
            const sourceProblem = T.teamSourceProblem(frozen);
            if (sourceProblem) throw new Error(sourceProblem);
            if (!T.reviewLoopEligible(frozen)) throw new Error('当前引擎不再提供所需的只读审查能力，任务未启动。');
            if (!session) session=await M.createSession({title:text.slice(0,80),project:project.value,engine:frozen.steps[0].engine,model:frozen.steps[0].model||null,executionMode:T.normalizeMode(frozen.steps[0].engine,frozen.steps[0].executionMode,!!space),...T.sourceBinding(frozen.steps[0]),...(space?{spaceId:space.id,memberId:null}:{})});
            project.disabled=true;
            if (!workflow) {
              const steps = frozen.steps.map((s, i) => ({
                engine: s.engine, memberId: s.memberId || null, model: s.model || null, effort: s.effort || null,
                ...(s.memberSpaceId ? { memberSpaceId: s.memberSpaceId } : {}),
                ...T.sourceBinding(s), ...(s.requirements ? { requirements: s.requirements } : {}),
                executionMode: i ? 'read-only' : T.normalizeMode(s.engine, s.executionMode, !!space),
                role: i ? '审查' : '实现', text: (s.instruction || '') + '\n\n' + T.TASK_LABEL + '\n' + text
              }));
              workflow = await M.createWorkflow({ sessionId: session.id, name: frozen.name + ' · 自动审查', teamId: frozen.id,
                goal: text, steps, reviewLoop: { maxRounds }, autoStart: false });
            }
            goal.disabled=true;rounds.disabled=true;
            if (!workflow.reviewLoop) throw new Error('当前后端尚不支持自动审查接力，任务未启动。请更新后端后重新创建。');
            await M.workflowAction(workflow.id,'start');
            close();MH.go('#/teams/run/'+encodeURIComponent(workflow.id));
          } catch (e) { error.textContent=T.errText(e)+(session?' 已创建的任务保留在任务列表中。':'');error.hidden=false; }
          finally {saving=false;button.disabled=false;}
        };
        button.addEventListener('click', submitLoop);
        if (typeof dlg.addEventListener === 'function') dlg.addEventListener('keydown', (ev) => {
          if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); submitLoop(); }
        });
      }
    });
  };

  /* ---------- 推荐模板：按本机可用的智能体安排成员 ---------- */
  function starterSteps(st) {
    const used = [], inGroup = {};
    return st.roles.map((role, i) => {
      const r = T.roleInfo(role);
      const group = (st.groups && st.groups[i]) || null;
      // 同一小组的成员尽量用不同的智能体：每个智能体同时执行的数量有上限，换人才能真正同时进行
      const avoid = st.distinct ? used : group ? (inGroup[group] || []) : [];
      const engine = T.pickAgent(r.prefer, avoid) || T.pickAgent(r.prefer);
      used.push(engine);
      if (group) (inGroup[group] = inGroup[group] || []).push(engine);
      const step = { engine, role, model: null, effort: null, executionMode: T.normalizeMode(engine, r.mode), instruction: r.instruction };
      if (group) step.group = group;
      return step;
    });
  }
  function starterProblem(st, steps) {
    if (!T.usableAgents().length) return '没有可用的智能体';
    if (steps.some((s) => !s.engine)) return st.distinct ? '需要两个不同的可用智能体' : '没有可用的智能体';
    return '';
  }
  /** 一句话说明团队的边界：全程只读，或第几步会改项目文件 */
  function writeSummary(steps) {
    if (steps.some((s) => s.engine === 'dsh')) return '含 DSH 原生策略；彗心不提供只读或项目沙箱保证';
    const writers = [];
    steps.forEach((s, i) => { if (s.executionMode === 'project' || s.executionMode === 'full') writers.push(i + 1); });
    if (!writers.length) return '全程只读';
    return '第 ' + writers.join('、') + ' 步会修改项目文件';
  }

  Object.assign(T, { cleanTeam, writeTeams, upsertTeam, removeTeam, newStep, blankTeam, copyOf, createTeam, confirmDelete, startWith, writeSummary, noAgentToast });

  /* ================= 列表页 ================= */
  function disabledAttr(why) { return why ? ' aria-disabled="true" data-tip="' + esc(why) + '"' : ''; }
  T.disabledAttr = disabledAttr;
  function newBtnHtml() {
    const full = M.teams().length >= T.MAX_TEAMS;
    return '<button class="btn btn-primary" type="button" data-action="tm-new"' + disabledAttr(full ? '最多 ' + T.MAX_TEAMS + ' 个团队' : '') + '>' + MH.icon('plus') + '新建团队</button>';
  }

  T.chainHtml = (wf, size, labels, key, extra) => T.pipeHtml(wf.steps, Object.assign({
    size: size || 24, labels, key, kind: (s, i) => T.kindIn(wf, s, i), word: (s, i) => T.wordIn(wf, s, i)
  }, extra || {}));

  /* 元信息：图标 + 文字的小组，组和组之间用留白隔开，不用圆点串成一长行 */
  function metaItem(icon, text, tip) {
    return '<span class="tm-meta-item"' + (tip ? ' data-tip="' + esc(tip) + '"' : '') + '>' + MH.icon(icon) + '<span class="tm-meta-text">' + esc(text) + '</span></span>';
  }
  /* 团队卡上的一行说明：步数、智能体数、同时进行的小组、读写边界，纯文字，用细点隔开 */
  function factsHtml(steps) {
    const agents = new Set(steps.map((s) => s.engine).filter(Boolean)).size;
    const groups = T.segmentsOf(steps).filter((g) => g.isGroup);
    const write = steps.some((s) => s.executionMode === 'project' || s.executionMode === 'full');
    const f = (text, tip) => '<span class="tm-fact"' + (tip ? ' data-tip="' + esc(tip) + '"' : '') + '>' + esc(text) + '</span>';
    return [
      f(steps.length + ' 步'),
      agents ? f(agents + ' 个智能体') : '',
      groups.length ? f(groups.length === 1 ? (groups[0].idx.length + ' 位同时进行') : groups.length + ' 组同时进行', groups.map((g) => '「' + (g.name || '同时进行') + '」：第 ' + (g.start + 1) + '–' + (g.end + 1) + ' 步同时进行').join('；')) : '',
      steps.some((s) => s.engine === 'dsh') ? f('含原生策略', writeSummary(steps)) : write ? f('会修改文件', writeSummary(steps)) : f('全程只读', '每一步都只读，不修改项目文件')
    ].filter(Boolean).join('<span class="tm-dot-sep" aria-hidden="true"></span>');
  }
  T.metaItem = metaItem;
  T.factsHtml = factsHtml;

  function runningList() {
    return M.workflows.filter((w) => (w.status === 'running' || w.status === 'paused') && M.session(w.sessionId))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }
  /** 小组现在的情况：谁在工作、谁在等审批、排队原因、完成了几位 */
  function groupNote(wf, g) {
    const kinds = g.idx.map((i) => T.kindIn(wf, wf.steps[i], i));
    const who = (k) => g.idx.filter((i, j) => kinds[j] === k).map((i) => MH.engineName(wf.steps[i].engine)).join('、');
    const n = g.idx.length, done = kinds.filter((k) => k === 'done' || k === 'skip').length;
    // 成员各自的情况放在一句话里：「Claude Code 正在工作，Grok 排队中（同时执行已满）」；排队原因推不出来时只写「排队中」
    const parts = [];
    for (const waitKind of ['approval', 'interaction', 'userInput']) {
      const waiting = g.idx.filter((i, j) => kinds[j] === 'ask').map((i) => ({ step: wf.steps[i], wait: T.stepWaitDetails(wf, wf.steps[i]) })).filter((x) => x.wait && x.wait.kind === waitKind);
      const labels = Array.from(new Set(waiting.map((x) => x.wait.label)));
      labels.forEach((label) => parts.push(waiting.filter((x) => x.wait.label === label).map((x) => MH.engineName(x.step.engine)).join('、') + ' 在' + label));
    }
    if (kinds.includes('live')) parts.push(who('live') + ' 正在工作');
    if (kinds.includes('queue')) {
      const q = g.idx.filter((i, j) => kinds[j] === 'queue').map((i) => T.queueInfo(wf.steps[i])).find((x) => x && x.full);
      parts.push(who('queue') + ' ' + (q ? q.text : '排队中'));
    }
    if (parts.length) return parts.join('，') + (done ? '，已完成 ' + done + '/' + n : '');
    if (wf.status === 'paused') {
      const bad = kinds.filter((k) => k === 'err').length;
      return bad ? bad + ' 位成员没有完成，等你重试或跳过' : '已暂停，等你继续';
    }
    if (done === n) return '全部完成';
    return n + ' 位成员同时进行';
  }
  T.groupNote = groupNote;
  /** 一句进度：「第 2/3 步 · 审查」加上这一步现在的情况；停在小组上时写「第 2–3/4 步 · 组名」 */
  function runLineHtml(wf) {
    const n = wf.steps.length, i = T.curIndex(wf), step = wf.steps[i] || {}, st = T.stepStatus(step);
    const g = T.segAt(wf.steps, i);
    if (g && g.isGroup) {
      return '<span class="tm-lrow-step">第 ' + (g.start + 1) + '–' + (g.end + 1) + '/' + n + ' 步 · ' + esc(g.name || '同时进行') + '</span>' +
        '<span class="tm-lrow-note">' + esc(groupNote(wf, g)) + '</span>';
    }
    let note;
    if (wf.status === 'paused') note = st === 'failed' ? '没有完成，等你重试、修改或跳过' : '已暂停，等你继续';
    else if (T.kindIn(wf, step, i) === 'ask') note = MH.engineName(step.engine) + ' 在' + T.wordIn(wf, step, i);
    else if (st === 'queued') { const q = T.queueInfo(step); note = q ? q.text : '排队中'; }
    else {
      const msg = T.stepReply(wf, step);
      note = MH.engineName(step.engine) + (msg && msg.status === 'streaming' ? ' · ' + M.liveText(msg) : ' 正在工作');
    }
    return '<span class="tm-lrow-step">第 ' + (i + 1) + '/' + n + ' 步 · ' + esc(T.stepName(step, i)) + '</span><span class="tm-lrow-note">' + esc(note) + '</span>';
  }
  function runRowHtml(wf) {
    const s = M.session(wf.sessionId);
    const team = T.teamOfWf(wf);
    const paused = wf.status === 'paused';
    const meta = metaItem('users', (team && team.name) || wf.name || '协作团队') +
      (s ? metaItem('folder', M.projectLabel(s.project), s.project) : '') +
      metaItem('clock', '更新于 ' + MH.ago(wf.updatedAt));
    return '<article class="tm-lrow" data-flip="run:' + esc(wf.id) + '">' +
      '<div class="tm-lrow-top">' +
      '<div class="tm-lrow-titles"><a class="tm-lrow-title" href="#/teams/run/' + esc(wf.id) + '">' + esc(T.wfTitle(wf)) + '</a>' + T.runPill(wf) + '</div>' +
      '<p class="tm-lrow-line">' + runLineHtml(wf) + '</p>' +
      '<div class="tm-lrow-meta">' + meta + '</div></div>' +
      '<div class="tm-lrow-bottom">' + T.chainHtml(wf, 32, true, 'lrow:' + wf.id) +
      '<div class="tm-lrow-actions">' +
      '<a class="btn btn-ghost btn-sm" href="#/task/' + esc(wf.sessionId) + '">打开任务</a>' +
      '<a class="btn btn-tint btn-sm tm-act" href="#/teams/run/' + esc(wf.id) + '">' + (paused ? '去处理' : '查看运行') + MH.icon('chevron-right') + '</a>' +
      '</div></div></article>';
  }
  function runningHtml() {
    const list = runningList();
    if (!list.length) return '';
    // 列表里也有已暂停的流程：标题用「进行中」，暂停的数量单独说明，数字和标题对得上
    const paused = list.filter((w) => w.status === 'paused').length;
    const cap = Number(M.settings && M.settings.maxConcurrentTasks) || 1;
    const note = (paused ? paused + ' 个已暂停，等你处理 · ' : '') + (cap > 1 ? '最多同时执行 ' + cap + ' 个任务' : '同一时间只执行一个任务，其余的依次排队');
    return '<section class="sect tm-sect"><div class="sect-head"><h2 class="sect-title">进行中<span class="count">' + list.length + '</span></h2>' +
      '<span class="sect-note">' + note + '</span></div>' +
      '<div class="tm-runs">' + list.map(runRowHtml).join('') + '</div></section>';
  }

  /** 没写说明时用成员顺序代替：小组写成「审查 + 测试」 */
  function orderText(steps) {
    return T.segmentsOf(steps).map((g) => g.idx.map((i) => steps[i].role || MH.engineName(steps[i].engine)).join(' + ')).join(' → ');
  }
  /* 团队缩略块：默认只显示成员图块 + 名称 + 一行概况；点开后原地展开详情（成员顺序、执行方式、操作） */
  let openTeam = null;
  function tileMetaText(steps) {
    const write = steps.some((s) => s.executionMode === 'project' || s.executionMode === 'full');
    const agents = new Set(steps.map((s) => s.engine).filter(Boolean)).size;
    return steps.length + ' 步 · ' + agents + ' 个智能体 · ' + (steps.some((s) => s.engine === 'dsh') ? '含原生策略' : write ? '会修改文件' : '全程只读');
  }
  function teamCardHtml(t) {
    const problems = Array.from(new Set(t.steps.map((s) => T.agentProblem(s.engine)).filter(Boolean)));
    const desc = t.desc || orderText(t.steps);
    const open = openTeam === t.id;
    const did = 'tmd-' + esc(t.id);
    const steps = t.steps.map((s, i) => '<li class="tm-tile-step"><span class="tm-tile-n">' + (i + 1) + '</span>' + MH.tile(s.engine, 22) +
      '<span class="tm-tile-role">' + esc(s.role || MH.engineName(s.engine)) + '</span>' +
      '<span class="tm-tile-eng">' + esc(MH.engineName(s.engine)) + (s.group ? ' · ' + esc(s.group) : '') + '</span>' +
      '<span class="tm-tile-mode">' + esc(MH.modeLabel(s.executionMode)) + '</span></li>').join('');
    return '<article class="tm-card tm-tile' + (open ? ' is-open' : '') + '" data-team="' + esc(t.id) + '" data-flip="team:' + esc(t.id) + '">' +
      '<button class="tm-tile-head" type="button" data-action="tm-tile-toggle" data-id="' + esc(t.id) + '" aria-expanded="' + open + '" aria-controls="' + did + '">' +
      '<span class="tm-tile-pipe" aria-hidden="true">' + T.pipeHtml(t.steps, { size: 28, max: 5, labels: false, warn: true }) + '</span>' +
      '<span class="tm-tile-text"><span class="tm-tile-name">' + esc(t.name) + '</span>' +
      '<span class="tm-tile-meta">' + (problems.length ? MH.icon('alert-triangle', 'ic-sm') : '') + esc(tileMetaText(t.steps)) + '</span></span>' +
      MH.icon('chevron-down', 'tm-tile-chev') + '</button>' +
      '<div class="tm-tile-detail" id="' + did + '" role="region" aria-label="' + esc(t.name + ' 详情') + '"' + (open ? '' : ' inert') + '><div class="tm-tile-inner">' +
      '<p class="tm-card-desc">' + esc(desc) + '</p>' +
      '<p class="tm-card-facts">' + factsHtml(t.steps) + '</p>' +
      '<ol class="tm-tile-steps" aria-label="成员顺序">' + steps + '</ol>' +
      (problems.length ? '<p class="tm-warn">' + MH.icon('alert-triangle') + '<span>' + esc(problems.join('；')) + '，运行到对应步骤会失败</span></p>' : '') +
      '<div class="tm-card-foot">' +
      '<button class="btn btn-tint btn-sm tm-start" type="button" data-action="tm-start" data-id="' + esc(t.id) + '">' + MH.icon('play') + '用这个团队开始任务</button>' +
      (T.reviewLoopEligible(t) ? '<button class="btn btn-ghost btn-sm tm-auto-start" type="button" data-action="tm-auto-start" data-id="' + esc(t.id) + '">自动审查接力</button>' : '') +
      '<a class="btn btn-plain btn-sm tm-card-edit" href="#/teams/' + esc(t.id) + '">编辑</a>' +
      '<button class="icon-btn icon-btn-sm tm-card-more" type="button" data-action="tm-team-menu" data-id="' + esc(t.id) + '" aria-label="' + esc(t.name + ' 的更多操作') + '" aria-haspopup="menu">' + MH.icon('more') + '</button>' +
      '</div></div></div></article>';
  }
  /** 展开 / 收起：其余图块用 FLIP 平滑让位，详情高度用 grid 行过渡，不跳动 */
  function setOpenTeam(id, focusHead) {
    const grid = document.querySelector('.tm-list .tm-grid');
    openTeam = id;
    if (!grid) return;
    const els = Array.from(grid.children);
    const reduced = (MH.motion && MH.motion.reduced && MH.motion.reduced()) || matchMedia('(prefers-reduced-motion: reduce)').matches;
    const r0 = new Map(els.map((el) => [el, el.getBoundingClientRect()]));
    els.forEach((el) => {
      const on = el.dataset.team === id;
      el.classList.toggle('is-open', on);
      const h = el.querySelector('.tm-tile-head'); if (h) h.setAttribute('aria-expanded', String(on));
      const d = el.querySelector('.tm-tile-detail'); if (d) { if (on) d.removeAttribute('inert'); else d.setAttribute('inert', ''); }
    });
    if (!reduced) {
      els.forEach((el) => {
        const a = r0.get(el), b = el.getBoundingClientRect();
        const dx = a.left - b.left, dy = a.top - b.top;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(a.width - b.width) < 1) return;
        el.animate([{ transform: 'translate(' + dx + 'px,' + dy + 'px)', width: a.width + 'px' }, { transform: 'none', width: b.width + 'px' }],
          { duration: 240, easing: 'cubic-bezier(0.22,1,0.36,1)' });
      });
    }
    if (focusHead) { const h = grid.querySelector('[data-team="' + CSS.escape(focusHead) + '"] .tm-tile-head'); if (h) h.focus({ preventScroll: true }); }
  }
  if (!window.__mhTileWired) {
    window.__mhTileWired = true;
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !openTeam || !document.querySelector('.tm-list .tm-tile.is-open')) return;
      if (document.querySelector('.modal, dialog[open], [role="menu"]')) return;
      const id = openTeam; setOpenTeam(null, id);
    });
    document.addEventListener('pointerdown', (e) => {
      if (!openTeam) return;
      const openEl = document.querySelector('.tm-list .tm-tile.is-open');
      if (!openEl || openEl.contains(e.target)) return;
      if (e.target.closest && e.target.closest('.modal, dialog, [role="menu"], .menu')) return;
      setOpenTeam(null);
    });
  }
  function teamsHtml() {
    const teams = M.teams();
    const head = '<div class="sect-head"><h2 class="sect-title">我的团队' + (teams.length ? '<span class="count">' + teams.length + '</span>' : '') + '</h2>' +
      (teams.length ? '<span class="sect-note">开始任务后，在输入框里写下要团队完成的事</span>' : '') + '</div>';
    if (!teams.length) {
      return '<section class="sect tm-sect">' + head + '<div class="mh-empty tm-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('users') + '</div>' +
        '<div class="mh-empty-title empty-title">还没有团队</div><div class="mh-empty-desc empty-desc">从下面的推荐模板添加一个，或者新建团队，自己安排成员和顺序。</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-primary btn-sm" type="button" data-action="tm-new">' + MH.icon('plus') + '新建团队</button></div></div></section>';
    }
    return '<section class="sect tm-sect">' + head + '<div class="tm-grid">' + teams.map(teamCardHtml).join('') + '</div></section>';
  }

  /* 推荐模板：不做卡片，一行一个（接力链 + 名称和说明 + 添加），和已经属于你的团队区分开 */
  function starterRowHtml(st) {
    const steps = starterSteps(st);
    const problem = starterProblem(st, steps);
    const full = M.teams().length >= T.MAX_TEAMS;
    // 和由它创建的团队共用同一个 key：添加后从「推荐模板」滑进「我的团队」
    return '<li class="tm-tpl" data-flip="team:' + esc(st.id) + '">' +
      '<span class="tm-tpl-pipe">' + T.pipeHtml(steps.map((s) => Object.assign({}, s, { engine: s.engine || 'mh' })), { size: 28, labels: false }) + '</span>' +
      '<span class="tm-tpl-main"><span class="tm-tpl-name">' + esc(st.name) + '</span>' +
      '<span class="tm-tpl-desc">' + esc(st.desc) + '</span>' +
      (problem ? '<span class="tm-warn">' + MH.icon('alert-triangle') + '<span>' + esc(problem) + '</span></span>' : '<span class="tm-tpl-facts">' + factsHtml(steps) + '</span>') + '</span>' +
      '<button class="btn btn-plain btn-sm tm-act" type="button" data-action="tm-add-starter" data-id="' + esc(st.id) + '"' +
      disabledAttr(problem || (full ? '最多 ' + T.MAX_TEAMS + ' 个团队' : '')) + '>' + MH.icon('plus') + '添加</button></li>';
  }
  function startersHtml() {
    const have = new Set(M.teams().map((t) => t.id));
    const list = T.STARTERS.filter((s) => !have.has(s.id));
    if (!list.length) return '';
    return '<section class="sect tm-sect"><div class="sect-head"><h2 class="sect-title">推荐模板</h2>' +
      '<span class="sect-note">按本机可用的智能体安排成员，添加后可以随时修改</span></div>' +
      '<ul class="tm-tpls">' + list.map(starterRowHtml).join('') + '</ul></section>';
  }

  function recentHtml() {
    const list = M.workflows.filter((w) => !(w.status === 'running' || w.status === 'paused') && M.session(w.sessionId))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))).slice(0, 6);
    if (!list.length) return '';
    return '<section class="sect tm-sect"><div class="sect-head"><h2 class="sect-title">最近运行</h2><span class="sect-note">打开可以查看每一步的回复和过程</span></div>' +
      '<div class="tm-recent">' + list.map((wf) => {
        const team = T.teamOfWf(wf);
        return '<a class="tm-recent-row" href="#/teams/run/' + esc(wf.id) + '" data-flip="recent:' + esc(wf.id) + '">' +
          '<span class="tm-recent-pipe">' + T.pipeHtml(wf.steps, { size: 28, labels: false, max: 6, key: 'recent:' + wf.id, kind: (s, i) => T.kindIn(wf, s, i), word: (s, i) => T.wordIn(wf, s, i) }) + '</span>' +
          '<span class="tm-recent-main"><span class="tm-recent-title">' + esc(T.wfTitle(wf)) + '</span>' +
          '<span class="tm-recent-sub">' + esc([(team && team.name) || wf.name, '完成 ' + T.doneCount(wf) + '/' + wf.steps.length + ' 步'].join(' · ')) + '</span></span>' +
          T.runPill(wf) + '<span class="tm-recent-time">' + esc(MH.ago(wf.updatedAt)) + '</span>' + MH.icon('chevron-right', 'tm-chev') + '</a>';
      }).join('') + '</div></section>';
  }

  /* ================= Bot 档案（团队方案 C 第一期） =================
     Bot 是可复用的角色档案（名称、引擎、模型、强度、角色说明、权限）。后端是否支持按 GET /api/capabilities 的 bots.supported 判断：
     支持时读写 /api/bots（真实增删改）；不支持时只显示一张说明卡，没有任何编辑入口，也不在本机缓存里假装保存。
     能力检测逻辑见 app/lib/http.js。 */
  const bots = { state: 'idle', caps: null, list: [], error: '', root: null };
  function loadBots(root) {
    if (bots.state === 'loading') return;
    bots.state = 'loading';
    MH.api.get('/api/capabilities').then((caps) => {
      bots.caps = caps && caps.bots && caps.bots.supported === true ? caps.bots : null;
      if (!bots.caps) { bots.state = 'unsupported'; return; }
      return MH.api.get('/api/bots').then((r) => { bots.list = Array.isArray(r && r.bots) ? r.bots : []; bots.state = 'ready'; });
    }).catch((err) => { bots.state = 'error'; bots.error = err.message || '读取失败'; })
      .finally(() => { const r = root || bots.root; const box = r && r.isConnected !== false ? T.R(r, 'bots') : null; if (box) T.patch(box, botsHtml()); });
  }
  const FILE_SCOPE = { none: '不改文件（只读）', project: '可改整个项目', paths: '只改指定路径' };
  function botPerm(b) {
    const p = b.permissions || {};
    return FILE_SCOPE[p.fileScope] || FILE_SCOPE.none;
  }
  function botRowHtml(b) {
    return '<li class="bot-row">' + MH.tile(b.engine, 32) +
      '<span class="bot-main"><span class="bot-top"><b>' + esc(b.name) + '</b>' + (b.role ? '<span class="bot-role">' + esc(b.role) + '</span>' : '') + '</span>' +
      '<span class="bot-sub">' + esc([MH.engineName(b.engine), b.model || '默认模型', b.effort ? MH.effortLabel(b.effort) : '', botPerm(b)].filter(Boolean).join(' · ')) + '</span></span>' +
      '<button class="btn btn-plain btn-sm" type="button" data-action="bot-edit" data-id="' + esc(b.id) + '">' + MH.icon('pencil') + '编辑</button>' +
      '<button class="icon-btn icon-btn-sm" type="button" data-action="bot-menu" data-id="' + esc(b.id) + '" aria-label="更多操作" data-tip="更多操作">' + MH.icon('more') + '</button></li>';
  }
  function botsHtml() {
    const head = (extra) => '<div class="sect-head"><h2 class="sect-title">Bot 档案' + (bots.state === 'ready' && bots.list.length ? '<span class="count">' + bots.list.length + '</span>' : '') + '</h2>' +
      '<span class="sect-note">可复用的角色：名字、引擎、模型、强度、角色说明和权限，团队步骤可以直接引用</span>' + (extra || '') + '</div>';
    if (bots.state === 'idle' || bots.state === 'loading') return '<section class="sect tm-sect bot-sect">' + head() + '<div class="bot-card is-loading"><span class="spinner spinner-sm"></span>正在检查后端是否支持 Bot 档案</div></section>';
    if (bots.state === 'error') return '<section class="sect tm-sect bot-sect">' + head() + '<div class="bot-card">' + MH.sym('err', 28) + '<div class="bot-card-main"><b>没能读取 Bot 档案</b><span>' + esc(bots.error) + '</span></div><button class="btn btn-secondary btn-sm" type="button" data-action="bot-reload">重试</button></div></section>';
    if (bots.state === 'unsupported') {
      return '<section class="sect tm-sect bot-sect">' + head() + '<div class="bot-card bot-need">' + MH.sym('queue', 28, 'users') +
        '<div class="bot-card-main"><b>Bot 角色档案暂未启用</b><span>当前连接的本地服务版本尚未开启 Bot 档案持久化能力，更新或重启服务后将自动开放新建与编辑。</span>' +
        '<span class="bot-need-list"><span>' + MH.icon('check') + 'Bot 角色存储：名称、引擎、模型、强度、角色说明与权限</span><span>' + MH.icon('check') + '协作步骤直接复用角色配置</span><span>' + MH.icon('check') + '团队运行事件流：步骤开始、输出与结束追踪</span></span></div>' +
        '<button class="btn btn-ghost btn-sm" type="button" data-action="bot-reload" data-tip="重新检测服务能力">' + MH.icon('refresh') + '重新检测</button></div></section>';
    }
    const newBtn = '<button class="btn btn-secondary btn-sm bot-new" type="button" data-action="bot-new">' + MH.icon('plus') + '新建 Bot</button>';
    if (!bots.list.length) return '<section class="sect tm-sect bot-sect">' + head(newBtn) + '<div class="mh-empty is-compact tm-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('users') + '</div><div class="mh-empty-title empty-title">还没有 Bot</div><div class="mh-empty-desc empty-desc">把常用的角色（实现、审查、测试……）存成 Bot，组团队时直接选。</div><div class="mh-empty-actions"><button class="btn btn-secondary btn-sm" type="button" data-action="bot-new">' + MH.icon('plus') + '新建 Bot</button></div></div></section>';
    return '<section class="sect tm-sect bot-sect">' + head(newBtn) + '<ul class="bot-list">' + bots.list.map(botRowHtml).join('') + '</ul></section>';
  }
  function botForm(b) {
    b = b || { name: '', engine: (T.usableAgents()[0] || {}).id || 'codex', role: '', brief: '', model: null, effort: null, executionMode: 'project', permissions: { fileScope: 'none', paths: [], canInviteBots: false, canAssignTo: [] } };
    const p = b.permissions || {};
    const enforced = (bots.caps && bots.caps.enforced) || [];
    const later = (k) => enforced.includes(k) ? '' : '<span class="bot-later">第二期生效</span>';
    const agents = M.agents().filter((a) => a.state !== 'missing');
    const others = bots.list.filter((x) => x.id !== b.id);
    return '<div class="bot-form">' +
      '<div class="bot-grid"><label class="field"><span class="field-label">名称</span><input class="input" data-bf="name" maxlength="24" value="' + esc(b.name) + '" placeholder="例如：小审" autofocus></label>' +
      '<label class="field"><span class="field-label">角色</span><input class="input" data-bf="role" maxlength="24" value="' + esc(b.role || '') + '" placeholder="例如：审查"></label>' +
      '<label class="field"><span class="field-label">引擎</span><select class="select" data-bf="engine">' + agents.map((a) => '<option value="' + esc(a.id) + '"' + (a.id === b.engine ? ' selected' : '') + '>' + esc(a.name) + '</option>').join('') + '</select></label>' +
      '<label class="field"><span class="field-label">模型</span><input class="input" data-bf="model" maxlength="120" value="' + esc(b.model || '') + '" placeholder="留空用默认模型"></label>' +
      '<label class="field"><span class="field-label">推理强度</span><select class="select" data-bf="effort">' + ['', 'low', 'medium', 'high', 'xhigh'].map((e) => '<option value="' + e + '"' + ((b.effort || '') === e ? ' selected' : '') + '>' + esc(e ? MH.effortLabel(e) : '默认强度') + '</option>').join('') + '</select></label>' +
      '<label class="field"><span class="field-label">执行方式</span><select class="select" data-bf="executionMode">' + Object.entries(MH.MODE_INFO || {}).map(([id, m]) => '<option value="' + id + '"' + (id === b.executionMode ? ' selected' : '') + '>' + esc(m.label) + '</option>').join('') + '</select></label></div>' +
      '<label class="field"><span class="field-label">角色说明</span><textarea class="textarea" data-bf="brief" rows="4" maxlength="4000" placeholder="这个角色一贯怎么做事，会拼在每一步指令的开头">' + esc(b.brief || '') + '</textarea></label>' +
      '<fieldset class="bot-perm"><legend>权限</legend>' +
      '<label class="field"><span class="field-label">可改文件范围' + later('fileScope') + '</span><select class="select" data-bf="fileScope">' + Object.entries(FILE_SCOPE).map(([k, l]) => '<option value="' + k + '"' + ((p.fileScope || 'none') === k ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select></label>' +
      '<label class="field"><span class="field-label">允许的路径' + later('paths') + '</span><input class="input mono" data-bf="paths" value="' + esc((p.paths || []).join(', ')) + '" placeholder="项目内相对路径，逗号分隔，例如 src/, tests/"></label>' +
      '<label class="bot-check"><input type="checkbox" data-bf="canInviteBots"' + (p.canInviteBots ? ' checked' : '') + '><span>可以拉其他 Bot 进来' + later('canInviteBots') + '</span></label>' +
      '<div class="field"><span class="field-label">可以派活给' + later('canAssignTo') + '</span><span class="bot-assign">' + (others.length ? others.map((o) => '<label class="bot-check"><input type="checkbox" data-bf-assign="' + esc(o.id) + '"' + ((p.canAssignTo || []).includes(o.id) ? ' checked' : '') + '><span>' + esc(o.name) + '</span></label>').join('') : '<span class="t-3">还没有其他 Bot</span>') + '</span></div>' +
      '</fieldset><div class="bot-err" role="alert" hidden></div></div>';
  }
  function readBotForm(dlg) {
    const v = (k) => { const el = dlg.querySelector('[data-bf="' + k + '"]'); return el ? (el.type === 'checkbox' ? el.checked : el.value) : null; };
    return {
      name: String(v('name') || '').trim(), role: String(v('role') || '').trim(), engine: v('engine'), model: String(v('model') || '').trim() || null,
      effort: v('effort') || null, executionMode: T.normalizeMode(v('engine'), v('executionMode')), brief: String(v('brief') || ''),
      permissions: { fileScope: v('fileScope') || 'none', paths: String(v('paths') || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean),
        canInviteBots: !!v('canInviteBots'), canAssignTo: Array.from(dlg.querySelectorAll('[data-bf-assign]:checked')).map((x) => x.dataset.bfAssign) }
    };
  }
  function openBot(b) {
    if (!bots.caps) return;
    MH.modal({
      title: b ? '编辑 Bot「' + b.name + '」' : '新建 Bot', width: 600, className: 'bot-modal', body: botForm(b),
      desc: '保存后写入后端的 Bot 档案；团队步骤引用它时，引擎、模型、强度、执行方式和角色会按档案展开。',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-bot-save>' + (b ? '保存' : '创建') + '</button>',
      onMount(dlg, close) {
        const save = dlg.querySelector('[data-bot-save]'), err = dlg.querySelector('.bot-err');
        const nameEl = dlg.querySelector('[data-bf="name"]');
        if (nameEl && typeof nameEl.focus === 'function') nameEl.focus();
        const submitBot = async () => {
          if (save.disabled) return;
          const body = readBotForm(dlg);
          if (!body.name) {
            err.textContent = '请填写名称'; err.hidden = false;
            if (nameEl) { if (typeof nameEl.setAttribute === 'function') nameEl.setAttribute('aria-invalid', 'true'); if (typeof nameEl.focus === 'function') nameEl.focus(); }
            return;
          }
          if (body.permissions.fileScope === 'paths' && !body.permissions.paths.length) {
            err.textContent = '选择「只改指定路径」时请填写路径'; err.hidden = false;
            const pathsEl = dlg.querySelector('[data-bf="paths"]');
            if (pathsEl && typeof pathsEl.focus === 'function') pathsEl.focus();
            return;
          }
          save.disabled = true; err.hidden = true;
          try {
            const saved = b ? await MH.api.patch('/api/bots/' + encodeURIComponent(b.id), body) : await MH.api.post('/api/bots', body);
            if (!saved || !saved.id) throw new Error('服务器未确认保存');
            close(); MH.toast((b ? '已保存' : '已创建') + ' Bot「' + saved.name + '」', { icon: 'check-circle' });
            bots.state = 'idle'; loadBots();
          } catch (e) { save.disabled = false; err.textContent = e.message || '保存失败'; err.hidden = false; }
        };
        save.addEventListener('click', submitBot);
        if (typeof dlg.addEventListener === 'function') {
          dlg.addEventListener('input', (ev) => {
            if (err && !err.hidden) err.hidden = true;
            if (ev.target && typeof ev.target.removeAttribute === 'function') ev.target.removeAttribute('aria-invalid');
          });
          dlg.addEventListener('keydown', (ev) => {
            if (ev.isComposing) return;
            if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'Enter' || ev.key.toLowerCase() === 's')) { ev.preventDefault(); submitBot(); }
          });
        }
      }
    });
  }
  A_BOT();
  function A_BOT() {
    const A = MH.actions;
    A['bot-reload'] = () => { bots.state = 'idle'; loadBots(); const box = bots.root && T.R(bots.root, 'bots'); if (box) T.patch(box, botsHtml()); };
    A['bot-new'] = () => openBot(null);
    A['bot-edit'] = (el) => { const b = bots.list.find((x) => x.id === el.dataset.id); if (b) openBot(b); };
    A['bot-menu'] = (el) => {
      const b = bots.list.find((x) => x.id === el.dataset.id);
      if (!b) return;
      MH.menu.open(el, { align: 'end', width: 200, label: 'Bot 操作', items: [{ id: 'edit', title: '编辑', icon: MH.icon('pencil') }, { type: 'sep' }, { id: 'delete', title: '删除', icon: MH.icon('trash'), danger: true }],
        onSelect: (it) => {
          if (it.id === 'edit') { openBot(b); return; }
          MH.confirm({ title: '删除 Bot「' + b.name + '」？', desc: '已经运行过的团队记录不受影响。被团队模板引用时，后端会拒绝删除并列出这些团队。', ok: '删除', danger: true,
            onOk: () => MH.api.del('/api/bots/' + encodeURIComponent(b.id)).then(() => { MH.toast('已删除 Bot「' + b.name + '」'); bots.state = 'idle'; loadBots(); })
              .catch((e) => MH.toast(e.status === 409 && e.body && e.body.teams ? 'Bot 正被团队引用：' + e.body.teams.map((t) => t.name).join('、') : e.message)) });
        } });
    };
  }

  T.listHtml = function () {
    return '<div class="page-scroll"><div class="page-wrap tm-page tm-list">' +
      '<header class="page-head">' + MH.sym('mod-teams', 36, 'users') + '<div class="page-head-main"><h1 class="page-h1">协作团队</h1>' +
      '<p class="page-sub">把多个智能体排成一条流水线，按顺序接力完成任务</p></div>' +
      T.region('head-actions', newBtnHtml(), 'div', 'class="page-actions"') + '</header>' +
      T.region('running', runningHtml()) + T.region('teams', teamsHtml()) + T.region('bots', botsHtml()) + T.region('starters', startersHtml()) + T.region('recent', recentHtml()) +
      '</div></div>';
  };
  T.refreshList = function (root) {
    if (root && bots.root !== root) { bots.root = root; bots.state = 'idle'; }
    if (bots.state === 'idle') loadBots(root);
    T.patch(T.R(root, 'head-actions'), newBtnHtml());
    // 卡片增删、模板加入「我的团队」时：其余卡片滑到新位置，新卡片淡入
    T.flip(root && root.querySelector('.tm-list'), '[data-flip]', 'data-flip', () => {
      T.patch(T.R(root, 'running'), runningHtml());
      T.patch(T.R(root, 'teams'), teamsHtml());
      T.patch(T.R(root, 'starters'), startersHtml());
      T.patch(T.R(root, 'recent'), recentHtml());
    });
  };

  /* ================= 列表页动作 ================= */
  const A = MH.actions;
  A['tm-new'] = async function (el) {
    if (!T.usableAgents().length) { noAgentToast(); return; }
    el.setAttribute('aria-disabled', 'true');
    const team = blankTeam();
    const ok = await createTeam(team);
    if (el.isConnected) el.removeAttribute('aria-disabled');
    // 记下初始内容：用户进了编辑器什么都没改就离开，视为反悔，自动丢弃，不留“新团队”垃圾数据
    if (ok) { T.justCreated = team.id; T.pristineNew = { id: team.id, sig: JSON.stringify(T.cleanTeam(team)) }; MH.go('#/teams/' + encodeURIComponent(team.id)); }
  };
  A['tm-tile-toggle'] = function (el) { const id = el.dataset.id; setOpenTeam(openTeam === id ? null : id); };
  A['tm-start'] = function (el) { startWith(el.dataset.id); };
  A['tm-auto-start'] = function (el) { const team=M.teams().find((t)=>t.id===el.dataset.id);if(team)T.openReviewLoop(team); };
  A['tm-add-starter'] = async function (el) {
    const st = T.STARTERS.find((x) => x.id === el.dataset.id);
    if (!st) return;
    const steps = starterSteps(st);
    if (starterProblem(st, steps)) return;
    el.setAttribute('aria-disabled', 'true');
    const ok = await createTeam({ id: st.id, name: st.name, desc: st.desc, steps });
    if (el.isConnected) el.removeAttribute('aria-disabled');
    if (ok) MH.toast('已添加「' + st.name + '」', { icon: 'check-circle', action: { label: '编辑', run: () => MH.go('#/teams/' + encodeURIComponent(st.id)) } });
  };
  A['tm-team-menu'] = function (el) {
    const t = M.teams().find((x) => x.id === el.dataset.id);
    if (!t) return;
    const full = M.teams().length >= T.MAX_TEAMS;
    MH.menu.open(el, {
      align: 'end', width: 220, label: '团队操作', items: [
        { id: 'edit', title: '编辑', icon: MH.icon('pencil') },
        { id: 'copy', title: '复制团队', icon: MH.icon('copy'), disabled: full, desc: full ? '最多 ' + T.MAX_TEAMS + ' 个团队' : '' },
        { type: 'sep' },
        { id: 'delete', title: '删除团队', icon: MH.icon('trash'), danger: true }
      ],
      onSelect: (it) => {
        if (it.id === 'edit') MH.go('#/teams/' + encodeURIComponent(t.id));
        else if (it.id === 'copy') {
          const c = copyOf(t);
          createTeam(c, t.id).then((ok) => { if (ok) MH.toast('已复制为「' + c.name + '」', { icon: 'check-circle', action: { label: '编辑', run: () => MH.go('#/teams/' + encodeURIComponent(c.id)) } }); });
        } else if (it.id === 'delete') confirmDelete(t);
      }
    });
  };
})();
/* ---------- 团队编辑器 ---------- */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const T = MH._teams;
  const A = MH.actions;

  let ed = null; // { id, draft, saved, status, invalid, error, errors, timer, saving, again, inflight, root, deleting }
  const drafts = new Map(); // 保存尚未完成或失败的编辑，切回页面时继续显示原稿。
  const newKey = () => 's' + Math.random().toString(36).slice(2, 9);
  const newGroupKey = () => 'g' + Math.random().toString(36).slice(2, 9);
  const later = (fn) => setTimeout(fn, 0);
  const steps = () => (ed ? ed.draft.steps : []);

  /* ---------- 并行小组：编辑时用 _g 认组（改名不拆组），group 是组名，保存时写回每一步 ---------- */
  /** 读入团队时按「相邻且同名」分组，和后端的规则一致 */
  function adoptGroups(list) {
    let prevName = '', prevKey = '';
    list.forEach((s) => {
      const name = String(s.group || '').trim();
      if (!name) { s.group = null; s._g = ''; prevName = ''; return; }
      s.group = name;
      if (name !== prevName) { prevKey = newGroupKey(); prevName = name; }
      s._g = prevKey;
    });
  }
  const groupKeyOf = (s) => (s && s._g) || '';
  const groupIdx = (g) => steps().map((s, i) => (g && s._g === g ? i : -1)).filter((i) => i >= 0);
  const segs = () => T.segmentsOf(steps(), groupKeyOf);
  function setGroup(s, g, name) { s._g = g || ''; s.group = g ? name : null; }
  /** 小组只剩一位成员时改回先后接力；返回是否这样做了 */
  function dissolveIfSingle(g) {
    const m = groupIdx(g);
    if (m.length === 1) { setGroup(steps()[m[0]], ''); return true; }
    return false;
  }
  function freshGroupName() {
    const used = new Set(steps().map((s) => String(s.group || '').trim()).filter(Boolean));
    let n = 1;
    while (used.has('小组 ' + n)) n++;
    return '小组 ' + n;
  }
  /** 小组会不会真的同时进行：并发上限、同一智能体、同一项目的修改都会让成员排队，提前说清楚 */
  function capNote(g) {
    const set = M.settings || {};
    const capAll = Math.max(1, Number(set.maxConcurrentTasks) || 1), capEng = Math.max(1, Number(set.maxConcurrentPerEngine) || 1);
    const members = g.idx.map((i) => steps()[i]);
    if (capAll < 2) return '现在同一时间只执行 1 个任务（设置里的并发上限），组里的成员会先后执行，结果仍然一起交给下一步。';
    if (members.length > capAll) return '同一时间最多执行 ' + capAll + ' 个任务，组里有 ' + members.length + ' 位成员，多出来的会排队。';
    const count = {};
    members.forEach((s) => { if (s.engine) count[s.engine] = (count[s.engine] || 0) + 1; });
    const same = Object.keys(count).filter((e) => count[e] > capEng);
    if (same.length) return same.map((e) => MH.engineName(e)).join('、') + ' 同一时间最多执行 ' + capEng + ' 个任务，组里用它的成员会先后执行；换成不同的智能体才能真正同时进行。';
    const writers = members.filter((s) => s.executionMode === 'project' || s.executionMode === 'full').length;
    if (writers > 1) return '组里有 ' + writers + ' 位成员会修改项目文件，同一项目的修改会依次进行，避免互相覆盖。';
    return '';
  }

  /* ================= 渲染 ================= */
  function crumbsHtml(withSave) {
    return '<nav class="tm-crumbs" aria-label="位置"><a class="tm-back" href="#/teams">' + MH.icon('chevron-left', 'ic-sm') + '协作团队</a>' +
      (withSave ? T.region('save', saveHtml(), 'span', 'class="tm-save-slot" aria-live="polite"') : '') + '</nav>';
  }
  function saveHtml() {
    if (!ed) return '';
    if (ed.status === 'pending' || ed.status === 'saving') return '<span class="tm-save is-saving"><span class="spinner spinner-sm" aria-hidden="true"></span>正在保存</span>';
    if (ed.status === 'invalid') return '<span class="tm-save is-err">' + MH.icon('alert-circle', 'ic-sm') + '未保存：' + esc(ed.invalid) + '</span>';
    if (ed.status === 'error') {
      return '<span class="tm-save is-err">' + MH.icon('alert-circle', 'ic-sm') + '<span class="tm-save-error">保存失败：' + esc(ed.error || '请重试') + '</span>' +
        '<button class="link-btn" type="button" data-action="tm-ed-retry">重试</button></span>';
    }
    return '<span class="tm-save is-ok">' + MH.icon('check', 'ic-sm') + '已保存</span>';
  }
  function countHtml() { return String(steps().length); }
  function previewPipeHtml() {
    return T.pipeHtml(steps(), { size: 40, warn: true, caption: true, groupKey: groupKeyOf, sub: (s) => (s.engine ? MH.engineName(s.engine) : '未选择智能体') });
  }
  function howItem(icon, title, text) {
    return '<li class="tm-how-item"><span class="tm-how-ic" aria-hidden="true">' + MH.icon(icon) + '</span>' +
      '<span class="tm-how-text"><b>' + esc(title) + '</b>' + esc(text) + '</span></li>';
  }
  function previewHtml() {
    return T.region('preview-pipe', previewPipeHtml(), 'div', 'class="tm-preview-pipe"') +
      '<ul class="tm-how" aria-label="团队怎样接力">' +
      howItem('message', '同一个任务里接力', '每一步在同一个任务对话里依次运行，后面的成员能看到前面所有成员的完整输出。') +
      howItem('split', '也可以同时进行', '把相邻的成员设为同时进行：它们拿到同样的上文，各自工作，都完成后结果一起交给下一步。') +
      howItem('quote', '每一步收到什么', '这一步的指令，加上「' + T.TASK_LABEL + '」和你开始任务时写的内容。') +
      howItem('pause', '失败时自动暂停', '某一步失败时团队会暂停，等你重试、修改或跳过。') +
      '</ul>';
  }
  function countText(s) {
    const n = String(s || '').length;
    return n >= T.LIM.instruction * 0.8 ? n + '/' + T.LIM.instruction : '';
  }
  function tagBtn(action, i, icon, label, title, extra) {
    return '<button class="tm-tag' + (extra || '') + '" type="button" data-action="' + action + '" data-index="' + i + '" aria-haspopup="menu" aria-label="' + esc(title + '：' + label) + '">' +
      MH.icon(icon) + '<span class="tm-tag-label" data-tag="' + action + '">' + esc(label) + '</span>' + MH.icon('chevron-down', 'tm-chev-d') + '</button>';
  }
  function modelLabel(s) {
    if (s.engine === 'pi') {
      const source = T.sourceOf(s.sourceConnectionId);
      const m = source && (source.models || []).find((x) => x.id === s.model);
      return (m && m.name) || s.model || '选择模型';
    }
    return s.model ? T.modelName(s.engine, s.model) : '默认模型';
  }
  function effortLabel(s) { return '强度 ' + MH.effortLabel(s.effort); }
  function toolBtn(action, i, icon, label, why) {
    return '<button class="icon-btn icon-btn-xs" type="button" data-action="' + action + '" data-index="' + i + '" aria-label="' + esc(label) + '" data-tip="' + esc(why || label) + '"' +
      (why ? ' aria-disabled="true"' : '') + '>' + MH.icon(icon, 'ic-sm') + '</button>';
  }
  function stepItemHtml(s, i) {
    s = T.effectiveSpaceStep(s, T.currentSpace());
    const n = steps().length;
    const r = T.roleInfo(s.role);
    const effectiveMode = T.normalizeMode(s.engine, s.executionMode, !!s.memberId || !!s.spaceId || !!(s.memberSnapshot && s.memberSnapshot.spaceId));
    const b = T.boundaryOf(effectiveMode, s.engine);
    const problem = s.engine ? T.agentProblem(s.engine) || T.stepSourceProblem(s) : '';
    const err = ed.errors['step' + i];
    const a = s.engine ? T.agentOf(s.engine) : null;
    const note = !s.engine ? '还没有选择' : problem ? problem.replace(MH.engineName(s.engine) + ' ', '') : a && a.state === 'unknown' ? '正在检测' : (a && a.version) || '已就绪';
    const write = effectiveMode === 'project' || effectiveMode === 'full';
    const full = n >= T.MAX_STEPS;
    const duty = r ? r.duty : s.role ? '自定义角色：在下面的指令里写清这一步要做什么' : '还没有角色：选一个角色，或在下面的指令里写清这一步要做什么';
    // 上移、下移遇到小组：组里的成员移到组边上时离开小组；组外的成员整体越过小组
    const list = steps(), up = list[i - 1], down = list[i + 1];
    const gname = (x) => '「' + (String(x.group || '').trim() || '小组') + '」';
    const upLabel = s._g ? (up && up._g === s._g ? '上移这一步' : '移出小组' + gname(s) + '，排在小组前面') : (up && up._g ? '移到小组' + gname(up) + '前面' : '上移这一步');
    const downLabel = s._g ? (down && down._g === s._g ? '下移这一步' : '移出小组' + gname(s) + '，排在小组后面') : (down && down._g ? '移到小组' + gname(down) + '后面' : '下移这一步');
    return '<li class="tm-step' + (err ? ' has-err' : '') + (s._g ? ' is-member' : '') + '" data-key="' + s._k + '" data-index="' + i + '">' +
      '<div class="tm-step-rail" aria-hidden="true"><span class="tm-step-no">' + (i + 1) + '</span></div>' +
      '<article class="tm-step-card" aria-label="第 ' + (i + 1) + ' 步' + (s.role ? '：' + esc(s.role) : '') + (s._g ? '（小组' + esc(gname(s)) + '的成员，与组里其他成员同时进行）' : '') + '">' +
      '<div class="tm-step-head">' +
      '<button class="tm-agent" type="button" data-action="tm-ed-agent" data-index="' + i + '" aria-haspopup="menu" aria-label="' + esc('第 ' + (i + 1) + ' 步的智能体：' + (s.engine ? MH.engineName(s.engine) : '未选择') + '，点击更换') + '">' +
      MH.tile(s.engine || 'mh', 32, problem ? 'is-offline' : '') +
      '<span class="tm-agent-text"><span class="tm-agent-name">' + esc(s.engine ? MH.engineName(s.engine) : '选择智能体') + '</span>' +
      '<span class="tm-agent-note' + (problem || !s.engine ? ' is-warn' : '') + '">' + esc(note) + '</span></span>' + MH.icon('chevron-down', 'tm-chev-d') + '</button>' +
      '<button class="tm-role' + (s.role ? '' : ' is-empty') + '" type="button" data-action="tm-ed-role" data-index="' + i + '" aria-haspopup="menu" aria-label="' + esc('第 ' + (i + 1) + ' 步的角色：' + (s.role || '未设定') + '，点击更换') + '">' +
      MH.icon(r ? r.icon : 'user', 'ic-sm') + '<span>' + esc(s.role || '设定角色') + '</span>' + MH.icon('chevron-down', 'tm-chev-d') + '</button>' +
      '<span class="tm-step-tools">' +
      toolBtn('tm-ed-up', i, 'arrow-up', upLabel, i === 0 && !s._g ? '已经是第一步' : '') +
      toolBtn('tm-ed-down', i, 'arrow-down', downLabel, i === n - 1 && !s._g ? '已经是最后一步' : '') +
      toolBtn('tm-ed-dup', i, 'copy', '复制这一步', full ? '最多 ' + T.MAX_STEPS + ' 步' : '') +
      toolBtn('tm-ed-del', i, 'trash', '删除这一步', n <= 1 ? '至少保留一步' : '') + '</span></div>' +
      '<div class="tm-step-lines">' +
      '<p class="tm-duty">' + esc(duty) + '</p>' +
      (s.memberId ? '<p class="tm-duty">引擎、模型、强度和执行方式由空间成员配置决定；成员说明由后端追加一次。</p>' : '') +
      '<p class="tm-bound' + (write ? ' is-write' : '') + '">' + MH.icon(b.icon, 'ic-sm') + esc(b.text) + '</p>' +
      (problem ? '<p class="tm-warn">' + MH.icon('alert-triangle') + '<span>' + esc(problem) + '，运行到这一步会失败。</span>' +
        '<a class="link-btn" href="#/settings/agents/' + esc(s.engine) + '">去设置</a></p>' : '') +
      (err ? '<p class="tm-field-err" role="alert">' + MH.icon('alert-circle', 'ic-sm') + esc(err) + '</p>' : '') + '</div>' +
      '<div class="tm-tags" role="group" aria-label="第 ' + (i + 1) + ' 步的运行设置">' +
      (T.currentSpace() || s.memberId ? tagBtn('tm-ed-member', i, 'users', (T.spaceMember(s, T.currentSpace()) || {}).name || (s.memberId ? '原成员不可用' : '不绑定空间成员'), '空间成员') : '') +
      tagBtn('tm-ed-mode', i, (MH.MODE_INFO[effectiveMode] || MH.MODE_INFO.project).icon, MH.modeLabel(effectiveMode), '执行方式', write ? ' is-write' : '') +
      (s.engine === 'pi' ? tagBtn('tm-ed-source', i, 'link', T.sourceLabel(s), '模型来源', !s.sourceConnectionId ? ' is-off' : '') : '') +
      tagBtn('tm-ed-model', i, 'layers', modelLabel(s), '模型', s.engine ? '' : ' is-off') +
      tagBtn('tm-ed-effort', i, 'gauge', effortLabel(s), '思考强度', s.engine ? '' : ' is-off') + '</div>' +
      '<div class="tm-ins-wrap">' +
      '<div class="tm-ins-head"><label class="tm-ins-label" for="tm-ins-' + s._k + '">指令</label>' +
      (r && s.instruction.trim() !== r.instruction ? '<button class="quiet-btn" type="button" data-action="tm-ed-preset" data-index="' + i + '" data-tip="换回「' + esc(r.id) + '」角色的推荐指令">恢复推荐指令</button>' : '') + '</div>' +
      '<textarea class="tm-ins" id="tm-ins-' + s._k + '" data-field="instruction" data-index="' + i + '" rows="2" maxlength="' + T.LIM.instruction + '" spellcheck="false" placeholder="写清这一步要做什么、不能做什么">' + esc(s.instruction) + '</textarea>' +
      '<div class="tm-ins-foot"><span>运行时会在指令后面附上「' + esc(T.TASK_LABEL) + '」和你写的任务</span><span class="tm-ins-count" data-count="' + i + '">' + countText(s.instruction) + '</span></div>' +
      '</div></article></li>';
  }
  function insertRowHtml(pos, last) {
    const n = steps().length;
    const full = n >= T.MAX_STEPS;
    const why = full ? '最多 ' + T.MAX_STEPS + ' 步' : '';
    if (last) {
      return '<li class="tm-add-row" role="presentation"><div class="tm-step-rail" aria-hidden="true"><span class="tm-step-no is-add">' + MH.icon('plus', 'ic-sm') + '</span></div>' +
        '<button class="tm-add" type="button" data-action="tm-ed-insert" data-index="' + pos + '"' + (why ? ' aria-disabled="true" data-tip="' + why + '"' : '') + '>' +
        MH.icon('plus') + '添加成员<span class="tm-add-note">' + (full ? '已达到 ' + T.MAX_STEPS + ' 步上限' : '还可以添加 ' + (T.MAX_STEPS - n) + ' 步') + '</span></button></li>';
    }
    // 两位成员之间：插入一步，或者切换「先后接力 / 同时进行」
    const list = steps(), a = list[pos - 1], b = list[pos];
    const together = !!(a && b && a._g && a._g === b._g);
    const link = a && b ? '<button class="tm-link" type="button" data-action="tm-ed-link" data-index="' + pos + '" data-tip="' +
      esc(together ? '改成先后接力：第 ' + (pos + 1) + ' 步等前面的成员完成后再开始' : '让第 ' + pos + ' 步和第 ' + (pos + 1) + ' 步同时进行：拿到同样的上文，都完成后一起交给下一步') + '">' +
      MH.icon(together ? 'arrow-down' : 'split') + (together ? '改为先后接力' : '同时进行') + '</button>' : '';
    return '<li class="tm-ins-row' + (together ? ' is-in' : '') + '" role="presentation"><button class="tm-ins-btn" type="button" data-action="tm-ed-insert" data-index="' + pos + '"' +
      ' aria-label="在第 ' + pos + ' 步和第 ' + (pos + 1) + ' 步之间插入一步" data-tip="' + (why || (together ? '在小组里加一位成员' : '在这里插入一步')) + '"' + (why ? ' aria-disabled="true"' : '') + '>' + MH.icon('plus') + '</button>' + link + '</li>';
  }
  /** 一个小组：浅底的分组框，里面是同时进行的成员；组名可以直接改 */
  function groupBoxHtml(g) {
    const list = steps(), first = list[g.start], name = first.group || '';
    const err = ed.errors['grp' + g.start];
    const note = g.idx.length > 1 ? capNote(g) : '';
    let inner = '';
    g.idx.forEach((i, j) => { inner += stepItemHtml(list[i], i) + (j < g.idx.length - 1 ? insertRowHtml(i + 1, false) : ''); });
    const nextIdx = g.end + 1 < list.length ? g.end + 1 : -1;
    const hand = nextIdx >= 0 ? '都完成后，结果一起交给第 ' + (nextIdx + 1) + ' 步' + (list[nextIdx].role ? '「' + list[nextIdx].role + '」' : '') + '。' : '都完成后，团队结束。';
    return '<li class="tm-grp' + (err ? ' has-err' : '') + '" data-key="g:' + first._k + '" data-index="' + g.start + '">' +
      '<div class="tm-grp-head">' +
      '<div class="tm-step-rail" aria-hidden="true"><span class="tm-grp-ic">' + MH.icon('split') + '</span></div>' +
      '<div class="tm-grp-titles">' +
      '<div class="tm-grp-line"><label class="sr-only" for="tm-grp-' + first._g + '">小组名称</label>' +
      '<input class="tm-grp-name" id="tm-grp-' + first._g + '" data-field="group" data-index="' + g.start + '" value="' + esc(name) + '" maxlength="' + T.LIM.group + '" placeholder="给小组起个名字" autocomplete="off" spellcheck="false"' + (err ? ' aria-invalid="true"' : '') + '>' +
      '<span class="tm-grp-count">' + g.idx.length + ' 位同时进行</span>' +
      '<button class="btn btn-ghost btn-sm tm-grp-off" type="button" data-action="tm-ed-ungroup" data-index="' + g.start + '" data-tip="组里的成员改回从上到下依次执行">' + MH.icon('arrow-down') + '改回先后接力</button></div>' +
      '<p class="tm-grp-note">这几位拿到同样的上文，同时开始各自的工作；' + esc(hand) + '</p>' +
      (note ? '<p class="tm-grp-cap">' + MH.icon('info', 'ic-sm') + '<span>' + esc(note) + '</span></p>' : '') +
      (err ? '<p class="tm-field-err" role="alert">' + MH.icon('alert-circle', 'ic-sm') + '<span>' + esc(err) + '</span></p>' : '') +
      '</div></div>' +
      '<ol class="tm-grp-list">' + inner + '</ol></li>';
  }
  function stepsHtml() {
    const list = steps();
    if (!list.length) return insertRowHtml(0, true);
    const all = segs();
    let html = '';
    all.forEach((g, j) => {
      html += g.key ? groupBoxHtml(g) : stepItemHtml(list[g.start], g.start);
      html += insertRowHtml(g.end + 1, j === all.length - 1);
    });
    return html;
  }
  function headHtml() {
    const d = ed.draft;
    return '<header class="tm-ed-head">' + MH.tile('team', 32) +
      '<div class="tm-ed-titles">' +
      '<label class="sr-only" for="tm-name">团队名称</label>' +
      '<input class="tm-ed-name" id="tm-name" data-field="name" value="' + esc(d.name) + '" maxlength="' + T.LIM.name + '" placeholder="给团队起个名字" autocomplete="off" spellcheck="false">' +
      '<p class="tm-field-err" data-err="name" role="alert"' + (ed.errors.name ? '' : ' hidden') + '>' + MH.icon('alert-circle', 'ic-sm') + '<span>' + esc(ed.errors.name || '') + '</span></p>' +
      '<label class="sr-only" for="tm-desc">团队说明</label>' +
      '<textarea class="tm-ed-desc" id="tm-desc" data-field="desc" rows="1" maxlength="' + T.LIM.desc + '" placeholder="一句话说明这个团队适合做什么（可选）" spellcheck="false">' + esc(d.desc) + '</textarea>' +
      '</div>' +
      '<div class="tm-ed-actions"><button class="btn btn-secondary btn-sm" type="button" data-action="tm-ed-auto-start">自动审查接力</button><button class="btn btn-primary btn-sm" type="button" data-action="tm-ed-start">' + MH.icon('play') + '用这个团队开始任务</button></div>' +
      '</header>';
  }
  function footHtml() {
    return '<footer class="tm-ed-foot">' +
      '<span class="tm-ed-foot-note">' + MH.icon('info', 'ic-sm') + '改动会自动保存，只影响之后开始的任务</span>' +
      '<span class="grow"></span>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-action="tm-ed-copy"' + T.disabledAttr(M.teams().length >= T.MAX_TEAMS ? '最多 ' + T.MAX_TEAMS + ' 个团队' : '') + '>' + MH.icon('copy') + '复制团队</button>' +
      '<button class="btn btn-ghost btn-danger btn-sm" type="button" data-action="tm-ed-delete">' + MH.icon('trash') + '删除团队</button>' +
      '</footer>';
  }
  function notFoundHtml() {
    return '<div class="page-scroll"><div class="page-wrap is-narrow tm-page">' + crumbsHtml(false) +
      '<div class="mh-empty tm-missing"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('users') + '</div><div class="mh-empty-title empty-title">找不到这个团队</div>' +
      '<div class="mh-empty-desc empty-desc">它可能已经被删除，或者链接不完整。</div>' +
      '<div class="mh-empty-actions"><a class="btn btn-secondary btn-sm" href="#/teams">返回协作团队</a></div></div></div></div>';
  }
  function bodyHtml() {
    return crumbsHtml(true) + headHtml() +
      '<section class="tm-preview" aria-label="接力顺序">' + previewHtml() + '</section>' +
      '<section class="tm-members" aria-labelledby="tm-members-title"><div class="sect-head">' +
      '<h2 class="sect-title" id="tm-members-title">成员' + T.region('count', countHtml(), 'span', 'class="count"') + '</h2>' +
      '<span class="sect-note">从上到下依次执行，相邻的成员可以设为同时进行；最多 ' + T.MAX_STEPS + ' 步</span></div>' +
      T.region('steps', stepsHtml(), 'ol', 'class="tm-timeline"') + '</section>' +
      footHtml() + '<div class="sr-only" aria-live="polite" data-live></div>';
  }

  T.editorTitle = function (id) {
    if (ed && ed.id === id) return ed.draft.name.trim() || '未命名团队';
    const t = M.teams().find((x) => x.id === id);
    return t ? t.name : '协作团队';
  };
  T.editorHtml = function (id) {
    const team = M.teams().find((t) => t.id === id);
    if (!team) { ed = null; return notFoundHtml(); }
    ed = drafts.get(id) || { id, draft: T.clone(team), saved: JSON.stringify(T.cleanTeam(team)), status: 'saved', invalid: '', error: '', errors: {}, timer: null, saving: false, again: false, inflight: null, root: null, deleting: false };
    ed.draft.steps.forEach((s) => { s._k = newKey(); s.instruction = s.instruction || ''; });
    if (!drafts.has(id) || !ed.draft.steps.every((s) => '_g' in s)) adoptGroups(ed.draft.steps);
    return '<div class="page-scroll"><div class="page-wrap is-narrow tm-page tm-editor">' + bodyHtml() + '</div></div>';
  };

  /* ================= 局部绘制 ================= */
  const root = () => (ed && ed.root) || null;
  function grow(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight + 2, ta.classList.contains('tm-ed-desc') ? 160 : 520) + 'px';
  }
  function growAll() { if (root()) MH.$$('textarea', root()).forEach(grow); }
  function paintSave() { T.patch(T.R(root(), 'save'), saveHtml()); }
  function paintPreview() { T.patch(T.R(root(), 'preview-pipe'), previewPipeHtml()); T.patch(T.R(root(), 'count'), countHtml()); }
  function focusStep(index, action) {
    const el = root() && root().querySelector('[data-action="' + action + '"][data-index="' + index + '"]');
    if (el) { el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  }
  /** 重画成员列表；animate 时用 FLIP：其余成员滑到新位置，新成员淡入 */
  function paintSteps(focus, animate) {
    const host = T.R(root(), 'steps');
    if (!host) return;
    const draw = () => { host._tmHtml = null; T.patch(host, stepsHtml()); growAll(); };
    // 只对每一步做 FLIP（分组框随内容直接到位；分组框和组内成员同时位移会叠加）
    if (animate) T.flip(host, '.tm-step', 'data-key', draw); else draw();
    if (focus) focusStep(focus.index, focus.action);
  }
  function paintStep(i, refocus) {
    const li = root() && root().querySelector('.tm-step[data-index="' + i + '"]');
    if (!li || !steps()[i]) { paintSteps(refocus ? { index: i, action: refocus } : null); return; }
    const box = document.createElement('ol');
    box.innerHTML = stepItemHtml(steps()[i], i);
    const fresh = box.firstElementChild;
    li.replaceWith(fresh);
    const host = T.R(root(), 'steps');
    if (host) host._tmHtml = null;
    grow(fresh.querySelector('textarea'));
    if (refocus) { const b = fresh.querySelector('[data-action="' + refocus + '"]'); if (b) b.focus({ preventScroll: true }); }
  }
  function paintNameErr() {
    const el = root() && root().querySelector('[data-err="name"]');
    if (!el) return;
    el.hidden = !ed.errors.name;
    el.querySelector('span').textContent = ed.errors.name || '';
    const input = root().querySelector('#tm-name');
    if (input) input.setAttribute('aria-invalid', ed.errors.name ? 'true' : 'false');
  }
  function announce(text) { const el = root() && root().querySelector('[data-live]'); if (el) el.textContent = text; }
  /* 模型目录到了以后只改标签文字，不重建按钮（菜单可能正挂在按钮上） */
  function paintTagLabels() {
    if (!root()) return;
    steps().forEach((s, i) => {
      const m = root().querySelector('.tm-step[data-index="' + i + '"] [data-tag="tm-ed-model"]');
      if (m) m.textContent = modelLabel(s);
      const e = root().querySelector('.tm-step[data-index="' + i + '"] [data-tag="tm-ed-effort"]');
      if (e) e.textContent = effortLabel(s);
      const source = root().querySelector('.tm-step[data-index="' + i + '"] [data-tag="tm-ed-source"]');
      if (source) source.textContent = T.sourceLabel(s);
    });
  }

  /* ================= 校验与自动保存 ================= */
  function validate(draft) {
    const errors = {};
    if (!draft.name.trim()) errors.name = '请填写团队名称';
    draft.steps.forEach((s, i) => { if (!s.engine) errors['step' + i] = '请为这一步选择智能体'; });
    if (!draft.steps.length) errors.steps = '至少需要一步';
    // 并行小组：至少两位成员；要有组名，而且组名不能重复（后端按「相邻且同名」认组，同名会被合并或拆错）
    const names = new Set();
    T.segmentsOf(draft.steps, groupKeyOf).forEach((g) => {
      if (!g.key) return;
      const name = String(draft.steps[g.start].group || '').trim();
      let err = '';
      if (g.idx.length < 2) err = '小组「' + (name || '未命名') + '」只有一位成员。至少两位成员才能同时进行：把相邻的成员也设为同时进行，或者改回先后接力';
      else if (!name) err = '给这个小组起个名字';
      else if (names.has(name)) err = '已经有一个叫「' + name + '」的小组了。小组按名字区分，请换个名字';
      if (name) names.add(name);
      if (err) errors['grp' + g.start] = err;
    });
    return errors;
  }
  function stepErrSig(errs) { return Object.keys(errs).filter((k) => k.startsWith('step') || k.startsWith('grp')).sort().map((k) => k + '=' + errs[k]).join('|'); }
  function changed() {
    if (!ed) return;
    const me = ed;
    drafts.set(me.id, me);
    const before = stepErrSig(ed.errors);
    ed.errors = validate(ed.draft);
    paintNameErr();
    if (stepErrSig(ed.errors) !== before) paintSteps();
    clearTimeout(ed.timer);
    ed.status = 'pending';
    paintSave();
    ed.timer = setTimeout(() => { me.timer = null; save(me); }, 600);
  }
  /** 保存某个编辑器的草稿（不一定是当前页面上的那个：离开页面后仍会在后台保存完） */
  function save(me) {
    if (!me || me.deleting) return Promise.resolve();
    clearTimeout(me.timer);
    me.timer = null;
    me.errors = validate(me.draft);
    if (me === ed) paintNameErr();
    const first = Object.values(me.errors)[0];
    if (first) { me.status = 'invalid'; me.invalid = first; if (me === ed) paintSave(); return Promise.resolve(); }
    const clean = T.cleanTeam(me.draft);
    const json = JSON.stringify(clean);
    if (me.saving) { me.again = true; return me.inflight; }
    if (json === me.saved) { me.status = 'saved'; drafts.delete(me.id); if (me === ed) paintSave(); return Promise.resolve(); }
    drafts.set(me.id, me);
    me.saving = true;
    me.status = 'saving';
    if (me === ed) paintSave();
    me.inflight = T.upsertTeam(clean).then(() => {
      me.saved = json;
      me.error = '';
      me.status = 'saved';
    }).catch((err) => {
      me.error = T.errText(err);
      me.status = 'error';
    }).then(() => {
      me.saving = false;
      if (me.again) { me.again = false; return save(me); }
      if (me.deleting) return;
      if (me.status === 'saved' && JSON.stringify(T.cleanTeam(me.draft)) !== me.saved) return save(me);
      if (me.status === 'saved') drafts.delete(me.id);
      if (me === ed) {
        paintSave();
        if (MH.state.route.name === 'teams') document.title = T.editorTitle(me.id) + ' · 彗心';
        MH.tabs.render();
      } else if (me.status === 'error') {
        MH.toast('团队「' + me.draft.name + '」未保存：' + me.error, { action: { label: '返回重试', run: () => MH.go('#/teams/' + encodeURIComponent(me.id)) } });
      }
    });
    return me.inflight;
  }
  /** 离开或开始任务前把没保存的改动写回去 */
  async function flush(me) {
    if (!me) return;
    if (me.timer || JSON.stringify(T.cleanTeam(me.draft)) !== me.saved) await save(me);
    else if (me.saving && me.inflight) await me.inflight;
  }

  /* ================= 菜单 ================= */
  function memberMenu(el, i) {
    const s = steps()[i], space = T.currentSpace();
    const selected = T.spaceMember(s, space);
    const items = [{ id: '', title: '不绑定空间成员', desc: '使用这一步的智能体和运行设置', checked: !s.memberId }].concat((space && space.members || []).map(member => ({ id: member.id, title: member.name, desc: [member.role, MH.engineName(member.engine)].filter(Boolean).join(' · '), checked: selected?.id === member.id })));
    MH.menu.open(el, { items, width: 340, label: '选择空间成员', onSelect: item => {
      s.memberId = item.id || null;
      s.memberSpaceId = item.id ? space.id : null;
      Object.assign(s, T.effectiveSpaceStep(s, space));
      later(() => { changed(); paintStep(i, 'tm-ed-member'); paintPreview(); });
    } });
  }
  function agentMenu(el, i) {
    const s = steps()[i];
    const agents = M.agents();
    const items = agents.length ? agents.map((a) => ({
      id: a.id, title: a.name, desc: T.agentDesc(a), keywords: a.id,
      icon: MH.tile(a.id, 24, a.state === 'missing' ? 'is-offline' : ''),
      checked: s.engine === a.id, disabled: a.state === 'missing',
      meta: a.state === 'login' ? '<span class="status-text is-wait">需登录</span>' : a.state === 'missing' ? '<span class="t-4">未安装</span>' : a.state === 'unknown' ? '<span class="spinner spinner-sm"></span>' : ''
    })) : [{ id: '__none', title: '没有启用的智能体', desc: '在设置里安装或启用后再选择', disabled: true }];
    items.push({ type: 'sep' }, { id: '__manage', title: '管理智能体', icon: MH.icon('gear') });
    MH.menu.open(el, {
      items, width: 360, label: '选择智能体', search: agents.length > 7, placeholder: '搜索智能体',
      onSelect: (it) => {
        if (it.id === '__manage') { MH.go('#/settings/agents'); return; }
        if (!it.id || it.id.startsWith('__') || it.id === s.engine) return;
        s.engine = it.id;
        s.executionMode = T.normalizeMode(s.engine, s.executionMode);
        s.model = null;
        s.effort = null;
        delete s.sourceConnectionId; delete s.sourceConnectionRevision;
        later(() => { changed(); paintStep(i, 'tm-ed-agent'); paintPreview(); announce('第 ' + (i + 1) + ' 步改由 ' + MH.engineName(it.id) + ' 负责'); });
      }
    });
  }
  function applyRole(s, role) {
    const r = T.roleInfo(role);
    const auto = T.isPresetText(s.instruction);
    s.role = role;
    if (r && auto) { s.instruction = r.instruction; s.executionMode = T.normalizeMode(s.engine, r.mode); }
  }
  function roleMenu(el, i) {
    const s = steps()[i];
    const custom = s.role && !T.ROLES.some((r) => r.id === s.role);
    const items = T.ROLES.map((r) => ({
      id: r.id, title: r.id, desc: r.duty + ' · 默认' + MH.modeLabel(r.mode), icon: MH.icon(r.icon), checked: s.role === r.id
    }));
    items.push({ id: '__resource-role', title: '应用资源库角色…', desc: '从个人角色文件替换本步指令', icon: MH.icon('folder') });
    items.push({ type: 'sep' }, { id: '__custom', title: custom ? '修改自定义角色「' + s.role + '」' : '自定义角色…', desc: '自己起一个角色名，最多 ' + T.LIM.role + ' 个字', icon: MH.icon('pencil'), checked: custom ? true : undefined });
    if (s.role) items.push({ id: '__clear', title: '不设角色', icon: MH.icon('x') });
    MH.menu.open(el, {
      items, width: 340, label: '选择角色',
      onSelect: (it) => {
        if (it.id === '__resource-role') {
          const me = ed;
          const current = () => ed === me && el.isConnected && steps()[i] === s;
          M.loadResourceProfiles(null).then(({ roles }) => {
            if (!current()) return;
            const rows = roles.map(role => ({ id: role.id, title: role.name, resource: role }));
            if (!rows.length) rows.push({ id: '__none', title: '个人资源库中还没有角色文件', disabled: true });
            MH.menu.open(el, { items: rows, label: '从个人角色文件替换本步指令', onSelect: row => {
              if (!row.resource || !current()) return;
              M.readResourceProfile(row.resource, null).then(profile => {
                if (!current()) return;
                s.role = profile.name.slice(0, T.LIM.role);
                s.instruction = profile.brief;
                changed(); paintStep(i, 'tm-ed-role'); paintPreview();
              }).catch(err => { if (current()) MH.toast(err.message); });
            } });
          }).catch(err => { if (current()) MH.toast(err.message); });
          return;
        }
        if (it.id === '__custom') { later(() => customRole(i)); return; }
        if (it.id === '__clear') s.role = '';
        else if (it.id === s.role) return;
        else applyRole(s, it.id);
        later(() => { changed(); paintStep(i, 'tm-ed-role'); paintPreview(); });
      }
    });
  }
  function customRole(i) {
    const s = steps()[i];
    const li = root() && root().querySelector('.tm-step[data-index="' + i + '"]');
    const btn = li && li.querySelector('[data-action="tm-ed-role"]');
    if (!btn) return;
    const input = document.createElement('input');
    input.className = 'input tm-role-input';
    input.maxLength = T.LIM.role;
    input.value = s.role || '';
    input.placeholder = '角色名，例如：文档';
    input.setAttribute('aria-label', '第 ' + (i + 1) + ' 步的自定义角色名');
    btn.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const commit = (keep) => {
      if (done) return;
      done = true;
      const v = input.value.trim().slice(0, T.LIM.role);
      if (keep && v !== (s.role || '')) { applyRole(s, v); changed(); }
      paintStep(i, 'tm-ed-role');
      paintPreview();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); commit(true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commit(false); }
    });
    input.addEventListener('blur', () => commit(true));
  }
  function modeMenu(el, i) {
    const s = steps()[i];
    const items = T.modeOptions(s.engine).map((k) => ({
      id: k, title: MH.MODE_INFO[k].label, desc: T.stepModeProblem({ engine: s.engine, executionMode: k }) || (s.engine === 'pi' && k === 'read-only' ? T.boundaryOf(k, 'pi').text : MH.MODE_INFO[k].desc), icon: MH.icon(MH.MODE_INFO[k].icon),
      disabled: !!T.stepModeProblem({ engine: s.engine, executionMode: k }),
      checked: T.normalizeMode(s.engine, s.executionMode) === k, meta: k === 'read-only' || k === 'native' ? '' : '<span class="tm-meta-write">会改文件</span>'
    }));
    MH.menu.open(el, {
      items, width: 340, label: '执行方式',
      onSelect: (it) => {
        const problem = T.stepModeProblem({ engine: s.engine, executionMode: it.id });
        if (problem) { MH.toast(problem); return; }
        if (it.id === s.executionMode) return;
        s.executionMode = it.id;
        later(() => { changed(); paintStep(i, 'tm-ed-mode'); });
      }
    });
  }
  async function sourceMenu(el, i) {
    const s = steps()[i], me = ed;
    if (!s || s.engine !== 'pi') return;
    me.sourcePickerPending = true;
    try { await M.loadModelSources(); } catch (e) { MH.toast('无法读取模型来源，请重试'); return; }
    finally { me.sourcePickerPending = false; }
    if (ed !== me || steps()[i] !== s || !el.isConnected) return;
    const items = (M.modelSources || []).map((source) => ({ id: source.id, title: source.name || source.id,
      desc: '已登记 · ' + (source.models || []).length + ' 个模型', checked: s.sourceConnectionId === source.id && s.sourceConnectionRevision === source.revision }));
    if (!items.length) items.push({ id: '__none', title: '还没有模型来源', disabled: true });
    items.push({ type: 'sep' }, { id: '__manage', title: '管理模型来源', icon: MH.icon('gear') });
    MH.menu.open(el, { items, width: 340, label: '这一步的模型来源', onSelect(it) {
      if (it.id === '__manage') { MH.go('#/settings/model-sources'); return; }
      const source = T.sourceOf(it.id);
      if (!source || ed !== me || steps()[i] !== s) return;
      T.selectStepSource(s, source);
      later(() => { if (ed === me) { changed(); paintStep(i, 'tm-ed-source'); } });
    } });
  }
  const loadingItem = (text) => ({ id: '__loading', title: text, icon: '<span class="spinner spinner-sm"></span>', disabled: true });
  const templateCatalog = engine => engine === 'codex' && M.modelCatalog ? M.modelCatalog(engine, null, null) : M.models[engine];
  function modelItems(s) {
    if (s.engine === 'pi') {
      const source = T.sourceOf(s.sourceConnectionId);
      if (!source) return [{ id: '__source', title: '先选择这一步的模型来源', disabled: true }];
      return (source.models || []).map((model) => { const m = typeof model === 'string' ? { id: model } : model;
        return { id: m.id, title: m.name || m.id, checked: s.model === m.id, desc: '来自 ' + (source.name || source.id) }; });
    }
    const cat = templateCatalog(s.engine);
    const name = MH.engineName(s.engine);
    const cur = cat && cat.currentModel ? '（现在是 ' + T.modelName(s.engine, cat.currentModel) + '）' : '';
    const out = [{ id: '__default', title: '默认', desc: '沿用 ' + name + ' 的默认模型' + cur, checked: !s.model }];
    if (!cat || cat.status === 'loading') { out.push({ type: 'sep' }, loadingItem('正在读取模型列表…')); return out; }
    if (s.engine === 'codex' && cat.identityVerification === 'pending') {
      out.push({ type: 'sep' }, loadingItem('正在核对当前 Codex 接入'), { id: '__retry', title: '重新读取', icon: MH.icon('refresh') });
      return out;
    }
    const models = cat.models || [];
    const err = T.catalogError(cat);
    if (models.length) {
      out.push({ type: 'sep' });
      models.forEach((m) => out.push({ id: m.id, title: m.name || m.model || m.id, desc: m.description || (m.isDefault ? '目录里的默认模型' : ''), keywords: m.id + ' ' + (m.model || ''), checked: s.model === m.id || s.model === m.model }));
    }
    if (s.model && !models.some((m) => m.id === s.model || m.model === s.model)) {
      const issue = s.engine === 'codex' && M.codexModelSelectionIssue?.(s.model, null);
      out.push({ id: s.model, title: s.model, desc: issue || (s.engine === 'codex' ? '已有配置，当前目录未列出' : '目录里没有这个模型，运行时原样交给 ' + name), checked: true, disabled: !!issue });
    }
    if (cat.status === 'error' || (!models.length && err)) {
      out.push({ type: 'sep' }, { id: '__err', title: '读取模型列表失败', desc: err || '未知原因', icon: MH.icon('alert-circle'), disabled: true }, { id: '__retry', title: '重新读取', icon: MH.icon('refresh') });
    } else if (!models.length) out.push({ type: 'sep' }, { id: '__none', title: name + ' 没有提供模型列表', desc: '保持默认即可', disabled: true });
    return out;
  }
  function effortItems(s) {
    if (s.engine === 'pi') return [{ id: '__default', title: '默认', desc: '沿用这一步模型的默认强度', checked: !s.effort }];
    const cat = M.models[s.engine];
    const m = T.effectiveModel(s.engine, s.model);
    const list = (m && m.supportedEfforts) || [];
    const out = [{ id: '__default', title: '默认', desc: m && m.defaultEffort ? '沿用模型默认（' + MH.effortLabel(m.defaultEffort) + '）' : '沿用模型的默认强度', checked: !s.effort }];
    if (!cat || cat.status === 'loading') { out.push({ type: 'sep' }, loadingItem('正在读取可选强度…')); return out; }
    if (list.length) {
      out.push({ type: 'sep' });
      list.forEach((e) => out.push({ id: e.id, title: MH.effortLabel(e.id), desc: T.EFFORT_DESC[String(e.id).toLowerCase()] || '', checked: s.effort === e.id }));
    } else out.push({ type: 'sep' }, { id: '__none', title: T.catalogError(cat) ? '读不到可选强度' : '这个模型没有可选强度', desc: T.catalogError(cat) || '', disabled: true });
    if (s.effort && !list.some((e) => e.id === s.effort)) out.push({ id: s.effort, title: MH.effortLabel(s.effort), desc: '当前模型的列表里没有这一档', checked: true });
    return out;
  }
  function catalogMenu(el, i, kind) {
    const s = steps()[i];
    if (!s || !s.engine) { MH.toast('先为这一步选择智能体'); return; }
    if (s.engine === 'pi' && !T.sourceOf(s.sourceConnectionId)) { sourceMenu(el, i); return; }
    const engine = s.engine;
    const open = (reopen) => {
      const items = kind === 'model' ? modelItems(s) : effortItems(s);
      MH.menu.open(el, {
        items, reopen, width: 340, label: kind === 'model' ? '选择模型' : '思考强度',
        search: kind === 'model' && items.length > 9, placeholder: '搜索模型',
        onSelect: (it) => {
          if (it.id === '__retry') { T.reloadModels(engine).then(() => { if (MH.menu.isOpen() && MH.menu.anchor() === el) open(true); }); later(() => open(true)); return false; }
          if (!it.id || (it.id.startsWith('__') && it.id !== '__default')) return false;
          const v = it.id === '__default' ? null : it.id;
          if (kind === 'model') {
            if (engine === 'codex' && v && !modelItems(s).some(row => row.id === v && !row.disabled)) { MH.toast('模型目录已变化，请重新选择'); return; }
            if (v === s.model) return;
            s.model = v;
            const m = T.effectiveModel(engine, v);
            if (s.effort && m && m.supportedEfforts && m.supportedEfforts.length && !m.supportedEfforts.some((e) => e.id === s.effort)) s.effort = null;
          } else {
            if (v === s.effort) return;
            s.effort = v;
          }
          later(() => { changed(); paintStep(i, kind === 'model' ? 'tm-ed-model' : 'tm-ed-effort'); });
        }
      });
    };
    open(false);
    const cat = templateCatalog(engine);
    if (engine !== 'pi' && (!cat || cat.status !== 'ready' || !(cat.models && cat.models.length))) {
      M.loadModels(engine, null, null, { discover: true }).then(() => { if (MH.menu.isOpen() && MH.menu.anchor() === el) open(true); }).catch(() => {});
    }
  }

  /* ================= 动作 ================= */
  const onEditor = (fn) => function (el, e) { if (ed && root() && root().contains(el)) fn(el, e); };
  const onStepConfig = fn => onEditor(el => { const s = steps()[+el.dataset.index]; if (s && s.memberId) { MH.toast('此设置跟随空间成员；请在空间设置中修改，或先解除成员绑定'); return; } fn(el); });
  A['tm-ed-member'] = onEditor((el) => memberMenu(el, +el.dataset.index));
  A['tm-ed-agent'] = onStepConfig((el) => agentMenu(el, +el.dataset.index));
  A['tm-ed-role'] = onEditor((el) => roleMenu(el, +el.dataset.index));
  A['tm-ed-mode'] = onStepConfig((el) => modeMenu(el, +el.dataset.index));
  A['tm-ed-model'] = onStepConfig((el) => catalogMenu(el, +el.dataset.index, 'model'));
  A['tm-ed-source'] = onStepConfig((el) => sourceMenu(el, +el.dataset.index));
  A['tm-ed-effort'] = onStepConfig((el) => catalogMenu(el, +el.dataset.index, 'effort'));
  A['tm-ed-preset'] = onEditor((el) => {
    const i = +el.dataset.index, s = steps()[i], r = s && T.roleInfo(s.role);
    if (!r) return;
    s.instruction = r.instruction;
    changed();
    paintStep(i);
    const ta = root().querySelector('.tm-step[data-index="' + i + '"] textarea');
    if (ta) ta.focus({ preventScroll: true });
  });
  function move(i, d) {
    const list = steps(), s = list[i], j = i + d, t = list[j];
    if (!s) return;
    const btn = d < 0 ? 'tm-ed-up' : 'tm-ed-down';
    // 组里的成员到了小组边上再往外移：位置不变，只是离开小组（排在小组外侧）
    if (s._g && !(t && t._g === s._g)) {
      const g = s._g, name = String(s.group || '').trim() || '小组';
      setGroup(s, '');
      const gone = dissolveIfSingle(g);
      changed();
      paintSteps({ index: i, action: btn }, true);
      paintPreview();
      announce('第 ' + (i + 1) + ' 步已移出小组「' + name + '」' + (gone ? '，小组只剩一位成员，已改回先后接力' : ''));
      return;
    }
    if (!t) return;
    // 组外的成员遇到小组：整体越过小组，不插进组里
    let to = j;
    if (!s._g && t._g) { const m = groupIdx(t._g); to = d < 0 ? m[0] : m[m.length - 1]; }
    list.splice(i, 1);
    list.splice(to, 0, s);
    changed();
    paintSteps({ index: to, action: d < 0 ? (to === 0 && !s._g ? 'tm-ed-down' : 'tm-ed-up') : (to === list.length - 1 && !s._g ? 'tm-ed-up' : 'tm-ed-down') }, true);
    paintPreview();
    announce('已移到第 ' + (to + 1) + ' 步');
  }
  A['tm-ed-up'] = onEditor((el) => move(+el.dataset.index, -1));
  A['tm-ed-down'] = onEditor((el) => move(+el.dataset.index, 1));
  A['tm-ed-dup'] = onEditor((el) => {
    const i = +el.dataset.index, list = steps();
    if (list.length >= T.MAX_STEPS || !list[i]) return;
    const c = T.clone(list[i]);
    c._k = newKey();
    list.splice(i + 1, 0, c);
    changed();
    paintSteps({ index: i + 1, action: 'tm-ed-agent' }, true);
    paintPreview();
    announce('已复制为第 ' + (i + 2) + ' 步');
  });
  A['tm-ed-del'] = onEditor(async (el) => {
    const i = +el.dataset.index, list = steps();
    if (list.length <= 1 || !list[i] || ed.leaving) return;
    const me = ed, target = list[i];
    // 先让这张卡淡出，再从列表里拿掉；其余成员随后滑上来。淡出期间就显示「正在保存」，免得看起来已经保存
    me.leaving = true;
    me.status = 'pending';
    paintSave();
    await T.leave(el.closest('.tm-step'));
    me.leaving = false;
    if (ed !== me) { save(me); return; }
    if (steps()[i] !== target) { changed(); return; }
    // 记下删除前每一步所在的小组：撤销时连同小组一起恢复（只剩一位成员的小组删除后会改回先后接力）
    const snap = new Map(list.map((x) => [x._k, [x._g, x.group]]));
    const gone = list.splice(i, 1)[0];
    const solo = gone._g && dissolveIfSingle(gone._g);
    changed();
    paintSteps({ index: Math.min(i, list.length - 1), action: 'tm-ed-agent' }, true);
    paintPreview();
    MH.toast('已删除第 ' + (i + 1) + ' 步' + (gone.role ? '「' + gone.role + '」' : '') + (solo ? '，小组只剩一位成员，已改回先后接力' : ''), {
      icon: 'trash', action: {
        label: '撤销', run: () => {
          if (ed !== me || steps().length >= T.MAX_STEPS) return;
          steps().splice(Math.min(i, steps().length), 0, gone);
          steps().forEach((x) => { const v = snap.get(x._k); if (v) { x._g = v[0]; x.group = v[1]; } });
          changed();
          paintSteps({ index: Math.min(i, steps().length - 1), action: 'tm-ed-agent' }, true);
          paintPreview();
        }
      }
    });
  });
  A['tm-ed-insert'] = onEditor((el) => {
    const pos = Math.max(0, Math.min(+el.dataset.index || 0, steps().length)), list = steps();
    if (list.length >= T.MAX_STEPS) return;
    const prev = list[pos - 1], next = list[pos];
    // 插在小组的两位成员之间：新成员也加入这个小组，同时进行时尽量换一个智能体
    const inside = !!(prev && next && prev._g && prev._g === next._g);
    const avoid = inside ? groupIdx(prev._g).map((k) => list[k].engine) : prev && prev.engine ? [prev.engine] : [];
    const s = T.newStep('', avoid);
    s._k = newKey();
    setGroup(s, inside ? prev._g : '', inside ? prev.group : null);
    list.splice(pos, 0, s);
    changed();
    paintSteps({ index: pos, action: 'tm-ed-role' }, true);
    paintPreview();
    announce('已插入第 ' + (pos + 1) + ' 步' + (inside ? '，加入小组「' + (String(prev.group || '').trim() || '小组') + '」' : '') + '，先为它选择角色');
  });
  /* 两位成员之间的「同时进行 / 改为先后接力」 */
  A['tm-ed-link'] = onEditor((el) => {
    const pos = +el.dataset.index, list = steps(), a = list[pos - 1], b = list[pos];
    if (!a || !b) return;
    if (a._g && a._g === b._g) {
      // 从这里拆开：后面的成员离开这个小组，自己够两位就另成一组；只剩一位的一边改回先后接力
      const g = a._g, after = groupIdx(g).filter((k) => k >= pos);
      const ng = after.length >= 2 ? newGroupKey() : '', nname = ng ? freshGroupName() : null;
      after.forEach((k) => setGroup(list[k], ng, nname));
      dissolveIfSingle(g);
      announce('第 ' + pos + ' 步和第 ' + (pos + 1) + ' 步改为先后接力');
    } else {
      // 合并：b（连同它所在的小组）并入 a 所在的小组；两边都不在小组里时新建一组
      let g = a._g, name = a.group;
      if (!g && b._g) { g = b._g; name = b.group; }
      if (!g) { g = newGroupKey(); name = freshGroupName(); }
      const join = (k) => setGroup(list[k], g, name);
      if (a._g && a._g !== g) groupIdx(a._g).forEach(join); else join(pos - 1);
      if (b._g && b._g !== g) groupIdx(b._g).forEach(join); else join(pos);
      announce('第 ' + pos + ' 步和第 ' + (pos + 1) + ' 步改为同时进行，小组「' + String(name || '').trim() + '」');
    }
    changed();
    paintSteps({ index: pos, action: 'tm-ed-link' }, true);
    paintPreview();
  });
  A['tm-ed-ungroup'] = onEditor((el) => {
    const s = steps()[+el.dataset.index];
    if (!s || !s._g) return;
    const name = String(s.group || '').trim() || '小组', m = groupIdx(s._g);
    m.forEach((k) => setGroup(steps()[k], ''));
    changed();
    paintSteps({ index: m[0], action: 'tm-ed-agent' }, true);
    paintPreview();
    announce('「' + name + '」的成员改回先后接力');
  });
  A['tm-ed-retry'] = onEditor(() => { save(ed); });
  A['tm-ed-start'] = onEditor(async () => {
    const me = ed;
    await flush(me);
    if (ed !== me) return;
    if (ed.status === 'invalid') { MH.toast('先改好再开始：' + ed.invalid); return; }
    if (ed.status === 'error') { MH.toast('团队还没保存成功：' + (ed.error || '请重试')); return; }
    T.startWith(ed.id);
  });
  A['tm-ed-auto-start'] = onEditor(async () => {
    const me=ed;await flush(me);if(ed!==me)return;
    if(ed.status==='invalid'||ed.status==='error'){MH.toast('先保存团队再开始：'+(ed.invalid||ed.error||'请重试'));return;}
    T.openReviewLoop(T.cleanTeam(ed.draft));
  });
  A['tm-ed-copy'] = onEditor(async () => {
    const me = ed;
    await flush(me);
    if (ed !== me) return;
    if (ed.status === 'invalid' || ed.status === 'error') { MH.toast('先保存团队再复制：' + (ed.invalid || ed.error || '请重试')); return; }
    const c = T.copyOf(T.cleanTeam(ed.draft));
    if (await T.createTeam(c, ed.id)) { MH.go('#/teams/' + encodeURIComponent(c.id)); MH.toast('已复制为「' + c.name + '」', { icon: 'check-circle' }); }
  });
  A['tm-ed-delete'] = onEditor(() => {
    const me = ed;
    const team = M.teams().find((t) => t.id === ed.id) || T.cleanTeam(ed.draft);
    T.confirmDelete(team, {
      before: async () => {
        me.deleting = true;
        clearTimeout(me.timer);
        me.timer = null;
        if (me.inflight) await me.inflight;
      },
      after: () => {
        drafts.delete(me.id);
        if (ed === me) MH.go('#/teams', { replace: true });
      },
      onError: () => { me.deleting = false; save(me); }
    });
  });

  /* ================= 挂载 ================= */
  function onInput(e) {
    const t = e.target;
    const f = t.dataset && t.dataset.field;
    if (!ed || !f) return;
    if (f === 'name') { ed.draft.name = t.value; MH.tabs.render(); }
    else if (f === 'desc') { ed.draft.desc = t.value; grow(t); }
    else if (f === 'group') {
      // 改组名：同一组的成员一起改（组靠 _g 认，不会因为名字临时重复而被拆开或合并）
      const s = steps()[+t.dataset.index];
      if (!s || !s._g) return;
      groupIdx(s._g).forEach((k) => { steps()[k].group = t.value; });
      paintPreview();
    }
    else if (f === 'instruction') {
      const i = +t.dataset.index, s = steps()[i];
      if (!s) return;
      s.instruction = t.value;
      grow(t);
      const c = root().querySelector('[data-count="' + i + '"]');
      if (c) c.textContent = countText(t.value);
    }
    changed();
  }
  function onKey(e) {
    const t = e.target;
    if ((MH.isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 's' || e.key === 'S')) {
      if (ed && !document.querySelector('.modal')) {
        e.preventDefault();
        flush(ed).then(() => { if (ed && ed.status === 'saved') MH.toast('团队配置已保存', { icon: 'check-circle' }); });
        return;
      }
    }
    if (t && t.id === 'tm-name' && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); const d = root().querySelector('#tm-desc'); if (d) d.focus(); }
    if (t && t.id === 'tm-desc' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); t.blur(); }
  }
  function adopt(team) {
    const wrap = root().querySelector('.tm-editor');
    if (!wrap) return;
    const ae = document.activeElement;
    if (ae && wrap.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return;
    ed.draft = T.clone(team);
    ed.draft.steps.forEach((s) => { s._k = newKey(); s.instruction = s.instruction || ''; });
    adoptGroups(ed.draft.steps);
    ed.saved = JSON.stringify(T.cleanTeam(team));
    ed.errors = {};
    wrap.innerHTML = bodyHtml();
    T.seedRegions(wrap);
    growAll();
  }
  function onSettings() {
    if (!ed || ed.saving || ed.deleting || !root()) return;
    const server = M.teams().find((t) => t.id === ed.id);
    if (!server) {
      const page = root().querySelector('.tm-page');
      if (page) { ed = null; page.outerHTML = notFoundHtml().replace(/^<div class="page-scroll">/, '').replace(/<\/div>$/, ''); }
      return;
    }
    const sj = JSON.stringify(T.cleanTeam(server));
    if (sj === ed.saved) return;
    if (ed.timer || JSON.stringify(T.cleanTeam(ed.draft)) !== ed.saved) return; // 本地还有没保存的修改：以本地为准
    adopt(server);
  }
  function onAgents() {
    if (!ed || !root()) return;
    ed.agentsDirty = true;
    if (MH.menu.isOpen() && root().contains(MH.menu.anchor())) return;
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT') && root().contains(ae)) { paintPreview(); return; }
    paintSteps();
    paintPreview();
    ed.agentsDirty = false;
  }
  function onModelSources() {
    if (!ed) return;
    ed.agentsDirty = true;
    // 来源菜单正等待列表时保留触发按钮；否则沿用已有的焦点/输入保护刷新警告。
    if (ed.sourcePickerPending) paintTagLabels(); else onAgents();
  }
  T.mountEditor = function (host) {
    if (!ed) return () => {};
    ed.root = host;
    T.seedRegions(host);
    growAll();
    host.addEventListener('input', onInput);
    host.addEventListener('keydown', onKey);
    const onBlur = () => later(() => { onSettings(); if (ed && ed.agentsDirty) onAgents(); });
    host.addEventListener('focusout', onBlur);
    const offs = [
      MH.on('settings', onSettings),
      MH.on('connections', onAgents),
      MH.on('harnesses', onAgents),
      MH.on('models', paintTagLabels),
      MH.on('modelSources', onModelSources)
    ];
    // 打开团队编辑页时自动读取各步骤引擎的模型目录，减少点开下拉再手动刷新
    Array.from(new Set(steps().filter((s) => s.engine && s.engine !== 'pi').map((s) => s.engine))).forEach((e) => {
      const c = M.models[e];
      if (!c || !(c.models && c.models.length)) M.loadModels(e, null, null, { discover: true }).catch(() => {});
    });
    if (steps().some((s) => s.engine === 'pi')) M.loadModelSources().catch(() => { if (root()) MH.toast('无法读取模型来源，请重试后再开始'); });
    if (T.justCreated === ed.id) {
      T.justCreated = null;
      const n = host.querySelector('#tm-name');
      if (n) { n.focus(); n.select(); }
    }
    return function () {
      offs.forEach((f) => f());
      host.removeEventListener('input', onInput);
      host.removeEventListener('keydown', onKey);
      host.removeEventListener('focusout', onBlur);
      const fresh = T.pristineNew;
      if (fresh && ed && fresh.id === ed.id) {
        T.pristineNew = null;
        if (!ed.deleting && JSON.stringify(T.cleanTeam(ed.draft)) === fresh.sig) {
          clearTimeout(ed.timer); ed.timer = null; ed.deleting = true;
          drafts.delete(ed.id);
          T.removeTeam(ed.id).catch(() => {});
        }
      }
      if (ed && !ed.deleting && (ed.timer || JSON.stringify(T.cleanTeam(ed.draft)) !== ed.saved)) save(ed);
      if (ed) ed.root = null;
      ed = null;
    };
  };
})();
/* ---------- 运行监视器：居中单栏的「接力过程」 ----------
   页头（标题、状态胶囊、元信息、全局操作）→ 交给团队的任务 → 接力总览（48 像素图块链）→ 每一步一张卡片，用竖线把图块串起来。
   每张卡片讲清这一步发生了什么、需要你做什么；指令、过程这些技术细节收在展开区里。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const T = MH._teams;
  const A = MH.actions;

  let run = null; // 当前工作流
  let view = null; // { open:{}, root, live, sig, flash, flashTimer }

  /* Markdown 按消息缓存：实时推送时没有变化的回复不重复解析 */
  const mdCache = new Map();
  function md(id, text) {
    const hit = id && mdCache.get(id);
    if (hit && hit.text === text) return hit.html;
    const html = MH.md ? MH.md.render(text || '') : '<div class="md">' + MH.rich(text || '') + '</div>';
    if (id) {
      mdCache.set(id, { text, html });
      if (mdCache.size > 60) mdCache.delete(mdCache.keys().next().value);
    }
    return html;
  }
  const keyOf = (step, i) => String((step && step.id) || 'i' + i);
  const isOpen = (k) => !!(view && view.open[k]);
  const LOOP_PAUSE = { invalid_review:'审查回复没有提供可识别的结论，需要人工判断', round_limit:'已达到本次审查轮数上限', missing_result:'没有找到这一步的真实执行结果', task_failed:'执行失败，修复原因后可重试', dispatch_failed:'下一步未能派发，请核对引擎状态后继续', user_paused:'你已暂停自动接力', interrupted:'运行被中断，需要确认后继续' };
  const LOOP_PHASE = { implement:'实现与修正', review:'独立审查', paused:'已暂停', completed:'已结束', cancelled:'已取消' };
  function reviewLoopHtml(wf) {
    const loop=wf && wf.reviewLoop;if(!loop)return '';
    const history=Array.isArray(loop.history)?loop.history:[];
    const verdictText=v=>v==='pass'?'通过':v==='changes_requested'?'需要修改':'尚无有效结论';
    const decisionHtml=(decision,manual)=>'<div class="tm-loop-decision'+(manual?' is-manual':'')+'"><strong>'+esc((manual?'人工决定：':'审查结论：')+verdictText(decision.verdict))+'</strong>'+(decision.summary?'<p>'+esc(decision.summary)+'</p>':'')+(Array.isArray(decision.issues)&&decision.issues.length?'<ul>'+decision.issues.map(issue=>'<li>'+esc(issue)+'</li>').join('')+'</ul>':'')+'</div>';
    return '<section class="tm-review-loop" aria-label="自动审查接力"><div class="tm-loop-heading"><div><h2 class="sect-title">自动审查接力</h2><p class="tm-quiet">实现 → 审查 → 必要时修正 → 再次审查</p></div><span class="tm-chip">第 '+esc(loop.currentRound==null?'—':loop.currentRound)+' / '+esc(loop.maxRounds==null?'—':loop.maxRounds)+' 轮</span></div>'+
      '<p class="tm-loop-phase">'+esc(LOOP_PHASE[loop.phase]||loop.phase||'等待状态')+(loop.lastVerdict?' · '+esc((loop.lastDecisionSource==='user'?'最近人工决定：':'最近审查结论：')+verdictText(loop.lastVerdict)):'')+'</p>'+
      (wf.status==='paused'?'<p class="tm-loop-paused" role="status">'+esc(LOOP_PAUSE[loop.pauseReason]||('暂停原因：'+(loop.pauseReason||'尚未提供')))+'</p>':'')+
      '<ol class="tm-loop-history">'+history.map(entry=>'<li><div class="tm-loop-history-head"><strong>第 '+esc(entry.round)+' 轮 · '+esc(entry.role==='implement'?'实现与修正':entry.role==='review'?'审查':entry.role||'步骤')+'</strong><span class="tm-quiet">'+esc(T.STEP_WORD[entry.status]||entry.status||'等待状态')+'</span></div>'+
        ((entry.verdict||entry.summary||entry.issues)?decisionHtml(entry,false):'')+(entry.manualDecision?decisionHtml(entry.manualDecision,true):'')+
        (entry.responseMessageId?'<a class="link-btn" href="#/task/'+esc(wf.sessionId)+'" data-action="tm-open-reply" data-sid="'+esc(wf.sessionId)+'" data-mid="'+esc(entry.responseMessageId)+'">查看这一轮的真实回复</a>':'')+'</li>').join('')+'</ol>'+
      (!history.length?'<p class="tm-quiet">尚未产生完成记录，当前执行进展见下方。</p>':'')+'</section>';
  }
  T.reviewLoopHtml=reviewLoopHtml;

  /* ================= 页头 ================= */
  function titleHtml() {
    return '<h1 class="page-h1">' + esc(T.wfTitle(run)) + '</h1>' + T.runPill(run);
  }
  function metaHtml() {
    const s = M.session(run.sessionId);
    const team = T.teamOfWf(run);
    const name = (team && team.name) || run.name || '协作团队';
    return (team ? '<a class="tm-meta-item tm-meta-link" href="#/teams/' + esc(team.id) + '" data-tip="打开团队设置">' + MH.icon('users') + '<span class="tm-meta-text">' + esc(name) + '</span></a>' : T.metaItem('users', name)) +
      (s ? T.metaItem('folder', M.projectLabel(s.project), s.project) : '') +
      (run.createdAt ? T.metaItem('clock', (run.status === 'idle' ? '创建于 ' : '开始于 ') + T.whenText(run.createdAt)) : '') +
      (s ? '<a class="tm-meta-item tm-meta-link" href="#/task/' + esc(run.sessionId) + '">' + MH.icon('message') + '<span class="tm-meta-text">打开任务</span></a>' : '');
  }
  /** 全局操作：运行中可以暂停；暂停或未开始可以继续、开始；三种状态都能取消 */
  function wfButtons() {
    const b = [];
    const i = T.curIndex(run), bad = T.stepStatus(run.steps[i]) === 'failed';
    if (run.status === 'running') {
      b.push('<button class="btn btn-secondary btn-sm" type="button" data-action="tm-wf" data-op="pause" data-tip="当前这一步跑完后暂停，不再继续下一步">' + MH.icon('pause') + '暂停</button>');
    } else if (run.status === 'idle') {
      b.push('<button class="btn btn-primary btn-sm" type="button" data-action="tm-wf" data-op="start">' + MH.icon('play') + '开始</button>');
    } else if (run.status === 'paused') {
      const reason=run.reviewLoop && run.reviewLoop.pauseReason;
      if(reason==='invalid_review') {
        b.push('<button class="btn btn-primary btn-sm" type="button" data-action="tm-loop-resolve">人工处理审查结论</button>');
      } else if(reason==='round_limit') {
        if(Number(run.reviewLoop.maxRounds)<5)b.push('<button class="btn btn-primary btn-sm" type="button" data-action="tm-loop-extend">增加轮次并继续</button>');
      } else {
      // 某一步失败时，主操作在那一步的卡片里（重试此步），这里退为次要按钮
      b.push('<button class="btn btn-sm ' + (bad ? 'btn-secondary' : 'btn-primary') + '" type="button" data-action="tm-wf" data-op="resume" data-tip="' +
        esc(bad ? '重新运行第 ' + (i + 1) + ' 步，成功后继续后面的步骤' : '从第 ' + (i + 1) + ' 步继续') + '">' + MH.icon('play') + (bad ? '重试并继续' : '继续') + '</button>');
      }
    }
    if (run.status === 'running' || run.status === 'paused' || run.status === 'idle') {
      b.push('<button class="btn btn-ghost btn-danger btn-sm" type="button" data-action="tm-wf" data-op="cancel">取消团队任务</button>');
    }
    return b.join('');
  }
  function goalHtml() {
    if (!run.goal) return '';
    return '<figure class="tm-run-goal">' +
      '<figcaption class="tm-run-goal-label">交给团队的任务</figcaption>' +
      '<blockquote class="tm-run-goal-text">' + esc(run.goal) + '</blockquote>' +
      '<button class="link-btn tm-goal-more" type="button" data-action="tm-goal" aria-expanded="false" hidden>展开全文</button></figure>';
  }

  /* ================= 接力总览 ================= */
  function chainHtml() {
    const cur = run.status === 'running' || run.status === 'paused' ? T.curIndex(run) : -1;
    return T.chainHtml(run, 40, true, 'ov:' + run.id, {
      nav: 'tm-goto-step', current: cur, caption: true, sub: (s) => MH.engineName(s.engine || 'mh'),
      // 小组成员各自有一个子会话：点它直接打开那段对话（还没开始的成员没有子会话，点了跳到这一步）
      memberHref: (s) => { const sid = T.stepSessionId(null, s); return sid && sid !== run.sessionId && M.session(sid) ? '#/task/' + sid : ''; }
    });
  }
  /** 总览下方的一句话：发生了什么、需要你做什么 */
  function wfStateHtml() {
    const n = run.steps.length, i = T.curIndex(run), step = run.steps[i] || {}, st = T.stepStatus(step);
    const g = T.segAt(run.steps, i), grp = g && g.isGroup ? g : null;
    const name = grp ? '第 ' + (grp.start + 1) + '–' + (grp.end + 1) + ' 步「' + (grp.name || '同时进行') + '」' : '第 ' + (i + 1) + ' 步「' + T.stepName(step, i) + '」';
    const line = (mark, main, sub) => '<p class="tm-state">' + mark + '<span class="tm-state-main">' + esc(main) + '</span>' + (sub ? '<span class="tm-state-sub">' + esc(sub) + '</span>' : '') + '</p>';
    const groups = T.segmentsOf(run.steps).filter((x) => x.isGroup).length;
    if(run.reviewLoop && run.status==='paused')return line(MH.sym('pause',22),'自动审查接力已暂停',LOOP_PAUSE[run.reviewLoop.pauseReason]||run.reviewLoop.pauseReason||'等待处理');
    if(run.reviewLoop && run.status==='completed')return line(MH.sym('ok',22),run.reviewLoop.lastDecisionSource==='user'?'已按人工决定结束':run.reviewLoop.lastVerdict==='pass'?'审查通过，自动接力已结束':'自动接力已结束','每轮执行结果和判断依据保留在记录中');
    if (run.status === 'idle') return line(MH.sym('gray', 22, 'circle-dashed'), '还没有开始', '点「开始」后，' + n + ' 个成员会在同一个任务里' + (groups ? '接力，小组里的成员同时进行' : '依次接力'));
    if (run.status === 'cancelled') return line(MH.sym('gray', 22, 'x'), '这次运行已取消', '已完成的步骤和回复仍然保留');
    if (run.status === 'completed') return line(MH.sym('ok', 22), '全部 ' + n + ' 步已完成', '可以打开任务继续对话');
    if (run.status === 'paused') {
      const before = T.segAt(run.steps, i - 1);
      if (!grp && before && before.isGroup && T.groupIsPending(run, before) && st === 'pending') {
        return line(MH.sym('pause', 22), '已暂停在' + name, '「' + (before.name || '同时进行') + '」的结果已经汇总好，点「继续」后交给这一步');
      }
      if (grp) {
        const bad = grp.idx.filter((k) => T.stepStatus(run.steps[k]) === 'failed').length;
        if (bad) return line(MH.sym('err', 22), name + '有 ' + bad + ' 位成员没有完成，团队已暂停', '重试或跳过没完成的成员；已经完成的成员不会重跑');
        return line(MH.sym('pause', 22), '已暂停在' + name, '点「继续」，没完成的成员会同时开始');
      }
      if (st === 'failed') return line(MH.sym('err', 22), name + '没有完成，团队已暂停', '重试、修改或跳过这一步后继续');
      return line(MH.sym('pause', 22), '已暂停在' + name, '点「继续」从这一步开始');
    }
    const spin = '<span class="tm-state-spin" aria-hidden="true"><span class="spinner"></span></span>';
    if (grp) {
      const kinds = grp.idx.map((k) => T.kindIn(run, run.steps[k], k));
      if (kinds.includes('ask')) return line(MH.sym('wait', 22), name + '有成员在' + T.groupWaitLabel(run, grp), T.groupNote(run, grp));
      if (!kinds.includes('live') && kinds.includes('queue')) return line(MH.sym('queue', 22), name + '排队中', T.groupNote(run, grp));
      return line(spin, name + '同时进行中', T.groupNote(run, grp));
    }
    if (T.kindIn(run, step, i) === 'ask') {
      const wait = T.stepWaitDetails(run, step);
      return line(MH.sym('wait', 22), name + '在' + wait.label, wait.hint);
    }
    const prevSeg = T.segAt(run.steps, i - 1);
    if (prevSeg && prevSeg.isGroup && T.groupIsPending(run, prevSeg) && (st === 'pending' || st === 'queued')) {
      return line(spin, '「' + (prevSeg.name || '同时进行') + '」全部完成', '正在汇总这一组的结果，交给' + name);
    }
    if (st === 'queued') {
      const q = T.queueInfo(step);
      return line(MH.sym('queue', 22), name + (q && q.full ? q.text : '排队中'), q ? q.hint : '等前面的任务结束后开始');
    }
    return line(spin, name + '正在进行', MH.engineName(step.engine) + ' 正在工作');
  }

  /* ================= 时间线：每一步一张卡片 ================= */
  function countHtml() {
    const skipped = run.steps.filter((x) => x.status === 'skipped').length;
    return '已完成 ' + T.doneCount(run) + '/' + run.steps.length + (skipped ? ' · 跳过 ' + skipped : '');
  }
  function stepPill(kind, word) {
    const tone = { done: 'ok', live: 'run', wait: 'wait', err: 'err', ask: 'wait' }[kind];
    const icon = kind === 'live' ? '<span class="spinner" aria-hidden="true"></span>' : kind === 'queue' ? MH.icon('clock') : kind === 'done' ? MH.icon('check') :
      kind === 'err' ? MH.icon('alert-circle') : kind === 'wait' ? MH.icon('pause') : kind === 'ask' ? MH.icon('shield') : '';
    return '<span class="pill tm-pill' + (tone ? ' pill-' + tone : kind === 'queue' ? '' : ' pill-outline') + '">' + icon + esc(word) + '</span>';
  }
  function actionsOf(step, i) {
    if(run.reviewLoop)return {};
    if (run.status === 'completed' || run.status === 'cancelled') return {};
    const st = T.stepStatus(step);
    const idle = st === 'pending' || st === 'paused' || st === 'failed' || st === 'cancelled';
    return {
      retry: st === 'failed',
      skip: idle,
      edit: idle,
      del: st === 'pending',
      // 已经开始的团队只能插在当前步骤之后（后端规则），不给出注定失败的入口；小组成员之间不插（会把小组拆开），插在整组之后
      insert: !inGroup(i) && (run.status === 'idle' || i + 1 > (run.currentStep || 0))
    };
  }
  const inGroup = (i) => { const g = T.segAt(run.steps, i); return !!(g && g.isGroup); };
  function opBtn(op, i, icon, label, cls) {
    return '<button class="btn btn-sm ' + cls + '" type="button" data-action="tm-step-op" data-op="' + op + '" data-index="' + i + '">' + MH.icon(icon) + esc(label) + '</button>';
  }
  /** 失败或中断的这一步，就地给出处理办法 */
  function rejectedStepModel(step) {
    return step.engine === 'codex' && MH.msg?.codexModelRejected?.(step, T.stepTask(step));
  }
  function editableStepModel(wf, step) {
    if (wf.reviewLoop || !['idle', 'paused'].includes(wf.status) || step.engine !== 'codex') return false;
    // Dispatch preflight can stop before the scheduler allocates a task.
    return T.stepStatus(step) === 'pending' || rejectedStepModel(step);
  }
  function fixActions(step, i) {
    const a = actionsOf(step, i), out = [];
    if (a.edit && run.status === 'paused' && rejectedStepModel(step)) out.push(opBtn('model', i, 'sliders', '更换模型', 'btn-primary'));
    else if (a.retry) out.push(opBtn('retry', i, 'retry', '重试此步', 'btn-primary'));
    if (a.skip) out.push(opBtn('skip', i, 'skip', '跳过此步', 'btn-secondary'));
    if (a.edit) out.push(opBtn('edit', i, 'pencil', '修改后重新执行', 'btn-secondary'));
    return out.length ? '<div class="tm-step-acts">' + out.join('') + '</div>' : '';
  }
  function toolBtn(op, i, label, tip) {
    return '<button class="btn btn-ghost btn-xs' + (op === 'delete' ? ' btn-danger' : '') + '" type="button" data-action="tm-step-op" data-op="' + op + '" data-index="' + i + '" data-tip="' + esc(tip) + '">' + esc(label) + '</button>';
  }
  const note = (icon, text) => '<p class="tm-tl-note">' + (icon ? MH.icon(icon) : '') + '<span>' + esc(text) + '</span></p>';
  function failHtml(step, i) {
    const t = T.stepTask(step);
    const why = step.error || (t && t.error) || '';
    const here = run.status === 'paused' && i === T.curIndex(run);
    return '<div class="tm-fail">' + MH.sym('err', 22) +
      '<div class="tm-fail-main"><p class="tm-fail-title">这一步没有完成' + (here ? '，团队已暂停' : '') + '</p>' +
      (why ? '<p class="tm-fail-why">' + esc(why) + '</p>' : '') +
      '<p class="tm-fail-hint">'+(run.reviewLoop?'请先修复原因，再使用上方的继续操作。自动审查接力不会跳过失败步骤。':'修好原因后重试此步；也可以修改指令后重新执行，或者跳过它继续后面的步骤。')+'</p>' +
      fixActions(step, i) + '</div></div>';
  }
  function pausedHtml(step, i, title, hint, withActions) {
    return '<div class="tm-fail is-wait">' + MH.sym('pause', 22) +
      '<div class="tm-fail-main"><p class="tm-fail-title">' + esc(title) + '</p><p class="tm-fail-hint">' + esc(hint) + '</p>' +
      (withActions ? fixActions(step, i) : '') + '</div></div>';
  }
  /** 回复摘要：超过约 6 行折叠，可以展开全部；正在输出时显示最新的几行 */
  function outputHtml(msg, k, live) {
    const open = isOpen('out' + k);
    return '<div class="tm-out' + (open ? ' is-open' : live ? ' is-tail' : '') + '">' +
      '<div class="tm-out-body">' + md(msg.id, msg.text) + '</div></div>' +
      '<button class="tm-out-more" type="button" data-action="tm-out-toggle" data-key="out' + esc(k) + '" aria-expanded="' + open + '"' + (open ? '' : ' hidden') + '>' +
      (open ? '收起' : '展开全部') + MH.icon(open ? 'chevron-up' : 'chevron-down') + '</button>';
  }
  function bodyHtml(step, i, kind, msg) {
    const st = T.stepStatus(step), t = T.stepTask(step), k = keyOf(step, i);
    const out = msg && msg.text ? outputHtml(msg, k, kind === 'live') : '';
    let html = '';
    if (kind === 'live') {
      const live = msg && msg.status === 'streaming' ? M.liveText(msg) : t && t.status === 'running' ? '' : '准备中';
      html = (live ? '<p class="tm-live"><span class="spinner" aria-hidden="true"></span><span class="shimmer">' + esc(live) + '</span></p>' : '') + out;
    } else if (kind === 'ask') {
      const wait = T.stepWaitDetails(run, step);
      const sid = wait ? wait.sessionId : T.stepSessionId(run, step);
      html = '<div class="tm-fail is-ask">' + MH.sym('wait', 22) + '<div class="tm-fail-main"><p class="tm-fail-title">' + esc(MH.engineName(step.engine)) + ' 在' + esc(wait ? wait.label : '等你处理') + '</p>' +
        '<p class="tm-fail-hint">' + esc(wait ? wait.hint : '打开任务查看当前状态。') + '</p><div class="tm-step-acts"><a class="btn btn-sm btn-primary" href="#/task/' + esc(sid) + '">' + MH.icon('shield') + esc(wait ? wait.action : '打开任务') + '</a></div></div></div>' + out;
    } else if (kind === 'queue') {
      // 知道原因时说原因（「排队中：同时执行已满（1 个），有空位后自动开始。」）；不知道时不猜，只说会自动开始
      const q = T.queueInfo(step);
      html = '<p class="tm-tl-note">' + MH.icon('clock') + '<span>' + esc(q && q.full ? '排队中：' + q.hint + '。' : '排队中，轮到时自动开始。') + '</span>' +
        (q && q.href ? '<a class="link-btn tm-q-link" href="' + esc(q.href) + '">查看那个任务</a>' : '') + '</p>';
    }
    else if (st === 'failed') html = failHtml(step, i) + out;
    else if (st === 'paused') html = pausedHtml(step, i, '这一步被中断了' + (step.error ? '：' + step.error : ''), '点「继续」接着运行，或者修改后重新执行。', true) + out;
    else if (kind === 'wait') html = pausedHtml(step, i, '团队暂停在这一步，还没有开始运行', '点「继续」从这里开始，也可以先修改或跳过它。', false);
    else if (st === 'completed') html = out || (!msg || M.isLiveMessage(msg) ? note('clock', '正在读取这位成员的结果…') : note('', '这一步没有文字回复。'));
    else if (st === 'pending') {
      // 紧跟在小组后面的一步：等的是整组，而不是「上一步」
      const prev = i > 0 ? T.segAt(run.steps, i - 1) : null;
      const wait = prev && prev.isGroup ? '等「' + (prev.name || '同时进行') + '」全部完成' : '等待上一步完成';
      html = note('', i > T.curIndex(run) ? wait : '还没有开始');
    }
    else if (st === 'skipped') html = note('skip', '这一步被跳过，没有运行。');
    else if (st === 'cancelled') html = note('x-circle', '这一步被取消。') + out;
    return html ? '<div class="tm-tl-body">' + html + '</div>' : '';
  }
  function procItems(msg) {
    if (!msg) return [];
    const ex = msg.execution || {};
    if (ex.items && ex.items.length) return ex.items;
    return (msg.tools || []).map((t) => ({ id: t.id, type: t.kind, title: t.summary, command: t.kind === 'commandExecution' ? String(t.detail || t.summary || '').replace(/^命令\s*/, '') : '', status: t.status === 'done' ? 'completed' : t.status }));
  }
  /** 「在对话中查看」：小组成员的回复在它自己的子会话里 */
  function replyLink(step, msg) {
    const sid = T.stepSessionId(run, step), child = sid !== run.sessionId;
    return '<a class="tm-tl-link" href="#/task/' + esc(sid) + '" data-action="tm-open-reply" data-sid="' + esc(sid) + '" data-mid="' + esc(msg.id) + '">' +
      (child ? '打开这位成员的对话' : '在对话中查看') + MH.icon('arrow-up-right') + '</a>';
  }
  function disc(action, key, open, label, panelId, count) {
    return '<button class="tm-disc" type="button" data-action="' + action + '" data-key="' + esc(key) + '" aria-expanded="' + open + '"' + (open ? ' aria-controls="' + esc(panelId) + '"' : '') + '>' +
      MH.icon('chevron-right', 'tm-disc-chev') + esc(label) + (count ? '<span class="tm-disc-count">' + count + '</span>' : '') + '</button>';
  }
  function footHtml(step, i, msg) {
    const k = keyOf(step, i), a = actionsOf(step, i), st = T.stepStatus(step);
    const items = procItems(msg);
    const plan = msg && msg.execution && msg.execution.plan && msg.execution.plan.steps && msg.execution.plan.steps.length;
    const left = disc('tm-x-toggle', 'tx' + k, isOpen('tx' + k), '查看指令', 'tm-tx-' + k) +
      (items.length || plan ? disc('tm-proc-toggle', 'pr' + k, isOpen('pr' + k), '过程', 'tm-pr-' + k, items.length) : '') +
      (msg ? replyLink(step, msg) : '');
    const tools = [];
    // 还没运行的步骤：编辑、跳过、删除放在悬停时出现的次要操作里；失败或中断的步骤在正文里已经给出了处理办法
    if (st === 'pending' || st === 'cancelled') {
      if (st === 'pending' && a.edit && editableStepModel(run, step)) tools.push(toolBtn('model', i, '更换模型', '修改这一步的 Codex 模型'));
      if (a.edit) tools.push(toolBtn('edit', i, '编辑', '修改这一步的智能体、角色和指令'));
      if (a.skip) tools.push(toolBtn('skip', i, '跳过', '这一步不运行，直接进入下一步'));
      if (a.del) tools.push(toolBtn('delete', i, '删除', '从这次运行里删除这一步'));
    }
    if (a.insert) tools.push(toolBtn('insert', i, '插入一步', '在第 ' + (i + 1) + ' 步之后插入一步'));
    return '<div class="tm-tl-foot">' + left +
      (tools.length ? '<span class="tm-tl-tools" role="group" aria-label="第 ' + (i + 1) + ' 步的更多操作">' + tools.join('') + '</span>' : '') + '</div>';
  }
  function instructionHtml(step, k) {
    const mode = step.executionMode || 'read-only';
    const tags = [
      MH.icon((MH.MODE_INFO[mode] || MH.MODE_INFO['read-only']).icon, 'ic-sm') + esc(MH.modeLabel(mode)),
      MH.icon('layers', 'ic-sm') + esc(step.model ? T.modelName(step.engine, step.model) : '默认模型'),
      MH.icon('gauge', 'ic-sm') + '强度 ' + esc(MH.effortLabel(step.effort))
    ];
    if (step.engine === 'pi') tags.push(MH.icon('link', 'ic-sm') + esc(T.sourceLabel(step)), esc(T.boundaryOf(mode, 'pi').text));
    if (step.engine === 'dsh') tags.push(esc(T.boundaryOf(mode, 'dsh').text));
    return '<div class="tm-textblock" id="tm-tx-' + esc(k) + '" data-k="tx">' +
      '<div class="tm-text-tags">' + tags.map((x) => '<span class="tm-tag-static">' + x + '</span>').join('') + '</div>' +
      '<pre class="tm-text-full">' + esc(step.text || '') + '</pre></div>';
  }
  function procRowHtml(it, key) {
    const parts = itemParts(it);
    const st = String(it.status || 'completed');
    const live = /running|in_progress|pending|inProgress/.test(st);
    const fail = /failed|error|declined|rejected/.test(st);
    return '<li class="tm-prow' + (live ? ' is-live' : '') + (fail ? ' is-fail' : '') + '" data-k="' + esc('p:' + key) + '">' +
      '<span class="tm-prow-ic">' + MH.icon(parts.icon) + '</span>' +
      '<span class="tm-prow-verb">' + esc(parts.verb) + '</span><span class="tm-prow-bar" aria-hidden="true"></span>' +
      '<span class="tm-prow-obj' + (parts.mono ? ' mono' : '') + '">' + esc(parts.obj) + '</span>' +
      (it.durationMs != null ? '<span class="tm-prow-time">' + esc(MH.duration(it.durationMs)) + '</span>' : '') +
      (live ? '<span class="spinner spinner-sm" aria-hidden="true"></span>' : fail ? '<span class="tm-prow-fail">失败</span>' : '') + '</li>';
  }
  function itemParts(it) {
    const t = it.type || it.kind || '';
    const title = String(it.title || it.summary || '');
    if (t === 'commandExecution' || t === 'execute') return { icon: 'terminal', verb: '运行', obj: it.command || title.replace(/^命令\s*/, '') || '命令', mono: true };
    if (t === 'fileChange' || t === 'edit' || t === 'delete' || t === 'move') {
      const files = (it.files || []).length ? it.files : (it.diffs || []);
      const names = files.map((f) => MH.basename(f.path || '')).filter(Boolean);
      const obj = names.length > 1 ? names[0] + ' 等 ' + names.length + ' 个文件' : names[0] || '文件';
      return { icon: t === 'delete' ? 'trash' : 'pencil', verb: t === 'delete' ? '删除' : t === 'move' ? '移动' : '修改', obj };
    }
    if (t === 'read') {
      const locs = (it.locations || []).map((l) => l.path).concat((it.reads || []).map((r) => r.path || r.name)).filter(Boolean);
      return { icon: 'file-text', verb: '读取', obj: locs.length ? MH.basename(locs[0]) + (locs.length > 1 ? ' 等 ' + locs.length + ' 个文件' : '') : title || '文件', mono: !!locs.length };
    }
    if (t === 'search') return { icon: 'search', verb: '搜索', obj: title || '项目' };
    if (t === 'fetch' || t === 'webSearch') return { icon: 'globe', verb: '联网', obj: title || '网页' };
    if (t === 'mcpToolCall' || t === 'mcp') return { icon: 'plug', verb: '调用工具', obj: title || '工具' };
    if (t === 'think') return { icon: 'bulb', verb: '思考', obj: title };
    if (t === 'contextCompaction') return { icon: 'layers', verb: '压缩', obj: title && title !== 'contextCompaction' ? title : '上下文' };
    return { icon: 'zap', verb: '工具', obj: title || t || '调用' };
  }
  function processHtml(msg, k) {
    const ex = (msg && msg.execution) || {};
    const items = procItems(msg);
    const plan = ex.plan && ex.plan.steps && ex.plan.steps.length ? ex.plan : null;
    let out = '';
    if (plan) {
      const done = plan.steps.filter((x) => x.status === 'completed').length;
      out += '<div class="tm-plan" data-k="plan"><div class="tm-plan-head">' + MH.icon('plan', 'ic-sm') + '智能体自己的计划 <span class="count">' + done + '/' + plan.steps.length + '</span></div>' +
        '<ol class="tm-plan-list">' + plan.steps.map((x) => '<li class="is-' + esc(x.status || 'pending') + '">' +
          '<span class="tm-plan-mark" aria-hidden="true">' + (x.status === 'completed' ? MH.icon('check') : x.status === 'in_progress' ? '<span class="spinner spinner-sm"></span>' : '') + '</span>' +
          esc(x.step || '') + '</li>').join('') + '</ol></div>';
    }
    if (items.length) {
      const show = isOpen('pa' + k) ? items : items.slice(-12);
      const hidden = items.length - show.length;
      out += '<div class="tm-proc-wrap" data-k="list">' + (hidden > 0 ? '<button class="quiet-btn tm-proc-more" type="button" data-action="tm-proc-more" data-key="pa' + esc(k) + '">展开前面 ' + hidden + ' 条</button>' : '') +
        '<ol class="tm-proc-list">' + show.map((it, j) => procRowHtml(it, it.id || 'n' + (hidden + j))).join('') + '</ol></div>';
    } else if (!plan) {
      out += '<p class="tm-quiet">' + (msg && msg.status === 'streaming' ? esc(M.liveText(msg)) : '这一步没有留下过程记录。') + '</p>';
    }
    return '<div class="tm-proc" id="tm-pr-' + esc(k) + '" data-k="pr">' + out + '</div>';
  }
  /* 时间线按段画：单独一步是一张卡；并行小组是一张卡，成员在卡里一行一位，各有状态和结论摘要 */
  const segKinds = (g) => g.idx.map((i) => T.kindIn(run, run.steps[i], i));
  const segKind = (g) => (g.isGroup ? T.groupKind(segKinds(g)) : T.kindIn(run, run.steps[g.start], g.start));
  const segKey = (g) => (g.isGroup ? 'grp:' + keyOf(run.steps[g.start], g.start) : keyOf(run.steps[g.start], g.start));
  function stepHtml(step, i, flow) {
    const k = keyOf(step, i);
    const kind = T.kindIn(run, step, i), word = T.wordIn(run, step, i);
    const msg = T.stepReply(run, step);
    const dur = T.stepDuration(step);
    const cur = (run.status === 'running' || run.status === 'paused') && i === T.curIndex(run);
    const hid = 'tm-tl-h-' + k;
    return '<li class="tm-tl-step is-' + kind + (cur ? ' is-current' : '') + (flow ? ' is-flow' : '') + (view && view.flash === k ? ' is-flash' : '') + '" data-k="' + esc(k) + '" data-index="' + i + '">' +
      '<div class="tm-tl-rail"><span class="tm-tl-tile">' + T.agentTile(step.engine, 32, kind, 'tl:' + run.id + ':' + k, word) + '</span></div>' +
      '<article class="tm-tl-card" tabindex="-1" aria-labelledby="' + esc(hid) + '">' +
      '<header class="tm-tl-head">' +
      '<div class="tm-tl-who"><h3 class="tm-tl-role" id="' + esc(hid) + '"><span class="sr-only">第 ' + (i + 1) + ' 步：</span>' + esc(T.stepName(step, i)) + '</h3>' +
      '<span class="tm-tl-agent">' + esc(MH.engineName(step.engine || 'mh')) + '</span></div>' +
      (dur != null ? '<span class="tm-tl-time" data-tip="这一步的用时">' + esc(MH.duration(dur)) + '</span>' : '') +
      stepPill(kind, word) + '</header>' +
      bodyHtml(step, i, kind, msg) + footHtml(step, i, msg) +
      (isOpen('tx' + k) ? instructionHtml(step, k) : '') +
      (isOpen('pr' + k) ? processHtml(msg, k) : '') +
      '</article></li>';
  }
  /** 小组里的一位成员：图块、角色、智能体、用时、状态，下面是它自己的结论摘要和操作 */
  function memberHtml(step, i) {
    const k = keyOf(step, i);
    const kind = T.kindIn(run, step, i), word = T.wordIn(run, step, i);
    const msg = T.stepReply(run, step);
    const dur = T.stepDuration(step);
    const cur = run.status === 'paused' && i === T.curIndex(run);
    const hid = 'tm-tl-h-' + k;
    return '<li class="tm-mem is-' + kind + (cur ? ' is-current' : '') + (view && view.flash === k ? ' is-flash' : '') + '" data-k="' + esc(k) + '" data-index="' + i + '" tabindex="-1" aria-labelledby="' + esc(hid) + '">' +
      '<header class="tm-mem-head"><span class="tm-mem-tile">' + T.agentTile(step.engine, 28, kind, 'tl:' + run.id + ':' + k, word) + '</span>' +
      '<div class="tm-tl-who"><h4 class="tm-mem-role" id="' + esc(hid) + '"><span class="sr-only">第 ' + (i + 1) + ' 步：</span>' + esc(T.stepName(step, i)) + '</h4>' +
      '<span class="tm-tl-agent">' + esc(MH.engineName(step.engine || 'mh')) + '</span></div>' +
      (dur != null ? '<span class="tm-tl-time" data-tip="这位成员的用时">' + esc(MH.duration(dur)) + '</span>' : '') +
      stepPill(kind, word) + '</header>' +
      bodyHtml(step, i, kind, msg) + footHtml(step, i, msg) +
      (isOpen('tx' + k) ? instructionHtml(step, k) : '') +
      (isOpen('pr' + k) ? processHtml(msg, k) : '') + '</li>';
  }
  /** 小组的用时：最早开始的成员到最晚结束的成员 */
  function groupDuration(g) {
    let a = Infinity, b = 0, live = false;
    g.idx.forEach((i) => {
      const t = T.stepTask(run.steps[i]);
      if (!t || !t.startedAt) return;
      a = Math.min(a, new Date(t.startedAt).getTime());
      if (t.finishedAt) b = Math.max(b, new Date(t.finishedAt).getTime());
      else if (t.status === 'running' || t.status === 'stopping') live = true;
    });
    if (!isFinite(a)) return null;
    return Math.max(0, (live ? Date.now() : b || a) - a);
  }
  function groupHtml(g, flow) {
    const k = segKey(g);
    const kinds = segKinds(g), kind = T.groupKind(kinds);
    const cur = (run.status === 'running' || run.status === 'paused') && T.curIndex(run) >= g.start && T.curIndex(run) <= g.end;
    const active = (run.status === 'running' && T.groupIsActive(run, g)) || kinds.some((x) => x === 'live' || x === 'queue' || x === 'ask');
    const dur = groupDuration(g);
    const next = run.steps[g.end + 1];
    const to = next ? '第 ' + (g.end + 2) + ' 步「' + T.stepName(next, g.end + 1) + '」' : '';
    const hand = T.groupIsPending(run, g) ? '全部完成，正在汇总这一组的结果' + (to ? '，交给' + to : '') : next ? '都完成后，结果一起交给' + to : '都完成后，团队结束';
    const hid = 'tm-tl-h-' + k;
    const ins = run.status !== 'completed' && run.status !== 'cancelled' && (run.status === 'idle' || g.end + 1 > (run.currentStep || 0));
    const word = kind === 'ask' ? T.groupWaitLabel(run, g) : T.GROUP_WORD[kind];
    return '<li class="tm-tl-step tm-tl-grp is-' + kind + (active ? ' is-active' : '') + (cur ? ' is-current' : '') + (flow ? ' is-flow' : '') + (view && view.flash === k ? ' is-flash' : '') +
      '" data-k="' + esc(k) + '" data-index="' + g.start + '" data-group="' + esc(g.name) + '">' +
      '<div class="tm-tl-rail"><span class="tm-tl-tile">' + T.groupTile(32, kind, 'tlg:' + run.id + ':' + k, word) + '</span></div>' +
      '<article class="tm-tl-card" tabindex="-1" aria-labelledby="' + esc(hid) + '">' +
      '<header class="tm-tl-head">' +
      '<div class="tm-tl-who"><h3 class="tm-tl-role" id="' + esc(hid) + '"><span class="sr-only">第 ' + (g.start + 1) + ' 到 ' + (g.end + 1) + ' 步，同时进行：</span>' + esc(g.name || '同时进行') + '</h3>' +
      '<span class="tm-tl-agent">' + g.idx.length + ' 位同时进行</span></div>' +
      (dur != null ? '<span class="tm-tl-time" data-tip="从第一位成员开始到最后一位结束">' + esc(MH.duration(dur)) + '</span>' : '') +
      stepPill(kind, word) + '</header>' +
      '<p class="tm-grp-hand">' + (T.groupIsPending(run, g) ? esc(hand) : '拿到同样的上文，同时开始；' + esc(hand)) + '。</p>' +
      '<ol class="tm-mems" aria-label="' + esc((g.name || '小组') + '的成员') + '">' + g.idx.map((i) => memberHtml(run.steps[i], i)).join('') + '</ol>' +
      (ins ? '<div class="tm-tl-foot tm-grp-foot"><span class="tm-tl-tools" role="group" aria-label="小组的更多操作">' + toolBtn('insert', g.end, '插入一步', '在这个小组之后插入一步') + '</span></div>' : '') +
      '</article></li>';
  }
  function stepsHtml() {
    const segs = T.segmentsOf(run.steps);
    const kinds = segs.map(segKind);
    return segs.map((g, j) => {
      const flow = j + 1 < segs.length && (kinds[j + 1] === 'live' || kinds[j + 1] === 'ask');
      return g.isGroup ? groupHtml(g, flow) : stepHtml(run.steps[g.start], g.start, flow);
    }).join('');
  }
  const stepsSig = () => T.segmentsOf(run.steps).map(segKey).join('|');

  T.runTitle = function (id) {
    const wf = run && run.id === id ? run : M.workflow(id);
    const s = wf ? M.session(wf.sessionId) : null;
    return '运行 · ' + ((s && s.title) || (wf && wf.name) || '协作团队');
  };
  T.runHtml = function (id) {
    run = M.workflow(id);
    if (!run) {
      view = null;
      return '<div class="page-scroll"><div class="page-wrap is-narrow tm-page"><nav class="tm-crumbs"><a class="tm-back" href="#/teams">' + MH.icon('chevron-left', 'ic-sm') + '协作团队</a></nav>' +
        '<div class="mh-empty tm-missing"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('activity') + '</div><div class="mh-empty-title empty-title">找不到这次运行</div>' +
        '<div class="mh-empty-desc empty-desc">它可能已经被删除，或者链接不完整。</div><div class="mh-empty-actions"><a class="btn btn-secondary btn-sm" href="#/teams">返回协作团队</a></div></div></div></div>';
    }
    view = { open: {}, root: null, live: null, sig: stepsSig(), flash: null, flashTimer: 0 };
    return '<div class="page-scroll"><div class="page-wrap tm-page tm-run">' +
      '<nav class="tm-crumbs" aria-label="位置"><a class="tm-back" href="#/teams">' + MH.icon('chevron-left', 'ic-sm') + '协作团队</a></nav>' +
      '<header class="tm-run-head"><div class="tm-run-head-main">' +
      T.region('wf-title', titleHtml(), 'div', 'class="tm-run-title"') +
      T.region('wf-meta', metaHtml(), 'div', 'class="tm-run-meta"') + '</div>' +
      T.region('wf-actions', wfButtons(), 'div', 'class="page-actions tm-run-actions"') + '</header>' +
      goalHtml() +
      T.region('wf-review-loop',reviewLoopHtml(run)) +
      '<section class="tm-ov" aria-label="接力总览">' +
      T.region('wf-chain', chainHtml(), 'div', 'class="tm-ov-chain"') +
      T.region('wf-state', wfStateHtml(), 'div', 'class="tm-ov-state" aria-live="polite"') + '</section>' +
      '<section class="tm-tl-sect" aria-labelledby="tm-tl-title"><div class="sect-head">' +
      '<h2 class="sect-title" id="tm-tl-title">接力过程' + T.region('wf-count', countHtml(), 'span', 'class="count"') + '</h2>' +
      '<span class="sect-note">' + (T.segmentsOf(run.steps).some((g) => g.isGroup) ? '按顺序接力，小组里的成员同时进行；后一位能看到前面的完整输出' : '按顺序执行，后一位能看到前面所有成员的完整输出') + '</span></div>' +
      T.region('wf-steps', stepsHtml(), 'ol', 'class="tm-tl" aria-label="每一步的情况"') + '</section>' +
      '</div></div>';
  };

  /* ================= 刷新 ================= */
  /* 新插入的步骤从下方轻轻浮起；卡片里新出现的内容（展开区、过程行）淡入 */
  const ENTER = {
    enter(n) {
      if (n.classList && n.classList.contains('tm-tl-step')) T.play(n, [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], 'smooth');
      else T.play(n, [{ opacity: 0 }, { opacity: 1 }], 'smooth', { duration: 280 });
    }
  };
  /** 回复摘要超过约 6 行时折叠：量一下真实高度，决定要不要显示「展开全部」和底部渐隐。
   *  只多出一两行时不折叠，直接全部显示（为了一行字去点「展开全部」不值得） */
  function fitOutputs(root) {
    if (!root) return;
    MH.$$('.tm-out', root).forEach((box) => {
      const btn = box.nextElementSibling && box.nextElementSibling.classList.contains('tm-out-more') ? box.nextElementSibling : null;
      if (box.classList.contains('is-open')) { if (btn) btn.hidden = false; return; }
      const body = box.firstElementChild, inner = body && body.firstElementChild;
      if (!inner) return;
      const fs = parseFloat(getComputedStyle(inner).fontSize) || 15, line = fs * 1.7;
      const rows = box.closest('.tm-mem') ? 4 : 6; // 和样式表里的折叠高度一致：小组成员 4 行，单独一步 6 行
      const over = inner.offsetHeight > line * rows + line * 1.6;
      box.classList.toggle('is-fit', !over);
      box.classList.toggle('is-clamped', over);
      if (btn) btn.hidden = !over;
    });
  }
  function paintSteps() {
    const list = view && view.root && run ? T.R(view.root, 'wf-steps') : null;
    if (!list) return;
    const sig = stepsSig();
    // 增删、换顺序时：其余步骤滑到新位置，新步骤浮起；内容更新时原地替换（转圈不重来，焦点不丢）
    if (sig !== view.sig) { view.sig = sig; T.flip(list, '.tm-tl-step', 'data-k', () => T.patch(list, stepsHtml(), ENTER)); }
    else T.patch(list, stepsHtml(), ENTER);
    fitOutputs(list);
  }
  function paint() {
    if (!view || !view.root || !run) return;
    const root = view.root;
    T.patch(T.R(root, 'wf-title'), titleHtml());
    T.patch(T.R(root, 'wf-meta'), metaHtml());
    T.patch(T.R(root, 'wf-actions'), wfButtons());
    T.patch(T.R(root, 'wf-chain'), chainHtml());
    T.patch(T.R(root, 'wf-state'), wfStateHtml());
    T.patch(T.R(root, 'wf-review-loop'), reviewLoopHtml(run));
    T.patch(T.R(root, 'wf-count'), countHtml());
    paintSteps();
  }
  function refresh() {
    if (!run || !view) return;
    const fresh = M.workflow(run.id);
    if (!fresh) {
      const page = view.root && view.root.querySelector('.tm-page');
      if (page) { closeRunMembers(view); page.outerHTML = T.runHtml(run.id).replace(/^<div class="page-scroll">/, '').replace(/<\/div>$/, ''); run = null; view = null; }
      return;
    }
    run = fresh;
    watchRunMembers();
    paint();
  }
  // Each role has its own session. Reading its SSE initial state and updates does
  // not start an engine; these subscriptions belong only to this monitor mount.
  function closeRunMembers(owner) {
    if (!owner || !owner.memberStreams) return;
    owner.memberStreams.forEach((entry) => { entry.active = false; if (entry.close) entry.close(); });
    owner.memberStreams.clear();
  }
  function watchRunMembers() {
    const owner = view;
    if (!owner || !owner.root || !run) return;
    if (!owner.memberStreams) owner.memberStreams = new Map();
    const wanted = new Set(run.steps.map((step) => T.stepSessionId(run, step)).filter((id) => id && id !== run.sessionId));
    owner.memberStreams.forEach((entry, id) => {
      if (wanted.has(id)) return;
      entry.active = false; if (entry.close) entry.close(); owner.memberStreams.delete(id);
    });
    wanted.forEach((id) => {
      if (owner.memberStreams.has(id)) return;
      const entry = { active: true, close: null };
      owner.memberStreams.set(id, entry);
      entry.close = MH.api.stream('/api/sessions/' + encodeURIComponent(id) + '/events', {
        session(data) {
          const child = data && data.session;
          if (view !== owner || !entry.active || !child || child.id !== id) return;
          M.upsertSession(child);
          MH.emit('session', child);
        }
      });
    });
  }
  /** 短暂点亮一步（从总览跳过来、刚插入时），1.6 秒后恢复 */
  function flash(k) {
    if (!view) return;
    view.flash = k;
    paintSteps();
    clearTimeout(view.flashTimer);
    const v = view;
    v.flashTimer = setTimeout(() => { if (view === v && v.flash === k) { v.flash = null; paintSteps(); } }, 1600);
  }
  function goToStep(i) {
    const step = run && run.steps[i];
    const root = view && view.root;
    if (!step || !root) return;
    // 小组成员在小组卡片里（.tm-mem）；其余步骤是时间线上的一项
    const mem = root.querySelector('.tm-mem[data-index="' + i + '"]');
    const li = mem || root.querySelector('.tm-tl-step[data-index="' + i + '"]');
    if (!li) return;
    li.scrollIntoView({ block: 'center', behavior: T.reducedMotion() ? 'auto' : 'smooth' });
    flash(keyOf(step, i));
    const target = mem || li.querySelector('.tm-tl-card');
    if (target) target.focus({ preventScroll: true });
  }

  /* ================= 步骤编辑弹窗 ================= */
  const modeRows = (id, mode, engine, protectedMode) => T.modeOptions(engine, protectedMode).map((k) =>
    '<label class="tm-radio"><input type="radio" name="' + id + '" value="' + k + '"' + (T.normalizeMode(engine, mode, protectedMode) === k ? ' checked' : '') + (T.stepModeProblem({ engine, executionMode: k }, protectedMode) ? ' disabled' : '') + '>' +
    '<span class="tm-radio-body"><span class="tm-radio-title">' + MH.MODE_INFO[k].label + '</span>' +
    '<span class="tm-radio-desc">' + esc(T.stepModeProblem({ engine, executionMode: k }, protectedMode) || (engine === 'pi' && k === 'read-only' ? T.boundaryOf(k, engine).text : MH.MODE_INFO[k].desc)) + '</span></span></label>').join('');
  const agentOptions = (engine) => M.agents().map((a) =>
    '<option value="' + esc(a.id) + '"' + (a.id === engine ? ' selected' : '') + (a.state === 'missing' ? ' disabled' : '') + '>' +
    esc(a.name + (a.state === 'ok' ? '' : a.state === 'missing' ? '（未安装）' : a.state === 'login' ? '（需要登录）' : '（检测中）')) + '</option>').join('');
  function stepModal(o) {
    // o: { title, desc, engine, role, mode, text, goal?, ok, onOk(body) }
    const frozenStep = o.frozenStep && Object.prototype.hasOwnProperty.call(o.frozenStep, 'memberSnapshot') ? T.clone(o.frozenStep) : null;
    const snapshot = frozenStep && frozenStep.memberSnapshot;
    const recordedSpace = frozenStep && Object.prototype.hasOwnProperty.call(frozenStep, 'spaceId') ? frozenStep.spaceId : o.spaceId;
    const space = recordedSpace !== undefined ? recordedSpace && MH.spaces ? MH.spaces.byId(recordedSpace) : null : T.currentSpace(o.sessionId);
    // Frozen identity also exists for personal workflows (snapshot:null).
    // Permission scope comes from actual team ownership, never field presence.
    const protectedMode = !!recordedSpace || !!space || !!(frozenStep && frozenStep.memberId) || !!(snapshot && snapshot.spaceId);
    const displaySpace = snapshot && snapshot.memberId ? { ...(space || {}), members: (space && space.members || []).filter(member => member.id !== snapshot.memberId).concat({ ...snapshot, id: snapshot.memberId }) } : space;
    MH.modal({
      title: o.title, desc: o.desc, width: 620,
      className: 'tm-modal',
      body: '<div class="tm-edit">' +
        (space || o.memberId ? '<div class="tm-edit-row"><label class="tm-edit-label" for="tm-e-member">空间成员</label><div class="tm-edit-field"><select class="select" id="tm-e-member">' + T.memberOptions(displaySpace, o.memberId, frozenStep?.memberSpaceId || recordedSpace) + '</select><p class="tm-edit-hint">' + (frozenStep ? '保留创建时的成员与配置。明确更换成员或运行设置会建立新步骤定义；旧任务记录保留。' : '绑定后引擎、模型、强度和执行方式跟随成员配置，说明由后端追加一次。') + '</p></div></div>' : '') +
        '<div class="tm-edit-row"><label class="tm-edit-label" for="tm-e-agent">智能体</label>' +
        '<div class="tm-edit-field"><select class="select" id="tm-e-agent">' + agentOptions(o.engine) + '</select>' +
        '<p class="tm-edit-hint" data-agent-hint></p></div></div>' +
        '<div class="tm-edit-row" data-pi-source-row hidden><label class="tm-edit-label" for="tm-e-source">模型来源</label><div class="tm-edit-field"><select class="select" id="tm-e-source"></select><p class="tm-edit-hint">每位 Pi 成员独立绑定来源；来源更新后请重新选择。</p></div></div>' +
        '<div class="tm-edit-row" data-pi-model-row hidden><label class="tm-edit-label" for="tm-e-model">模型</label><div class="tm-edit-field"><select class="select" id="tm-e-model"></select></div></div>' +
        '<div class="tm-edit-row"><label class="tm-edit-label" for="tm-e-role">角色</label>' +
        '<div class="tm-edit-field"><input class="input" id="tm-e-role" maxlength="' + T.LIM.role + '" value="' + esc(o.role || '') + '" placeholder="例如：实现、审查">' +
        '<p class="tm-edit-hint">显示在这一步的卡片上，方便识别它是谁负责的。</p></div></div>' +
        '<div class="tm-edit-row"><span class="tm-edit-label">执行方式</span>' +
        '<div class="tm-edit-field"><div class="tm-radios" role="radiogroup" aria-label="执行方式">' + modeRows('tm-e-mode', o.mode, o.engine, protectedMode) + '</div></div></div>' +
        '<div class="tm-edit-row is-top"><label class="tm-edit-label" for="tm-e-text">步骤内容</label>' +
        '<div class="tm-edit-field"><textarea class="textarea tm-edit-text" id="tm-e-text" rows="6" maxlength="4000" spellcheck="false">' + esc(o.text || '') + '</textarea>' +
        '<p class="tm-edit-hint">' + (o.goal ? '保存时会在指令后面附上「' + esc(T.TASK_LABEL) + '」和用户任务。' : '完整内容会直接交给这一步的智能体，请包含它需要处理的任务。') + '</p></div></div>' +
        '</div><div class="field-error" role="alert" hidden></div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-ok>' + esc(o.ok) + '</button>',
      onMount: (dlg, close) => {
        const selEl = dlg.querySelector('#tm-e-agent'), roleEl = dlg.querySelector('#tm-e-role'), textEl = dlg.querySelector('#tm-e-text');
        const hint = dlg.querySelector('[data-agent-hint]');
        const err = dlg.querySelector('.field-error');
        const sourceEl = dlg.querySelector('#tm-e-source'), modelEl = dlg.querySelector('#tm-e-model');
        const memberEl = space || o.memberId ? dlg.querySelector('#tm-e-member') : null;
        let saving = false, loadingSources = false, revision = o.sourceConnectionRevision, modeEngine = o.engine, configurationChanged = false;
        const renderModels = (selected) => {
          const source = T.sourceOf(sourceEl.value);
          modelEl.innerHTML = '<option value="">选择模型</option>' + ((source && source.models) || []).map((model) => { const m = typeof model === 'string' ? { id: model } : model; return '<option value="' + esc(m.id) + '"' + (m.id === selected ? ' selected' : '') + '>' + esc(m.name || m.id) + '</option>'; }).join('');
          if (frozenStep && selected && !(source && source.models || []).some(model => (typeof model === 'string' ? model : model.id) === selected)) modelEl.innerHTML += '<option value="' + esc(selected) + '" selected>' + esc(selected + '（创建时配置）') + '</option>';
        };
        const loadSources = async () => {
          if (loadingSources || selEl.value !== 'pi') return;
          loadingSources = true;
          try {
            await M.loadModelSources();
            if (!dlg.isConnected) return;
            const selected = sourceEl.value || o.sourceConnectionId || '';
            sourceEl.innerHTML = '<option value="">选择模型来源</option>' + (M.modelSources || []).map((s) => '<option value="' + esc(s.id) + '"' + (s.id === selected ? ' selected' : '') + '>' + esc(s.name || s.id) + '</option>').join('');
            renderModels(modelEl.value || o.model);
          } catch (e) { if (dlg.isConnected) { err.textContent = '无法读取模型来源，请关闭后重试'; err.hidden = false; } }
          finally { loadingSources = false; }
        };
        const toggleRow = (rowEl, show, animate) => {
          if (!rowEl) return;
          if (animate && MH.motion && typeof MH.motion.toggleSlide === 'function') MH.motion.toggleSlide(rowEl, !show);
          else rowEl.hidden = !show;
        };
        const setHint = (animate) => {
          const a = T.agentOf(selEl.value);
          const pi = selEl.value === 'pi';
          T.modeOptions(selEl.value, protectedMode).forEach((mode) => {
            const control = dlg.querySelector('input[name="tm-e-mode"][value="' + mode + '"]');
            if (control) control.disabled = !!T.stepModeProblem({ engine: selEl.value, executionMode: mode }, protectedMode);
          });
          const radios = dlg.querySelector('.tm-radios');
          const selected = (dlg.querySelector('input[name="tm-e-mode"]:checked') || {}).value;
          if (radios) radios.innerHTML = modeRows('tm-e-mode', modeEngine === selEl.value ? selected || o.mode : T.normalizeMode(selEl.value, selected, protectedMode), selEl.value, protectedMode);
          modeEngine = selEl.value;
          hint.textContent = selEl.value === 'dsh' ? T.boundaryOf('native', 'dsh').text : pi ? T.boundaryOf('project', 'pi').text : a ? T.agentDesc(a) : '';
          toggleRow(dlg.querySelector('[data-pi-source-row]'), pi, animate);
          toggleRow(dlg.querySelector('[data-pi-model-row]'), pi, animate);
          if (pi) loadSources();
        };
        sourceEl.addEventListener('change', () => { configurationChanged = true; revision = (T.sourceOf(sourceEl.value) || {}).revision; renderModels(null); });
        modelEl.addEventListener('change', () => { configurationChanged = true; });
        selEl.addEventListener('change', () => { configurationChanged = true; setHint(true); });
        dlg.querySelector('.tm-radios').addEventListener('change', () => { configurationChanged = true; });
        setHint(false);
        const paintMember = (animate) => {
          const member = frozenStep && !configurationChanged ? snapshot && { ...snapshot, ...frozenStep, id: snapshot.memberId } : T.spaceMember({ memberId: memberEl && memberEl.value, memberSpaceId: space?.id }, space);
          selEl.disabled = !!member;
          if (member) { selEl.value = member.engine; setHint(animate); }
          sourceEl.disabled = !!member; modelEl.disabled = !!member;
          dlg.querySelectorAll('input[name="tm-e-mode"]').forEach(control => { control.disabled = !!member || !!T.stepModeProblem({ engine: selEl.value, executionMode: control.value }, protectedMode); if (member) control.checked = control.value === T.normalizeMode(member.engine, member.executionMode, true); });
        };
        if (memberEl) { memberEl.addEventListener('change', () => { configurationChanged = true; paintMember(true); }); paintMember(false); }
        const ok = async () => {
          if (saving || loadingSources) return;
          const text = textEl.value.trim();
          if (!text) { err.textContent = '步骤内容不能为空'; err.hidden = false; return; }
          const mode = selEl.value === 'dsh' ? 'native' : (dlg.querySelector('input[name="tm-e-mode"]:checked') || {}).value || 'project';
          const btn = dlg.querySelector('[data-ok]');
          saving = true;
          btn.disabled = true;
          try {
            const role = roleEl.value.trim();
            const outputText = text + (o.goal ? '\n\n' + T.TASK_LABEL + '\n' + o.goal : '');
            if (frozenStep && !configurationChanged) { await o.onOk({ patch: { role, text: outputText } }); if (dlg.isConnected) close(); return; }
            const memberId = memberEl ? memberEl.value || null : null;
            const memberChanged = !frozenStep || memberId !== (frozenStep.memberId || null);
            if (memberChanged && memberId && !T.spaceMember({ memberId, memberSpaceId: space?.id }, space)) throw new Error('该成员不属于这个团队空间，请重新选择');
            const candidate = { memberId, engine: selEl.value, executionMode: mode, sourceConnectionId: selEl.value === 'pi' ? sourceEl.value : null, sourceConnectionRevision: selEl.value === 'pi' ? revision : null, model: selEl.value === 'pi' ? modelEl.value : frozenStep && selEl.value === frozenStep.engine ? frozenStep.model : null, effort: frozenStep && selEl.value === frozenStep.engine ? frozenStep.effort : null };
            const binding = memberChanged ? T.effectiveSpaceStep(candidate, space) : candidate;
            const modeProblem = T.stepModeProblem(binding, protectedMode);
            if (modeProblem) throw new Error(modeProblem);
            if (binding.engine === 'pi') {
              await M.loadModelSources();
              const problem = T.stepSourceProblem(binding, protectedMode);
              if (problem) throw new Error(problem);
            }
            if (!dlg.isConnected) return;
            if (frozenStep) {
              const patch = { role, text: outputText };
              for (const key of ['memberId', 'engine', 'model', 'effort', 'executionMode', 'sourceConnectionId', 'sourceConnectionRevision']) if ((binding[key] ?? null) !== (frozenStep[key] ?? null)) patch[key] = binding[key] ?? null;
              await o.onOk({ patch });
            } else await o.onOk({ memberId, engine: binding.engine, ...(binding.engine === 'pi' || memberId ? { ...T.workflowStepBinding(binding), model: binding.model, effort: binding.effort } : {}), role, executionMode: binding.executionMode, text: outputText }); if (dlg.isConnected) close();
          }
          catch (e2) { err.textContent = T.errText(e2); err.hidden = false; saving = false; btn.disabled = false; }
        };
        dlg.querySelector('[data-ok]').addEventListener('click', ok);
        textEl.addEventListener('keydown', (e2) => { if (e2.key === 'Enter' && (e2.ctrlKey || e2.metaKey)) ok(); });
        dlg.querySelector('#tm-e-role').addEventListener('keydown', (e2) => { if (e2.key === 'Enter' && !e2.isComposing) { e2.preventDefault(); textEl.focus(); } });
      }
    });
  }

  /* ================= 动作 ================= */
  function onRun(fn) { return function (el, e) { if (view && view.root && view.root.contains(el)) fn(el, e); }; }
  async function resumeReviewLoop(id,body) {
    const result=await MH.api.post('/api/workflows/'+encodeURIComponent(id)+'/resume',body);
    M.kick();
    try { await M.refreshWorkflows();refresh(); }
    catch (error) { MH.toast('处理请求已提交，但状态刷新失败，请重新打开运行记录。'); }
    return result;
  }
  T.resumeReviewLoop=resumeReviewLoop;
  function loopResolutionModal(kind) {
    if(!run || !run.reviewLoop || run.status!=='paused')return;
    const id=run.id,expectedReason=kind==='extend'?'round_limit':'invalid_review',min=Number(run.reviewLoop.maxRounds)+1;
    if(run.reviewLoop.pauseReason!==expectedReason || (kind==='extend' && min>5))return;
    MH.modal({title:kind==='extend'?'增加审查轮次':'人工处理审查结论',className:'tm-modal',width:580,
      desc:kind==='extend'?'继续由原实现会话修正，再交给审查者复审。最多允许 5 轮。':'请先阅读这一轮的真实回复。你的决定会单独记录，不会标记为 Agent 自己通过了审查。',
      body:kind==='extend'?'<div class="tm-edit"><label for="tm-loop-new-limit">新的总审查轮数</label><select class="select" id="tm-loop-new-limit">'+[1,2,3,4,5].filter(n=>n>=min).map(n=>'<option value="'+n+'">'+n+' 轮</option>').join('')+'</select></div><p class="field-error" role="alert" hidden></p>':
        '<div class="tm-edit"><label for="tm-loop-verdict">你的判断</label><select class="select" id="tm-loop-verdict"><option value="">请选择</option><option value="changes_requested">仍需修改，交回实现者</option><option value="pass">接受当前成果，结束接力</option></select><label for="tm-loop-summary">判断依据</label><textarea class="textarea" id="tm-loop-summary" rows="3" maxlength="4000" placeholder="说明你核实了什么，以及决定的理由"></textarea><div data-loop-issues hidden><label for="tm-loop-issues">需要修正的问题（每行一条）</label><textarea class="textarea" id="tm-loop-issues" rows="4" maxlength="40000"></textarea><p class="tm-edit-hint">最多 20 条，每条不超过 2,000 字。</p></div></div><p class="field-error" role="alert" hidden></p>',
      foot:'<button class="btn btn-secondary" data-close>返回</button><button class="btn btn-primary" data-loop-confirm>确认并继续</button>',
      onMount(dlg,close){
        const button=dlg.querySelector('[data-loop-confirm]'),error=dlg.querySelector('.field-error');let saving=false;
        const verdict=dlg.querySelector('#tm-loop-verdict');
        if(verdict)verdict.addEventListener('change',()=>{
          const issuesBox=dlg.querySelector('[data-loop-issues]');
          const show=verdict.value==='changes_requested';
          if(issuesBox){
            if(MH.motion&&typeof MH.motion.toggleSlide==='function')MH.motion.toggleSlide(issuesBox,!show);
            else issuesBox.hidden=!show;
          }
          if(error&&!error.hidden)error.hidden=true;
          button.textContent=verdict.value==='pass'?'确认并结束':'确认并继续';
        });
        const submitResolution = async()=>{
          if(saving)return;const current=M.workflow(id);
          if(!current||current.status!=='paused'||current.reviewLoop?.pauseReason!==expectedReason){error.textContent='运行状态已变化，请关闭弹窗后重新查看。';error.hidden=false;return;}
          let body;
          if(kind==='extend'){const value=Number(dlg.querySelector('#tm-loop-new-limit').value);if(!Number.isInteger(value)||value<=current.reviewLoop.maxRounds||value>5){error.textContent='请选择比当前上限更大、且不超过 5 的轮数。';error.hidden=false;return;}body={maxReviewRounds:value};}
          else {const summary=dlg.querySelector('#tm-loop-summary').value.trim(),v=verdict.value;const issues=v==='changes_requested'?dlg.querySelector('#tm-loop-issues').value.split('\n').map(x=>x.trim()).filter(Boolean):[];
            if(!['pass','changes_requested'].includes(v)||!summary||(v==='changes_requested'&&!issues.length)||issues.length>20||issues.some(x=>x.length>2000)){error.textContent='请明确判断并填写依据；需要修改时至少列出一个有效问题。';error.hidden=false;return;}
            body={reviewDecision:{verdict:v,summary,issues}};
          }
          saving=true;button.disabled=true;error.hidden=true;
          try{await resumeReviewLoop(id,body);close();}catch(e){error.textContent=T.errText(e);error.hidden=false;}finally{saving=false;button.disabled=false;}
        };
        button.addEventListener('click',submitResolution);
        if(typeof dlg.addEventListener==='function'){
          dlg.addEventListener('input',()=>{if(error&&!error.hidden)error.hidden=true;});
          dlg.addEventListener('keydown',(ev)=>{if((ev.ctrlKey||ev.metaKey)&&ev.key==='Enter'&&!ev.isComposing){ev.preventDefault();submitResolution();}});
        }
      }
    });
  }
  A['tm-loop-resolve']=onRun(()=>loopResolutionModal('resolve'));
  A['tm-loop-extend']=onRun(()=>loopResolutionModal('extend'));
  function stepIndexNow(id, step, fallback) {
    const wf = M.workflow(id);
    const index = wf && step.id ? wf.steps.findIndex((s) => s.id === step.id) : fallback;
    if (!wf || index < 0 || !wf.steps[index]) throw new Error('这一步已经被删除，请关闭后重新选择');
    return index;
  }
  async function repairStepModel(wf, step, index, anchor) {
    const project = M.session(wf.sessionId)?.project;
    const sp = T.currentSpace(wf.sessionId);
    const allowed = model => !sp || MH.spaces.modelAllowed(sp, { engine: 'codex', model });
    const save = async model => {
      const i = stepIndexNow(wf.id, step, index);
      const latest = M.workflow(wf.id), current = latest.steps[i];
      if (!editableStepModel(latest, current) || current.taskId !== step.taskId || current.model !== step.model ||
          current.memberId !== step.memberId) throw new Error('步骤状态已改变，请重新打开模型选择。');
      if ((model || null) === (step.model || null)) throw new Error('请选择与本次失败配置不同的模型。');
      if (!allowed(model)) throw new Error('该模型不在团队空间允许的范围内。');
      const result = await M.workflowStep(wf.id, i, 'patch', { model, effort: null });
      const saved = result.workflow?.steps?.[i];
      if (!saved || (saved.model || null) !== model || (saved.memberId || null) !== (step.memberId || null)) throw new Error('步骤配置已改变，请核对当前模型后再继续。');
      MH.toast(latest.status === 'idle' ? '已更新这一步的模型，可以开始团队任务。' : '已更新这一步的模型，点「继续」重新执行。');
    };
    if (step.memberId) {
      const member = T.spaceMember(step, sp);
      if (!member || member.engine !== 'codex' || (member.executionMode || null) !== (step.executionMode || null)) throw new Error('原成员的归属、引擎或权限已变化，请先核对步骤配置。');
      const result = await MH.spaces.pickMemberModels(sp.id, [step.memberId], project, { excludedModel: step.model });
      if (!result.ok) return;
      const updated = T.spaceMember(step, result.space);
      if (!updated || updated.engine !== member.engine || updated.executionMode !== member.executionMode) throw new Error('成员配置已改变，请重新核对这一步。');
      await save(updated.model || null);
      return;
    }
    const cat = await M.loadModels('codex', project, null, { discover: true });
    if (!anchor.isConnected) return;
    const rows = (cat?.identityVerification === 'pending' ? [] : cat?.models || [])
      .filter(row => row.id && !row.hidden && row.id !== step.model && allowed(row.id));
    const items = rows.map(row => ({ id: row.id, title: row.name || row.id, model: row.id }));
    if (step.model && allowed(null)) items.unshift({ id: '__default', title: 'Codex 原生默认', model: null });
    if (!items.length) throw new Error('当前没有其他可选模型，请刷新模型目录或检查团队空间允许的模型。');
    MH.menu.open(anchor, { label: '更换此步的 Codex 模型', items, side: 'top', onSelect: item => {
      save(item.model).catch(error => MH.toast(T.errText(error)));
    } });
  }
  /** 展开、收起卡片里的一块（指令、过程、回复全文）：卡片高度用弹簧过渡，焦点留在按钮上 */
  function toggle(el, key, forceOpen) {
    if (!run || !key) return;
    const card = el.closest('.tm-tl-card');
    const was = !!view.open[key];
    view.open[key] = forceOpen ? true : !was;
    T.resize(card, paintSteps);
    if (!was && view.open[key] && card && !T.reducedMotion()) {
      const panelId = key.startsWith('tx') ? 'tm-tx-' + key.slice(2) : key.startsWith('pr') ? 'tm-pr-' + key.slice(2) : '';
      const panel = panelId && card.querySelector('#' + CSS.escape(panelId));
      if (panel && typeof panel.animate === 'function') {
        panel.animate([{ opacity: 0, transform: 'translateY(-5px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      }
    }
    if (was && !view.open[key] && key.startsWith('out') && card) card.scrollIntoView({ block: 'nearest', behavior: T.reducedMotion() ? 'auto' : 'smooth' });
  }
  A['tm-goto-step'] = onRun((el) => { if (run) goToStep(+el.dataset.index); });
  A['tm-x-toggle'] = onRun((el) => toggle(el, el.dataset.key));
  A['tm-proc-toggle'] = onRun((el) => toggle(el, el.dataset.key));
  A['tm-out-toggle'] = onRun((el) => toggle(el, el.dataset.key));
  A['tm-proc-more'] = onRun((el) => toggle(el, el.dataset.key, true));
  A['tm-goal'] = onRun((el) => {
    const box = el.closest('.tm-run-goal');
    if (!box) return;
    const open = !box.classList.contains('is-open');
    T.resize(box, () => box.classList.toggle('is-open', open));
    el.textContent = open ? '收起' : '展开全文';
    el.setAttribute('aria-expanded', String(open));
  });
  /* 「在对话中查看」：普通点击交给链接打开任务，任务页挂好后再滚到这一步的回复；Ctrl、⌘ 或中键新开标签页时不处理 */
  let reveal = null;
  A['tm-open-reply'] = function (el, e) {
    if (!e || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
    const sid = el.dataset.sid, mid = el.dataset.mid;
    if (!sid || !mid) return;
    if (reveal) reveal();
    let timer = 0;
    const off = MH.on('route', (r) => {
      if (!r || r.name !== 'task' || r.params.id !== sid) return;
      done();
      let n = 0;
      const seek = () => {
        const target = document.querySelector('#view [data-block="' + CSS.escape(mid) + '"]') || document.querySelector('#view [data-mid="' + CSS.escape(mid) + '"]');
        if (target) target.scrollIntoView({ block: 'start' });
        else if (++n < 30) requestAnimationFrame(seek);
      };
      requestAnimationFrame(seek);
    });
    function done() { off(); clearTimeout(timer); if (reveal === done) reveal = null; }
    timer = setTimeout(done, 4000);
    reveal = done;
  };
  A['tm-wf'] = onRun(async (el) => {
    if (!run) return;
    const op = el.dataset.op;
    if (op === 'cancel') {
      MH.confirm({
        title: '取消这个团队任务？', desc: '会停止当前步骤并取消后面还没开始的步骤。已经完成的步骤和它的回复都会保留。', ok: '取消团队任务', danger: true,
        onOk: async () => {
          try { await M.workflowAction(run.id, 'cancel'); MH.toast('已取消这个团队任务'); refresh(); }
          catch (err) { MH.toast(T.errText(err)); }
        }
      });
      return;
    }
    el.setAttribute('aria-disabled', 'true');
    try { await M.workflowAction(run.id, op); refresh(); }
    catch (err) { MH.toast(T.errText(err)); }
    finally { if (el.isConnected) el.removeAttribute('aria-disabled'); }
  });
  A['tm-step-op'] = onRun(async (el) => {
    if (!run) return;
    const i = +el.dataset.index, op = el.dataset.op, step = run.steps[i];
    if (!step) return;
    try {
      if (op === 'model' && editableStepModel(run, step)) {
        await repairStepModel(run, step, i, el);
      } else if (op === 'retry') {
        // 小组停下来时，重试就是让整个小组继续：后端只重跑没完成的成员，已经完成的保留
        const first = run.status !== 'running' && (i === T.curIndex(run) || inGroup(i));
        el.setAttribute('aria-disabled', 'true');
        try {
          if (first) await M.workflowAction(run.id, run.status === 'idle' ? 'start' : 'resume');
          else await M.resumeTask(step.taskId);
        } finally { if (el.isConnected) el.removeAttribute('aria-disabled'); }
        MH.toast('已重新开始第 ' + (i + 1) + ' 步');
        refresh();
      } else if (op === 'skip') {
        const go = run.status !== 'running';
        const id = run.id;
        MH.confirm({
          title: '跳过第 ' + (i + 1) + ' 步「' + (step.role || MH.engineName(step.engine)) + '」？',
          desc: '这一步不会运行，后面的成员看不到它的结果。' + (go ? '接下来会自动继续下一步。' : ''),
          ok: '跳过', danger: true,
          onOk: async () => {
            try {
              await M.workflowStep(id, stepIndexNow(id, step, i), 'skip');
              MH.toast('已跳过第 ' + (i + 1) + ' 步');
              refresh();
              const fresh = M.workflow(id);
              if (go && fresh && fresh.status !== 'completed' && fresh.status !== 'cancelled') {
                try { await M.workflowAction(id, fresh.status === 'paused' ? 'resume' : 'start'); refresh(); }
                catch (err) { MH.toast('已跳过此步，下一步未开始：' + T.errText(err)); }
              }
            } catch (err) { MH.toast(T.errText(err)); }
          }
        });
      } else if (op === 'delete') {
        const id = run.id;
        MH.confirm({
          title: '删除第 ' + (i + 1) + ' 步？', desc: '这一步还没有开始，删除后不会执行，后面的步骤依次前移。', ok: '删除', danger: true,
          onOk: async () => {
            try { await M.workflowStep(id, stepIndexNow(id, step, i), 'delete'); MH.toast('已删除第 ' + (i + 1) + ' 步'); refresh(); }
            catch (err) { MH.toast(T.errText(err)); }
          }
        });
      } else if (op === 'edit') {
        const id = run.id;
        const parts = T.splitText(step.text);
        stepModal({
          title: '修改第 ' + (i + 1) + ' 步', desc: '这一步还没有跑，或者需要按新的内容重跑。保存后点「重试此步」或「继续」才会执行。',
          sessionId: run.sessionId, spaceId: run.spaceId, memberId: step.memberId, frozenStep: step,
          engine: step.engine, sourceConnectionId: step.sourceConnectionId, sourceConnectionRevision: step.sourceConnectionRevision, model: step.model, role: step.role, mode: step.executionMode, text: parts.instruction || step.text, goal: parts.instruction ? parts.task : '', ok: '保存',
          onOk: async (body) => {
            await M.workflowStep(id, stepIndexNow(id, step, i), 'patch', body.patch || { memberId: body.memberId, engine: body.engine, role: body.role, executionMode: body.executionMode, text: body.text, ...T.workflowStepBinding(body), model: body.memberId || body.engine === 'pi' ? body.model : body.engine === step.engine ? step.model : null, effort: body.memberId ? body.effort : body.engine === step.engine ? step.effort : null });
            MH.toast('已修改第 ' + (i + 1) + ' 步，点「继续」执行新的内容', { icon: 'check-circle' });
            refresh();
          }
        });
      } else if (op === 'insert') {
        const at = Math.min(run.steps.length, i + 1);
        const id = run.id, currentView = view;
        stepModal({
          title: '在第 ' + (i + 1) + ' 步之后插入一步', desc: '新步骤不会自动运行；插好后点「继续」。',
          sessionId: run.sessionId, memberId: null,
          engine: (M.agents().find((a) => a.state === 'ok') || {}).id || step.engine, role: '', mode: 'project', text: '', goal: run.goal || '', ok: '插入',
          onOk: async (body) => {
            await M.workflowStep(id, null, 'insert', { index: at, step: { memberId: body.memberId, engine: body.engine, role: body.role, executionMode: body.executionMode, text: body.text, ...T.sourceBinding(body), ...(body.engine === 'pi' || body.memberId ? { model: body.model, effort: body.effort } : {}) } });
            MH.toast('已插入第 ' + (at + 1) + ' 步', { icon: 'check-circle' });
            if (view === currentView) { refresh(); setTimeout(() => { if (view === currentView && run && run.steps[at]) goToStep(at); }, 60); }
          }
        });
      }
    } catch (err) { MH.toast(T.errText(err)); }
  });

  /* ================= 挂载 ================= */
  T.mountRun = function (host) {
    if (!view || !run) return () => {};
    const v = view;
    view.root = host;
    T.seedRegions(host);
    M.watch(run.sessionId);
    watchRunMembers();
    // 任务原文超过三行时才给「展开全文」
    const goal = host.querySelector('.tm-run-goal-text'), more = host.querySelector('.tm-goal-more');
    if (goal && more) more.hidden = goal.scrollHeight <= goal.clientHeight + 1;
    fitOutputs(host);
    // 窗口或侧栏宽度变了，文字的行数跟着变：重新量一次要不要折叠
    let lastW = 0, fitRaf = 0;
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
      const w = Math.round(entries[0].contentRect.width), first = !lastW;
      if (w === lastW) return;
      lastW = w;
      if (first || fitRaf) return;
      fitRaf = requestAnimationFrame(() => {
        fitRaf = 0;
        if (view !== v) return;
        fitOutputs(host);
        const box = goal && goal.closest('.tm-run-goal');
        if (box && more && !box.classList.contains('is-open')) more.hidden = goal.scrollHeight <= goal.clientHeight + 1;
      });
    }) : null;
    if (ro) ro.observe(T.R(host, 'wf-steps') || host);
    const offs = [
      MH.on('workflows', refresh),
      MH.on('tasks', refresh),
      MH.on('sessions', refresh),
      MH.on('session', refresh),
      MH.on('connections', refresh)
    ];
    // 运行中每秒刷新一次实时文字和用时（内容没变时什么也不做）
    let raf = 0;
    v.live = setInterval(() => {
      if (view !== v || !run || document.hidden || run.status !== 'running' || raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (view !== v || !run || run.status !== 'running') return;
        paintSteps();
      });
    }, 1000);
    return function () {
      closeRunMembers(v);
      offs.forEach((f) => f());
      clearInterval(v.live);
      clearTimeout(v.flashTimer);
      if (raf) cancelAnimationFrame(raf);
      if (fitRaf) cancelAnimationFrame(fitRaf);
      if (ro) ro.disconnect();
      M.unwatch();
      if (view === v) { view = null; run = null; }
    };
  };
  T.refreshRun = function () { if (run) refresh(); };
})();

/* ---------- 视图 ---------- */
(function () {
  const MH = window.MH;
  const T = MH._teams;
  let ctx = { mode: '', root: null, offs: [], cleanup: null, params: {} };

  MH.views.teams = {
    title: function (params) {
      if (!MH.model.ready) return '协作团队';
      if (params.id === 'run') return T.runTitle(params.sub);
      if (params.id) return T.editorTitle(params.id);
      return '协作团队';
    },
    render: function (params) {
      if (!MH.model.ready) return '<div class="page-scroll"><div class="page-wrap tm-page"><div class="tm-skeleton"><div class="skeleton" style="height:26px;width:180px"></div><div class="skeleton" style="height:120px"></div></div></div></div>';
      if (params.id === 'run') { ctx.mode = 'run'; return T.runHtml(params.sub); }
      if (params.id) { ctx.mode = 'editor'; return T.editorHtml(params.id); }
      ctx.mode = 'list';
      return T.listHtml();
    },
    mount: function (host, params) {
      ctx.root = host;
      ctx.params = params;
      T.seedRegions(host);
      if (ctx.mode === 'list') {
        T.refreshList(host);
        ctx.offs = [MH.on('workflows', onEvent), MH.on('tasks', onEvent), MH.on('sessions', onEvent), MH.on('settings', onEvent), MH.on('connections', onEvent), MH.on('harnesses', onEvent)];
        ctx.cleanup = null;
      } else if (ctx.mode === 'editor') {
        ctx.cleanup = T.mountEditor(host);
        ctx.offs = [];
      } else {
        ctx.cleanup = T.mountRun(host);
        ctx.offs = [];
      }
    },
    unmount: function () {
      ctx.offs.forEach((f) => f());
      ctx.offs = [];
      if (ctx.cleanup) { ctx.cleanup(); ctx.cleanup = null; }
      ctx.root = null;
    },
    update: function (params) {
      if (ctx.mode === 'run') {
        if (params.sub !== ctx.params.sub) return;
        T.refreshRun();
      } else if (ctx.mode === 'list' && ctx.root) T.refreshList(ctx.root);
    }
  };
  function onEvent() {
    if (ctx.mode === 'list' && ctx.root) T.refreshList(ctx.root);
    T.flushDeferred(ctx.root);
  }
})();
