/* 彗心 v05 · 输入舱：首页新任务与任务内续写共用。
   选择派给单个智能体或协作团队；模型、强度、执行权限；/ 调用提示词（{变量} 用 Tab 跳转）；@ 只引用项目文件；
   附件（上传、拖入、粘贴）；草稿；输入法组合期间不误发送。所有发送都走后端任务队列。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const enc = encodeURIComponent;

  const ROLE_NAMES = ['规划', '调研', '实现', '测试', '审查', '汇总'];
  const VAR_RE = /\{[^{}\n]{1,40}\}/g;
  const localDrafts = new Map();
  const attachmentUploads = new WeakMap();
  const pendingRecalls = new Map();
  const appliedRecalls = new Set();
  const hasDraftSelections = (draft) => Boolean(draft && draft.literalBody === true && draft.text) || ['files', 'refs', 'crossRefs', 'folders', 'skillNames', 'mcpServerNames', 'sshHosts'].some(key => draft && Array.isArray(draft[key]) && draft[key].length);
  const submittedAttachmentGuards = new Map(); // sessionId -> Map<attId, timestamp>
  const DRAFT_SUBMIT_GUARD_MS = 60000;
  function markSubmittedAttachments(sessionId, ids, fileKeys) {
    const idSet = new Set((ids || []).filter(Boolean));
    const keySet = new Set((fileKeys || []).filter(Boolean));
    if (sessionId && idSet.size) {
      let map = submittedAttachmentGuards.get(sessionId);
      if (!map) submittedAttachmentGuards.set(sessionId, map = new Map());
      const now = Date.now();
      for (const id of idSet) map.set(id, now);
    }
    const dropFile = (f) => !f || (f.id && idSet.has(f.id)) || (f.key && keySet.has(f.key));
    const dropRef = (r) => !r || (r.id && idSet.has(r.id));
    if (sessionId && localDrafts.has(sessionId)) {
      const cached = localDrafts.get(sessionId);
      if (cached) {
        if (Array.isArray(cached.files)) cached.files = cached.files.filter(f => !dropFile(f));
        if (Array.isArray(cached.refs)) cached.refs = cached.refs.filter(r => !dropRef(r));
        if (!cached.text && !hasDraftSelections(cached)) localDrafts.delete(sessionId);
      }
    }
    if (idSet.size || keySet.size) {
      for (const hd of homeDrafts.values()) {
        if (!hd) continue;
        if (Array.isArray(hd.files)) hd.files = hd.files.filter(f => !dropFile(f));
        if (Array.isArray(hd.refs)) hd.refs = hd.refs.filter(r => !dropRef(r));
      }
    }
  }
  function unmarkSubmittedAttachments(sessionId, ids) {
    const map = sessionId && submittedAttachmentGuards.get(sessionId);
    if (map) {
      for (const id of ids || []) map.delete(id);
      if (!map.size) submittedAttachmentGuards.delete(sessionId);
    }
    if (typeof M !== 'undefined' && typeof M.unmarkSubmittedAttachments === 'function') {
      M.unmarkSubmittedAttachments(sessionId, ids);
    }
  }
  function isSubmittedAttachment(sessionId, attId) {
    if (!sessionId || !attId) return false;
    const map = submittedAttachmentGuards.get(sessionId);
    const ts = map && map.get(attId);
    if (ts) {
      if (Date.now() - ts <= DRAFT_SUBMIT_GUARD_MS) return true;
      map.delete(attId);
      if (!map.size) submittedAttachmentGuards.delete(sessionId);
    }
    return Boolean(typeof M !== 'undefined' && typeof M.isRecentlySubmittedAttachment === 'function' && M.isRecentlySubmittedAttachment(sessionId, attId));
  }
  /** 任务页输入舱里选的智能体、模型、强度、权限：按会话记在内存里，切走再回来不丢（发送成功后清掉） */
  const threadChoices = new Map();
  // Only a mounted thread can opt its own draft into the panel's managed page.
  const browserControls = new Map();
  const sharedCatalogCache = new Map();
  const sharedProfileCache = new Map();
  const SHARED_CATALOG_TTL_MS = 65000;
  function invalidateSharedCatalogs() { sharedCatalogCache.clear(); sharedProfileCache.clear(); }
  if (MH.on) {
    MH.on('integrations:changed', invalidateSharedCatalogs);
    MH.on('native_commands_updated', invalidateSharedCatalogs);
  }
  /* 与后端 attachments.js 一致。大文件直接交给浏览器上传，视觉图片沿用独立上限。 */
  const ATT_MAX_FILE = 512 * 1024 * 1024, ATT_MAX_IMAGE = 4 * 1024 * 1024;
  const ATT_MAX_TOTAL = 1024 * 1024 * 1024, ATT_MAX_IMAGE_TOTAL = 12 * 1024 * 1024, ATT_MAX_COUNT = 12, ATT_MAX_IMAGE_COUNT = 8;
  const ATT_IMG_MIME = /^image\/(png|jpeg|webp)$/;
  const ATT_IMG_EXT = /\.(png|jpe?g|webp)$/i;
  const ATT_TEXT_MIME = /^(text\/|application\/(json|javascript|xml|x-yaml|yaml|toml|sql|graphql|ld\+json|x-sh|x-httpd-php)$)/;
  const ATT_TEXT_EXT = /\.(txt|md|markdown|json|jsonc|jsonl|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|kts|c|h|cpp|cc|cxx|hpp|cs|css|scss|sass|less|html?|xml|ya?ml|toml|sh|bash|zsh|ps1|bat|cmd|ini|cfg|conf|log|svg|csv|tsv|sql|vue|svelte|php|swift|scala|r|lua|graphql|gql|proto|tex|srt|vtt|diff|patch|env|gitignore|dockerignore|editorconfig|dockerfile|makefile|gradle|properties)$/i;
  const ATT_TEXT_BASENAME = /^(dockerfile|makefile|gemfile|procfile|rakefile|\.env(?:\..+)?|\.gitignore|\.dockerignore|\.npmrc|\.editorconfig)$/i;
  function attKind(file) {
    if (!file) return null;
    const mime = String(file.type || '').toLowerCase().split(';')[0].trim();
    const name = String(file.name || '').trim();
    const base = name.split(/[\\/]/).pop() || name;
    if (ATT_IMG_MIME.test(mime) || ATT_IMG_EXT.test(base)) return 'image';
    if (ATT_TEXT_MIME.test(mime) || ATT_TEXT_EXT.test(base) || ATT_TEXT_BASENAME.test(base)) return 'text';
    return 'file';
  }
  function normalizedAttachmentKind(meta) {
    if (!meta) return 'file';
    if (meta.kind === 'image' || meta.kind === 'text' || meta.kind === 'file') return meta.kind;
    const mime = String(meta.mime || meta.type || '').toLowerCase().split(';')[0].trim();
    const name = String(meta.name || meta.path || meta.sourcePath || '').trim();
    const base = name.split(/[\\/]/).pop() || name;
    if (ATT_IMG_MIME.test(mime) || ATT_IMG_EXT.test(base)) return 'image';
    if (ATT_TEXT_MIME.test(mime) || ATT_TEXT_EXT.test(base) || ATT_TEXT_BASENAME.test(base)) return 'text';
    return 'file';
  }
  const draftWrites = new Map();
  const homeDrafts = new Map();
  MH.on?.('project:relocated', ({ expectedPath, project }) => {
    invalidateSharedCatalogs();
    for (const draft of homeDrafts.values()) {
      if (projectPathKey(draft.project) === projectPathKey(expectedPath) &&
          draft.sessionId && M.session(draft.sessionId)?.project === project.path) draft.project = project.path;
    }
  });
  // Recent failed off-screen submissions stay recoverable in this renderer.
  // Do not replace the new view's draft with an older submission's contents.
  const failedSubmissions = new Map();

  const draftSent = new Map();
  let typingDomShieldArmed = false;
  function hasActiveTypingMotion() {
    try {
      if (MH.state && MH.state.space) return true;
      const tasks = M && Array.isArray(M.tasks) ? M.tasks : null;
      if (tasks && tasks.some((t) => t && (t.status === 'running' || t.status === 'preparing' || t.status === 'stopping'))) return true;
      const sessions = M && Array.isArray(M.sessions) ? M.sessions : null;
      if (sessions && sessions.some((s) => s && (s.busy || s.stopState === 'stopping'))) return true;
      const workflows = M && Array.isArray(M.workflows) ? M.workflows : null;
      if (workflows && workflows.some((w) => w && (w.status === 'running' || w.status === 'stopping'))) return true;
    } catch (_) {}
    return false;
  }
  function engageTypingDomShield() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;
    if (root.dataset.mhTyping !== '1') {
      root.dataset.mhTyping = '1';
    }
    if (!typingDomShieldArmed) {
      if (hasActiveTypingMotion()) {
        root.dataset.mhTypingPause = '1';
      }
      if (typeof MH.afterTyping === 'function') {
        typingDomShieldArmed = true;
        MH.afterTyping(() => {
          typingDomShieldArmed = false;
          if (typeof document !== 'undefined' && document.documentElement) {
            delete document.documentElement.dataset.mhTyping;
            delete document.documentElement.dataset.mhTypingPause;
          }
        });
      }
    }
  }

  // 本机先保留最新输入，按会话顺序保存，切回页面时不必等上一条请求返回。
  // 和服务器上（或正在写入）的内容一样就不写：每次写草稿都会刷新任务的更新时间，只是打开再离开不该改动侧栏排序
  function persistDraft(sessionId, draft) {
    // A lost recall ACK may already have durably restored the queued text.
    // Do not let an older text-only draft write overwrite that recovery point.
    if (pendingRecalls.has(sessionId)) return Promise.resolve();
    const s = M.session(sessionId);
    const base = draftSent.has(sessionId) ? draftSent.get(sessionId) : (s && s.draft) || '';
    if (draft.text === base) {
      if (!draftWrites.has(sessionId) && localDrafts.get(sessionId) === draft && !hasDraftSelections(draft)) localDrafts.delete(sessionId);
      return draftWrites.get(sessionId) || Promise.resolve();
    }
    draftSent.set(sessionId, draft.text);
    const previous = draftWrites.get(sessionId) || Promise.resolve();
    const write = previous.catch(() => {}).then(() => M.patchSession(sessionId, { draft: draft.text }, { compact: true }))
      .then(() => { if (localDrafts.get(sessionId) === draft && !hasDraftSelections(draft)) localDrafts.delete(sessionId); })
      .catch(() => {});
    draftWrites.set(sessionId, write);
    // 写完（成功或失败）后以服务器返回的会话为准；失败时下次还会重试
    write.then(() => { if (draftWrites.get(sessionId) === write) { draftWrites.delete(sessionId); draftSent.delete(sessionId); } });
    return write;
  }

  /* ---------- 小工具 ---------- */
  const BASIC_COMMANDS = [
    { name: 'help', meaning: '查看命令帮助', icon: 'help-circle' },
    { name: 'new', meaning: '新对话，保留当前历史', icon: 'compose', aliases: 'clear' },
    { name: 'model', meaning: '选择当前智能体模型', icon: 'layers' },
    { name: 'effort', meaning: '选择模型支持的思考强度', icon: 'sparkles' },
    { name: 'status', meaning: '查看当前对话状态', icon: 'info', aliases: 'context' },
    { name: 'stop', meaning: '停止当前会话任务', icon: 'square', aliases: 'cancel' },
    { name: 'compact', meaning: '压缩已有原生会话上下文', icon: 'minimize', native: true },
    { name: 'permissions', meaning: '设置执行权限', icon: 'shield', aliases: 'approvals' },
    { name: 'diff', meaning: '查看此对话已记录的文件变更', icon: 'git-diff' },
    { name: 'rename', meaning: '重命名当前任务', icon: 'pencil' },
    { name: 'resume', meaning: '查找并打开历史任务，不启动智能体', icon: 'history' },
    { name: 'skills', meaning: '选择本次任务使用的已导入技能', icon: 'layers' },
    { name: 'mcp', meaning: '选择已登记的 MCP，不启动服务器', icon: 'plug' },
    { name: 'copy', meaning: '复制最近一条已完成的回复', icon: 'copy' },
    { name: 'review', meaning: '原生审查当前未提交变更', icon: 'git-diff', native: true },
    { name: 'fork', meaning: '创建原生会话分支，不复制彗心正文或附件', icon: 'git-branch', native: true },
    { name: 'plan', meaning: '单独输入选择下一回合模式；/plan <任务> 直接提交计划任务（实验功能）', icon: 'list', configuration: true },
    { name: 'exit', meaning: '彗心未接通此原生命令；关闭页面不会停止后台任务', icon: 'x', unsupported: true },
    { name: 'logout', meaning: '彗心未接通登出命令，请使用智能体官方登录管理', icon: 'log-out', unsupported: true },
    { name: 'init', meaning: '彗心未接通此写文件命令，不会自动创建配置', icon: 'file', unsupported: true }
  ];
  function parseBasicCommand(value) {
    const match = String(value).match(/^[ \t]*[/／](help|new|clear|model|effort|status|context|stop|cancel|compact|permissions|approvals|diff|rename|resume|skills|mcp|copy|review|fork|plan|exit|logout|init)(?=$|\s)([\s\S]*)$/i);
    if (!match) return null;
    const token = match[1].toLowerCase();
    return { name: ({ clear: 'new', cancel: 'stop', context: 'status', approvals: 'permissions' })[token] || token, rest: match[2].replace(/^[ \t]+/, ''), raw: String(value) };
  }
  const isBasicCommandStart = (value, position) => /^[ \t]*$/.test(value.slice(0, position));
  function imageInputState(engine, model, sourceId, project) {
    const c = M.connection(engine);
    const caps = (c && c.capabilities) || {};
    // ACP upload is available before initialize negotiates the exact binding.
    // Permit staging/submission; the backend must preflight before enqueueing.
    if (engine !== 'pi' && caps.imageUpload === true && caps.imageRequiresNegotiation === true) return { supported: true, reason: 'negotiation' };
    // An explicit transport=false must not be overridden by a legacy nested flag.
    const transport = typeof caps.image === 'boolean' ? caps.image : caps.promptCapabilities?.image;
    if (transport !== true) return { supported: false, reason: 'transport' };
    if (engine !== 'pi') return { supported: true, reason: null };
    const source = M.modelSource(sourceId);
    if (!source || source.enabled === false || !model) return { supported: false, reason: 'selection' };
    const registered = (source.models || []).find(row => row.id === model);
    if (!registered) return { supported: false, reason: 'selection' };
    // Explicit source configuration wins (including text-only). Only absent
    // metadata can fall back to the exact source-scoped, revision-invalidated cache.
    // When capability remains undeclared ("unknown"), allow explicit send attempts
    // (matching the backend Pi image contract) while keeping verified=false distinct.
    const selected = Array.isArray(registered.input) && registered.input.length
      ? registered : M.modelInfo(engine, model, sourceId, project);
    const input = selected?.input;
    if (!Array.isArray(input) || !input.length || !input.every(value => typeof value === 'string')) return { supported: true, verified: false, reason: 'unknown' };
    if (input.includes('image')) return { supported: true, verified: true, reason: null };
    return { supported: !input.includes('text'), verified: input.includes('text'), reason: input.includes('text') ? 'text-only' : 'unknown' };
  }
  function supportsImage(engine, model, sourceId, project) {
    return imageInputState(engine, model, sourceId, project).supported;
  }
  function modelName(engine, id, sourceId, project) {
    if (!id) return '';
    const m = M.modelInfo(engine, id, sourceId, project);
    return (m && (m.name || m.model)) || id;
  }
  function effortsOf(engine, modelId, sourceId, project) {
    const cat = M.modelCatalog(engine, sourceId, project);
    if (!cat || !['ready', 'refreshing'].includes(cat.status)) return [];
    const id = modelId || cat.currentModel;
    const m = id ? cat.models.find((x) => x.id === id || x.model === id) : cat.models.find((x) => x.isDefault);
    const list = (m && (m.supportedEfforts || m.efforts || []).map((e) => (typeof e === 'string' ? e : e.id))) || [];
    return [...new Set(list.filter((value) => typeof value === 'string' && value))];
  }
  function teamById(id) { return M.teams().find((t) => t.id === id) || null; }
  /** 团队成员配置浮层：每一步的智能体、模型、推理强度；保存写回 settings.teams */
  let teamPop = null;
  function teamConfig(anchor, teamId, project, space) {
    if (teamPop) { teamPop.close(); return; }
    const team = teamById(teamId);
    if (!team) return;
    const draft = team.steps.map((s) => ({ ...s, memberId: s.memberId || null, model: s.model || '', effort: s.effort || '', sourceConnectionId: s.sourceConnectionId || null, sourceConnectionRevision: s.sourceConnectionRevision || null }));
    const engines = Array.from(new Set(team.steps.map((s) => s.engine)));
    team.steps.forEach((step) => { const c = M.modelCatalog(step.engine, step.sourceConnectionId, project); if (step.engine === 'pi' && !step.sourceConnectionId) return; if (!c || c.status === 'idle' || c.status === 'error' || !(c.models && c.models.length)) M.loadModels(step.engine, project, step.sourceConnectionId, { discover: true }); });
    const el = document.createElement('div');
    el.className = 'menu cmp-team-pop';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', '团队成员设置');
    const opts = (list, cur, none) => '<option value="">' + esc(none) + '</option>' + list.map((o) => '<option value="' + esc(o.v) + '"' + (o.v === cur ? ' selected' : '') + '>' + esc(o.l) + '</option>').join('');
    const rowHtml = (s, i) => {
      s = MH._teams.effectiveSpaceStep(draft[i], space);
      const member = MH._teams.spaceMember(s, space);
      if (member) return '<div class="ctp-row"><span class="ctp-n">' + (i + 1) + '</span>' + MH.tile(s.engine, 20) + '<span class="ctp-who"><b>' + esc(member.name) + '</b><span>运行设置跟随空间成员</span></span><select class="select ctp-sel" data-i="' + i + '" data-f="memberId" aria-label="第 ' + (i + 1) + ' 步空间成员">' + MH._teams.memberOptions(space, s.memberId, s.memberSpaceId) + '</select></div>';
      const cat = M.modelCatalog(s.engine, draft[i].sourceConnectionId, project);
      const ready = cat && (cat.status === 'ready' || cat.status === 'refreshing') && cat.models.length;
      const models = ready ? cat.models.map((m) => ({ v: m.id || m.model, l: m.name || m.model || m.id })) : [];
      if (draft[i].model && !models.some((m) => m.v === draft[i].model)) models.unshift({ v: draft[i].model, l: draft[i].model + (s.engine === 'codex' && M.codexModelSelectionIssue?.(draft[i].model, project) ? '（当前目录未列出）' : '') });
      const efforts = ready ? effortsOf(s.engine, draft[i].model || null, draft[i].sourceConnectionId, project).map((e) => ({ v: e, l: MH.effortLabel(e) })) : [];
      const unknownEffort = draft[i].effort && !efforts.some((e) => e.v === draft[i].effort);
      const loading = cat && cat.status === 'loading', missingSource = s.engine === 'pi' && !M.modelSource(draft[i].sourceConnectionId);
      return '<div class="ctp-row"><span class="ctp-n">' + (i + 1) + '</span>' + MH.tile(s.engine, 20) +
        '<span class="ctp-who"><b>' + esc(s.role || MH.engineName(s.engine)) + '</b><span>' + esc(MH.engineName(s.engine)) + '</span></span>' +
        (space || s.memberId ? '<select class="select ctp-sel" data-i="' + i + '" data-f="memberId" aria-label="第 ' + (i + 1) + ' 步空间成员">' + MH._teams.memberOptions(space, s.memberId, s.memberSpaceId) + '</select>' : '') +
        '<select class="select ctp-sel" data-i="' + i + '" data-f="model" aria-label="第 ' + (i + 1) + ' 步模型"' + (missingSource || loading && !models.length ? ' disabled' : '') + '>' + opts(models, draft[i].model, missingSource ? '先在团队页选择模型来源' : loading ? '读取中…' : s.engine === 'pi' ? '选择模型' : '默认模型') + '</select>' +
        '<select class="select ctp-sel" data-i="' + i + '" data-f="effort" aria-label="第 ' + (i + 1) + ' 步推理强度"' + (!missingSource && (efforts.length || unknownEffort) ? '' : ' disabled') + '>' +
        (unknownEffort ? '<option value="' + esc(draft[i].effort) + '" selected disabled>原配置强度 · 尚未确认</option>' : '') + opts(efforts, draft[i].effort, '默认强度') + '</select></div>';
    };
    const paint = () => {
      el.innerHTML = '<div class="ctp-head"><b>' + esc(team.name) + '</b><span>逐个成员设置模型和推理强度，保存到团队</span></div>' +
        '<div class="ctp-list">' + team.steps.map(rowHtml).join('') + '</div>' +
        '<div class="ctp-err" role="alert" hidden></div>' +
        '<div class="ctp-foot"><a class="link-btn" href="#/teams/' + esc(team.id) + '">编辑团队…</a><span class="grow"></span>' +
        '<button class="btn btn-plain btn-sm" type="button" data-ctp="cancel">取消</button><button class="btn btn-primary btn-sm" type="button" data-ctp="save">保存</button></div>';
    };
    paint();
    document.body.appendChild(el);
    const place = () => MH.placePopover(el, anchor, { side: 'top', align: 'start', gap: 6, maxH: 460 });
    place();
    anchor.setAttribute('aria-expanded', 'true');
    const offModels = MH.on('models', (e) => { if (engines.includes(e)) { paint(); place(); } });
    const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) close(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); anchor.focus(); } };
    function close() {
      if (!teamPop) return;
      teamPop = null;
      offModels();
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', place);
      anchor.setAttribute('aria-expanded', 'false');
      if (MH.motion && MH.motion.leavePopover) MH.motion.leavePopover(el, 180);
      else {
        const ms = (MH.motion && MH.motion.reduced && MH.motion.reduced()) ? 0 : 180;
        if (ms) { el.removeAttribute('role'); el.setAttribute('aria-hidden', 'true'); el.style.pointerEvents = 'none'; el.classList.add('is-leaving'); setTimeout(() => el.remove(), ms); }
        else el.remove();
      }
    }
    setTimeout(() => document.addEventListener('pointerdown', onDown, true), 0);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', place);
    el.addEventListener('change', (e) => {
      const s = e.target.closest('.ctp-sel'); if (!s) return;
      draft[+s.dataset.i][s.dataset.f] = s.value;
      if (s.dataset.f === 'memberId') {
        const step = draft[+s.dataset.i];
        step.memberSpaceId = s.value ? space?.id : null;
        Object.assign(step, MH._teams.effectiveSpaceStep(step, space)); paint(); place();
      }
      if (s.dataset.f === 'model') { const item = draft[+s.dataset.i]; item.effort = ''; if (team.steps[+s.dataset.i].engine === 'pi') item.sourceConnectionRevision = (M.modelSource(item.sourceConnectionId) || {}).revision || null; paint(); place(); }
    });
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-ctp]'); if (!b) { if (e.target.closest('a')) close(); return; }
      if (b.dataset.ctp === 'cancel') { close(); return; }
      const problem = draft.map((item, index) => {
        if (item.memberId) return MH._teams.spaceMember(item, space) ? '' : '第 ' + (index + 1) + ' 步的成员不在当前空间，请重新选择。';
        const modelIssue = item.engine === 'codex' && M.codexModelSelectionIssue?.(item.model, project);
        if (modelIssue) return '第 ' + (index + 1) + ' 步：' + modelIssue;
        if (item.effort && !effortsOf(team.steps[index].engine, item.model || null, item.sourceConnectionId, project).includes(item.effort)) return '第 ' + (index + 1) + ' 步的推理强度尚未由模型目录确认，请选择已支持的强度或默认值。';
        if (team.steps[index].engine !== 'pi') return '';
        const source = M.modelSource(item.sourceConnectionId);
        if (!source || !item.model || !(source.models || []).some(model => model.id === item.model)) return '第 ' + (index + 1) + ' 步需要在团队页选择有效的模型来源和模型。';
        return source.revision !== item.sourceConnectionRevision ? '第 ' + (index + 1) + ' 步来源已更新，请重新选择模型后保存。' : '';
      }).find(Boolean);
      if (problem) { const error = el.querySelector('.ctp-err'); error.textContent = problem; error.hidden = false; return; }
      b.disabled = true;
      const teams = M.teams().map((t) => (t.id !== team.id ? t : Object.assign({}, t, { steps: t.steps.map((s, i) => Object.assign({}, s, draft[i], { memberId: draft[i].memberId || null, model: draft[i].model || null, effort: draft[i].effort || null })) })));
      M.patchSettings({ teams }).then(() => { close(); MH.toast('已保存团队成员设置', { icon: 'check-circle' }); }).catch((err) => { const x = el.querySelector('.ctp-err'); x.textContent = err.message; x.hidden = false; b.disabled = false; });
    });
    teamPop = { close };
    const first = el.querySelector('select:not([disabled])'); if (first) first.focus();
  }
  function referenceMeta(meta, path) {
    return { id: meta.id, path: path || meta.sourcePath, name: meta.name || MH.basename(path || meta.sourcePath), kind: meta.kind, size: meta.bytes || meta.size || 0 };
  }
  function resolveRecalledSshHosts(existing, sshHostIds) {
    const out = [], seen = new Set();
    const push = (item) => {
      if (!item) return;
      const id = String(typeof item === 'string' ? item : (item.id || '')).trim();
      if (!id) return;
      const key = id.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      if (typeof item === 'object' && item.id) out.push(item);
      else {
        const fromCatalog = typeof MH !== 'undefined' && MH.sshUi && typeof MH.sshUi.hostById === 'function' ? MH.sshUi.hostById(id) : null;
        out.push(fromCatalog || { id, alias: id, label: id, host: id, user: '', port: 22, source: 'saved', connected: false, _pendingCatalog: true });
      }
    };
    (existing || []).forEach(push);
    (sshHostIds || []).forEach(push);
    return out.slice(0, 8);
  }
  function recalledDraftState(current, restored) {
    const files = (current.files || []).slice(), refs = (current.refs || []).slice();
    const referenceIds = new Set(restored.references || []);
    for (const meta of restored.attachments) {
      const asReference = referenceIds.has(meta.id) || !!meta.sourcePath;
      if (asReference) {
        const i = files.findIndex(file => file.id === meta.id);
        if (i >= 0) files.splice(i, 1);
        if (!refs.some(ref => ref.id === meta.id)) refs.push(referenceMeta(meta));
      } else if (!files.some(file => file.id === meta.id) && !refs.some(ref => ref.id === meta.id)) {
        files.push({ key: meta.id, id: meta.id, name: meta.name, kind: normalizedAttachmentKind(meta), size: meta.bytes, status: 'ready' });
      }
    }
    const text = String(current.text || ''), queued = restored.text;
    const merged = queued && text ? (restored.addressed ? text + '\n' + queued : queued + '\n' + text) : queued || text;
    const sshHosts = resolveRecalledSshHosts(current.sshHosts, restored.sshHostIds);
    const collaborationMode = (restored.collaborationMode === 'plan' || restored.collaborationMode === 'default')
      ? restored.collaborationMode
      : (current.collaborationMode === 'plan' || current.collaborationMode === 'default' ? current.collaborationMode : null);
    const literalBody = Boolean(restored.literalBody === true || current.literalBody === true);
    return { ...current, text: merged, files, refs,
      skillNames: Array.from(new Set([...(current.skillNames || []), ...restored.skillNames])),
      mcpServerNames: Array.from(new Set([...(current.mcpServerNames || []), ...restored.mcpServerNames])),
      ...(sshHosts.length ? { sshHosts } : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
      ...(literalBody ? { literalBody: true } : {}) };
  }
  function readRecalledDraft(response, taskId, sessionId, expectedTaskSessionId) {
    const invalid = () => { throw Object.assign(new Error('尚未核对到完整的撤回内容，当前输入已保留'), { status: 0, code: 'RECALL_ACK_UNKNOWN' }); };
    const task = response && response.task, draft = response && response.draft;
    const ownsTaskSession = task && task.sessionId === expectedTaskSessionId;
    const expectedText = task?.groupTurn?.addressed ? MH.groupAddress.recallText(task) : String(task?.input?.text || '');
    if (!task || task.id !== taskId || !ownsTaskSession || task.status !== 'cancelled' || task.durability?.persisted === false
      || !draft || draft.sessionId !== sessionId || typeof draft.text !== 'string' || draft.text !== expectedText
      || !Array.isArray(draft.attachments) || !Array.isArray(draft.references) || !Array.isArray(draft.skillNames) || !Array.isArray(draft.mcpServerNames)) return invalid();
    const ids = task.input?.attachments || [], expectedReferences = task.input?.references || [];
    if (!Array.isArray(ids) || !Array.isArray(expectedReferences)) return invalid();
    const sourceIds = task.sessionId === sessionId ? ids : ids.concat(expectedReferences);
    if (sourceIds.some(id => typeof id !== 'string' || !id)) return invalid();
    const expected = new Map(sourceIds.map(id => [id, id]));
    if (task.sessionId !== sessionId && expected.size) {
      // A member's files are cloned into the visible conversation on recall.
      // Use the persisted source-to-draft bindings, including on a replay.
      if (!Array.isArray(draft.attachmentBindings) || draft.attachmentBindings.length !== expected.size) return invalid();
      const mapped = new Set();
      for (const pair of draft.attachmentBindings) {
        if (!expected.has(pair?.sourceId) || mapped.has(pair.sourceId) || typeof pair.draftId !== 'string' || !pair.draftId) return invalid();
        mapped.add(pair.sourceId);
        expected.set(pair.sourceId, pair.draftId);
      }
    }
    const expectedIds = new Set(expected.values()), seen = new Set();
    if (expectedIds.size !== expected.size || draft.attachments.length !== expectedIds.size) return invalid();
    for (const meta of draft.attachments) {
      if (!meta || typeof meta.id !== 'string' || !expectedIds.has(meta.id) || seen.has(meta.id) || meta.sessionId !== sessionId
        || typeof meta.name !== 'string' || !['image', 'text', 'file'].includes(meta.kind) || !Number.isSafeInteger(meta.bytes) || meta.bytes < 0 || meta.bytes > (meta.kind === 'image' ? ATT_MAX_IMAGE : ATT_MAX_FILE)
        || meta.sourcePath != null && typeof meta.sourcePath !== 'string') return invalid();
      seen.add(meta.id);
    }
    for (const id of draft.references) if (typeof id !== 'string' || !seen.has(id)) return invalid();
    if (draft.references.length !== new Set(expectedReferences).size || expectedReferences.some(id => !draft.references.includes(expected.get(id)))) return invalid();
    for (const name of draft.skillNames.concat(draft.mcpServerNames)) if (typeof name !== 'string' || !name || name.length > 256) return invalid();
    let sshHostIds = [];
    if (draft.sshHostIds !== undefined) {
      if (!Array.isArray(draft.sshHostIds) || draft.sshHostIds.length > 8 || draft.sshHostIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 253)) return invalid();
      sshHostIds = draft.sshHostIds.map(id => id.trim());
    }
    let collaborationMode = null;
    if (draft.collaborationMode !== undefined && draft.collaborationMode !== null) {
      if (draft.collaborationMode !== 'plan' && draft.collaborationMode !== 'default') return invalid();
      collaborationMode = draft.collaborationMode;
    }
    let literalBody = false;
    if (draft.literalBody !== undefined && draft.literalBody !== null) {
      if (typeof draft.literalBody !== 'boolean') return invalid();
      literalBody = draft.literalBody;
    }
    if (task.input?.literalBody === true && literalBody !== true) return invalid();
    return { ...draft, sshHostIds, collaborationMode, ...(literalBody ? { literalBody: true } : {}), addressed: !!task.groupTurn?.addressed, addressedMemberId: task.groupTurn?.addressed ? task.memberId : null };
  }
  const isImageAttachment = (file) => {
    if (!file) return false;
    if (file.kind === 'image') return true;
    if (file.kind === 'text' || file.kind === 'file') return false;
    const mime = String(file.mime || file.type || '').toLowerCase().split(';')[0].trim();
    return ATT_IMG_MIME.test(mime) || ATT_IMG_EXT.test(file.name || file.path || '');
  };
  // 预览 URL 只属于当前输入舱；草稿仅保留原 File / 附件 ID，不保存 blob URL。
  function openComposerImageModal(title, url, onClose) {
    const annotateOpts = arguments[3];
    let cleanup = null;
    const canAnnotate = !!(MH.imageAnnotator && typeof MH.imageAnnotator.open === 'function');
    const canImgActions = !!(MH.imageActions && typeof MH.imageActions.bindLightbox === 'function');
    return MH.modal({
      title: title || '图片预览',
      className: 'cmp-image-modal',
      body: '<div class="cmp-image-stage" data-image-stage>' +
        '<div class="cmp-image-loading" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span><span>正在加载图片…</span></div>' +
        '<div class="cmp-image-error"><span>图片暂不可用，请重试或重新上传。</span><button class="btn btn-secondary btn-sm cmp-image-retry" type="button" data-image-retry>重试</button></div>' +
        '<img class="cmp-image-full" src="' + esc(url) + '" alt="' + esc(title || '图片预览') + '"></div>',
      foot: (canImgActions
        ? '<button type="button" class="btn btn-plain btn-sm" data-img-copy data-tip="复制图片" data-kbd="Ctrl C">' + MH.icon('copy', 'ic-xs') + '<span>复制图片</span></button>' +
          '<button type="button" class="btn btn-plain btn-sm" data-img-download data-tip="下载图片">' + MH.icon('download', 'ic-xs') + '<span>下载</span></button>'
        : '') +
        (canAnnotate
          ? '<button type="button" class="btn btn-primary btn-sm" data-cmp-annotate-open>' + MH.icon('pencil', 'ic-xs') + '圈注 / 添加评论</button>'
          : '') +
        '<button type="button" class="btn btn-plain btn-sm" data-image-modal-close aria-label="关闭预览">' + MH.icon('x', 'ic-xs') + '关闭</button>',
      onMount(dialog, closeModal) {
        const footCloseBtn = dialog && dialog.querySelector ? dialog.querySelector('[data-image-modal-close]') : null;
        if (footCloseBtn && typeof closeModal === 'function') footCloseBtn.addEventListener('click', closeModal);
        const openAnnotator = () => {
          if (typeof closeModal === 'function') closeModal();
          if (canAnnotate) MH.imageAnnotator.open({ src: url, name: title || '图片预览', ...(annotateOpts || {}) });
        };
        const annotateBtn = dialog && dialog.querySelector ? dialog.querySelector('[data-cmp-annotate-open]') : null;
        if (annotateBtn && canAnnotate) annotateBtn.addEventListener('click', openAnnotator);
        const cleanupLightbox = canImgActions
          ? MH.imageActions.bindLightbox(dialog, {
            src: url,
            name: title || '图片预览',
            allowAttach: false,
            canAnnotate,
            onAnnotate: canAnnotate ? openAnnotator : null,
            closeModal,
          })
          : null;
        const stage = dialog && dialog.querySelector ? dialog.querySelector('[data-image-stage]') : null;
        const img = stage ? stage.querySelector('img') : (dialog && dialog.querySelector ? dialog.querySelector('img') : null);
        if (!img) {
          cleanup = cleanupLightbox;
          return;
        }
        let timer = 0, closed = false;
        const clearRevealTimer = () => { if (timer) { clearTimeout(timer); timer = 0; } };
        const reveal = () => {
          clearRevealTimer();
          dialog.classList.remove('is-img-loading');
        };
        const markLoaded = () => {
          if (closed) return;
          if (stage) stage.classList.remove('is-loading', 'is-unavailable');
          reveal();
        };
        const markFailed = () => {
          if (closed) return;
          if (stage) {
            stage.classList.remove('is-loading');
            stage.classList.add('is-unavailable');
          }
          reveal();
        };
        const onLoad = () => (img.naturalWidth > 0 ? markLoaded() : markFailed());
        const onError = () => markFailed();
        const onClick = (event) => {
          const retry = event.target && event.target.closest ? event.target.closest('[data-image-retry]') : null;
          if (!retry || !url) return;
          if (stage) {
            stage.classList.remove('is-unavailable');
            stage.classList.add('is-loading');
          }
          img.removeAttribute('src');
          Promise.resolve().then(() => {
            if (!closed && img.isConnected) img.setAttribute('src', url);
          });
        };
        img.addEventListener('load', onLoad);
        img.addEventListener('error', onError);
        if (stage) stage.addEventListener('click', onClick);
        if (img.complete) {
          if (img.naturalWidth > 0) markLoaded();
          else markFailed();
        } else {
          if (stage) stage.classList.add('is-loading');
          dialog.classList.add('is-img-loading');
          timer = setTimeout(reveal, 140);
        }
        cleanup = () => {
          closed = true;
          clearRevealTimer();
          img.removeEventListener('load', onLoad);
          img.removeEventListener('error', onError);
          if (stage) stage.removeEventListener('click', onClick);
          dialog.classList.remove('is-img-loading');
          if (cleanupLightbox) cleanupLightbox();
        };
      },
      onClose() {
        if (cleanup) cleanup();
        if (typeof onClose === 'function') onClose();
      },
    });
  }
  function createAttachmentPreviews() {
    const urls = new Map();
    let disposed = false, closePreview = null, previewKey = null;
    const keyOf = (f) => f.key || f.id;
    function close() {
      const fn = closePreview;
      closePreview = null; previewKey = null;
      if (fn) fn();
    }
    function release(key) {
      const url = urls.get(key);
      if (!url) return;
      if (previewKey === key) close();
      URL.revokeObjectURL(url);
      urls.delete(key);
    }
    function src(f) {
      if (disposed || !isImageAttachment(f) || f.removed) { release(keyOf(f)); return ''; }
      if (f.id) {
        release(keyOf(f));
        // 不接受任意远程、file:、data: 或服务器返回的未验证 preview 地址。
        return /^a_[a-f0-9]{16}$/.test(f.id) ? '/api/files/' + f.id : '';
      }
      const maxImgBytes = typeof ATT_MAX_IMAGE === 'number' ? ATT_MAX_IMAGE : ATT_MAX_FILE;
      if (!f.file || attKind(f.file) !== 'image' || f.file.size > maxImgBytes || !f.file.size) { release(keyOf(f)); return ''; }
      if (!urls.has(keyOf(f)) && typeof URL.createObjectURL === 'function') {
        try { urls.set(keyOf(f), URL.createObjectURL(f.file)); } catch (_) { return ''; }
      }
      return urls.get(keyOf(f)) || '';
    }
    function reconcile(files) {
      const live = new Set(files.map(keyOf));
      if (previewKey && !live.has(previewKey)) close();
      for (const key of urls.keys()) if (!live.has(key)) release(key);
    }
    return {
      src, reconcile, release,
      open(f, annotateOpts) {
        const url = src(f);
        if (!url || disposed) return;
        close(); previewKey = keyOf(f);
        closePreview = openComposerImageModal(f.name || '图片预览', url, () => { closePreview = null; previewKey = null; }, annotateOpts);
      },
      destroy() { disposed = true; close(); for (const key of urls.keys()) release(key); }
    };
  }
  function imageProblem(target, model, sourceId, project, resolvedTeam) {
    if (target.kind === 'team') {
      const team = resolvedTeam || teamById(target.id);
      if (!team || !Array.isArray(team.steps) || !team.steps.length) return '团队不存在或没有成员，请重新选择';
      const problems = team.steps.map((step, index) => {
        const reason = imageProblem({ kind: 'agent', id: step.engine }, step.model, step.sourceConnectionId, project);
        return reason ? '第 ' + (index + 1) + ' 位成员（' + MH.engineName(step.engine) + '）：' + reason : '';
      }).filter(Boolean);
      return problems.join('；');
    }
    const state = imageInputState(target.id, model, sourceId, project);
    if (state.supported) return '';
    if (target.id === 'antigravity') return '当前彗心尚未接通 Antigravity 图片输入；图片未发送给模型，请改用 Codex 或已确认支持图片的 Pi 模型';
    if (target.id !== 'pi') return MH.engineName(target.id) + ' 的当前后端未接通图片输入';
    if (state.reason === 'transport') return '当前 Pi 后端尚未接通图片传输，需要更新运行中的后端；仅勾选模型图片能力不能解决';
    if (state.reason === 'selection') return '请先选择有效的 Pi 模型来源及模型';
    if (state.reason === 'text-only') return '当前 Pi 模型已登记为仅文字输入；请核对来源配置，或选择支持图片的模型';
    return '当前 Pi 模型未声明支持图片（能力未知）；请到设置 → 模型来源核对该模型的“图片输入”配置';
  }
  /** 团队步骤按并行小组分段：相邻、group 相同的几步同时进行，算一段 */
  function stepRuns(steps) {
    const runs = [];
    (steps || []).forEach((s, i) => {
      const last = runs[runs.length - 1];
      if (s.group && last && last.group === s.group) last.steps.push(Object.assign({ i }, s));
      else runs.push({ group: s.group || null, steps: [Object.assign({ i }, s)] });
    });
    return runs;
  }
  const runText = (r, name) => r.steps.map(name).join('、') + (r.steps.length > 1 ? '（同时）' : '');
  function stepLine(team) { return stepRuns(team.steps).map((r) => runText(r, (s) => s.role || MH.engineName(s.engine))).join(' → '); }
  function teamLine(team) { return stepRuns(team.steps).map((r) => runText(r, (s) => MH.engineName(s.engine) + (s.role ? ' ' + s.role : ''))).join(' → '); }
  function firstUsableAgent() {
    const list = M.agents();
    const pref = M.settings.defaultEngine;
    const ok = list.filter((a) => a.state === 'ok' || a.state === 'unknown');
    return (ok.find((a) => a.id === pref) || ok.find((a) => a.id === 'codex') || ok[0] || list[0] || { id: pref || 'codex' }).id;
  }
  function anchorOf(el, side) {
    return { getBoundingClientRect: () => { const r = el.getBoundingClientRect(); return side === 'top' ? { left: r.left, right: r.left + 320, top: r.top, bottom: r.top, width: 320, height: 0 } : r; } };
  }
  function fileKind(file) { return attKind(file) || 'file'; }
  function projectPathKey(value) {
    const path = typeof value === 'string' ? value.replace(/\\/g, '/') : '';
    if (/^\/+$/u.test(path)) return '/';
    if (/^[a-z]:\/+$/i.test(path)) return path.slice(0, 2).toLowerCase() + '/';
    const key = path.replace(/\/+$/, '');
    return /^[a-z]:|^\/\//i.test(key) ? key.toLowerCase() : key;
  }
  function projectDisplayLabel(path) {
    if (!path) return '选择项目';
    const project = (M.projects || []).find(p => p && projectPathKey(p.path) === projectPathKey(path));
    return project && project.label || MH.basename(path);
  }
  function composerProjectChoices(currentPath, includeNative = true) {
    const choices = new Map();
    const hidden = new Set([...(M.archivedProjects || []), ...(M.projects || []).filter(p => p && (p.archived || p.trashedAt || p.deletedAt))].filter(Boolean).map(p => projectPathKey(p.path)));
    const add = (path, title) => {
      if (typeof path !== 'string' || !path || !projectPathKey(path)) return;
      const key = projectPathKey(path);
      if (hidden.has(key)) return;
      if (!choices.has(key)) choices.set(key, { id: path, title: title || projectDisplayLabel(path), desc: path, checked: false });
    };
    (includeNative && typeof M.sidebarProjectGroups === 'function' ? M.sidebarProjectGroups() : []).forEach(g => { if (g && g.path && !(g.project && (g.project.archived || g.project.trashedAt || g.project.deletedAt))) add(g.path, g.label); });
    (M.projects || []).filter(p => p && !p.archived && !p.trashedAt && !p.deletedAt).forEach(p => {
      add(p.path, p.label);
      const item = choices.get(projectPathKey(p.path));
      if (item && p.label) item.title = p.label;
    });
    if (!currentPath) return Array.from(choices.values());
    const key = projectPathKey(currentPath);
    // A native or draft-only folder is still the actual selected working folder.
    // Keep its original path; opening this menu never registers a new project.
    choices.delete(key);
    return [{ id: currentPath, title: projectDisplayLabel(currentPath), desc: currentPath, checked: true }, ...choices.values()];
  }
  function bytes(n) { return n == null ? '' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }

  /* ================= 输入舱实例 ================= */
  function create(host, opts) {
    opts = opts || {};
    const thread = opts.mode === 'thread';
    const local = opts.local || null;
    let modelDiscoveryIntent = !thread;
    let piSelectionEpoch = 0;
    const getSession = () => (thread ? M.session(opts.sessionId) : null);
    const historical = getSession();
    if (historical && (historical.nativeHistory || historical.nativeHistories && Object.keys(historical.nativeHistories).length) && !String(historical.project || '').trim()) {
      const note = document.createElement('div');
      note.className = 'cmp-native-history';
      note.dataset.nativeHistoryReadonly = 'true';
      note.setAttribute('role', 'status');
      note.textContent = '此原生会话仅供查看，暂不能从彗心继续。' + M.nativeHistoryNotice(historical, historical.engine);
      host.appendChild(note);
      const noop = () => {};
      return { el: note, focus: noop, refresh: noop, setText: noop, applyPrompt: noop, setTarget: noop,
        state: { target: { kind: 'agent', id: historical.engine } }, destroy: () => note.remove() };
    }
    const cs = MH.state.compose;
    // A mounted home composer owns its original space even while another
    // space is active and an earlier submission is still settling.
    const homeSpace = !local && !thread ? MH.state.space || null : null;
    const homeText = homeSpace ? (cs.draftsBySpace[homeSpace] ||= {}) : cs;
    let homeDraft = null;
    if (!local && !thread) {
      if (!homeDrafts.has(homeSpace)) homeDrafts.set(homeSpace, {});
      homeDraft = homeDrafts.get(homeSpace);
    }
    // A choice on the home screen belongs to the unfinished personal draft.
    // An empty new conversation must not inherit the last send's model or access.
    if (!thread && !local && !homeSpace && !homeText.draft && !homeDraft.files?.length && !homeDraft.refs?.length) cs.prefs = {};
    else cs.prefs = cs.prefs || {};
    let settings = M.settings || {};
    let defaultProjectRequestPending = false;
    const draftOwner = {};
    const recoveryKey = MH.uid('failed-submission');
    const enginePrefs = {};
    let lastBusy = false;

    /* ---------- 状态 ---------- */
    const st = {
      local: !!local,
      target: { kind: 'agent', id: null },
      targetExplicit: false,
      model: null,
      modelExplicit: false,
      sourceConnectionId: null,
      sourceConnectionRevision: null,
      effort: null,
      effortExplicit: false,
      collaborationMode: null, // Only an explicit choice for the next Codex turn.
      literalBody: false, // Preserved across /plan strip, failed retry, frozen queue & recall-resend.
      mode: null,
      modeExplicit: false,
      permAlert: false,
      permRecovery: null,
      project: null,
      projectExplicit: false,
      files: [],      // { key, file?, id?, name, kind, size, status: pending|uploading|ready|error, error? }
      refs: [],       // { id, path, name, kind, size }
      crossRefs: [],  // { id, kind: 'session'|'team', title }
      folders: [],    // { path, name }
      skillNames: [],
      mcpServerNames: [],
      sshHosts: [],
      sending: false,
      error: '',
      mention: null,  // { kind: '@'|'/', start, query }
      mentionedMemberIds: [],
      mentionAll: false,
      draftSession: null
    };
    function historyCannotResume() {
      return M.nativeHistoryReadOnly(getSession(), st.target.kind === 'agent' ? st.target.id : null);
    }

    /* ---------- 团队空间（任务十三） ----------
       首页跟随当前空间；任务页跟随会话所在的空间。在空间里「交给谁」先选成员：成员决定引擎、模型、强度和权限
       （后端 prepareSpaceInput 以成员设置为准），也可以不指定成员直接选空间允许的智能体（统筹分派模式除外）。
       空间里没有完全访问、没有 DSH，模型只列空间允许的，项目只列空间的工作文件夹。 */
    const SP = MH.spaces;
    st.memberId = null;
    st.groupAll = false;
    function spaceOf() {
      if (local || !SP || !SP.supported()) return null;
      if (thread) { const s = getSession(); return s && s.spaceId ? SP.byId(s.spaceId) : null; }
      return SP.current();
    }
    function curMember() { const sp = spaceOf(); return sp && st.memberId && !st.groupAll ? SP.member(sp, st.memberId) : null; }
    function spaceAllows(engine, model, sourceId, revision, explicitSpace) {
      const sp = explicitSpace !== undefined ? explicitSpace : spaceOf();
      return !sp || SP.modelAllowed(sp, { engine, model: model || null, sourceConnectionId: sourceId || null, sourceConnectionRevision: revision == null ? null : revision });
    }
    function applyMember(m) {
      const resolved = typeof resolvedMemberModel === 'function' ? resolvedMemberModel(m) : null;
      st.groupAll = false;
      st.memberId = m.id;
      st.target = { kind: 'agent', id: m.engine };
      st.model = resolved ? (resolved.model || null) : (m.model || null);
      st.effort = resolved ? (resolved.effort || null) : (m.effort || null);
      st.mode = M.normalizeExecutionMode(m.engine, m.executionMode);
      st.sourceConnectionId = m.engine === 'pi' ? (resolved ? (resolved.sourceConnectionId || null) : (m.sourceConnectionId || null)) : null;
      st.sourceConnectionRevision = m.engine === 'pi' ? (resolved ? (resolved.sourceConnectionRevision ?? null) : (m.sourceConnectionRevision ?? null)) : null;
      st.collaborationMode = null;
    }
    function resolvedMemberModel(m) {
      const fallback = {
        model: (m && m.model) || null,
        effort: (m && m.effort) || null,
        sourceConnectionId: m && m.engine === 'pi' ? (m.sourceConnectionId || null) : null,
        sourceConnectionRevision: m && m.engine === 'pi' ? (m.sourceConnectionRevision ?? null) : null,
      };
      if (!thread || !m || !m.id) return fallback;
      const sid = typeof opts !== 'undefined' && opts ? opts.sessionId : null;
      const savedChoice = sid && typeof threadChoices !== 'undefined' && threadChoices ? threadChoices.get(sid) : null;
      const localMap = savedChoice && savedChoice.memberModels && typeof savedChoice.memberModels === 'object' ? savedChoice.memberModels : null;
      if (localMap && Object.prototype.hasOwnProperty.call(localMap, m.id)) {
        const entry = localMap[m.id];
        if (entry && typeof entry === 'object') {
          return {
            model: Object.prototype.hasOwnProperty.call(entry, 'model') ? (entry.model || null) : fallback.model,
            effort: Object.prototype.hasOwnProperty.call(entry, 'effort') ? (entry.effort || null) : fallback.effort,
            sourceConnectionId: m.engine === 'pi' ? (Object.prototype.hasOwnProperty.call(entry, 'sourceConnectionId') ? (entry.sourceConnectionId || null) : fallback.sourceConnectionId) : null,
            sourceConnectionRevision: m.engine === 'pi' ? (Object.prototype.hasOwnProperty.call(entry, 'sourceConnectionRevision') ? (entry.sourceConnectionRevision ?? null) : fallback.sourceConnectionRevision) : null,
          };
        }
      }
      const s = typeof getSession === 'function' ? getSession() : null;
      const sMap = s && s.memberModels && typeof s.memberModels === 'object' ? s.memberModels : null;
      if (sMap && Object.prototype.hasOwnProperty.call(sMap, m.id)) {
        const entry = sMap[m.id];
        if (entry && typeof entry === 'object') {
          return {
            model: Object.prototype.hasOwnProperty.call(entry, 'model') ? (entry.model || null) : fallback.model,
            effort: Object.prototype.hasOwnProperty.call(entry, 'effort') ? (entry.effort || null) : fallback.effort,
            sourceConnectionId: m.engine === 'pi' ? (Object.prototype.hasOwnProperty.call(entry, 'sourceConnectionId') ? (entry.sourceConnectionId || null) : fallback.sourceConnectionId) : null,
            sourceConnectionRevision: m.engine === 'pi' ? (Object.prototype.hasOwnProperty.call(entry, 'sourceConnectionRevision') ? (entry.sourceConnectionRevision ?? null) : fallback.sourceConnectionRevision) : null,
          };
        }
      }
      const laneId = s && s.groupLanes && typeof s.groupLanes[m.id] === 'string' ? s.groupLanes[m.id] : null;
      const lane = laneId && M && typeof M.session === 'function' ? M.session(laneId) : null;
      if (lane && lane.engine === m.engine) {
        const lp = lane.enginePrefs && lane.enginePrefs[m.engine];
        const hasLanePinned = Boolean(
          (lp && Object.prototype.hasOwnProperty.call(lp, 'model'))
          || (Array.isArray(lane.messages) && lane.messages.length > 0)
          || lane._messageCount > 0
          || lane.nativeId
          || (lane.nativeIds && lane.nativeIds[m.engine])
          || lane.model != null
        );
        if (hasLanePinned) {
          return {
            model: lp && Object.prototype.hasOwnProperty.call(lp, 'model') ? (lp.model || null) : (lane.model || null),
            effort: lp && Object.prototype.hasOwnProperty.call(lp, 'effort') ? (lp.effort || null) : (lane.effort || null),
            sourceConnectionId: m.engine === 'pi' ? ((lane.piBinding && lane.piBinding.sourceConnectionId) || lane.sourceConnectionId || fallback.sourceConnectionId) : null,
            sourceConnectionRevision: m.engine === 'pi' ? ((lane.piBinding && lane.piBinding.sourceConnectionRevision) ?? lane.sourceConnectionRevision ?? fallback.sourceConnectionRevision) : null,
          };
        }
      }
      if (!lane && s && s.engine === m.engine && (s.memberId === m.id || s.groupParentMemberId === m.id)) {
        const sp = s.enginePrefs && s.enginePrefs[m.engine];
        const hasOwnPinned = Boolean(
          (sp && Object.prototype.hasOwnProperty.call(sp, 'model'))
          || (Array.isArray(s.messages) && s.messages.length > 0)
          || s._messageCount > 0
          || s.nativeId
          || (s.nativeIds && s.nativeIds[m.engine])
          || s.model != null
        );
        if (hasOwnPinned) {
          return {
            model: sp && Object.prototype.hasOwnProperty.call(sp, 'model') ? (sp.model || null) : (s.model || null),
            effort: sp && Object.prototype.hasOwnProperty.call(sp, 'effort') ? (sp.effort || null) : (s.effort || null),
            sourceConnectionId: m.engine === 'pi' ? ((s.piBinding && s.piBinding.sourceConnectionId) || s.sourceConnectionId || fallback.sourceConnectionId) : null,
            sourceConnectionRevision: m.engine === 'pi' ? ((s.piBinding && s.piBinding.sourceConnectionRevision) ?? s.sourceConnectionRevision ?? fallback.sourceConnectionRevision) : null,
          };
        }
      }
      return fallback;
    }
    function applyGroupAll(sp) {
      const first = (sp && sp.members && sp.members[0]) || null;
      st.groupAll = true;
      st.memberId = null;
      if (first) {
        const rm = typeof resolvedMemberModel === 'function' ? resolvedMemberModel(first) : first;
        st.target = { kind: 'agent', id: first.engine };
        st.model = rm.model || null;
        st.effort = rm.effort || null;
        st.mode = M.normalizeExecutionMode(first.engine, first.executionMode);
        st.sourceConnectionId = first.engine === 'pi' ? rm.sourceConnectionId || null : null;
        st.sourceConnectionRevision = first.engine === 'pi' ? rm.sourceConnectionRevision ?? null : null;
        st.collaborationMode = null;
      } else {
        constrainToSpace();
      }
    }
    /** 不指定成员时，把智能体的选择收进空间范围：模型不在白名单就换成允许的 */
    function constrainToSpace() {
      const sp = spaceOf();
      if (!sp || st.memberId || st.target.kind !== 'agent') return;
      const e = st.target.id;
      st.mode = M.normalizeExecutionMode(e, st.mode);
      if (!spaceAllows(e, st.model, st.sourceConnectionId, st.sourceConnectionRevision)) {
        const first = (sp.allowedModels || []).find((b) => b.engine === e);
        st.model = first ? first.model || null : null;
        st.effort = null;
        if (e === 'pi') { st.sourceConnectionId = first ? first.sourceConnectionId : null; st.sourceConnectionRevision = first ? first.sourceConnectionRevision : null; }
      }
    }
    function firstSpaceAgent(sp) {
      const ok = M.agents().filter((a) => (a.state === 'ok' || a.state === 'unknown') && SP.engineInSpace(sp, a.id));
      const any = M.agents().filter((a) => a.state !== 'missing' && SP.engineInSpace(sp, a.id));
      return ((ok[0] || any[0]) || {}).id || null;
    }
    function emitTargetChanged() {
      if (local) return;
      MH.emit('compose:changed', {
        target: st.target,
        memberId: st.memberId || null,
        groupAll: Boolean(st.groupAll),
        sessionId: thread ? opts.sessionId : null,
        spaceId: spaceOf()?.id || null,
      });
    }
    function initSpace() {
      const sp = spaceOf();
      if (!sp) {
        st.groupAll = false;
        // 个人空间（团队空间已启用）：上次停在团队模板上的话，回到单个智能体
        if (!local && !thread && SP && SP.supported() && st.target.kind === 'team') { st.target = { kind: 'agent', id: firstUsableAgent() }; applyAgentPrefs(); }
        return;
      }
      if (thread) {
        const s = getSession(), saved = threadChoices.get(opts.sessionId);
        const pending = !saved && MH.teamMode && typeof MH.teamMode.consumePendingChoice === 'function'
          ? MH.teamMode.consumePendingChoice(opts.sessionId, sp.id)
          : null;
        if (sp.mode === 'free' && (sp.members || []).length >= 2) {
          if (pending) {
            if (pending === '__all__') { applyGroupAll(sp); persistChoice(); return; }
            const pm = SP.member(sp, pending);
            if (pm) { applyMember(pm); persistChoice(); return; }
          }
          if (saved) {
            if (saved.groupAll === true) { applyGroupAll(sp); return; }
            const pickedSingle = saved.groupAll === false && saved.memberId ? SP.member(sp, saved.memberId) : null;
            if (pickedSingle) { applyMember(pickedSingle); return; }
            if (saved.groupAll === false && saved.memberId === null) { st.groupAll = false; st.memberId = null; constrainToSpace(); return; }
          }
          const singleMem = s && s.memberId && s.groupTargetMode !== 'all' ? SP.member(sp, s.memberId) : null;
          if (singleMem) applyMember(singleMem);
          else applyGroupAll(sp);
          return;
        }
        st.groupAll = false;
        const pendingMem = pending && pending !== '__all__' ? SP.member(sp, pending) : null;
        if (pendingMem) { applyMember(pendingMem); persistChoice(); return; }
        const id = saved && Object.prototype.hasOwnProperty.call(saved, 'memberId') ? saved.memberId : s.memberId || (sp.mode === 'lead' ? sp.leadMemberId : null);
        const m = SP.member(sp, id);
        if (m) applyMember(m); else { st.memberId = null; constrainToSpace(); }
        return;
      }
      const saved = (cs.spaces && cs.spaces[sp.id]) || {};
      const folders = sp.folders || [];
      st.project = saved.project && SP.folderInSpace(sp, saved.project) ? saved.project : sp.primaryFolder || folders[0] || null;
      st.memberId = null;
      st.groupAll = false;
      if (sp.mode === 'free' && (sp.members || []).length >= 2) {
        const savedMem = saved.groupAll === false && saved.member ? SP.member(sp, saved.member) : null;
        if (savedMem) { applyMember(savedMem); return; }
        if (saved.groupAll === false && saved.member === null && saved.agent && SP.engineInSpace(sp, saved.agent)) {
          st.target = { kind: 'agent', id: saved.agent }; applyAgentPrefs(); constrainToSpace(); return;
        }
        applyGroupAll(sp);
        return;
      }
      let m = SP.member(sp, saved.member);
      if (!m && sp.mode !== 'lead' && saved.member === null && saved.agent && SP.engineInSpace(sp, saved.agent)) {
        st.target = { kind: 'agent', id: saved.agent }; applyAgentPrefs(); constrainToSpace(); return;
      }
      if (!m && sp.mode !== 'lead' && saved.member === null && saved.team && teamById(saved.team)) { st.target = { kind: 'team', id: saved.team }; return; }
      if (!m && sp.mode === 'relay' && sp.relayTeamId && teamById(sp.relayTeamId)) { st.target = { kind: 'team', id: sp.relayTeamId }; return; }
      if (!m) m = SP.member(sp, sp.leadMemberId) || (sp.members || [])[0] || null;
      if (m) { applyMember(m); return; }
      if (st.target.kind !== 'agent' || !SP.engineInSpace(sp, st.target.id)) {
        const id = firstSpaceAgent(sp);
        st.target = { kind: 'agent', id: id || st.target.id || firstUsableAgent() };
        applyAgentPrefs();
      }
      constrainToSpace();
    }
    function setGroupAll(quiet) {
      const sp = spaceOf();
      if (!sp || sp.mode !== 'free' || (sp.members || []).length < 2) return;
      piSelectionEpoch++;
      if (!/[@＠]/.test(input.value)) { st.mentionAll = false; st.mentionedMemberIds = []; }
      applyGroupAll(sp);
      syncMentionsFromInput();
      persistChoice();
      renderAll();
      emitTargetChanged();
      if (!quiet) input.focus();
    }
    function setMember(id, quiet) {
      if (id === '__all__') { setGroupAll(quiet); return; }
      const sp = spaceOf();
      const m = sp && SP.member(sp, id);
      if (!m) return;
      if (thread && typeof M.nativeHistoryReadOnly === 'function' && M.nativeHistoryReadOnly(getSession(), m.engine)) {
        MH.toast('此对话原生历史仅供查看，请切换其他成员或智能体', { icon: 'info' });
        return;
      }
      if (!/[@＠]/.test(input.value)) { st.mentionAll = false; st.mentionedMemberIds = []; }
      const changed = st.memberId !== m.id || st.groupAll;
      if (changed) {
        piSelectionEpoch++;
        applyMember(m);
        syncMentionsFromInput();
        persistChoice();
      } else if (!st.model && !hasPendingMemberModelSave() && m.model) {
        applyMember(m);
      }
      renderAll();
      if (!local) {
        if (m.engine === 'pi') M.loadModelSources({ cached: true }).catch(() => {});
        M.loadModels(m.engine, st.project, st.sourceConnectionId, { discover: true });
      }
      emitTargetChanged();
      if (!quiet) input.focus();
    }
    let memberSaveTail = Promise.resolve();
    const pendingMemberPatches = new Map();
    function memberPatchesFor(space) {
      return space ? [...pendingMemberPatches.values()].filter(p => p.spaceId === space.id) : [];
    }
    function hasPendingMemberModelSave() {
      return memberPatchesFor(spaceOf()).some(p => p.memberId === st.memberId);
    }
    async function waitMemberModelSave(writes) {
      if (!writes) return memberSaveTail;
      await Promise.all(writes.map(p => p.promise));
      for (const { spaceId, memberId, engine, clean } of writes) {
        const current = SP.byId(spaceId)?.members?.find(m => m.id === memberId);
        if (!current || current.engine !== engine || Object.keys(clean).some(k => (current[k] ?? null) !== (clean[k] ?? null))) {
          throw new Error('成员设置已变更，请确认模型后重新发送。草稿和附件已保留');
        }
      }
    }
    /** 在团队空间输入舱直接切换当前成员的模型 / 思考强度，并自动同步保存到团队设置 */
    function persistMemberModel(patchFields) {
      const sp = typeof spaceOf === 'function' ? spaceOf() : null;
      const mem = typeof curMember === 'function' ? curMember() : null;
      if (!sp || !mem || !SP || typeof SP.patch !== 'function') return Promise.resolve();
      const spaceId = sp.id, memberId = mem.id;
      const clean = Object.assign({}, patchFields);
      const key = JSON.stringify([spaceId, memberId]);
      const run = async () => {
        try {
          const saveOnce = async () => {
            const live = SP.byId(spaceId);
            if (!live) throw new Error('团队空间已不可用');
            const idx = (live.members || []).findIndex((x) => x.id === memberId);
            if (idx < 0 || live.members[idx].engine !== mem.engine) throw new Error('团队成员已变更，请重新选择');
            const members = live.members.map((x, i) => i === idx ? Object.assign({}, x, clean) : x);
            await SP.patch(spaceId, { members, expectedRevision: live.revision });
          };
          try {
            await saveOnce();
          } catch (err) {
            if (err && err.status === 409 && typeof SP.refresh === 'function') {
              await SP.refresh();
              await saveOnce();
              return;
            }
            throw err;
          }
        } catch (err) {
          const cur = typeof curMember === 'function' ? curMember() : null;
          if (pendingMemberPatches.get(key)?.promise === pending && spaceOf()?.id === spaceId && cur?.id === memberId) {
            applyMember(cur); renderBar();
            setError('保存成员模型失败：' + (err && err.message || '未知错误'));
          }
          throw err;
        }
      };
      // Serialise full-member writes within a space. Keep the actual result
      // for the send that selected this patch, including a rejection.
      const tail = memberPatchesFor(sp).at(-1)?.promise || Promise.resolve();
      const pending = tail.then(run, run);
      memberSaveTail = pending;
      pendingMemberPatches.delete(key);
      pendingMemberPatches.set(key, { spaceId, memberId, engine: mem.engine, clean, promise: pending });
      const cleanUp = () => { if (pendingMemberPatches.get(key)?.promise === pending) pendingMemberPatches.delete(key); };
      pending.then(cleanUp, cleanUp);
      return pending;
    }
    function persistThreadModelChoice(patchFields) {
      if (local) return Promise.resolve();
      const sp = typeof spaceOf === 'function' ? spaceOf() : null;
      const mem = typeof curMember === 'function' ? curMember() : null;
      if (sp && mem) {
        if (!thread) return persistMemberModel(patchFields);
        const s = typeof getSession === 'function' ? getSession() : null;
        if (!s || !s.id || !M || typeof M.patchSession !== 'function') return Promise.resolve();
        const clean = {
          model: Object.prototype.hasOwnProperty.call(patchFields, 'model') ? (patchFields.model || null) : (st.model || null),
          effort: Object.prototype.hasOwnProperty.call(patchFields, 'effort') ? (patchFields.effort || null) : (st.effort || null),
          ...(mem.engine === 'pi' ? {
            sourceConnectionId: Object.prototype.hasOwnProperty.call(patchFields, 'sourceConnectionId') ? (patchFields.sourceConnectionId || null) : (st.sourceConnectionId || null),
            sourceConnectionRevision: Object.prototype.hasOwnProperty.call(patchFields, 'sourceConnectionRevision') ? (patchFields.sourceConnectionRevision ?? null) : (st.sourceConnectionRevision ?? null),
          } : {}),
        };
        return M.patchSession(s.id, { memberModels: { [mem.id]: clean } }, { compact: true }).catch((err) => {
          setError('保存本对话模型失败：' + (err && err.message || '未知错误'));
        });
      }
      if (thread && !sp && st.target.kind === 'agent' && M && typeof M.patchSession === 'function') {
        const s = typeof getSession === 'function' ? getSession() : null;
        if (!s || !s.id || s.engine !== st.target.id) return Promise.resolve();
        if (st.target.id === 'pi' && typeof M.piBindingLocked === 'function' && M.piBindingLocked(s)) return Promise.resolve();
        const body = {};
        if (Object.prototype.hasOwnProperty.call(patchFields, 'model')) body.model = patchFields.model || null;
        if (Object.prototype.hasOwnProperty.call(patchFields, 'effort')) body.effort = patchFields.effort || null;
        if (st.target.id === 'pi') {
          if (Object.prototype.hasOwnProperty.call(patchFields, 'sourceConnectionId')) body.sourceConnectionId = patchFields.sourceConnectionId || null;
          if (Object.prototype.hasOwnProperty.call(patchFields, 'sourceConnectionRevision')) body.sourceConnectionRevision = patchFields.sourceConnectionRevision ?? null;
        }
        if (!Object.keys(body).length) return Promise.resolve();
        return M.patchSession(s.id, body, { compact: true }).catch(() => {});
      }
      return Promise.resolve();
    }
    const confirmedDefaultMembers = new Set();
    function memberNeedsModelPick(sp, m) {
      if (!sp || !m) return false;
      const isActive = st.memberId === m.id;
      const resolved = typeof resolvedMemberModel === 'function' ? resolvedMemberModel(m) : m;
      if (m.engine === 'pi') {
        const effModel = (isActive && st.model) || resolved.model || m.model;
        const effSource = (isActive && st.sourceConnectionId) || resolved.sourceConnectionId || m.sourceConnectionId;
        return !effModel || !effSource;
      }
      if (resolved.model || m.model || (isActive && st.model)) return false;
      if (confirmedDefaultMembers.has(sp.id + ':' + m.id)) return false;
      return true;
    }
    const memberMentionPattern = sp => SP.memberMentionPattern(sp);
    // Pointing at a member in a chat only addresses this draft. The selector
    // remains the default for the next message, even for a leading @.
    function draftAddress(sp, value) {
      if (!['free', 'mention'].includes(sp?.mode) || sp.members.length < 2 || st.target?.kind === 'team' || !/[@＠]/.test(value)) return null;
      if (!st.literalBody && typeof parseSwarmTask === 'function' && parseSwarmTask(value) !== null) return null;
      return SP.addressPlan(sp, value.trim(), st.groupAll ? null : st.memberId || null);
    }
    // Other space modes retain their existing leading-list contract.
    function recipientPrefix(sp, val) {
      if (!sp?.members?.length) return null;
      const lead = /^\s*(请[ \t]*)?(?=[@＠])/.exec(val);
      if (!lead) return null;
      const pattern = memberMentionPattern(sp);
      const names = new Set();
      let pos = lead[0].length, end = pos;
      while (pos < val.length) {
        pattern.lastIndex = 0;
        const match = pattern.exec(val.slice(pos));
        if (!match || match.index !== 0 || match[1]) break;
        names.add(match[2]);
        end = pos + match[0].length;
        const separator = /^(?:[ \t]*[、,，和与及][ \t]*|[ \t]+)(?=[@＠])/.exec(val.slice(end));
        if (!separator) break;
        pos = end + separator[0].length;
      }
      if (!names.size) return null;
      const all = names.has('全体成员');
      const members = sp.members.filter(m => all || names.has(String(m.name || '').trim()));
      return { members, all, end, keep: lead[1] || '' };
    }
    function syncMentionsFromInput() {
      const val = String(input.value || '');
      const hadRecipients = st.mentionedMemberIds?.length || st.mentionAll || st.addressNotice;
      const hasMention = val.includes('@') || val.includes('＠');
      if (!hasMention && !hadRecipients) return;
      const sp = hasMention && spaceOf();
      const isSwarm = !st.literalBody && typeof parseSwarmTask === 'function' && parseSwarmTask(val) !== null;
      const prefix = hasMention && !isSwarm ? draftAddress(sp, val) || recipientPrefix(sp, val) : null;
      const hasAll = !!prefix?.all;
      const found = prefix?.members?.map(m => m.id) || [];
      const prevSig = (st.mentionAll ? 'all:' : '') + (st.mentionedMemberIds || []).join(',');
      const nextSig = (hasAll ? 'all:' : '') + found.join(',');
      const notice = prefix?.error || (prefix?.split ? 'split' : '');
      if (prevSig !== nextSig || (st.addressNotice || '') !== notice) {
        st.addressNotice = notice;
        st.mentionAll = hasAll;
        st.mentionedMemberIds = found;
        warmComposerCatalogs();
        renderFiles();
        renderFoot();
        renderBar();
      }
      return prefix;
    }
    function resolveMentionMembers(sp, rawText) {
      const text = String(rawText || '');
      if (!st.literalBody && typeof parseSwarmTask === 'function' && parseSwarmTask(text) !== null) return [];
      return (draftAddress(sp, text) || recipientPrefix(sp, text))?.members || [];
    }
    function stripMentionTokens(rawText, sp, members) {
      const text = String(rawText || '');
      const prefix = recipientPrefix(sp, text);
      if (!prefix || !prefix.members.every(m => members.some(target => target.id === m.id))) return text;
      return (prefix.keep + text.slice(prefix.end)).trim();
    }
    /** 成员决定的设置：点权限胶囊时说明一句，并给出改成员设置的入口 */
    function memberInfoMenu(anchor, m, what) {
      const sp = spaceOf();
      MH.menu.open(anchor, {
        width: 290, side: 'top', align: 'end', label: what,
        items: [{ type: 'html', html: '<div class="menu-empty">' + esc(what) + '由成员「' + esc(m.name) + '」的设置决定：' +
          esc(MH.engineName(m.engine) + ' · ' + (SP.modelLabel(m) || '默认模型') + (m.effort ? ' · ' + MH.effortLabel(m.effort) : '') + ' · ' + MH.modeLabel(M.normalizeExecutionMode(m.engine, m.executionMode))) + '</div>' },
          { type: 'sep' }, { id: 'edit', title: '修改成员设置', icon: MH.icon('user-plus') },
          { id: 'agent', title: '不指定成员，直接选智能体', icon: MH.icon('bot'), disabled: sp && sp.mode === 'lead', desc: sp && sp.mode === 'lead' ? '统筹分派模式下消息都先交给统筹成员' : '' }],
        onSelect: (it) => {
          if (it.id === 'edit' && sp) (SP.openMemberManager ? SP.openMemberManager(sp.id, m.id) : SP.openEditor(sp.id));
          else if (it.id === 'agent') { st.memberId = null; st.groupAll = false; constrainToSpace(); persistChoice(); renderAll(); emitTargetChanged(); input.focus(); }
        }
      });
    }
    function spaceTargetMenu(anchor, sp) {
      const draft = input.value;
      const sessionId = getSession()?.id, project = st.project;
      const resumeSlash = settings.slashShortcut !== false && input.selectionStart === draft.length && input.selectionEnd === draft.length &&
        /(?:^|\s)[/／、][^\s@＠/／、$]{0,120}$/.test(draft.slice(draft.lastIndexOf('\n') + 1));
      const items = [];
      if (sp.mode === 'free' && (sp.members || []).length >= 2) {
        items.push({ type: 'label', title: '群聊' });
        items.push({
          id: 'group:all',
          title: '全体成员（自由群聊）',
          icon: MH.icon('users', 'ic-sm'),
          desc: '不用点名，成员在同一对话里依次查看前文与改动并自由分工',
          checked: !!st.groupAll,
        });
        items.push({ type: 'sep' });
      }
      items.push({ type: 'label', title: sp.mode === 'free' ? '单独交给某位成员' : '成员' });
      const agents = M.agents();
      const curReadOnly = historyCannotResume();
      (sp.members || []).forEach((m) => {
        const a = agents.find((x) => x.id === m.engine);
        const roHere = !!(thread && typeof M.nativeHistoryReadOnly === 'function' && M.nativeHistoryReadOnly(getSession(), m.engine));
        items.push({ id: 'member:' + m.id, title: m.name, icon: SP.avatar(m, 22),
          desc: roHere ? '此对话原生历史仅供查看，请选其他成员或智能体继续' : [m.role, MH.engineName(m.engine), SP.modelLabel(m) || '默认模型', MH.modeLabel(M.normalizeExecutionMode(m.engine, m.executionMode))].filter(Boolean).join(' · '),
          checked: !st.groupAll && st.memberId === m.id, disabled: !a || a.state === 'missing',
          meta: roHere ? '<span class="status-text is-wait">仅历史</span>' : m.id === sp.leadMemberId && sp.mode === 'lead' ? '<span class="mi-pill">统筹</span>' : '' });
      });
      if (!(sp.members || []).length) items.push({ type: 'html', html: '<div class="menu-empty">还没有成员。在团队设置里添加成员后，可以把消息直接交给某位成员。</div>' });
      if (sp.mode !== 'lead') {
        const list = agents.filter((a) => a.state !== 'missing' && SP.engineInSpace(sp, a.id));
        if (list.length) {
          items.push({ type: 'sep' }, { type: 'label', title: '直接交给智能体' });
          list.forEach((a) => {
            const roHere = !!(thread && typeof M.nativeHistoryReadOnly === 'function' && M.nativeHistoryReadOnly(getSession(), a.id));
            items.push({ id: 'agent:' + a.id, title: a.name, icon: MH.tile(a.id, 22),
              desc: roHere ? '此对话原生历史仅供查看，请选其他智能体继续' : curReadOnly && a.state === 'ok' ? '切换到此智能体即可继续当前项目对话' : a.state === 'ok' ? '使用团队允许的模型' : a.note,
              checked: !st.groupAll && !st.memberId && st.target.kind === 'agent' && st.target.id === a.id,
              meta: roHere ? '<span class="status-text is-wait">仅历史</span>' : '' });
          });
        }
      }
      const teams = sp.mode === 'relay' ? M.teams() : [];
      if (teams.length) {
        items.push({ type: 'sep' }, { type: 'label', title: '按顺序接力' });
        teams.slice().sort((a, b) => (b.id === sp.relayTeamId) - (a.id === sp.relayTeamId)).forEach((t) => items.push({ id: 'team:' + t.id, title: t.name, icon: MH.tile('team', 22),
          desc: t.steps.map((s) => MH.engineName(s.engine) + (s.role ? ' ' + s.role : '')).join(' → '), checked: st.target.kind === 'team' && st.target.id === t.id,
          meta: t.id === sp.relayTeamId ? '<span class="mi-pill">默认</span>' : '' }));
      }
      items.push({ type: 'sep' }, { id: 'members', title: '添加 / 管理成员', icon: MH.icon('user-plus') }, { id: 'manage', title: '团队设置', icon: MH.icon('sliders') });
      MH.menu.open(anchor, {
        items, width: 320, side: 'top', align: 'end', maxHeight: 440, className: 'cmp-target-menu', label: '交给谁', search: items.length > 12, placeholder: '搜索成员或智能体',
        onSelect: (it) => {
          const id = String(it.id);
          if (id === 'group:all') { setGroupAll(); return; }
          if (id === 'members') { (SP.openMemberManager ? SP.openMemberManager(sp.id) : SP.openEditor(sp.id)); return; }
          if (id === 'manage') { SP.openEditor(sp.id); return; }
          if (id.startsWith('member:')) {
            if (!input.isConnected || spaceOf()?.id !== sp.id || getSession()?.id !== sessionId || st.project !== project) return;
            const memberId = id.slice(7);
            setMember(memberId, true);
            if (resumeSlash && !input.disabled && st.memberId === memberId && !st.groupAll && input.value === draft &&
                input.selectionStart === draft.length && input.selectionEnd === draft.length) {
              input.focus({ preventScroll: true });
              detectMention();
            } else {
              cardEl.querySelector('[data-cmp="target"]')?.focus({ preventScroll: true });
            }
          }
          else if (id.startsWith('agent:')) { st.groupAll = false; setTarget({ kind: 'agent', id: id.slice(6) }); }
          else if (id.startsWith('team:')) { st.groupAll = false; setTarget({ kind: 'team', id: id.slice(5) }); }
        }
      });
    }

    function initState() {
      if (thread) {
        const s = getSession();
        const engine = (s && (s.engine || M.sessionEngine(s))) || firstUsableAgent();
        st.target = { kind: 'agent', id: engine };
        st.model = s ? s.model || null : null;
        st.sourceConnectionId = s ? s.sourceConnectionId || null : null;
        st.sourceConnectionRevision = s ? s.sourceConnectionRevision ?? (s.piBinding && s.piBinding.sourceConnectionRevision) ?? null : null;
        st.effort = s ? s.effort || null : null;
        st.mode = (s && s.executionMode) || settings.executionMode || 'project';
        st.modeExplicit = false;
        st.project = s ? s.project : null;
        const saved = threadChoices.get(opts.sessionId);
        if (saved) { st.target = Object.assign({}, saved.target); st.model = saved.model; st.sourceConnectionId = saved.sourceConnectionId || st.sourceConnectionId; st.sourceConnectionRevision = saved.sourceConnectionId ? saved.sourceConnectionRevision ?? null : st.sourceConnectionRevision; st.effort = saved.effort; st.mode = engine === "pi" && s ? s.executionMode || saved.mode : saved.mode; st.modeExplicit = Boolean(saved.modeExplicit); st.collaborationMode = saved.target.id === 'codex' && ['plan', 'default'].includes(saved.collaborationMode) ? saved.collaborationMode : null; st.skillNames = (saved.skillNames || []).slice(); st.mcpServerNames = (saved.mcpServerNames || []).slice(); st.sshHosts = (saved.sshHosts || []).slice(); }
        if (composerPermHidden() && !st.modeExplicit && st.target.kind === 'agent' && st.target.id !== 'dsh' && !(s && s.spaceId) && !(st.target.id === 'pi' && typeof M.piBindingLocked === 'function' && M.piBindingLocked(s))) {
          const curEngine = st.target.id;
          const normCur = M.normalizeExecutionMode(curEngine, st.mode);
          const resolvedGlobal = resolveGlobalMode(curEngine);
          const supported = typeof M.executionModes === 'function' ? M.executionModes(curEngine) : null;
          const curUnsupported = Boolean(Array.isArray(supported) && supported.length && !supported.includes(normCur));
          if (curUnsupported && (!supported || supported.includes(resolvedGlobal))) {
            st.mode = resolvedGlobal;
          } else if (resolvedGlobal === 'full' && (!supported || supported.includes('full'))) {
            st.mode = 'full';
          }
        }
      } else {
        // A saved native/draft folder may arrive before its directory metadata.
        // Preserve that explicit path instead of silently choosing another project.
        const want = cs.project || settings.defaultProject;
        st.project = typeof want === 'string' && want ? want : (M.projects[0] && M.projects[0].path) || null;
        st.projectExplicit = Boolean(cs.project && cs.projectExplicit);
        const blankHomeDraft = (typeof local === 'undefined' || !local)
          && (typeof homeSpace === 'undefined' || !homeSpace)
          && !(typeof homeText !== 'undefined' && homeText && homeText.draft)
          && !(typeof homeDraft !== 'undefined' && homeDraft && homeDraft.files && homeDraft.files.length)
          && !(typeof homeDraft !== 'undefined' && homeDraft && homeDraft.refs && homeDraft.refs.length);
        const pDef = projectDefaultsFor(st.project);
        const t = cs.target;
        if (t && t.kind === 'team' && teamById(t.id)) {
          st.target = { kind: 'team', id: t.id };
          st.targetExplicit = !blankHomeDraft && Boolean(cs.targetExplicit);
        } else if (pDef && pDef.engine && isAgentUsable(pDef.engine) && (!t || !cs.targetExplicit || blankHomeDraft)) {
          st.target = { kind: 'agent', id: pDef.engine };
          st.targetExplicit = false;
        } else if (t && t.kind === 'agent' && t.id) {
          st.target = { kind: 'agent', id: t.id };
          st.targetExplicit = !blankHomeDraft && Boolean(cs.targetExplicit);
        } else {
          st.target = { kind: 'agent', id: firstUsableAgent() };
          st.targetExplicit = false;
        }
        st.mode = settings.executionMode || 'project';
        st.modeExplicit = false;
        applyAgentPrefs();
        if (st.target.id === 'pi' && st.mode === 'read-only' && !cs.prefs?.pi?.mode && !settings.agentDefaults?.pi?.executionMode) st.mode = 'project';
      }
    }
    function normPathLoose(value) {
      if (typeof projectPathKey === 'function') return projectPathKey(value);
      const raw = typeof value === 'string' ? value.replace(/\\/g, '/') : '';
      if (/^\/+$/u.test(raw)) return '/';
      if (/^[a-z]:\/+$/i.test(raw)) return raw.slice(0, 2).toLowerCase() + '/';
      const key = raw.replace(/\/+$/, '');
      return /^[a-z]:|^\/\//i.test(key) ? key.toLowerCase() : key;
    }
    function projectRecordFor(projPath) {
      if (!projPath || typeof M === 'undefined' || !M) return null;
      let proj = typeof M.project === 'function' ? M.project(projPath) : null;
      if (!proj && Array.isArray(M.projects)) {
        const want = normPathLoose(projPath);
        proj = M.projects.find((p) => p && p.path && normPathLoose(p.path) === want) || null;
      }
      return proj || null;
    }
    function projectDefaultsFor(projPath) {
      const proj = projectRecordFor(projPath);
      return proj && proj.defaults && typeof proj.defaults === 'object' ? proj.defaults : null;
    }
    function isAgentUsable(engine) {
      if (!engine || typeof M === 'undefined' || !M) return false;
      if (typeof M.agents !== 'function') return true;
      const list = M.agents();
      if (!Array.isArray(list) || !list.length) return true;
      const found = list.find((a) => a && a.id === engine);
      return Boolean(found && found.state !== 'missing');
    }
    function composerPermHidden() {
      return Boolean(typeof MH !== 'undefined' && MH && MH.state && MH.state.showComposerPermButton !== true && !(M.settings && M.settings.showComposerPermButton === true));
    }
    function resolveGlobalMode(engine) {
      if (engine === 'dsh') return 'native';
      const def = (settings.agentDefaults && settings.agentDefaults[engine]) || {};
      const pDef = !thread && !(typeof spaceOf === 'function' && spaceOf()) ? projectDefaultsFor(st.project) : null;
      const projMode = pDef && pDef.engine && pDef.engine === engine ? pDef.executionMode : null;
      const globalMode = M.normalizeExecutionMode(engine, settings.executionMode);
      let chosen = M.normalizeExecutionMode(engine, def.executionMode || projMode || settings.executionMode);
      if (typeof M.executionModes === 'function') {
        const supported = M.executionModes(engine);
        if (Array.isArray(supported) && supported.length && !supported.includes(chosen) && supported.includes(globalMode)) {
          chosen = globalMode;
        }
      }
      return chosen;
    }
    function applyAgentPrefs() {
      if (st.target.kind !== 'agent') return;
      const e = st.target.id;
      const pref = !thread && !(typeof spaceOf === 'function' && spaceOf()) && cs.prefs[e] || {};
      const def = (settings.agentDefaults && settings.agentDefaults[e]) || {};
      const general = settings.defaultEngine === e;
      const hasPrefModel = pref.model != null || pref.modelExplicit === true;
      const hasPrefEffort = pref.effort != null || pref.effortExplicit === true;
      st.model = hasPrefModel ? (pref.model || null) : def.model || (general ? settings.defaultModel : null) || null;
      st.modelExplicit = Boolean(pref.modelExplicit);
      const compatible = general && (!settings.defaultModel || settings.defaultModel === st.model);
      st.effort = hasPrefModel || hasPrefEffort ? (pref.effort || null)
        : def.effort || (compatible ? settings.defaultEffort : null) || null;
      st.effortExplicit = Boolean(pref.effortExplicit);
      st.collaborationMode = !thread && e === 'codex' && ['plan', 'default'].includes(pref.collaborationMode) ? pref.collaborationMode : null;
      // A draft's Pi model, source and revision form a single binding.
      const binding = hasPrefModel || pref.sourceConnectionId ? pref : def;
      st.sourceConnectionId = e === 'pi' ? binding.sourceConnectionId || null : null;
      st.sourceConnectionRevision = st.sourceConnectionId ? binding.sourceConnectionRevision ?? null : null;
      const hasM = typeof M !== 'undefined' && M;
      const permHidden = typeof composerPermHidden === 'function'
        ? composerPermHidden()
        : Boolean(typeof MH !== 'undefined' && MH && MH.state && MH.state.showComposerPermButton !== true && !(hasM && M.settings && M.settings.showComposerPermButton === true));
      const modeIsExplicit = permHidden
        ? pref.modeExplicit === true
        : (pref.modeExplicit === false ? false : Boolean(pref.mode));
      st.modeExplicit = modeIsExplicit;
      const prefMode = modeIsExplicit ? pref.mode : null;
      let fallbackMode;
      if (typeof resolveGlobalMode === 'function') {
        fallbackMode = resolveGlobalMode(e);
      } else {
        const globalMode = hasM && typeof M.normalizeExecutionMode === 'function' ? M.normalizeExecutionMode(e, settings.executionMode) : (settings.executionMode || 'project');
        fallbackMode = def.executionMode || settings.executionMode || 'project';
        if (hasM && typeof M.executionModes === 'function') {
          const supported = M.executionModes(e);
          if (Array.isArray(supported) && supported.length && !supported.includes(fallbackMode) && supported.includes(globalMode)) {
            fallbackMode = globalMode;
          }
        }
      }
      st.mode = e === 'dsh' ? 'native' : prefMode || fallbackMode;
    }
    function persistChoice() {
      if (local) return;
      if (MH.contextMeter) prefetchContextPolicyMeta();
      const sp = typeof spaceOf === 'function' ? spaceOf() : null;
      if (thread) {
        const prior = threadChoices.get(opts.sessionId);
        const memberChoice = sp ? { memberId: st.memberId || null, groupAll: Boolean(st.groupAll) }
          : prior && Object.hasOwn(prior, 'memberId') ? { memberId: prior.memberId } : {};
        const prevMemberModels = prior && prior.memberModels && typeof prior.memberModels === 'object' ? Object.assign({}, prior.memberModels) : null;
        let nextMemberModels = prevMemberModels;
        if (sp && st.memberId && !st.groupAll) {
          nextMemberModels = nextMemberModels || {};
          nextMemberModels[st.memberId] = {
            model: st.model || null,
            effort: st.effort || null,
            ...(st.target.id === 'pi' ? { sourceConnectionId: st.sourceConnectionId || null, sourceConnectionRevision: st.sourceConnectionRevision ?? null } : {}),
          };
        }
        threadChoices.set(opts.sessionId, { target: Object.assign({}, st.target), model: st.model, sourceConnectionId: st.sourceConnectionId, sourceConnectionRevision: st.sourceConnectionRevision, effort: st.effort, mode: st.mode, ...(st.modeExplicit ? { modeExplicit: true } : {}), ...(st.collaborationMode ? { collaborationMode: st.collaborationMode } : {}), ...memberChoice, ...(nextMemberModels ? { memberModels: nextMemberModels } : {}), skillNames: st.skillNames.slice(), mcpServerNames: st.mcpServerNames.slice(), sshHosts: (st.sshHosts || []).slice(),
          ...(st.mcpServerNames.includes('mh_browser') && st.browserGeneration ? { browserGeneration: st.browserGeneration, browserSessionId: st.browserSessionId } : {}) });
        return;
      }
      if (sp) {
        // 团队空间里的选择只记「选了谁、在哪个文件夹」（指针），不改个人空间的智能体偏好
        cs.spaces = cs.spaces || {};
        cs.spaces[sp.id] = { member: st.memberId || null, groupAll: Boolean(st.groupAll), agent: !st.groupAll && !st.memberId && st.target.kind === 'agent' ? st.target.id : null, team: st.target.kind === 'team' ? st.target.id : null, project: st.project };
        MH.save();
        return;
      }
      cs.target = Object.assign({}, st.target);
      if (st.targetExplicit) cs.targetExplicit = true; else delete cs.targetExplicit;
      cs.project = st.project;
      if (st.projectExplicit) cs.projectExplicit = true; else delete cs.projectExplicit;
      if (st.target.kind === 'agent') cs.prefs[st.target.id] = { model: st.model, ...(st.modelExplicit ? { modelExplicit: true } : {}), effort: st.effort, ...(st.effortExplicit ? { effortExplicit: true } : {}), mode: st.mode, modeExplicit: Boolean(st.modeExplicit), sourceConnectionId: st.sourceConnectionId, sourceConnectionRevision: st.sourceConnectionRevision, ...(st.collaborationMode ? { collaborationMode: st.collaborationMode } : {}) };
      MH.save();
    }

    /* ---------- 结构 ---------- */
    const el = document.createElement('div');
    el.className = 'cmp';
    el.dataset.mode = thread ? 'thread' : 'home';
    el.innerHTML =
      '<div class="cmp-tray">' +
      '<div class="cmp-ctx" hidden></div>' +
      '<div class="cmp-queue" data-cmp-queue hidden></div>' +
      '<div class="cmp-card">' +
      '<div class="cmp-files" hidden></div>' +
      '<div class="cmp-paste" hidden></div>' +
      '<div class="cmp-input-wrap">' +
      '<div class="cmp-input-hl-bg" aria-hidden="true" hidden></div>' +
      '<textarea class="cmp-input" rows="1" spellcheck="false" aria-autocomplete="list" aria-label="' + (thread ? '继续发消息' : '输入任务') + '"></textarea>' +
      '<div class="cmp-input-hl" aria-hidden="true" hidden></div>' +
      '</div>' +
      '<div class="cmp-bar"><div class="cmp-left"></div><div class="cmp-controls"><div class="cmp-right"></div><span class="cmp-context-slot"></span><span class="cmp-voice-slot"></span><div class="cmp-submit-slot"></div></div></div>' +
      '</div></div>' +
      '<div class="cmp-error" role="alert" hidden></div>' +
      '<div class="cmp-history-note" data-native-history-coverage hidden></div>' +
      (thread ? '' : '<div class="cmp-foot"></div>') +
      '<input type="file" class="cmp-file-input" multiple hidden>';
    host.appendChild(el);
    const $ = (sel) => el.querySelector(sel);
    const input = $('.cmp-input');
    const inputWrapEl = $('.cmp-input-wrap');
    const hlBgEl = $('.cmp-input-hl-bg');
    const hlEl = $('.cmp-input-hl');
    const ctxEl = $('.cmp-ctx');
    const queueEl = $('.cmp-queue');
    const filesEl = $('.cmp-files');
    const pasteEl = $('.cmp-paste');
    const leftEl = $('.cmp-left');
    const rightEl = $('.cmp-right');
    const barEl = $('.cmp-bar');
    const sendEl = $('.cmp-submit-slot');
    const controlsEl = $('.cmp-controls');
    const errEl = $('.cmp-error');
    const footEl = $('.cmp-foot');
    const historyEl = $('[data-native-history-coverage]');
    const fileInput = $('.cmp-file-input');
    const cardEl = $('.cmp-card');

    initState();
    initSpace();
    let spaceKey = (SP && SP.supported() ? 'on:' : 'off:') + (spaceOf() ? spaceOf().id + ':' + spaceOf().mode : '');
    st.mode = M.normalizeExecutionMode(st.target.id, st.mode);
    if (!local && !thread && homeDraft.owner) {
      const cap = homeDraft.capture;
      const capFileKeys = new Set(cap && !cap.accepted ? (cap.files || []).map(f => f?.key).filter(Boolean) : []);
      const capAttIds = new Set(cap && !cap.accepted ? (cap.files || []).map(f => f?.id).concat((cap.refs || []).map(r => r?.id)).filter(Boolean) : []);
      const folderNorm = (d) => {
        const p = typeof d === 'string' ? d : (d && d.path || '');
        return typeof normPathLoose === 'function' ? normPathLoose(p) : String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      };
      const capFolderKeys = new Set(cap ? (cap.folders || []).map(folderNorm).filter(Boolean) : []);
      const cleanHomeFiles = (homeDraft.files || []).filter(f => f && !capFileKeys.has(f.key) && (!f.id || (!capAttIds.has(f.id) && !isSubmittedAttachment(homeDraft.sessionId, f.id))));
      const cleanHomeRefs = (homeDraft.refs || []).filter(r => r && !capAttIds.has(r.id) && !isSubmittedAttachment(homeDraft.sessionId, r.id));
      const cleanHomeFolders = (homeDraft.folders || []).filter(d => d && d.path && !capFolderKeys.has(folderNorm(d)));
      const capCrossIds = new Set(cap ? (cap.crossRefs || []).map(r => r && r.id).filter(Boolean) : []);
      const cleanHomeCrossRefs = (homeDraft.crossRefs || []).filter(r => r && r.id && !capCrossIds.has(r.id));
      if ((cleanHomeRefs.length || cleanHomeFiles.some((f) => f.id)) && projectPathKey(homeDraft.project) !== projectPathKey(st.project) &&
        (!spaceOf() || SP.folderInSpace(spaceOf(), homeDraft.project))) {
        st.project = homeDraft.project;
        persistChoice();
      }
      st.files = cleanHomeFiles.slice();
      st.crossRefs = cleanHomeCrossRefs.slice();
      st.folders = cleanHomeFolders.slice();
      st.skillNames = (homeDraft.skillNames || []).slice();
      st.mcpServerNames = (homeDraft.mcpServerNames || []).slice();
      st.sshHosts = (homeDraft.sshHosts || []).slice();
      if (projectPathKey(homeDraft.project) === projectPathKey(st.project)) {
        st.refs = cleanHomeRefs.slice();
        st.draftSession = homeDraft.sessionId;
      }
      // 草稿附件挂在另一个空间的草稿会话上：换空间后不能带过去（后端会判附件无效），提示重新添加
      const ds = st.draftSession ? M.session(st.draftSession) : null;
      const here = spaceOf();
      if (ds && (ds.spaceId || null) !== (here ? here.id : null)) {
        const lost = st.files.filter((f) => f.id).length + st.refs.length;
        st.draftSession = null; st.refs = []; st.files = st.files.filter((f) => !f.id);
        if (lost) setTimeout(() => setError('已上传的 ' + lost + ' 个附件属于另一个空间的草稿，切换空间后需要重新添加'), 0);
      }
    }
    // History mounts only read cache. A new draft may discover the selected native engine's metadata once.
    if (!local && st.target.kind === 'agent') M.loadModels(st.target.id, st.project, st.sourceConnectionId, { discover: !thread });
    if (!local && st.target.id === 'pi') M.loadModelSources({ cached: true }).catch((err) => setError(err.message));

    function memberPiSession(parent, space, memberId) {
      if (!parent || !memberId || !['free', 'mention'].includes(space?.mode) || space.members.length < 2) return parent;
      const id = memberBindingSessionId(space, parent, memberId, 'pi');
      if (!id || id === parent.id) return id ? parent : null;
      const lane = M.session(id);
      if (lane?.engine !== 'pi' || lane.parentSessionId !== parent.id ||
        (lane.groupLane?.memberId || lane.memberId) !== memberId) return null;
      return lane;
    }
    function sourceLocked() {
      return st.target.id === 'pi' && M.piBindingLocked(memberPiSession(getSession(), spaceOf(), st.memberId));
    }
    function bindingNotice() { setError('此 Pi 会话已绑定模型来源和模型。更换来源或模型需要新建承接会话；权限可在当前会话切换。'); }
    function selectedCatalog() { return M.modelCatalog(st.target.id, st.sourceConnectionId, st.project); }
    const contextMeter = MH.contextMeter && MH.contextMeter.mount($('.cmp-context-slot'), () => {
      const session = thread ? getSession() : st.draftSession ? M.session(st.draftSession) : null;
      const engine = st.target.kind === 'agent' ? st.target.id : null;
      const space = spaceOf();
      const members = space?.members || [];
      if (engine && !members.length && Object.keys(session?.groupLanes || {}).length) {
        return { groupMembers: [], rosterUnavailable: true };
      }
      const perMember = engine && (space?.mode === 'free' && members.length ||
        st.memberId && session?.groupLanes && Object.keys(session.groupLanes).length);
      if (perMember) return { session, groupMembers: members, memberId: st.memberId, project: st.project,
        selectedBinding: st.memberId && { engine, model: st.model, sourceConnectionId: st.sourceConnectionId,
          sourceConnectionRevision: st.sourceConnectionRevision },
        piContextPolicyMeta: M.piContextPolicyMeta };
      return { session, team: st.target.kind === 'team', engine, historyModel: st.model || null,
        history: typeof M.nativeTranscriptContext === 'function' ? M.nativeTranscriptContext(session, engine) : null,
        model: st.model || (session && session.model) || null, sourceConnectionId: st.sourceConnectionId,
        sourceConnectionRevision: st.sourceConnectionRevision, project: st.project, piContextPolicyMeta: M.piContextPolicyMeta };
    });
    const voiceInput = MH.voiceInput && MH.voiceInput.mount({
      slotEl: $('.cmp-voice-slot'),
      barHostEl: el,
      insertBeforeEl: errEl,
      input,
      isDisabled: () => Boolean(historyCannotResume && historyCannotResume()),
      onLayoutChange: () => { if (typeof fitBar === 'function') fitBar(true); }
    });
    function prefetchContextPolicyMeta() {
      if (!MH.contextMeter || local || !el.isConnected || st.target.kind !== 'agent' || st.target.id !== 'pi' || !M.modelSourcesLoaded || typeof M.loadPiContextPolicyMeta !== 'function') return;
      M.loadPiContextPolicyMeta();
    }
    prefetchContextPolicyMeta();

    /* ---------- 渲染 ---------- */
    function pill(action, inner, tip, extra, disabled) {
      return '<button class="cmp-pill' + (extra ? ' ' + extra : '') + '" type="button" data-cmp="' + action + '"' + (tip ? ' data-tip="' + esc(tip) + '"' : '') + (disabled ? ' disabled' : '') + ' aria-haspopup="menu">' + inner + MH.icon('chevron-down', 'chev') + '</button>';
    }
    function sessionBusy() {
      const s = getSession();
      if (!s) return false;
      if (s.stopState === 'unconfirmed' && !s.busy) return false;
      if (s.groupChat && s.groupChat.status === 'active' && Array.isArray(s.groupChat.pending) && s.groupChat.pending.length) return true;
      const k = M.sessionStatus(s).key;
      return k === 'running' || k === 'stopping' || k === 'waiting';
    }
    function groupDraftDelivery(s) {
      if (!s?.spaceId || st.target.kind !== 'agent') return null;
      const sp = spaceOf();
      if (!sp || !['free', 'mention'].includes(sp.mode) || sp.members.length < 2) return null;
      const isSwarm = !st.literalBody && typeof parseSwarmTask === 'function' && typeof input !== 'undefined' && parseSwarmTask(input.value) !== null;
      if (isSwarm) {
        const mem = !st.groupAll && sp.members.find(m => m.id === st.memberId && m.engine === 'antigravity');
        return mem ? { label: '发送给 ' + mem.name } : null;
      }
      const address = draftAddress(sp, input.value);
      if (address?.error) return { label: address.error, error: true };
      let recipients = address?.members || [];
      if (!recipients.length) recipients = sp.mode === 'free' && st.groupAll
        ? sp.members : sp.members.filter(m => m.id === st.memberId);
      if (!recipients.length) return null;
      return { label: (address?.split && recipients.length > 1 ? '分段发送给 ' : '发送给 ') + recipients.map(m => m.name).join('、') };
    }
    /** 运行中插话：这一轮正在执行（不是在等审批）、由当前选中的智能体负责、它支持插话（支持文字、文件/图片附件和项目引用）时，
        发送的话直接进入这一轮；否则照旧排到当前任务之后 */
    function steerable() {
      if (!thread || st.target.kind !== 'agent' || st.skillNames.length || st.mcpServerNames.length) return false;
      if (!st.literalBody && typeof parseSwarmTask === 'function' && typeof input !== 'undefined' && parseSwarmTask(input.value) !== null) return false;
      const s = getSession();
      if (!s) return false;
      if (s.spaceId && !st.memberId && (Object.keys(s.groupLanes || {}).length || (spaceOf()?.members || []).length > 1)) return false;
      const target = M.activeMessageTarget(s, st.memberId, st.target.id);
      if (!target) return false;
      const live = target.message;
      if (st.project && s.project && M.normPath(st.project) !== M.normPath(s.project)) return false;
      if (st.model && live?.model && st.model !== live.model) return false;
      if (st.mode && live?.executionMode && st.mode !== live.executionMode) return false;
      if (st.effort && live.effort && st.effort !== live.effort) return false;
      if (st.collaborationMode && st.collaborationMode !== (live.collaborationMode || 'default')) return false;
      const allAtts = (st.files || []).concat(st.refs || []);
      if (allAtts.length && typeof isImageAttachment === 'function' && typeof imageProblem === 'function' && allAtts.some(isImageAttachment)) {
        if (imageProblem(st.target, st.model, st.sourceConnectionId, st.project)) return false;
      }
      return target;
    }

    /** 项目胶囊（首页）：放在输入卡上方；分支跟在项目名后面，淡一些 */
    function projectPill() {
      const plabel = projectDisplayLabel(st.project);
      const git = M.gitOf(st.project);
      const branch = git && git.isRepo && git.branch
        ? '<span class="cmp-pill-sub">' + MH.icon('branch', 'ic-xs') + esc(git.branch) + (git.dirty ? '<span class="cmp-dirty" aria-label="有未提交的改动"></span>' : '') + '</span>' : '';
      const tip = (st.project || '选择智能体工作的项目文件夹') + (branch ? '\n当前分支 ' + git.branch + (git.dirty ? '，有 ' + (git.changedFiles || '') + ' 个未提交的改动' : '，工作区干净') : '');
      return pill('project', MH.icon('folder', 'ic-sm') + '<span class="cmp-pill-label">' + esc(plabel) + '</span>' + branch, tip, 'is-project' + (st.project ? '' : ' is-warn'));
    }
    function syncTopDockClass() {
      const col = host && host.parentElement;
      if (!col || !col.classList) return;
      const hasTop = Boolean((ctxEl && !ctxEl.hidden) || (queueEl && !queueEl.hidden));
      col.classList.toggle('has-cmp-top', hasTop);
    }
    function renderCtx() {
      if (thread) { ctxEl.hidden = true; syncTopDockClass(); return; }
      let html = projectPill();
      if (st.target.kind === 'team') {
        const team = teamById(st.target.id);
        if (team) {
          // 顺序接力的步骤之间画箭头；同时进行的一组并排放在一个浅底里
          const chip = (s) => '<span class="cmp-pipe-step" data-tip="' + esc('第 ' + (s.i + 1) + ' 步 · ' + MH.engineName(s.engine) + (s.role ? ' · ' + s.role : '')) + '">' + MH.tile(s.engine, 16) + '<span>' + esc(s.role || MH.engineName(s.engine)) + '</span></span>';
          html += '<span class="cmp-pipe" aria-label="团队步骤">' + stepRuns(team.steps).map((r, i) =>
            (i ? '<span class="cmp-pipe-arrow" aria-hidden="true"></span>' : '') +
            (r.steps.length > 1 ? '<span class="cmp-pipe-group" data-tip="' + esc((r.group || '这一组') + '：同时进行，都完成后一起交给下一步') + '">' + r.steps.map(chip).join('') + '</span>' : chip(r.steps[0]))).join('') + '</span>';
        }
      }
      ctxEl.innerHTML = html;
      ctxEl.hidden = !html;
      syncTopDockClass();
    }

    function showComposerSshPref() {
      return Boolean((MH.state && MH.state.showComposerSshButton === true) || (M.settings && M.settings.showComposerSshButton === true));
    }
    function renderBar() {
      const modeIconOf = (mode, mi) => (mode === 'full' ? 'unlock' : (mi && mi.icon) || 'shield');
      const showPermBtn = Boolean((MH.state && MH.state.showComposerPermButton === true) || (M.settings && M.settings.showComposerPermButton === true));
      const readOnlyHistory = !!(thread && typeof M.nativeHistoryReadOnly === 'function' && M.nativeHistoryReadOnly(getSession(), st.target.kind === 'agent' ? st.target.id : null));
      const isTeam = st.target.kind === 'team';
      const team = isTeam ? teamById(st.target.id) : null;
      let left = '<button class="cmp-icon" type="button" data-cmp="add" data-tip="添加文件、引用、技能、MCP、远程主机或切换本对话权限" aria-label="添加" aria-haspopup="menu"' + (readOnlyHistory ? ' disabled' : '') + '>' + MH.icon('plus') + '</button>';
      const spNow = typeof spaceOf === 'function' ? spaceOf() : null;
      const activeSsh = thread && !local && !isTeam && !readOnlyHistory && MH.sshUi?.supportsSession(getSession())
        ? MH.sshUi.bindingOf(opts.sessionId) : null;
      if (activeSsh) {
        const sshLabel = activeSsh.label || activeSsh.host || 'SSH';
        left += pill('ssh', MH.icon('terminal', 'ic-sm') + '<span class="cmp-pill-label">SSH · ' + esc(sshLabel) + '</span>', 'SSH 已绑定 · 点击切换或解绑主机');
      }
      const attachedHosts = Array.isArray(st.sshHosts) ? st.sshHosts : [];
      const hasHosts = attachedHosts.length > 0;
      const showSshBtn = !local && !readOnlyHistory && MH.sshUi && (hasHosts || !!activeSsh || showComposerSshPref());
      if (showSshBtn) {
        const anyLive = attachedHosts.some(h => h && h.connected);
        const firstLabel = hasHosts ? (MH.sshUi.hostTitle?.(attachedHosts[0]) || attachedHosts[0].label || attachedHosts[0].alias || attachedHosts[0].host || 'SSH') : '';
        const sshBtnText = !hasHosts ? (activeSsh ? '主机' : 'SSH') : (attachedHosts.length === 1 ? 'SSH · ' + firstLabel : 'SSH · ' + attachedHosts.length + ' 台');
        const sshBtnTip = hasHosts
          ? '已附带 ' + attachedHosts.length + ' 台 SSH 主机给 AI（也支持输入 /ssh 识别）· 点击管理'
          : '选择已录入的 SSH 主机发给 AI（也支持输入 /ssh 快速识别）';
        left += pill(
          'ssh-hosts',
          MH.icon('server', 'ic-sm') + (anyLive ? '<span class="cmp-ssh-dot" aria-hidden="true"></span>' : '') + '<span class="cmp-pill-label">' + esc(sshBtnText) + '</span>',
          sshBtnTip,
          'is-ssh-trigger' + (hasHosts ? ' is-ssh-active' : '')
        );
      }
      if (spNow && spNow.mode === 'free' && st.groupAll && (spNow.members || []).length >= 2) {
        left += pill('groupcfg', MH.icon('users', 'ic-sm') + '<span class="cmp-pill-label">自由群聊 · ' + spNow.members.length + ' 位成员</span>', '查看或修改自由群聊成员与单轮协作上限', 'is-team-cfg');
        const faces = spNow.members.slice(0, 3).map((m) => SP.avatar(m, 16)).join('');
        const right = pill('target', faces + '<span class="cmp-pill-label">全体成员</span>', '全体成员依次在群里回应并可互 @ 自由分工；点击可切换单独交给某位成员', 'is-target');
        return paintBar(left, right, readOnlyHistory);
      }
      const mem = typeof curMember === 'function' ? curMember() : null;
      if (mem) {
        // 成员：执行权限由成员设置决定；默认隐藏底栏权限按钮（可在「设置 › 通用」开启，或从「+」菜单查看）
        if (showPermBtn) {
          const memMode = M.normalizeExecutionMode(mem.engine, mem.executionMode);
          const mi = MH.MODE_INFO[memMode] || MH.MODE_INFO.project;
          left += pill('mode', MH.icon(modeIconOf(memMode, mi), 'ic-sm') + '<span class="cmp-pill-label">' + esc((permissionForNextTurn() ? '下轮：' : '') + mi.label) + '</span>', '由成员「' + mem.name + '」的设置决定', memMode === 'full' ? 'is-caution is-full-mode' : '');
        }
        const a = M.agents().find((x) => x.id === mem.engine);
        const warn = a && (a.state === 'missing' || a.state === 'login');
        let right = pill('target', SP.avatar(mem, 18) + '<span class="cmp-pill-label">' + esc(mem.name) + '</span>', warn ? MH.engineName(mem.engine) + '：' + a.note : '交给谁：成员或智能体', 'is-target' + (warn ? ' is-warn' : ''));
        const sp = typeof spaceOf === 'function' ? spaceOf() : null;
        const needsModel = typeof memberNeedsModelPick === 'function' && sp ? memberNeedsModelPick(sp, mem) : false;
        const cat = selectedCatalog();
        const catLoading = cat && cat.status === 'loading' && !(cat.models && cat.models.length);
        const efforts = st.model ? effortsOf(mem.engine, st.model, st.sourceConnectionId, st.project) : [];
        const variantHit = mem.engine !== 'pi' && st.model && cat && cat.models && MH.findModelVariantGroup
          ? MH.findModelVariantGroup(cat.models, st.model) : null;
        const curEffort = (variantHit && variantHit.variant && variantHit.effortKey) || (st.model ? st.effort : null) || null;
        const label = st.model
          ? ((variantHit && variantHit.variant) ? variantHit.baseName : modelName(mem.engine, st.model, st.sourceConnectionId, st.project))
          : needsModel
            ? (catLoading ? '读取模型…' : '选择模型')
            : (cat && cat.currentModel ? '默认 · ' + modelName(mem.engine, cat.currentModel, st.sourceConnectionId, st.project) : (SP.modelLabel(mem) || '默认模型'));
        const effBadge = curEffort
          ? '<span class="cmp-model-effort">' + esc(MH.effortLabel(curEffort)) + '</span>'
          : (st.model && efforts.length ? '<span class="cmp-model-effort">默认</span>' : '');
        const modelCls = needsModel ? (catLoading ? 'is-quiet is-loading' : 'is-warn') : '';
        right += pill('model', MH.tile(mem.engine, 16) + '<span class="cmp-pill-label">' + esc(label) + '</span>' + effBadge,
          needsModel ? '先为「' + mem.name + '」选择一个模型' : (thread ? '切换本对话中「' + mem.name + '」的模型与思考强度（仅影响当前对话）' : '切换「' + mem.name + '」的默认模型与思考强度'), modelCls);
        return paintBar(left, right, readOnlyHistory);
      }
      if (!isTeam) {
        const modeSupported = typeof M.executionModes === 'function' ? M.executionModes(st.target.id).includes(st.mode) : true;
        const permConflict = !modeSupported || Boolean(st.permAlert);
        if (showPermBtn || permConflict) {
          const mi = MH.MODE_INFO[st.mode] || MH.MODE_INFO['read-only'];
          const nextTurnPerm = typeof permissionForNextTurn === 'function' && permissionForNextTurn();
          const modeDesc = nextTurnPerm ? '当前回合继续使用原权限；之后提交的回合请求批准' : !modeSupported ? '所选权限未由当前后端确认，请打开权限菜单重新选择；不会静默降级发送' : M.capabilities(st.target.id).restrictionGuarantee === 'controlled_tools' ? '受控文件工具策略；不支持 Shell 命令，不是系统沙箱' : mi.desc;
          left += pill('mode', MH.icon(modeIconOf(st.mode, mi), 'ic-sm') + '<span class="cmp-pill-label">' + esc((nextTurnPerm ? '下轮：' : '') + mi.label + (modeSupported ? '' : ' · 未确认')) + '</span>', modeDesc, permConflict ? 'is-warn' : (st.mode === 'full' ? 'is-danger is-caution is-full-mode' : ''));
        }
      } else {
        // 团队模式：明确的胶囊按钮，点开逐个成员配置模型和推理强度
        left += pill('teamcfg', MH.icon('users', 'ic-sm') + '<span class="cmp-pill-label">团队模式 · ' + (team ? team.steps.length : 0) + ' 位成员</span>', '为每位成员设置模型和推理强度', 'is-team-cfg');
      }
      let right = '';
      if (isTeam) {
        right += pill('target', MH.tile('team', 18) + '<span class="cmp-pill-label">' + esc(team ? team.name : '协作团队') + '</span>', team ? stepLine(team) : '', 'is-target');
      } else {
        const a = M.agents().find((x) => x.id === st.target.id);
        const warn = a && (a.state === 'missing' || a.state === 'login');
        right += pill('target', MH.tile(st.target.id, 18, warn ? 'is-offline' : '') + '<span class="cmp-pill-label">' + esc(MH.engineName(st.target.id)) + '</span>', readOnlyHistory ? MH.engineName(st.target.id) + ' 的原生会话仅供查看，点此切换其他智能体继续' : warn ? a.note : '选择智能体或协作团队', 'is-target' + (warn ? ' is-warn' : ''));
        const cat = selectedCatalog();
        const efforts = effortsOf(st.target.id, st.model, st.sourceConnectionId, st.project);
        const variantHit = st.target.id !== 'pi' && cat && cat.models && MH.findModelVariantGroup
          ? MH.findModelVariantGroup(cat.models, st.model || cat.currentModel) : null;
        const staleSource = st.target.id === 'pi' && !!st.sourceConnectionId && typeof M.modelSource === 'function' && ((M.modelSource(st.sourceConnectionId) || {}).revision ?? null) !== (st.sourceConnectionRevision ?? null);
        const currentModelMatches = cat && (!st.model || st.model === cat.currentModel);
        const selectedModel = cat && (cat.models || []).find(model => model.id === (st.model || cat.currentModel));
        const configuredDefault = st.target.id === 'pi' ? !staleSource && selectedModel && efforts.includes(selectedModel.defaultEffort) ? selectedModel.defaultEffort : null
          : currentModelMatches && efforts.includes(cat.currentEffort) ? cat.currentEffort : null;
        const curEffort = (variantHit && variantHit.variant && variantHit.effortKey) || st.effort || configuredDefault;
        const unconfirmedEffort = !(variantHit && variantHit.variant) && !!st.effort && (!efforts.includes(st.effort) || staleSource);
        const piNeedsSetup = st.target.id === 'pi' && !!st.model && (!efforts.length || staleSource) && !st.effort;
        const inlineEffort = (variantHit && variantHit.variant) || efforts.length || st.effort || piNeedsSetup
          ? '<span class="cmp-model-effort">' + esc((piNeedsSetup ? '思考强度' : curEffort ? MH.effortLabel(curEffort) : '默认') + (unconfirmedEffort ? '（待确认）' : '')) + '</span>' : '';
        if (cat && (cat.status === 'ready' || cat.status === 'refreshing') && cat.models.length) {
          const label = (variantHit && variantHit.variant)
            ? variantHit.baseName
            : st.model ? modelName(st.target.id, st.model, st.sourceConnectionId, st.project) : (cat.currentModel ? modelName(st.target.id, cat.currentModel, st.sourceConnectionId, st.project) : st.target.id === 'pi' ? '选择模型' : '默认模型');
          right += pill('model', '<span class="cmp-pill-label">' + esc(label) + '</span>' + inlineEffort, '选择模型与思考强度');
        } else if (cat && cat.status === 'loading') {
          // 读取目录元数据，不发送任务或模型推理。
          right += pill('model', '<span class="cmp-pill-label">' + esc(st.model || '读取模型…') + '</span>' + inlineEffort, '正在读取模型目录，可展开查看状态', 'is-quiet is-loading');
        } else right += pill('model', '<span class="cmp-pill-label">' + esc(st.model || '选择模型') + '</span>' + inlineEffort, cat && cat.error ? cat.error : '选择模型与思考强度');
      }
      paintBar(left, right, readOnlyHistory);
    }
    function paintBar(left, right, readOnlyHistory) {
      st._swarmDraft = !st.literalBody && typeof parseSwarmTask === 'function' && typeof input !== 'undefined' && parseSwarmTask(input.value) !== null;
      let submit = '';
      const busy = (thread && sessionBusy()) || !!(local && local.busy && local.busy());
      const hasDraft = st.pasteText || input.value.trim() || st.refs.length || (st.crossRefs && st.crossRefs.length) || (st.folders && st.folders.length) || st.files.some((f) => f.status === 'ready' || f.status === 'pending' || f.status === 'uploading' || f.status === 'error' && f.file && !f.removed);
      const autoState = !local && !thread && !st.draftSession && st.target.id === 'pi' && typeof M.piReasoningAutoState === 'function' ? M.piReasoningAutoState(st.sourceConnectionId) : null;
      const activeSid = typeof opts !== 'undefined' && opts ? opts.sessionId : (typeof getSession === 'function' && getSession()?.id) || null;
      const followup = hasDraft && st.sending && st._activeSubmission && st.submissionCapture && thread && st.target.kind === 'agent';
      const showSubmitting = st.sending && !followup;
      const canSend = !readOnlyHistory && (followup || !st.sending && !(thread && M.submissionInFlight?.(activeSid))) && (!autoState || autoState.status !== 'loading') && hasDraft;
      const currentSession = thread && getSession();
      const delivery = currentSession?.spaceId && groupDraftDelivery(currentSession);
      const sendLabel = showSubmitting ? '正在提交' : delivery ? delivery.label : '发送';
      const sendTipText = showSubmitting
        ? (st.submitStage && st.submitStage.startsWith('读取并上传') ? st.submitStage + '（按 Esc 取消等待并保留草稿）' : '正在提交…（按 Esc 可取消等待并保留草稿）')
        : sendTip(delivery);
      if (!busy || hasDraft || st.sending) {
        submit += '<button class="cmp-send" type="button" data-cmp="send"' + (canSend ? '' : ' disabled') + ' data-tip="' + esc(sendTipText) + '" aria-label="' + esc(sendLabel) + '">' +
          (showSubmitting ? '<span class="spinner"></span>' : MH.icon('arrow-up')) + '</button>';
      } else {
        const sess = thread && typeof getSession === 'function' ? getSession() : null;
        const activeAgentMsgs = sess ? (sess.messages || []).filter((m) => m && m.role === 'agent' && (m.status === 'streaming' || m.status === 'stopping')) : [];
        const allActiveStopping = activeAgentMsgs.length > 0 && activeAgentMsgs.every((m) => m.status === 'stopping');
        const isStopping = !!(sess && (sess.stopState === 'stopping' || (typeof M.stoppingInFlight === 'function' && M.stoppingInFlight(sess.id)) || allActiveStopping));
        submit += isStopping
          ? '<button class="cmp-send is-stop is-stopping" type="button" data-cmp="stop" disabled data-tip="正在停止当前任务…" aria-label="正在停止"><span class="spinner"></span></button>'
          : '<button class="cmp-send is-stop" type="button" data-cmp="stop" data-tip="停止当前生成（已完成的改动会保留）" data-kbd="Esc" aria-label="停止">' + MH.icon('stop') + '</button>';
      }
      let barChanged = false;
      let layoutChanged = false;
      if (leftEl._lastHtml !== left) { leftEl.innerHTML = left; leftEl._lastHtml = left; barChanged = true; layoutChanged = true; }
      // Keep the meter's anchor mounted between model controls and submit.
      // Older embed bundles without the optional meter retain their send control.
      const rightHtml = right + (MH.contextMeter ? '' : submit);
      if (rightEl._lastHtml !== rightHtml) { rightEl.innerHTML = rightHtml; rightEl._lastHtml = rightHtml; barChanged = true; layoutChanged = true; }
      if (MH.contextMeter) {
        const sendMode = (!busy || hasDraft || st.sending) ? (showSubmitting ? 'sending' : 'send') : 'stop';
        const existingSend = sendMode === 'send' && sendEl._lastSendMode === 'send' && sendEl.firstElementChild;
        if (existingSend && existingSend.dataset.cmp === 'send') {
          if (existingSend.disabled !== !canSend) existingSend.disabled = !canSend;
          if (existingSend.dataset.tip !== sendTipText) existingSend.dataset.tip = sendTipText;
          if (typeof existingSend.setAttribute === 'function' && existingSend.getAttribute('aria-label') !== sendLabel) existingSend.setAttribute('aria-label', sendLabel);
          sendEl._lastSubmit = submit;
        } else if (sendEl._lastSubmit !== submit) {
          const sameSizeSubmitSwap = (sendMode === 'stop' && sendEl._lastSendMode === 'stop')
            || (sendEl._lastSendMode === 'stop' && sendMode === 'send')
            || (sendEl._lastSendMode === 'send' && sendMode === 'stop');
          sendEl.innerHTML = submit;
          sendEl._lastSubmit = submit;
          sendEl._lastSendMode = sendMode;
          barChanged = true;
          if (!sameSizeSubmitSwap) layoutChanged = true;
        }
      }
      if (MH.contextMeter && contextMeter && barChanged) contextMeter.update();
      if (typeof voiceInput !== 'undefined' && voiceInput && barChanged) voiceInput.update();
      if (layoutChanged) fitBar();
      else if (typeof syncLook === 'function') syncLook();
    }
    /** 控制条按实际宽度逐级收紧，而不是把每个胶囊都挤成「只…」：
        1 去掉「推理强度 ·」前缀 → 2 智能体只留图标 → 3 保留旧压缩级别兼容
        → 4 执行模式只留图标、模型来源和模型名限宽 → 5 右侧换到第二行。执行模式关系到会不会改文件，最后才收。
        每次重绘和输入框变宽变窄时重新量一遍 */
    const FIT_MAX = 5;
    let lastFitW = -1;
    function fitBar(forceReset) {
      const bar = leftEl.parentNode;
      if (!bar || !el.isConnected) return;
      const barW = bar.clientWidth;
      if (!barW) return;
      const curLevel = Number(el.dataset.fit || 0) || 0;
      const over = () => {
        if (bar.scrollWidth > barW + 1) return true;
        if (controlsEl.scrollWidth > controlsEl.clientWidth + 1 || controlsEl.scrollWidth > barW + 1) return true;
        if (rightEl && rightEl.scrollWidth > rightEl.clientWidth + 1) return true;
        // 3 级时若推理强度把模型名挤到太短，升至 4 级先收起推理强度保留完整模型名；
        // 4 级单行弹性收缩时若模型胶囊仍低于可读下限，平滑退到 5 级规整双行
        const curFit = Number(el.dataset.fit || 0);
        if (curFit === 3 && rightEl) {
          const mp = rightEl.querySelector('.cmp-pill[data-cmp="model"]');
          const lbl = mp && mp.querySelector('.cmp-pill-label');
          const eff = mp && mp.querySelector('.cmp-model-effort');
          if (lbl && eff && eff.getBoundingClientRect().width > 0 && lbl.scrollWidth > lbl.clientWidth + 2 && lbl.clientWidth < 58) return true;
        }
        if (curFit === 4 && rightEl) {
          const mp = rightEl.querySelector('.cmp-pill[data-cmp="model"]');
          if (mp && mp.getBoundingClientRect().width < (mp.querySelector('.tile') ? 76 : 58)) return true;
        }
        return false;
      };
      let level = (forceReset !== false || lastFitW < 0 || barW > lastFitW) ? 0 : curLevel;
      lastFitW = barW;
      if (el.dataset.fit !== String(level)) el.dataset.fit = String(level);
      while (level < FIT_MAX && over()) { level++; el.dataset.fit = String(level); }
      syncLook();
    }
    /** 只管样子：把「有没有可发送的内容」「正在发送」写到外层和按钮上，发送按钮的启用 / 禁用 / 发送中用 CSS 过渡。
        控制条每敲一个字都会整条重绘，所以「刚变成可发送」「刚发完」「停止按钮刚出现」这种一次性的动画只挂在状态真的变了的那个按钮上，
        否则每敲一个字都会重播一遍。每次控制条重绘后都会跑（fitBar 在 renderBar 末尾）；不参与提交逻辑 */
    const look = { draft: false, sending: false, stop: false };
    function syncLook() {
      const actions = MH.contextMeter ? sendEl : rightEl;
      const send = actions.querySelector('[data-cmp="send"]');
      const stop = actions.querySelector('[data-cmp="stop"]');
      const draft = !!(send && !send.disabled);
      el.classList.toggle('has-draft', draft);
      el.classList.toggle('is-sending', !!st.sending);
      if (send) {
        if (draft && !look.draft) send.classList.add('is-arming');
        else if (!draft) send.classList.remove('is-arming');
        if (!draft && !st.sending && look.sending) {
          send.classList.add('is-sent');
          if (st._lastAccepted) send.classList.add('is-receipt-ok');
        } else if (draft || st.sending) {
          send.classList.remove('is-sent', 'is-receipt-ok');
        }
      }
      if (st.sending && !look.sending) st._lastAccepted = false;
      if (stop && !look.stop) stop.classList.add('is-arming');
      look.draft = draft; look.sending = !!st.sending; look.stop = !!stop;
    }
    let fitRaf = 0;
    let cachedInputW = 0, lastComposerWidth = -1;
    const fitRo = window.ResizeObserver ? new ResizeObserver(([entry]) => {
      // Wrapping a line changes the composer height but not the toolbar width.
      if (entry.contentRect.width === lastComposerWidth) return;
      lastComposerWidth = entry.contentRect.width;
      cachedInputW = 0;
      if (!fitRaf) {
        fitRaf = requestAnimationFrame(() => {
          fitRaf = 0;
          fitBar(false);
          if (typeof syncSlashScroll === 'function') syncSlashScroll();
        });
      }
    }) : null;
    if (fitRo) fitRo.observe(el);
    function sendTip(delivery) {
      if (historyCannotResume()) return (st.target.kind === 'agent' && st.target.id ? MH.engineName(st.target.id) : '此智能体') + ' 的原生会话仅供查看，请在右下角切换其他智能体继续';
      const k = settings.sendKey || 'enter';
      const queued = thread && !local && typeof sessionBusy === 'function' && sessionBusy() && typeof steerable === 'function' && !steerable();
      if (delivery) {
        const isSwarm = !delivery.error && !st.literalBody && typeof parseSwarmTask === 'function' && typeof input !== 'undefined' && parseSwarmTask(input.value) !== null;
        if (queued && isSwarm) {
          const s = typeof getSession === 'function' ? getSession() : null;
          const laneId = st.memberId && s?.groupLanes?.[st.memberId];
          const lane = laneId && (M.session?.(laneId) || M.children?.get(laneId));
          const memberBusy = !laneId || Boolean(lane?.busy)
            || Boolean(s && M.activeMessageTarget?.(s, st.memberId, st.target.id))
            || Boolean(s?.messages?.some(m => m && m.role === 'agent' && m.memberId === st.memberId && (m.status === 'streaming' || m.status === 'stopping')));
          if (memberBusy) {
            return delivery.label + '（' + (k === 'enter' ? 'Enter，本轮完成后发送，发送后可一键立即补充；Shift+Enter 换行' : 'Ctrl+Enter，本轮完成后发送，发送后可一键立即补充') + '）';
          }
        }
        return delivery.label + (k === 'enter' ? '（Enter；Shift+Enter 换行）' : '（Ctrl+Enter）');
      }
      if (queued) {
        return '发送（' + (k === 'enter' ? 'Enter，本轮完成后发送，发送后可一键立即补充；Shift+Enter 换行' : 'Ctrl+Enter，本轮完成后发送，发送后可一键立即补充') + '）';
      }
      return '发送' + (k === 'enter' ? '（Enter；Shift+Enter 换行）' : '（Ctrl+Enter）');
    }

    const attachmentPreviews = createAttachmentPreviews();
    function attachmentThumbnail(f) {
      const url = attachmentPreviews.src(f);
      return url ? '<button type="button" class="cmp-image-preview" data-cmp="preview-image" data-key="' + esc(f.key || f.id) + '" aria-label="预览 ' + esc(f.name) + '"><img src="' + esc(url) + '" alt="' + esc(f.name) + '"></button>' : '';
    }
    function canPreviewVideo(file) {
      return file?.status === 'ready' && file.kind === 'file' && /\.mp4$/i.test(file.name) &&
        /^a_[a-f0-9]{16}$/.test(file.id) && Number.isSafeInteger(file.size) && file.size > 0 &&
        thread && !MH.embed && typeof MH.panel?.openAttachmentVideo === 'function';
    }
    function fileTypeMeta(name, kind) {
      const base = String(name || '').trim();
      const dot = base.lastIndexOf('.');
      const ext = dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
      if (ext === 'pdf') return { tag: 'PDF', tone: 'pdf', icon: 'file-text' };
      if (/^(docx?|rtf|odt|epub)$/.test(ext)) return { tag: 'DOC', tone: 'doc', icon: 'file-text' };
      if (/^(xlsx?|ods|parquet)$/.test(ext)) return { tag: 'XLS', tone: 'xls', icon: 'file-text' };
      if (/^(csv|tsv)$/.test(ext)) return { tag: ext.toUpperCase(), tone: 'xls', icon: 'file-text' };
      if (/^(pptx?|odp)$/.test(ext)) return { tag: 'PPT', tone: 'ppt', icon: 'file-text' };
      if (/^(zip|tar|gz|tgz|7z|rar|bz2|xz)$/.test(ext)) return { tag: 'ZIP', tone: 'zip', icon: 'archive' };
      if (/^(mp3|wav|m4a|ogg|flac|aac|opus)$/.test(ext)) return { tag: 'AUDIO', tone: 'media', icon: 'mic' };
      if (/^(mp4|mov|mkv|webm|avi|m4v)$/.test(ext)) return { tag: 'VIDEO', tone: 'media', icon: 'play' };
      if (/^(gif|bmp|ico|tiff?|avif|heic|heif|svg)$/.test(ext) || kind === 'image') return { tag: 'IMG', tone: 'img', icon: 'image' };
      if (kind === 'text') return { tag: ext ? ext.toUpperCase().slice(0, 6) : 'TXT', tone: 'code', icon: 'file-code' };
      return { tag: ext ? ext.toUpperCase().slice(0, 6) : 'FILE', tone: 'file', icon: 'file' };
    }
    function renderFiles() {
      const activeSid = typeof opts !== 'undefined' && opts ? opts.sessionId : (typeof getSession === 'function' && getSession()?.id) || null;
      if (typeof thread !== 'undefined' && thread && typeof M !== 'undefined' && M.submissionInFlight?.(activeSid)) { filesEl.innerHTML = ''; filesEl.hidden = true; return; }
      attachmentPreviews.reconcile(st.files.concat(st.refs));
      const imageError = imageProblem(st.target, st.model, st.sourceConnectionId, st.project);
      const items = [];
      st.files.forEach((f) => {
        const isErr = f.status === 'error';
        const canRetry = isErr && !!f.file && f.errorCode !== 'FILE_EMPTY' && !(f.errorCode === 'FILE_READ_NOT_FOUND' && f._canRecoverRetry === false);
        const warn = isImageAttachment(f) && imageError;
        const tipText = isErr ? (f.name + ' 上传失败：' + (f.error || '请点击重试')) : (f.error || warn || f.name);
        const thumbnail = attachmentThumbnail(f);
        if (thumbnail) {
          items.push('<span class="cmp-file is-image' + (f.status === 'uploading' || f._preparing ? ' is-uploading' : '') + (isErr || warn ? ' is-err' : '') + '" title="' + esc(tipText) + '">' + thumbnail +
            (f.status === 'uploading' || f._preparing ? '<span class="cmp-image-spin" aria-hidden="true"><span class="spinner spinner-sm"></span></span>' : '') +
            (isErr ? '<span class="cmp-image-fail">' +
              (canRetry
                ? '<button type="button" class="cmp-image-retry-btn" data-cmp="retry-file" data-key="' + esc(f.key) + '"' + (st.sending ? ' disabled' : '') + ' title="' + esc('重试上传：' + (f.error || f.name)) + '" aria-label="' + esc('重试上传 ' + f.name) + '">' + MH.icon('refresh', 'ic-xs') + '<span>重试</span></button>'
                : '<span class="cmp-image-fail-tag">失败</span>') +
            '</span>' : '') +
            '<span class="cmp-file-name sr-only">' + esc(f.name) + '</span>' +
            (MH.imageAnnotator && !isErr ? '<button type="button" class="cmp-image-edit" data-cmp="annotate-image" data-key="' + esc(f.key || f.id) + '"' + (st.sending ? ' disabled' : '') + ' title="圈注 / 添加评论 / 打码" aria-label="标注 ' + esc(f.name) + '">' + MH.icon('pencil', 'ic-xs') + '</button>' : '') +
            '<button type="button" class="cmp-file-x" data-cmp="unfile" data-key="' + esc(f.key) + '"' + (st.sending ? ' disabled' : '') + ' aria-label="移除 ' + esc(f.name) + '">' + MH.icon('x') + '</button></span>');
          return;
        }
        const meta = fileTypeMeta(f.name, f.kind);
        const previewVideo = canPreviewVideo(f);
        items.push('<span class="cmp-file is-doc is-tone-' + meta.tone + (isErr || warn ? ' is-err' : '') + '" title="' + esc(tipText) + '">' +
          (previewVideo ? '<button type="button" class="cmp-file-video" data-cmp="preview-video" data-key="' + esc(f.key) + '" aria-label="预览视频 ' + esc(f.name) + '" title="在右栏预览 ' + esc(f.name) + '">' : '') +
          (f.status === 'uploading' || f._preparing ? '<span class="spinner spinner-sm"></span>' : MH.icon(isErr ? 'alert-circle' : meta.icon, 'ic-sm')) +
          '<span class="cmp-file-badge is-tone-' + meta.tone + '">' + esc(meta.tag) + '</span>' +
          '<span class="cmp-file-name">' + esc(f.name) + '</span>' +
          (isErr ? '<span class="cmp-file-status">上传失败</span>' : (f.size ? '<span class="cmp-file-size">' + bytes(f.size) + '</span>' : '')) +
          (previewVideo ? '</button>' : '') +
          (canRetry ? '<button type="button" class="cmp-file-retry" data-cmp="retry-file" data-key="' + esc(f.key) + '"' + (st.sending ? ' disabled' : '') + ' aria-label="' + esc('重试上传 ' + f.name) + '">重试</button>' : '') +
          '<button type="button" class="cmp-file-x" data-cmp="unfile" data-key="' + esc(f.key) + '"' + (st.sending ? ' disabled' : '') + ' aria-label="移除 ' + esc(f.name) + '">' + MH.icon('x') + '</button></span>');
      });
      st.refs.forEach((r) => {
        const thumbnail = attachmentThumbnail(r);
        if (thumbnail) {
          items.push('<span class="cmp-file is-ref is-image' + (isImageAttachment(r) && imageError ? ' is-err' : '') + '" title="' + esc((isImageAttachment(r) && imageError) || r.path) + '">' + thumbnail +
            '<span class="cmp-file-name sr-only">' + esc(r.name) + '</span>' +
            '<button type="button" class="cmp-file-x" data-cmp="unref" data-id="' + esc(r.id) + '"' + (st.sending ? ' disabled' : '') + ' aria-label="移除引用 ' + esc(r.name) + '">' + MH.icon('x') + '</button></span>');
          return;
        }
        items.push('<span class="cmp-file is-ref' + (isImageAttachment(r) && imageError ? ' is-err' : '') + '" title="' + esc((isImageAttachment(r) && imageError) || r.path) + '">' + MH.icon('at', 'ic-sm') + '<span class="cmp-file-name">' + esc(r.name) + '</span>' +
          '<button type="button" class="cmp-file-x" data-cmp="unref" data-id="' + esc(r.id) + '"' + (st.sending ? ' disabled' : '') + ' aria-label="移除引用 ' + esc(r.name) + '">' + MH.icon('x') + '</button></span>');
      });
      (st.crossRefs || []).forEach((cr) => {
        if (!cr || !cr.id || !MH.crossSessionRef || typeof MH.crossSessionRef.renderPillHtml !== 'function') return;
        const html = MH.crossSessionRef.renderPillHtml(cr, { sending: st.sending });
        if (html) items.push(html);
      });
      (st.folders || []).forEach((dir) => {
        if (!dir || !dir.path) return;
        const label = dir.name || (typeof MH.basename === 'function' ? MH.basename(dir.path) : String(dir.path).split(/[\\/]/).filter(Boolean).pop()) || dir.path;
        items.push('<span class="cmp-file is-folder" title="' + esc('附带本地文件夹：' + dir.path) + '">' + MH.icon('folder', 'ic-sm') +
          '<span class="cmp-file-tag">文件夹</span>' +
          '<span class="cmp-file-name">' + esc(label) + '</span>' +
          '<button type="button" class="cmp-file-x" data-cmp="un-folder" data-path="' + esc(dir.path) + '"' + (st.sending ? ' disabled' : '') + ' aria-label="' + esc('移除文件夹 ' + label) + '">' + MH.icon('x') + '</button></span>');
      });
      ['skillNames', 'mcpServerNames'].forEach((field) => st[field].forEach((name) => {
        const isSkill = field === 'skillNames';
        const label = isSkill ? '技能' : 'MCP';
        const selected = resourceSelection(name);
        const row = resourceByName(isSkill ? 'skills' : 'mcp', selected.name);
        const title = (row?.title || selected.name) + (selected.index != null ? ' · 第 ' + (selected.index + 1) + ' 步' : '');
        const tip = '本次传入' + label + '：' + title + (row?.src ? '（' + row.src + '）' : '');
        const cls = isSkill ? 'is-skill' : 'is-mcp';
        const ic = isSkill ? 'sparkles' : 'plug';
        const liveDot = !isSkill && row?.confirmedTools ? '<span class="cmp-file-live" aria-hidden="true"></span>' : '';
        items.push('<span class="cmp-file ' + cls + '" title="' + esc(tip) + '">' + MH.icon(ic, 'ic-sm') + liveDot +
          '<span class="cmp-file-tag">' + (isSkill ? 'Skill' : 'MCP') + '</span>' +
          '<span class="cmp-file-name">' + esc(title) + '</span>' +
          '<button type="button" class="cmp-file-x" data-cmp="un-integration" data-field="' + field + '" data-name="' + esc(name) + '"' + (st.sending ? ' disabled' : '') + ' aria-label="' + esc('移除' + label + ' ' + name) + '">' + MH.icon('x') + '</button></span>');
      }));
      (st.sshHosts || []).forEach((h) => {
        if (!h) return;
        const hid = sshHostKey(h);
        if (!hid) return;
        const title = MH.sshUi?.hostTitle?.(h) || h.label || h.alias || h.host || hid;
        const ep = MH.sshUi?.hostEndpoint?.(h) || ((h.user ? h.user + '@' : '') + (h.host || ''));
        const tip = '本次附带 SSH 主机：' + title + (ep && ep !== title ? '（' + ep + '）' : '') + (h.remotePath ? ' · ' + h.remotePath : '');
        const liveDot = h.connected ? '<span class="cmp-file-live" aria-hidden="true"></span>' : '';
        items.push('<span class="cmp-file is-ssh" title="' + esc(tip) + '">' + MH.icon('server', 'ic-sm') + liveDot +
          '<span class="cmp-file-tag">SSH</span>' +
          '<span class="cmp-file-name">' + esc(title) + '</span>' +
          '<button type="button" class="cmp-file-x" data-cmp="un-ssh" data-id="' + esc(hid) + '"' + (st.sending ? ' disabled' : '') + ' aria-label="' + esc('移除 SSH 主机 ' + title) + '">' + MH.icon('x') + '</button></span>');
      });
      filesEl.innerHTML = items.join('');
      filesEl.hidden = !items.length;
    }

    function renderFoot() {
      if (!footEl) return;
      if (st.sending && st.submitStage) {
        footEl.innerHTML = '';
        return;
      }
      const sp = spaceOf(), mem = curMember();
      if (sp) {
        const where = st.project ? SP.folderLabel(st.project) : '工作文件夹';
        const isSwarm = !st.literalBody && typeof parseSwarmTask === 'function' && typeof input !== 'undefined' && parseSwarmTask(input.value) !== null;
        if (isSwarm) {
          const agyMem = !st.groupAll && mem && mem.engine === 'antigravity' ? mem : null;
          const note = agyMem
            ? esc(agyMem.name + '（' + MH.engineName(agyMem.engine) + '）') + ' 将以蜂群模式在 <span class="cmp-path" title="' + esc(st.project || '') + '">' + esc(where) + '</span> 中运行'
            : '请先选择一位 Antigravity 成员以启动 /swarm 蜂群任务';
          footEl.innerHTML = '<span class="cmp-space-note">' + SP.teamGlyph(sp) + '<span>' + esc(sp.name) + ' · ' + note + '</span></span>' +
            (M.noModelCalls ? '<span class="cmp-nomodel" data-tip="后端以 --no-model-calls 启动"> · 验收保护模式，发送会被拒绝</span>' : '');
          return;
        }
        const mentioned = typeof resolveMentionMembers === 'function' ? resolveMentionMembers(sp, input.value) : [];
        if (mentioned.length >= 2) {
          const names = mentioned.map((m) => m.name).join('、');
          const delivery = draftAddress(sp, input.value)?.split ? '分段发给' : '同时发给';
          footEl.innerHTML = '<span class="cmp-space-note">' + SP.teamGlyph(sp) + '<span>' + esc(sp.name) + ' · 将' + delivery + ' ' + mentioned.length + ' 位成员（' + esc(names) + '）在当前对话中实时并行回应（可边干活边监工）· <span class="cmp-path" title="' + esc(st.project || '') + '">' + esc(where) + '</span></span></span>' +
            (M.noModelCalls ? '<span class="cmp-nomodel" data-tip="后端以 --no-model-calls 启动"> · 验收保护模式，发送会被拒绝</span>' : '');
          return;
        }
        if (sp.mode === 'free' && !mentioned.length && (st.groupAll || !mem) && (sp.members || []).length >= 2) {
          const names = sp.members.map((m) => m.name).join('、');
          footEl.innerHTML = '<span class="cmp-space-note">' + SP.teamGlyph(sp) + '<span>' + esc(sp.name) + ' · 自由群聊（' + esc(names) + '）在当前对话中实时并行回应并可互 @ 自由分工 · <span class="cmp-path" title="' + esc(st.project || '') + '">' + esc(where) + '</span></span></span>' +
            (M.noModelCalls ? '<span class="cmp-nomodel" data-tip="后端以 --no-model-calls 启动"> · 验收保护模式，发送会被拒绝</span>' : '');
          return;
        }
        const activeTargetMem = mentioned.length === 1 ? mentioned[0] : mem;
        const who = activeTargetMem ? activeTargetMem.name + '（' + MH.engineName(activeTargetMem.engine) + '）' : st.target.kind === 'team' ? '团队模板「' + ((teamById(st.target.id) || {}).name || '') + '」' : MH.engineName(st.target.id);
        const mi = MH.MODE_INFO[M.normalizeExecutionMode(activeTargetMem ? activeTargetMem.engine : st.target.id, activeTargetMem ? activeTargetMem.executionMode : st.mode)] || MH.MODE_INFO.project;
        footEl.innerHTML = '<span class="cmp-space-note">' + SP.teamGlyph(sp) + '<span>' + esc(sp.name) + ' · ' + esc(who) + ' 会在 <span class="cmp-path" title="' + esc(st.project || '') + '">' + esc(where) + '</span> 中运行' +
          (st.target.kind === 'team' ? '' : ' · ' + esc(mi.label)) + (activeTargetMem && activeTargetMem.brief ? ' · 带上成员说明' : '') + '</span></span>' +
          (M.noModelCalls ? '<span class="cmp-nomodel" data-tip="后端以 --no-model-calls 启动"> · 验收保护模式，发送会被拒绝</span>' : '');
        return;
      }
      if (st.target.kind === 'team') {
        const team = teamById(st.target.id);
        footEl.innerHTML = team ? MH.tile('team', 16) + '<span>团队「' + esc(team.name) + '」按步骤协作：' + esc(teamLine(team)) + '。所选附件与引用会交给各步骤，前文按上下文设置传递。</span>' : '';
      } else {
        const mi = MH.MODE_INFO[st.mode] || MH.MODE_INFO['read-only'];
        const where = st.project ? MH.basename(st.project) : '所选项目';
        const modeSupported = typeof M.executionModes === 'function' && M.executionModes(st.target.id).includes(st.mode);
        const detail = permissionForNextTurn() ? '当前回合权限保持不变，请求批准用于之后的回合' : !modeSupported ? '此权限尚未由后端确认，不会以其他权限静默发送' : mi.short || mi.desc;
        footEl.innerHTML = '<span>' + esc(MH.engineName(st.target.id)) + ' 会在 <span class="cmp-path" title="' + esc(st.project || '') + '">' + esc(where) + '</span> 中运行 · ' + esc(mi.label) + '，' + esc(detail) + '</span>' + (M.noModelCalls ? '<span class="cmp-nomodel" data-tip="后端以 --no-model-calls 启动"> · 验收保护模式，发送会被拒绝</span>' : '');
      }
    }

    function placeholder() {
      if (historyCannotResume()) return (st.target.kind === 'agent' && st.target.id ? MH.engineName(st.target.id) : '此智能体') + ' 的原生会话仅供查看，请在右下角切换其他智能体继续';
      if (local && local.placeholder) { const p = local.placeholder(); if (p) return p; }
      if (st.target.kind === 'team') {
        const team = teamById(st.target.id);
        return '描述任务目标，团队会按 ' + (team ? stepLine(team) : '步骤') + ' 依次接力';
      }
      const mem = typeof curMember === 'function' ? curMember() : null;
      const name = mem ? mem.name : MH.engineName(st.target.id);
      const sp = typeof spaceOf === 'function' ? spaceOf() : null;
      if (sp && sp.mode === 'free' && st.groupAll && (sp.members || []).length >= 2 && !(thread && sessionBusy())) {
        return thread
          ? '全体成员都会收到，开头输入 @ 可单独点名'
          : '直接发想法或分工指令，不用点名，全体成员会在同一对话里实时并行回应（可边干活边监工）';
      }
      if (!thread && sp && (sp.members || []).length) {
        return (mem ? '发给 ' : '交给 ') + name + '，开头输入 @ 可点名成员或全体成员';
      }
      if (!thread && sp && !mem) return '交给 ' + name + '，或在右下角选一位成员';
      if (thread) {
        const s = getSession();
        const delivery = groupDraftDelivery(s);
        if (delivery) return delivery.label + '，@成员 后的内容发给该成员';
        const last = s && M.sessionEngine(s);
        const activeMsgs = s ? (s.messages || []).filter((m) => m && m.role === 'agent' && (m.status === 'streaming' || m.status === 'stopping')) : [];
        const allStopping = activeMsgs.length > 0 && activeMsgs.every((m) => m.status === 'stopping');
        if (s && (s.stopState === 'stopping' || (typeof M.stoppingInFlight === 'function' && M.stoppingInFlight(s.id)) || allStopping)) return '正在停止当前回合…';
        if (s && s.stopState === 'unconfirmed') return '上一轮结束待核对，请先点上方「确认已结束」';
        if (s && sessionBusy()) return '继续给 ' + name + ' 发消息';
        if (last && last !== st.target.id) return '发给 ' + name + '，会自动带上前面的对话和结果';
        return '继续给 ' + name + ' 发消息，@ 引用项目文件';
      }
      if (MH.embed || document.documentElement.classList.contains('is-splitting')) return '让 ' + name + ' 做点什么…';
      return '让 ' + name + ' 做点什么，@ 引用文件，/ 使用命令、Skill 或 MCP';
    }

    function queueReasonText(task) {
      if (task?.steerDelivery?.state === 'unknown') return '引导结果待核对，不会自动派发或重复发送';
      if (task?.steerDelivery?.state === 'submitting' || task?.steering) return '正在提交引导，等待受理回执';
      if (task?.guideContinuation?.mode === 'checkpoint') return '已发起暂停改向，当前步骤暂停后立即带着补充继续原任务';
      const r = task && task.queueReason;
      if (!r || typeof r !== 'object' || !r.code) return '等待当前任务完成后自动发送';
      const n = Number(r.limit) > 0 ? '（' + Number(r.limit) + ' 个）' : '';
      const held = typeof M.unconfirmedBlock === 'function' ? M.unconfirmedBlock(r, task.sessionId) : null;
      if (held) return held.text;
      if (r.code === 'session-busy') return '等当前这一轮完成后自动发送';
      if (r.code === 'global-limit') return '同时执行已满' + n + '，空闲后自动发送';
      if (r.code === 'engine-limit') return (r.engine ? MH.engineName(r.engine) + ' ' : '') + '同时执行已满' + n + '，空闲后自动发送';
      if (r.code === 'source-limit') return '该模型来源同时执行已满' + n + '，空闲后自动发送';
      if (r.code === 'account-limit') return '该账号同时执行已满' + n + '，空闲后自动发送';
      if (r.code === 'project-write') return '等同一项目里正在改文件的任务结束后自动发送';
      return '等待当前任务完成后自动发送';
    }
    let lastQueueSig = '';
    let queuePanelSessionId = null;
    function setQueuePanel(open) {
      queuePanelSessionId = open ? getSession()?.id : null;
      renderQueue();
    }
    function queueBlocked(task) {
      return !!(task && (task.steering || ['submitting', 'unknown'].includes(task.steerDelivery?.state)));
    }
    function queuedAttachmentsOf(t) {
      if (!t) return [];
      if (Array.isArray(t.attachmentItems) && t.attachmentItems.length) return t.attachmentItems;
      const inp = t.input || {};
      const ids = Array.from(new Set([...(Array.isArray(inp.attachments) ? inp.attachments : []), ...(Array.isArray(inp.references) ? inp.references : [])].filter(Boolean)));
      const refSet = new Set(Array.isArray(inp.references) ? inp.references : []);
      return ids.map((id) => ({ id, name: '', kind: 'file', isRef: refSet.has(id) }));
    }
    function isQueuedImageAttachment(a) {
      if (typeof isImageAttachment === 'function') return isImageAttachment(a);
      if (!a) return false;
      if (a.kind === 'image') return true;
      if (a.kind === 'text' || a.kind === 'file') return false;
      const mime = String(a.mime || a.type || '').toLowerCase().split(';')[0].trim();
      return /^image\/(png|jpeg|webp)$/.test(mime) || /\.(png|jpe?g|webp)$/i.test(a.name || a.path || '');
    }
    function queuedImageSteerProblem(s, t, engine) {
      const items = queuedAttachmentsOf(t);
      if (!items.some((a) => isQueuedImageAttachment(a))) return '';
      const inp = (t && t.input) || {};
      const model = (t && t.model) || inp.model || (s && (s.model || (s.piBinding && s.piBinding.model))) || null;
      const sourceId = inp.sourceConnectionId || (t && t.sourceConnectionId) || (s && (s.sourceConnectionId || (s.piBinding && s.piBinding.sourceConnectionId))) || null;
      const project = (s && s.project) || (typeof st !== 'undefined' && st ? st.project : null);
      if (typeof imageProblem === 'function') {
        const msg = imageProblem({ kind: 'agent', id: engine }, model, sourceId, project);
        if (msg) return msg;
      }
      return '';
    }
    function queueLaneId(s, t) {
      return (t && (t.laneSessionId || t.sessionId)) || (s && s.id) || '';
    }
    function queueTargetSession(s, t) {
      const lid = queueLaneId(s, t);
      if (!s || !lid || lid === s.id) return s;
      return (M.children && M.children.get(lid)) || (typeof M.session === 'function' ? M.session(lid) : null) || null;
    }
    function liveAgentForQueue(s, t) {
      const lid = queueLaneId(s, t);
      const target = queueTargetSession(s, t);
      if (target && typeof M.lastAgent === 'function') {
        const la = M.lastAgent(target);
        if (la && la.status === 'streaming' && la.taskId !== (t && t.id)) return la;
      }
      if (s && t && lid && lid !== s.id && Array.isArray(s.messages)) {
        for (let i = s.messages.length - 1; i >= 0; i--) {
          const m = s.messages[i];
          if (m && m.role === 'agent' && m.laneSessionId === lid && m.status === 'streaming' && m.taskId !== t.id && m.deliveryState !== 'queued') {
            return m;
          }
        }
      }
      return target && typeof M.lastAgent === 'function' ? M.lastAgent(target) : (s && typeof M.lastAgent === 'function' ? M.lastAgent(s) : null);
    }
    function laneHasActiveTurn(s, t) {
      if (!s || !t) return false;
      const tid = queueLaneId(s, t);
      const target = queueTargetSession(s, t);
      if (target && (target.busy || target.stopState === 'stopping' || target.stopState === 'unconfirmed')) return true;
      if (Array.isArray(M.tasks) && M.tasks.some((x) => x && x.id !== t.id && (x.laneSessionId || x.sessionId) === tid && ['running', 'stopping', 'preparing'].includes(x.status))) return true;
      const live = liveAgentForQueue(s, t);
      return Boolean(live && (live.status === 'streaming' || live.status === 'stopping') && live.taskId !== t.id && live.deliveryState !== 'queued');
    }
    /** 排队里的这条能不能「引导」：
        - 原生支持中途 steer 的引擎（Codex / Pi）：走零中断原生引导（native）；
        - 其他 ACP 引擎（Antigravity / Claude / Grok / Kimi / DSH 等）：走通用暂停续做引导（checkpoint），保留已有改动并携带附件继续原任务。 */
    function guideMode(s, t) {
      if (!s || !t || t.workflowId || queueBlocked(t)) return null;
      const isLaneTask = Boolean(queueLaneId(s, t) && queueLaneId(s, t) !== s.id);
      const target = queueTargetSession(s, t);
      if (isLaneTask) {
        if (!laneHasActiveTurn(s, t)) return null;
      } else if (typeof M.sessionStatus !== 'function' || M.sessionStatus(s).key !== 'running') {
        return null;
      }
      const inp = t.input || {};
      const hasBody = !!String(inp.text || '').trim() || (inp.attachments || []).length > 0 || (inp.references || []).length > 0;
      if (inp.command || !hasBody) return null;
      const live = liveAgentForQueue(s, t);
      const engine = t.engine || inp.engine;
      if (!(live && live.status === 'streaming' && !['native_command', 'native_review'].includes(live.kind))) return null;
      if (live.engine && engine && live.engine !== engine) return null;
      if (queuedImageSteerProblem(target || s, t, engine)) return null;
      const supportsNative = !!(M.canSteer && M.canSteer(engine));
      if (supportsNative) {
        if ((inp.skillNames || []).length || (inp.mcpServerNames || []).length) return null;
        return live.turnId ? 'native' : null;
      }
      return 'checkpoint';
    }
    function canGuide(s, t) {
      return !!guideMode(s, t);
    }
    function guideDisabledTip(s, t) {
      const inp = (t && t.input) || {};
      const target = queueTargetSession(s, t);
      const engine = (t && t.engine) || inp.engine || (target && target.engine) || (s && s.engine) || '';
      const live = liveAgentForQueue(s, t);
      const supportsNative = !!(engine && typeof M.canSteer === 'function' && M.canSteer(engine));
      const actionLabel = supportsNative ? '中途引导' : '暂停改向';
      if (t && t.workflowId) return '团队工作流步骤不支持' + actionLabel;
      if (live && live.engine && engine && live.engine !== engine) {
        return '这条消息发给不同智能体，不支持' + actionLabel + '，本轮结束后会自动发送；如需立即处理请点「插队」';
      }
      if (live && ['native_command', 'native_review'].includes(live.kind)) {
        return '原生命令执行期间不支持' + actionLabel + '，本轮结束后会自动发送';
      }
      if (inp.command) {
        return '命令消息不支持' + actionLabel + '，本轮结束后会自动发送';
      }
      if (supportsNative && ((inp.skillNames || []).length || (inp.mcpServerNames || []).length)) {
        return '含技能或 MCP 的消息不支持零中断原生引导，本轮结束后会自动发送；如需立即处理请点「插队」';
      }
      const imgProblem = engine ? queuedImageSteerProblem(s, t, engine) : '';
      if (imgProblem) return imgProblem + '，暂不能' + actionLabel + '；如需立即处理请点「插队」';
      const hasBody = !!String(inp.text || '').trim() || (inp.attachments || []).length > 0 || (inp.references || []).length > 0;
      if (!hasBody) return '这条消息没有文字或附件，无法' + actionLabel;
      return '当前轮次尚未就绪或正在停止，本轮结束后会自动发送；如需立即先处理请点「插队」';
    }
    function renderQueuedAttachments(t) {
      const items = queuedAttachmentsOf(t);
      if (!items.length) return '';
      const named = items.filter((a) => a && a.name);
      if (!named.length) {
        return '<div class="cmp-q-atts"><span class="cmp-q-att">' + MH.icon('paperclip', 'ic-xs') + '<span class="cmp-q-att-name">' + items.length + ' 个附件</span></span></div>';
      }
      const fmtBytes = typeof bytes === 'function' ? bytes : () => '';
      return '<div class="cmp-q-atts">' + named.map((a) => {
        const isImg = isQueuedImageAttachment(a);
        const safeId = /^a_[a-f0-9]{16}$/.test(a.id || '') ? a.id : '';
        const sz = a.bytes ? fmtBytes(a.bytes) : '';
        if (isImg && safeId) {
          return '<button type="button" class="cmp-q-att is-image" data-cmp="queue-preview-image" data-id="' + esc(safeId) + '" data-name="' + esc(a.name) + '" data-tip="' + esc('点击预览图片：' + a.name + (sz ? ' (' + sz + ')' : '')) + '">' +
            '<img class="cmp-q-thumb" src="/api/files/' + esc(safeId) + '" alt="' + esc(a.name) + '">' +
            '<span class="cmp-q-att-name">' + esc(a.name) + '</span>' +
            (sz ? '<span class="cmp-q-att-size">' + esc(sz) + '</span>' : '') +
            '</button>';
        }
        const badge = MH.fileBadge ? MH.fileBadge(a.name, 'cmp-q-ft') : MH.icon(a.isRef ? 'at' : 'file', 'ic-xs');
        const label = a.isRef ? '@' + a.name : a.name;
        const tip = (a.isRef ? '引用项目文件：' + (a.sourcePath || a.name) : '附件：' + a.name) + (sz ? ' (' + sz + ')' : '');
        return '<span class="cmp-q-att' + (a.isRef ? ' is-ref' : '') + '" data-tip="' + esc(tip) + '">' +
          badge + '<span class="cmp-q-att-name">' + esc(label) + '</span>' +
          (sz ? '<span class="cmp-q-att-size">' + esc(sz) + '</span>' : '') +
          '</span>';
      }).join('') + '</div>';
    }
    function composerQueuedSummary(s) {
      if (!s) return { queued: [], hasActiveTurn: false, firstGuide: null, firstGuideMode: null };
      const qState = typeof M.composerQueueState === 'function' ? M.composerQueueState(s) : null;
      const sessionTasks = qState ? qState.sessionTasks : (typeof M.sessionTasks === 'function' ? M.sessionTasks(s.id) : []);
      const queued = qState ? qState.list : (typeof M.queueOf === 'function' ? M.queueOf(s.id)
        : sessionTasks.filter((t) => t && t.status === 'queued' && !t.workflowId));
      const hasActiveTurn = qState ? qState.hasActiveTurn : !!(
        s.busy || s.stopState === 'unconfirmed' || s.stopState === 'stopping'
        || sessionTasks.some((t) => t && ['running', 'stopping', 'preparing'].includes(t.status))
        || (Array.isArray(s.messages) && s.messages.some((m) => m && m.role === 'agent' && (m.status === 'streaming' || m.status === 'stopping')))
      );
      let firstGuide = null, firstGuideMode = null;
      if (hasActiveTurn) {
        for (let i = 0; i < queued.length; i++) {
          const item = queued[i];
          if (!item || qBusy[item.id]) continue;
          const mode = guideMode(s, item);
          if (mode) { firstGuide = item; firstGuideMode = mode; break; }
        }
      }
      return { queued, hasActiveTurn, firstGuide, firstGuideMode };
    }
    /** 普通发送状态只在会话气泡显示。队列供用户主动管理，回执不明时保留核对入口。 */
    function renderQueue() {
      if (!queueEl) return;
      if (!thread || local) {
        if (!queueEl.hidden) { queueEl.hidden = true; queueEl.innerHTML = ''; lastQueueSig = ''; syncTopDockClass(); }
        return;
      }
      const s = getSession();
      const summary = composerQueuedSummary(s);
      const queued = summary.queued;
      const hasActiveTurn = summary.hasActiveTurn;
      if (!queued.length || queuePanelSessionId !== s?.id) queuePanelSessionId = null;
      const list = queuePanelSessionId ? queued : queued.filter(t => t.steerDelivery?.state === 'unknown');
      if (!list.length) {
        if (!queueEl.hidden) { queueEl.hidden = true; queueEl.innerHTML = ''; lastQueueSig = ''; syncTopDockClass(); }
        qEdit = null;
        return;
      }
      const allQueued = typeof M.queuedTasks === 'function' ? M.queuedTasks() : list;
      const allQueuedPos = new Map();
      for (let i = 0; i < allQueued.length; i++) {
        const q = allQueued[i];
        if (q && q.id) allQueuedPos.set(q.id, i);
      }
      const sig = list.map((t) => [
        t.id, t.engine || '', t.model || '', (t.input && t.input.text) || '',
        ((t.input && t.input.attachments) || []).length, ((t.input && t.input.references) || []).length,
        (t.attachmentItems || []).map((a) => a.id + ':' + a.name).join(','),
        JSON.stringify(t.queueReason || null), allQueuedPos.has(t.id) ? allQueuedPos.get(t.id) : -1,
        t.steering ? 1 : 0, (t.steerDelivery && t.steerDelivery.state) || '', t.guideContinuation ? 'g' : '', hasActiveTurn ? 1 : 0, guideMode(s, t) || '', qBusy[t.id] || ''
      ].join(':')).join('|') + '#' + (qEdit || '') + '#' + (queuePanelSessionId || '');
      if (!queueEl.hidden && sig === lastQueueSig) return;
      // 正在内联编辑时不要整块重绘，免得把光标和输入冲掉（只有列表本身变了才重绘）
      const qs = (sel) => (typeof queueEl.querySelector === 'function' ? queueEl.querySelector(sel) : null);
      const editing = qEdit && qs('.cmp-q-edit');
      if (editing && list.some((t) => t.id === qEdit) && lastQueueSig.split('#')[0] === sig.split('#')[0]) return;
      lastQueueSig = sig;
      const firstReason = list.length ? queueReasonText(list[0]) : '';
      const multi = list.length > 1;
      const sp = typeof spaceOf === 'function' ? spaceOf() : null;
      const isGroupQueue = Boolean(s && s.groupLanes && Object.keys(s.groupLanes).length && list.some((t) => t && t.sessionId !== s.id));
      // 队列里有发给不同智能体的消息时才逐条标出发给谁
      const multiEngine = isGroupQueue
        || new Set(list.map((t) => t.engine || (t.input && t.input.engine) || '')).size > 1
        || list.some((t) => (t.engine || (t.input && t.input.engine)) && s && s.engine && (t.engine || t.input.engine) !== s.engine);
      const rows = list.map((t, idx) => {
        const inp = t.input || {};
        const raw = String(inp.text || '').trim();
        const preview = raw ? raw.replace(/\s+/g, ' ').slice(0, 160) : '（仅附件消息）';
        const attsHtml = renderQueuedAttachments(t);
        const engine = t.engine || inp.engine || (s && s.engine) || 'pi';
        const memberId = t.memberId || inp.memberId || null;
        const memberObj = sp && memberId && SP && typeof SP.member === 'function' ? SP.member(sp, memberId) : null;
        const steerUnknown = t.steerDelivery && t.steerDelivery.state === 'unknown';
        const steerSubmitting = (t.steerDelivery && t.steerDelivery.state === 'submitting') || !!t.steering;
        const busy = qBusy[t.id] || (steerSubmitting ? '正在提交引导…' : '');
        const blocked = steerUnknown || steerSubmitting || !!busy;
        const tip = idx === 0 ? queueReasonText(t) : '排在第 ' + (idx + 1) + ' 位，前面的发完后自动发送';
        if (qEdit === t.id && !blocked) {
          const editVal = Object.prototype.hasOwnProperty.call(qDrafts, t.id) ? qDrafts[t.id] : raw;
          return '<div class="cmp-queue-item is-editing" data-queue-task="' + esc(t.id) + '" role="listitem">' +
            '<span class="cmp-q-ic">' + MH.icon('pencil', 'ic-xs') + '</span>' +
            '<textarea class="cmp-q-edit" rows="1" data-task="' + esc(t.id) + '" aria-label="编辑排队消息">' + esc(editVal) + '</textarea>' +
            '<span class="cmp-queue-actions">' +
            '<button type="button" class="cmp-queue-btn" data-cmp="queue-edit-cancel" data-task="' + esc(t.id) + '">取消</button>' +
            '<button type="button" class="cmp-queue-btn is-primary" data-cmp="queue-edit-save" data-task="' + esc(t.id) + '">保存</button>' +
            '</span></div>';
        }
        let actionsHtml = '';
        if (steerUnknown) {
          actionsHtml = '<span class="cmp-q-busy">引导结果待核对</span>' +
            '<span class="cmp-queue-actions"><button type="button" class="cmp-queue-btn" data-cmp="queue-check" data-task="' + esc(t.id) + '">核对引导结果</button></span>';
        } else if (busy) {
          actionsHtml = '<span class="cmp-q-busy"><span class="spinner"></span>' + esc(busy) + '</span>';
        } else {
          const gMode = guideMode(s, t);
          const guideBtnHtml = gMode
            ? '<button type="button" class="cmp-queue-btn is-guide" data-cmp="queue-guide" data-guide-mode="' + esc(gMode) + '" data-task="' + esc(t.id) + '" data-tip="' + esc(gMode === 'native' ? '直接补充到当前执行中的回合' : '暂停当前步骤，立即带着这条补充与附件继续') + '" aria-label="立即补充">' + MH.icon('corner-down-right', 'ic-xs') + '<span>立即补充</span></button>'
            : '';
          actionsHtml = '<span class="cmp-queue-actions">' +
            guideBtnHtml +
            '<button type="button" class="cmp-q-icon is-danger" data-cmp="queue-cancel" data-task="' + esc(t.id) + '" data-tip="删除这条排队消息" aria-label="删除这条排队消息">' + MH.icon('trash', 'ic-xs') + '</button>' +
            '<button type="button" class="cmp-q-icon" data-cmp="queue-more" data-task="' + esc(t.id) + '" data-tip="撤回到输入框 / 排序 / 查看任务" aria-label="更多操作" aria-haspopup="menu">' + MH.icon('more', 'ic-xs') + '</button>' +
            '</span>';
        }
        const targetChip = memberObj
          ? '<span class="cmp-queue-target" title="' + esc('发给 ' + memberObj.name + '（' + MH.engineName(engine) + '）') + '">' +
            '<span class="cmp-queue-target-dot" style="background:' + esc(memberObj.color || 'var(--accent)') + '" aria-hidden="true"></span>' +
            '<span class="cmp-queue-target-name">' + esc(memberObj.name) + '</span></span>'
          : (multiEngine
            ? '<span class="cmp-queue-target" title="' + esc('发给 ' + MH.engineName(engine)) + '">' +
              MH.tile(engine, 12) + '<span class="cmp-queue-target-name">' + esc(MH.engineName(engine)) + '</span></span>'
            : '');
        const topRow = (multi ? '<span class="cmp-q-grip" aria-hidden="true">' + MH.icon('grip', 'ic-xs') + '</span>' : '') +
          '<span class="cmp-q-ic" aria-hidden="true">' + MH.icon('corner-down-right', 'ic-xs') + '</span>' +
          '<span class="cmp-queue-text" title="' + esc(raw || preview) + '">' + esc(preview) + '</span>' +
          targetChip +
          actionsHtml;
        return '<div class="cmp-queue-item' + (blocked ? ' is-busy' : '') + (attsHtml ? ' has-atts' : '') + '" data-queue-task="' + esc(t.id) + '" role="listitem"' + (multi && !blocked ? ' draggable="true"' : '') + ' data-tip="' + esc(tip) + '">' +
          (attsHtml ? '<div class="cmp-q-top">' + topRow + '</div>' + attsHtml : topRow) + '</div>';
      }).join('');
      const title = queuePanelSessionId ? '待处理消息' : '待核对消息';
      const previousScroll = qs('.cmp-queue-list')?.scrollTop || 0;
      queueEl.innerHTML =
        '<div class="cmp-queue-head"><span class="cmp-queue-title">' + MH.icon('clock', 'ic-xs') + '<span>' + title + '</span><span class="cmp-queue-count">' + list.length + '</span></span><span class="cmp-queue-reason">' + esc(firstReason) + '</span>' +
        (queuePanelSessionId ? '<button type="button" class="cmp-q-icon" data-cmp="queue-hide" aria-label="收起待处理消息">' + MH.icon('x', 'ic-xs') + '</button>' : '') + '</div>' +
        '<div class="cmp-queue-list" role="list" aria-label="' + title + '">' + rows + '</div>';
      queueEl.hidden = false;
      syncTopDockClass();
      const queueList = qs('.cmp-queue-list');
      if (queueList) queueList.scrollTop = previousScroll;
      const ed = qs('.cmp-q-edit');
      if (ed && ed.style) {
        ed.style.height = 'auto';
        ed.style.height = Math.min(120, ed.scrollHeight || 32) + 'px';
        if (typeof document !== 'undefined' && document.activeElement !== ed && typeof ed.focus === 'function') {
          ed.focus();
          if (typeof ed.setSelectionRange === 'function') ed.setSelectionRange(ed.value.length, ed.value.length);
        }
      }
    }
    let qEdit = null;
    const qBusy = {}, qDrafts = {}, qSaving = {};
    const setBusy = (id, label) => {
      if (label) {
        qBusy[id] = label;
        const row = queueEl?.querySelector?.('[data-queue-task="' + CSS.escape(id) + '"]');
        const actions = row?.querySelector('.cmp-queue-actions');
        if (actions) {
          row.classList.add('is-busy'); row.draggable = false;
          actions.innerHTML = '<span class="cmp-q-busy" role="status"><span class="spinner"></span>' + esc(label) + '</span>';
          lastQueueSig = '';
          return;
        }
      } else delete qBusy[id];
      renderQueue();
    };
    /** 引导：
        - native（Codex / Pi）：不中断当前轮，直接走原生 steer 注入；
        - checkpoint（Antigravity / Claude / Grok / Kimi / DSH 等 ACP）：暂停当前步骤并保留已完成改动，立即带着引导与附件续做原任务 */
    async function guideQueued(id) {
      if (!id || qBusy[id]) return;
      const task = M.task(id), session = getSession();
      const mode = guideMode(session, task);
      if (!mode) return;
      if (mode === 'checkpoint') {
        setBusy(id, '正在暂停并带着补充续做…');
        try {
          await M.guideQueued(id);
        } catch (err) {
          MH.toast(err?.message || '暂停改向尚未确认，请查看任务状态', { icon: 'info' });
        } finally { setBusy(id, ''); }
        return;
      }
      const liveMsg = liveAgentForQueue(session, task);
      const expectedTurnId = liveMsg && liveMsg.turnId;
      if (!expectedTurnId) return;
      setBusy(id, '正在提交引导…');
      try {
        const result = await M.steerQueued(id, expectedTurnId);
        const state = result?.task?.steerDelivery?.state;
        if (state === 'unknown') MH.toast('引导结果待核对，不会重复发送', { icon: 'info' });
      } catch (err) {
        const current = M.task(id);
        const sshErrMsg = typeof formatSshError === 'function' ? formatSshError(err) : null;
        const pluginErrMsg = typeof formatPluginCommandError === 'function' ? formatPluginCommandError(err) : null;
        if (err?.deliveryState === 'accepted' || err?.nativeAccepted === true || current?.steerDelivery?.state === 'accepted') {
          MH.toast('引导已由引擎受理，本地状态待存储恢复后同步（不会重复发送）', { icon: 'corner-down-right' });
        } else if (sshErrMsg) {
          MH.sshUi?.invalidateHosts?.();
          setError(sshErrMsg);
          MH.toast(sshErrMsg, { icon: 'info' });
        } else if (pluginErrMsg) {
          commandCatalog = null;
          if (typeof loadCommandDirectory === 'function') void loadCommandDirectory(true);
          setError(pluginErrMsg);
          MH.toast(pluginErrMsg, { icon: 'info' });
        } else {
          MH.toast(queueBlocked(current) ? '引导结果待核对，不会自动派发或重复发送' : (err?.message || '现在不能引导') + '，已保留排队', { icon: 'info' });
        }
      } finally { setBusy(id, ''); }
    }
    async function checkQueuedGuide(id) {
      if (qBusy[id]) return;
      setBusy(id, '正在查询回执…');
      try {
        await M.refreshTasks();
        const task = M.task(id);
        if (task?.steerDelivery?.state === 'unknown' && task.steerDelivery.requestId) {
          openSteerResolution(task.steerDelivery, task.sessionId, id); return;
        }
        MH.toast(task?.steerDelivery?.state === 'accepted' ? '引导已受理，等待智能体处理' : queueBlocked(task)
          ? '仍未取得确定回执。请核对当前轮次的消息；不会自动重发，查询也不会解除保护'
          : '已刷新引导回执，请查看队列与当前轮次', { icon: 'info' });
      } catch (err) { setError(err.message || '查询引导回执失败'); }
      finally { setBusy(id, ''); }
    }
    function openSteerResolution(receipt, sessionId, taskId) {
      const requestId = receipt.requestId;
      MH.modal({
        title: '核对引导结果', width: 540,
        desc: '先查看原轮次的消息和执行记录，再选择实际送达情况。系统无法替你确认未知回执。',
        body: '<div class="field"><span class="field-label">核对标识</span><div class="st-foot">请求 <code>' + esc(requestId) + '</code> · 目标轮次 <code>' + esc(receipt.expectedTurnId || '未知') + '</code></div></div>' +
          '<div class="field"><span class="field-label">实际送达情况</span>' +
          '<label class="glist" style="display:flex;align-items:flex-start;gap:8px;padding:6px 0"><input type="radio" name="steer-resolution" value="accepted"><span>已核对受理' + (taskId ? '，从队列移除这条消息，避免重复发送' : '，保留原轮次送达记录') + '</span></label>' +
          '<label class="glist" style="display:flex;align-items:flex-start;gap:8px;padding:6px 0"><input type="radio" name="steer-resolution" value="not-delivered"><span>已核对未送达' + (taskId ? '，恢复排队，可用槽位出现后会自动发送' : '，解除保护，草稿仍保留') + '</span></label></div>' +
          '<label class="glist" style="display:flex;align-items:center;gap:8px;margin-top:8px"><input type="checkbox" data-steer-confirmed><span>我已核对原轮次，确认所选送达情况</span></label>' +
          '<p class="field-error" role="alert" data-steer-error hidden></p>',
        foot: '<button type="button" class="btn btn-ghost" data-close>暂不处理</button><button type="button" class="btn btn-primary" data-steer-resolve disabled>按核对结果处理</button>',
        onMount: (box, close) => {
          const button = box.querySelector('[data-steer-resolve]'), checked = box.querySelector('[data-steer-confirmed]'), errNode = box.querySelector('[data-steer-error]');
          let sending = false;
          const selection = () => box.querySelector('input[name="steer-resolution"]:checked');
          const syncState = () => {
            if (button) button.disabled = sending || !(checked && checked.checked) || !selection();
          };
          const submitResolve = async () => {
            const selected = selection();
            if (sending || !(checked && checked.checked) || !selected) return;
            sending = true; syncState();
            if (errNode) { errNode.textContent = ''; errNode.hidden = true; }
            try {
              const body = { requestId, resolution: selected.value, confirmedByUser: true, ...(!taskId && receipt.memberId ? { memberId: receipt.memberId } : {}) };
              if (taskId) await M.resolveQueuedSteer(taskId, body); else await M.resolveSteerDelivery(sessionId, body);
              close(); renderHistoryNotice(); lastQueueSig = ''; renderQueue();
              MH.toast('已按你的核对结果处理引导回执');
            } catch (err) {
              if (errNode) { errNode.textContent = err.message || '核对结果未能保存，请刷新回执后重试'; errNode.hidden = false; }
            } finally { sending = false; if (box.isConnected) syncState(); }
          };
          box.addEventListener('change', () => {
            if (errNode && errNode.textContent) { errNode.textContent = ''; errNode.hidden = true; }
            syncState();
          });
          if (typeof box.addEventListener === 'function') {
            box.addEventListener('keydown', (ev) => {
              if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter' && button && !button.disabled) {
                ev.preventDefault();
                submitResolve();
              }
            });
          }
          button.addEventListener('click', submitResolve);
        }
      });
    }
    async function checkSessionSteer() {
      const session = getSession();
      if (!session) return;
      try {
        const memberId = st.memberId || null;
        const fresh = await M.checkSteerDelivery(session.id, memberId);
        const receipt = M.steerReceiptFor ? M.steerReceiptFor(fresh, memberId) : fresh?.steerDelivery;
        if (receipt?.state === 'unknown') {
          await M.refreshTasks();
          const queued = M.sessionTasks(session.id).find(task => task.steerDelivery?.requestId === receipt.requestId && task.steerDelivery.state === 'unknown');
          openSteerResolution(receipt, session.id, queued?.id || null);
        }
        else MH.toast(receipt?.state === 'submitting' ? '仍在等待引导受理回执，暂不能人工解除保护' : '已刷新引导回执，请查看当前轮次');
      } catch (err) { setError(err.message || '查询引导回执失败'); }
    }
    async function prioritizeQueued(id) {
      const task = M.task(id);
      if (!task || qBusy[id] || queueBlocked(task)) return;
      setBusy(id, '正在设置优先…');
      try {
        await M.prioritizeQueued(id, { moveToTop: false });
        MH.toast('已设为跨对话优先派发，本对话顺序不变，可派发时优先');
      } catch (err) { setError(err.message || '设置优先派发失败'); }
      finally { setBusy(id, ''); }
    }
    /** 插队：把这条消息提到队首，并立即中止当前正在运行的轮次让它马上先处理 */
    async function preemptQueued(id) {
      if (!id || qBusy[id]) return;
      const task = M.task(id);
      if (!task || queueBlocked(task)) return;
      setBusy(id, '正在插队…');
      try {
        const result = await M.preemptQueued(id);
        MH.toast(result.stopped ? '已插队，待当前轮次结束后处理' : '已移到队首并优先处理', { icon: 'zap' });
      } catch (err) { setError(err?.message || '插队失败'); }
      finally { setBusy(id, ''); }
    }
    function applyRecalledDraft(data) {
      if (!thread || data.sessionId !== opts.sessionId || !el.isConnected) return;
      data.handled = true;
      if (data.stashed) {
        st.recallRecovery = null;
        if (st.recallError) setError('');
        renderQueue();
        return;
      }
      const current = rememberDraft();
      const key = data.sessionId + '\n' + data.taskId;
      const next = appliedRecalls.has(key) ? current : recalledDraftState(current, data.draft);
      localDrafts.set(data.sessionId, next); appliedRecalls.add(key);
      if (appliedRecalls.size > 256) appliedRecalls.delete(appliedRecalls.values().next().value);
      st.files = next.files; st.refs = next.refs; st.skillNames = next.skillNames; st.mcpServerNames = next.mcpServerNames;
      st.sshHosts = Array.isArray(next.sshHosts) ? next.sshHosts.slice() : [];
      if (next.collaborationMode === 'plan' || next.collaborationMode === 'default') st.collaborationMode = next.collaborationMode;
      st.literalBody = next.literalBody === true;
      if (typeof unmarkSubmittedAttachments === 'function') {
        unmarkSubmittedAttachments(data.sessionId, (next.files || []).map(f => f && f.id).concat((next.refs || []).map(r => r && r.id)).filter(Boolean));
      }
      st.recallRecovery = null;
      if (st.recallError) setError('');
      if (typeof persistChoice === 'function') persistChoice();
      setText(next.text); renderFiles(); renderBar();
      if (typeof hydratePendingSshHosts === 'function' && st.sshHosts.some(h => h && h._pendingCatalog)) {
        void hydratePendingSshHosts();
      }
    }
    /** 撤回到输入框：原子恢复原附件/引用和文字；新视图只处理自己的会话。 */
    async function recallQueued(id) {
      const owner = getSession(), prior = owner && pendingRecalls.get(owner.id);
      const t = (id && typeof M.task === 'function' ? M.task(id) : null) || (prior?.taskId === id ? prior.task : null);
      const retryingOwner = prior?.taskId === id && prior?.sessionId === owner?.id && prior?.task?.sessionId === t?.sessionId;
      const ownsTask = Boolean(owner && t && (retryingOwner || t.sessionId === owner.id || (typeof M.queueScopeIds === 'function' && M.queueScopeIds(owner.id).has(t.sessionId))));
      if (!owner || !t || !ownsTask || qBusy[id] || queueBlocked(t) || prior?.state === 'pending') return;
      if (prior && prior.taskId !== id) { setError('请先恢复上一条撤回内容，再撤回其他排队消息'); return; }
      if (st.sending) { setError('请等当前发送完成后再撤回排队消息'); return; }
      const captured = rememberDraft(), record = { taskId: id, sessionId: owner.id, state: 'pending', draft: captured ? { ...captured } : captured, task: t };
      pendingRecalls.set(owner.id, record);
      st.recallRecovery = record;
      setBusy(id, '正在撤回…');
      if (st.recallError) setError('正在核对撤回内容…', { recall: true });
      try {
        await (draftWrites.get(owner.id) || Promise.resolve());
        const latest = localDrafts.get(owner.id) || captured;
        const sentDraftText = String(latest?.text || '');
        const files = latest.files || [], refs = latest.refs || [];
        const pending = files.filter(file => !file.id);
        const response = await MH.api.post('/api/tasks/' + enc(id) + '/recall', {
          sessionId: owner.id, draftText: sentDraftText,
          draftAttachmentIds: Array.from(new Set(files.concat(refs).map(file => file.id).filter(Boolean))),
          pendingFileCount: pending.length, pendingFileBytes: pending.reduce((sum, file) => sum + (file.size || 0), 0)
        }, { timeoutMs: 30000 });
        const restored = readRecalledDraft(response, id, owner.id, t.sessionId);
        pendingRecalls.delete(owner.id);
        const current = (el.isConnected && thread && owner.id === opts.sessionId ? rememberDraft({ deferSave: true, textOnly: true }) : null) || localDrafts.get(owner.id) || captured;
        if (restored.addressed && String(current?.text || '') !== sentDraftText &&
            !MH.groupAddress.canAppend(SP.byId(owner.spaceId), current.text, restored.text, restored.addressedMemberId)) {
          // Typing continued while the server acknowledged the withdrawal.
          const key = owner.id + '\n' + id;
          let saved = null;
          if (!appliedRecalls.has(key)) {
            saved = retainStashedDraft({ ...recalledDraftState({}, restored), sessionId: owner.id, spaceId: owner.spaceId, project: owner.project });
            appliedRecalls.add(key);
            if (appliedRecalls.size > 256) appliedRecalls.delete(appliedRecalls.values().next().value);
          }
          MH.emit('compose:queued-recalled', { sessionId: owner.id, taskId: id, draft: restored, stashed: true, handled: true });
          st.recallRecovery = null;
          if (st.recallError) setError('');
          await persistDraft(owner.id, current);
          renderQueue();
          if (typeof M.refreshTasks === 'function') Promise.resolve(M.refreshTasks()).catch(() => MH.toast('已撤回，队列列表刷新失败，可稍后刷新', { icon: 'info' }));
          MH.toast('已撤回，点名消息与新输入分开保留', saved ? { icon: 'info', action: { label: '查看原稿', run: () => showFailedSubmission(saved) } } : { icon: 'info' });
          return;
        }
        const data = { sessionId: owner.id, taskId: id, draft: restored, handled: false };
        MH.emit('compose:queued-recalled', data);
        if (!data.handled) {
          const key = owner.id + '\n' + id, current = localDrafts.get(owner.id) || captured;
          const next = appliedRecalls.has(key) ? current : recalledDraftState(current, restored);
          appliedRecalls.add(key);
          localDrafts.set(owner.id, next); await persistDraft(owner.id, next);
        }
        st.recallRecovery = null;
        renderQueue();
        if (typeof M.refreshTasks === 'function') Promise.resolve(M.refreshTasks()).catch(() => MH.toast('草稿已恢复，队列列表刷新失败，可稍后刷新', { icon: 'info' }));
        MH.toast('已撤回到输入框，附件和引用已保留');
      } catch (err) {
        const definite = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 && err.status !== 408;
        const staleDraftConflict = err?.status === 409 && /已在其他窗口提交|刷新草稿/.test(err?.message || '');
        if (definite) { pendingRecalls.delete(owner.id); st.recallRecovery = null; persistDraft(owner.id, localDrafts.get(owner.id) || captured); }
        else { record.state = 'unknown'; pendingRecalls.set(owner.id, record); }
        if (staleDraftConflict) {
          const syncFresh = typeof M.loadSession === 'function' ? M.loadSession(owner.id, { force: true }) : (typeof M.refreshSessions === 'function' ? M.refreshSessions() : null);
          Promise.resolve(syncFresh).then(() => {
            if (!el.isConnected || !thread || opts.sessionId !== owner.id) return;
            const live = getSession();
            if (!live) return;
            const liveIds = new Set((live.draftAttachments || []).map(a => a && a.id).filter(Boolean));
            const prunedFiles = st.files.filter(f => !f.id || liveIds.has(f.id));
            const prunedRefs = st.refs.filter(r => !r.id || liveIds.has(r.id));
            if (prunedFiles.length !== st.files.length || prunedRefs.length !== st.refs.length) {
              st.files = prunedFiles; st.refs = prunedRefs;
              rememberDraft(); renderFiles(); renderBar();
            }
          }).catch(() => {});
        }
        const message = staleDraftConflict
          ? '草稿附件已在其他窗口提交，已保留排队并自动刷新草稿；请核对后重新撤回'
          : err?.code === 'LOCAL_REQUEST_TIMEOUT' ? '撤回请求超时，当前输入已保留，可重新核对' : err.message || '撤回结果尚未恢复，请重试恢复';
        MH.emit('compose:queued-recall-error', { sessionId: owner.id, record: definite ? null : record, message });
        if (el.isConnected) setError(message, { recall: !definite });
      } finally { setBusy(id, ''); }
    }
    async function saveQueuedEdit(id) {
      const ed = queueEl && queueEl.querySelector('.cmp-q-edit[data-task="' + CSS.escape(id || '') + '"]');
      const t = id && typeof M.task === 'function' ? M.task(id) : null;
      if (!ed || !t) { qEdit = null; renderQueue(); return; }
      if (qSaving[id] || queueBlocked(t)) return;
      qDrafts[id] = ed.value;
      const text = ed.value.trim();
      if (text === String((t.input && t.input.text) || '').trim()) { qEdit = null; lastQueueSig = ''; renderQueue(); input.focus(); return; }
      ed.disabled = true; qSaving[id] = true;
      try {
        await M.editQueued(id, { text });
        delete qDrafts[id]; qEdit = null; lastQueueSig = ''; renderQueue(); input.focus();
      } catch (err) {
        ed.disabled = false;
        setError(err.message || '修改失败');
      } finally { delete qSaving[id]; lastQueueSig = ''; renderQueue(); }
    }
    function queueMenu(b) {
      const id = b.dataset.task;
      const s = getSession();
      function currentItems() {
        const current = getSession();
        const t = M.task(id);
        if (!current || current.id !== s?.id || !t || qBusy[id] || queueBlocked(t) || t.status !== 'queued') return null;
        const list = M.queueOf ? M.queueOf(current.id) : [];
        const i = list.findIndex((x) => x.id === id);
        const items = [
          { id: 'recall', title: '撤回到输入框', icon: MH.icon('undo'), desc: '取消排队，保留文字、附件和引用以便修改' },
        ];
        const active = laneHasActiveTurn(current, t);
        if (active) {
          const mode = guideMode(current, t);
          const native = mode === 'native' || !mode && M.canSteer?.(t.engine || t.input?.engine);
          items.push({ id: 'guide', title: native ? '引导' : '暂停改向', icon: MH.icon('corner-down-right'),
            disabled: !mode, desc: !mode ? guideDisabledTip(current, t) : native ? '补充到当前执行中的回合' : '暂停当前步骤，带上这条消息和附件继续' });
        }
        if (!t.workflowId && (active || i > 0)) items.push({ id: 'preempt', title: '插队', icon: MH.icon('zap'),
          desc: active ? '中断当前执行，优先处理这条消息' : '移到队首并优先处理' });
        if (list.length > 1) {
          items.push({ type: 'sep' });
          items.push({ id: 'top', title: '移到最前', desc: '只调整本对话后续消息顺序', icon: MH.icon('arrow-up'), disabled: i <= 0 });
          items.push({ id: 'bottom', title: '移到最后', desc: '只调整本对话后续消息顺序', icon: MH.icon('arrow-down'), disabled: i < 0 || i === list.length - 1 });
        }
        if (MH.panel && s) { items.push({ type: 'sep' }); items.push({ id: 'panel', title: '在右栏查看全部任务', icon: MH.icon('panel-right') }); }
        return items;
      }
      let anchor = b, element, frame = 0;
      const disposers = [];
      const items = currentItems();
      if (!items) return;
      let signature = JSON.stringify(items);
      function refresh() {
        frame = 0;
        if (MH.menu.anchor() !== anchor) return;
        const next = currentItems(), button = queueEl.querySelector('[data-cmp="queue-more"][data-task="' + CSS.escape(id) + '"]');
        if (!next || !button) { MH.menu.close(true); return; }
        const sig = JSON.stringify(next);
        if (sig === signature && button === anchor) return;
        if (MH.menu.update(next, { anchor: button, expectedAnchor: anchor, expectedElement: element })) { anchor = button; signature = sig; }
      }
      MH.menu.open(b, {
        items, onOpen: el => { element = el; },
        onClose: () => { if (frame) cancelAnimationFrame(frame); disposers.forEach(off => off()); },
        width: 230, side: 'top', align: 'end', label: '排队消息操作', onSelect: (it) => {
          if (!it || it.type) return;
          if (it.id === 'recall') recallQueued(id);
          else if (it.id === 'guide' && !it.disabled) guideQueued(id);
          else if (it.id === 'preempt') preemptQueued(id);
          else if (it.id === 'panel') MH.panel.open(s.id, 'plan');
          else if (it.id === 'top' || it.id === 'bottom') {
            const ids = M.queueOf(s.id).map(x => x.id).filter(x => x !== id);
            if (it.id === 'top') ids.unshift(id); else ids.push(id);
            moveQueue(s.id, ids);
          }
        }
      });
      if (MH.on && MH.menu.update) for (const event of ['session', 'tasks']) {
        disposers.push(MH.on(event, () => { if (!frame) frame = requestAnimationFrame(refresh); }));
      }
    }
    async function moveQueue(sid, ids) {
      try { await M.reorderQueue(sid, ids); lastQueueSig = ''; renderQueue(); }
      catch (err) { setError(err.message || '调整顺序失败'); lastQueueSig = ''; renderQueue(); }
    }
    // 拖动排序（有两条以上时出现把手）；内联编辑框：Enter 保存、Shift+Enter 换行、Esc 取消
    if (queueEl && typeof queueEl.addEventListener === 'function') {
      let dragId = null;
      queueEl.addEventListener('dragstart', (e) => {
        const row = e.target.closest && e.target.closest('.cmp-queue-item[draggable="true"]');
        if (!row) return;
        dragId = row.dataset.queueTask; row.classList.add('is-dragging');
        try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragId); } catch (_) {}
      });
      queueEl.addEventListener('dragover', (e) => {
        if (!dragId) return;
        const row = e.target.closest && e.target.closest('.cmp-queue-item');
        if (!row || row.dataset.queueTask === dragId) return;
        e.preventDefault();
        const r = row.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
        queueEl.querySelectorAll('.is-drop-before, .is-drop-after').forEach((x) => x.classList.remove('is-drop-before', 'is-drop-after'));
        row.classList.add(after ? 'is-drop-after' : 'is-drop-before');
      });
      const endDrag = () => { dragId = null; queueEl.querySelectorAll('.is-dragging, .is-drop-before, .is-drop-after').forEach((x) => x.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after')); };
      queueEl.addEventListener('drop', (e) => {
        if (!dragId) return;
        e.preventDefault();
        const row = e.target.closest && e.target.closest('.cmp-queue-item');
        const s = getSession();
        if (row && s && row.dataset.queueTask !== dragId) {
          const ids = Array.from(queueEl.querySelectorAll('.cmp-queue-item')).map((x) => x.dataset.queueTask).filter((x) => x !== dragId);
          let at = ids.indexOf(row.dataset.queueTask);
          if (row.classList.contains('is-drop-after')) at++;
          ids.splice(at, 0, dragId);
          endDrag();
          moveQueue(s.id, ids);
          return;
        }
        endDrag();
      });
      queueEl.addEventListener('dragend', endDrag);
      queueEl.addEventListener('keydown', (e) => {
        const ed = e.target.closest && e.target.closest('.cmp-q-edit');
        if (!ed) return;
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); saveQueuedEdit(ed.dataset.task); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); qEdit = null; lastQueueSig = ''; renderQueue(); input.focus(); }
      });
      queueEl.addEventListener('input', (e) => {
        const ed = e.target.closest && e.target.closest('.cmp-q-edit');
        if (ed) { qDrafts[ed.dataset.task] = ed.value; ed.style.height = 'auto'; ed.style.height = Math.min(120, ed.scrollHeight) + 'px'; }
      });
    }

    function renderAll(optsRender) {
      if (!(optsRender && optsRender.deferCatalogs)) warmComposerCatalogs();
      input.disabled = historyCannotResume();
      renderHistoryNotice();
      renderCtx();
      renderQueue();
      renderBar();
      renderFiles();
      renderFoot();
      if (typeof syncSlashVisual === 'function') syncSlashVisual();
      input.placeholder = placeholder();
      lastBusy = thread && sessionBusy();
    }
    function renderActivity() {
      input.disabled = historyCannotResume();
      renderHistoryNotice();
      renderQueue();
      if (MH.contextMeter && contextMeter) contextMeter.update();
      const next = placeholder();
      const busy = (thread && sessionBusy()) || !!(local && local.busy && local.busy());
      if (input.placeholder === next && lastBusy === busy) return;
      input.placeholder = next;
      lastBusy = busy;
      renderBar();
    }

    function renderHistoryNotice() {
      const session = getSession();
      const text = M.nativeHistoryNotice(session, st.target.kind === 'agent' ? st.target.id : null);
      const receipt = M.steerReceiptFor ? M.steerReceiptFor(session, st.memberId) : session?.steerDelivery;
      let html = (text ? '<span>' + esc(text) + '</span>' : '') + (receipt?.state === 'unknown'
        ? '<span>引导结果待核对，暂不能发送新消息</span><button type="button" class="cmp-queue-btn" data-cmp="steer-check">核对引导结果</button>' : '');
      const activeRestoredKey = (st._restoredRecoveryKey && !st.sending && hasComposerContent(st, input.value))
        ? st._restoredRecoveryKey : null;
      const recoveries = [...failedSubmissions.entries()].reverse().filter(([k, entry]) => {
        if (activeRestoredKey && k === activeRestoredKey) return false;
        if (thread) return entry.submitted.sessionId && entry.submitted.sessionId === opts.sessionId;
        return true;
      });
      const matchingRecoveries = !thread
        ? recoveries.filter(([, entry]) => entry.submitted.spaceId === (spaceOf()?.id || null))
        : recoveries;
      const shownRecoveries = matchingRecoveries.length ? matchingRecoveries : recoveries;
      const recovery = shownRecoveries[0];
      if (shownRecoveries.length === 1) {
        const isStashed = recovery[1] && recovery[1].kind === 'stashed-draft';
        html += '<span>' + (isStashed ? '有一份恢复前暂存的原草稿可还原' : '有一份提交失败的原稿可恢复') + '</span><button type="button" class="cmp-queue-btn" data-cmp="submission-recover" data-recovery="' + esc(recovery[0]) + '">' + (isStashed ? '查看暂存草稿' : '查看未提交草稿') + '</button>';
      } else if (shownRecoveries.length > 1) {
        html += '<span>有 ' + shownRecoveries.length + ' 份未提交或暂存草稿可恢复</span>' + shownRecoveries.map(([k, entry], idx) =>
          '<button type="button" class="cmp-queue-btn" data-cmp="submission-recover" data-recovery="' + esc(k) + '">' + (entry.kind === 'stashed-draft' ? '暂存草稿 ' : '查看原稿 ') + (idx + 1) + (entry.submitted.rawText ? '（' + esc(entry.submitted.rawText.slice(0, 12)) + '）' : '') + '</button>'
        ).join('');
      }
      const hasStashedDraft = Boolean(st._stashedDraftBeforeRecovery && !st._restoredRecoveryKey && !st.sending);
      if (hasStashedDraft) {
        html += '<span>恢复原稿前暂存的原草稿已保留</span>'
          + '<button type="button" class="cmp-queue-btn" data-cmp="stashed-draft-restore">还原暂存草稿</button>'
          + '<button type="button" class="cmp-queue-btn" data-cmp="stashed-draft-discard">放弃暂存草稿</button>';
      }
      if (historyEl._lastHtml !== html) { historyEl.innerHTML = html; historyEl._lastHtml = html; }
      const hideHistory = !text && receipt?.state !== 'unknown' && !recovery && !hasStashedDraft;
      if (historyEl.hidden !== hideHistory) historyEl.hidden = hideHistory;
    }

    function setError(msg, extra) {
      st.error = msg || '';
      st.projectError = !!st.error && extra?.projectError === true;
      st.catalogError = !!st.error && extra?.catalog === true;
      st.recallError = !!st.error && extra?.recall === true;
      st.refusalRetryKey = st.error && extra && extra.refusalRetryKey ? extra.refusalRetryKey : null;
      st.cleanupRetry = st.error && extra && extra.cleanupRetry ? extra.cleanupRetry : null;
      st.permRecovery = st.error && extra && extra.permRecovery ? extra.permRecovery : null;
      if (!st.error) st.permAlert = false;
      if (!st.cleanupRetry) st._cleanupBusy = false;
      errEl.hidden = !st.error;
      const ic = (name, cls) => (typeof MH.icon === 'function' ? MH.icon(name, cls) : '');
      errEl.innerHTML = st.error ? ic('alert-circle', 'ic-sm') + '<span>' + esc(st.error) + '</span>' +
        (st.permRecovery
          ? (st.permRecovery.targetMode === 'full'
            ? '<button class="btn btn-secondary btn-sm cmp-error-act" type="button" data-cmp="perm-switch-resend">切换为「完全访问」并重发</button>'
            : '<button class="btn btn-secondary btn-sm cmp-error-act" type="button" data-cmp="perm-open-menu">选择受支持权限</button>')
          : '') +
        (st.cleanupRetry ? '<button class="btn btn-secondary btn-sm cmp-error-act" type="button" data-cmp="retry-discovery-cleanup"' + (st._cleanupBusy ? ' disabled' : '') + '>' + (st._cleanupBusy ? '<span class="spinner"></span>正在清理…' : '重试清理') + '</button>' : '') +
        (st.refusalRetryKey ? '<button class="link-btn" type="button" data-cmp="retry-rejected-model">仍然重试</button>' : '') +
        (st.recallError && st.recallRecovery ? '<button class="link-btn" type="button" data-cmp="queue-recall-retry" data-task="' + esc(st.recallRecovery.taskId) + '"' + (st.recallRecovery.state === 'pending' ? ' disabled' : '') + '>' + (st.recallRecovery.state === 'pending' ? '正在恢复…' : '重试恢复撤回内容') + '</button>' : '') +
        (st.receiptSessionId ? '<button class="link-btn" type="button" data-cmp="submit-receipt">查看原任务</button>' : '') +
        '<button class="icon-btn icon-btn-xs" type="button" data-cmp="unerror" aria-label="关闭提示">' + ic('x') + '</button>' : '';
    }
    async function retryDiscoveryCleanup() {
      const info = st.cleanupRetry;
      if (!info || st._cleanupBusy) return;
      const endpoint = (typeof info.endpoint === 'string' && info.endpoint.startsWith('/api/'))
        ? info.endpoint : '/api/runtimes/cleanup-temporary';
      const body = info.engineId ? { engine: info.engineId } : {};
      st._cleanupBusy = true;
      setError(st.error, { cleanupRetry: info });
      try {
        const res = await MH.api.post(endpoint, body);
        st._cleanupBusy = false;
        if (!el.isConnected) return;
        if (res && res.cleaned === false) {
          setError(res.error || '临时运行环境仍未释放，请稍后重试', { cleanupRetry: info });
          return;
        }
        setError('');
        if (typeof MH.toast === 'function') MH.toast('临时运行环境已清理，可继续发送', { icon: 'check-circle' });
        if (input && !input.disabled && typeof input.focus === 'function') input.focus();
      } catch (err) {
        st._cleanupBusy = false;
        if (!el.isConnected) return;
        const nextInfo = {
          engineId: err?.body?.engineId || err?.engineId || info.engineId || null,
          endpoint: err?.body?.cleanupEndpoint || err?.cleanupEndpoint || endpoint
        };
        setError(err?.message || '清理临时运行环境失败，请重试', { cleanupRetry: nextInfo });
      }
    }

    /* ---------- 文本框与斜杠命令视觉区分 ---------- */
    let isComposing = false, growRaf = 0, lastGrowVal = '', baseSingleH = 0, lastSlashKey = '';
    let lastSlashRaw = '', lastSlashTailStart = 0, lastSlashTailTone = '', lastSlashCtxKey = '';
    // Let the browser size the textarea during edits, including IME replacements
    // in the middle of a long draft. Older WebViews keep the measured fallback.
    const nativeGrow = window.CSS?.supports?.('field-sizing', 'content');
    if (nativeGrow) {
      input.style.fieldSizing = 'content';
      input.style.maxHeight = thread ? '32vh' : '40vh';
      input.style.overflowY = 'auto';
    }
    function noteTyping(ms) {
      if (typeof MH.markTyping === 'function') MH.markTyping(ms);
      engageTypingDomShield();
    }
    function typingNow() {
      return !!(isComposing || (typeof MH.typingActive === 'function' ? MH.typingActive() : (typeof MH.isTyping === 'function' && MH.isTyping())));
    }
    const RECOGNIZED_SLASH_NAMES = new Set([
      'help', 'new', 'clear', 'model', 'effort', 'status', 'context', 'stop', 'cancel',
      'compact', 'permissions', 'approvals', 'diff', 'rename', 'resume', 'skills', 'mcp',
      'plugins', 'apps', 'schedule', 'cron', 'copy', 'review', 'fork', 'plan', 'goal', 'swarm', '蜂群',
      'ssh', 'team', '团队', 'team-new', 'create-team', '建团队', 'exit', 'logout', 'init'
    ]);
    const UNSUPPORTED_SLASH_NAMES = new Set(['exit', 'logout', 'init']);
    function codeMaskRanges(raw) {
      const ranges = [];
      const re = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
      let m;
      while ((m = re.exec(raw))) ranges.push([m.index, m.index + m[0].length]);
      return ranges;
    }
    function inMaskedRange(ranges, pos) {
      for (let i = 0; i < ranges.length; i++) {
        if (pos >= ranges[i][0] && pos < ranges[i][1]) return true;
        if (ranges[i][0] > pos) break;
      }
      return false;
    }
    function isKnownSlashName(name, isNativeExplicit) {
      if (!name) return false;
      if (isNativeExplicit || RECOGNIZED_SLASH_NAMES.has(name)) return true;
      const natives = typeof advertisedCommands === 'function' ? advertisedCommands() : [];
      if (natives.some(c => c && String(c.name || '').toLowerCase() === name)) return true;
      const wfCmds = typeof workflowCommands === 'function' ? workflowCommands() : [];
      if (wfCmds.some(c => c && String(c.name || '').toLowerCase() === name)) return true;
      const pluginCmds = typeof customPluginCommands === 'function' ? customPluginCommands() : [];
      if (pluginCmds.some(c => c && String(c.name || '').replace(/^[/／]+/, '').toLowerCase() === name)) return true;
      const prompts = Array.isArray(M.prompts) ? M.prompts : [];
      if (prompts.some(p => p && p.cmd && String(p.cmd).replace(/^[/／]+/, '').toLowerCase() === name)) return true;
      return false;
    }
    function collectHighlightSpans(raw) {
      if (!raw || !/[/／@＠]/.test(raw)) return null;
      const spans = [];
      const masked = raw.includes('`') ? codeMaskRanges(raw) : [];
      const addSpan = (start, end, kind, tone, extra) => {
        if (end <= start) return;
        if (spans.some(s => start < s.end && end > s.start)) return;
        spans.push({ start, end, kind, tone: tone || 'cmd', extra: extra || null });
      };
      // 1. Slash commands at the start of any line OR after whitespace on any line (outside code spans and URLs/paths)
      const slashRe = /(^|\s)([/／](?:native:)?[a-zA-Z0-9_\-\u4e00-\u9fff:.]{1,96})(?=$|\s)/g;
      let sm;
      while ((sm = slashRe.exec(raw))) {
        const start = sm.index + sm[1].length;
        if (inMaskedRange(masked, start)) continue;
        const token = sm[2];
        const rawBody = token.slice(1);
        const isNativeExplicit = /^native:/i.test(rawBody);
        const name = (isNativeExplicit ? rawBody.slice(7) : rawBody).toLowerCase();
        const activeTyping = menuOpen && st.mention && (st.mention.kind === '/' || st.mention.kind === '/ssh') && st.mention.start === start;
        if (!isKnownSlashName(name, isNativeExplicit) && !activeTyping) continue;
        let end = start + token.length;
        let tone = 'cmd';
        if (!isNativeExplicit && name === 'ssh') {
          tone = 'ssh';
          const after = raw.slice(end);
          const hostArg = after.match(/^([ \t]+[^\s\n/／@＠`]{1,80})/);
          if (hostArg) end += hostArg[1].length;
        } else if (!isNativeExplicit && (name === 'swarm' || name === '蜂群')) {
          tone = 'swarm';
        } else if (!isNativeExplicit && UNSUPPORTED_SLASH_NAMES.has(name)) {
          tone = 'unsupported';
        }
        addSpan(start, end, 'slash', tone);
      }
      // 2. @member / @全体成员 highlights (works alongside /swarm, /goal, /plan, /review, /ssh on any line)
      const sp = typeof spaceOf === 'function' ? spaceOf() : null;
      if (sp?.members?.length && /[@＠]/.test(raw) && MH.groupAddress?.mentions) {
        const COLORS = ['#5B63B7', '#3B74B8', '#2E8A99', '#3D8B68', '#C57B2E', '#C45D3B', '#B84A62', '#835BB0'];
        for (const item of MH.groupAddress.mentions(sp, raw)) {
          if (inMaskedRange(masked, item.start)) continue;
          const member = item.all ? sp : item.member;
          if (!member) continue;
          const index = item.all ? -1 : sp.members.indexOf(member);
          const color = item.all
            ? (/^#[0-9a-f]{6}$/i.test(member.color || '') ? member.color : COLORS[0])
            : (MH.spaces && typeof MH.spaces.memberColor === 'function'
              ? MH.spaces.memberColor(member, sp)
              : (/^#[0-9a-f]{6}$/i.test(member.color || '') ? member.color : COLORS[(index + 1) % COLORS.length]));
          addSpan(item.start, item.end, 'mention', 'mention', { id: item.all ? 'all' : member.id, color });
        }
      }
      if (!spans.length) return null;
      spans.sort((a, b) => a.start - b.start);
      return spans;
    }
    let lastSlashSbW = -1;
    function syncSlashScroll(scrollTop) {
      const hasHl = !!(hlEl && !hlEl.hidden && hlEl.firstElementChild);
      const hasBg = !!(hlBgEl && !hlBgEl.hidden && hlBgEl.firstElementChild);
      if (!hasHl && !hasBg) return;
      const sbW = input.offsetWidth > 0 && input.clientWidth > 0 ? Math.max(0, input.offsetWidth - input.clientWidth) : 0;
      if (sbW !== lastSlashSbW) {
        lastSlashSbW = sbW;
        const insetRight = sbW ? sbW + 'px' : '';
        if (hlEl) hlEl.style.right = insetRight;
        if (hlBgEl) hlBgEl.style.right = insetRight;
      }
      const y = -(scrollTop ?? input.scrollTop);
      const tx = 'translateY(' + y + 'px)';
      if (hasHl) hlEl.firstElementChild.style.transform = tx;
      if (hasBg) hlBgEl.firstElementChild.style.transform = tx;
    }
    function syncSlashVisual() {
      if (!hlEl || !inputWrapEl || !cardEl) return;
      const raw = input.value;
      if (!lastSlashKey && (!raw || (raw.indexOf('/') === -1 && raw.indexOf('／') === -1 && raw.indexOf('@') === -1 && raw.indexOf('＠') === -1))) {
        lastSlashRaw = raw;
        return;
      }
      const sp = typeof spaceOf === 'function' ? spaceOf() : null;
      const ctxKey = (sp ? sp.id + ':' + ((sp.members && sp.members.length) || 0) : '') + '|' + ((M.prompts && M.prompts.length) || 0) + '|' + (typeof commandCatalog !== 'undefined' && commandCatalog ? (commandCatalog.readyAt || 0) : 0);
      // Fast O(added) path when appending plain prose after existing highlights (e.g. "/swarm " + Chinese typing).
      if (!menuOpen && lastSlashKey && lastSlashRaw && lastSlashCtxKey === ctxKey &&
        lastSlashTailTone !== 'ssh' && lastSlashRaw.length > lastSlashTailStart &&
        raw.length >= lastSlashRaw.length && raw.startsWith(lastSlashRaw)) {
        const added = raw.slice(lastSlashRaw.length);
        if (!/[/／@＠`\n]/.test(added)) {
          lastSlashRaw = raw;
          return;
        }
      }
      const spans = collectHighlightSpans(raw);
      lastSlashRaw = raw;
      lastSlashCtxKey = ctxKey;
      if (!spans) {
        lastSlashTailStart = 0;
        lastSlashTailTone = '';
        lastSlashSbW = -1;
        if (!lastSlashKey) return;
        lastSlashKey = '';
        cardEl.classList.remove('is-slash-cmd');
        inputWrapEl.classList.remove('has-slash-hl');
        hlEl.hidden = true;
        hlEl.innerHTML = '';
        hlEl.style.right = '';
        if (hlBgEl) { hlBgEl.hidden = true; hlBgEl.innerHTML = ''; hlBgEl.style.right = ''; }
        return;
      }
      const tailSpan = spans[spans.length - 1];
      lastSlashTailStart = tailSpan.end;
      lastSlashTailTone = tailSpan.tone || '';
      // Mirror ONLY up to the last highlighted token so typing body text after
      // a command never rebuilds or reflows the highlight DOM.
      let bgOut = '', inkOut = '', from = 0;
      let hasSlash = false;
      for (let i = 0; i < spans.length; i++) {
        const s = spans[i];
        if (s.start > from) {
          const plain = esc(raw.slice(from, s.start));
          bgOut += plain;
          inkOut += plain;
        }
        const tok = esc(raw.slice(s.start, s.end));
        if (s.kind === 'slash') {
          hasSlash = true;
          const cls = s.tone && s.tone !== 'cmd' ? ' is-' + s.tone : '';
          bgOut += '<span class="cmp-slash-bg' + cls + '">' + tok + '</span>';
          inkOut += '<mark class="cmp-slash-mark' + cls + '">' + tok + '</mark>';
        } else {
          const styleAttr = ' style="--mention-color:' + esc(s.extra.color) + '"';
          bgOut += '<span class="mh-mention"' + styleAttr + '>' + tok + '</span>';
          inkOut += '<span class="mh-mention" data-mention-id="' + esc(s.extra.id) + '"' + styleAttr + '>' + tok + '</span>';
        }
        from = s.end;
      }
      const nextKey = (hasSlash ? 's|' : 'm|') + inkOut;
      if (nextKey === lastSlashKey) return;
      lastSlashKey = nextKey;
      // Read scrollTop before DOM mutation to avoid forced layout inside input.
      const scrollTop = input.scrollTop;
      cardEl.classList.remove('is-slash-cmd');
      inputWrapEl.classList.toggle('has-slash-hl', hasSlash);
      if (hlBgEl) {
        hlBgEl.innerHTML = '<div>' + bgOut + '</div>';
        hlBgEl.hidden = false;
      }
      hlEl.innerHTML = '<div>' + inkOut + '</div>';
      hlEl.hidden = false;
      syncSlashScroll(scrollTop);
    }
    function estWideChars(s) {
      let w = 0;
      for (let i = 0; i < s.length; i++) w += s.charCodeAt(i) > 127 ? 1 : 0.6;
      return w;
    }
    function grow(skipShrink) {
      if (nativeGrow) return;
      const val = input.value;
      const safeWide = cachedInputW > 0 ? Math.max(24, Math.floor((cachedInputW - 28) / 16)) : 24;
      const singleShort = !val.includes('\n') && (val.length <= 24 || (val.length <= safeWide * 2 && estWideChars(val) <= safeWide));
      if (baseSingleH && singleShort && input.style.height === baseSingleH + 'px') {
        lastGrowVal = val;
        return;
      }
      const max = Math.round(window.innerHeight * (thread ? 0.32 : 0.4));
      if (singleShort && baseSingleH) {
        lastGrowVal = val;
        const nextH = Math.min(baseSingleH, max) + 'px';
        if (input.style.height !== nextH) input.style.height = nextH;
        if (input.style.overflowY !== 'hidden') input.style.overflowY = 'hidden';
        syncSlashScroll();
        return;
      }
      const appended = val.length > lastGrowVal.length && val.startsWith(lastGrowVal) && !!input.style.height;
      lastGrowVal = val;
      if (!appended && !skipShrink && input.style.height !== baseSingleH + 'px') input.style.height = 'auto';
      const sh = input.scrollHeight;
      if (!cachedInputW && input.clientWidth > 0) cachedInputW = input.clientWidth;
      if ((!val || singleShort) && sh > 0 && (!baseSingleH || !val)) baseSingleH = Math.min(sh, max);
      const nextH = Math.min(sh, max) + 'px';
      if (input.style.height !== nextH) input.style.height = nextH;
      const nextOv = sh > max ? 'auto' : 'hidden';
      if (input.style.overflowY !== nextOv) input.style.overflowY = nextOv;
      syncSlashScroll();
    }
    function scheduleGrow(composing) {
      if (nativeGrow) return;
      const val = input.value;
      const safeWide = cachedInputW > 0 ? Math.max(24, Math.floor((cachedInputW - 28) / 16)) : 24;
      const singleShort = !val.includes('\n') && (val.length <= 24 || (val.length <= safeWide * 2 && estWideChars(val) <= safeWide));
      if (baseSingleH && singleShort && input.style.height === baseSingleH + 'px') {
        lastGrowVal = val;
        return;
      }
      if (typeof requestAnimationFrame !== 'function') { grow(composing); return; }
      if (growRaf) return;
      growRaf = requestAnimationFrame(() => {
        growRaf = 0;
        if (!el.isConnected) return;
        grow(isComposing);
      });
    }
    // The folded text is a draft prefix, never a file upload. Keep the actual
    // text in draft saves, recovery and submission, not the card's title.
    function draftWithPaste() {
      return st.pasteText + (input.value ? '\n\n' + input.value : '');
    }
    function clearPaste() {
      st.pasteText = '';
      pasteEl.hidden = true;
      pasteEl.innerHTML = '';
    }
    function foldPaste(text, markdown) {
      // Never hide or remove the user's existing instructions along with a paste.
      if (input.selectionStart !== 0) return false;
      const body = text.replace(/\r\n?/g, '\n');
      if (!body.trim() || /^[/／]/.test(body.trimStart()) || resolveMentionMembers(spaceOf(), body).length) return false;
      closeMention();
      st.pasteText = st.pasteText ? st.pasteText + '\n\n' + body : body;
      input.value = '';
      const sample = st.pasteText.slice(0, 4096);
      const md = markdown || /^(?:#{1,6}\s+|\s*```|\s*[-*+]\s+|\s*\|.+\|\s*$)|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\)/m.test(sample);
      const title = sample.trimStart().split('\n', 1)[0].replace(/^#{1,6}\s+/, '').trim().slice(0, 80);
      const lineCount = st.pasteText.split('\n').length;
      const sizeLabel = st.pasteText.length >= 1000
        ? (st.pasteText.length / 1000).toFixed(1).replace(/\.0$/, '') + 'k 字'
        : st.pasteText.length + ' 字';
      const kindLabel = md ? 'Markdown' : 'TXT';
      pasteEl.innerHTML = '<button type="button" data-cmp="paste-open" class="cmp-paste-open" aria-label="在文本框中显示粘贴的全文">' +
        '<span class="cmp-paste-tile" aria-hidden="true">' + MH.icon('paste-doc') + '</span>' +
        '<span class="cmp-paste-body"><b class="cmp-paste-title">' + esc(title || '粘贴的文本') + '</b>' +
        '<small class="cmp-paste-sub"><span class="cmp-paste-kind">' + kindLabel + '</span>' +
        '<span class="cmp-paste-stat">' + (lineCount > 1 ? lineCount + ' 行 · ' : '') + sizeLabel + '</span>' +
        '<span class="cmp-paste-action"><span>在文本框中显示</span>' + MH.icon('chevron-right', 'ic-xs') + '</span></small></span></button>' +
        '<button type="button" class="cmp-paste-x icon-btn icon-btn-xs" data-cmp="paste-remove" aria-label="移除折叠文本">' + MH.icon('x') + '</button>';
      pasteEl.hidden = false;
      grow(); syncSlashVisual(); syncMentionsFromInput(); renderBar(); saveDraft();
      return true;
    }
    let draftTimer = null;
    function rememberDraft(optsDraft) {
      if (local) return null;
      const captured = st.sending && st.submissionCapture && !st.submissionCapture.accepted && !hasComposerContent(st, input.value) ? st.submissionCapture : null;
      const nextText = captured ? captured.rawText : st.pasteText ? draftWithPaste() : input.value;
      if (optsDraft && optsDraft.textOnly && !captured) {
        if (thread) {
          const existing = localDrafts.get(opts.sessionId);
          if (existing && existing.owner === draftOwner && !existing.capture) {
            existing.text = nextText;
            return existing;
          }
        } else if (homeDraft && homeDraft.owner === draftOwner && !homeDraft.capture) {
          homeText.draft = nextText;
          homeDraft.text = nextText;
          if (!optsDraft.deferSave) MH.save();
          return null;
        }
      }
      const source = captured || st;
      const draft = { owner: draftOwner, capture: captured, files: source.files.slice(), refs: source.refs.slice(), crossRefs: (source.crossRefs || []).slice(), folders: (source.folders || []).slice(),
        ...(source.collaborationMode === 'plan' || source.collaborationMode === 'default' ? { collaborationMode: source.collaborationMode } : {}),
        ...(source.literalBody === true ? { literalBody: true } : {}),
        ...resourcesForCurrentBrowser(source) };
      if (thread) {
        draft.text = nextText;
        localDrafts.set(opts.sessionId, draft);
        return draft;
      }
      homeText.draft = nextText;
      Object.assign(homeDraft, draft, { spaceId: homeSpace, project: st.project, sessionId: st.draftSession });
      if (!(optsDraft && optsDraft.deferSave)) MH.save();
      return null;
    }
    function saveDraft(optsSave) {
      clearTimeout(draftTimer);
      rememberDraft({ deferSave: true, textOnly: Boolean(optsSave && optsSave.textOnly) });
      const flush = () => {
        draftTimer = null;
        if (!el.isConnected) return;
        // A peer pane can pause redraws, but must not postpone this draft.
        if (isComposing || (document.activeElement === input && document.hasFocus() && typingNow())) {
          draftTimer = setTimeout(flush, 350);
          return;
        }
        if (thread) {
          const draft = localDrafts.get(opts.sessionId);
          if (getSession() && draft && draft.owner === draftOwner) persistDraft(opts.sessionId, draft);
        } else if (!local) {
          MH.save();
        }
      };
      draftTimer = setTimeout(flush, 600);
    }
    function flushHomeDraft() {
      if (draftTimer === null) return;
      clearTimeout(draftTimer);
      draftTimer = null;
      MH.save();
    }
    function flushThreadDraft(useKeepalive) {
      if (!thread || local || !el.isConnected) return;
      if (draftTimer !== null) {
        clearTimeout(draftTimer);
        draftTimer = null;
      }
      const draft = rememberDraft();
      const s = getSession();
      if (!s || !draft || draft.owner !== draftOwner || pendingRecalls.has(opts.sessionId)) return;
      const base = draftSent.has(opts.sessionId) ? draftSent.get(opts.sessionId) : (s.draft || '');
      if (draft.text === base) return;
      if (useKeepalive && typeof fetch === 'function') {
        draftSent.set(opts.sessionId, draft.text);
        try {
          fetch('/api/sessions/' + encodeURIComponent(opts.sessionId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ draft: draft.text }),
            keepalive: true,
          }).catch(() => {});
          return;
        } catch (_) {}
      }
      persistDraft(opts.sessionId, draft);
    }
    function onPageHideFlush() {
      if (thread) flushThreadDraft(true);
      else flushHomeDraft();
    }
    function onVisibilityFlush() {
      if (document.visibilityState === 'hidden') {
        if (thread) flushThreadDraft(false);
        else flushHomeDraft();
      }
    }
    function setText(text, selectVar) {
      if (st.pasteText) clearPaste();
      input.value = text;
      grow();
      if (typeof syncSlashVisual === 'function') syncSlashVisual();
      input.focus();
      if (selectVar) jumpVar(1, true); else input.setSelectionRange(text.length, text.length);
      renderBar();
      saveDraft();
    }
    /** Tab / Shift+Tab 在 {变量} 之间跳转；返回是否跳到了变量 */
    function jumpVar(dir, fromStart) {
      const text = input.value;
      const marks = [];
      let m;
      VAR_RE.lastIndex = 0;
      while ((m = VAR_RE.exec(text))) marks.push([m.index, m.index + m[0].length]);
      if (!marks.length) return false;
      const pos = fromStart ? -1 : dir > 0 ? input.selectionEnd : input.selectionStart;
      let pick = null;
      if (dir > 0) pick = marks.find((x) => x[0] >= pos) || (fromStart ? marks[0] : null);
      else pick = marks.slice().reverse().find((x) => x[1] <= pos);
      if (!pick) return false;
      input.setSelectionRange(pick[0], pick[1]);
      return true;
    }

    /* ---------- SSH 主机附带与 /ssh 快捷选择 ---------- */
    let sshHostsLoading = false, sshHostsError = '', dismissedCatalogNotice = false;
    function formatSshError(err) {
      const code = String(err?.code || err?.body?.code || '').trim();
      if (code === 'SSH_HOST_NOT_FOUND') return '未找到所选的已录入 SSH 主机，请核对主机别名，或输入 /ssh / 从「+」菜单重新选择';
      if (code === 'SSH_HOST_AMBIGUOUS') return 'SSH 主机引用匹配到多台主机，请输入 /ssh 或从「+」菜单选择具体主机消歧';
      if (code === 'SSH_TARGET_CHANGED') return '已选 SSH 主机资料在等待期间发生变化，请核对后重新选择再发送';
      if (code === 'SSH_BINDING_CHANGED') return '已绑定的 SSH 主机已切换或断开，请核对主机后重新发送';
      return null;
    }
    function formatPluginCommandError(err) {
      const code = String(err?.code || err?.body?.code || '').trim();
      if (!code.startsWith('PLUGIN_COMMAND_')) return null;
      const backendMsg = typeof err?.message === 'string' && err.message.trim() ? err.message.trim() : '';
      if (code === 'PLUGIN_COMMAND_CHANGED') return backendMsg || '插件指令已修改、停用或卸载，草稿已保留，请重新选择指令';
      if (code === 'PLUGIN_COMMAND_AMBIGUOUS') return backendMsg || '多个已启用插件定义了同名指令，请在插件页改名或停用其中一个后重试';
      if (code === 'PLUGIN_COMMAND_CONFLICT') return backendMsg || '插件指令与智能体原生命令同名，请先在插件页改名后重试';
      if (code === 'PLUGIN_COMMAND_UNAVAILABLE') return backendMsg || '该插件指令当前不可用或已停用，请在插件页检查后重试';
      return backendMsg || '插件指令校验失败，请重新确认后发送';
    }
    function sshHostKey(h) {
      if (!h) return '';
      // Strictly use catalog[].id; never substitute terminal connectionId.
      return String(typeof h === 'string' ? h : (h.id || '')).trim();
    }
    function hydrateSshHostsFromCatalog() {
      if (!Array.isArray(st.sshHosts) || !st.sshHosts.length || !MH.sshUi?.hostById) return false;
      let changed = false;
      st.sshHosts = st.sshHosts.map(h => {
        const id = sshHostKey(h);
        const fresh = id ? MH.sshUi.hostById(id) : null;
        if (fresh && (h._pendingCatalog || fresh.label !== h.label || fresh.connected !== h.connected || fresh.host !== h.host || fresh.port !== h.port)) {
          changed = true;
          return fresh;
        }
        return h;
      });
      return changed;
    }
    function hydratePendingSshHosts() {
      if (local || !MH.sshUi || typeof MH.sshUi.listHosts !== 'function') return Promise.resolve();
      if (hydrateSshHostsFromCatalog()) {
        persistChoice(); rememberDraft(); renderFiles(); renderBar();
      }
      if (!st.sshHosts.some(h => h && h._pendingCatalog)) return Promise.resolve();
      return ensureSshHostsLoaded(true).then(() => {
        if (!el.isConnected) return;
        if (hydrateSshHostsFromCatalog()) {
          persistChoice(); rememberDraft(); renderFiles(); renderBar();
        }
      });
    }
    function toggleSshHost(hostObj, optsHost) {
      if (!hostObj) return false;
      const key = sshHostKey(hostObj);
      if (!key) return false;
      st.sshHosts = Array.isArray(st.sshHosts) ? st.sshHosts : [];
      const keyLower = key.toLowerCase();
      const idx = st.sshHosts.findIndex(x => sshHostKey(x).toLowerCase() === keyLower);
      if (idx >= 0) {
        if (optsHost && optsHost.addOnly) return true;
        st.sshHosts.splice(idx, 1);
      } else {
        if (st.sshHosts.length >= 8) {
          setError('单条消息最多附带 8 台 SSH 主机');
          return false;
        }
        st.sshHosts.push(hostObj);
      }
      persistChoice();
      rememberDraft();
      renderFiles();
      renderBar();
      return idx < 0;
    }
    function ensureSshHostsLoaded(force) {
      if (local || !MH.sshUi || typeof MH.sshUi.listHosts !== 'function') return Promise.resolve([]);
      if (!force && MH.sshUi.cachedHosts && MH.sshUi.cachedHosts().length) return Promise.resolve(MH.sshUi.cachedHosts());
      if (sshHostsLoading && !force) return Promise.resolve(MH.sshUi.cachedHosts ? MH.sshUi.cachedHosts() : []);
      sshHostsLoading = true;
      sshHostsError = '';
      return MH.sshUi.listHosts({ force: !!force }).then(res => {
        sshHostsLoading = false;
        if (el.isConnected) {
          if (hydrateSshHostsFromCatalog()) { persistChoice(); rememberDraft(); renderFiles(); renderBar(); }
          if (resourceMenuOpen()) refreshSlashMenu();
        }
        return res?.catalog || [];
      }).catch(err => {
        sshHostsLoading = false;
        sshHostsError = err?.message || '读取 SSH 主机列表失败';
        if (el.isConnected && resourceMenuOpen()) refreshSlashMenu();
        return [];
      });
    }
    function matchSshHosts(query) {
      const list = (MH.sshUi && typeof MH.sshUi.cachedHosts === 'function') ? MH.sshUi.cachedHosts() : [];
      const q = String(query || '').trim().toLowerCase();
      if (!q) return list;
      return list.filter(h => {
        const hay = [h.label, h.alias, h.host, h.user, h.remotePath, h.os, h.notes, ...(h.tags || [])].filter(Boolean).join(' ').toLowerCase();
        return hay.includes(q);
      });
    }
    function openSshSlashMenu(q) {
      const miIcon = (name, tone) => '<span class="cmp-mi-ic' + (tone ? ' is-' + tone : '') + '" aria-hidden="true">' + MH.icon(name) + '</span>';
      const badge = (text, tone) => text ? '<span class="cmp-badge' + (tone ? ' is-' + tone : '') + '" title="' + esc(text) + '">' + esc(text) + '</span>' : '';
      void ensureSshHostsLoaded(false);
      const hosts = matchSshHosts(q);
      const attachedKeys = new Set((st.sshHosts || []).map(h => sshHostKey(h).toLowerCase()).filter(Boolean));
      const items = [];
      if (hosts.length) {
        items.push({ type: 'label', title: '已录入 SSH 主机（选择后附带连接信息给 AI）' });
        hosts.slice(0, 24).forEach(h => {
          const key = sshHostKey(h);
          const ep = MH.sshUi?.hostEndpoint?.(h) || ((h.user ? h.user + '@' : '') + h.host);
          const desc = [ep, h.remotePath, h.os, h.notes].filter(Boolean).join(' · ');
          const isSel = attachedKeys.has(key.toLowerCase());
          const srcBadge = h.connected ? badge('已连接', 'mcp is-live') : badge(h.source === 'saved' ? '已录入' : 'SSH 配置', 'ssh');
          items.push({
            id: 'ssh-pick:' + key,
            hostObj: h,
            title: '/ssh ' + (MH.sshUi?.hostToken?.(h) || h.alias || h.host),
            desc: [MH.sshUi?.hostTitle?.(h) !== (h.alias || h.host) ? MH.sshUi?.hostTitle?.(h) : '', desc].filter(Boolean).join(' · '),
            meta: (isSel ? badge('已附带', 'selected') : '') + srcBadge,
            checked: isSel || undefined,
            icon: miIcon('server', 'ssh')
          });
        });
      } else if (sshHostsLoading) {
        items.push({ type: 'html', html: '<div class="menu-empty cmp-files-loading"><span class="spinner spinner-sm"></span><span class="shimmer">正在读取已录入的 SSH 主机…</span></div>' });
      } else {
        items.push({ type: 'html', html: '<div class="menu-empty">' + esc(sshHostsError || (q ? '没有匹配「' + q + '」的 SSH 主机' : '还没有录入 SSH 主机，可立即录入一台供 AI 识别')) + '</div>' });
      }
      items.push(
        { type: 'sep' },
        { id: 'ssh-quick-add', title: '录入新 SSH 主机…', desc: '保存主机地址、别名和目录，供 /ssh 快速识别', icon: miIcon('plus', 'ssh'), meta: badge('新增', 'ssh') },
        { id: 'ssh-manage', title: '打开 SSH 工作区', desc: '管理主机连接、交互终端、SFTP 文件与隧道', icon: miIcon('terminal', 'cmd') }
      );
      const footerHtml = '<div class="cmp-menu-foot"><span class="cmp-menu-hints"><span><kbd>↑↓</kbd>选择</span><span><kbd>Enter</kbd>附带主机</span><span><kbd>Esc</kbd>关闭</span></span><span class="cmp-menu-ctx">SSH 主机选择</span></div>';
      openMenu(items, it => {
        if (it.id === 'ssh-quick-add') {
          const savedMt = st.mention ? { ...st.mention } : null;
          const savedEnd = input.selectionStart;
          const savedRaw = input.value;
          closeMention();
          MH.sshUi?.openQuickAdd?.({
            onSaved: saved => {
              toggleSshHost(saved, { addOnly: true });
              const tok = MH.sshUi?.hostToken?.(saved) || saved.alias || saved.host;
              if (tok && !input.value.includes('/ssh ' + tok)) {
                const cur = input.value;
                if (savedMt && cur === savedRaw) {
                  const after = cur.slice(savedEnd);
                  const ins = after.startsWith(' ') ? '/ssh ' + tok : '/ssh ' + tok + ' ';
                  input.value = cur.slice(0, savedMt.start) + ins + after;
                  const caret = savedMt.start + ('/ssh ' + tok + ' ').length;
                  if (typeof input.setSelectionRange === 'function') input.setSelectionRange(caret, caret);
                } else {
                  input.value = (cur && !/\s$/.test(cur) ? cur + ' ' : cur) + '/ssh ' + tok + ' ';
                }
                grow(); syncSlashVisual(); saveDraft(); renderBar();
              }
              input.focus();
            }
          });
          return;
        }
        if (it.id === 'ssh-manage') {
          closeMention();
          MH.go('#/ssh');
          return;
        }
        if (it.hostObj) {
          toggleSshHost(it.hostObj, { addOnly: true });
          const tok = MH.sshUi?.hostToken?.(it.hostObj) || it.hostObj.alias || it.hostObj.host;
          replaceMention('/ssh ' + tok + ' ');
          input.focus();
        }
      }, undefined, { footer: footerHtml });
    }
    async function openSshHostPicker(anchor) {
      if (local || !MH.sshUi) return;
      const miIcon = (name, tone) => '<span class="cmp-mi-ic' + (tone ? ' is-' + tone : '') + '" aria-hidden="true">' + MH.icon(name) + '</span>';
      const badge = (text, tone) => text ? '<span class="cmp-badge' + (tone ? ' is-' + tone : '') + '" title="' + esc(text) + '">' + esc(text) + '</span>' : '';
      let closed = false, menuElement = null;
      const resolveAnchor = () => el.querySelector('[data-cmp="ssh-hosts"]') || el.querySelector('[data-cmp="add"]') || cardEl;
      let currentAnchor = el.querySelector('[data-cmp="ssh-hosts"]') || liveChip(anchor, 'add') || anchor || cardEl;
      const refreshOpenPicker = (errMsg) => {
        if (closed || !el.isConnected || !MH.menu.update || !menuElement || !menuElement.isConnected) return;
        const nextAnchor = resolveAnchor();
        if (MH.menu.update(buildItems(false, errMsg || ''), { anchor: nextAnchor, expectedAnchor: currentAnchor, expectedElement: menuElement })) {
          currentAnchor = nextAnchor;
        }
      };
      const canBindSession = !!(thread && !local && st.target.kind !== 'team' && MH.sshUi.supportsSession?.(getSession()));
      const buildItems = (loading, errMsg) => {
        const hosts = MH.sshUi.cachedHosts ? MH.sshUi.cachedHosts() : [];
        const attachedKeys = new Set((st.sshHosts || []).map(h => sshHostKey(h).toLowerCase()).filter(Boolean));
        const items = [{ type: 'label', title: '选择已录入的 SSH 主机发给 AI（支持 /ssh 识别）' }];
        if (loading && !hosts.length) {
          items.push({ type: 'html', html: '<div class="menu-empty cmp-files-loading"><span class="spinner spinner-sm"></span><span class="shimmer">正在读取已录入主机…</span></div>' });
        } else if (hosts.length) {
          hosts.forEach(h => {
            const key = sshHostKey(h);
            const title = MH.sshUi.hostTitle ? MH.sshUi.hostTitle(h) : (h.label || h.alias || h.host);
            const ep = MH.sshUi.hostEndpoint ? MH.sshUi.hostEndpoint(h) : ((h.user ? h.user + '@' : '') + h.host);
            const desc = [ep, h.remotePath, h.os, h.notes].filter(Boolean).join(' · ');
            const isSel = attachedKeys.has(key.toLowerCase());
            const tag = h.connected ? badge('已连接', 'mcp is-live') : badge(h.source === 'saved' ? '已录入' : 'SSH 配置', 'ssh');
            items.push({
              id: 'ssh-toggle:' + key,
              hostObj: h,
              title,
              desc: desc || ep,
              keywords: [title, h.alias, h.host, h.user, h.remotePath, h.notes, ...(h.tags || [])].filter(Boolean).join(' '),
              checked: isSel,
              meta: (isSel ? badge('已附带', 'selected') : '') + tag,
              icon: miIcon('server', 'ssh')
            });
          });
        } else {
          items.push({ type: 'html', html: '<div class="menu-empty">' + esc(errMsg || '暂无已录入的 SSH 主机（可点击下方录入主机，或配置 ~/.ssh/config）') + '</div>' });
        }
        items.push(
          { id: '__ssh_add', title: '录入新 SSH 主机…', desc: '保存别名、地址和目录后即可在输入框与 /ssh 中选择', icon: miIcon('plus', 'ssh'), pinned: true },
          ...(canBindSession ? [{ id: '__ssh_bind', title: '绑定本对话 SSH 终端与文件…', desc: '打开 SSH 连接弹窗，开启终端与 SFTP 运维', icon: miIcon('terminal', 'cmd'), pinned: true }] : []),
          { id: '__ssh_page', title: '管理 / 打开 SSH 工作区', icon: miIcon('external', 'cmd'), pinned: true }
        );
        return items;
      };
      const initialHosts = MH.sshUi.cachedHosts ? MH.sshUi.cachedHosts() : [];
      const needFetch = !initialHosts.length;
      MH.menu.open(currentAnchor, {
        items: buildItems(needFetch, ''),
        width: 360,
        side: 'top',
        align: 'start',
        maxHeight: 420,
        className: 'cmp-menu cmp-ssh-menu',
        label: '选择 SSH 主机',
        search: true,
        pinnedFooter: true,
        placeholder: '搜索主机名称、别名或 IP',
        onOpen: (m) => { menuElement = m; },
        onClose: () => { closed = true; },
        onSelect: (it) => {
          if (it.id === '__ssh_add') {
            MH.sshUi.openQuickAdd?.({
              onSaved: saved => {
                toggleSshHost(saved, { addOnly: true });
                input.focus();
              }
            });
            return;
          }
          if (it.id === '__ssh_bind') {
            MH.sshUi.choose(opts.sessionId);
            return;
          }
          if (it.id === '__ssh_page') {
            MH.go('#/ssh');
            return;
          }
          if (it.hostObj) {
            const added = toggleSshHost(it.hostObj);
            const title = MH.sshUi.hostTitle ? MH.sshUi.hostTitle(it.hostObj) : (it.hostObj.label || it.hostObj.host);
            if (added) MH.toast('已附带 SSH 主机「' + title + '」，发送时 AI 将识别该主机信息', { icon: 'server' });
            refreshOpenPicker('');
            return false;
          }
        }
      });
      try {
        await MH.sshUi.listHosts({ force: needFetch });
        refreshOpenPicker('');
      } catch (err) {
        refreshOpenPicker(err?.message || '读取 SSH 主机列表失败');
      }
    }

    /* ---------- @、/ 与 $ 弹出菜单 ---------- */
    let menuOpen = false, fileTimer = null, fileSeq = 0, slashTab = 'all';
    let anchorPrefix = null;
    function closeMention() {
      anchorPrefix = null;
      const had = !!(st.mention || menuOpen);
      st.mention = null;
      slashTab = 'all';
      if (menuOpen) { menuOpen = false; MH.menu.close(true); }
      if (had && typeof syncSlashVisual === 'function') syncSlashVisual();
    }
    function detectMention() {
      const pos = input.selectionStart;
      if (pos !== input.selectionEnd) return closeMention();
      const val = input.value;
      // The longest possible suggestion has a 120-unit query, one trigger
      // and a preceding boundary. Keep enough prefix to reject embedded tokens.
      const winStart = Math.max(0, pos - 124);
      const before = val.slice(winStart, pos);
      if (!st.mention && !menuOpen && !/[@＠/／、$]/.test(before)) return;
      // @ref: 跨会话/跨团队引用补全
      const refArg = before.match(/(^|[\s\p{Script=Han}，。！？、：；（）「」【】])([@＠])ref[:：]([^\s@＠/／、$，。！？：；（）「」【】]{0,60})$/iu);
      if (refArg && !local && MH.crossSessionRef) {
        const start = pos - refArg[0].length + refArg[1].length;
        st.mention = { kind: '@ref', start, end: pos, query: refArg[3] };
        openCrossRefMenu(refArg[3]);
        return;
      }
      // /ssh <主机> 实时主机补全（单聊与群聊、开头与句中均可触发）
      const sshArg = settings.slashShortcut !== false ? before.match(/(^|\s)([/／])ssh[ \t]+([^\s\n]{0,80})$/i) : null;
      if (sshArg && !local && MH.sshUi) {
        const start = pos - sshArg[0].length + sshArg[1].length;
        if (start === 0 || /\s/.test(val[start - 1])) {
          st.mention = { kind: '/ssh', start, end: pos, query: sshArg[3] };
          openSshSlashMenu(sshArg[3]);
          if (typeof syncSlashVisual === 'function') syncSlashVisual();
          return;
        }
      }
      // 中文标点模式下 / 会打成全角／或「、」，任意行首或空白后出现时同样唤出提示词与命令；$ 直接唤出技能面板
      const m = before.match(/(^|[\s\p{Script=Han}，。！？、：；（）「」【】])([@＠])([^\s@＠/／、$，。！？：；（）「」【】]{0,40})$/u) ||
        before.match(/(^|\s)([/／、$])([^\s@＠/／、$]{0,120})$/);
      if (!m) return closeMention();
      const ch = m[2];
      const kind = ch === '@' || ch === '＠' ? '@' : ch === '$' ? '$' : '/';
      const start = pos - m[3].length - 1;
      if ((kind === '/' || kind === '$') && start > 0 && !/\s/.test(val[start - 1])) return closeMention();
      if (kind === '@' && start > 0 && !/[\s\p{Script=Han}，。！？、：；（）「」【】]/u.test(val[start - 1])) return closeMention();
      if (kind === '@' && m[3] && /\p{Script=Han}/u.test(m[3])) {
        const sp = spaceOf();
        if (sp?.members?.length) {
          const picked = memberMentionPattern(sp).exec('@' + m[3]);
          const longerName = sp.members.some(member => String(member.name || '').startsWith(m[3]));
          if (picked && picked[2].length < m[3].length && !longerName) return closeMention();
        }
      }
      if ((kind === '/' || kind === '$') && settings.slashShortcut === false) return closeMention();
      const prevKind = st.mention?.kind;
      const prevStart = st.mention?.start;
      st.mention = { kind, start, end: pos, query: m[3] };
      if (prevKind !== kind || prevStart !== start) slashTab = kind === '$' ? 'skills' : 'all';
      if (kind === '/' || kind === '$') {
        if (Date.now() - lastCatalogWarm >= 15000 && [...extRecords.values()].some(record =>
          !record.preparing && record.nativeExpiresAt != null && record.nativeExpiresAt <= Date.now())) warmComposerCatalogs(true);
        openPromptMenu(m[3]);
        if (typeof syncSlashVisual === 'function') syncSlashVisual();
      }
      else openAtMenu(m[3]);
    }
    function replaceMention(text) {
      const mt = st.mention;
      if (!mt) return;
      const val = String(input.value || '');
      const end = typeof input.selectionStart === 'number' && input.selectionStart >= mt.start
        ? input.selectionStart
        : (typeof mt.end === 'number' && mt.end >= mt.start ? mt.end : mt.start + 1 + String(mt.query || '').length);
      const before = val.slice(0, mt.start);
      const after = val.slice(end);
      const reuseSpace = mt.kind !== '@' && text.endsWith(' ') && after.startsWith(' ');
      const inserted = reuseSpace ? text.slice(0, -1) : text;
      input.value = before + inserted + after;
      const caret = mt.start + text.length;
      if (typeof input.setSelectionRange === 'function') input.setSelectionRange(caret, caret);
      closeMention();
      grow();
      if (typeof syncSlashVisual === 'function') syncSlashVisual();
      if (typeof requestAnimationFrame === 'function' && typeof syncSlashScroll === 'function') {
        requestAnimationFrame(() => { if (el.isConnected) syncSlashScroll(); });
      }
      saveDraft();
      renderBar();
    }
    // 同一段落里触发字符后面的文字会影响换行。其他段落只影响纵向偏移，
    // 在同一个菜单内，前文、字体和宽度未变时可复用这一个偏移值。
    function mentionAnchorRect(width) {
      const card = cardEl.getBoundingClientRect();
      const mt = st.mention;
      if (!mt || !input.clientWidth || !/[@＠/／、$]/.test(input.value[mt.start] || '')) return card;
      const box = input.getBoundingClientRect();
      const style = getComputedStyle(input);
      const mirror = document.createElement('div');
      mirror.setAttribute('aria-hidden', 'true');
      mirror.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;contain:layout style paint;box-sizing:border-box;';
      mirror.style.width = input.clientWidth + 'px';
      for (const key of ['font', 'lineHeight', 'letterSpacing', 'wordSpacing', 'padding', 'textIndent', 'textAlign',
        'textTransform', 'whiteSpace', 'overflowWrap', 'wordBreak', 'tabSize', 'direction']) mirror.style[key] = style[key];
      const raw = input.value;
      const begin = raw.lastIndexOf('\n', mt.start) + 1;
      const end = raw.indexOf('\n', mt.start);
      document.body.appendChild(mirror);
      try {
        let offset = 0;
        if (begin > 0) {
          const prefix = raw.slice(0, begin), layout = mirror.style.cssText;
          if (anchorPrefix?.prefix === prefix && anchorPrefix.layout === layout) {
            offset = anchorPrefix.offset;
          } else {
            // Measure from the nearer end. A textarea includes the empty row
            // after a final newline, whereas a pre-wrap div needs a sentinel.
            if (begin > raw.length / 2 && input.scrollHeight > input.clientHeight) {
              mirror.textContent = raw.slice(begin) + (raw.endsWith('\n') ? '\u200b' : '');
              offset = input.scrollHeight - mirror.getBoundingClientRect().height;
            } else {
              mirror.textContent = prefix;
              offset = mirror.getBoundingClientRect().height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
            }
            anchorPrefix = document.fonts?.status === 'loading' ? null : { prefix, layout, offset };
          }
        }
        mirror.textContent = raw.slice(begin, end < 0 ? raw.length : end);
        const range = document.createRange();
        range.setStart(mirror.firstChild, mt.start - begin);
        range.setEnd(mirror.firstChild, mt.start - begin + 1);
        const glyph = range.getBoundingClientRect();
        if (!glyph.height) return card;
        const height = parseFloat(style.lineHeight) || glyph.height;
        const line = box.top + input.clientTop + offset + glyph.top + (glyph.height - height) / 2 - input.scrollTop;
        let top = Math.max(box.top, Math.min(line, box.bottom - height));
        // @ref: 或存在顶部附件/引用胶囊行时，菜单锚定在输入卡顶部之上，绝不遮挡胶囊
        if (mt.kind === '@ref' || (filesEl && !filesEl.hidden)) top = Math.min(top, card.top);
        const x = box.left + input.clientLeft + glyph.left - input.scrollLeft;
        const left = Math.max(card.left, Math.min(x, card.right - width));
        // 缩窄窗口时将菜单向左让位，但动画仍从触发符所在处展开。
        return { left, top, height, width: Math.max(0, 2 * (x - left) + glyph.width) };
      } finally { mirror.remove(); }
    }
    function openMenu(items, onSelect, empty, menuOpts) {
      // @、/ 与 $ 均对齐当前触发位置，多行或滚动时贴近当前行而不跑回首行。
      // 复用同一锚点与已开菜单原地更新条目，保证首次展开与关闭都有方向动效且连续输入不闪烁。
      menuOpts = menuOpts || {};
      const menuW = () => Math.round(Math.min(st.mention?.kind === '@' ? 380 : 520, cardEl.offsetWidth || cardEl.getBoundingClientRect().width));
      const anchor = openMenu._anchor || (openMenu._anchor = {
        getBoundingClientRect: () => (st.mention && typeof mentionAnchorRect === 'function') ? mentionAnchorRect(menuW()) : cardEl.getBoundingClientRect()
      });
      const maxH = 368;
      openMenu._select = onSelect;
      openMenu._onTab = menuOpts.onTab || null;
      const headerHtml = menuOpts.header != null ? menuOpts.header : '';
      const footerHtml = menuOpts.footer != null ? menuOpts.footer : '';
      const width = menuW();
      const isXrefMenu = st.mention?.kind === '@ref';
      if (menuOpen && openMenu._el && openMenu._el.isConnected && MH.menu.isOpen && MH.menu.isOpen() && MH.menu.anchor && MH.menu.anchor() === anchor && MH.menu.update) {
        if (MH.menu.update(items, { expectedAnchor: anchor, expectedElement: openMenu._el, empty: empty || '没有匹配的结果', header: headerHtml, footer: footerHtml, width })) {
          openMenu._el.classList.toggle('cmp-menu-xref', isXrefMenu);
          if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(openMenu._el);
          return;
        }
      }
      let ro = null, openedEl = null, lastW = width, lastCardH = cardEl.offsetHeight, lastInputW = st.mention ? input.clientWidth : 0;
      MH.menu.open(anchor, {
        items, side: 'top', width, maxHeight: maxH, gap: isXrefMenu ? 8 : 6, focus: false, tabSelects: true, reopen: true, expand: false, className: isXrefMenu ? 'cmp-menu cmp-menu-xref' : 'cmp-menu', listbox: true,
        empty: empty || '没有匹配的结果', label: '建议', header: headerHtml, footer: footerHtml,
        onSelect: (it) => openMenu._select && openMenu._select(it),
        onActive: (it) => { if (it) input.setAttribute('aria-activedescendant', it.id); else input.removeAttribute('aria-activedescendant'); },
        onOpen: (m) => {
          openedEl = m;
          openMenu._el = m;
          input.setAttribute('aria-controls', m.id);
          m.addEventListener('mousedown', (ev) => {
            if (ev.target.closest('.cmp-slash-tab, [data-cmp-nav], [data-cmp-dismiss-notice]')) ev.preventDefault();
          });
          m.addEventListener('click', (ev) => {
            const tab = ev.target.closest('.cmp-slash-tab');
            if (tab) {
              ev.preventDefault(); ev.stopPropagation();
              const bar = tab.closest('.cmp-slash-tabs');
              let dir = 0;
              if (bar) {
                const tabs = Array.from(bar.querySelectorAll('.cmp-slash-tab'));
                const prevIdx = tabs.findIndex((t) => t.classList.contains('is-on'));
                const nextIdx = tabs.indexOf(tab);
                if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) dir = nextIdx > prevIdx ? 1 : -1;
                if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(bar);
              }
              if (openMenu._onTab) openMenu._onTab(tab.dataset.tab || 'all');
              if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(m);
              if (dir && MH.motion && typeof MH.motion.swapPane === 'function') {
                const listEl = m.querySelector('.menu-list');
                if (listEl) MH.motion.swapPane(listEl, dir);
              }
              return;
            }
            const dismissNotice = ev.target.closest('[data-cmp-dismiss-notice]');
            if (dismissNotice) {
              ev.preventDefault(); ev.stopPropagation();
              if (typeof dismissedCatalogNotice !== 'undefined') dismissedCatalogNotice = true;
              if (openMenu._onTab && typeof slashTab !== 'undefined') openMenu._onTab(slashTab);
              return;
            }
            const nav = ev.target.closest('[data-cmp-nav]');
            if (nav) {
              ev.preventDefault(); ev.stopPropagation();
              const href = nav.dataset.cmpNav;
              closeMention();
              if (href && typeof MH.go === 'function') MH.go(href);
            }
          });
          // 输入框尺寸变化（拖侧栏、多行增高、开右侧面板、窗口缩放）时重新对齐；初始尺寸未变时跳过冗余重排。
          const fit = () => {
            if (!m.isConnected) return;
            const nextW = menuW();
            const nextCardH = cardEl.offsetHeight;
            if (nextW === lastW && nextCardH === lastCardH && (!st.mention || input.clientWidth === lastInputW)) return;
            lastInputW = input.clientWidth;
            lastW = nextW;
            lastCardH = nextCardH;
            m.style.width = nextW + 'px';
            MH.placePopover(m, anchor, { side: 'top', gap: 6, maxH });
          };
          openMenu._fit = fit;
          if (window.ResizeObserver) { ro = new ResizeObserver(fit); ro.observe(cardEl); }
          if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(m, { instant: true });
        },
        onClose: () => {
          if (ro) { ro.disconnect(); ro = null; }
          if (openMenu._el === openedEl) { openMenu._el = null; openMenu._fit = null; anchorPrefix = null; }
          menuOpen = false;
          input.removeAttribute('aria-controls');
          input.removeAttribute('aria-activedescendant');
        }
      });
      // 打开之后再标记：重开时旧菜单的 onClose 会把标记清掉，先标记会让后续按键和收起都找不到菜单
      menuOpen = true;
    }
    /* 对话命令（只显示英文）：/team 下一轮交给团队；/team-new <描述> 让当前智能体提议团队。中文别名 /团队、/建团队 仍可输入 */
    const COMMANDS = BASIC_COMMANDS.map(c => ({ id: 'cmd:' + c.name, title: '/' + c.name, meaning: c.meaning, icon: c.icon, keys: c.name + ' ' + (c.aliases || ''), basic: true, unsupported: c.unsupported, native: c.native, configuration: c.configuration })).concat([
      { id: 'cmd:clear', title: '/clear', meaning: '清空当前草稿或开启新对话', icon: 'compose', keys: 'clear new reset 清空 新对话', allowLine: true },
      { id: 'cmd:ssh', title: '/ssh', meaning: '选择已录入的 SSH 主机发给 AI（支持 /ssh 主机名）', icon: 'server', keys: 'ssh server host remote 主机 服务器 远程 机子', allowAnywhere: true },
      { id: 'cmd:plugins', title: '/plugins', meaning: '管理插件、应用软件、Skill 与 MCP', icon: 'layers', keys: 'plugins apps extensions 插件 应用 扩展', allowAnywhere: true },
      { id: 'cmd:schedule', title: '/schedule', meaning: '新建或查看定时任务（支持 /schedule <任务内容> 或 /schedule list）', icon: 'clock-repeat', keys: 'schedule cron timer 定时 计划 巡检 任务', allowAnywhere: false },
      { id: 'cmd:team', title: '/team', meaning: '交给团队接力', icon: 'users', keys: 'team 团队 tuandui', allowAnywhere: true },
      { id: 'cmd:create', title: '/team-new <description>', meaning: '让智能体提议团队', icon: 'sparkles', keys: 'team-new create-team 建团队 jiantuandui', allowAnywhere: true }
    ]);
    function teamPick() {
      const teams = M.teams();
      const items = [{ type: 'label', title: '下一轮交给团队' }].concat(teams.map((t) => ({ id: t.id, title: t.name, icon: MH.tile('team', 20), desc: t.steps.map((s) => MH.engineName(s.engine) + (s.role ? ' ' + s.role : '')).join(' → '), checked: st.target.kind === 'team' && st.target.id === t.id })));
      if (!teams.length) items.push({ type: 'html', html: '<div class="menu-empty">还没有团队，可以用 /team-new 让智能体提议一个</div>' });
      MH.menu.open(anchorOf(cardEl, 'top'), { items, side: 'top', width: 300, maxHeight: 420, className: 'cmp-target-menu', label: '选择团队', reopen: true, onSelect: (it) => { setTarget({ kind: 'team', id: it.id }); } });
    }
    function runCommand(id) {
      if (id === 'cmd:ssh') {
        replaceMention('/ssh ');
        input.focus();
        if (typeof detectMention === 'function') detectMention();
        return false;
      }
      if (id === 'cmd:plugins') {
        replaceMention('');
        if (typeof MH.go === 'function') MH.go('#/integrations');
        return;
      }
      if (id === 'cmd:schedule') {
        const raw = input.value, mention = st.mention;
        const end = mention && typeof input.selectionStart === 'number' && input.selectionStart >= mention.start
          ? input.selectionStart
          : (mention && typeof mention.end === 'number' && mention.end >= mention.start ? mention.end : (mention ? mention.start + 1 + String(mention.query || '').length : 0));
        const remainder = mention ? (raw.slice(0, mention.start) + raw.slice(end)).trim() : '';
        closeMention();
        input.value = '';
        grow();
        if (typeof syncSlashVisual === 'function') syncSlashVisual();
        saveDraft();
        renderBar();
        if (typeof openScheduleFromCommand === 'function') openScheduleFromCommand(remainder);
        return;
      }
      if (id === 'cmd:clear') {
        const raw = input.value, mention = st.mention;
        if (!mention) return;
        const remainder = (raw.slice(0, mention.start) + raw.slice(input.selectionStart)).trim();
        closeMention();
        if (!remainder) {
          void runBasicCommand({ name: 'new', raw, rest: '' });
          return false;
        }
        input.value = '';
        grow();
        if (typeof syncSlashVisual === 'function') syncSlashVisual();
        saveDraft();
        renderBar();
        if (typeof MH.toast === 'function') MH.toast('已清空当前草稿');
        input.focus();
        return;
      }
      if (BASIC_COMMANDS.some(c => 'cmd:' + c.name === id)) {
        const raw = input.value, mention = st.mention;
        if (!mention) return;
        const atStart = isBasicCommandStart(raw, mention.start);
        const cmdName = id.slice(4);
        const end = typeof input.selectionStart === 'number' && input.selectionStart >= mention.start
          ? input.selectionStart
          : (typeof mention.end === 'number' && mention.end >= mention.start ? mention.end : mention.start + 1 + String(mention.query || '').length);
        // Non-leading slash commands (line 2+ or mid-line after whitespace): insert command token strictly in-place at the caret without relocating to line 1.
        if (!atStart && ['plan', 'review', 'compact', 'fork', 'new', 'stop'].includes(cmdName)) {
          if (typeof replaceMention === 'function') {
            replaceMention('/' + cmdName + ' ');
          } else {
            const after = raw.slice(end);
            const inserted = after.startsWith(' ') ? '/' + cmdName : '/' + cmdName + ' ';
            input.value = raw.slice(0, mention.start) + inserted + after;
            const caret = mention.start + cmdName.length + 2;
            if (typeof input.setSelectionRange === 'function') input.setSelectionRange(caret, caret);
            closeMention(); grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderBar();
          }
          if (typeof input.focus === 'function') input.focus();
          return;
        }
        const remainder = raw.slice(0, mention.start) + raw.slice(end);
        const rest = atStart ? remainder.replace(/^[ \t]+/, '') : remainder;
        closeMention();
        void runBasicCommand({ name: cmdName, raw, rest });
        return false;
      }
      if (id === 'cmd:team') { replaceMention(''); setTimeout(teamPick, 0); }
      else { replaceMention('/team-new '); input.focus(); }
    }
    let commandEpoch = 0, commandPending = false, commandCatalog = null;
    function memberBindingSessionId(space, session, memberId, engine) {
      if (!session || !memberId) return null;
      const lanes = session.groupLanes || {};
      if (lanes[memberId]) return lanes[memberId];
      if (space?.mode !== 'mention' || session.engine !== engine) return null;
      const owner = session.groupParentMemberId || (!Object.keys(lanes).length && session.memberId);
      return owner === memberId && (session.nativeIds?.[engine] || session.nativeId) ? session.id : null;
    }
    function commandSnapshot() {
      const session = getSession() || (st.draftSession && M.session(st.draftSession)) || null;
      let engine = st.target.kind === 'agent' ? st.target.id : null;
      let commandSessionId = session?.id || null, commandSession = session, memberId = null, needsMember = false;
      const space = typeof spaceOf === 'function' ? spaceOf() : null;
      const namedGroup = space?.mode === 'mention' && space.members?.length > 1;
      const hasLanes = Object.keys(session?.groupLanes || {}).length > 0;
      if (engine && !session?.parentSessionId && (space?.mode === 'free' || namedGroup || hasLanes || session?.spaceId && !space)) {
        const mentions = st.mentionedMemberIds || [];
        memberId = st.mentionAll || mentions.length > 1 ? null : mentions[0] || (!st.groupAll && st.memberId) || null;
        const member = space?.members?.find(item => item.id === memberId);
        needsMember = !member;
        engine = member?.engine || null;
        commandSessionId = memberBindingSessionId(space, session, member?.id, engine);
        const ownsLegacyParent = !!commandSessionId && commandSessionId === session?.id && !session.groupLanes?.[member?.id];
        commandSession = ownsLegacyParent ? session : commandSessionId && M.session(commandSessionId);
        if (commandSession && !ownsLegacyParent && (commandSession.id !== commandSessionId || commandSession.parentSessionId !== session.id ||
          commandSession.groupLane?.parentSessionId && commandSession.groupLane.parentSessionId !== session.id || commandSession.panelSideChatOf ||
          (commandSession.groupLane?.memberId || commandSession.memberId) !== memberId || commandSession.engine !== engine)) {
          commandSession = null; commandSessionId = null;
        }
      }
      const nativeId = commandSession && (commandSession.nativeIds?.[engine] || (commandSession.engine === engine ? commandSession.nativeId : null)) || null;
      // A group lane may have only a directory row. /api/commands confirms its
      // binding without fetching the entire member transcript just to open "/".
      const coldLane = !!commandSessionId && commandSessionId !== session?.id && (!commandSession || commandSession._summary === true);
      const isGroupContext = Boolean(space || session?.spaceId);
      const catalogEngine = engine || (isGroupContext ? 'group' : null);
      const catalogSessionId = engine ? commandSessionId : (isGroupContext ? (session?.id || null) : null);
      const intentKey = JSON.stringify([st.target.kind, st.target.id, engine, catalogEngine, memberId, needsMember, st.project, st.model,
        st.sourceConnectionId, st.sourceConnectionRevision, st.effort, st.mode, st.collaborationMode, piSelectionEpoch,
        M.modelCatalogEpoch?.(engine)]);
      const key = JSON.stringify([intentKey, session?.id, commandSessionId, catalogSessionId, nativeId,
        st.sourceConnectionId && M.modelSource(st.sourceConnectionId)?.revision,
        commandSession && (engine === 'pi' ? null : commandSession.accountConnectionId || 'local-native'),
        commandSession?.model, commandSession?.sourceConnectionId, commandSession?.sourceConnectionRevision, commandSession?.project]);
      return { session, commandSession, commandSessionId, catalogEngine, catalogSessionId, memberId, needsMember, coldLane, engine, nativeId, intentKey, key };
    }
    const sameCommandContext = snapshot => el.isConnected && commandSnapshot().key === snapshot.key;
    function matchesCommandBinding(snapshot, catalog) {
      const id = catalog?.binding?.nativeSessionId;
      return !!id && (snapshot.nativeId ? id === snapshot.nativeId : snapshot.coldLane);
    }
    function commandDirectoryKey(snapshot) {
      if (!snapshot.directoryKey) {
        const status = snapshot.commandSession && typeof M.sessionStatus === 'function' ? M.sessionStatus(snapshot.commandSession) : null;
        const needsDirectTaskState = snapshot.commandSessionId && (!snapshot.commandSession || snapshot.memberId && snapshot.commandSession === snapshot.session);
        const activeTask = needsDirectTaskState && M.sessionTasks?.(snapshot.commandSessionId).some(t => ['queued', 'starting', 'running', 'stopping'].includes(t.status));
        snapshot.directoryKey = JSON.stringify([snapshot.key, snapshot.commandSession?.busy, status?.key, activeTask]);
      }
      return snapshot.directoryKey;
    }
    function loadCommandDirectory(fresh, snapshot = commandSnapshot()) {
      const reqEngine = snapshot.engine || snapshot.catalogEngine;
      if (local || !reqEngine) return Promise.resolve(null);
      const reqSessionId = snapshot.engine ? snapshot.commandSessionId : snapshot.catalogSessionId;
      const key = commandDirectoryKey(snapshot);
      if (commandCatalog && commandCatalog.key === key && commandCatalog.status !== 'retired' && (!fresh || commandCatalog.status === 'loading')) return commandCatalog.promise;
      const record = commandCatalog = { key, status: 'loading', data: null, error: null, promise: null, readyAt: 0 };
      record.promise = MH.api.get('/api/commands?engine=' + encodeURIComponent(reqEngine) + (reqSessionId ? '&sessionId=' + encodeURIComponent(reqSessionId) : '') + (st.project ? '&project=' + encodeURIComponent(st.project) : ''), { timeoutMs: 15000 }).then(data => {
        if (!sameCommandContext(snapshot) || commandCatalog !== record) { record.status = 'retired'; return null; }
        if (!data || data.engine !== reqEngine || (data.sessionId || null) !== reqSessionId || !Array.isArray(data.commands)) throw new Error('命令目录返回的会话绑定不一致');
        record.status = 'ready'; record.data = data; record.readyAt = Date.now();
        if (typeof syncSlashVisual === 'function' && /[/／]/.test(input.value || '')) syncSlashVisual();
        return data;
      }).catch(err => {
        if (sameCommandContext(snapshot) && commandCatalog === record) {
          record.status = 'error';
          record.error = err?.code === 'LOCAL_REQUEST_TIMEOUT' ? new Error('读取原生命令目录超时，可以重新读取') : err;
        }
        else record.status = 'retired';
        return null;
      });
      return record.promise;
    }
    function ensureMenuCommandDirectory(snapshot) {
      if (local || !(snapshot.engine || snapshot.catalogEngine)) return;
      if (commandCatalog?.key !== commandDirectoryKey(snapshot) || commandCatalog.status === 'retired')
        void loadCommandDirectory(false, snapshot).then(typeof refreshSlashMenu === 'function' ? refreshSlashMenu : undefined);
    }
    function refreshOpenCommandDirectory() {
      if (resourceMenuOpen() && st.mention.kind === '/') ensureMenuCommandDirectory(commandSnapshot());
    }
    function compactOption(name, snapshot = commandSnapshot()) {
      name = name || 'compact';
      if (local) return { disabled: true, desc: '当前演示模式不执行原生命令' };
      const reqEngine = snapshot.engine || snapshot.catalogEngine;
      if (!reqEngine) return { disabled: true, desc: snapshot.needsMember ? '请先选择一位群聊成员' : '请先选择一个智能体' };
      const record = commandCatalog && commandCatalog.key === commandDirectoryKey(snapshot) ? commandCatalog : null;
      if (name === 'plan') {
        if (!record || record.status === 'loading' || record.status === 'retired') {
          if (snapshot.engine === 'codex') return { disabled: true, pending: true, desc: '正在读取命令支持情况…' };
          return { execution: 'prompt-plan', kind: 'configuration' };
        }
        if (record.status === 'error') return { disabled: true, desc: record.error.message || '命令目录读取失败' };
        const planCmd = record.data.commands.find(c => c.name === 'plan' && (c.kind === 'configuration' || c.kind === 'workflow'));
        return planCmd && planCmd.supported === true && planCmd.enabled === true
          ? { execution: planCmd.execution || 'prompt-plan', kind: planCmd.kind, desc: planCmd.description || '' }
          : { disabled: true, execution: planCmd?.execution || null, kind: planCmd?.kind || null, desc: planCmd && planCmd.reason || '当前引擎未提供此命令' };
      }
      if (name === 'review' && record && record.status === 'ready') {
        const wfReview = record.data.commands.find(c => c.name === 'review' && c.kind === 'workflow');
        if (wfReview) {
          return wfReview.supported === true && wfReview.enabled === true
            ? { execution: wfReview.execution || 'prompt-review', kind: 'workflow', desc: wfReview.description || '' }
            : { disabled: true, execution: wfReview.execution || 'prompt-review', kind: 'workflow', desc: wfReview.reason || '当前引擎暂不可用此提示指令' };
        }
      }
      if (record && record.status === 'ready') {
        const command = record.data.commands.find(c => c.name === name && c.kind === 'native');
        if (!snapshot.engine) {
          return { disabled: true, execution: command?.execution || 'native-rpc', kind: 'native', desc: command?.reason || (snapshot.needsMember ? '请先选择一位群聊成员' : '请先选择一个智能体') };
        }
        if (!snapshot.nativeId && !snapshot.coldLane) {
          return { disabled: true, execution: command?.execution || 'native-rpc', kind: 'native', desc: command?.reason || '需要已有的原生会话；不会创建新会话' };
        }
        return command && command.supported === true && command.enabled === true
          ? { execution: command.execution || 'native-rpc', kind: 'native', desc: command.description || '' }
          : { disabled: true, execution: command?.execution || 'native-rpc', kind: 'native', desc: command && command.reason || '当前引擎未提供此命令' };
      }
      if (!snapshot.engine) return { disabled: true, desc: snapshot.needsMember ? '请先选择一位群聊成员' : '请先选择一个智能体' };
      if (!snapshot.nativeId && !snapshot.coldLane) return { disabled: true, desc: '需要已有的原生会话；不会创建新会话' };
      if (!record || record.status === 'loading' || record.status === 'retired') return { disabled: true, pending: true, desc: '正在读取命令支持情况…' };
      if (record.status === 'error') return { disabled: true, desc: record.error.message || '命令目录读取失败' };
      return { disabled: true, desc: '当前引擎未提供此命令' };
    }
    function workflowCommands() {
      const snapshot = commandSnapshot();
      if (!(snapshot.engine || snapshot.catalogEngine) || commandCatalog?.key !== commandDirectoryKey(snapshot)) return [];
      return (commandCatalog.data?.commands || []).filter(c => c && c.kind === 'workflow' && c.source !== 'custom-plugin');
    }
    function customPluginCommands() {
      const snapshot = commandSnapshot();
      if (!(snapshot.engine || snapshot.catalogEngine) || commandCatalog?.key !== commandDirectoryKey(snapshot)) return [];
      return (commandCatalog.data?.commands || []).filter(c => c && c.source === 'custom-plugin' && c.name);
    }
    function consumeBasicCommand(command) {
      if (input.value !== command.raw) return;
      input.value = command.rest; grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderBar();
    }
    function restoreCommandDraft(raw) {
      if (!raw || input.value) return;
      input.value = raw; grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderBar();
    }
    function advertisedCommands() {
      const snapshot = commandSnapshot();
      if (!snapshot.engine || commandCatalog?.key !== commandDirectoryKey(snapshot)) return [];
      return (commandCatalog.data?.commands || []).filter(c => c.kind === 'native' && (c.advertised || c.nativeRpc));
    }
    function compactFollowUpText(rawText) {
      const cleaned = String(rawText || '').replace(/^(?:[ \t]*(?:\r\n|\r|\n))+/, '');
      return cleaned.trim() ? cleaned : '';
    }
    function hasCompactFollowUp(followUpText) {
      return Boolean(String(followUpText || '').trim() || st.files.length || st.refs.length || (Array.isArray(st.crossRefs) && st.crossRefs.length) || (Array.isArray(st.folders) && st.folders.length));
    }
    function isRecursiveCompactFollowUp(followUpText) {
      const trimmed = String(followUpText || '').trim();
      if (!trimmed) return false;
      const nestedBasic = typeof parseBasicCommand === 'function' ? parseBasicCommand(trimmed) : null;
      if (nestedBasic && nestedBasic.name === 'compact') return true;
      const nestedNative = typeof parseNativeSlash === 'function' ? parseNativeSlash(trimmed) : null;
      return Boolean(nestedNative && String(nestedNative.name || '').toLowerCase() === 'compact');
    }
    function parseNativeSlash(raw) {
      const match = String(raw).match(/^[ \t]*[/／](native:)?([a-zA-Z0-9][a-zA-Z0-9:_.-]{0,95})(?=$|\s)([\s\S]*)$/);
      if (!match) return null;
      // The normal send path creates or resumes the selected ACP session, then
      // checks its live Swarm declaration before any prompt is sent.
      if (!match[1] && match[2] === 'swarm' && (st.target.kind === 'agent' && st.target.id === 'antigravity' || typeof spaceOf === 'function' && spaceOf())) return null;
      if (!match[1] && (parseBasicCommand(raw) || (match[2] !== 'goal' && !advertisedCommands().some(c => c.name === match[2])))) return null;
      return { name: match[2], raw, argument: match[3].replace(/^[ \t]+/, '') };
    }
    async function runNativeSlash(command, commandOptions) {
      const isCompact = command.name === 'compact';
      const followUpText = isCompact ? compactFollowUpText(command.argument) : '';
      const hasFollowUp = isCompact && hasCompactFollowUp(followUpText);
      if (commandPending) { setError('上一条命令尚未结束，草稿已保留'); return; }
      if (isCompact) {
        if (isRecursiveCompactFollowUp(followUpText)) { setError('请勿在 /compact 后重复输入 /compact'); return; }
        if (hasFollowUp && st.sending) { setError('当前任务仍在提交，压缩与后续任务未发送，草稿已保留'); return false; }
      } else {
        if (st.files.length || st.refs.length || st.skillNames.length || st.mcpServerNames.length) { setError('请单独执行原生命令，草稿和所选资源已保留'); return; }
        if (command.argument.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u2028\u2029]|\r(?!\n)/.test(command.argument)) { setError('原生命令参数含无效字符或超过 4000 个字符'); return; }
      }
      const snapshot = commandSnapshot();
      if (snapshot.needsMember) { setError('请先选择一位群聊成员再执行原生命令'); return; }
      if (!snapshot.nativeId && !snapshot.coldLane) { setError('原生命令需要已绑定的智能体会话'); return; }
      closeMention(); setError(''); commandPending = true;
      let dispatched = false;
      let triggerFollowUp = false;
      try {
        const catalog = await loadCommandDirectory(true);
        if (!sameCommandContext(snapshot) || input.value !== command.raw) return;
        if (!catalog) throw commandCatalog?.error || Error('未能读取当前原生会话的命令目录');
        const cmd = catalog.commands.find(c => c.name === command.name && c.kind === 'native' && (isCompact || c.advertised || c.nativeRpc));
        if (!cmd?.enabled || (isCompact && cmd.supported === false) || !matchesCommandBinding(snapshot, catalog)) throw Error(cmd?.reason || '当前原生会话未声明此命令');
        if (!isCompact && cmd.draftArgument !== 'objective' && /[\t\r\n]/.test(command.argument)) throw Error('当前原生命令只接受单行参数');
        const sessionPathId = (typeof enc === 'function' ? enc : encodeURIComponent)(snapshot.commandSessionId);
        let payload;
        if (isCompact) {
          payload = { engine: snapshot.engine, command: 'compact', expectedBinding: catalog.binding, ...(catalog.identity ? { expectedCatalogIdentity: catalog.identity } : {}) };
          if (hasFollowUp) {
            if (typeof MH.toast === 'function') MH.toast('正在压缩上下文，完成后将自动发送后续内容…');
          } else {
            // 命令一旦通过校验并派发，立即清空输入框（避免长耗时 /compact 期间命令一直滞留在输入框并遮挡停止按钮）
            consumeBasicCommand({ raw: command.raw, rest: '' });
            dispatched = true;
          }
        } else {
          payload = { engine: snapshot.engine, command: cmd.name,
            ...(command.argument ? { argument: command.argument } : {}), expectedBinding: catalog.binding, expectedCatalogIdentity: catalog.identity };
          consumeBasicCommand({ raw: command.raw, rest: '' });
          dispatched = true;
        }
        const result = await MH.api.post('/api/sessions/' + sessionPathId + '/commands', payload);
        if (!sameCommandContext(snapshot)) return;
        if (result?.command?.name !== cmd.name || result.command.status !== 'completed') {
          const failErr = Error(result?.command?.error || result?.command?.reason || (result?.command?.status === 'interrupted' ? '原生命令已停止' : '原生命令尚未确认完成'));
          failErr.commandStatus = result?.command?.status || null;
          throw failErr;
        }
        dispatched = false;
        if (isCompact && hasFollowUp) {
          if (input.value !== command.raw) {
            if (typeof MH.toast === 'function') MH.toast('原生上下文已压缩（草稿已修改，未自动发送）');
            return true;
          }
          input.value = followUpText;
          grow();
          if (typeof syncSlashVisual === 'function') syncSlashVisual();
          saveDraft();
          renderBar();
          if (!hasCompactFollowUp(followUpText)) {
            if (typeof MH.toast === 'function') MH.toast('/' + cmd.name + ' 已完成');
            return true;
          }
          if (st.sending) {
            setError('原生上下文已压缩，但当前任务仍在提交，后续内容未自动发送，草稿已保留');
            return false;
          }
          if (typeof MH.toast === 'function') MH.toast('原生上下文已压缩，正在发送后续内容…', { icon: 'check-circle' });
          triggerFollowUp = true;
        } else if (cmd.nativeRpc && cmd.name === 'goal' && result.command.text) {
          MH.modal({ title: '原生会话目标', body: '<p style="white-space:pre-wrap">' + esc(result.command.text) + '</p>' });
          return true;
        } else {
          MH.toast('/' + cmd.name + ' 已完成');
          return true;
        }
      } catch (error) {
        if (sameCommandContext(snapshot)) {
          if (dispatched && error?.commandStatus !== 'interrupted') restoreCommandDraft(command.raw);
          setError(error.message);
        }
      }
      finally { commandPending = false; }
      if (triggerFollowUp) {
        const inSubmitAttempt = !!(commandOptions && commandOptions.inSubmitAttempt);
        return inSubmitAttempt && typeof submitAttempt === 'function'
          ? await submitAttempt({ skipClientCommand: false })
          : (typeof submit === 'function' ? await submit({ skipClientCommand: false }) : false);
      }
    }
    async function runBasicCommand(command, commandOptions) {
      const snapshot = commandSnapshot(), epoch = ++commandEpoch;
      closeMention(); setError('');
      const descriptor = BASIC_COMMANDS.find(c => c.name === command.name);
      if (!descriptor || descriptor.unsupported) { setError(descriptor && descriptor.meaning || '当前命令尚未接通'); return; }
      const isolated = ['new', 'stop', 'fork'].includes(command.name) || (command.name === 'review' && !workflowCommands().some(c => c.name === 'review' && c.supported === true && c.enabled === true));
      if (isolated && (command.rest.trim() || st.files.length || st.refs.length)) { setError('/' + command.name + ' 需要单独输入；请保留正文和附件，另行执行命令'); return; }
      const isCompact = command.name === 'compact';
      const followUpText = isCompact ? compactFollowUpText(command.rest) : '';
      const hasFollowUp = isCompact && hasCompactFollowUp(followUpText);
      if (isCompact) {
        if (isRecursiveCompactFollowUp(followUpText)) { setError('请勿在 /compact 后重复输入 /compact'); return; }
        if (hasFollowUp && st.sending) { setError('当前任务仍在提交，压缩与后续任务未发送，草稿已保留'); return false; }
      }
      if (command.name === 'help') {
        consumeBasicCommand(command);
        const rows = BASIC_COMMANDS.filter(c => !c.unsupported).map(c => {
          const option = c.native || c.configuration ? compactOption(c.name, snapshot) : null;
          const detail = option?.pending ? '打开 / 菜单可查询当前会话是否支持' : option?.desc || c.meaning;
          return '<p><b>/' + esc(c.name) + '</b>　' + esc(detail) + (c.aliases ? '（/' + esc(c.aliases) + '）' : '') + '</p>';
        });
        MH.modal({ title: '对话命令', body: '<div class="glist">' + rows.join('') +
          '<p><b>/goal</b>　指定本轮任务目标（已绑定 Codex 原生会话可读写线程目标，其余通过本轮提示执行）</p>' +
          '<p><b>/swarm</b>　单独选择 Antigravity 成员并填写蜂群任务（发送前核对本次 ACP 会话声明）</p>' +
          '<p><b>/ssh</b>　选择并附带已录入的 SSH 主机给 AI（仅附带白名单主机资料，不自动建立远端连接）</p>' +
          '<p><b>/plugins</b>　打开插件、应用软件、Skill 与 MCP 管理页</p>' +
          '<p><b>/schedule</b>　新建或查看定时任务（支持 /schedule &lt;任务内容&gt;、/schedule list 或 /cron）</p>' +
          '<p><b>/team</b>　交给团队接力；<b>/team-new &lt;任务&gt;</b> 提议协作团队</p>' +
          '<p>提示指令（如 /plan、/review、首轮/群聊 /goal）通过本轮提示生效，不改变文件权限；/compact、/fork 仅走原生入口，不会降级为普通文本。</p></div>' }); return;
      }
      if (command.name === 'status') {
        consumeBasicCommand(command);
        const status = snapshot.session && M.sessionStatus(snapshot.session);
        const group = !!snapshot.memberId || snapshot.needsMember;
        let memberRow = '';
        if (snapshot.memberId) {
          const selected = snapshot.commandSession;
          const aggregate = selected && selected === snapshot.session && Object.keys(selected.groupLanes || {}).length > 0;
          const ownStatus = selected && !aggregate ? M.sessionStatus(selected) : null;
          const label = !snapshot.commandSessionId ? '尚未建立成员会话'
            : !ownStatus || snapshot.coldLane && ownStatus.key === 'idle' ? '尚未收到成员活动状态' : ownStatus.label;
          const member = spaceOf()?.members?.find(m => m.id === snapshot.memberId);
          memberRow = '<p>成员状态（' + esc(member?.name || snapshot.memberId) + '）：' + esc(label) + '</p>';
        }
        MH.modal({ title: '当前对话状态', body: '<p>智能体：' + esc(snapshot.engine ? MH.engineName(snapshot.engine) : '团队') + '</p><p>项目：' + esc(st.project || '未选择') + '</p><p>模型：' + esc(st.model || '引擎默认') + '</p><p>下一回合：' + esc(st.collaborationMode === 'plan' ? '计划模式（实验功能）' : st.collaborationMode === 'default' ? '正常模式' : '引擎默认模式') + '</p>' + memberRow + '<p>' + (group ? '群聊状态' : '状态') + '：' + esc(status ? status.label : '尚无会话') + '</p><p>上下文与 Token 详情可在输入栏圆环中查看。</p>' }); return;
      }
      if (command.name === 'model' || command.name === 'effort') {
        if (!snapshot.engine) { setError('团队模型与强度请在成员设置中选择'); return; }
        consumeBasicCommand(command);
        const anchor = el.querySelector('[data-cmp="model"]') || cardEl;
        if (command.name === 'model') await modelMenu(anchor); else effortMenu(anchor);
        return;
      }
      if (command.name === 'permissions') {
        const spNow = typeof spaceOf === 'function' ? spaceOf() : null;
        const mem = typeof curMember === 'function' ? curMember() : null;
        const anchor = el.querySelector('[data-cmp="mode"]') || el.querySelector('[data-cmp="add"]') || cardEl;
        consumeBasicCommand(command);
        if (mem) {
          memberInfoMenu(anchor, mem, '执行权限');
        } else if (spNow && st.groupAll) {
          if (SP && typeof SP.openMemberManager === 'function') SP.openMemberManager(spNow.id);
          else if (SP && typeof SP.openEditor === 'function') SP.openEditor(spNow.id);
          else setError('群聊成员的执行权限请在团队成员设置中修改');
        } else {
          modeMenu(anchor);
        }
        return;
      }
      if (command.name === 'plan') {
        if (local) { setError('当前演示模式不支持计划模式'); return; }
        const catalog = await loadCommandDirectory(true, snapshot);
        if (epoch !== commandEpoch || !sameCommandContext(snapshot)) return;
        const option = catalog && catalog.commands.find(c => c.name === 'plan' && (c.kind === 'configuration' || c.kind === 'workflow'));
        const modes = option && Array.isArray(option.modes) ? option.modes.filter(id => ['plan', 'default'].includes(id)) : [];
        if (snapshot.engine === 'codex') {
          if (!option || option.supported !== true || option.enabled !== true || !modes.includes('plan') || !modes.includes('default')) { setError(option && option.reason || '当前引擎未确认支持原生计划模式'); return; }
          if (command.rest.trim()) {
            if (input.value !== command.raw) return false;
            if (st.sending) { setError('当前任务仍在提交，计划任务未发送，草稿已保留'); return false; }
            st.collaborationMode = 'plan'; persistChoice(); consumeBasicCommand(command);
            const inSubmitAttempt = !!(commandOptions && commandOptions.inSubmitAttempt);
            const sentFrom = commandSnapshot(), sent = inSubmitAttempt
              ? await submitAttempt({ literalBody: true })
              : await submit({ literalBody: true });
            const unchanged = sentFrom.session ? sameCommandContext(sentFrom) : el.isConnected && commandSnapshot().intentKey === sentFrom.intentKey;
            if (sent !== true && unchanged && input.value === command.rest) { st.literalBody = false; input.value = command.raw; grow(); saveDraft(); renderBar(); }
            return sent === true;
          }
          consumeBasicCommand(command);
          const isPromptPlan = option.execution === 'prompt-plan';
          MH.menu.open(el.querySelector('[data-cmp="model"]') || cardEl, { label: '下一回合模式', side: 'top', width: 320, items: modes.map(id => ({ id, title: id === 'plan' ? '计划模式' : '正常模式', checked: st.collaborationMode === id, desc: id === 'plan' ? (isPromptPlan ? '通过本轮提示要求先规划任务，不改变文件权限。' : '实验功能；不等同于只读权限，不改变文件权限。' + (option.runtimeVerified === true ? '已由本机引擎确认支持' : '首次发送时由引擎确认，不支持会明确失败')) : '下一回合使用默认协作模式' })), onSelect: it => {
            if (epoch !== commandEpoch || !sameCommandContext(snapshot) || !modes.includes(it.id)) return;
            st.collaborationMode = it.id; persistChoice(); renderBar();
            MH.toast(it.id === 'plan' ? (isPromptPlan ? '下一回合将附加计划提示（不改变文件权限）' : '下一回合将使用计划模式（不改变文件权限）') : '下一回合将使用正常模式');
          } });
          return;
        }
        if (!option || option.supported !== true || option.enabled !== true) { setError(option && option.reason || '当前智能体暂不支持计划模式'); return; }
        if (command.rest.trim()) {
          if (input.value !== command.raw) return false;
          if (st.sending) { setError('当前任务仍在提交，计划任务未发送，草稿已保留'); return false; }
          const inSubmitAttempt = !!(commandOptions && commandOptions.inSubmitAttempt);
          return inSubmitAttempt ? await submitAttempt({ skipClientCommand: true }) : await submit({ skipClientCommand: true });
        }
        if (input.value === command.raw) {
          input.value = '/plan ';
          if (typeof input.setSelectionRange === 'function') input.setSelectionRange(6, 6);
          grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderBar();
          if (typeof input.focus === 'function') input.focus();
        }
        if (typeof MH.toast === 'function') MH.toast('已准备 /plan 提示指令（不改变文件权限），请输入任务目标后发送');
        return;
      }
      if (command.name === 'resume') {
        if (!MH.palette || typeof MH.palette.open !== 'function') { setError('历史任务搜索暂未就绪'); return; }
        consumeBasicCommand(command); MH.palette.open(); return;
      }
      if (command.name === 'skills' || command.name === 'mcp') {
        if (local) { setError('演示模式不会连接技能或 MCP'); return; }
        consumeBasicCommand(command); await integrationMenu(command.name); return;
      }
      if (command.name === 'diff' || command.name === 'rename' || command.name === 'copy') {
        if (!snapshot.session) { setError('此命令需要已有会话，不会自动创建新会话'); return; }
        if (command.name === 'diff') {
          if (!MH.panel || typeof MH.panel.open !== 'function') { setError('变更面板暂未就绪'); return; }
          consumeBasicCommand(command); MH.panel.open(snapshot.session.id, 'changes'); return;
        }
        if (command.name === 'rename') {
          if (typeof MH.renameSession !== 'function') { setError('重命名入口暂未就绪'); return; }
          consumeBasicCommand(command); MH.renameSession(snapshot.session); return;
        }
        const reply = (snapshot.session.messages || []).slice().reverse().find(m => m.role === 'agent' && m.status === 'completed' && !m.error && typeof m.text === 'string' && m.text.trim() && m.type !== 'native_notice' && !['native_notice', 'native_command'].includes(m.kind));
        const copy = MH.copyText || (MH.md && MH.md.copyText);
        if (!reply) { setError('当前会话还没有已完成的回复可复制'); return; }
        if (typeof copy !== 'function') { setError('复制功能暂未就绪'); return; }
        try { const copied = await copy(reply.text); if (copied === false) throw new Error('复制失败，草稿已保留'); if (epoch === commandEpoch && sameCommandContext(snapshot)) { consumeBasicCommand(command); MH.toast('已复制最近一条完成的回复', { icon: 'check-circle' }); } }
        catch (err) { if (epoch === commandEpoch && sameCommandContext(snapshot)) setError(err.message || '复制失败，草稿已保留'); }
        return;
      }
      if (command.name === 'new') {
        consumeBasicCommand(command);
        if (MH.actions && MH.actions['new-task']) MH.actions['new-task'](); else MH.go('#/home');
        return;
      }
      if (command.name === 'review' && !local) {
        const cachedWf = workflowCommands().find(c => c.name === 'review' && c.supported === true && c.enabled === true);
        if (cachedWf) {
          if (input.value !== command.raw) return false;
          const inSubmitAttempt = !!(commandOptions && commandOptions.inSubmitAttempt);
          return inSubmitAttempt ? await submitAttempt({ skipClientCommand: true }) : await submit({ skipClientCommand: true });
        }
      }
      if (!snapshot.session) { setError('此命令需要已有会话，不会自动创建新会话'); return; }
      if (!snapshot.engine && command.name !== 'stop') { setError('请先选择一位成员再执行原生命令'); return; }
      if (local) { setError('当前演示模式不执行此命令'); return; }
      if (commandPending && command.name !== 'stop') { setError('上一条命令尚未结束，草稿已保留'); return; }
      const current = () => epoch === commandEpoch && sameCommandContext(snapshot);
      let dispatched = false;
      let triggerFollowUp = false;
      try {
        if (command.name === 'stop') {
          const stopped = await M.stop(snapshot.session.id);
          if (stopped && stopped.confirmed === false) throw new Error(stopped.error || '尚未确认任务已停止，草稿已保留');
          if (current()) consumeBasicCommand(command);
          return;
        }
        if (!snapshot.nativeId && !snapshot.coldLane) throw new Error('此命令需要已有的原生会话，不会创建新上下文');
        commandPending = true;
        const catalog = await loadCommandDirectory(true);
        if (!current() || input.value !== command.raw) return;
        if (!catalog) throw (commandCatalog && commandCatalog.error) || new Error('未能确认原生命令支持情况');
        const available = catalog.commands.find(c => c.name === command.name && c.kind === 'native');
        if (!available || available.supported !== true || available.enabled !== true || !matchesCommandBinding(snapshot, catalog)) throw new Error(available && available.reason || '当前引擎未提供可执行的原生命令');
        if (isCompact && hasFollowUp) {
          if (typeof MH.toast === 'function') MH.toast('正在压缩上下文，完成后将自动发送后续内容…');
        } else {
          // 派发原生命令时立即清空输入框，让停止按钮生效且不再残留 /compact；仅在未中断的派发失败且用户未输入新草稿时恢复
          consumeBasicCommand(isCompact ? { raw: command.raw, rest: '' } : command);
          dispatched = true;
        }
        const result = await MH.api.post('/api/sessions/' + encodeURIComponent(snapshot.commandSessionId) + '/commands', { engine: snapshot.engine, command: command.name, expectedBinding: catalog.binding,
          ...(catalog.identity ? { expectedCatalogIdentity: catalog.identity } : {}) });
        if (!current()) return;
        if (!result || !result.command || result.command.name !== command.name || result.command.status !== 'completed') {
          const failErr = new Error(result && result.command && (result.command.error || result.command.reason) || (result?.command?.status === 'interrupted' ? '原生命令已停止' : '原生命令尚未确认完成，草稿已保留'));
          failErr.commandStatus = result?.command?.status || null;
          throw failErr;
        }
        dispatched = false;
        if (isCompact && hasFollowUp) {
          if (input.value !== command.raw) {
            if (typeof MH.toast === 'function') MH.toast('原生上下文已压缩（草稿已修改，未自动发送）');
            return true;
          }
          input.value = followUpText;
          grow();
          if (typeof syncSlashVisual === 'function') syncSlashVisual();
          saveDraft();
          renderBar();
          if (!hasCompactFollowUp(followUpText)) {
            if (typeof MH.toast === 'function') MH.toast(available.advertised ? ('/' + command.name + ' 已完成') : '原生上下文已压缩', { icon: 'check-circle' });
            return true;
          }
          if (st.sending) {
            setError('原生上下文已压缩，但当前任务仍在提交，后续内容未自动发送，草稿已保留');
            return false;
          }
          if (typeof MH.toast === 'function') MH.toast('原生上下文已压缩，正在发送后续内容…', { icon: 'check-circle' });
          triggerFollowUp = true;
        } else if (available.advertised) {
          MH.toast('/' + command.name + ' 已完成', { icon: 'check-circle' });
        } else if (command.name === 'fork') {
          const id = result.command.forkSessionId;
          if (typeof id !== 'string' || !id || id === snapshot.session.id) throw new Error('原生分支未返回独立会话索引，草稿已保留');
          if (typeof M.refreshSessions !== 'function') throw new Error('分支已创建，但会话目录尚未就绪，请从历史记录打开');
          await M.refreshSessions();
          if (!current()) return;
          if (!M.session(id)) throw new Error('分支已创建，但会话目录暂未读取到，请从历史记录打开');
          MH.go('#/task/' + encodeURIComponent(id));
        } else { MH.toast(command.name === 'review' ? '原生代码审查已完成' : '原生上下文已压缩', { icon: 'check-circle' }); }
      } catch (err) {
        if (current()) {
          if (dispatched && err?.commandStatus !== 'interrupted') restoreCommandDraft(command.raw);
          setError(err.message || '命令执行失败，草稿已保留');
        }
      }
      finally { if (command.name !== 'stop') commandPending = false; }
      if (triggerFollowUp) {
        const inSubmitAttempt = !!(commandOptions && commandOptions.inSubmitAttempt);
        return inSubmitAttempt && typeof submitAttempt === 'function'
          ? await submitAttempt({ skipClientCommand: false })
          : (typeof submit === 'function' ? await submit({ skipClientCommand: false }) : false);
      }
    }
    /* / 菜单复用当前绑定的目录快照，目录准备由工作上下文的变化触发。 */
    let extKey = null, extRecords = new Map(), extProfileError = '', lastCatalogWarm = 0, extGen = 0, extAbort = null, composerDestroyed = false;
    const resourceIndex = new Map();
    function resourceSteps() {
      const space = spaceOf();
      if (st.target.kind === 'agent') {
        const members = space?.members || [];
        const mentioned = members.filter(member => st.mentionAll || st.mentionedMemberIds?.includes(member.id));
        if (mentioned.length) return mentioned.map(member => ({ engine: member.engine, memberId: member.id }));
        if (space?.mode === 'free' && (st.groupAll || !st.memberId) && members.length)
          return members.map(member => ({ engine: member.engine, memberId: member.id }));
        return [{ engine: st.target.id, memberId: st.memberId }];
      }
      const team = teamById(st.target.id);
      return (team?.steps || []).map(step => space && MH._teams ? MH._teams.effectiveSpaceStep(step, space) : step);
    }
    function resourceBindingSession(steps, parent) {
      if (!parent || st.target.kind !== 'agent' || steps.length !== 1) return null;
      const step = steps[0];
      const space = spaceOf();
      if (space?.mode === 'free' || space?.mode === 'mention' && space.members?.length > 1 || Object.keys(parent.groupLanes || {}).length || parent.spaceId && !space)
        return memberBindingSessionId(space, parent, step.memberId, step.engine);
      return parent.engine === step.engine ? parent.id : null;
    }
    function resourceSessionId() {
      return (getSession() || (st.draftSession && M.session(st.draftSession)))?.id || null;
    }
    let slashRefreshScheduled = false;
    const resourceMenuOpen = () => el.isConnected && menuOpen && (st.mention?.kind === '/' || st.mention?.kind === '$' || st.mention?.kind === '/ssh');
    function refreshSlashMenu() {
      if (slashRefreshScheduled || !resourceMenuOpen()) return;
      slashRefreshScheduled = true;
      requestAnimationFrame(() => {
        slashRefreshScheduled = false;
        if (!resourceMenuOpen()) return;
        if (st.mention?.kind === '/ssh' && typeof openSshSlashMenu === 'function') openSshSlashMenu(st.mention.query);
        else openPromptMenu(st.mention.query);
        if (typeof syncSlashVisual === 'function') syncSlashVisual();
      });
    }
    function warmComposerCatalogs(force) {
      if (local || composerDestroyed) return;
      const steps = resourceSteps(), engines = [...new Set(steps.map(step => step.engine).filter(Boolean))];
      const sessionId = resourceSessionId(), project = st.project || null;
      const snapshot = commandSnapshot();
      const bindingSession = resourceBindingSession(steps, getSession() || (st.draftSession && M.session(st.draftSession)));
      // A selected page belongs to one recipient, even for two users of the same engine.
      if (st.browserSessionId && (bindingSession !== st.browserSessionId || snapshot.commandSessionId !== st.browserSessionId)) {
        st.browserSessionId = st.browserGeneration = null;
        st.mcpServerNames = st.mcpServerNames.filter(name => name !== 'mh_browser');
        persistChoice(); rememberDraft();
      }
      const browserTarget = snapshot.commandSessionId || (snapshot.memberId ? 'pending:' + snapshot.memberId : null);
      if (snapshot.session && thread && st.browserTarget !== browserTarget) {
        st.browserTarget = browserTarget;
        MH.emit('browser:target', { sessionId: opts.sessionId });
      }
      const key = JSON.stringify([snapshot.key, bindingSession, engines.map(engine => [engine, M.modelCatalogEpoch?.(engine)]), steps.map(step => [step.memberId, step.sourceConnectionId, step.sourceConnectionRevision])]);
      if ((snapshot.engine || snapshot.catalogEngine) && (force || commandCatalog?.key !== commandDirectoryKey(snapshot) || commandCatalog?.status === 'retired')) void loadCommandDirectory(!!force, snapshot).then(refreshSlashMenu);
      if (!force && extKey === key && (Date.now() - lastCatalogWarm < 65000 || [...extRecords.values()].some(row => row.preparing))) return;
      lastCatalogWarm = Date.now();
      for (const record of extRecords.values()) if (typeof clearTimeout === 'function') clearTimeout(record.expiryTimer);
      if (extAbort) { try { extAbort.abort(); } catch (_) {} extAbort = null; }
      const previous = extKey === key ? extRecords : new Map();
      extKey = key;
      const gen = ++extGen;
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      extAbort = ctrl;
      const signal = ctrl ? ctrl.signal : undefined;
      const records = extRecords = new Map();
      const isCurrent = () => !composerDestroyed && extGen === gen && extRecords === records && !(signal && signal.aborted);
      const isCancelledErr = (err) => !err || err.name === 'AbortError' || err.code === 'LOCAL_REQUEST_CANCELLED' || !isCurrent();
      resourceIndex.clear();
      extProfileError = '';
      const _catCache = typeof sharedCatalogCache !== 'undefined' ? sharedCatalogCache : null;
      const _profCache = typeof sharedProfileCache !== 'undefined' ? sharedProfileCache : null;
      const _cacheTtl = typeof SHARED_CATALOG_TTL_MS === 'number' ? SHARED_CATALOG_TTL_MS : 65000;
      if (M.loadResourceProfiles) {
        const profKey = JSON.stringify([project || '', sessionId || '']);
        const cachedProf = !force && _profCache ? _profCache.get(profKey) : null;
        if (!cachedProf || Date.now() - cachedProf > _cacheTtl) {
          if (_profCache) {
            _profCache.set(profKey, Date.now());
            if (_profCache.size > 48) _profCache.delete(_profCache.keys().next().value);
          }
          void M.loadResourceProfiles(project, sessionId).then(() => { if (isCurrent()) refreshSlashMenu(); }, error => {
            if (_profCache) _profCache.delete(profKey);
            if (isCurrent()) { extProfileError = error.message || '文件提示词读取失败'; refreshSlashMenu(); }
          });
        }
      }
      for (const engine of engines) {
        const binding = { engine, ...(project ? { project } : {}), ...(bindingSession ? { sessionId: bindingSession } : {}) };
        const cacheKey = JSON.stringify([engine, project || '', bindingSession || '', M.modelCatalogEpoch?.(engine) || 0]);
        const cached = !force && _catCache ? _catCache.get(cacheKey) : null;
        const cacheFresh = !!(cached && cached.data && (Date.now() - cached.at < _cacheTtl) &&
          !(cached.data.nativeExpiresAt != null && cached.data.nativeExpiresAt <= Date.now()));
        const record = { data: (cacheFresh ? cached.data : null) || previous.get(engine)?.data || null, bindingSession, error: '', preparing: !cacheFresh };
        records.set(engine, record);
        const apply = (data) => {
          if (data?.engine !== engine || project && M.normPath(data.project || '') !== M.normPath(project) || !Array.isArray(data.skills) || !Array.isArray(data.mcp)) throw Error('能力目录格式或引擎绑定无效');
          record.data = data;
          if (_catCache) {
            if (_catCache.size >= 48) _catCache.delete(_catCache.keys().next().value);
            _catCache.set(cacheKey, { data, at: Date.now() });
          }
          if (isCurrent()) {
            if (typeof clearTimeout === 'function') clearTimeout(record.expiryTimer);
            record.nativeExpiresAt = Number.isFinite(data.nativeExpiresAt) &&
              (data.mcp.some(row => row?.sessionOnly) || data.skills.some(row => row?.sessionOnly)) ? data.nativeExpiresAt : null;
            if (record.nativeExpiresAt > Date.now() && typeof setTimeout === 'function') {
              record.expiryTimer = setTimeout(() => {
                if (_catCache) _catCache.delete(cacheKey);
                if (!isCurrent() || !el.isConnected) return;
                resourceIndex.clear();
                refreshSlashMenu();
                if (typeof addMenu === 'function' && addMenu._active && typeof addMenu._active.refresh === 'function') addMenu._active.refresh();
                if (st.mcpServerNames.length) renderFiles();
              }, record.nativeExpiresAt - Date.now());
            }
            resourceIndex.clear();
            resourceEntries('skills'); resourceEntries('mcp');
            refreshSlashMenu();
            if (typeof addMenu === 'function' && addMenu._active && typeof addMenu._active.refresh === 'function') addMenu._active.refresh();
          }
        };
        if (cacheFresh) {
          apply(cached.data);
          record.promise = Promise.resolve();
          continue;
        }
        record.promise = (async () => {
          const reqOpts = signal ? { signal } : undefined;
          try {
            const cachedCatalog = await MH.api.get('/api/capability-catalog?' + new URLSearchParams(binding), reqOpts);
            if (!isCurrent()) return;
            apply(cachedCatalog);
          } catch (error) {
            if (isCancelledErr(error)) return;
            record.error = error.message || '能力目录缓存读取失败';
          }
          if (!isCurrent()) return;
          try {
            const preparedCatalog = await MH.api.post('/api/capability-catalog/prepare', binding, reqOpts);
            if (!isCurrent()) return;
            apply(preparedCatalog);
            record.error = '';
          } catch (error) {
            if (isCancelledErr(error)) return;
            if (error.status !== 409) record.error = error.message || '能力目录更新失败';
          }
          record.preparing = false;
          if (isCurrent()) {
            refreshSlashMenu();
            if (typeof addMenu === 'function' && addMenu._active && typeof addMenu._active.refresh === 'function') addMenu._active.refresh();
            if (el.isConnected && (st.skillNames.length || st.mcpServerNames.length)) renderFiles();
          }
        })();
      }
    }
    function resourceEntries(kind) {
      if (resourceIndex.has(kind)) return resourceIndex.get(kind).rows;
      const items = new Map(), team = st.target.kind === 'team';
      for (const [engine, record] of extRecords) {
        const engineSupports = M.capabilities(engine)?.[kind] !== false;
        for (const entry of record.data?.[kind] || []) {
          if (!entry?.name || entry.enabled === false || entry.sessionOnly && !record.bindingSession) continue;
          const expired = entry.sessionOnly && record.data.nativeExpiresAt != null && record.data.nativeExpiresAt <= Date.now();
          const available = !expired && entry.available !== false && !entry.runtimeBlocked && (engineSupports || entry.runtimeSource === true);
          const confirmedTools = kind === 'mcp' && available && entry.runtimeSource === true && record.bindingSession &&
            record.data.status === 'ready' && ['reported', 'partial'].includes(entry.toolEvidence) && Array.isArray(entry.tools) && entry.tools.length > 0;
          let item = items.get(entry.name);
          if (!item) {
            const tools = Array.isArray(entry.tools) ? entry.tools.slice(0, 8).join('、') : '';
            const toolCount = Array.isArray(entry.tools) ? entry.tools.length : 0;
            const pendingTools = record.data.nativeStatus === 'not_exposed' ? '此接入未提供会话工具清单' : '工具待会话确认';
            const evidence = kind === 'mcp' ? tools ? (toolCount + ' 个工具：' + tools + (toolCount > 8 ? ' 等' : '')) : pendingTools : '';
            item = { slug: entry.name, title: entry.displayName || entry.originalName || entry.name, src: entry.sourceLabel || entry.source || '',
              source: entry.source || '', runtimeSource: entry.runtimeSource === true, sessionOnly: entry.sessionOnly === true,
              transport: entry.transport || '', desc: [entry.description, evidence].filter(Boolean).join(' · '), engines: [], reasons: [] };
            items.set(entry.name, item);
          }
          if (available) item.engines.push(engine);
          else if (expired) item.reasons.push('会话目录已过期，重新读取后可选');
          else if (entry.reason) item.reasons.push(entry.reason);
          if (confirmedTools) item.confirmedTools = true;
          if (kind === 'mcp' && !team && entry.sessionOnly && available) {
            for (const tool of entry.toolChoices || []) if (tool.name && tool.displayName) items.set(tool.name, {
              slug: tool.name, title: tool.displayName, src: item.title, source: entry.source || '', runtimeSource: true, sessionOnly: true,
              desc: '当前会话 MCP 工具', engines: [engine], reasons: [], toolChoice: true, confirmedTools
            });
          }
        }
      }
      const recipients = team ? [] : resourceSteps();
      for (const [name, item] of items) {
        if (recipients.length > 1 && !recipients.every(member => item.engines.includes(member.engine))) {
          items.delete(name);
          continue;
        }
        item.disabled = !item.engines.length;
        item.detail = [item.src, team && item.engines.map(MH.engineName).join('、'), item.engines.length ? item.desc : item.reasons.join(' · ') || '当前智能体无法调用'].filter(Boolean).join(' · ');
        item.slugLower = item.slug.startsWith('mhcap_') ? '' : item.slug.toLowerCase();
        item.titleLower = String(item.title || '').toLowerCase();
        item.nameKey = (item.slugLower + ' ' + item.titleLower).trim();
        item.detailKey = item.detail.toLowerCase();
      }
      const rows = [...items.values()];
      resourceIndex.set(kind, { rows, items });
      return rows;
    }
    function resourceByName(kind, name) {
      resourceEntries(kind);
      return resourceIndex.get(kind).items.get(name);
    }
    function stepResourceKey(name, step, index) {
      return '@step:' + JSON.stringify([name, st.target.id, index, step.engine, step.memberId || null, step.role || '']);
    }
    function resourceSelection(value) {
      if (value.startsWith('@step:')) {
        try {
          const [name, team, index, engine, member, role] = JSON.parse(value.slice(6));
          return { name, team, index, engine, member, role };
        } catch { return { name: value, invalid: true }; }
      }
      return { name: value };
    }
    function chooseResourceTarget(field, entry, done) {
      if (st.target.kind !== 'team') { done(entry.slug); return; }
      const scope = extKey, steps = resourceSteps();
      const choices = steps.flatMap((step, index) => entry.engines.includes(step.engine) ? [{
        id: stepResourceKey(entry.slug, step, index), title: '第 ' + (index + 1) + ' 步 · ' + (step.role || MH.engineName(step.engine)),
        desc: MH.engineName(step.engine), checked: st[field].includes(stepResourceKey(entry.slug, step, index))
      }] : []);
      if (!choices.length) { setError('当前团队没有可使用该资源的成员'); return; }
      const incomplete = steps.some(step => !extRecords.get(step.engine)?.data || extRecords.get(step.engine).data.status === 'cold');
      openMenu([{ type: 'label', title: entry.title + ' · 分配给' }, { id: entry.slug, title: '所有兼容步骤', checked: st[field].includes(entry.slug),
        disabled: incomplete, meta: incomplete ? '<span class="cmp-mean">等待其他成员目录</span>' : '' }, ...choices], it => {
        if (scope === extKey) done(it.id);
      });
    }
    function teamRequirements(steps, skills, mcp) {
      const required = steps.map(step => ({
        skillNames: [...new Set(step.requirements?.skillNames || [])],
        mcpServerNames: [...new Set(step.requirements?.mcpServerNames || [])]
      }));
      for (const [field, names] of Object.entries({ skillNames: skills, mcpServerNames: mcp })) {
        for (const value of names) {
          const { name, index } = resourceSelection(value);
          const entry = resourceByName(field === 'skillNames' ? 'skills' : 'mcp', name);
          if (index === undefined && steps.some(step => !extRecords.get(step.engine)?.data || extRecords.get(step.engine).data.status === 'cold')) {
            throw Error('尚未取得所有成员的能力目录，请稍后再试或指定已确认的步骤');
          }
          const compatible = steps.map((step, i) => entry?.engines.includes(step.engine) && (index === undefined || stepResourceKey(name, step, i) === value));
          if (!compatible.some(Boolean)) throw Error('所选步骤当前无法使用 ' + (entry?.title || name) + '，请检查能力目录或重新分配');
          compatible.forEach((match, i) => { if (match && !required[i][field].includes(name)) required[i][field].push(name); });
        }
      }
      return required;
    }
    function resourceMatchRank(row, query) {
      if (!query) return 0;
      if (row.toolChoice) return row.titleLower.includes(query) ? (row.titleLower.startsWith(query) ? 0 : 1) : -1;
      if (row.slugLower.startsWith(query) || row.titleLower.startsWith(query)) return 0;
      if (row.nameKey.includes(query)) return 1;
      if (/^[a-z0-9:_.-]+$/.test(query)) return -1;
      return row.detailKey.includes(query) ? 2 : -1;
    }
    function openPromptMenu(q) {
      const query = q.toLowerCase(), hit = value => !query || value.toLowerCase().includes(query);
      const marker = st.mention;
      const sp = spaceOf();
      const isSkillTrigger = marker?.kind === '$';
      const activeTab = isSkillTrigger ? 'skills' : (typeof slashTab === 'string' ? slashTab : 'all');
      const miIcon = (name, tone) => '<span class="cmp-mi-ic' + (tone ? ' is-' + tone : '') + '" aria-hidden="true">' + MH.icon(name) + '</span>';
      const badge = (text, tone) => text ? '<span class="cmp-badge' + (tone ? ' is-' + tone : '') + '" title="' + esc(text) + '">' + esc(text) + '</span>' : '';
      const snap = commandSnapshot();
      const activeEngine = snap.engine;
      if (!isSkillTrigger) ensureMenuCommandDirectory(snap);
      if (typeof extKey !== 'undefined' && !extKey && typeof warmComposerCatalogs === 'function') warmComposerCatalogs();
      const sourceAffinity = (row) => {
        if (row.runtimeSource || row.sessionOnly) return row.confirmedTools ? -2 : -1;
        const src = String(row.source || '').toLowerCase();
        if (!src) return 1;
        if (activeEngine && (src === activeEngine || src.startsWith(activeEngine + '-'))) return 0;
        if (src === 'mh-project' || src.endsWith('-project')) return 0;
        if (src === 'mh' || src === 'agents' || src.startsWith('mh-custom-') || row.slug === 'mh_browser' || row.slug === 'mh_web') return 1;
        return 2;
      };
      const sessionId = resourceSessionId(), project = st.project;
      const scoped = !local && M.resourceProfiles?.(project, sessionId)?.prompts || [];
      const commandQuery = /^[a-z0-9:_.-]+$/.test(query);

      const prompts = isSkillTrigger ? [] : scoped.concat(M.prompts || []).filter(p => {
        if (!query) return true;
        const head = [p.cmd, p.name].filter(Boolean).join(' ').toLowerCase();
        if (head.includes(query)) return true;
        return !commandQuery && String(p.desc || '').toLowerCase().includes(query);
      }).slice(0, 20);
      const promptItems = prompts.map(p => ({
        id: 'prompt:' + p.id, title: p.name, desc: p.desc || '插入提示词模板',
        meta: badge(p.scope || '提示词', 'prompt'), icon: miIcon('file-text', 'prompt')
      }));

      const directory = commandCatalog?.key === commandDirectoryKey(snap) ? commandCatalog : null;
      const dirByName = new Map();
      if (directory?.status === 'ready' && Array.isArray(directory.data?.commands)) {
        for (const row of directory.data.commands) {
          if (row?.name && !dirByName.has(row.name)) dirByName.set(row.name, row);
        }
      }
      const promptExecBadge = (execution) => {
        if (execution === 'prompt-plan') return badge('计划提示', 'prompt');
        if (execution === 'prompt-review') return badge('审查提示', 'prompt');
        if (execution === 'prompt-goal') return badge('本轮目标', 'prompt');
        return badge('提示指令', 'prompt');
      };
      const cmds = isSkillTrigger ? [] : COMMANDS.filter(c => {
        if (c.unsupported && !query) return false;
        return hit(c.title + ' ' + c.keys);
      });
      if (query) {
        const rank = c => {
          const name = c.title.slice(1).split(' ', 1)[0].toLowerCase();
          return name === query ? 0 : name.startsWith(query) ? 1 : name.includes(query) ? 2 : 3;
        };
        cmds.sort((a, b) => rank(a) - rank(b));
      }
      const cmdItems = cmds.map(c => {
        const cmdName = c.id.slice(4);
        const dirCmd = dirByName.get(cmdName) || null;
        const extra = c.unsupported
          ? { disabled: true, desc: '尚未接通' }
          : (c.native || c.configuration)
            ? compactOption(cmdName, snap)
            : (dirCmd && (dirCmd.supported === false || dirCmd.enabled === false)
              ? { disabled: true, desc: dirCmd.reason || c.meaning, execution: dirCmd.execution, kind: dirCmd.kind }
              : { desc: dirCmd?.description || '', execution: dirCmd?.execution || 'client', kind: dirCmd?.kind || 'local' });
        const isSshCmd = c.id === 'cmd:ssh';
        const execKind = extra.execution || (c.native ? 'native-rpc' : 'client');
        const isPromptExec = /^prompt-/.test(execKind);
        const isNativeExec = !isPromptExec && (execKind === 'native-rpc' || execKind === 'native-acp' || (c.native && extra.kind !== 'workflow'));
        const metaTag = extra.pending ? badge('读取中')
          : extra.disabled ? badge('不可用', 'warn')
          : isSshCmd ? badge('SSH', 'ssh')
          : isPromptExec ? promptExecBadge(execKind)
          : isNativeExec ? badge('原生', 'native')
          : badge('命令', '');
        const iconTone = isSshCmd ? 'ssh' : isPromptExec ? 'prompt' : isNativeExec ? 'native' : 'cmd';
        return {
          id: c.id, title: c.title, desc: extra.desc || c.meaning,
          meta: metaTag,
          icon: miIcon(c.icon, iconTone),
          ...(extra.disabled ? { disabled: true } : {})
        };
      });

      const members = sp?.members?.filter(m => m.engine === 'antigravity') || [];
      const swarmQuery = !isSkillTrigger && !!query && hit('swarm 蜂群');
      const showSwarm = !isSkillTrigger && !local && (swarmQuery || st.target.kind === 'agent' && st.target.id === 'antigravity' || members.length > 0);
      const dirSwarm = dirByName.get('swarm') || null;
      const swarmItems = [];
      if (showSwarm && hit('swarm 蜂群')) {
        const agent = M.agents().find(a => a.id === 'antigravity');
        const unavailable = !agent || agent.state === 'missing' ? 'Antigravity 接入不可用'
          : agent.state === 'login' ? '请先登录 Antigravity' : '';
        const dirSwarmReason = dirSwarm && (dirSwarm.supported === false || dirSwarm.enabled === false) ? (dirSwarm.reason || '当前会话暂不支持蜂群命令') : '';
        const isLiveAcpSwarm = Boolean(dirSwarm && dirSwarm.kind === 'native' && dirSwarm.execution === 'native-acp' && dirSwarm.runtimeVerified);
        const targets = sp ? members : [null];
        if (!targets.length) swarmItems.push({
          id: 'swarm-unavailable', title: '/swarm', disabled: true,
          desc: dirSwarmReason || '当前团队没有 Antigravity 成员', meta: '<span class="cmp-badge is-warn" title="当前团队没有 Antigravity 成员">不可用</span>', icon: miIcon('users', 'swarm')
        });
        for (const member of targets) {
          const readOnly = thread && M.nativeHistoryReadOnly?.(getSession(), 'antigravity');
          const reason = unavailable || (readOnly ? '当前原生历史仅供查看' : '') || (!sp ? dirSwarmReason : (dirSwarm?.enabled === false && dirSwarm?.supported !== false ? dirSwarmReason : ''));
          swarmItems.push({
            id: member ? 'swarm-member:' + member.id : 'swarm-task', title: '/swarm · ' + (member?.name || 'Antigravity'),
            disabled: Boolean(reason), desc: reason || dirSwarm?.description || '使用当前草稿作为蜂群任务，发送前核对本次会话声明',
            meta: badge(reason ? '不可用' : '蜂群协作', reason ? 'warn' : (isLiveAcpSwarm ? 'native' : 'prompt')), icon: miIcon('users', 'swarm')
          });
        }
      }
      if (showSwarm && query && hit('swarm 蜂群') && snap.session && MH.panel?.open) {
        swarmItems.push({
          id: 'swarm-terminal', title: '在终端使用蜂群', desc: '打开右栏终端，选择 Antigravity CLI',
          meta: badge('终端'), icon: miIcon('terminal', 'cmd')
        });
      }

      const basicNativeNames = new Set(BASIC_COMMANDS.filter(c => c.native).map(c => c.name));
      const natives = !isSkillTrigger ? advertisedCommands()
        .filter(c => !(showSwarm && c.name === 'swarm') && !(basicNativeNames.has(c.name) && !c.argumentHint) && hit(commandQuery ? c.name : c.name + ' ' + (c.description || '')))
        .sort((a, b) => Number(b.name === query) - Number(a.name === query))
        .slice(0, 30) : [];
      const nativeEngineLabel = activeEngine ? MH.engineName(activeEngine) : '引擎';
      const nativeItems = natives.map(c => {
        const canPassthrough = c.promptPassthrough === true && c.execution === 'prompt-goal' && c.supported !== false;
        const effectiveEnabled = (c.supported !== false && c.enabled === true) || canPassthrough;
        const hint = (!canPassthrough && c.reason) || [c.description, c.argumentHint, !canPassthrough && !c.runtimeVerified && !c.nativeRpc && '执行时确认当前会话支持'].filter(Boolean).join(' · ');
        const tag = !effectiveEnabled ? badge(c.supported === false ? '不支持' : '不可用', 'warn')
          : canPassthrough ? promptExecBadge('prompt-goal')
          : badge(nativeEngineLabel + ' 原生', 'native');
        return {
          id: canPassthrough ? 'workflow:' + c.name : 'native:' + c.name, title: '/' + c.name, desc: hint || (canPassthrough ? '指定本轮目标，不设置线程目标' : nativeEngineLabel + ' 原生命令'),
          meta: tag, icon: miIcon(c.name === 'goal' ? 'sparkles' : 'slash', canPassthrough ? 'prompt' : 'native'),
          disabled: !effectiveEnabled
        };
      });

      // Workflow / prompt-directive commands (/goal in group chat or non-Codex engines, etc.)
      const nativeNames = new Set(natives.map(c => c.name));
      const cmdNames = new Set(cmds.map(c => c.id.slice(4)));
      const wfList = !isSkillTrigger && typeof workflowCommands === 'function' ? workflowCommands() : [];
      const workflowItems = [];
      if (!isSkillTrigger) {
        const seenWf = new Set();
        for (const c of wfList) {
          if (!c?.name || nativeNames.has(c.name) || cmdNames.has(c.name) || (showSwarm && c.name === 'swarm') || seenWf.has(c.name)) continue;
          if (!hit(commandQuery ? c.name : c.name + ' ' + (c.description || ''))) continue;
          seenWf.add(c.name);
          const wfDisabled = c.supported === false || c.enabled === false;
          const isPromptExec = /^prompt-/.test(c.execution || '');
          workflowItems.push({
            id: 'workflow:' + c.name,
            title: '/' + c.name + (c.argumentHint ? ' ' + c.argumentHint : ''),
            desc: wfDisabled ? (c.reason || '当前不可用') : (c.description || '提示指令'),
            meta: wfDisabled ? badge(c.supported === false ? '不支持' : '不可用', 'warn') : (isPromptExec ? promptExecBadge(c.execution) : badge('提示指令', 'prompt')),
            icon: miIcon(c.name === 'goal' ? 'sparkles' : 'slash', 'prompt'),
            disabled: wfDisabled
          });
        }
        // Offer /goal while the group/engine command directory is still loading; once ready, trust the backend catalog.
        if ((!directory || directory.status !== 'ready') && !nativeNames.has('goal') && !seenWf.has('goal') && !cmdNames.has('goal') && hit('goal 目标 mubiao')) {
          workflowItems.push({
            id: 'workflow:goal',
            title: '/goal',
            desc: sp && !activeEngine ? '指定本轮团队协作目标并请成员逐项验证' : '指定本轮目标并请智能体逐项验证',
            meta: promptExecBadge('prompt-goal'),
            icon: miIcon('sparkles', 'prompt')
          });
        }
      }

      // Custom plugin slash commands surfaced by GET /api/commands (source === 'custom-plugin')
      const pluginCmdList = !isSkillTrigger && typeof customPluginCommands === 'function' ? customPluginCommands() : [];
      const pluginCmdItems = [];
      if (!isSkillTrigger && pluginCmdList.length) {
        const seenPluginCmd = new Set();
        for (const c of pluginCmdList) {
          const rawName = String(c.name || '').replace(/^[/／]+/, '').trim();
          const lowName = rawName.toLowerCase();
          if (!rawName || seenPluginCmd.has(lowName)) continue;
          const hay = commandQuery ? rawName : [rawName, c.description, c.pluginName, '插件'].filter(Boolean).join(' ');
          if (!hit(hay)) continue;
          seenPluginCmd.add(lowName);
          const disabled = c.supported === false || c.enabled === false;
          const descText = disabled
            ? (c.reason || (c.supported === false ? '插件指令冲突或不受支持' : '当前插件指令不可用'))
            : [c.pluginName ? '来自「' + c.pluginName + '」' : '', c.description || '自定义插件斜杠指令'].filter(Boolean).join(' · ');
          pluginCmdItems.push({
            id: 'plugin-cmd:' + rawName,
            title: '/' + rawName + (c.argumentHint ? ' ' + c.argumentHint : ''),
            desc: descText,
            meta: disabled ? badge(c.supported === false ? '冲突/不可用' : '不可用', 'warn') : badge('插件指令', 'plugin'),
            icon: miIcon('plug', 'plugin'),
            disabled
          });
        }
      }

      // SSH hosts tab & inline SSH search in / menu (lazy-loaded only when relevant)
      const sshUi = !local && MH.sshUi ? MH.sshUi : null;
      const wantSshLoad = !isSkillTrigger && sshUi && (activeTab === 'ssh' || (query && (query.startsWith('ssh') || '主机 服务器'.includes(query))));
      if (wantSshLoad && typeof ensureSshHostsLoaded === 'function') void ensureSshHostsLoaded(false);
      const cachedSsh = !isSkillTrigger && sshUi && typeof sshUi.cachedHosts === 'function' ? sshUi.cachedHosts() : [];
      const sshHostQuery = query.startsWith('ssh') ? query.slice(3).replace(/^[\s:.-]+/, '') : query;
      const matchedSshHosts = !isSkillTrigger && sshUi ? cachedSsh.filter(h => {
        if (!sshHostQuery) return activeTab === 'ssh' || query.startsWith('ssh');
        const hay = [h.label, h.alias, h.host, h.user, h.remotePath, h.os, h.notes, ...(h.tags || [])].filter(Boolean).join(' ').toLowerCase();
        return hay.includes(sshHostQuery);
      }).slice(0, 20) : [];
      const attachedSshKeys = new Set((st.sshHosts || []).map(h => (typeof sshHostKey === 'function' ? sshHostKey(h) : String(h?.id || '')).toLowerCase()).filter(Boolean));
      const sshHostItems = matchedSshHosts.map(h => {
        const key = typeof sshHostKey === 'function' ? sshHostKey(h) : String(h.id || '');
        const tok = sshUi.hostToken ? sshUi.hostToken(h) : (h.alias || h.host);
        const title = sshUi.hostTitle ? sshUi.hostTitle(h) : (h.label || tok);
        const ep = sshUi.hostEndpoint ? sshUi.hostEndpoint(h) : ((h.user ? h.user + '@' : '') + h.host);
        const isSel = attachedSshKeys.has(key.toLowerCase());
        const srcTag = h.connected ? badge('已连接', 'mcp is-live') : badge(h.source === 'saved' ? '已录入' : 'SSH 配置', 'ssh');
        return {
          id: 'ssh-host:' + key,
          hostObj: h,
          title: '/ssh ' + tok,
          desc: [title !== tok ? title : '', ep, h.remotePath, h.notes].filter(Boolean).join(' · '),
          meta: (isSel ? badge('已附带', 'selected') : '') + srcTag,
          checked: isSel || undefined,
          icon: miIcon('server', 'ssh')
        };
      });

      const buildResourceSection = (kind, prefix, icon, tone) => {
        const field = kind === 'skills' ? 'skillNames' : 'mcpServerNames';
        const selectedList = Array.isArray(st[field]) ? st[field] : [];
        const matched = [];
        for (const row of resourceEntries(kind)) {
          const rank = resourceMatchRank(row, query);
          if (rank < 0) continue;
          const isSelected = selectedList.includes(row.slug);
          matched.push({ row, rank, affinity: sourceAffinity(row), isSelected });
        }
        if (matched.length > 1) {
          matched.sort((a, b) => a.rank - b.rank || (a.row.disabled ? 1 : 0) - (b.row.disabled ? 1 : 0)
            || a.affinity - b.affinity || (b.isSelected ? 1 : 0) - (a.isSelected ? 1 : 0)
            || a.row.title.length - b.row.title.length);
        }
        return matched.slice(0, 30).map(({ row, isSelected }) => {
          const teamNote = st.target.kind === 'team' && row.engines.length ? row.engines.map(MH.engineName).join('、') : '';
          const descText = [teamNote, row.engines.length ? row.desc : row.reasons.join(' · ') || '当前智能体无法调用'].filter(Boolean).join(' · ');
          const srcTag = row.runtimeSource
            ? badge(row.src || '当前会话', row.disabled ? 'warn' : row.confirmedTools ? 'mcp is-live' : tone)
            : badge(row.src || (kind === 'mcp' ? (row.transport ? 'MCP · ' + row.transport : 'MCP') : 'Skill'), row.disabled ? 'warn' : (sourceAffinity(row) <= 1 ? tone : ''));
          const selTag = isSelected ? badge('已选', 'selected') : '';
          return {
            id: prefix + row.slug,
            title: '/' + row.title,
            desc: descText || (kind === 'mcp' ? '已登记 MCP 服务器' : '已登记技能'),
            meta: selTag + srcTag,
            disabled: row.disabled,
            checked: isSelected || undefined,
            icon: miIcon(icon, tone)
          };
        });
      };
      const skillItems = buildResourceSection('skills', 'skill:', 'sparkles', 'skill');
      const mcpItems = isSkillTrigger ? [] : buildResourceSection('mcp', 'mcp:', 'plug', 'mcp');

      const counts = {
        all: cmdItems.length + swarmItems.length + nativeItems.length + workflowItems.length + pluginCmdItems.length + sshHostItems.length + skillItems.length + mcpItems.length + promptItems.length,
        cmd: cmdItems.length + swarmItems.length + nativeItems.length + workflowItems.length + pluginCmdItems.length,
        ssh: sshHostItems.length || cachedSsh.length,
        skills: skillItems.length,
        mcp: mcpItems.length,
        prompts: promptItems.length,
      };
      const showSec = (sec) => activeTab === 'all' || activeTab === sec;
      const items = [];
      const notices = [];
      if (directory?.data?.commandLimitReached && showSec('cmd')) {
        notices.push({ cls: 'is-info', text: '已达到原生命令目录上限，部分命令可能未列出。' });
      }
      const allowExtNotice = !(typeof dismissedCatalogNotice !== 'undefined' && dismissedCatalogNotice) && (activeTab === 'all' || activeTab === 'skills' || activeTab === 'mcp');
      if (allowExtNotice) {
        const enginePartial = [];
        const otherPartial = [];
        for (const [engine, row] of extRecords) {
          if (row.preparing) continue;
          const d = row.data;
          if (!d) continue;
          if (d.engineScopedPartial === true || (d.engineScopedPartial !== false && d.partial === true && (!Array.isArray(d.partialSources) || d.partialSources.length > 0))) {
            enginePartial.push(MH.engineName(engine));
          } else if (d.engineScopedPartial === false && d.partial === true) {
            otherPartial.push(MH.engineName(engine));
          }
        }
        if (enginePartial.length) {
          notices.push({ cls: 'is-info', dismissible: true, text: enginePartial.join('、') + ' 扩展目录仅部分读取，可在扩展页重试同步。', action: '去管理', href: '#/integrations' });
        } else if (otherPartial.length && (query || activeTab === 'skills' || activeTab === 'mcp')) {
          notices.push({ cls: 'is-info', dismissible: true, text: '其他引擎的扩展目录仅部分读取，当前智能体目录完整。', action: '去管理', href: '#/integrations' });
        }
      }
      for (const n of notices) {
        items.push({
          type: 'html',
          html: '<div class="cmp-menu-notice ' + n.cls + '">' + MH.icon('info', 'ic-sm') +
            '<span class="cmp-menu-notice-txt" title="' + esc(n.text) + '">' + esc(n.text) + '</span>' +
            (n.action ? '<button type="button" class="cmp-menu-notice-act" data-cmp-nav="' + esc(n.href) + '">' + esc(n.action) + ' →</button>' : '') +
            (n.dismissible ? '<button type="button" class="cmp-menu-notice-x" data-cmp-dismiss-notice aria-label="忽略提示">' + MH.icon('x', 'ic-xs') + '</button>' : '') +
            '</div>'
        });
      }

      if (showSec('cmd')) {
        if (nativeItems.length) items.push({ type: 'label', title: nativeEngineLabel + ' 原生命令' }, ...nativeItems);
        if (pluginCmdItems.length) items.push({ type: 'label', title: '插件指令' }, ...pluginCmdItems);
        if (cmdItems.length || swarmItems.length || workflowItems.length) items.push({ type: 'label', title: '命令' }, ...swarmItems, ...workflowItems, ...cmdItems);
      }
      if (showSec('ssh')) {
        if (sshHostItems.length) {
          items.push({ type: 'label', title: 'SSH 主机' }, ...sshHostItems);
        } else if (activeTab === 'ssh') {
          if (typeof sshHostsLoading !== 'undefined' && sshHostsLoading) {
            items.push({ type: 'html', html: '<div class="menu-empty cmp-files-loading"><span class="spinner spinner-sm"></span><span class="shimmer">正在读取已录入 SSH 主机…</span></div>' });
          } else {
            items.push({ type: 'html', html: '<div class="menu-empty">暂无已录入的 SSH 主机，点击下方可立即录入</div>' });
          }
        }
        if (activeTab === 'ssh' && sshUi) {
          items.push(
            { id: 'ssh-quick-add', title: '录入新 SSH 主机…', desc: '保存主机别名与地址，输入 /ssh 即可识别', icon: miIcon('plus', 'ssh'), meta: badge('新增', 'ssh') },
            { id: 'ssh-manage', title: '打开 SSH 工作区', desc: '管理主机终端、文件与端口隧道', icon: miIcon('terminal', 'cmd') }
          );
        }
      }
      if (showSec('skills') && skillItems.length) items.push({ type: 'label', title: 'Skill' }, ...skillItems);
      if (showSec('mcp') && mcpItems.length) items.push({ type: 'label', title: 'MCP' }, ...mcpItems);
      if (showSec('prompts') && promptItems.length) items.push({ type: 'label', title: '提示词' }, ...promptItems);

      const errors = [...extRecords].filter(([, row]) => row.error).map(([engine, row]) => MH.engineName(engine) + ' · ' + row.error);
      if (directory?.status === 'error') errors.push(directory.error?.message || '原生命令目录读取失败');
      if (extProfileError) errors.push(extProfileError);
      if (errors.length) items.push({
        id: 'refresh-catalog', title: '重新读取能力目录', desc: errors.join('；'),
        meta: badge('重试', 'warn'), icon: miIcon('refresh-cw', 'cmd')
      });
      if (!items.some(item => item.id && item.id !== 'refresh-catalog')) {
        const pending = directory?.status === 'loading' || [...extRecords.values()].some(row => row.preparing);
        items.unshift({ type: 'html', html: '<div class="menu-empty">' + (pending ? '正在后台更新能力目录' : '当前目录没有匹配的命令、SSH 主机、提示词、Skill 或 MCP') + '</div>' });
      }

      const tabSpecs = isSkillTrigger
        ? [['skills', 'Skill']]
        : (sshUi ? [['all', '全部'], ['cmd', '命令'], ['ssh', 'SSH'], ['skills', 'Skill'], ['mcp', 'MCP'], ['prompts', '提示词']]
          : [['all', '全部'], ['cmd', '命令'], ['skills', 'Skill'], ['mcp', 'MCP'], ['prompts', '提示词']]);
      const headerHtml = counts.all > 0 || !isSkillTrigger
        ? '<div class="cmp-slash-tabs" role="tablist" aria-label="能力分类" data-glide="pill" data-glide-key="cmp-slash-tabs">' + tabSpecs.map(([k, lbl]) =>
          '<button type="button" class="cmp-slash-tab' + (activeTab === k ? ' is-on' : '') + '" role="tab" aria-selected="' + (activeTab === k) + '" data-tab="' + k + '">' +
          esc(lbl) + (counts[k] > 0 ? '<span class="cmp-slash-tab-n">' + counts[k] + '</span>' : '') + '</button>'
        ).join('') + '</div>'
        : '';
      const selCount = (st.skillNames?.length || 0) + (st.mcpServerNames?.length || 0) + (st.sshHosts?.length || 0);
      const ctxLabel = (activeEngine ? MH.engineName(activeEngine) : (sp ? sp.name : '工作台')) + (selCount ? ' · 已选 ' + selCount : '');
      const footerHtml = '<div class="cmp-menu-foot"><span class="cmp-menu-hints"><span><kbd>↑↓</kbd>选择</span><span><kbd>Enter</kbd>选用</span><span><kbd>/ssh</kbd>主机</span><span><kbd>$</kbd>技能</span><span><kbd>Esc</kbd>关闭</span></span><span class="cmp-menu-ctx">' + esc(ctxLabel) + '</span></div>';

      openMenu(items, it => {
        const id = String(it.id);
        if (id === 'refresh-catalog') { warmComposerCatalogs(true); return false; }
        if (id === 'ssh-quick-add') {
          const savedMt = st.mention ? { ...st.mention } : null;
          const savedEnd = input.selectionStart;
          const savedRaw = input.value;
          closeMention();
          MH.sshUi?.openQuickAdd?.({
            onSaved: saved => {
              if (typeof toggleSshHost === 'function') toggleSshHost(saved, { addOnly: true });
              const tok = MH.sshUi?.hostToken?.(saved) || saved.alias || saved.host;
              if (tok && !input.value.includes('/ssh ' + tok)) {
                const cur = input.value;
                if (savedMt && cur === savedRaw) {
                  const after = cur.slice(savedEnd);
                  const ins = after.startsWith(' ') ? '/ssh ' + tok : '/ssh ' + tok + ' ';
                  input.value = cur.slice(0, savedMt.start) + ins + after;
                  const caret = savedMt.start + ('/ssh ' + tok + ' ').length;
                  if (typeof input.setSelectionRange === 'function') input.setSelectionRange(caret, caret);
                } else {
                  input.value = (cur && !/\s$/.test(cur) ? cur + ' ' : cur) + '/ssh ' + tok + ' ';
                }
                grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderBar();
              }
              input.focus();
            }
          });
          return;
        }
        if (id === 'ssh-manage') { closeMention(); if (typeof MH.go === 'function') MH.go('#/ssh'); return; }
        if (id.startsWith('ssh-host:') && it.hostObj) {
          if (typeof toggleSshHost === 'function') toggleSshHost(it.hostObj, { addOnly: true });
          const tok = MH.sshUi?.hostToken?.(it.hostObj) || it.hostObj.alias || it.hostObj.host;
          replaceMention('/ssh ' + tok + ' ');
          input.focus();
          return;
        }
        if (id === 'swarm-task' || id.startsWith('swarm-member:')) {
          const mt = st.mention;
          const end = typeof input.selectionStart === 'number' && mt && input.selectionStart >= mt.start
            ? input.selectionStart
            : (mt && typeof mt.end === 'number' && mt.end >= mt.start ? mt.end : (mt ? mt.start + 1 + String(mt.query || '').length : 0));
          if (!mt || mt.kind !== '/' || input.value.slice(mt.start + 1, end) !== mt.query || spaceOf()?.id !== sp?.id) return;
          const memberId = id.startsWith('swarm-member:') ? id.slice(13) : null;
          if (memberId) {
            if (SP.member(spaceOf(), memberId)?.engine !== 'antigravity') { setError('成员接入已变更，请重新选择'); return; }
            setMember(memberId, true);
          } else if (!sp && (st.target.kind !== 'agent' || st.target.id !== 'antigravity')) {
            setTarget({ kind: 'agent', id: 'antigravity' }, true);
          }
          if (st.target.kind !== 'agent' || st.target.id !== 'antigravity' || (sp && st.memberId !== memberId)) return;
          const before = input.value.slice(0, mt.start);
          const after = input.value.slice(end);
          const inserted = after.startsWith(' ') ? '/swarm' : '/swarm ';
          input.value = before + inserted + after;
          const caret = mt.start + 7;
          if (typeof input.setSelectionRange === 'function') input.setSelectionRange(caret, caret);
          closeMention(); syncMentionsFromInput(); grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderAll(); input.focus();
          return;
        }
        if (id === 'swarm-terminal') {
          const session = commandSnapshot().session;
          if (session) MH.panel.open(session.id, 'workspace', { workspaceDoc: 'w:terminals' });
          return;
        }
        if (id.startsWith('workflow:') || id.startsWith('plugin-cmd:')) {
          const name = id.startsWith('plugin-cmd:') ? id.slice(11) : id.slice(9);
          st.literalBody = false;
          replaceMention('/' + name + ' ');
          input.focus();
          return;
        }
        if (id.startsWith('cmd:')) return runCommand(id);
        if (id.startsWith('native:')) {
          const name = id.slice(7);
          const collidesLocal = typeof BASIC_COMMANDS !== 'undefined' && BASIC_COMMANDS.some(c => c.name === name || (c.aliases && c.aliases.split(/\s+/).includes(name)));
          replaceMention((collidesLocal ? '/native:' : '/') + name + ' ');
          input.focus();
          return;
        }
        if (id.startsWith('prompt:')) {
          const p = scoped.find(row => row.id === id.slice(7));
          if (!p) { applyPrompt(M.prompt(id.slice(7)), true); return; }
          const scope = extKey, raw = input.value, mention = st.mention;
          void M.readResourceProfile(p, project, sessionId).then(prompt => {
            if (el.isConnected && extKey === scope && raw === input.value && st.mention === mention) applyPrompt(prompt, true);
          }, error => { if (el.isConnected && extKey === scope) setError(error.message); });
          return false;
        }
        const isSkill = id.startsWith('skill:'), field = isSkill ? 'skillNames' : 'mcpServerNames', name = id.slice(id.indexOf(':') + 1);
        const entry = resourceByName(isSkill ? 'skills' : 'mcp', name);
        if (!entry || entry.disabled) { setError('当前目标无法使用此资源'); return; }
        if (!isSkill && name === 'mh_browser' && singleBrowserTarget()) {
          const snapshot = commandSnapshot(), raw = input.value, mention = st.mention, end = input.selectionStart;
          const action = st.mcpServerNames.includes(name) ? closeSelectedBrowser() : enableBrowser(snapshot);
          action.then(() => {
            if (sameCommandContext(snapshot) && raw === input.value && st.mention === mention && input.selectionStart === end && input.selectionEnd === end) {
              replaceMention(''); rememberDraft();
            }
          }, err => { if (sameCommandContext(snapshot)) setError(err.message); });
          return false;
        }
        chooseResourceTarget(field, entry, key => {
          const idx = st[field].indexOf(key);
          if (idx >= 0 && st.target.kind !== 'team') st[field].splice(idx, 1);
          else if (idx < 0) st[field].push(key);
          replaceMention(''); persistChoice(); rememberDraft(); renderFiles(); renderBar();
        });
        return false;
      }, undefined, {
        header: headerHtml,
        footer: footerHtml,
        onTab: (nextTab) => {
          if (typeof slashTab !== 'undefined') slashTab = nextTab;
          openPromptMenu(st.mention ? st.mention.query : '');
        }
      });
    }
    function addCrossRef(ref, options) {
      if (local || !ref || !ref.id || !MH.crossSessionRef) return false;
      if (!Array.isArray(st.crossRefs)) st.crossRefs = [];
      if (st.crossRefs.some((x) => x && x.id === ref.id)) return false;
      const limit = MH.crossSessionRef.MAX_CROSS_REFS || 6;
      if (st.crossRefs.length >= limit) {
        if (!options?.silent) setError('一次最多附带 ' + limit + ' 个跨会话引用');
        return false;
      }
      const resolved = MH.crossSessionRef.resolveTarget(ref.id, ref.kind) || ref;
      st.crossRefs.push({ id: resolved.id, kind: resolved.kind, title: resolved.title });
      rememberDraft();
      renderFiles();
      renderBar();
      return true;
    }
    function removeCrossRef(id) {
      if (!id || !Array.isArray(st.crossRefs)) return;
      const before = st.crossRefs.length;
      st.crossRefs = st.crossRefs.filter((x) => x && x.id !== id);
      if (st.crossRefs.length !== before) {
        rememberDraft();
        renderFiles();
        renderBar();
        if (input && !input.disabled && typeof input.focus === 'function') input.focus();
      }
    }
    function openCrossRefMenu(q) {
      if (local || !MH.crossSessionRef) return closeMention();
      const curSid = thread ? opts.sessionId : (st.draftSession || null);
      const items = MH.crossSessionRef.buildMenuItems({
        currentSessionId: curSid,
        query: q,
        attachedIds: (st.crossRefs || []).map((x) => x && x.id).filter(Boolean),
      });
      openMenu(items, (it) => {
        const rawId = String(it?.id || '');
        if (!rawId.startsWith('cross-ref:')) return;
        const target = it.ref || MH.crossSessionRef.resolveTarget(rawId.slice(10));
        if (target) {
          addCrossRef(target);
          replaceMention('');
          input.focus({ preventScroll: true });
        }
      });
    }
    function openAtMenu(q) {
      const ql = q.toLowerCase();
      const items = [];
      const sp = typeof spaceOf === 'function' ? spaceOf() : null;
      const spMembers = sp && Array.isArray(sp.members) ? sp.members : [];
      if (spMembers.length) {
        const memItems = [];
        const allKw = '全体成员 所有人 all everyone quantichengyuan';
        if (spMembers.length >= 2 && (!ql || allKw.includes(ql))) {
          memItems.push({
            id: 'member-all',
            title: '全体成员',
            desc: '在开头点名可同时发给全部 ' + spMembers.length + ' 位成员',
            icon: MH.icon('users'),
            checked: !!st.mentionAll
          });
        }
        spMembers.forEach((m) => {
          const hay = [m.name, m.role, MH.engineName(m.engine), m.engine, m.engine === 'antigravity' && '反重力'].filter(Boolean).join(' ').toLowerCase();
          if (ql && !hay.includes(ql)) return;
          memItems.push({
            id: 'member:' + m.id,
            title: m.name,
            desc: [m.role, MH.engineName(m.engine), SP.modelLabel(m) || '默认模型'].filter(Boolean).join(' · '),
            icon: SP.avatar(m, 22),
            checked: !st.mentionAll && (st.mentionedMemberIds || []).includes(m.id)
          });
        });
        if (memItems.length) {
          items.push({ type: 'label', title: '团队成员（@ 后的内容发给该成员）' });
          memItems.forEach((it) => items.push(it));
          items.push({ type: 'sep' });
        }
      }
      if (local) { openMenu(items.concat([{ type: 'html', html: '<div class="menu-empty">演示模式不会读取项目文件。</div>' }]), onAtSelect); return; }
      items.push({ type: 'label', title: '引用项目文件' });
      items.push({ type: 'html', html: '<div class="menu-empty cmp-files-loading"><span class="spinner spinner-sm"></span><span class="shimmer">正在查找文件…</span></div>' });
      openMenu(items, onAtSelect);
      // 文件列表按输入异步查询
      clearTimeout(fileTimer);
      const seq = ++fileSeq;
      fileTimer = setTimeout(async () => {
        let files = [], note = '';
        try {
          const s = thread ? getSession() : await ensureSession({ quiet: true });
          if (!s) note = '先选择项目再引用文件';
          else { const r = await M.projectFiles(s.id, q); files = (r.files || []).slice(0, 8); if (!files.length) note = q ? '没有匹配的文件' : '项目里还没有文件'; }
        } catch (err) { note = err.message; }
        if (seq !== fileSeq || !st.mention || st.mention.kind !== '@') return;
        const fileItems = files.map((f) => {
          const p = typeof f === 'string' ? f : (f.path || f.relPath || f.name);
          return { id: 'file:' + p, title: MH.basename(p), desc: p, icon: MH.icon('file') };
        });
        const base = items.filter((x) => !(x.type === 'html' && x.html.includes('cmp-files-loading')));
        openMenu(base.concat(fileItems.length ? fileItems : [{ type: 'html', html: '<div class="menu-empty">' + esc(note) + '</div>' }]), onAtSelect);
      }, 160);
    }
    async function onAtSelect(it) {
      const id = String(it.id || '');
      const sp = typeof spaceOf === 'function' ? spaceOf() : null;
      if (id === 'member-all' && sp) {
        replaceMention('@全体成员 ');
        syncMentionsFromInput();
        input.focus({ preventScroll: true });
        return;
      }
      if (id.startsWith('member:') && sp) {
        const m = SP.member(sp, id.slice(7));
        if (!m) return;
        const start = st.mention?.start;
        replaceMention('@' + m.name + ' ');
        const prefix = syncMentionsFromInput();
        if (!['free', 'mention'].includes(sp.mode) && prefix?.end > start && prefix.members.length === 1 && prefix.members[0].id === m.id) setMember(m.id, true);
        input.focus({ preventScroll: true });
        return;
      }
      if (id.startsWith('cross-ref:')) {
        if (!local && MH.crossSessionRef) {
          const target = it.ref || MH.crossSessionRef.resolveTarget(id.slice(10));
          if (target) addCrossRef(target);
          replaceMention('');
          input.focus({ preventScroll: true });
        }
        return;
      }
      if (id.startsWith('agent:')) {
        setTarget({ kind: 'agent', id: id.slice(6) });
        replaceMention('');
        flash(MH.engineName(id.slice(6)) + ' 会接手这条消息');
      } else if (id.startsWith('file:')) {
        if (local) { setError('演示模式不会读取项目文件'); return; }
        const path = id.slice(5);
        replaceMention('');
        const maxCount = typeof ATT_MAX_COUNT === 'number' ? ATT_MAX_COUNT : 12;
        const maxImgCount = typeof ATT_MAX_IMAGE_COUNT === 'number' ? ATT_MAX_IMAGE_COUNT : Math.min(maxCount, 8);
        if (!st.refs.some((r) => r.path === path)) {
          if (st.files.length + st.refs.length >= maxCount) { setError('一次最多 ' + maxCount + ' 个附件'); return; }
          if (ATT_IMG_EXT.test(path) && st.files.concat(st.refs).filter((x) => isImageAttachment(x)).length >= maxImgCount) {
            setError('一次最多 ' + maxImgCount + ' 张图片');
            return;
          }
        }
        try {
          const s = thread ? getSession() : await ensureSession();
          const rec = await M.addReference(s.id, path);
          if (rec && rec.id && !st.refs.some((r) => r.id === rec.id)) st.refs.push(referenceMeta(rec, path));
          renderFiles();
          renderBar();
        } catch (err) { setError(err.message); }
      }
    }
    function flash(text) {
      if (typeof MH !== 'undefined' && typeof MH.toast === 'function') {
        MH.toast(text, { key: 'cmp-flash', position: 'top', duration: 1800 });
        return;
      }
      const n = document.createElement('div');
      n.className = 'cmp-flash';
      n.textContent = text;
      el.appendChild(n);
      const leaveMs = (MH.motion && MH.motion.reduced && MH.motion.reduced()) ? 0 : 180;
      setTimeout(() => {
        if (!n.isConnected) return;
        if (!leaveMs) { n.remove(); return; }
        n.classList.add('is-leaving');
        setTimeout(() => n.remove(), leaveMs);
      }, 1600);
    }

    /** 插入提示词：替换 /命令；按设置切换偏好的智能体与模型，并选中第一个变量 */
    function applyPrompt(p, fromSlash) {
      if (!p) return;
      const body = String(p.prompt || '');
      let insertedStart = null, insertedEnd = null;
      if (fromSlash && st.mention) {
        const mt = st.mention;
        const val = String(input.value || '');
        const end = typeof input.selectionStart === 'number' && input.selectionStart >= mt.start
          ? input.selectionStart
          : (typeof mt.end === 'number' && mt.end >= mt.start ? mt.end : mt.start + 1 + String(mt.query || '').length);
        input.value = val.slice(0, mt.start) + body + val.slice(end);
        insertedStart = mt.start;
        insertedEnd = mt.start + body.length;
        closeMention();
      } else {
        input.value = input.value.trim() ? input.value.replace(/\s*$/, '\n\n') + body : body;
        insertedEnd = input.value.length;
      }
      if (p.agent && settings.promptAutoAgent !== false && M.agents().some((a) => a.id === p.agent)) {
        setTarget({ kind: 'agent', id: p.agent }, true);
        if (p.model) { st.model = p.model; persistChoice(); }
      }
      grow();
      if (typeof syncSlashVisual === 'function') syncSlashVisual();
      input.focus();
      let selectedVar = false;
      if (settings.promptAutoFill !== false) {
        if (insertedStart != null) {
          VAR_RE.lastIndex = 0;
          const m = VAR_RE.exec(body);
          if (m && typeof input.setSelectionRange === 'function') {
            input.setSelectionRange(insertedStart + m.index, insertedStart + m.index + m[0].length);
            selectedVar = true;
          }
        } else {
          selectedVar = jumpVar(1, true);
        }
      }
      if (!selectedVar && typeof input.setSelectionRange === 'function') {
        const caret = insertedEnd != null ? insertedEnd : input.value.length;
        input.setSelectionRange(caret, caret);
      }
      renderAll();
      saveDraft();
    }

    /* ---------- 选择器菜单 ---------- */
    function setTarget(t, quiet) {
      piSelectionEpoch++;
      const changed = t.kind !== st.target.kind || t.id !== st.target.id;
      // A browser belongs to the engine that actually runs this conversation.
      // The host revokes that binding when the next engine starts; do not carry
      // its selection into an unsupported/new engine's draft.
      if (changed) st.mcpServerNames = st.mcpServerNames.filter(name => name !== 'mh_browser');
      if (st.target.kind === 'agent' && !st.memberId && !st.groupAll) enginePrefs[st.target.id] = { model: st.model, ...(st.modelExplicit ? { modelExplicit: true } : {}), effort: st.effort, ...(st.effortExplicit ? { effortExplicit: true } : {}), mode: st.mode, ...(st.modeExplicit ? { modeExplicit: true } : {}), sourceConnectionId: st.sourceConnectionId, sourceConnectionRevision: st.sourceConnectionRevision, ...(st.collaborationMode ? { collaborationMode: st.collaborationMode } : {}) };
      st.target = Object.assign({}, t);
      st.targetExplicit = true;
      const memberWas = st.memberId;
      if (spaceOf()) st.memberId = null;
      if (t.kind === 'agent') {
        if (changed || memberWas) {
          const s = getSession();
          const pref = thread && (enginePrefs[t.id] || (s && s.enginePrefs && s.enginePrefs[t.id]));
          applyAgentPrefs();
          if (pref) {
            // A session may override only one field, e.g. permission, for this engine.
            if (Object.hasOwn(pref, 'model')) {
              st.model = pref.model || null;
              st.effort = null;
              st.sourceConnectionId = pref.sourceConnectionId || null;
              st.sourceConnectionRevision = pref.sourceConnectionRevision ?? null;
            }
            if (Object.hasOwn(pref, 'effort')) st.effort = pref.effort || null;
            const prefHasMode = Boolean(pref.mode || pref.executionMode);
            const permHiddenNow = typeof composerPermHidden === 'function' && composerPermHidden();
            if (prefHasMode && (!permHiddenNow || pref.modeExplicit)) {
              st.mode = pref.mode || pref.executionMode;
              st.modeExplicit = Boolean(pref.modeExplicit || (!permHiddenNow && pref.executionMode));
            } else if (prefHasMode && permHiddenNow && pref.executionMode) {
              const resolvedGlobal = typeof resolveGlobalMode === 'function' ? resolveGlobalMode(t.id) : st.mode;
              if (resolvedGlobal !== 'full') st.mode = pref.executionMode;
            }
            st.collaborationMode = t.id === 'codex' && ['plan', 'default'].includes(pref.collaborationMode) ? pref.collaborationMode : null;
          }
          if (t.id === 'pi' && M.piBindingLocked(s)) { const binding = s.piBinding || s; st.sourceConnectionId = binding.sourceConnectionId; st.sourceConnectionRevision = binding.sourceConnectionRevision; st.model = binding.model; st.mode = s.executionMode || binding.executionMode; }
        }
        st.mode = M.normalizeExecutionMode(t.id, st.mode);
        if (changed || memberWas) { st.permAlert = false; st.permRecovery = null; }
        constrainToSpace();
        if (!local && t.id === 'pi') M.loadModelSources({ cached: true }).catch((err) => setError(err.message));
        modelDiscoveryIntent = true;
        if (!local) M.loadModels(t.id, st.project, st.sourceConnectionId, { discover: true });
      } else st.collaborationMode = null;
      if (changed && !historyCannotResume() && /原生会话仅供查看/.test(st.error || '')) setError('');
      persistChoice();
      // A deliberate choice of an agent while its team is loading remains
      // memberless when the space arrives or this conversation is remounted.
      if (thread && !spaceOf() && getSession()?.spaceId) {
        const saved = threadChoices.get(opts.sessionId);
        if (saved) saved.memberId = null;
      }
      renderAll();
      if (changed || memberWas) emitTargetChanged();
      if (!quiet && !input.disabled) input.focus();
    }
    let showMissing = false;
    function targetMenu(anchor, reopen) {
      const items = [{ type: 'label', title: '智能体' }];
      const all = M.agents(), missing = all.filter((a) => a.state === 'missing');
      const curReadOnly = historyCannotResume();
      const agentItem = (a) => {
        const tag = a.harness && a.harness.tagline;
        const roHere = !!(thread && typeof M.nativeHistoryReadOnly === 'function' && M.nativeHistoryReadOnly(getSession(), a.id));
        return ({
          id: 'agent:' + a.id, title: a.name, icon: MH.tile(a.id, 22, a.state === 'missing' ? 'is-offline' : ''),
          desc: roHere ? '此对话原生历史仅供查看，请选其他智能体继续' : curReadOnly && a.state === 'ok' ? '切换到此智能体即可继续当前项目对话' : a.state === 'ok' ? (tag || a.version || '已就绪') : a.note,
          checked: st.target.kind === 'agent' && st.target.id === a.id, disabled: a.state === 'missing',
          meta: roHere ? '<span class="status-text is-wait">仅历史</span>' : a.state === 'login' ? '<span class="status-text is-wait">需登录</span>' : ''
        });
      };
      all.filter((a) => a.state !== 'missing').forEach((a) => items.push(agentItem(a)));
      // 团队空间启用后，个人空间只交给单个智能体；团队相关的选择在左侧切换到团队后才出现
      const personalOnly = !local && SP && SP.supported();
      const teams = personalOnly ? [] : M.teams();
      if (personalOnly) { /* 不列协作团队 */ } else {
      items.push({ type: 'sep' }, { type: 'label', title: '协作团队' });
      if (teams.length) {
        teams.forEach((t) => items.push({
          id: 'team:' + t.id, title: t.name, icon: MH.tile('team', 22), desc: t.steps.map((s) => MH.engineName(s.engine) + (s.role ? ' ' + s.role : '')).join(' → '),
          checked: st.target.kind === 'team' && st.target.id === t.id
        }));
      } else {
        items.push({ type: 'html', html: '<div class="menu-empty">还没有团队。把几个智能体排成一条流水线，按顺序接力完成任务。</div>' });
      }
      items.push({ id: 'manage', title: teams.length ? '管理协作团队' : '创建协作团队', icon: MH.icon('users') });
      }
      if (missing.length) {
        items.push({ type: 'sep' }, { id: '__missing', title: '不可用（' + missing.length + '）', icon: MH.icon(showMissing ? 'chevron-down' : 'chevron-right'), desc: '未检测到命令行', keywords: missing.map((a) => a.name).join(' ') });
        if (showMissing) missing.forEach((a) => items.push(agentItem(a)));
      }
      MH.menu.open(anchor, {
        items, width: 300, side: 'top', align: 'end', maxHeight: 420, className: 'cmp-target-menu', reopen: !!reopen, label: personalOnly ? '选择智能体' : '选择智能体或团队', search: all.length + teams.length > 7, placeholder: personalOnly ? '搜索智能体' : '搜索智能体或团队',
        onSelect: (it) => {
          const id = String(it.id);
          if (id === '__missing') { showMissing = !showMissing; setTimeout(() => targetMenu(anchor.isConnected ? anchor : (cardEl.querySelector('[data-cmp="target"]') || anchor), true), 0); return false; }
          if (id === 'manage') { MH.go('#/teams'); return; }
          if (id.startsWith('agent:')) setTarget({ kind: 'agent', id: id.slice(6) });
          else if (id.startsWith('team:')) setTarget({ kind: 'team', id: id.slice(5) });
        }
      });
    }
    /** 读取目录会触发重绘，原来的胶囊已被替换：菜单改挂到新的同名胶囊上，否则会飘到窗口左上角 */
    function liveChip(anchor, kind) {
      if (anchor && anchor.isConnected) return anchor;
      return el.querySelector('[data-cmp="' + kind + '"]');
    }
    async function sourceMenu(anchor) {
      if (sourceLocked()) { bindingNotice(); return; }
      try {
        if (!local) await M.loadModelSources();
        if (!el.isConnected || st.target.id !== 'pi') return;
        anchor = liveChip(anchor, 'source');
        if (!anchor) return;
        const items = M.modelSources.map((s) => ({ id: s.id, title: s.name || s.id, desc: (s.executionTopology || 'Pi') + ' · ' + (s.hasCredential ? 'API Key 已设置' : '未设置 API Key'), checked: st.sourceConnectionId === s.id }));
        if (!items.length) items.push({ type: 'html', html: '<div class="menu-empty">暂无模型来源，请先在设置中添加。</div>' });
        MH.menu.open(anchor, { items, label: '选择模型来源', width: 320, side: 'top', onSelect: (it) => {
          if (sourceLocked()) { bindingNotice(); return; }
          piSelectionEpoch++;
          st.sourceConnectionId = it.id; st.sourceConnectionRevision = (M.modelSource(it.id) || {}).revision ?? null; st.model = null; st.effort = null;
          persistChoice(); renderAll(); if (!local) M.loadModels('pi', st.project, it.id, { discover: true });
        } });
      } catch (err) { setError(err.message); }
    }
    async function modelMenu(anchor) {
      const e = st.target.id;
      const menuMember = st.memberId;
      const lastRefusal = () => e === 'codex' ? MH.msg?.lastCodexModelRefusal?.(getSession(), menuMember) : null;
      modelDiscoveryIntent = true;
      const sourceId = st.sourceConnectionId, project = st.project;
      let menuAnchor = liveChip(anchor, 'model');
      if (!menuAnchor) return;
      const epoch = typeof M.modelCatalogEpoch === 'function' ? M.modelCatalogEpoch(e) : null;
      const sourceRevision = e === 'pi' && M.modelSource(sourceId) ? M.modelSource(sourceId).revision : null;
      let closed = false, menuElement = null, failure = '', signature = '', renderedItems = null;
      const disposers = [];
      const sameContext = () => el.isConnected && st.target.kind === 'agent' && st.target.id === e && st.sourceConnectionId === sourceId && st.project === project && st.memberId === menuMember
        && (epoch === null || M.modelCatalogEpoch(e) === epoch)
        && (sourceRevision === null || (M.modelSource(sourceId) || {}).revision === sourceRevision);
      const sameMenu = () => !closed && (!MH.menu.isOpen || MH.menu.isOpen()) && (!MH.menu.anchor || MH.menu.anchor() === menuAnchor);
      const current = () => sameMenu() && sameContext();
      function openVariantSubmenu(row, group) {
        if (!current() || !group || !group.variants || !group.variants.length) return;
        const refusal = lastRefusal();
        const subItems = [{ type: 'label', title: '思考强度 · Thinking effort' }].concat(
          group.variants.map((v) => ({
            id: v.model.id,
            title: MH.effortLabel(v.effortKey),
            disabled: v.model.id === refusal?.model,
            meta: '<span class="cmp-menu-effort-value is-dim">' + esc(v.effortEn) + '</span>',
            checked: st.model === v.model.id
          }))
        );
        MH.menu.openSubmenu(row, {
          items: subItems,
          width: 184,
          preferRight: true,
          alignRowTop: true,
          label: group.baseName + ' · 思考强度',
          onSelect: (it) => {
            if (!current()) { if (sameMenu()) MH.menu.close(true); return; }
            if (it.id === lastRefusal()?.model) return;
            if (sourceLocked()) { bindingNotice(); return; }
            if (e === 'codex') {
              const latest = M.modelCatalog(e, sourceId, project);
              if (latest?.identityVerification === 'pending' || !latest?.models?.some(m => m.id === it.id) ||
                  (typeof spaceAllows === 'function' && !spaceAllows(e, it.id, null, null))) { setError('模型目录或团队设置已变化，请重新选择'); return; }
            }
            st.model = it.id || null;
            st.modelExplicit = true;
            delete st.retryAfterModelRefusal;
            st.effort = null;
            st.effortExplicit = true;
            persistChoice();
            if (typeof persistThreadModelChoice === 'function') persistThreadModelChoice({ model: st.model, effort: null }).catch(() => {});
            renderBar();
            input.focus();
          }
        });
      }
      function effortFooter() {
        const list = (typeof effortsOf === 'function' ? effortsOf(e, st.model, sourceId, project) : []), cat = (typeof M.modelCatalog === 'function' ? M.modelCatalog(e, sourceId, project) : null) || {};
        const variantHit = e !== 'pi' && !list.length && MH.findModelVariantGroup ? MH.findModelVariantGroup(cat.models || [], st.model || cat.currentModel) : null;
        if (variantHit && variantHit.group) {
          const curTxt = variantHit.variant ? MH.effortLabel(variantHit.effortKey) : '选择档位';
          return {
            id: '__effort',
            title: '思考强度',
            meta: '<span class="cmp-menu-effort-value">' + esc(curTxt) + '</span>',
            desc: variantHit.baseName + ' · 悬停或点击切换档位',
            disabled: false,
            submenu: row => {
              if (current()) openVariantSubmenu(row, variantHit.group);
              else if (sameMenu()) { MH.menu.close(true); setError('智能体或接入配置已变化，请重新打开模型列表'); }
            }
          };
        }
        const staleSource = e === 'pi' && !!sourceId && typeof M.modelSource === 'function' && ((M.modelSource(sourceId) || {}).revision ?? null) !== (st.sourceConnectionRevision ?? null);
        const selected = (cat.models || []).find(model => model.id === (st.model || cat.currentModel));
        const fallback = e === 'pi' ? !staleSource && selected && list.includes(selected.defaultEffort) ? selected.defaultEffort : null
          : (!st.model || st.model === cat.currentModel) && list.includes(cat.currentEffort) ? cat.currentEffort : null;
        const effort = st.effort || fallback, pending = !!st.effort && (!list.includes(st.effort) || staleSource);
        return { id: '__effort', title: '思考强度', meta: '<span class="cmp-menu-effort-value">' + esc((effort ? MH.effortLabel(effort) : staleSource ? '待确认' : '默认') + (pending ? '（待确认）' : '')) + '</span>',
          desc: staleSource ? '模型来源版本已变化，请重新选择模型' : list.length ? '' : e === 'pi' ? st.model ? '查看可用档位与思考设置' : '请先选择模型' : '当前引擎未提供可调档位',
          disabled: e === 'pi' ? !st.model : !list.length && !st.effort,
          submenu: row => {
            if (current()) effortMenu(row, { submenu: true });
            else if (sameMenu()) { MH.menu.close(true); setError('智能体或接入配置已变化，请重新打开模型列表'); }
          } };
      }
      function itemsNow() {
        if (e === 'pi') {
          const items = [];
          const parent = getSession();
          const session = parent?.spaceId && st.memberId ? memberPiSession(parent, spaceOf(), st.memberId) : parent;
          const bound = M.piBindingLocked(session);
          for (const source of M.modelSources) {
            const usable = (source.models || []).filter(model => model.enabled !== false && !model.hidden && (typeof spaceAllows !== 'function' || spaceAllows('pi', model.id, source.id, source.revision)));
            if (source.enabled === false || !usable.length) continue;
            items.push({ type: 'label', title: source.name || source.id });
            for (const model of usable) items.push({ id: 'pi:' + JSON.stringify([source.id, model.id]),
              sourceId: source.id, sourceRevision: source.revision, modelId: model.id, title: model.name || model.id,
              desc: [model.name && model.name !== model.id ? model.id : '', bound ? ((session.piBinding || session).sourceConnectionId === source.id ? '同来源原位切换模型' : '切换来源并建立新执行绑定') : ''].filter(Boolean).join(' · '),
              checked: st.sourceConnectionId === source.id && st.model === model.id });
          }
          if (!items.length) items.push({ type: 'html', html: '<div class="menu-empty">' + esc(failure || (!M.modelSourcesLoaded && !local ? '正在读取已配置的模型…' : '先在模型来源中勾选可用模型。')) + '</div>' });
          items.push({ type: 'sep' }, { id: '__manage_models', title: '管理可用模型', icon: MH.icon('gear') }, effortFooter());
          return items;
        }
        const cat = M.modelCatalog(e, sourceId, project) || { status: 'loading', models: [] };
        const cur = cat.currentModel ? modelName(e, cat.currentModel, sourceId, project) : '';
        const reading = cat.status === 'loading' || cat.status === 'refreshing';
        const pendingCodex = e === 'codex' && cat.identityVerification === 'pending';
        const refusal = lastRefusal();
        const modelIssue = e === 'codex' && M.codexModelSelectionIssue?.(st.model, project);
        const status = failure || cat.error || modelIssue || (cat.identityVerification === 'pending' ? '已缓存模型名称，正在确认当前接入…' : reading ? (cat.models.length ? '正在更新模型目录…' : '正在读取模型目录…') : !cat.models.length ? '引擎尚未返回可用模型。' : '');
        const sp = typeof spaceOf === 'function' ? spaceOf() : null;
        const allowedList = cat.models.filter((m) => typeof spaceAllows !== 'function' || spaceAllows(e, m.id, null, null));
        const limitNote = sp && (sp.allowedModels || []).length ? [{ type: 'html', html: '<div class="menu-empty">只列出团队「' + esc(sp.name) + '」允许的模型' + (SP.isEnforced('allowedModels') ? '' : '（仅界面限制）') + '</div>' }] : [];
        const groupedList = MH.groupModelVariants ? MH.groupModelVariants(allowedList) : allowedList.map((m) => ({ isGroup: false, model: m }));
        const modelRows = groupedList.map((entry) => {
          if (entry.isGroup) {
            const activeVar = entry.variants.find((v) => v.model.id === st.model) || null;
            const effortMeta = activeVar
              ? '<span class="cmp-menu-effort-value is-on">' + esc(MH.effortLabel(activeVar.effortKey)) + '</span>'
              : '<span class="cmp-menu-effort-value is-dim">' + entry.variants.length + ' 档强度</span>';
            return {
              id: '__vg:' + entry.key,
              disabled: pendingCodex,
              title: entry.baseName,
              keywords: entry.baseName + ' ' + entry.variants.map((v) => v.model.id + ' ' + v.model.name + ' ' + v.effortEn + ' ' + MH.effortLabel(v.effortKey)).join(' '),
              checked: !!activeVar,
              meta: (entry.isDefault ? '<span class="mi-pill">推荐</span>' : '') + effortMeta,
              submenu: (row) => openVariantSubmenu(row, entry)
            };
          }
          const m = entry.model;
          const d = m.description || '';
          const zh = /[一-鿿]/.test(d);
          const refused = m.id === refusal?.model;
          return { id: m.id, title: m.name || m.id, disabled: pendingCodex || refused, desc: refused ? '上次运行被 Codex 拒绝；刷新目录仍可能列出此型号' : zh ? d : '', tip: zh ? '' : d, checked: st.model === m.id, meta: m.isDefault ? '<span class="mi-pill">推荐</span>' : '' };
        });
        return [{ id: '', title: '默认' + (cur ? '（' + cur + '）' : ''), desc: '使用 ' + MH.engineName(e) + ' 当前配置的模型', disabled: typeof spaceAllows === 'function' && !spaceAllows(e, null, null, null), checked: !st.model }]
          .concat(status ? [{ type: 'html', html: '<div class="menu-empty">' + esc(status) + '</div>' }] : [])
          .concat(limitNote)
          .concat([{ type: 'sep' }])
          .concat(modelRows)
          .concat(refusal && !pendingCodex && allowedList.some(m => m.id === refusal.model) ? [{
            id: '__retry_rejected_model', retryAfterModelRefusal: refusal.key,
            title: '下次发送时重试 ' + refusal.model, desc: '已切换账号或获得权限后可选，只对下一次发送生效'
          }] : [])
          .concat([{ type: 'sep' }, { id: '__refresh', title: reading ? '正在读取模型列表…' : cat.models.length ? '刷新模型列表' : '从引擎读取模型列表',
            icon: MH.icon('refresh'), disabled: !!local || reading,
            desc: cat.fetchedAt ? '上次读取：' + MH.ago(cat.fetchedAt) + (cat.error ? ' · 最近一次刷新失败' : '') : '重新向 ' + MH.engineName(e) + ' 读取可用的模型' }, effortFooter()]);
      }
      function paint() {
        if (!sameMenu()) return;
        if (!sameContext()) { MH.menu.close(true); return; }
        const freshAnchor = liveChip(menuAnchor, 'model');
        if (!freshAnchor) return;
        const next = itemsNow(), nextSignature = JSON.stringify(next);
        if (nextSignature === signature && freshAnchor === menuAnchor) return;
        const items = nextSignature === signature ? renderedItems : next;
        if (MH.menu.update && MH.menu.update(items, { anchor: freshAnchor, expectedAnchor: menuAnchor, expectedElement: menuElement })) {
          menuAnchor = freshAnchor; renderedItems = items; signature = nextSignature;
        }
      }
      renderedItems = itemsNow(); signature = JSON.stringify(renderedItems);
      const memForMenu = typeof curMember === 'function' ? curMember() : null;
      const opened = MH.menu.open(menuAnchor, {
        items: renderedItems, width: e === 'pi' ? 340 : 300, side: 'top', align: 'end', maxHeight: 420, label: memForMenu ? '切换「' + memForMenu.name + '」的模型' : '选择模型', search: true, placeholder: e === 'pi' ? '搜索已启用模型' : '搜索模型',
        onOpen: (element) => { menuElement = element; },
        onClose: () => { closed = true; disposers.forEach(off => off()); },
        onSelect: (it, row) => {
          if (!current()) { if (sameMenu()) { MH.menu.close(true); setError('智能体或接入配置已变化，请重新打开模型列表'); } return; }
          if (it.id === '__effort' || String(it.id || '').startsWith('__vg:')) {
            if (!it.disabled && current() && row && typeof it.submenu === 'function') it.submenu(row);
            return false;
          }
          if (e === 'pi') {
            if (it.id === '__manage_models') { MH.go('#/settings/model-sources'); return; }
            selectPiModel(it.sourceId, it.modelId, it.sourceRevision); return;
          }
          if (it.id === '__refresh') {
            if (local) return;
            MH.toast('正在刷新 ' + MH.engineName(e) + ' 的模型列表…');
            M.refreshModels(e, project, sourceId).then(() => MH.toast('已重读 ' + MH.engineName(e) + ' 模型目录', { icon: 'check-circle' }), (err) => MH.toast('刷新失败：' + err.message));
            return;
          }
          if (sourceLocked()) { bindingNotice(); return; }
          const refusal = lastRefusal();
          if (it.retryAfterModelRefusal) {
            if (it.retryAfterModelRefusal !== refusal?.key) { setError('会话状态已变化，请重新选择模型'); return; }
            it = { ...it, id: refusal.model };
          } else if (it.id === refusal?.model) return;
          const latest = M.modelCatalog(e, sourceId, project);
          if (it.id && ((e === 'codex' && latest?.identityVerification === 'pending') || !(latest?.models || []).some(model => model.id === it.id))) { setError('模型目录已变化，请重新选择'); return; }
          if (typeof spaceAllows === 'function' && !spaceAllows(e, it.id || null, null, null)) { setError('该模型不在团队空间允许的范围内，请重新选择'); return; }
          const changed = st.model !== (it.id || null);
          st.model = it.id || null;
          st.modelExplicit = true;
          if (it.retryAfterModelRefusal) st.retryAfterModelRefusal = it.retryAfterModelRefusal;
          else delete st.retryAfterModelRefusal;
          if (!st.model && memForMenu && typeof confirmedDefaultMembers !== 'undefined') {
            const space = spaceOf();
            if (space) confirmedDefaultMembers.add(space.id + ':' + memForMenu.id);
          }
          const ef = effortsOf(e, st.model, sourceId, project);
          if (changed && st.effort && (!st.model || !ef.includes(st.effort))) { st.effort = null; st.effortExplicit = false; }
          persistChoice();
          if (typeof persistThreadModelChoice === 'function') persistThreadModelChoice({ model: st.model, effort: st.effort }).catch(() => {});
          renderBar();
          input.focus();
        }
      });
      if (opened === null || closed) return;
      if (MH.on) {
        disposers.push(MH.on('models', engine => { if (engine === e) paint(); }));
        disposers.push(MH.on('connections', paint));
        if (e === 'pi') disposers.push(MH.on('modelSources', paint));
      }
      if (local) return;
      const cat = e === 'pi' ? null : M.modelCatalog(e, sourceId, project);
      const warm = e === 'pi' ? M.modelSourcesLoaded : cat && cat.models.length && cat.identityVerification !== 'pending';
      if (!warm) {
        const request = e === 'pi' ? M.loadModelSources({ cached: true }) : M.loadModels(e, project, sourceId, { discover: true });
        Promise.resolve(request).then(paint, (err) => { failure = err.message || '模型目录读取失败'; paint(); });
      }
    }
    async function selectPiModel(sourceId, modelId, sourceRevision) {
      let source = M.modelSource(sourceId);
      const targetModel = source && source.models && source.models.find(model => model.id === modelId && model.enabled !== false && !model.hidden);
      if (!source || source.enabled === false || !targetModel) { setError('模型列表已变化，请重新选择。'); return; }
      if (sourceRevision != null && sourceRevision !== source.revision) { setError('模型来源已更新，请重新打开模型列表后选择。'); return; }
      const selectionEpoch = ++piSelectionEpoch, selectedProject = st.project, selectedTarget = st.target.id;
      const targetReady = ['manual', 'disabled'].includes(targetModel.reasoning && targetModel.reasoning.mode)
        || Boolean(targetModel.reasoning && targetModel.reasoning.profileId)
        || Boolean(targetModel.reasoningSnapshot && targetModel.reasoningSnapshot.capability);
      if (!local && !targetReady && typeof M.ensurePiReasoning === 'function') {
        try {
          const confirmed = await M.ensurePiReasoning(sourceId, { retry: true });
          if (!el.isConnected || selectionEpoch !== piSelectionEpoch || st.target.id !== selectedTarget || st.project !== selectedProject) return;
          source = M.modelSource(sourceId);
          if (!source || !confirmed || source.revision !== confirmed.revision) { setError('模型来源已变化，请重新选择。'); return; }
        } catch (error) {
          if (!el.isConnected || selectionEpoch !== piSelectionEpoch) return;
          if (!(error && error.status === 409 && /model_source_in_use/.test(error.code || error.message || ''))) {
            setError('自动匹配未完成：' + error.message);
            return;
          }
          source = M.modelSource(sourceId) || source;
        }
      }
      setError('');
      const parent = getSession();
      const session = parent?.spaceId && st.memberId ? memberPiSession(parent, spaceOf(), st.memberId) : parent;
      const binding = session && (session.piBinding || session);
      if (!local && M.piBindingLocked(session)) {
        if (binding.sourceConnectionId === sourceId && binding.model === modelId && binding.sourceConnectionRevision === source.revision) { input.focus(); return; }
        const busy = session === parent ? sessionBusy() : ['running', 'stopping', 'waiting'].includes(M.sessionStatus(session).key);
        if (st.sending || busy) { setError('当前任务仍在执行或等待处理，请结束后再切换模型。'); return; }
        const switchController = typeof AbortController === 'function' ? new AbortController() : null;
        const switchRequestId = typeof M.newRequestId === 'function'
          ? M.newRequestId()
          : (typeof MH !== 'undefined' && typeof MH.uid === 'function' ? MH.uid('sw') : ('sw_' + Date.now()));
        const onSwitchAbort = () => {
          if (typeof M.cancelSwitchExecution === 'function') {
            M.cancelSwitchExecution(session.id, { clientRequestId: switchRequestId }).catch(() => {});
          }
        };
        if (switchController) switchController.signal.addEventListener('abort', onSwitchAbort, { once: true });
        st.submissionAbort = switchController;
        st.submitStage = '切换模型…';
        st.sending = true; renderBar();
        try {
          rememberDraft();
          const switched = await M.switchExecutionBinding(session.id, {
            engine: 'pi',
            sourceConnectionId: sourceId,
            sourceConnectionRevision: source.revision,
            model: modelId,
            effort: st.effort,
            executionMode: st.mode,
            clientRequestId: switchRequestId,
          }, switchController ? { signal: switchController.signal } : undefined);
          const confirmedSession = switched?.session || M.session(session.id) || session;
          const confirmedBind = confirmedSession && (confirmedSession.piBinding || confirmedSession);
          st.sourceConnectionId = (confirmedBind && confirmedBind.sourceConnectionId) || sourceId;
          st.sourceConnectionRevision = (confirmedBind && confirmedBind.sourceConnectionRevision) ?? (confirmedSession && confirmedSession.sourceConnectionRevision) ?? source.revision;
          st.model = (confirmedBind && confirmedBind.model) || modelId;
          st.effort = (confirmedSession && confirmedSession.effort) || null;
          if (confirmedSession && confirmedSession.executionMode) st.mode = M.normalizeExecutionMode('pi', confirmedSession.executionMode);
          persistChoice();
          if (typeof persistThreadModelChoice === 'function') persistThreadModelChoice({ model: st.model, effort: st.effort, sourceConnectionId: st.sourceConnectionId, sourceConnectionRevision: st.sourceConnectionRevision }).catch(() => {});
          M.loadModels('pi', st.project, st.sourceConnectionId, { discover: true });
          const nativeSwitch = switched && (switched.mode === 'same_source_native_switch' || switched.mode === 'same_source_cold_switch');
          MH.toast(nativeSwitch ? '已在当前对话内切换模型，草稿与上下文连续保留。' : '已切换模型并建立新执行绑定，当前窗口与草稿连续保留。');
          input.focus();
        } catch (err) {
          const latest = M.session(session.id) || session;
          const latestBind = latest && latest.engine === 'pi' ? (latest.piBinding || latest) : null;
          if (latestBind && latestBind.sourceConnectionId && latestBind.model) {
            st.sourceConnectionId = latestBind.sourceConnectionId;
            st.sourceConnectionRevision = latestBind.sourceConnectionRevision ?? latest.sourceConnectionRevision ?? st.sourceConnectionRevision;
            st.model = latestBind.model;
            st.effort = latest.effort || null;
            if (latest.executionMode) st.mode = M.normalizeExecutionMode('pi', latest.executionMode);
            persistChoice();
          }
          setError(err.message);
        } finally {
          if (switchController) switchController.signal.removeEventListener('abort', onSwitchAbort);
          if (st.submissionAbort === switchController) st.submissionAbort = null;
          st.submitStage = '';
          st.sending = false;
          if (el.isConnected) renderBar();
        }
        return;
      }
      const changed = st.sourceConnectionId !== sourceId || st.model !== modelId;
      st.sourceConnectionId = sourceId; st.sourceConnectionRevision = source.revision; st.model = modelId; st.modelExplicit = true;
      if (changed) { st.effort = null; st.effortExplicit = false; }
      persistChoice();
      if (typeof persistThreadModelChoice === 'function') persistThreadModelChoice({ model: st.model, effort: st.effort, sourceConnectionId: st.sourceConnectionId, sourceConnectionRevision: st.sourceConnectionRevision }).catch(() => {});
      renderBar(); if (!local) M.loadModels('pi', st.project, sourceId, { discover: true }); input.focus();
    }
    function effortMenu(anchor, options) {
      const open = opts => options && options.submenu ? MH.menu.openSubmenu(anchor, opts) : MH.menu.open(anchor, opts);
      const e = st.target.id;
      const model = st.model, source = st.sourceConnectionId, project = st.project;
      const menuMember = st.memberId;
      const revision = st.sourceConnectionRevision ?? null;
      const hasSourceMetadata = !!source && typeof M.modelSource === 'function';
      const metadataRevision = hasSourceMetadata ? (M.modelSource(source) || {}).revision ?? null : null;
      const intent = typeof piSelectionEpoch === 'number' ? piSelectionEpoch : null;
      const catalogEpoch = typeof M.modelCatalogEpoch === 'function' ? M.modelCatalogEpoch(e) : null;
      const sameEffortContext = () => (typeof el === 'undefined' || el.isConnected) && st.target.id === e && st.memberId === menuMember && st.model === model && st.sourceConnectionId === source && st.project === project &&
        (st.sourceConnectionRevision ?? null) === revision && (intent === null || piSelectionEpoch === intent) &&
        (!hasSourceMetadata || ((M.modelSource(source) || {}).revision ?? null) === metadataRevision) &&
        (catalogEpoch === null || M.modelCatalogEpoch(e) === catalogEpoch);
      if (e === 'pi' && hasSourceMetadata && revision !== metadataRevision) {
        open({ items: [{ id: '__status', title: '模型来源版本已变化，当前强度需重新确认', disabled: true }, { type: 'sep' }, { id: '__reselect_model', title: '重新选择模型…' }],
          width: 310, side: 'top', align: 'end', label: '思考强度', onSelect: it => {
            if (!sameEffortContext()) { setError('智能体或模型已变化，请重新选择思考强度'); return; }
            if (it.id === '__reselect_model') { MH.menu.close(true); const currentAnchor = liveChip(anchor, 'model'); if (currentAnchor) modelMenu(currentAnchor); return false; }
          } });
        return;
      }
      const list = effortsOf(e, model, source, project);
      const cat = selectedCatalog() || {};
      const selected = (cat.models || []).find((m) => m.id === model);
      const variantHit = e !== 'pi' && !list.length && MH.findModelVariantGroup
        ? MH.findModelVariantGroup(cat.models || [], model || cat.currentModel) : null;
      if (variantHit && variantHit.group) {
        const rejectedVariant = () => e === 'codex' ? MH.msg?.lastCodexModelRefusal?.(getSession(), menuMember)?.model : null;
        const refused = rejectedVariant();
        const subItems = [{ type: 'label', title: variantHit.baseName + ' · 思考强度' }].concat(
          variantHit.group.variants.map((v) => ({
            id: v.model.id,
            title: MH.effortLabel(v.effortKey),
            disabled: v.model.id === refused,
            meta: '<span class="cmp-menu-effort-value is-dim">' + esc(v.effortEn) + '</span>',
            checked: st.model === v.model.id
          }))
        );
        open({
          items: subItems, width: 224, side: 'top', align: 'end', maxHeight: 320, label: '思考强度',
          onSelect: (it) => {
            if (!sameEffortContext()) { setError('智能体或模型已变化，请重新选择思考强度'); return; }
            if (sourceLocked()) { bindingNotice(); return; }
            if (it.id === rejectedVariant()) return;
            if (e === 'codex') {
              const latest = M.modelCatalog(e, source, project);
              if (latest?.identityVerification === 'pending' || !latest?.models?.some(m => m.id === it.id) ||
                  (typeof spaceAllows === 'function' && !spaceAllows(e, it.id, null, null))) { setError('模型目录或团队设置已变化，请重新选择'); return; }
            }
            st.model = it.id || null;
            st.modelExplicit = true;
            delete st.retryAfterModelRefusal;
            st.effort = null;
            st.effortExplicit = true;
            persistChoice();
            if (typeof persistThreadModelChoice === 'function') persistThreadModelChoice({ model: st.model, effort: null }).catch(() => {});
            renderBar();
            input.focus();
          }
        });
        return;
      }
      if (!list.length && !st.effort) {
        if (e !== 'pi' || !model) { setError('当前模型未返回可调推理强度'); return; }
        // A saved model name is not a source binding. Let the user select its
        // actual source/model pair instead of borrowing another source's levels.
        if (!source) { modelMenu(anchor); return; }
        const r = selected && selected.reasoning || {};
        const auto = cat.autoReasoning;
        const message = r.mode === 'disabled' || r.match === 'disabled' ? '当前模型已停用强度调节' : auto && auto.status === 'deferred' ? '来源正在使用，稍后可刷新自动匹配' : auto && auto.status === 'error' ? '自动匹配未完成：' + auto.message : cat.status === 'error' ? '模型强度资料读取失败' : !['ready', 'refreshing'].includes(cat.status) ? '正在自动匹配思考档位' : !selected ? '当前来源未找到此模型，请重新选择模型' : '暂无适用的可调档位，使用模型默认';
        open({
          items: [{ id: '__status', title: message, disabled: true }, { type: 'sep' }, { id: '__calibrate', title: '调整思考设置…', desc: '设置 → 智能体 → Pi' }],
          width: 300, side: 'top', align: 'end', label: '思考强度',
          onSelect: (it) => {
            if (!sameEffortContext()) { setError('智能体或模型已变化，请重新选择思考强度'); return; }
            if (it.id === '__calibrate') MH.go('#/settings/agents/pi');
          }
        });
        return;
      }
      const current = e === 'pi' ? selected && selected.defaultEffort : (!model || model === cat.currentModel) && list.includes(cat.currentEffort) ? cat.currentEffort : null;
      const items = [{ id: '', title: (e === 'pi' ? '使用模型默认' : '使用引擎默认') + (current ? '（' + (e === 'pi' ? '' : '当前：') + MH.effortLabel(current) + '）' : ''), desc: '清除这个对话的显式强度选择', checked: !st.effort }]
        .concat(list.length ? [{ type: 'sep' }] : [])
        .concat(list.map((x) => ({ id: x, title: MH.effortLabel(x), desc: e === 'pi' ? '' : x, checked: st.effort === x })));
      open({
        items, width: 196, preferRight: true, alignRowTop: true, side: 'top', align: 'end', maxHeight: 320, label: '推理强度',
        onSelect: (it) => {
          if (!sameEffortContext()) { setError('智能体或模型已变化，请重新选择推理强度'); return; }
          if (it.id && !effortsOf(e, model, source, project).includes(it.id)) { setError('推理强度选项已变化，请重新打开菜单'); return; }
          st.effort = it.id || null;
          st.effortExplicit = true;
          if (!st.model && e !== 'pi' && cat.currentModel && (typeof spaceAllows !== 'function' || spaceAllows(e, cat.currentModel, null, null))) {
            st.model = cat.currentModel;
          }
          persistChoice();
          if (typeof persistThreadModelChoice === 'function') persistThreadModelChoice({ model: st.model, effort: st.effort }).catch(() => {});
          renderBar(); input.focus();
        }
      });
    }
    function permissionForNextTurn() {
      const session = getSession();
      if (!session || !session.busy || st.target.kind !== 'agent' || st.mode !== 'project') return false;
      const live = [...(session.messages || [])].reverse().find(message => message.role === 'agent' && message.engine === st.target.id && ['streaming', 'running', 'starting', 'stopping'].includes(message.status));
      return (live && (live.nativeRun && live.nativeRun.executionMode || live.executionMode) || session.executionMode) === 'read-only';
    }
    function modeMenu(anchor, menuOpts) {
      const engine = st.target.id, caps = M.capabilities(engine);
      const supported = M.executionModes(engine);
      const locked = engine === 'pi' && sourceLocked() && caps.livePermissions !== true;
      const menuSession = getSession(), menuRevision = menuSession?.permissionRevision || 0;
      const options = M.selectableModeOptions ? M.selectableModeOptions(engine) : M.modeOptions(engine).filter(k => k !== 'read-only');
      const items = options.map(k => ({ id: k, title: MH.MODE_INFO[k].label,
        desc: !supported.includes(k) ? '当前后端未支持此权限模式' : locked && k !== st.mode ? '当前运行组件未支持权限热切换，请更新后端' : engine === 'pi' ?
          (k === 'full' ? '直接读写文件并运行命令，不再逐次请求批准' : '读取项目文件；修改文件和运行命令前请求批准') : MH.MODE_INFO[k].desc,
        disabled: Boolean(!supported.includes(k) || locked && k !== st.mode || st.permissionUpdating),
        icon: MH.icon(k === 'full' ? 'unlock' : MH.MODE_INFO[k].icon), checked: st.mode === k, danger: k === 'full' }));
      if (engine === 'pi') items.splice(items.findIndex(x => x.id === 'full'), 0, {id: '__auto-approval', title: '帮我批准', desc: '尚未接通自动安全审查，暂不可用；不会冒充完全访问', disabled: true, icon: MH.icon('shield')});
      const asSubmenu = Boolean(menuOpts && menuOpts.submenu && typeof MH.menu.openSubmenu === 'function');
      if (asSubmenu || (menuOpts && menuOpts.includeGlobalSettings)) {
        items.push({ type: 'sep' }, {
          id: '__perm_settings',
          title: '全局默认权限设置…',
          desc: '在「设置 › 通用」修改全局规则或显示底栏按钮',
          icon: MH.icon('sliders')
        });
      }
      const apply = async id => {
        if (st.permissionUpdating) return;
        if (!options.includes(id)) { setError('请选择当前菜单中的执行权限'); return; }
        if (st.target.kind !== 'agent' || st.target.id !== engine) { setError('智能体已变化，请重新打开权限菜单'); return; }
        if (locked && id !== st.mode) { setError('当前运行组件尚未支持会话内权限热切换'); return; }
        try { M.checkedExecutionMode(engine, id); } catch (err) { setError(err.message); return; }
        const session = getSession(), previous = st.mode;
        if (!el.isConnected || (menuSession?.id || null) !== (session?.id || null)) { setError('会话已变化，请重新打开权限菜单'); return; }
        if ((session?.permissionRevision || 0) !== menuRevision) { setError('权限已被其他窗口修改，请重新确认'); return; }
        if (engine === 'pi' && session && session.engine === engine && !local) {
          st.permissionUpdating = true;
          try {
            const saved = await M.patchSession(session.id, {executionMode: id, expectedExecutionMode: session.executionMode, expectedPermissionRevision: session.permissionRevision || 0});
            if (saved.executionMode !== id) throw new Error('后端未确认所选权限，原权限保持不变');
            if (!el.isConnected || st.target.id !== engine) return;
            st.mode = saved.executionMode;
            st.modeExplicit = true;
            st.permAlert = false;
            st.permRecovery = null;
            setError('');
          } catch (err) { st.mode = previous; setError(err.message || '权限切换失败，原权限保持不变'); return; }
          finally { st.permissionUpdating = false; }
        } else {
          st.mode = id;
          st.modeExplicit = true;
          st.permAlert = false;
          st.permRecovery = null;
          if (st.error && /无法保证所选执行权限|尚未确认支持所选执行权限|不支持此执行权限|请选择受支持的权限模式/.test(st.error)) setError('');
          if (session && session.engine === engine && !local && !session.spaceId && engine !== 'pi' && session.executionMode !== id && typeof M.patchSession === 'function') {
            Promise.resolve(M.patchSession(session.id, { executionMode: id })).catch(() => {});
          }
        }
        persistChoice(); renderAll(); input.focus();
      };
      const fullIndex = items.findIndex(x => x.id === 'full');
      const spec = {
        items, width: asSubmenu ? 316 : 340, side: 'top', maxHeight: 380, label: asSubmenu ? '本对话访问权限' : '如何批准操作？', className: 'cmp-mode-menu',
        onOpen: m => { const f = fullIndex >= 0 && m && m.querySelector ? m.querySelector('.menu-item[data-mi="' + fullIndex + '"]') : null; if (f) f.classList.add('is-risk'); },
        onSelect: it => {
          if (it.id === '__perm_settings') { if (typeof MH.go === 'function') MH.go('#/settings/general'); return; }
          if (it.id === 'full' && st.mode !== 'full') { setTimeout(() => MH.confirmFullAccess(() => apply('full'), () => input.focus()), 0); return; }
          return apply(it.id);
        }
      };
      if (asSubmenu) MH.menu.openSubmenu(anchor, spec);
      else MH.menu.open(anchor, spec);
    }
    function projectMenu(anchor) {
      if (thread) return;
      const sp = spaceOf();
      let closed = false, defaultRequest = null;
      const context = JSON.stringify([projectPathKey(st.project), st.target.kind, st.target.id, sp && sp.id, piSelectionEpoch, M.settings && M.settings.defaultProject || null]);
      const current = () => !closed && el.isConnected && (!MH.menu.isOpen || MH.menu.isOpen()) && (!MH.menu.anchor || MH.menu.anchor() === anchor) &&
        context === JSON.stringify([projectPathKey(st.project), st.target.kind, st.target.id, spaceOf() && spaceOf().id, piSelectionEpoch, M.settings && M.settings.defaultProject || null]);
      const choose = it => {
        if (closed) return false;
        if (!current()) { setError('项目或智能体已变化，请重新打开文件夹列表'); return false; }
        if (it.id === '__add') { if (!local) MH.actions['new-project'](); return; }
        if (it.id === '__none') {
          if (sp || local) return false;
          const configured = M.settings && M.settings.defaultProject;
          const sameConfigured = configured && projectPathKey(configured) === projectPathKey(st.project);
          if (!sameConfigured && (st.refs.length || st.files.some(f => f.id))) { setError('请先移除已上传的附件或文件引用，再切换项目'); return false; }
          if (defaultRequest || defaultProjectRequestPending) return false;
          defaultProjectRequestPending = true;
          // core.menu closes on every result except synchronous false. Keep this
          // menu open while resolving so closing it cancels the pending choice.
          defaultRequest = Promise.resolve().then(() => current() ? M.ensureDefaultWorkspace() : null).then(project => {
            if (!project || !current()) return;
            if (typeof project.path !== 'string' || !project.path.trim()) throw new Error('默认项目文件夹未返回有效路径，请重试');
            setProject(project.path);
            if (!closed && (!MH.menu.anchor || MH.menu.anchor() === anchor) && projectPathKey(st.project) === projectPathKey(project.path)) MH.menu.close();
          }).catch(err => {
            if (current()) setError(err && err.message || '默认项目文件夹准备失败，请重试');
          }).finally(() => { defaultRequest = null; defaultProjectRequestPending = false; });
          return false;
        }
        if (it.id === '__edit') { if (sp) (SP.openFolderManager ? SP.openFolderManager(sp.id) : SP.openEditor(sp.id)); return; }
        if (projectPathKey(it.id) === projectPathKey(st.project)) { setProject(it.id); return; }
        const liveSpace = spaceOf();
        let paths;
        try { paths = liveSpace ? liveSpace.folders || [] : composerProjectChoices(st.project).map(p => p.id); }
        catch (_) {
          setError('原生文件夹列表暂不可用，只能核对已登记项目与当前选择');
          paths = composerProjectChoices(st.project, false).map(p => p.id);
        }
        if (!paths.some(path => projectPathKey(path) === projectPathKey(it.id))) { setError('文件夹列表已变化，请重新选择'); return false; }
        setProject(it.id);
      };
      if (sp) {
        // 团队空间：只列团队的工作文件夹
        const items = (sp.folders || []).map((f) => ({ id: f, title: SP.folderLabel(f), desc: f, icon: MH.icon('folder'), checked: !!st.project && projectPathKey(st.project) === projectPathKey(f),
          meta: projectPathKey(f) === projectPathKey(sp.primaryFolder) ? '<span class="mi-pill">默认</span>' : '' }));
        items.push({ type: 'sep' }, { type: 'html', html: '<div class="menu-empty">团队「' + esc(sp.name) + '」的工作文件夹' + (SP.isEnforced('folders') ? '' : '（仅界面限制）') + '</div>' },
          { id: '__edit', title: '管理工作文件夹', icon: MH.icon('folder-plus') });
        MH.menu.open(anchor, { items, width: 340, side: 'top', maxHeight: 420, label: '选择工作文件夹', onClose: () => { closed = true; }, onSelect: choose });
        return;
      }
      let choices, unavailable = false;
      try { choices = composerProjectChoices(st.project); }
      catch (_) {
        unavailable = true;
        choices = composerProjectChoices(st.project, false);
        setError('无法读取文件夹列表，已保留当前选择，请稍后重试');
      }
      const items = choices.map(p => ({ id: p.id, title: p.title, checked: p.checked, tip: p.id, icon: MH.icon('folder') }));
      if (unavailable) items.push({ type: 'html', html: '<div class="menu-empty">文件夹列表暂不可用，当前选择已保留</div>' });
      else if (!items.length) items.push({ type: 'html', html: '<div class="menu-empty">还没有项目</div>' });
      items.push({ id: '__add', title: '新建项目', icon: MH.icon('plus'), pinned: true },
        { id: '__none', title: '使用默认项目文件夹', icon: MH.icon('folder'), pinned: true,
          tip: M.settings && M.settings.defaultProject || '首次使用时准备独立的默认工作文件夹' });
      MH.menu.open(anchor, {
        items, width: 280, side: 'top', align: 'start', maxHeight: 340, label: '选择项目文件夹', className: 'cmp-project-menu', pinnedFooter: true, search: true, placeholder: '搜索项目',
        onClose: () => { closed = true; }, onSelect: choose
      });
    }
    function setProject(path) {
      if (thread) return;
      const sp = spaceOf();
      if (sp && !(sp.folders || []).some(folder => projectPathKey(folder) === projectPathKey(path))) { setError('该文件夹不在当前团队的工作范围内'); return; }
      if (projectPathKey(path) === projectPathKey(st.project)) { input.focus(); return; }
      if (st.refs.length || st.files.some((f) => f.id)) {
        setError('请先移除已上传的附件或文件引用，再切换项目');
        return;
      }
      piSelectionEpoch++;
      st.project = path;
      st.projectExplicit = true;
      st.refs = [];
      let targetSwitched = false;
      if (!sp && st.target.kind === 'agent' && typeof projectDefaultsFor === 'function') {
        const pDef = projectDefaultsFor(path);
        if (!st.targetExplicit) {
          const nextEngine = (pDef && pDef.engine && typeof isAgentUsable === 'function' && isAgentUsable(pDef.engine))
            ? pDef.engine
            : (typeof firstUsableAgent === 'function' ? firstUsableAgent() : st.target.id);
          if (nextEngine && nextEngine !== st.target.id) {
            st.mcpServerNames = st.mcpServerNames.filter(name => name !== 'mh_browser');
            st.target = { kind: 'agent', id: nextEngine };
            if (typeof applyAgentPrefs === 'function') applyAgentPrefs();
            st.mode = M.normalizeExecutionMode(st.target.id, st.mode);
            st.permAlert = false;
            st.permRecovery = null;
            targetSwitched = true;
          } else if (!st.modeExplicit && typeof resolveGlobalMode === 'function') {
            st.mode = M.normalizeExecutionMode(st.target.id, resolveGlobalMode(st.target.id));
            st.permAlert = false;
            st.permRecovery = null;
          }
        } else if (!st.modeExplicit && typeof resolveGlobalMode === 'function') {
          st.mode = M.normalizeExecutionMode(st.target.id, resolveGlobalMode(st.target.id));
          st.permAlert = false;
          st.permRecovery = null;
        }
      }
      persistChoice();
      if (!local) M.loadGit(path);
      if (!local && st.target.kind === 'agent') {
        if (st.target.id === 'pi' && typeof M.loadModelSources === 'function') M.loadModelSources({ cached: true }).catch((err) => setError(err.message));
        M.loadModels(st.target.id, path, st.sourceConnectionId, { discover: true });
      }
      renderAll();
      if (targetSwitched) emitTargetChanged();
      MH.emit('compose:changed', { project: path });
      input.focus();
    }
    function addMenu(anchor) {
      if (addMenu._active) { addMenu._active.close(false); return; }
      const isTeam = st.target.kind === 'team';
      const readOnlyHistory = !!(thread && typeof M.nativeHistoryReadOnly === 'function' && M.nativeHistoryReadOnly(getSession(), st.target.kind === 'agent' ? st.target.id : null));
      const canSsh = !!(thread && !local && !isTeam && !readOnlyHistory && MH.sshUi?.supportsSession(getSession()));
      const spNow = typeof spaceOf === 'function' ? spaceOf() : null;
      const inTeamSpace = Boolean(spNow || (thread && typeof getSession === 'function' && getSession()?.spaceId));
      const canSshHosts = !!(!local && !readOnlyHistory && !inTeamSpace && !isTeam && MH.sshUi);
      const activeSsh = canSsh && typeof MH.sshUi.bindingOf === 'function' ? MH.sshUi.bindingOf(opts.sessionId) : null;
      const isGroupAll = Boolean(spNow && spNow.mode === 'free' && st.groupAll && (spNow.members || []).length >= 2);
      const mem = typeof curMember === 'function' ? curMember() : null;

      // Fallback to MH.menu only in headless synthetic unit environments without DOM document.createElement
      if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !document.body) {
        const items = [
          { id: 'upload', title: '上传文件', icon: MH.icon('paperclip'), desc: 'PDF、Office、图片、音视频或代码' },
          { id: 'folder', title: '添加本地文件夹', icon: MH.icon('folder-plus'), desc: '附带本地目录路径给 AI' },
          ...(MH.imageAnnotator && typeof MH.imageAnnotator.openSketch === 'function' ? [{ id: 'sketch', title: '绘图', icon: MH.icon('pencil'), desc: '绘制草图发给 AI' }] : []),
          { id: 'ref', title: '引用项目文件', icon: MH.icon('at'), kbd: ['@'] },
          { id: 'prompt', title: '提示词与指令', icon: MH.icon('slash'), kbd: ['/'] }
        ];
        if (!isTeam && !isGroupAll && !readOnlyHistory) {
          if (mem) {
            const memMode = M.normalizeExecutionMode(mem.engine, mem.executionMode);
            const mi = MH.MODE_INFO[memMode] || MH.MODE_INFO.project;
            items.push({ id: 'perm-member', title: '访问权限', icon: MH.icon(memMode === 'full' ? 'unlock' : (mi.icon || 'shield')), desc: '由成员「' + mem.name + '」的设置决定', meta: '<span class="mi-pill">' + esc(mi.label) + '</span>' });
          } else {
            const mi = MH.MODE_INFO[st.mode] || MH.MODE_INFO['read-only'];
            const nextTurnPerm = typeof permissionForNextTurn === 'function' && permissionForNextTurn();
            const modeSupported = typeof M.executionModes !== 'function' || M.executionModes(st.target.id).includes(st.mode);
            const permLabel = (nextTurnPerm ? '下轮：' : '') + mi.label + (modeSupported ? '' : ' · 未确认');
            items.push({ id: 'perm', title: '访问权限', icon: MH.icon(st.mode === 'full' ? 'unlock' : (mi.icon || 'shield')), desc: '本对话临时切换（默认沿用全局规则）', meta: '<span class="mi-pill">' + esc(permLabel) + '</span>', submenu: (row) => modeMenu(row, { submenu: true }) });
          }
        }
        MH.menu.open(anchor, {
          width: 320, side: 'top', maxHeight: 460, label: '添加', items,
          onSelect: (it) => {
            if (it.id === 'upload') fileInput.click();
            else if (it.id === 'folder' && typeof pickLocalFolder === 'function') pickLocalFolder();
            else if (it.id === 'sketch' && MH.imageAnnotator?.openSketch) MH.imageAnnotator.openSketch({ onSave: (payload) => applyAnnotatedImage(payload, null) });
            else if (it.id === 'perm-member' && mem) setTimeout(() => memberInfoMenu(el.querySelector('[data-cmp="mode"]') || anchor || cardEl, mem, '执行权限'), 0);
            else if (it.id === 'perm') setTimeout(() => modeMenu(el.querySelector('[data-cmp="mode"]') || anchor || cardEl, { includeGlobalSettings: true }), 0);
            else if (it.id === 'ref' || it.id === 'prompt') setTimeout(() => insertTrigger(it.id === 'ref' ? '@' : '/'), 0);
          }
        });
        return;
      }

      if (MH.menu && typeof MH.menu.close === 'function') MH.menu.close(true);
      if (typeof closeMention === 'function') closeMention();

      const sheetId = 'cmp-add-sheet-' + (typeof MH.uid === 'function' ? MH.uid('s') : Math.random().toString(36).slice(2, 8));
      const sheet = document.createElement('div');
      sheet.className = 'cmp-add-sheet';
      sheet.id = sheetId;
      sheet.setAttribute('role', 'menu');
      sheet.setAttribute('aria-label', '添加与插件');
      const kbdUpload = MH.isMac ? '⌘U' : 'Ctrl+U';
      const sketchIconSvg = '<svg class="ic cmp-add-sketch-svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 16.5c2.2-4.8 4.4-7.2 6.4-7.2 2.2 0 1.2 5.4 3.6 5.4 2.1 0 4.2-3.4 6-7.7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="19.5" cy="17.5" r="1.5" fill="currentColor" stroke="none"/></svg>';

      let activeIdx = 0;
      let closed = false;
      let rowsModel = [];
      const sheetOffs = [];
      const snapshot = typeof commandSnapshot === 'function' ? commandSnapshot() : null;
      if (!local && typeof warmComposerCatalogs === 'function') {
        const hasMcp = typeof resourceEntries === 'function' && resourceEntries('mcp').length > 0;
        if (!hasMcp) warmComposerCatalogs(false);
      }

      function buildSections() {
        const addRows = [];
        addRows.push({
          id: 'upload',
          icon: MH.icon('paperclip', 'ic-sm'),
          title: '上传文件',
          desc: isTeam ? '文件交给每一步；支持 PDF、Office、图片、音视频与代码' : 'PDF、Office、图片、音视频或代码',
          tail: '<kbd class="cmp-add-kbd">' + esc(kbdUpload) + '</kbd>'
        });
        addRows.push({
          id: 'folder',
          icon: MH.icon('folder-plus', 'ic-sm'),
          title: '添加本地文件夹',
          desc: '附带本地目录路径给 AI（不复制文件）',
          tail: (st.folders && st.folders.length) ? '<span class="cmp-add-count">' + st.folders.length + '</span>' : ''
        });
        if (MH.imageAnnotator && typeof MH.imageAnnotator.openSketch === 'function') {
          addRows.push({
            id: 'sketch',
            icon: sketchIconSvg,
            iconCls: 'is-sketch',
            title: '绘图',
            desc: '打开白板绘制草图发给 AI',
            tail: ''
          });
        }
        addRows.push({
          id: 'ref',
          icon: MH.icon('at', 'ic-sm'),
          title: '引用项目文件',
          desc: isTeam ? '引用的文件内容交给每一步' : '从当前工作区按 @ 引用文件',
          tail: '<kbd class="cmp-add-kbd">@</kbd>'
        });
        if (!local && MH.crossSessionRef) {
          addRows.push({
            id: 'cross-ref',
            icon: MH.icon('link', 'ic-sm'),
            title: '引用其他会话或团队',
            desc: '选择对话或团队，或输入 @ref: / 粘贴 ID 跨会话协同',
            tail: (st.crossRefs && st.crossRefs.length)
              ? '<span class="cmp-add-count">' + st.crossRefs.length + '</span>'
              : '<kbd class="cmp-add-kbd">@ref:</kbd>'
          });
        }
        addRows.push({
          id: 'prompt',
          icon: MH.icon('slash', 'ic-sm'),
          title: '提示词与指令',
          desc: '插入预设提示词或斜杠命令',
          tail: '<kbd class="cmp-add-kbd">/</kbd>'
        });
        if (!isTeam && !isGroupAll && !readOnlyHistory) {
          if (mem) {
            const memMode = M.normalizeExecutionMode(mem.engine, mem.executionMode);
            const mi = MH.MODE_INFO[memMode] || MH.MODE_INFO.project;
            addRows.push({
              id: 'perm-member',
              icon: MH.icon(memMode === 'full' ? 'unlock' : (mi.icon || 'shield'), 'ic-sm'),
              title: '访问权限',
              desc: '由成员「' + mem.name + '」的设置决定',
              tail: '<span class="cmp-add-val">' + esc(mi.label) + '</span>' + MH.icon('chevron-right', 'ic-xs')
            });
          } else {
            const mi = MH.MODE_INFO[st.mode] || MH.MODE_INFO['read-only'];
            const nextTurnPerm = typeof permissionForNextTurn === 'function' && permissionForNextTurn();
            const modeSupported = typeof M.executionModes !== 'function' || M.executionModes(st.target.id).includes(st.mode);
            const permLabel = (nextTurnPerm ? '下轮：' : '') + mi.label + (modeSupported ? '' : ' · 未确认');
            addRows.push({
              id: 'perm',
              icon: MH.icon(st.mode === 'full' ? 'unlock' : (mi.icon || 'shield'), 'ic-sm'),
              title: '访问权限',
              desc: '本对话临时切换（默认沿用全局规则）',
              tail: '<span class="cmp-add-val">' + esc(permLabel) + '</span>' + MH.icon('chevron-right', 'ic-xs')
            });
          }
        }
        const queuedList = thread && !local ? M.composerQueueState?.(getSession())?.list : null;
        if (queuedList && queuedList.length) {
          addRows.push({
            id: 'queue',
            icon: MH.icon('clock', 'ic-sm'),
            title: '待处理消息',
            desc: '立即补充、撤回、排序或取消排队消息',
            tail: '<span class="cmp-add-count">' + queuedList.length + '</span>' + MH.icon('chevron-right', 'ic-xs')
          });
        }

        const pluginRows = [];
        let pluginsLoading = false;
        if (!local && !readOnlyHistory) {
          const mcpEntries = typeof resourceEntries === 'function' ? resourceEntries('mcp') : [];
          const skillEntries = typeof resourceEntries === 'function' ? resourceEntries('skills') : [];
          pluginsLoading = typeof extRecords !== 'undefined' && [...extRecords.values()].some((r) => r && r.preparing) && !mcpEntries.length;
          const browserEntry = mcpEntries.find((entry) => entry && entry.slug === 'mh_browser');
          const bc = typeof browserControl === 'function' ? browserControl() : null;
          const browserSelected = st.mcpServerNames.includes('mh_browser');
          if (browserEntry || bc) {
            const disabled = !browserSelected && Boolean((browserEntry && browserEntry.disabled) || (bc && bc.reason && !browserEntry));
            const reasonText = disabled ? ((bc && bc.reason) || (browserEntry && browserEntry.detail) || '当前对话暂不可用') : '让智能体浏览和操作网页';
            pluginRows.push({
              id: 'mcp:mh_browser',
              slug: 'mh_browser',
              toggleable: true,
              checked: browserSelected,
              disabled,
              icon: MH.icon('browser', 'ic-sm'),
              iconCls: browserSelected ? 'is-on' : '',
              title: '彗心内置浏览器',
              desc: reasonText,
              tail: browserSelected ? '<span class="cmp-add-check" aria-hidden="true">' + MH.icon('check', 'ic-xs') + '</span>' : ''
            });
          }
          mcpEntries.forEach((entry) => {
            if (!entry || !entry.slug || entry.slug === 'mh_browser') return;
            const selected = st.mcpServerNames.includes(entry.slug);
            const disabled = Boolean(entry.disabled && !selected);
            pluginRows.push({
              id: 'mcp:' + entry.slug,
              slug: entry.slug,
              toggleable: true,
              checked: selected,
              disabled,
              icon: MH.icon('plug', 'ic-sm'),
              iconCls: selected ? 'is-on' : '',
              title: entry.title || entry.slug,
              desc: entry.detail || entry.src || 'MCP 工具插件',
              tail: selected ? '<span class="cmp-add-check" aria-hidden="true">' + MH.icon('check', 'ic-xs') + '</span>' : ''
            });
          });
          // Retain already-selected MCP items that are not in the current catalog
          const knownMcp = new Set(mcpEntries.map((e) => e && e.slug).filter(Boolean));
          st.mcpServerNames.forEach((name) => {
            if (!name || name === 'mh_browser') return;
            const sel = typeof resourceSelection === 'function' ? resourceSelection(name) : { name };
            if (knownMcp.has(sel.name) && sel.index == null) return;
            pluginRows.push({
              id: 'mcp:' + name,
              slug: name,
              toggleable: true,
              checked: true,
              disabled: false,
              icon: MH.icon('plug', 'ic-sm'),
              iconCls: 'is-on',
              title: sel.name + (sel.index != null ? ' · 第 ' + (sel.index + 1) + ' 步' : ''),
              desc: '已启用 · 点击移除',
              tail: '<span class="cmp-add-check" aria-hidden="true">' + MH.icon('check', 'ic-xs') + '</span>'
            });
          });
          if (canSshHosts) {
            const hostCount = (st.sshHosts || []).length;
            pluginRows.push({
              id: 'ssh-hosts',
              icon: MH.icon('server', 'ic-sm'),
              iconCls: hostCount ? 'is-on' : '',
              title: '远程主机',
              desc: '选择已录入主机资料发给 AI（/ssh）',
              tail: (hostCount ? '<span class="cmp-add-count">' + hostCount + '</span>' : '') + MH.icon('chevron-right', 'ic-xs')
            });
          }
          if (canSsh) {
            pluginRows.push({
              id: 'ssh',
              icon: MH.icon('terminal', 'ic-sm'),
              iconCls: activeSsh ? 'is-on' : '',
              title: activeSsh ? '管理 SSH 主机' : '连接服务器 (SSH)…',
              desc: activeSsh ? (activeSsh.label || activeSsh.host || '已绑定主机') : '按需绑定远程服务器终端与文件运维',
              tail: MH.icon('chevron-right', 'ic-xs')
            });
          }
          if (skillEntries.length || st.skillNames.length || !isTeam) {
            const skCount = st.skillNames.length;
            pluginRows.push({
              id: 'skills',
              icon: MH.icon('layers', 'ic-sm'),
              iconCls: skCount ? 'is-on' : '',
              title: '技能目录',
              desc: '从当前接收方的技能目录中选择',
              tail: (skCount ? '<span class="cmp-add-count">' + skCount + '</span>' : '') + MH.icon('chevron-right', 'ic-xs')
            });
          }
        }
        return { addRows, pluginRows, pluginsLoading };
      }

      function renderRow(row, idx) {
        const cls = 'cmp-add-row' + (idx === activeIdx ? ' is-active' : '') + (row.checked ? ' is-on' : '') + (row.disabled ? ' is-disabled' : '');
        const attrs = ' data-add-id="' + esc(row.id) + '" data-add-idx="' + idx + '"' +
          (row.slug ? ' data-slug="' + esc(row.slug) + '"' : '') +
          (row.toggleable ? ' aria-checked="' + String(!!row.checked) + '"' : '') +
          (row.disabled ? ' disabled aria-disabled="true"' : '');
        return '<button type="button" class="' + cls + '" role="menuitem"' + attrs + '>' +
          '<span class="cmp-add-ic' + (row.iconCls ? ' ' + row.iconCls : '') + '">' + row.icon + '</span>' +
          '<span class="cmp-add-text">' +
            '<span class="cmp-add-title">' + esc(row.title) + '</span>' +
            (row.desc ? '<span class="cmp-add-desc">' + esc(row.desc) + '</span>' : '') +
          '</span>' +
          (row.tail ? '<span class="cmp-add-tail">' + row.tail + '</span>' : '') +
        '</button>';
      }

      function paintSheet() {
        if (closed) return;
        const { addRows, pluginRows, pluginsLoading } = buildSections();
        rowsModel = addRows.concat(pluginRows);
        if (activeIdx >= rowsModel.length) activeIdx = Math.max(0, rowsModel.length - 1);
        let idx = 0;
        let html = '<div class="cmp-add-scroll">' +
          '<div class="cmp-add-sec"><div class="cmp-add-sec-head"><span class="cmp-add-sec-title">添加</span></div>' +
          '<div class="cmp-add-list">' + addRows.map((r) => renderRow(r, idx++)).join('') + '</div></div>';
        if (!local && !readOnlyHistory && (pluginRows.length || pluginsLoading)) {
          html += '<div class="cmp-add-sep" role="separator"></div>' +
            '<div class="cmp-add-sec"><div class="cmp-add-sec-head">' +
              '<span class="cmp-add-sec-title">插件</span>' +
              '<a class="cmp-add-manage" href="#/plugins" data-add-manage>' + MH.icon('settings', 'ic-xs') + '<span>管理插件</span></a>' +
            '</div><div class="cmp-add-list">' +
            pluginRows.map((r) => renderRow(r, idx++)).join('') +
            (pluginsLoading ? '<div class="cmp-add-loading"><span class="spinner spinner-sm"></span><span>正在读取插件与 MCP 目录…</span></div>' : '') +
            '</div></div>';
        }
        html += '</div>';
        sheet.innerHTML = html;
        positionSheet();
      }

      function positionSheet() {
        if (closed || !sheet.isConnected) return;
        const dock = (cardEl && typeof cardEl.closest === 'function' && cardEl.closest('.cmp-tray')) || cardEl || anchor;
        const rect = dock && typeof dock.getBoundingClientRect === 'function' ? dock.getBoundingClientRect() : null;
        const cardRect = cardEl && typeof cardEl.getBoundingClientRect === 'function' ? cardEl.getBoundingClientRect() : rect;
        if (rect && cardRect && cardRect.width > 40) {
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 800;
          const w = Math.min(Math.round(cardRect.width), vw - 24);
          const left = Math.max(12, Math.min(Math.round(cardRect.left), vw - w - 12));
          const bottom = Math.max(12, Math.round(vh - rect.top + 8));
          const availH = Math.max(180, Math.min(440, Math.round(rect.top - 24), Math.round(vh * 0.56)));
          sheet.style.left = left + 'px';
          sheet.style.width = w + 'px';
          sheet.style.bottom = bottom + 'px';
          sheet.style.maxHeight = availH + 'px';
        }
      }

      function moveActive(delta) {
        if (!rowsModel.length) return;
        let next = activeIdx;
        for (let step = 0; step < rowsModel.length; step++) {
          next = (next + delta + rowsModel.length) % rowsModel.length;
          if (!rowsModel[next].disabled) break;
        }
        activeIdx = next;
        const btns = sheet.querySelectorAll('.cmp-add-row');
        btns.forEach((b, i) => b.classList.toggle('is-active', i === activeIdx));
        const activeBtn = btns[activeIdx];
        if (activeBtn && typeof activeBtn.scrollIntoView === 'function') activeBtn.scrollIntoView({ block: 'nearest' });
      }

      function activateRow(row, rowEl) {
        if (!row || row.disabled) return;
        const id = row.id;
        if (id === 'upload') { close(false); fileInput.click(); return; }
        if (id === 'folder') { close(false); if (typeof pickLocalFolder === 'function') pickLocalFolder(); return; }
        if (id === 'sketch') {
          close(false);
          if (MH.imageAnnotator && typeof MH.imageAnnotator.openSketch === 'function') {
            MH.imageAnnotator.openSketch({ onSave: (payload) => applyAnnotatedImage(payload, null) });
          }
          return;
        }
        if (id === 'cross-ref') {
          close(false);
          setTimeout(() => insertTrigger('@ref:'), 0);
          return;
        }
        if (id === 'ref' || id === 'prompt') {
          close(false);
          const ch = id === 'ref' ? '@' : '/';
          setTimeout(() => insertTrigger(ch), 0);
          return;
        }
        if (id === 'queue') { close(false); setQueuePanel(true); return; }
        if (id === 'ssh') { close(false); MH.sshUi.choose(opts.sessionId); return; }
        if (id === 'ssh-hosts') {
          close(false);
          setTimeout(() => openSshHostPicker(el.querySelector('[data-cmp="ssh-hosts"]') || el.querySelector('[data-cmp="add"]') || anchor || cardEl), 0);
          return;
        }
        if (id === 'perm-member' && mem) {
          close(false);
          setTimeout(() => memberInfoMenu(el.querySelector('[data-cmp="mode"]') || el.querySelector('[data-cmp="add"]') || anchor || cardEl, mem, '执行权限'), 0);
          return;
        }
        if (id === 'perm') {
          const permAnchor = el.querySelector('[data-cmp="mode"]') || el.querySelector('[data-cmp="add"]') || anchor || cardEl;
          close(false);
          setTimeout(() => modeMenu(permAnchor, { includeGlobalSettings: true }), 0);
          return;
        }
        if (id === 'skills') {
          close(false);
          setTimeout(() => integrationMenu('skills'), 0);
          return;
        }
        if (id.startsWith('mcp:')) {
          const slug = id.slice(4);
          if (st.sending) return;
          if (slug === 'mh_browser' && typeof singleBrowserTarget === 'function' && singleBrowserTarget()) {
            const action = st.mcpServerNames.includes('mh_browser') ? closeSelectedBrowser() : enableBrowser(snapshot || commandSnapshot());
            Promise.resolve(action).then(() => { if (!closed) paintSheet(); }, (err) => {
              if (err && err.message) setError(err.message);
              if (!closed) paintSheet();
            });
            return;
          }
          const toggle = (key) => {
            st.mcpServerNames = st.mcpServerNames.includes(key)
              ? st.mcpServerNames.filter((name) => name !== key)
              : st.mcpServerNames.concat(key);
            persistChoice(); rememberDraft(); renderFiles(); renderBar();
            if (!closed) paintSheet();
          };
          const entry = typeof resourceByName === 'function' ? resourceByName('mcp', slug) : null;
          if ((!entry || entry.disabled) && !st.mcpServerNames.includes(slug)) {
            setError('此插件已从当前目录移除，请重新选择');
            if (!closed) paintSheet();
            return;
          }
          if (entry && st.target.kind === 'team' && typeof chooseResourceTarget === 'function') {
            close(false);
            chooseResourceTarget('mcpServerNames', entry, (key) => {
              st.mcpServerNames = st.mcpServerNames.includes(key)
                ? st.mcpServerNames.filter((name) => name !== key)
                : st.mcpServerNames.concat(key);
              persistChoice(); rememberDraft(); renderFiles(); renderBar();
            });
          } else {
            toggle(slug);
          }
        }
      }

      const onPointerDown = (e) => {
        if (closed) return;
        if (sheet.contains(e.target) || (anchor && anchor.contains && anchor.contains(e.target))) return;
        close(false);
      };
      const onKeyDown = (e) => {
        if (closed) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close(true);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          e.stopPropagation();
          moveActive(1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          e.stopPropagation();
          moveActive(-1);
        } else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          e.stopPropagation();
          const row = rowsModel[activeIdx];
          const rowEl = sheet.querySelectorAll('.cmp-add-row')[activeIdx];
          activateRow(row, rowEl);
        }
      };
      const onResize = () => positionSheet();

      function close(restoreFocus) {
        if (closed) return;
        closed = true;
        if (addMenu._active && addMenu._active.sheet === sheet) addMenu._active = null;
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('resize', onResize);
        window.removeEventListener('scroll', onResize, true);
        sheetOffs.forEach((off) => { if (typeof off === 'function') off(); });
        if (anchor && typeof anchor.setAttribute === 'function') {
          anchor.setAttribute('aria-expanded', 'false');
          anchor.removeAttribute('aria-controls');
        }
        const reduced = MH.motion && typeof MH.motion.reduced === 'function' && MH.motion.reduced();
        if (reduced) {
          sheet.remove();
        } else {
          sheet.classList.add('is-leaving');
          sheet.style.pointerEvents = 'none';
          setTimeout(() => sheet.remove(), 150);
        }
        if (restoreFocus && input && !input.disabled && typeof input.focus === 'function') input.focus();
      }

      sheet.addEventListener('click', (e) => {
        const manageLink = e.target.closest && e.target.closest('[data-add-manage]');
        if (manageLink) { close(false); return; }
        const btn = e.target.closest && e.target.closest('.cmp-add-row');
        if (!btn) return;
        const idx = Number(btn.dataset.addIdx);
        if (Number.isInteger(idx) && rowsModel[idx]) {
          activeIdx = idx;
          activateRow(rowsModel[idx], btn);
        }
      });
      sheet.addEventListener('pointermove', (e) => {
        const btn = e.target.closest && e.target.closest('.cmp-add-row');
        if (!btn) return;
        const idx = Number(btn.dataset.addIdx);
        if (Number.isInteger(idx) && idx !== activeIdx && rowsModel[idx] && !rowsModel[idx].disabled) {
          activeIdx = idx;
          sheet.querySelectorAll('.cmp-add-row').forEach((b, i) => b.classList.toggle('is-active', i === activeIdx));
        }
      });

      document.body.appendChild(sheet);
      paintSheet();
      if (anchor && typeof anchor.setAttribute === 'function') {
        anchor.setAttribute('aria-expanded', 'true');
        anchor.setAttribute('aria-controls', sheetId);
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => { if (!closed) sheet.classList.add('is-in'); });
      } else {
        sheet.classList.add('is-in');
      }
      setTimeout(() => { if (!closed) document.addEventListener('pointerdown', onPointerDown, true); }, 0);
      document.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('resize', onResize, { passive: true });
      window.addEventListener('scroll', onResize, { passive: true, capture: true });
      if (typeof MH.on === 'function') {
        sheetOffs.push(
          MH.on('integrations', paintSheet),
          MH.on('resourceProfiles', paintSheet),
          MH.on('ssh:hosts-changed', paintSheet),
          MH.on('browser:closed', paintSheet)
        );
      }
      addMenu._active = { sheet, close, refresh: paintSheet };
    }
    const enablingBrowsers = new Set();
    function singleBrowserTarget() {
      if (!thread || st.target.kind !== 'agent' || resourceSteps().length !== 1) return false;
      const sid = commandSnapshot().commandSessionId;
      // A generic team selection has no owned page to close.
      return !!sid && (!st.mcpServerNames.includes('mh_browser') || !!st.browserGeneration && st.browserSessionId === sid);
    }
    function browserControl() {
      if (!thread || local || !el.isConnected) return;
      const snapshot = commandSnapshot(), engine = snapshot.engine;
      const entry = resourceByName('mcp', 'mh_browser');
      const sessionId = snapshot.commandSessionId;
      const reason = snapshot.needsMember ? '请先在输入框选择一位成员，查看该成员的浏览器'
        : snapshot.memberId && !sessionId ? '请先给该成员发送一条消息，建立成员会话后再打开浏览器'
        : !engine || !sessionId || resourceBindingSession(resourceSteps(), snapshot.session) !== sessionId ? '请切回本对话的智能体'
        : engine === 'pi' || M.capabilities(engine)?.mcp === false ? '当前引擎没有 MCP 工具，仅可手动查看'
        : historyCannotResume() ? '只读会话仅可手动查看'
        : st.sending || M.submissionInFlight?.(opts.sessionId) ? '正在发送，请稍后再试'
        : enablingBrowsers.has(sessionId) ? '正在启用彗心浏览器'
        : !entry || entry.disabled || !entry.engines.includes(engine)
          ? (extRecords.get(engine)?.preparing ? '正在读取插件与 MCP 目录' : '当前目录没有可用的彗心浏览器')
          : '';
      const memberName = snapshot.memberId && spaceOf()?.members?.find(m => m.id === snapshot.memberId)?.name;
      return { engine, reason, sessionId, memberName, selected: st.mcpServerNames.includes('mh_browser'), generation: st.browserGeneration,
        enable: generation => enableBrowser(snapshot, generation, true) };
    }
    async function enableBrowser(snapshot, generation, fromPanel) {
      const sid = snapshot.commandSessionId;
      function checkTarget() {
        if (!sameCommandContext(snapshot) || st.sending || browserControls.get(opts.sessionId) !== browserControl)
          throw Error('对话或发送状态已变更，请重新选择浏览器');
        if (fromPanel || !sid || snapshot.memberId) {
          const reason = browserControl().reason;
          if (reason) throw Error(reason);
        }
      }
      if (enablingBrowsers.has(sid)) throw Error('正在启用彗心浏览器');
      checkTarget();
      enablingBrowsers.add(sid);
      let result;
      try {
        result = await MH.api.post('/api/sessions/' + enc(sid) + '/browser/action', {
          op: 'enable', args: {}, ...(generation ? { expectedGeneration: generation } : {})
        });
      } finally { enablingBrowsers.delete(sid); }
      checkTarget();
      if (!result?.state?.enabled || !result.state.generation || result.state.sessionId !== sid ||
          ((fromPanel || snapshot.memberId) && (result.state.engine !== snapshot.engine || result.state.capabilities?.mcp !== true ||
            generation && generation !== result.state.generation))) throw Error('浏览器状态已变化，请核对页面后重新选择');
      st.browserSessionId = sid;
      st.browserGeneration = result.state.generation;
      if (!st.mcpServerNames.includes('mh_browser')) st.mcpServerNames = st.mcpServerNames.concat('mh_browser');
      persistChoice(); rememberDraft(); renderFiles(); renderBar();
      return result;
    }
    async function closeSelectedBrowser() {
      const generation = st.browserGeneration;
      const sid = st.browserSessionId || commandSnapshot().commandSessionId;
      if (!sid) throw Error('请先选择对应浏览器的成员');
      const url = '/api/sessions/' + enc(sid) + '/browser';
      let state;
      try {
        ({ state } = await MH.api.post(url + '/action', { op: 'close', args: {}, ...(generation ? { expectedGeneration: generation } : {}) }));
      } catch (err) {
        if (err.status !== 409 || !generation) throw err;
        state = await MH.api.get(url);
        if (state?.sessionId !== sid || !state.generation || state.generation === generation) throw err;
        // The selected page was replaced. Never retry close against its successor.
        MH.emit('browser:closed', { sessionId: sid, state, retiredGeneration: generation });
        return;
      }
      if (state?.status !== 'closed' || state.sessionId !== sid) throw Error('关闭状态未确认，请核对右栏浏览器');
      MH.emit('browser:closed', { sessionId: sid, state });
    }
    async function integrationMenu(kind) {
      if (local) { setError('演示模式不会连接技能或 MCP'); return; }
      const field = kind === 'skills' ? 'skillNames' : 'mcpServerNames';
      const label = kind === 'skills' ? '技能' : 'MCP 服务器';
      const snapshot = commandSnapshot();
      try {
        if (!resourceEntries(kind).length) await Promise.all([...extRecords.values()].map(record => record.promise));
        if (!sameCommandContext(snapshot)) return;
        const open = () => {
          const anchor = el.querySelector('[data-cmp="add"]');
          if (!anchor || !sameCommandContext(snapshot)) return;
          const entries = resourceEntries(kind), names = entries.map(entry => entry.slug);
          const failures = [...extRecords].filter(([, row]) => row.error).map(([engine, row]) => MH.engineName(engine) + ' · ' + row.error);
          const shared = st.target.kind === 'agent' && resourceSteps().length > 1;
          const empty = failures.join('；') || (shared ? '当前成员没有共同可选的' + label + '，可指定一位成员查看。'
            : '当前目录没有可选的' + label + '，可在「技能库」检查来源。');
          MH.menu.open(anchor, {
            reopen: true, side: 'top', label: '本次使用' + label, width: 340,
            items: [{ type: 'label', title: '选择本次对话要启用的' + label + '' }].concat(
              entries.map(entry => ({ id: entry.slug, title: entry.title, desc: entry.detail, disabled: entry.disabled && !st[field].includes(entry.slug), checked: st[field].includes(entry.slug) })),
              st[field].filter((name) => !names.includes(name)).map((name) => { const s = resourceSelection(name); return { id: name, title: (entries.find(row => row.slug === s.name)?.title || s.name) + (s.index == null ? '' : ' · 第 ' + (s.index + 1) + ' 步'), checked: true, desc: '点击移除' }; }),
              !names.length ? [{ type: 'html', html: '<div class="menu-empty">' + esc(empty) + '</div>' }] : []),
            onSelect(item) {
              if (st.sending || !sameCommandContext(snapshot)) return false;
              if (field === 'mcpServerNames' && item.id === 'mh_browser' && singleBrowserTarget()) {
                const action = st[field].includes(item.id) ? closeSelectedBrowser() : enableBrowser(snapshot);
                action.then(() => setTimeout(open, 0), err => { if (sameCommandContext(snapshot)) setError(err.message); });
                return false;
              }
              const toggle = key => {
                st[field] = st[field].includes(key) ? st[field].filter(name => name !== key) : st[field].concat(key);
                persistChoice(); rememberDraft(); renderFiles(); renderBar(); setTimeout(open, 0);
              };
              const entry = resourceByName(kind, item.id);
              if ((!entry || entry.disabled) && !st[field].includes(item.id)) { setError('此资源已从当前目录移除，请重新选择'); return; }
              if (entry && st.target.kind === 'team') chooseResourceTarget(field, entry, toggle);
              else toggle(item.id);
            }
          });
        };
        open();
      } catch (err) { if (sameCommandContext(snapshot)) setError('没能读取已导入的' + label + '：' + err.message); }
    }
    function insertTrigger(ch) {
      const pos = input.selectionStart;
      const before = input.value.slice(0, pos);
      const pad = before && !/\s$/.test(before) ? ' ' : '';
      input.value = before + pad + ch + input.value.slice(input.selectionEnd);
      const caret = pos + pad.length + ch.length;
      input.focus();
      input.setSelectionRange(caret, caret);
      grow();
      detectMention();
    }

    /* ---------- 附件 ---------- */
    function addFiles(list) {
      if (local) { setError('演示里不能添加附件'); return; }
      const maxFile = ATT_MAX_FILE;
      const maxImg = typeof ATT_MAX_IMAGE === 'number' ? ATT_MAX_IMAGE : Math.min(maxFile, 4 * 1024 * 1024);
      const maxTotal = ATT_MAX_TOTAL;
      const maxImgTotal = typeof ATT_MAX_IMAGE_TOTAL === 'number' ? ATT_MAX_IMAGE_TOTAL : Math.min(maxTotal, 12 * 1024 * 1024);
      const maxCount = typeof ATT_MAX_COUNT === 'number' ? ATT_MAX_COUNT : 12;
      const maxImgCount = typeof ATT_MAX_IMAGE_COUNT === 'number' ? ATT_MAX_IMAGE_COUNT : Math.min(maxCount, 8);
      const errs = [];
      let count = st.files.length + st.refs.length;
      let total = st.files.concat(st.refs).reduce((n, x) => n + (x.size || 0), 0);
      let imgCount = st.files.concat(st.refs).filter((x) => isImageAttachment(x)).length;
      let imgTotal = st.files.concat(st.refs).filter((x) => isImageAttachment(x)).reduce((n, x) => n + (x.size || 0), 0);
      Array.from(list || []).forEach((file) => {
        const name = file.name || '粘贴的图片.png';
        const kind = attKind(file);
        if (!kind) { errs.push('「' + name + '」无法识别为有效文件'); return; }
        const size = Number(file.size) || 0;
        if (kind === 'image' && size > maxImg) { errs.push('「' + name + '」超过 ' + Math.round(maxImg / (1024 * 1024)) + ' MB 图片上限'); return; }
        if (kind !== 'image' && size > maxFile) { errs.push('「' + name + '」超过 ' + Math.round(maxFile / (1024 * 1024)) + ' MB'); return; }
        if (count >= maxCount) { errs.push('一次最多 ' + maxCount + ' 个附件'); return; }
        if (kind === 'image' && imgCount >= maxImgCount) { errs.push('一次最多 ' + maxImgCount + ' 张图片'); return; }
        if (kind === 'image' && imgTotal + size > maxImgTotal) { errs.push('图片合计不能超过 ' + Math.round(maxImgTotal / (1024 * 1024)) + ' MB'); return; }
        if (total + size > maxTotal) { errs.push('附件合计不能超过 ' + Math.round(maxTotal / (1024 * 1024)) + ' MB'); return; }
        count++; total += size;
        if (kind === 'image') { imgCount++; imgTotal += size; }
        const resolvedKind = kind === 'image' ? 'image' : (kind === 'text' ? 'text' : 'file');
        const f = { key: MH.uid('f'), file, name, kind: resolvedKind, size, status: thread ? 'uploading' : 'pending' };
        const sourceCtx = (typeof pendingFileSources !== 'undefined' && pendingFileSources && file && typeof file === 'object')
          ? pendingFileSources.get(file) : null;
        if (sourceCtx && typeof pendingFileSources !== 'undefined' && pendingFileSources) pendingFileSources.delete(file);
        st.files.push(f);
        if (typeof startFileMaterialize === 'function' && isReadableFileBlob(file)) {
          startFileMaterialize(f, sourceCtx || { rawFile: file });
        }
        if (thread) {
          const job = enqueueUpload(f);
          if (typeof attachmentUploads !== 'undefined') attachmentUploads.set(f, job);
        }
      });
      if (errs.length) setError(errs[0] + (errs.length > 1 ? '（另有 ' + (errs.length - 1) + ' 个文件没有添加）' : ''));
      renderFiles();
      renderBar();
    }
    const pendingFileSources = typeof WeakMap === 'function' ? new WeakMap() : null;
    function isReadableFileBlob(file) {
      return Boolean(file && typeof Blob === 'function' && file instanceof Blob &&
        (typeof file.arrayBuffer === 'function' || typeof FileReader === 'function'));
    }
    function inferMimeByName(name, fallbackType) {
      const clean = String(fallbackType || '').trim();
      if (clean && clean !== 'application/octet-stream') return clean;
      const ext = String(name || '').toLowerCase().split('.').pop();
      const map = {
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
        bmp: 'image/bmp', svg: 'image/svg+xml', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown',
        json: 'application/json', csv: 'text/csv',
      };
      return map[ext] || clean || '';
    }
    function readBlobArrayBuffer(blob) {
      if (!blob) return Promise.reject(new Error('文件对象无效'));
      if (typeof blob.arrayBuffer === 'function') {
        try { return Promise.resolve(blob.arrayBuffer()); } catch (err) { return Promise.reject(err); }
      }
      if (typeof FileReader !== 'function') return Promise.reject(new Error('当前环境不支持读取文件'));
      return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error || new Error('读取文件失败'));
        r.onabort = () => reject(Object.assign(new Error('已取消读取附件'), { name: 'AbortError' }));
        try { r.readAsArrayBuffer(blob); } catch (err) { reject(err); }
      });
    }
    function normalizeFileReadErr(err) {
      if (MH && MH.api && typeof MH.api.normalizeFileReadError === 'function') {
        return MH.api.normalizeFileReadError(err);
      }
      const name = err && typeof err.name === 'string' ? err.name : '';
      const raw = err && typeof err.message === 'string' ? err.message : String(err || '');
      if (name === 'AbortError') return err;
      if (name === 'NotFoundError' || /could not be found|not found|ENOENT|ERR_FILE_NOT_FOUND|ERR_UPLOAD_FILE_CHANGED/i.test(raw)) {
        return Object.assign(
          new Error('无法读取原文件（源文件可能已移动、被临时清理，或来自微信/压缩包等暂不支持直接拖入的临时路径），请先保存到本地后拖入，或复制后 Ctrl+V 粘贴'),
          { code: 'FILE_READ_NOT_FOUND', cause: err }
        );
      }
      if (name === 'NotReadableError' || name === 'SecurityError' || /could not be read|permission|not readable|EACCES|EPERM|EBUSY/i.test(raw)) {
        return Object.assign(
          new Error('无法读取原文件（文件可能被其他程序占用、权限受限或尚未下载完成），请稍后重试或另存后添加'),
          { code: 'FILE_READ_NOT_READABLE', cause: err }
        );
      }
      return err instanceof Error ? err : new Error(raw || '读取文件失败');
    }
    function makeMemoryFile(bytes, name, mime, lastModified) {
      const part = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const resolvedMime = inferMimeByName(name, mime);
      if (typeof File === 'function') {
        try { return new File([part], name, { type: resolvedMime, lastModified: lastModified || Date.now() }); } catch (_) {}
      }
      const b = new Blob([part], { type: resolvedMime });
      try { Object.defineProperty(b, 'name', { value: name }); } catch (_) {}
      return b;
    }
    async function readFreshEntry(entry, f) {
      if (!entry || !entry.isFile || typeof entry.file !== 'function') return null;
      const delays = [0, 120, 300, 600];
      let lastErr = null;
      for (let i = 0; i < delays.length; i++) {
        if (f && f.removed) return null;
        if (delays[i] > 0 && typeof setTimeout === 'function') {
          await new Promise((resolve) => setTimeout(resolve, delays[i]));
        }
        if (f && f.removed) return null;
        try {
          const fresh = await new Promise((resolve, reject) => entry.file(resolve, reject));
          if (fresh.size > MH.api.maxBufferedAttachmentBytes) return { file: fresh };
          const buf = await readBlobArrayBuffer(fresh);
          if (buf && buf.byteLength > 0) return { buf, type: fresh.type || '', lastModified: fresh.lastModified || 0 };
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) throw lastErr;
      return null;
    }
    async function extractFallbackHtmlImage(html, maxBytes) {
      if (!html || typeof html !== 'string') return null;
      const m = html.match(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
      const rawSrc = m ? (m[1] || m[2] || m[3] || '').replace(/&amp;/g, '&').trim() : '';
      if (!rawSrc) return null;
      const dataMatch = rawSrc.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i);
      if (dataMatch && typeof atob === 'function') {
        const mime = dataMatch[1].toLowerCase();
        const b64 = dataMatch[2].replace(/\s+/g, '');
        if (Math.ceil((b64.length * 3) / 4) > maxBytes) return null;
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes.byteLength ? { bytes, type: mime } : null;
      }
      if (typeof fetch === 'function' && typeof location !== 'undefined') {
        let sameOriginPath = '';
        if (/^\/api\/files\/a_[a-f0-9]{16}$/.test(rawSrc)) sameOriginPath = rawSrc;
        else {
          try {
            const parsed = new URL(rawSrc, location.href);
            if (parsed.origin === location.origin && /^\/api\/files\/a_[a-f0-9]{16}$/.test(parsed.pathname)) {
              sameOriginPath = parsed.pathname;
            }
          } catch (_) {}
        }
        if (sameOriginPath) {
          try {
            const res = await fetch(sameOriginPath);
            if (!res.ok) return null;
            const size = Number(res.headers.get('content-length'));
            if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes || !/^image\//i.test(res.headers.get('content-type') || '')) {
              await res.body?.cancel();
              return null;
            }
            const buf = await res.arrayBuffer();
            if (!buf || !buf.byteLength || buf.byteLength > maxBytes) return null;
            return { bytes: new Uint8Array(buf), type: (res.headers.get('content-type') || '').split(';')[0].trim() };
          } catch (_) {}
        }
      }
      return null;
    }
    function validateMaterializedSize(f, newSize) {
      const maxFile = ATT_MAX_FILE;
      const maxImg = typeof ATT_MAX_IMAGE === 'number' ? ATT_MAX_IMAGE : Math.min(maxFile, 4 * 1024 * 1024);
      const maxTotal = ATT_MAX_TOTAL;
      const maxImgTotal = typeof ATT_MAX_IMAGE_TOTAL === 'number' ? ATT_MAX_IMAGE_TOTAL : Math.min(maxTotal, 12 * 1024 * 1024);
      const isImg = isImageAttachment(f);
      if (isImg && newSize > maxImg) return '「' + f.name + '」超过 ' + Math.round(maxImg / (1024 * 1024)) + ' MB 图片上限';
      if (!isImg && newSize > maxFile) return '「' + f.name + '」超过 ' + Math.round(maxFile / (1024 * 1024)) + ' MB';
      const others = st.files.filter((x) => x && x !== f && !x.removed).concat(st.refs);
      const otherTotal = others.reduce((n, x) => n + (x.size || 0), 0);
      if (otherTotal + newSize > maxTotal) return '附件合计不能超过 ' + Math.round(maxTotal / (1024 * 1024)) + ' MB';
      if (isImg) {
        const otherImgTotal = others.filter((x) => isImageAttachment(x)).reduce((n, x) => n + (x.size || 0), 0);
        if (otherImgTotal + newSize > maxImgTotal) return '图片合计不能超过 ' + Math.round(maxImgTotal / (1024 * 1024)) + ' MB';
      }
      return '';
    }
    function startFileMaterialize(f, sourceCtx) {
      const rawFile = (sourceCtx && sourceCtx.rawFile) || f.file;
      if (!isReadableFileBlob(rawFile) || rawFile.size > MH.api.maxBufferedAttachmentBytes) return null;
      const desktopBridge = (typeof window !== 'undefined' && window.mhDesktop && typeof window.mhDesktop.readDroppedFile === 'function')
        ? window.mhDesktop.readDroppedFile : null;
      // addFiles 在 drop / paste 回调中同步校验大小。只提前读取小文件，避免临时文件在排队时被源程序清理。
      const eagerBuf = readBlobArrayBuffer(rawFile);
      const eagerDesktop = !rawFile.size && desktopBridge ? desktopBridge(rawFile) : null;
      f._preparing = true;
      f._prepareError = null;
      const task = (async () => {
        let bytes = null, streamFile = null;
        let resolvedType = rawFile.type || '';
        let resolvedMtime = rawFile.lastModified || 0;
        let lastErr = null;
        let desktopRes = null;

        try {
          const buf = await eagerBuf;
          if (buf && buf.byteLength > 0) bytes = new Uint8Array(buf);
        } catch (err) {
          lastErr = err;
        }
        if (f.removed) return;

        // DataTransferItem.getAsFile() 备选句柄（某些平台/浏览器下与 dataTransfer.files[i] 不同对象）
        if (!bytes && sourceCtx && sourceCtx.altFile && sourceCtx.altFile !== rawFile && isReadableFileBlob(sourceCtx.altFile)) {
          try {
            if (sourceCtx.altFile.size > MH.api.maxBufferedAttachmentBytes) streamFile = sourceCtx.altFile;
            const altBuf = streamFile ? null : await readBlobArrayBuffer(sourceCtx.altFile);
            if (altBuf && altBuf.byteLength > 0) {
              bytes = new Uint8Array(altBuf);
              if (sourceCtx.altFile.type) resolvedType = sourceCtx.altFile.type;
            }
          } catch (err) {
            if (!lastErr) lastErr = err;
          }
        }
        if (f.removed) return;

        // 浏览器 FileReader/arrayBuffer 失败或读到 0 字节时（如微信延迟写盘/快照失效/沙箱路径），走桌面端原生磁盘读取（含短重试与文件夹识别）
        if (!bytes && !streamFile && (eagerDesktop || desktopBridge)) {
          try {
            desktopRes = await (eagerDesktop || desktopBridge(rawFile));
            if ((!desktopRes || !desktopRes.ok) && sourceCtx && sourceCtx.altFile && sourceCtx.altFile !== rawFile && desktopBridge) {
              const altDesktop = await desktopBridge(sourceCtx.altFile);
              if (altDesktop && altDesktop.ok) desktopRes = altDesktop;
            }
            if (f.removed) return;
            if (desktopRes && desktopRes.ok && desktopRes.kind === 'directory' && desktopRes.path) {
              f.removed = true;
              st.files = st.files.filter((x) => x.key !== f.key);
              if (typeof attachmentPreviews !== 'undefined' && attachmentPreviews) attachmentPreviews.release(f.key);
              if (typeof addFolder === 'function') addFolder(desktopRes.path, desktopRes.name);
              renderFiles();
              renderBar();
              return;
            }
            if (desktopRes && desktopRes.ok && desktopRes.kind === 'file' && desktopRes.bytes && desktopRes.bytes.byteLength > 0) {
              bytes = desktopRes.bytes instanceof Uint8Array ? desktopRes.bytes : new Uint8Array(desktopRes.bytes);
              if (desktopRes.type) resolvedType = desktopRes.type;
            }
          } catch (err) {
            if (!lastErr) lastErr = err;
          }
        }
        if (f.removed) return;

        // 延迟落盘或超过桌面桥接缓冲上限时，尝试重新取得可由浏览器直接上传的 File。
        if (!bytes && !streamFile && sourceCtx && sourceCtx.entry && sourceCtx.entry.isFile) {
          try {
            const fresh = await readFreshEntry(sourceCtx.entry, f);
            if (fresh && fresh.file) streamFile = fresh.file;
            if (fresh && fresh.buf && fresh.buf.byteLength > 0) {
              bytes = new Uint8Array(fresh.buf);
              if (fresh.type) resolvedType = fresh.type;
              if (fresh.lastModified) resolvedMtime = fresh.lastModified;
            }
          } catch (err) {
            if (!lastErr) lastErr = err;
          }
        }
        if (f.removed) return;

        // 单图拖入仍未读到字节时，安全回退解析 data:image 或同源 /api/files 图片
        if (!bytes && !streamFile && sourceCtx && sourceCtx.singleFileDrop && sourceCtx.html && isImageAttachment(f)) {
          const maxImg = typeof ATT_MAX_IMAGE === 'number' ? ATT_MAX_IMAGE : 4 * 1024 * 1024;
          const htmlImg = await extractFallbackHtmlImage(sourceCtx.html, maxImg);
          if (htmlImg && htmlImg.bytes && htmlImg.bytes.byteLength > 0) {
            bytes = htmlImg.bytes;
            if (htmlImg.type) resolvedType = htmlImg.type;
          }
        }
        if (f.removed) return;

        if (streamFile || bytes || desktopRes?.kind === 'too-large') {
          const size = streamFile?.size || bytes?.byteLength || desktopRes.size || 0;
          const limitErr = validateMaterializedSize(f, size) ||
            (!streamFile && !bytes && '无法读取临时大文件「' + f.name + '」，请先保存到本地，再按 Ctrl+U 添加');
          if (limitErr) {
            f.removed = true;
            st.files = st.files.filter((x) => x.key !== f.key);
            if (typeof attachmentPreviews !== 'undefined' && attachmentPreviews) attachmentPreviews.release(f.key);
            setError(limitErr);
            renderFiles();
            renderBar();
            return;
          }
          f.file = streamFile || makeMemoryFile(bytes, f.name, resolvedType, resolvedMtime);
          f.size = size;
          if (f.file.type) f.mime = f.file.type;
          f._buffered = !streamFile;
          f._prepareError = null;
          f._sourceCtx = null;
          if (typeof attachmentPreviews !== 'undefined' && attachmentPreviews) attachmentPreviews.release(f.key);
          renderFiles();
          renderBar();
          return;
        }

        // 所有读取与恢复路径均未获取到有效字节
        let err;
        if ((desktopRes && desktopRes.kind === 'empty') || (!lastErr && (!desktopRes || desktopRes.kind === 'unsupported' || desktopRes.kind === 'no-path'))) {
          err = Object.assign(new Error('文件是空的（0 字节），无法作为附件上传'), { code: 'FILE_EMPTY' });
        } else if (desktopRes && desktopRes.kind === 'unreadable') {
          err = normalizeFileReadErr({ name: 'NotReadableError', message: desktopRes.code || 'EACCES' });
        } else {
          err = normalizeFileReadErr(lastErr || { name: 'NotFoundError' });
        }
        f._prepareError = err;
        f._sourceCtx = {
          rawFile,
          entry: (sourceCtx && sourceCtx.entry) || null,
          html: (sourceCtx && sourceCtx.html) || '',
          singleFileDrop: Boolean(sourceCtx && sourceCtx.singleFileDrop),
        };
        f._canRecoverRetry = Boolean(
          (desktopBridge && (!desktopRes || (desktopRes.kind !== 'unsupported' && desktopRes.kind !== 'no-path'))) ||
          (sourceCtx && sourceCtx.entry && sourceCtx.entry.isFile)
        );
        if (!thread && f.status !== 'ready') {
          f.status = 'error';
          f.error = String(err.message || '读取文件失败').replace(/[。.]+$/, '');
          f.errorCode = err.code || '';
          const retryHint = !(f.errorCode === 'FILE_EMPTY' || (f.errorCode === 'FILE_READ_NOT_FOUND' && !f._canRecoverRetry));
          setError('「' + f.name + '」上传失败：' + f.error + (retryHint ? '。可点击附件重试或再次发送' : ''));
          renderFiles();
          renderBar();
        }
      })().finally(() => {
        f._preparing = false;
        if (f._preparePromise === task) f._preparePromise = null;
        if (!f.removed && !thread) { renderFiles(); renderBar(); }
      });
      f._preparePromise = task;
      return task;
    }
    function addFolder(folderPath, displayName) {
      if (local) { setError('演示里不能添加文件夹'); return; }
      const raw = String(folderPath || '').trim();
      if (!raw) return;
      if (!Array.isArray(st.folders)) st.folders = [];
      const key = typeof normPathLoose === 'function' ? normPathLoose(raw) : raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (st.folders.some((d) => d && (typeof normPathLoose === 'function' ? normPathLoose(d.path) : String(d.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()) === key)) {
        if (typeof MH.toast === 'function') MH.toast('该文件夹已在附件列表中');
        return;
      }
      if (st.folders.length >= 8) { setError('一次最多附带 8 个本地文件夹'); return; }
      const name = String(displayName || '').trim() || (typeof MH.basename === 'function' ? MH.basename(raw) : raw.split(/[\\/]/).filter(Boolean).pop()) || raw;
      st.folders.push({ path: raw, name });
      if (typeof rememberDraft === 'function') rememberDraft();
      renderFiles();
      renderBar();
    }
    function removeFolder(folderPath) {
      if (!Array.isArray(st.folders)) return;
      const key = typeof normPathLoose === 'function' ? normPathLoose(folderPath) : String(folderPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      st.folders = st.folders.filter((d) => d && (typeof normPathLoose === 'function' ? normPathLoose(d.path) : String(d.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()) !== key);
      if (typeof rememberDraft === 'function') rememberDraft();
      renderFiles();
      renderBar();
    }
    async function pickLocalFolder() {
      if (local) { setError('演示里不能添加文件夹'); return; }
      if (typeof M !== 'undefined' && M && typeof M.browseFolder === 'function') {
        try {
          const picked = await M.browseFolder({ title: '选择要附带的本地文件夹' });
          if (picked && !picked.cancelled && picked.path) {
            addFolder(picked.path);
          }
          return;
        } catch (err) {
          if (err && err.status !== 404 && err.status !== 501) {
            setError((err && err.message) || '选择本地文件夹失败');
            return;
          }
        }
      }
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
      const dirInput = document.createElement('input');
      dirInput.type = 'file';
      dirInput.multiple = true;
      dirInput.setAttribute('webkitdirectory', '');
      dirInput.webkitdirectory = true;
      dirInput.addEventListener('change', () => {
        const picked = Array.from(dirInput.files || []);
        if (!picked.length) return;
        const first = picked[0];
        const rel = String(first.webkitRelativePath || '');
        const rootName = rel ? rel.split('/')[0] : (first.name || '本地文件夹');
        let resolvedPath = '';
        if (typeof first.path === 'string' && first.path) {
          const normFull = first.path.replace(/\\/g, '/');
          const relParts = rel.split('/').filter(Boolean);
          if (relParts.length > 1) {
            const suffix = '/' + relParts.slice(1).join('/');
            if (normFull.endsWith(suffix)) resolvedPath = first.path.slice(0, first.path.length - suffix.length);
          }
          if (!resolvedPath) resolvedPath = first.path.replace(/[\\/][^\\/]+$/, '');
        }
        addFolder(resolvedPath || rootName, rootName);
      }, { once: true });
      dirInput.click();
    }
    // 串行上传队列：粘贴/选择多张图片时逐个上传，避免并发写附件索引冲突，同时立刻展示所有缩略图
    let uploadQueueRunning = false;
    const uploadQueuePending = [];
    function runNextQueuedUpload() {
      if (uploadQueueRunning) return;
      while (uploadQueuePending.length) {
        const next = uploadQueuePending.shift();
        if (next.f.removed || next.signal?.aborted) {
          next.resolve();
          continue;
        }
        uploadQueueRunning = true;
        let p;
        try { p = Promise.resolve(upload(next.f, next.sessionId, next.signal)); }
        catch (err) { p = Promise.reject(err); }
        p.catch(() => {}).finally(() => {
          uploadQueueRunning = false;
          next.resolve();
          runNextQueuedUpload();
        });
        return;
      }
    }
    function enqueueUpload(f, sessionId, signal) {
      let resolveJob;
      const promise = new Promise((resolve) => { resolveJob = resolve; });
      uploadQueuePending.push({ f, sessionId, signal, resolve: resolveJob });
      runNextQueuedUpload();
      return promise;
    }
    function isTransientUploadError(err) {
      if (!err || err.name === 'AbortError' || err.code === 'LOCAL_REQUEST_CANCELLED') return false;
      if (err.errorInfo && err.errorInfo.retryable === true) return true;
      if (err.status === 0 || err.code === 'UPLOAD_ACK_UNKNOWN' || err.code === 'LOCAL_REQUEST_TIMEOUT') return true;
      const status = Number(err.status);
      if (Number.isInteger(status) && (status >= 500 || status === 408 || status === 429)) return true;
      return false;
    }
    function waitUploadRetryDelay(ms, f, signal) {
      if (typeof setTimeout !== 'function') return Promise.resolve();
      return new Promise((resolve) => {
        if (f.removed || signal?.aborted) { resolve(); return; }
        const onAbort = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    async function upload(f, sessionId, signal) {
      const attempt = (f.uploadAttempt || 0) + 1;
      f.uploadAttempt = attempt;
      f.status = 'uploading';
      f.error = '';
      f.errorCode = '';
      renderFiles();
      renderBar();
      const awaitPrepare = (promise) => {
        if (!signal || typeof signal.addEventListener !== 'function') return promise;
        return new Promise((resolve, reject) => {
          if (signal.aborted) { reject(Object.assign(new Error('已取消读取附件，草稿和文件已保留'), { name: 'AbortError' })); return; }
          const onAbort = () => reject(Object.assign(new Error('已取消读取附件，草稿和文件已保留'), { name: 'AbortError' }));
          signal.addEventListener('abort', onAbort, { once: true });
          Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
        });
      };
      for (let tryIdx = 0; tryIdx < 2; tryIdx++) {
        try {
          if (f._preparePromise) {
            await awaitPrepare(f._preparePromise);
            if (f.removed || f.uploadAttempt !== attempt || signal?.aborted) return;
            if (f._prepareError) throw f._prepareError;
          } else if (!f._buffered && f._prepareError && f._sourceCtx && typeof startFileMaterialize === 'function') {
            f._prepareError = null;
            const retryPrep = startFileMaterialize(f, f._sourceCtx);
            if (retryPrep) await awaitPrepare(retryPrep);
            if (f.removed || f.uploadAttempt !== attempt || signal?.aborted) return;
            if (f._prepareError) throw f._prepareError;
          }
          if (f.removed || f.uploadAttempt !== attempt || signal?.aborted) return;
          const s = sessionId ? M.session(sessionId) : getSession();
          const meta = await M.upload(s.id, f.file, { isCancelled: () => !!f.removed, signal });
          if (f.removed || f.uploadAttempt !== attempt || signal?.aborted) return;
          f.id = meta.id;
          if (meta.kind === 'image' || meta.kind === 'text' || meta.kind === 'file') f.kind = meta.kind;
          if (meta.mime) f.mime = meta.mime;
          f.error = '';
          f.errorCode = '';
          f.status = 'ready';
          renderFiles();
          renderBar();
          return;
        } catch (err) {
          if (f.uploadAttempt !== attempt) return;
          if (f.removed) { setError('移除附件失败：' + err.message); return; }
          if (tryIdx === 0 && !signal?.aborted && isTransientUploadError(err)) {
            await waitUploadRetryDelay(250, f, signal);
            if (f.removed || f.uploadAttempt !== attempt || signal?.aborted) return;
            continue;
          }
          const normalized = (typeof normalizeFileReadErr === 'function' && err && !err.status && !err.code)
            ? normalizeFileReadErr(err) : err;
          f.status = 'error';
          f.error = String((normalized && normalized.message) || '上传失败').replace(/[。.]+$/, '') || '上传失败';
          f.errorCode = (normalized && normalized.code) ? String(normalized.code) : '';
          const retryHint = !(f.errorCode === 'FILE_EMPTY' || (f.errorCode === 'FILE_READ_NOT_FOUND' && f._canRecoverRetry === false));
          if (!signal?.aborted) setError('「' + f.name + '」上传失败：' + f.error + (retryHint ? '。可点击附件重试或再次发送' : ''));
          renderFiles();
          renderBar();
          return;
        }
      }
    }
    function retryFile(key) {
      const f = st.files.find((x) => x.key === key);
      if (!f || f.removed || f.status === 'uploading' || !f.file || st.sending) return;
      if (st.error) setError('');
      const targetSession = thread ? getSession() : (st.draftSession && M.session(st.draftSession));
      if (targetSession) {
        f.status = 'uploading';
        f.error = '';
        f.errorCode = '';
        const job = enqueueUpload(f, targetSession.id);
        if (typeof attachmentUploads !== 'undefined') attachmentUploads.set(f, job);
        renderFiles();
        renderBar();
      } else {
        f.status = 'pending';
        f.error = '';
        f.errorCode = '';
        if (!f._buffered && f._sourceCtx && typeof startFileMaterialize === 'function') {
          f._prepareError = null;
          startFileMaterialize(f, f._sourceCtx);
        }
        renderFiles();
        renderBar();
      }
    }
    async function removeFile(key) {
      const f = st.files.find((x) => x.key === key);
      if (f) f.removed = true;
      st.files = st.files.filter((x) => x.key !== key);
      renderFiles();
      renderBar();
      const s = thread ? getSession() : (st.draftSession && M.session(st.draftSession));
      if (f && f.id && s) {
        try { await M.removeAttachment(s.id, f.id); }
        catch (err) {
          f.removed = false;
          if (!st.files.some((x) => x.key === f.key)) st.files.push(f);
          renderFiles();
          renderBar();
          setError('移除附件失败：' + err.message);
        }
      }
    }

    /* ---------- 首页：按需创建会话（复用同项目的空白会话，避免侧栏堆积） ---------- */
    async function ensureSession(o) {
      if (st.local) return null;
      o = o || {};
      const submitViewKey = o.submitViewKey || submissionContextKey();
      const project = o.project !== undefined ? o.project : st.project;
      const target = o.target || st.target;
      const firstStep = (o.team || target.kind === 'team') ? (((o.team || teamById(target.id)) || {}).steps || [])[0] : null;
      const engine = firstStep ? firstStep.engine : (target.kind === 'agent' ? target.id : firstUsableAgent());
      if (!project) { if (o.quiet) return null; throw new Error('请先选择项目'); }
      let s = st.draftSession ? M.session(st.draftSession) : null;
      const sourceId = firstStep ? firstStep.sourceConnectionId : o.sourceConnectionId !== undefined ? o.sourceConnectionId : st.sourceConnectionId;
      const model = (firstStep ? firstStep.model : o.model !== undefined ? o.model : st.model) || null;
      const effort = (firstStep ? firstStep.effort : o.effort !== undefined ? o.effort : st.effort) || null;
      const requestedMode = firstStep ? firstStep.executionMode : o.mode !== undefined ? o.mode : st.mode;
      const executionMode = M.checkedExecutionMode(engine, requestedMode);
      const sourceConnectionRevision = engine === 'pi' ? (firstStep ? firstStep.sourceConnectionRevision : o.sourceConnectionRevision) ?? (M.modelSource(sourceId) || {}).revision : undefined;
      // 团队空间：会话带上 spaceId / memberId；只复用同一空间、同一成员的空白会话
      const explicitSpace = Object.prototype.hasOwnProperty.call(o, 'spaceId');
      const sp = explicitSpace ? (o.spaceId ? SP && SP.byId(o.spaceId) : null) : spaceOf();
      if (explicitSpace && o.spaceId && !sp) throw new Error('提交时所属的团队空间已不可用，草稿已保留');
      const memberId = sp ? (o.memberId !== undefined ? o.memberId : st.memberId) || null : null;
      const spaceBody = sp ? { spaceId: sp.id, memberId } : {};
      const hasStagedForDraft = Boolean(s && (st.files.some((f) => f && f.id) || st.refs.length));
      const matchesBase = (x) => x.engine === engine && (x.model || null) === model && (x.effort || null) === effort &&
        (x.spaceId || null) === (sp ? sp.id : null) && (x.memberId || null) === memberId &&
        (engine !== 'pi' || (x.sourceConnectionId === sourceId && x.sourceConnectionRevision === sourceConnectionRevision && !M.piBindingLocked(x)));
      const matchesSource = (x) => matchesBase(x) && M.normalizeExecutionMode(engine, x.executionMode) === executionMode;
      if (s && projectPathKey(s.project) === projectPathKey(project) && matchesBase(s) && M.normalizeExecutionMode(engine, s.executionMode) !== executionMode && (hasStagedForDraft || (!(s.messages || []).length && !s.busy)) && typeof M.patchSession === 'function') {
        try {
          const patched = await M.patchSession(s.id, { executionMode });
          if (patched && patched.id) s = patched;
          else s.executionMode = executionMode;
        } catch (_) {
          if (!hasStagedForDraft) s = null;
        }
      } else if (s && (projectPathKey(s.project) !== projectPathKey(project) || !matchesSource(s))) {
        s = null;
      }
      if (!s) {
        s = M.sessions.find((x) => matchesSource(x) && !x.hasRelocatedHistory && !x.relocatedHistories?.length && !(x.messages || []).length && !x.pinned && !x.busy && projectPathKey(x.project) === projectPathKey(project) &&
          (!x.title || x.title === '新会话') && !M.sessionTasks(x.id).length && !M.sessionWorkflows(x.id).length) || null;
      }
      if (!s) {
        s = await M.createSession({ project, engine, model, effort, executionMode, ...(o.title ? { title: o.title } : {}), ...spaceBody, ...(engine === 'pi' ? { sourceConnectionId: sourceId, sourceConnectionRevision } : {}) }, { signal: o.signal });
      } else if (sp && o.title && (!s.title || s.title === '新会话') && typeof M.patchSession === 'function') {
        await Promise.resolve(M.patchSession(s.id, { title: o.title })).catch(() => {});
      }
      if (!o.signal?.aborted && el.isConnected && submitViewKey === submissionContextKey()) st.draftSession = s.id;
      return s;
    }
    function submissionContextKey() {
      return JSON.stringify([spaceOf()?.id || null, projectPathKey(st.project), st.target, st.memberId || null,
        st.model || null, st.sourceConnectionId || null, st.sourceConnectionRevision ?? null, st.effort || null, st.mode,
        st.collaborationMode || null, st.target.kind === 'team' ? teamById(st.target.id) : null]);
    }
    function retainFailedSubmission(submitted, error, quiet = false) {
      failedSubmissions._seq = (failedSubmissions._seq || 0) + 1;
      const entryKey = (submitted && submitted.submissionId) || (recoveryKey + ':' + failedSubmissions._seq);
      failedSubmissions.delete(entryKey);
      failedSubmissions.set(entryKey, { submitted: { submissionId: entryKey, rawText: submitted.rawText, viewKey: submitted.viewKey, spaceId: submitted.spaceId, project: submitted.project,
        requestIdentity: submitted.receiptPending ? submitted.submissionTracker?.current : submitted.requestIdentity || null,
        expectedTurnId: submitted.expectedTurnId || null,
        ...(submitted.collaborationMode ? { collaborationMode: submitted.collaborationMode } : {}),
        ...(submitted.literalBody === true ? { literalBody: true } : {}),
        sessionId: submitted.sessionId, files: (submitted.files || []).slice(), refs: (submitted.refs || []).slice(),
        ...copyDraftResources(submitted) }, error: error?.message || '提交未完成' });
      while (failedSubmissions.size > 20) failedSubmissions.delete(failedSubmissions.keys().next().value);
      MH.emit?.('compose:submission-recovery');
      if (!quiet) MH.toast('原提交未完成，原稿已暂存；当前草稿保持不变', { icon: 'info', action: { label: '查看原稿', run: () => showFailedSubmission(entryKey) } });
    }
    function retainStashedDraft(stashed) {
      if (!stashed || !hasComposerContent(stashed, stashed.text)) return null;
      failedSubmissions._seq = (failedSubmissions._seq || 0) + 1;
      const entryKey = recoveryKey + ':stashed:' + failedSubmissions._seq;
      failedSubmissions.set(entryKey, {
        kind: 'stashed-draft',
        submitted: {
          submissionId: entryKey,
          rawText: stashed.text || '',
          viewKey: stashed.viewKey || submissionContextKey(),
          spaceId: stashed.spaceId !== undefined ? stashed.spaceId : (spaceOf()?.id || null),
          project: stashed.project !== undefined ? stashed.project : st.project,
          sessionId: stashed.sessionId !== undefined ? stashed.sessionId : (thread ? opts.sessionId : (st.draftSession || null)),
          ...(stashed.collaborationMode ? { collaborationMode: stashed.collaborationMode } : {}),
          ...(stashed.literalBody === true ? { literalBody: true } : {}),
          files: (stashed.files || []).slice(),
          refs: (stashed.refs || []).slice(),
          ...copyDraftResources(stashed),
        },
        error: '恢复失败原稿前暂存的原草稿（输入框已有新内容或已切换视图，未自动覆盖）',
      });
      while (failedSubmissions.size > 20) failedSubmissions.delete(failedSubmissions.keys().next().value);
      MH.emit?.('compose:submission-recovery');
      return entryKey;
    }
    function stashedMatchesView(stashed) {
      if (!stashed || !el.isConnected) return false;
      return thread
        ? opts.sessionId === stashed.sessionId
        : ((spaceOf()?.id || null) === (stashed.spaceId ?? null) && projectPathKey(st.project) === projectPathKey(stashed.project));
    }
    function currentRecoveryDraft() {
      return { text: st.pasteText ? draftWithPaste() : input.value, files: st.files.slice(), refs: st.refs.slice(), ...copyDraftResources(st),
        ...(st.collaborationMode ? { collaborationMode: st.collaborationMode } : {}),
        ...(st.literalBody === true ? { literalBody: true } : {}),
        viewKey: submissionContextKey(), spaceId: spaceOf()?.id || null, project: st.project,
        sessionId: thread ? opts.sessionId : (st.draftSession || null) };
    }
    function applyRecoveryDraft(draft, text) {
      st.files = (draft.files || []).slice();
      st.refs = (draft.refs || []).slice();
      if (draft.collaborationMode === 'plan' || draft.collaborationMode === 'default') st.collaborationMode = draft.collaborationMode;
      st.literalBody = draft.literalBody === true;
      if (typeof unmarkSubmittedAttachments === 'function') {
        const sid = draft.sessionId || (thread ? opts.sessionId : st.draftSession);
        if (sid) unmarkSubmittedAttachments(sid, st.files.map(f => f && f.id).concat(st.refs.map(r => r && r.id)).filter(Boolean));
      }
      applyDraftResources(draft);
      if (typeof setText === 'function') setText(text || '');
      else input.value = text || '';
    }
    function copyDraftText(raw) {
      const val = String(raw || '');
      if (!val) { MH.toast('没有可复制的文字内容'); return; }
      const clip = typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function' ? navigator.clipboard : null;
      if (clip) {
        clip.writeText(val).then(() => MH.toast('已复制原稿文字', { icon: 'check-circle' }), () => MH.toast('复制失败，请手动选中复制'));
      } else {
        MH.toast('当前环境不支持自动复制，请手动选中复制');
      }
    }
    function spaceLabelFor(spaceId) {
      if (!spaceId) return '个人空间';
      const found = SP && typeof SP.byId === 'function' ? SP.byId(spaceId) : null;
      return (found && found.name) || spaceId;
    }
    function showStashedDraft() {
      const stashed = st._stashedDraftBeforeRecovery;
      if (!stashed) { MH.toast('没有待还原的暂存草稿'); return; }
      const inOriginalView = () => stashedMatchesView(stashed);
      const fileCount = (stashed.files || []).length;
      const refCount = (stashed.refs || []).length;
      const metaParts = ['原空间：' + spaceLabelFor(stashed.spaceId)];
      if (stashed.project) metaParts.push('原项目：' + stashed.project);
      if (fileCount || refCount) metaParts.push('包含：' + [fileCount ? fileCount + ' 个附件' : '', refCount ? refCount + ' 个引用' : ''].filter(Boolean).join(' · '));
      MH.modal({
        title: '恢复原稿前暂存的原草稿',
        width: 600,
        desc: '由于输入框已有新内容，系统没有覆盖当前草稿。你可以将原草稿还原到输入框（当前输入框内容会自动暂存），或明确放弃。',
        body: '<p class="st-foot" style="margin:0 0 10px">' + esc(metaParts.join(' · ')) + '</p>'
          + '<label class="field"><span class="field-label">暂存草稿正文</span><textarea class="textarea" rows="8" readonly>' + esc(stashed.text || '') + '</textarea></label>',
        foot: '<button type="button" class="btn btn-ghost" data-stashed-discard>放弃暂存草稿</button>'
          + (stashed.text ? '<button type="button" class="btn btn-secondary" data-stashed-copy>' + (typeof MH.icon === 'function' ? MH.icon('copy', 'ic-xs') : '') + '复制文字</button>' : '')
          + '<button type="button" class="btn btn-ghost" data-close>先保留</button>'
          + '<button type="button" class="btn btn-primary" data-stashed-swap' + (inOriginalView() ? '' : ' disabled') + '>还原到输入框</button>',
        onMount: (box, close) => {
          const copyBtn = box.querySelector('[data-stashed-copy]');
          if (copyBtn && typeof copyBtn.addEventListener === 'function') copyBtn.addEventListener('click', () => copyDraftText(stashed.text));
          box.querySelector('[data-stashed-discard]').addEventListener('click', () => {
            st._stashedDraftBeforeRecovery = null;
            renderHistoryNotice();
            MH.emit?.('compose:submission-recovery');
            close();
          });
          box.querySelector('[data-stashed-swap]').addEventListener('click', () => {
            if (!inOriginalView()) { MH.toast('当前空间或项目已变化，请回到原归属后再还原'); return; }
            st._stashedDraftBeforeRecovery = hasComposerContent(st, input.value) ? currentRecoveryDraft() : null;
            applyRecoveryDraft(stashed, stashed.text);
            rememberDraft(); grow(); renderAll();
            MH.emit?.('compose:submission-recovery');
            close();
          });
        },
      });
    }
    function restoreStashedDraft() {
      const stashed = st._stashedDraftBeforeRecovery;
      if (!stashed) return;
      if (stashedMatchesView(stashed) && !hasComposerContent(st, input.value)) {
        st._stashedDraftBeforeRecovery = null;
        applyRecoveryDraft(stashed, stashed.text);
        rememberDraft(); grow(); renderAll();
        MH.emit?.('compose:submission-recovery');
        return;
      }
      showStashedDraft();
    }
    function showFailedSubmission(key) {
      const entry = failedSubmissions.get(key);
      if (!entry) { MH.toast('这份原稿已恢复或不在当前窗口中'); return; }
      const submitted = entry.submitted;
      const isStashed = entry.kind === 'stashed-draft';
      const originalView = () => el.isConnected && (thread
        ? opts.sessionId === submitted.sessionId
        : ((spaceOf()?.id || null) === submitted.spaceId && projectPathKey(st.project) === projectPathKey(submitted.project)));
      MH.modal({ title: isStashed ? '恢复原稿前暂存的原草稿' : '提交失败的原稿', width: 600,
        desc: isStashed
          ? '这份原草稿在恢复失败原稿前被暂存，未自动覆盖输入框。可还原到输入框或明确放弃。'
          : '最近20份原稿只暂存在当前窗口，重载前请恢复或复制。恢复只放入本条原稿及其附件，不会混入其他消息或当前未提交草稿；发送完成后自动还原原草稿。',
        body: '<p class="st-foot" style="margin:0 0 8px">原空间：' + esc(spaceLabelFor(submitted.spaceId)) + (submitted.project ? ' · 原项目：' + esc(submitted.project) : '') + '</p>' +
          (entry.error ? '<p class="field-error" role="alert" style="margin:0 0 10px">' + esc(entry.error) + '</p>' : '') +
          '<label class="field"><span class="field-label">原稿</span><textarea class="textarea" rows="8" readonly>' + esc(submitted.rawText) + '</textarea></label>' +
          '<p class="st-foot" style="margin:8px 0 0">请回到原空间和项目再恢复文字；原团队、模型、附件等设置仍需在发送前确认。</p>',
        foot: (isStashed ? '<button type="button" class="btn btn-ghost" data-submission-discard>放弃暂存草稿</button>' : '') +
          (submitted.rawText ? '<button type="button" class="btn btn-secondary" data-submission-copy>' + (typeof MH.icon === 'function' ? MH.icon('copy', 'ic-xs') : '') + '复制原稿</button>' : '') +
          '<button type="button" class="btn btn-ghost" data-close>保留原稿</button><button type="button" class="btn btn-primary" data-submission-restore' + (originalView() ? '' : ' disabled') + '>把原文放入输入框</button>',
        onMount: (box, close) => {
          const copyBtn = box.querySelector('[data-submission-copy]');
          if (copyBtn && typeof copyBtn.addEventListener === 'function') copyBtn.addEventListener('click', () => copyDraftText(submitted.rawText));
          const discardBtn = box.querySelector('[data-submission-discard]');
          if (discardBtn) discardBtn.addEventListener('click', () => {
            failedSubmissions.delete(key);
            renderHistoryNotice();
            MH.emit?.('compose:submission-recovery');
            close();
          });
          box.querySelector('[data-submission-restore]').addEventListener('click', () => {
            if (!originalView()) { MH.toast('当前空间或项目已变化，请回到原归属后再恢复'); return; }
            const hasComposerDraft = hasComposerContent(st, input.value);
            if (!st._restoredRecoveryKey && hasComposerDraft) {
              if (st._stashedDraftBeforeRecovery) retainStashedDraft(st._stashedDraftBeforeRecovery);
              st._stashedDraftBeforeRecovery = currentRecoveryDraft();
            } else if (st._restoredRecoveryKey && hasComposerDraft) {
              const origEntry = st._restoredSnapshot || failedSubmissions.get(st._restoredRecoveryKey)?.submitted || null;
              const fSig = (list) => JSON.stringify((list || []).map((f) => f && (f.id || f.key || f.name || '')).filter(Boolean));
              const rSig = (list) => JSON.stringify((list || []).map((r) => r && (r.id || r.name || '')).filter(Boolean));
              const origText = origEntry ? (origEntry.text !== undefined ? origEntry.text : (origEntry.rawText || '')) : '';
              const edited = !origEntry
                || input.value !== origText
                || fSig(st.files) !== fSig(origEntry.files)
                || rSig(st.refs) !== rSig(origEntry.refs)
                || JSON.stringify(copyDraftResources(st)) !== JSON.stringify(copyDraftResources(origEntry));
              if (edited) {
                retainStashedDraft(currentRecoveryDraft());
              }
            }
            if (isStashed) {
              failedSubmissions.delete(key);
              st._restoredRecoveryKey = null;
              st._restoredSubmissionId = null;
              st._restoredSnapshot = null;
            } else {
              st._restoredRecoveryKey = key;
              st._restoredSubmissionId = submitted.submissionId || key;
              st._restoredSnapshot = {
                text: submitted.rawText || '',
                ...(submitted.literalBody === true ? { literalBody: true } : {}),
                files: (submitted.files || []).slice(),
                refs: (submitted.refs || []).slice(),
                ...copyDraftResources(submitted),
              };
            }
            applyRecoveryDraft(submitted, submitted.rawText);
            if (submitted.sessionId && M.session(submitted.sessionId)) st.draftSession = submitted.sessionId;
            rememberDraft(); renderAll();
            MH.emit?.('compose:submission-recovery'); close();
          });
        }
      });
    }

    /* ---------- 来源设置改过之后，让原对话继续 ---------- */
    function offerSourceRebind(session, source, sendOptions) {
      const targetRevision = Number.isSafeInteger(source?.revision) && source.revision >= 1 ? source.revision : null;
      MH.confirm({
        title: '模型来源的设置改过了',
        desc: '「' + (source.name || 'Pi 模型来源') + '」在这段对话开始之后被修改过' + (targetRevision != null ? '（待确认版本 v' + targetRevision + '）' : '') + '（比如图片输入、思考强度、模型列表或 API Key）。要让这段对话按现在的设置继续吗？聊天记录和上下文都会保留，草稿和附件也不会丢。',
        ok: '按新设置继续',
        onOk: async () => {
          if (st.sending) return;
          st.sending = true; renderBar();
          let result = null, failure = null;
          try {
            result = await M.rebindPiSource(session.id, targetRevision != null ? { targetRevision } : {});
          } catch (err) { failure = err; }
          st.sending = false;
          if (!el.isConnected) return;
          renderBar();
          if (failure) {
            if (failure.code === 'REBIND_VERSION_CONFLICT' || failure.body?.code === 'REBIND_VERSION_CONFLICT') {
              try { if (typeof M.refreshModelSources === 'function') await M.refreshModelSources(); } catch (_) {}
              const latest = M.modelSource?.(source.id) || null;
              if (latest && latest.revision !== targetRevision) {
                setError((failure.message || '模型来源版本在确认期间再次更新') + '，请重新确认最新版本后再发送。草稿和附件已保留。');
                offerSourceRebind(M.session?.(session.id) || session, latest, sendOptions);
                return;
              }
            }
            setError((failure.message || '没能更新来源设置') + '。草稿和附件已保留。');
            return;
          }
          const confirmedRev = result?.toRevision ?? result?.session?.piBinding?.sourceConnectionRevision ?? result?.session?.sourceConnectionRevision ?? targetRevision;
          if (confirmedRev != null) st.sourceConnectionRevision = confirmedRev;
          submit(Object.assign({}, sendOptions, { sourceRebound: true }));
        }
      });
    }

    /* ---------- 发送 ---------- */
    async function submit(sendOptions) {
      if (!sendOptions?._frozenSubmission && typeof voiceInput !== 'undefined') voiceInput?.commitDraft?.();
      if (st.pasteText && !sendOptions?._frozenSubmission) {
        input.value = draftWithPaste();
        clearPaste();
        grow(); saveDraft();
      }
      st._pendingQueue = st._pendingQueue || [];
      function publishWaiting(sessionId) {
        if (!sessionId || typeof M.setWaitingSubmissions !== 'function') return;
        M.setWaitingSubmissions(sessionId, st._pendingQueue.filter(d => d.originSessionId === sessionId).map(d => ({
          id: d.submissionId, text: d.text, files: d.files.concat(d.refs), createdAt: d.createdAt,
        })));
      }
      const nextSubmissionId = () => {
        st._submissionSeq = (st._submissionSeq || 0) + 1;
        return typeof MH !== 'undefined' && typeof MH.uid === 'function'
          ? MH.uid('sub')
          : ('sub_' + Date.now() + '_' + st._submissionSeq);
      };
      const restoreFrozenToDraft = (items) => {
        if (!items || !items.length) return;
        if (el.isConnected && items.length === 1 && !hasComposerContent(st, input.value)
          && items[0].viewKey === submissionContextKey()) {
          const item = items[0];
          if (item.restoredRecoveryKey) {
            st._restoredRecoveryKey = item.restoredRecoveryKey;
            st._restoredSubmissionId = item.restoredRecoveryKey;
            st._restoredSnapshot = null;
          }
          input.value = item.rawText || '';
          st.files = (item.files || []).slice();
          st.refs = (item.refs || []).slice();
          if (item.collaborationMode === 'plan' || item.collaborationMode === 'default') st.collaborationMode = item.collaborationMode;
          st.literalBody = item.literalBody === true;
          applyDraftResources(item);
          rememberDraft(); grow(); if (typeof saveDraft === 'function') saveDraft(); renderAll();
          return;
        }
        // Audit #15: If the user switched away before pending frozen items
        // settled, retain a distinct recovery record per submission in
        // failedSubmissions WITHOUT mixing them into localDrafts (which holds
        // the user's separate unsubmitted draft C).
        for (const item of items) {
          const originSid = item.originSessionId || (thread ? opts.sessionId : null);
          const asSubmitted = {
            submissionId: item.submissionId || nextSubmissionId(),
            requestIdentity: item.requestIdentity,
            rawText: item.rawText || '',
            text: item.text || '',
            spaceId: item.spaceId || null,
            sessionId: originSid,
            viewKey: item.viewKey || (typeof submissionContextKey === 'function' ? submissionContextKey() : ''),
            target: Object.assign({}, item.target),
            project: item.project,
            memberId: item.memberId,
            model: item.model,
            sourceConnectionId: item.sourceConnectionId,
            sourceConnectionRevision: item.sourceConnectionRevision,
            effort: item.effort,
            mode: item.mode,
            ...(item.collaborationMode ? { collaborationMode: item.collaborationMode } : {}),
            ...(item.literalBody === true ? { literalBody: true } : {}),
            files: (item.files || []).slice(),
            refs: (item.refs || []).slice(),
            skillNames: (item.skillNames || []).slice(),
            mcpServerNames: (item.mcpServerNames || []).slice(),
            sshHosts: (item.sshHosts || []).slice(),
          };
          if (typeof retainFailedSubmission === 'function') {
            retainFailedSubmission(asSubmitted, new Error('前一条发送未完成，已为原对话保留待发送草稿与附件'));
          }
        }
      };
      const incomingFrozen = sendOptions && sendOptions._frozenSubmission || null;
      if (!incomingFrozen && (st._activeSubmission || st.sending || (thread && M.submissionInFlight?.(opts.sessionId)))) {
        if (st._activeSubmission && st.submissionCapture && (input.value.trim() || st.files.length || st.refs.length)) {
          const literal = !!(sendOptions && sendOptions.literalBody) || st.literalBody === true;
          const skipClient = literal || !!(sendOptions && sendOptions.skipClientCommand);
          if (!skipClient && ((typeof parseBasicCommand === 'function' && parseBasicCommand(input.value)) || (typeof parseNativeSlash === 'function' && parseNativeSlash(input.value)))) return false;
          const frozenSpaceObj = typeof spaceOf === 'function' ? spaceOf() : null;
          const spaceSnapshot = frozenSpaceObj ? JSON.parse(JSON.stringify(frozenSpaceObj)) : null;
          const rawTeamSnap = st.target.kind === 'team' && typeof teamById === 'function' ? teamById(st.target.id) : null;
          const teamSnapshot = rawTeamSnap ? JSON.parse(JSON.stringify(rawTeamSnap)) : null;
          if (teamSnapshot && typeof MH !== 'undefined' && MH._teams) {
            if (!teamSnapshot.steps.some(step => step.memberId && !MH._teams.spaceMember(step, spaceSnapshot))) {
              teamSnapshot.steps = teamSnapshot.steps.map(step => MH._teams.effectiveSpaceStep(step, spaceSnapshot));
              teamSnapshot._spaceResolved = true;
            }
          }
          if (teamSnapshot && (st.skillNames.length || st.mcpServerNames.length)) {
            try { teamSnapshot._requirements = teamRequirements(teamSnapshot.steps, st.skillNames, st.mcpServerNames); }
            catch (error) { setError(error.message); return false; }
          }
          const frozenHistory = thread && typeof getSession === 'function' ? getSession() : null;
          const frozenSwarm = !skipClient && parseSwarmTask(input.value) !== null;
          const split = !frozenSwarm && spaceSnapshot && st.target.kind === 'agent' && typeof draftAddress === 'function'
            ? draftAddress(spaceSnapshot, input.value) : null;
          if (split?.error) { setError(split.error); return false; }
          const addressed = frozenSwarm ? [] : split ? split.members.map(m => m.id) : spaceSnapshot && st.target.kind === 'agent' && typeof resolveMentionMembers === 'function'
            ? resolveMentionMembers(spaceSnapshot, input.value).map(m => m.id) : [];
          const recipient = spaceSnapshot?.members?.find(m => m.id === (addressed[0] || st.memberId));
          const liveAtClick = !frozenSwarm && frozenHistory && (!spaceSnapshot || addressed.length === 1 || !addressed.length && !st.groupAll)
            ? M.activeMessageTarget?.(frozenHistory, recipient?.id || null, recipient?.engine || st.target.id) : null;
          const frozen = {
            memberPatches: typeof memberPatchesFor === 'function' ? memberPatchesFor(spaceSnapshot) : [],
            submissionId: nextSubmissionId(),
            createdAt: Date.now(), liveTurnAtClick: liveAtClick?.turnId || null,
            restoredRecoveryKey: st._restoredRecoveryKey || null,
            requestIdentity: st._restoredRecoveryKey ? failedSubmissions.get(st._restoredRecoveryKey)?.submitted.requestIdentity : null,
            originSessionId: thread ? opts.sessionId : (st.draftSession || null),
            expectedBindingSwitchSeq: frozenHistory ? (Number.isSafeInteger(frozenHistory.bindingSwitchSeq) ? frozenHistory.bindingSwitchSeq : 0) : undefined,
            viewKey: typeof submissionContextKey === 'function' ? submissionContextKey() : '',
            spaceId: spaceSnapshot ? spaceSnapshot.id : null,
            spaceSnapshot,
            teamSnapshot,
            rawText: input.value,
            text: input.value.trim(),
            files: st.files.slice(),
            refs: st.refs.slice(),
            crossRefs: (st.crossRefs || []).slice(),
            skillNames: st.skillNames.slice(),
            mcpServerNames: st.mcpServerNames.slice(),
            sshHosts: (st.sshHosts || []).slice(),
            target: Object.assign({}, st.target),
            project: st.project,
            memberId: st.memberId,
            groupAll: Boolean(st.groupAll),
            ...(addressed.length ? { addressed } : spaceSnapshot && spaceSnapshot.mode === 'free' && st.groupAll && !frozenSwarm && (spaceSnapshot.members || []).length >= 1
              ? { groupMembers: spaceSnapshot.members.map((m) => m.id), groupBroadcast: true } : {}),
            model: st.model,
            sourceConnectionId: st.sourceConnectionId,
            sourceConnectionRevision: st.sourceConnectionRevision,
            effort: st.effort,
            mode: st.mode,
            collaborationMode: st.collaborationMode,
            ...(literal ? { literalBody: true } : {}),
            sendOptions: Object.assign({}, sendOptions || {}),
          };
          st._pendingQueue.push(frozen);
          publishWaiting(frozen.originSessionId);
          st._restoredRecoveryKey = null;
          st._restoredSubmissionId = null;
          st._restoredSnapshot = null;
          st.literalBody = false;
          input.value = ''; st.files = []; st.refs = [];
          st.mentionedMemberIds = []; st.mentionAll = false; st.addressNotice = ''; st._swarmDraft = false;
          applyDraftResources(null);
          grow(); setError(''); closeMention(); if (typeof saveDraft === 'function') saveDraft(); renderAll();
          if (st._drainingSubmits) return false;
          st._drainingSubmits = true;
          try {
            let lastResult = false;
            while (st._pendingQueue.length) {
              if (st._activeSubmission) await st._activeSubmission.catch(() => {});
              // Continue dispatching frozen origin-session items even if the user
              // navigated away while A awaited its receipt; only abort draining
              // when A itself was NOT accepted.
              if (!st._lastAccepted) {
                const unsent = st._pendingQueue.splice(0, st._pendingQueue.length);
                publishWaiting(unsent[0]?.originSessionId);
                restoreFrozenToDraft(unsent);
                return false;
              }
              const nextFrozen = st._pendingQueue.shift();
              const next = submit(Object.assign({}, nextFrozen.sendOptions, { _frozenSubmission: nextFrozen }));
              publishWaiting(nextFrozen.originSessionId);
              lastResult = await next;
            }
            return lastResult;
          } finally {
            st._drainingSubmits = false;
          }
        }
        return false;
      }
      st._lastAccepted = false;
      const runPromise = submitAttempt(sendOptions, restoreFrozenToDraft, nextSubmissionId);
      st._activeSubmission = runPromise;
      try { return await runPromise; }
      finally { if (st._activeSubmission === runPromise) st._activeSubmission = null; }
    }
    // mh_browser follows the currently open browser session. A recovered draft
    // must never re-enable a closed browser, or close a browser opened later.
    function copyDraftResources(draft) {
      return {
        skillNames: (draft?.skillNames || []).slice(),
        mcpServerNames: (draft?.mcpServerNames || []).slice(),
        sshHosts: (draft?.sshHosts || []).slice(),
        folders: (draft?.folders || []).slice(),
        crossRefs: (draft?.crossRefs || []).slice(),
      };
    }
    function resourcesForCurrentBrowser(draft) {
      const resources = copyDraftResources(draft);
      if (st.mcpServerNames.includes('mh_browser')) {
        if (!resources.mcpServerNames.includes('mh_browser')) resources.mcpServerNames.push('mh_browser');
      } else {
        resources.mcpServerNames = resources.mcpServerNames.filter(name => name !== 'mh_browser');
      }
      return resources;
    }
    function applyDraftResources(draft) {
      Object.assign(st, resourcesForCurrentBrowser(draft));
    }
    function hasComposerContent(draft, text) {
      return Boolean(text || draft.pasteText || draft.files?.length || draft.refs?.length || draft.crossRefs?.length || draft.folders?.length || draft.skillNames?.length
        || draft.sshHosts?.length || draft.mcpServerNames?.some(name => name !== 'mh_browser'));
    }
    function maskSwarmCode(text) {
      let fence = '';
      return String(text || '').replace(/[^\r\n]+/g, line => {
        const block = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
        if (fence) {
          if (block?.startsWith(fence) && line.trim() === block) fence = '';
          return ' '.repeat(line.length);
        }
        if (block) fence = block;
        if (block || /^(?:\s*>| {4}|\t)/.test(line)) return ' '.repeat(line.length);
        if (!line.includes('`')) return line;
        let width = 0, start = 0, out = '';
        for (const mark of line.matchAll(/`+/g)) {
          if (!width) {
            width = mark[0].length;
            out += line.slice(start, mark.index);
            start = mark.index;
          } else if (mark[0].length === width) {
            const end = mark.index + width;
            out += ' '.repeat(end - start);
            start = end;
            width = 0;
          }
        }
        return out + (width ? ' '.repeat(line.length - start) : line.slice(start));
      });
    }
    function parseSwarmTask(text) {
      const source = String(text ?? '');
      if (!source.includes('swarm')) return null;
      const leading = /^\s*[/／]swarm(?:\s|$)/.exec(source);
      if (leading) return source.slice(leading[0].length);
      const visible = maskSwarmCode(source);
      for (const match of source.matchAll(/^[ \t]*[/／]swarm[ \t]*(?:\r\n?|\n|$)/gm)) {
        const end = match.index + match[0].length;
        if (visible.slice(match.index, end) !== match[0]) continue;
        return (source.slice(0, match.index) + source.slice(end)).trim();
      }
      return null;
    }
    function parseScheduleCommand(raw) {
      const match = String(raw ?? '').match(/^[ \t]*[/／](schedule|cron)(?=$|\s)([\s\S]*)$/i);
      if (!match) return null;
      const arg = match[2].replace(/^[ \t]*(?:\r\n|\r|\n)+/, '').trim();
      return { cmd: match[1].toLowerCase(), arg };
    }
    function parseScheduleHint(text) {
      const raw = String(text || '').trim();
      if (!raw) return null;
      const parseCnNum = (token) => {
        const s = String(token || '').trim();
        if (/^\d+$/.test(s)) return Number(s);
        const map = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
        if (s === '十') return 10;
        if (s.length === 1 && Object.prototype.hasOwnProperty.call(map, s)) return map[s];
        const cm = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
        if (cm) return (cm[1] ? map[cm[1]] : 1) * 10 + (cm[2] ? map[cm[2]] : 0);
        return NaN;
      };
      const extractClockTime = (str) => {
        const s = String(str || '');
        const adjustHour = (h, period) => {
          if (/^(下午|傍晚|晚上|晚间)$/.test(period) && h >= 1 && h <= 11) return h + 12;
          if (period === '中午' && h >= 1 && h <= 5) return h + 12;
          if (period === '凌晨' && h === 12) return 0;
          return h;
        };
        let m = s.match(/(?:^|[^\d])(凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|晚间)?\s*(\d{1,2})[:：](\d{2})(?!\d)/);
        if (m) {
          const h = adjustHour(Number(m[2]), m[1] || '');
          const mi = Number(m[3]);
          if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59) return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
        }
        m = s.match(/(?:^|[^\d])(凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|晚间)?\s*(\d{1,2}|十[一二]?|[零一二两三四五六七八九])[点时](半|(\d{1,2})分?)?/);
        if (m) {
          const h = adjustHour(parseCnNum(m[2]), m[1] || '');
          const mi = m[3] === '半' ? 30 : (m[4] ? Number(m[4]) : 0);
          if (Number.isInteger(h) && h >= 0 && h <= 23 && Number.isInteger(mi) && mi >= 0 && mi <= 59) {
            return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
          }
        }
        return null;
      };
      if (/每(?:隔)?\s*半\s*(?:个)?小时/.test(raw)) return { kind: 'interval', everyMinutes: 30 };
      const ivCn = raw.match(/每(?:隔)?\s*(\d{1,4}|[一二两三四五六七八九十]+)\s*(?:个)?\s*(分钟|分|小时|时|天|日)/);
      if (ivCn) {
        const n = parseCnNum(ivCn[1]);
        if (Number.isFinite(n) && n > 0) {
          const unit = ivCn[2];
          const mult = (unit === '天' || unit === '日') ? 1440 : (unit === '小时' || unit === '时') ? 60 : 1;
          return { kind: 'interval', everyMinutes: Math.max(10, Math.min(43200, Math.round(n * mult))) };
        }
      }
      if (/每(?:隔)?\s*小时/.test(raw)) return { kind: 'interval', everyMinutes: 60 };
      const ivEn = raw.match(/\bevery\s+(\d{1,4})\s*(min(?:ute)?s?|h(?:our)?s?|d(?:ay)?s?)\b/i);
      if (ivEn) {
        const n = Number(ivEn[1]);
        if (Number.isFinite(n) && n > 0) {
          const u = ivEn[2].toLowerCase();
          const mult = u.startsWith('d') ? 1440 : u.startsWith('h') ? 60 : 1;
          return { kind: 'interval', everyMinutes: Math.max(10, Math.min(43200, Math.round(n * mult))) };
        }
      }
      if (/\b(?:hourly|every\s+hour)\b/i.test(raw)) return { kind: 'interval', everyMinutes: 60 };
      const wdMatch = raw.match(/(?:每个?)?工作日|周一(?:到|至|-|~)周五|\b(?:weekdays?|every\s+weekday)\b/i);
      if (wdMatch) {
        const tail = raw.slice(wdMatch.index + wdMatch[0].length, wdMatch.index + wdMatch[0].length + 24);
        return { kind: 'weekdays', time: extractClockTime(tail) || extractClockTime(raw) || '09:00' };
      }
      const wkMatch = raw.match(/每(?:周|星期)\s*([一二三四五六日天]|[1-7](?![\d:：点时]))((?:[、,，和及与]+\s*(?:[一二三四五六日天]|[1-7](?![\d:：点时]))|\s+[一二三四五六日天])*)/);
      if (wkMatch) {
        const dayMap = { '一': 1, '1': 1, '二': 2, '2': 2, '三': 3, '3': 3, '四': 4, '4': 4, '五': 5, '5': 5, '六': 6, '6': 6, '日': 0, '天': 0, '7': 0 };
        const days = [...new Set(Array.from(wkMatch[1] + (wkMatch[2] || '')).map(ch => dayMap[ch]).filter(v => v !== undefined))];
        if (days.length) {
          const tail = raw.slice(wkMatch.index + wkMatch[0].length, wkMatch.index + wkMatch[0].length + 24);
          return { kind: 'weekly', days, time: extractClockTime(tail) || extractClockTime(raw) || '09:00' };
        }
      }
      const dayMatch = raw.match(/每天|每日|\b(?:daily|every\s+day)\b/i);
      if (dayMatch) {
        const tail = raw.slice(dayMatch.index + dayMatch[0].length, dayMatch.index + dayMatch[0].length + 24);
        return { kind: 'daily', time: extractClockTime(tail) || extractClockTime(raw) || '09:00' };
      }
      return null;
    }
    function openScheduleFromCommand(arg) {
      const trimmed = String(arg || '').trim();
      if (/^(?:list|列表)$/i.test(trimmed)) {
        if (typeof MH.go === 'function') MH.go('#/schedules');
        return;
      }
      const session = typeof getSession === 'function' ? getSession() : null;
      const spec = parseScheduleHint(trimmed);
      const firstLine = trimmed ? (trimmed.split(/\r?\n/).map(l => l.trim()).find(Boolean) || trimmed) : '';
      const sessionTitle = (session && session.title && String(session.title).trim()) || '';
      const prefill = {
        name: (firstLine || sessionTitle).slice(0, 24),
        prompt: trimmed.slice(0, 20000),
        project: st.project || (session && session.project) || '',
      };
      if (st.target && st.target.kind === 'team') {
        prefill.kind = 'team';
        prefill.teamId = st.target.id || null;
      } else {
        prefill.kind = 'agent';
        const eng = (st.target && st.target.id) || (session && session.engine) || undefined;
        if (eng) prefill.engine = eng;
        if (st.model) prefill.model = st.model;
        if (st.effort) prefill.effort = st.effort;
      }
      if (spec) prefill.schedule = spec;
      MH.schedulePrefill = prefill;
      if (typeof MH.go === 'function') MH.go('#/schedules/new');
    }
    async function submitAttempt(sendOptions, restoreFrozenFn, nextSubmissionIdFn) {
      const frozen = sendOptions && sendOptions._frozenSubmission || null;
      const savedLive = frozen ? {
        value: input.value, files: st.files, refs: st.refs, crossRefs: (st.crossRefs || []).slice(), folders: (st.folders || []).slice(), skillNames: st.skillNames, mcpServerNames: st.mcpServerNames,
        sshHosts: (st.sshHosts || []).slice(),
        target: st.target, project: st.project, memberId: st.memberId, groupAll: st.groupAll, model: st.model,
        sourceConnectionId: st.sourceConnectionId, sourceConnectionRevision: st.sourceConnectionRevision,
        effort: st.effort, mode: st.mode, collaborationMode: st.collaborationMode, literalBody: st.literalBody,
      } : null;
      let liveRestored = !frozen;
      const restoreLiveState = (keepFrozenAsDraft) => {
        if (liveRestored) return;
        liveRestored = true;
        input.value = savedLive.value; st.files = savedLive.files; st.refs = savedLive.refs; st.crossRefs = savedLive.crossRefs; st.folders = savedLive.folders;
        st.skillNames = savedLive.skillNames; st.mcpServerNames = savedLive.mcpServerNames;
        st.sshHosts = savedLive.sshHosts;
        st.target = savedLive.target; st.project = savedLive.project; st.memberId = savedLive.memberId; st.groupAll = savedLive.groupAll;
        st.model = savedLive.model; st.sourceConnectionId = savedLive.sourceConnectionId;
        st.sourceConnectionRevision = savedLive.sourceConnectionRevision; st.effort = savedLive.effort;
        st.mode = savedLive.mode; st.collaborationMode = savedLive.collaborationMode; st.literalBody = savedLive.literalBody;
        if (keepFrozenAsDraft && typeof restoreFrozenFn === 'function') restoreFrozenFn([frozen]);
      };
      if (frozen) {
        input.value = frozen.rawText; st.files = frozen.files.slice(); st.refs = frozen.refs.slice(); st.crossRefs = (frozen.crossRefs || []).slice(); st.folders = (frozen.folders || []).slice();
        st.skillNames = frozen.skillNames.slice(); st.mcpServerNames = frozen.mcpServerNames.slice();
        st.sshHosts = (frozen.sshHosts || []).slice();
        st.target = Object.assign({}, frozen.target); st.project = frozen.project; st.memberId = frozen.memberId; st.groupAll = Boolean(frozen.groupAll);
        st.model = frozen.model; st.sourceConnectionId = frozen.sourceConnectionId;
        st.sourceConnectionRevision = frozen.sourceConnectionRevision; st.effort = frozen.effort;
        st.mode = frozen.mode; st.collaborationMode = frozen.collaborationMode; st.literalBody = frozen.literalBody === true;
      }
      try {
      if (st.sending || thread && M.submissionInFlight?.(opts.sessionId)) { restoreLiveState(true); return; }
      if (st.permissionUpdating) { restoreLiveState(true); setError('正在确认权限切换，草稿已保留'); return; }
      const literalBody = Boolean((sendOptions && sendOptions.literalBody) || (frozen && frozen.literalBody) || st.literalBody === true);
      const skipClientCommand = literalBody || Boolean(sendOptions && sendOptions.skipClientCommand);
      const basic = skipClientCommand || frozen || typeof parseBasicCommand !== 'function' ? null : parseBasicCommand(input.value);
      if (basic) { restoreLiveState(false); const cmdRes = await runBasicCommand(basic, { inSubmitAttempt: true }); return cmdRes; }
      const native = !skipClientCommand && !frozen && typeof parseNativeSlash === 'function' && parseNativeSlash(input.value);
      if (native) {
        const nativeSnap = typeof commandSnapshot === 'function' ? commandSnapshot() : null;
        const explicitNative = /^[ \t]*[/／]native:/i.test(input.value);
        const readyDir = typeof commandCatalog !== 'undefined' && nativeSnap && commandCatalog && commandCatalog.status === 'ready' && typeof commandDirectoryKey === 'function' && commandCatalog.key === commandDirectoryKey(nativeSnap) ? commandCatalog.data : null;
        const goalDirEntry = native.name === 'goal' && readyDir ? (readyDir.commands || []).find(c => c && c.name === 'goal') : null;
        const hasWorkflowGoal = typeof workflowCommands === 'function' && workflowCommands().some(c => c.name === 'goal' && c.supported === true && c.enabled === true);
        const nonNativeGoal = !explicitNative && native.name === 'goal' &&
          (nativeSnap?.needsMember || (!nativeSnap?.nativeId && !nativeSnap?.coldLane) || hasWorkflowGoal || (goalDirEntry && goalDirEntry.execution === 'prompt-goal' && goalDirEntry.promptPassthrough === true) || (nativeSnap?.engine && nativeSnap.engine !== 'codex'));
        if (nonNativeGoal) {
          if (goalDirEntry && (goalDirEntry.supported === false || (goalDirEntry.enabled === false && goalDirEntry.promptPassthrough !== true))) {
            restoreLiveState(true);
            setError(goalDirEntry.reason || '当前暂不可执行 /goal，草稿已保留');
            return;
          }
          if (!native.argument.trim()) {
            restoreLiveState(true);
            input.value = '/goal ';
            if (typeof input.setSelectionRange === 'function') input.setSelectionRange(6, 6);
            grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderBar();
            if (typeof input.focus === 'function') input.focus();
            if (typeof MH.toast === 'function') MH.toast('请在 /goal 后填写任务目标再发送');
            return;
          }
        } else {
          restoreLiveState(false); return await runNativeSlash(native, { inSubmitAttempt: true });
        }
      }
      const recall = thread && typeof pendingRecalls !== 'undefined' ? pendingRecalls.get(opts.sessionId) : null;
      if (recall) { restoreLiveState(true); st.recallRecovery = recall; setError(recall.state === 'pending' ? '正在恢复排队消息，当前输入已保留' : '撤回内容尚未恢复，请先重试恢复；当前草稿已保留', { recall: true }); return; }
      const history = (frozen && frozen.originSessionId && typeof M.session === 'function' ? M.session(frozen.originSessionId) : null) || getSession();
      if (history && (history.nativeHistory || history.nativeHistories) && M.nativeHistoryReadOnly(history, st.target.kind === 'agent' ? st.target.id : null)) {
        restoreLiveState(true);
        setError('此原生会话仅供查看，暂不能从彗心继续。'); return;
      }
      const localMode = opts.local || null;
      if (localMode) {
        const t = input.value.trim(); if (!t) { restoreLiveState(false); return; }
        closeMention(); setError('');
        const ok = localMode.onSubmit(t, { target: Object.assign({}, st.target), mode: st.mode }) !== false;
        if (frozen) restoreLiveState(!ok);
        else if (ok) { input.value = ''; grow(); }
        renderAll(); return;
      }
      let text = input.value.trim();
      let command = null;
      // 结构化命令保留原始用户消息；私有引擎提示词由后端构建。
      if (!skipClientCommand && /^[/／](team|团队)$/i.test(text)) { if (frozen) restoreLiveState(false); else { input.value = ''; grow(); saveDraft(); renderBar(); } setTimeout(teamPick, 0); return; }
      if (!skipClientCommand && /^[/／]ssh$/i.test(text) && !st.files.length && !st.refs.length) {
        if (frozen) restoreLiveState(false);
        else { input.value = ''; grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderBar(); }
        if (typeof openSshHostPicker === 'function') setTimeout(() => openSshHostPicker(el.querySelector('[data-cmp="ssh-hosts"]') || el.querySelector('[data-cmp="add"]') || cardEl), 0);
        return;
      }
      if (!skipClientCommand && /^[/／](plugins|apps)$/i.test(text) && !st.files.length && !st.refs.length) {
        if (frozen) restoreLiveState(false);
        else { input.value = ''; grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderBar(); }
        if (typeof MH.go === 'function') MH.go('#/integrations');
        return;
      }
      const schedCmd = !skipClientCommand && typeof parseScheduleCommand === 'function' ? parseScheduleCommand(text) : null;
      if (schedCmd) {
        if (frozen) restoreLiveState(false);
        else { input.value = ''; grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); saveDraft(); renderBar(); }
        if (typeof openScheduleFromCommand === 'function') openScheduleFromCommand(schedCmd.arg);
        return;
      }
      const ct = !skipClientCommand && text.match(/^[/／](team-new|建团队|create-team)(?:\s+([\s\S]*))?$/i);
      if (ct) {
        if (st.target.kind === 'team') { restoreLiveState(true); setError('请先选择一个智能体来提议团队'); return; }
        const want = (ct[2] || '').trim();
        if (!want) { restoreLiveState(true); setError('请在 /team-new 后面写上要团队做什么'); return; }
        command = { type: 'team-proposal', goal: want };
      }
      let isTeam = st.target.kind === 'team';
      const attachedFolders = (st.folders || []).filter((d) => d && d.path);
      const attachedCrossRefs = (st.crossRefs || []).filter((r) => r && r.id);
      if (!text && !st.files.length && !st.refs.length && !attachedFolders.length && !attachedCrossRefs.length) { restoreLiveState(false); return; }
      const autoState = !thread && !st.draftSession && st.target.id === 'pi' && typeof M.piReasoningAutoState === 'function' ? M.piReasoningAutoState(st.sourceConnectionId) : null;
      if (autoState && autoState.status === 'loading') { restoreLiveState(true); setError('正在自动匹配思考档位，请稍后发送；草稿已保留'); return; }
      if (isTeam && !text) { restoreLiveState(true); setError('请描述要团队完成的任务'); return; }
      if (st.files.some(f => f.status === 'uploading' && !attachmentUploads.has(f))) { restoreLiveState(true); setError('附件还在上传，请稍等'); return; }
      let activeSpace = frozen && Object.prototype.hasOwnProperty.call(frozen, 'spaceSnapshot')
        ? frozen.spaceSnapshot
        : (typeof spaceOf === 'function' ? spaceOf() : null);
      const swarmGoal = !skipClientCommand ? parseSwarmTask(text) : null;
      const swarmTask = swarmGoal !== null &&
        (activeSpace || history?.spaceId || st.target.kind === 'agent' && st.target.id === 'antigravity');
      const swarmMemberId = swarmTask && activeSpace ? st.memberId : null;
      if (swarmTask) {
        const member = activeSpace?.members?.find(m => m.id === st.memberId && m.engine === 'antigravity');
        if (st.target.kind !== 'agent' || st.target.id !== 'antigravity' || (activeSpace || history?.spaceId) && (!member || st.groupAll)) {
          restoreLiveState(true); setError('请在 /swarm 菜单选择一位 Antigravity 成员；草稿和附件已保留'); return;
        }
        const goal = swarmGoal.trim();
        if (!goal || goal === 'board') {
          restoreLiveState(true); setError(goal ? '请在启动蜂群的 Antigravity CLI 终端查看 /swarm board' : '请在 /swarm 后填写蜂群任务'); return;
        }
      }
      // Capture the chosen models, but do not await the write until the
      // submission owns its text, recipients, attachments and recovery key.
      const memberPatches = frozen?.memberPatches || (typeof memberPatchesFor === 'function' ? memberPatchesFor(activeSpace) : []);
      if (activeSpace && memberPatches.length) {
        activeSpace = { ...activeSpace, members: activeSpace.members.map(m => {
          const patch = memberPatches.find(p => p.memberId === m.id);
          return patch ? { ...m, ...patch.clean } : m;
        }) };
      }
      const selectedTeam = isTeam
        ? (frozen && Object.prototype.hasOwnProperty.call(frozen, 'teamSnapshot') ? frozen.teamSnapshot : teamById(st.target.id))
        : null;
      let team = selectedTeam ? JSON.parse(JSON.stringify(selectedTeam)) : null;
      if (isTeam && !team) { restoreLiveState(true); setError('团队不存在，请重新选择'); return; }
      // 团队空间：支持自由群聊广播与 @ 单个/多个/全体成员（统一在同一对话内按顺序接力回复，不拆出折叠并行卡）
      let inlineGroupMembers = frozen && Array.isArray(frozen.groupMembers) ? frozen.groupMembers.slice() : null;
      let inlineGroupBroadcast = Boolean(frozen && frozen.groupBroadcast === true);
      let inlineGroupTargets = null;
      let inlineGroupFirst = null;
      let addressPlan = !isTeam && !command && !swarmTask && activeSpace && typeof draftAddress === 'function'
        ? draftAddress(activeSpace, text) : null;
      if (addressPlan?.error) { restoreLiveState(true); setError(addressPlan.error); return false; }
      if (addressPlan && !st.files.length && !st.refs.length && ![...addressPlan.memberTexts.values()].some(Boolean)) {
        restoreLiveState(true); setError('请在 @成员 后填写消息或添加附件'); return false;
      }
      if (!swarmTask && frozen?.addressed?.length && activeSpace && !addressPlan) {
        const members = activeSpace.members.filter(m => frozen.addressed.includes(m.id));
        text = stripMentionTokens(text, activeSpace, members) || text;
        if (members.length === 1) {
          const single = members[0];
          if (single.id !== st.memberId || st.groupAll || (!st.model && single.model)) applyMember(single);
        } else {
          inlineGroupMembers = frozen.addressed;
        }
      }
      if (!frozen && !isTeam && activeSpace && typeof resolveMentionMembers === 'function') {
        let mentionTargets = addressPlan?.members || (swarmTask ? [] : resolveMentionMembers(activeSpace, text));
        if (!thread && st.memberId && !st.groupAll && st.model && typeof SP !== 'undefined' && SP &&
            (!mentionTargets.length || mentionTargets.some(m => m.id === st.memberId))) {
          const curInSpace = SP.member(activeSpace, st.memberId);
          if (curInSpace && curInSpace.model !== st.model && typeof persistMemberModel === 'function') {
            const clean = {
              model: st.model,
              effort: st.effort,
              ...(curInSpace.engine === 'pi' ? { sourceConnectionId: st.sourceConnectionId, sourceConnectionRevision: st.sourceConnectionRevision } : {})
            };
            memberPatches.push({ spaceId: activeSpace.id, memberId: st.memberId, engine: curInSpace.engine, clean, promise: persistMemberModel(clean) });
          }
        }
        const curMem = typeof curMember === 'function' ? curMember() : null;
        const wantFreeBroadcast = !swarmTask && activeSpace.mode === 'free' && !mentionTargets.length && Boolean(st.groupAll) && (activeSpace.members || []).length >= 1;
        const gateTargets = mentionTargets.length
          ? mentionTargets
          : (wantFreeBroadcast ? activeSpace.members.slice() : (curMem ? [curMem] : []));
        const missingIds = typeof memberNeedsModelPick === 'function'
          ? gateTargets.filter((m) => memberNeedsModelPick(activeSpace, m)).map((m) => m.id)
          : [];
        if (missingIds.length && typeof SP !== 'undefined' && SP && typeof SP.pickMemberModels === 'function') {
          // The modal may legitimately change models. Never attach new editor
          // content or silently re-address the original text when it closes.
          const before = currentRecoveryDraft();
          const address = () => JSON.stringify([spaceOf()?.id, st.project, st.target, st.memberId,
            st.groupAll, st.mode, st.collaborationMode, st.draftSession]);
          const originalAddress = address();
          const targets = members => JSON.stringify(members.map(m => [m.id, m.engine]));
          const originalTargets = targets(gateTargets);
          const originalAddresses = JSON.stringify(addressPlan?.addresses);
          const pickedRes = await SP.pickMemberModels(activeSpace.id, missingIds, st.project);
          if (!pickedRes || !pickedRes.ok) { restoreLiveState(true); return; }
          activeSpace = SP.byId ? SP.byId(activeSpace.id) : pickedRes.space;
          addressPlan = !command && !swarmTask && activeSpace && typeof draftAddress === 'function'
            ? draftAddress(activeSpace, text) : null;
          mentionTargets = addressPlan?.members || (!activeSpace || swarmTask ? [] : resolveMentionMembers(activeSpace, text));
          const after = mentionTargets.length ? mentionTargets : (wantFreeBroadcast ? activeSpace?.members : [curMember()].filter(Boolean));
          const changed = ['files', 'refs', 'skillNames', 'mcpServerNames', 'sshHosts'].some(k =>
            (before[k] || []).length !== (st[k] || []).length || (before[k] || []).some((item, i) => (st[k] || [])[i] !== item));
          if (!el.isConnected || changed || input.value !== before.text || originalAddress !== address()
              || !activeSpace || originalTargets !== targets(after) || originalAddresses !== JSON.stringify(addressPlan?.addresses)) {
            const error = new Error('选择模型期间草稿或收件人已变更，请确认后重新发送');
            if (changed || input.value !== before.text) retainFailedSubmission({ ...before, rawText: before.text }, error);
            if (el.isConnected) setError(error.message);
            return false;
          }
          missingIds.forEach((mid) => {
            const refreshed = SP.member(activeSpace, mid);
            if (refreshed && !refreshed.model && typeof confirmedDefaultMembers !== 'undefined') confirmedDefaultMembers.add(activeSpace.id + ':' + mid);
          });
          if (st.memberId && !st.groupAll && typeof applyMember === 'function') {
            const refreshedCur = SP.member(activeSpace, st.memberId);
            if (refreshedCur) { applyMember(refreshedCur); renderBar(); }
          }
        }
        if (!addressPlan && mentionTargets.length >= 2) {
          const cleanGoal = (typeof stripMentionTokens === 'function' ? stripMentionTokens(text, activeSpace, mentionTargets) : '') || text;
          text = cleanGoal;
          inlineGroupTargets = mentionTargets.slice();
          inlineGroupFirst = inlineGroupTargets[0];
          inlineGroupMembers = inlineGroupTargets.map((m) => m.id);
          inlineGroupBroadcast = false;
        } else if (wantFreeBroadcast && (activeSpace.members || []).length >= 1) {
          inlineGroupTargets = activeSpace.members.slice();
          inlineGroupFirst = inlineGroupTargets[0];
          inlineGroupMembers = inlineGroupTargets.map((m) => m.id);
          inlineGroupBroadcast = true;
        } else if (!addressPlan && mentionTargets.length === 1) {
          const single = mentionTargets[0];
          if (typeof applyMember === 'function' && (single.id !== st.memberId || st.groupAll || (!st.model && single.model))) {
            applyMember(single); persistChoice(); renderBar();
            if (typeof emitTargetChanged === 'function') emitTargetChanged();
          }
          text = (typeof stripMentionTokens === 'function' ? stripMentionTokens(text, activeSpace, mentionTargets) : '') || text;
        }
      }
      if (addressPlan) {
        inlineGroupTargets = addressPlan.members;
        inlineGroupFirst = inlineGroupTargets[0];
        inlineGroupMembers = inlineGroupTargets.map(m => m.id);
        inlineGroupBroadcast = false;
      }
      if (!inlineGroupTargets && inlineGroupMembers && inlineGroupMembers.length && activeSpace && typeof SP !== 'undefined' && SP) {
        inlineGroupTargets = inlineGroupMembers.map((mid) => SP.member(activeSpace, mid)).filter(Boolean);
        inlineGroupFirst = inlineGroupTargets[0] || null;
      }
      if (team && MH._teams && !team._spaceResolved) {
        if (team.steps.some(step => step.memberId && !MH._teams.spaceMember(step, activeSpace))) { restoreLiveState(true); setError('团队步骤绑定的成员不在当前空间，请在团队设置中重新选择'); return; }
        team.steps = team.steps.map(step => MH._teams.effectiveSpaceStep(step, activeSpace));
      }
      if (team && team._spaceResolved) delete team._spaceResolved;
      const restoredRecoveryKey = (frozen ? frozen.restoredRecoveryKey : st._restoredRecoveryKey) || null;
      const restoredDraft = restoredRecoveryKey && failedSubmissions.get(restoredRecoveryKey)?.submitted;
      const previousRequest = frozen?.requestIdentity || restoredDraft?.requestIdentity;
      const memberIds = inlineGroupMembers?.length ? inlineGroupMembers : [st.memberId || null];
      if (history && memberIds.some(id => {
        const receipt = M.steerReceiptFor ? M.steerReceiptFor(history, id) : history.steerDelivery;
        return ['submitting', 'unknown'].includes(receipt?.state) && (!receipt.memberId || receipt.memberId === id);
      })) {
        restoreLiveState(true); setError('上一条消息的送达结果待核对，草稿已保留。请刷新对话查看回执'); return;
      }
      let steer = !isTeam && !command && !swarmTask && !inlineGroupMembers?.length && !inlineGroupBroadcast &&
        !sendOptions?.queue && !previousRequest?.key?.startsWith('send:') && steerable();
      if (steer && frozen && steer.turnId !== frozen.liveTurnAtClick) steer = false;
      if (previousRequest?.key?.startsWith('steer:') && (!steer || restoredDraft?.expectedTurnId !== steer.turnId)) {
        restoreLiveState(true); setError('原回合已变化，请先核对这条消息的送达记录'); return;
      }
      const memberWithThreadModel = (m) => {
        if (!m || !thread || typeof resolvedMemberModel !== 'function') return m;
        const r = resolvedMemberModel(m);
        return Object.assign({}, m, { model: r.model, effort: r.effort, ...(m.engine === 'pi' ? { sourceConnectionId: r.sourceConnectionId, sourceConnectionRevision: r.sourceConnectionRevision } : {}) });
      };
      if (Array.isArray(inlineGroupTargets) && inlineGroupTargets.length) {
        inlineGroupTargets = inlineGroupTargets.map(memberWithThreadModel);
        inlineGroupFirst = inlineGroupTargets[0] || null;
      }
      const codexRecipients = inlineGroupTargets || [{ engine: st.target.id, id: st.memberId, model: st.model }];
      let refusal = null;
      if (!isTeam && !steer) {
        for (const recipient of codexRecipients) {
          if (recipient.engine !== 'codex' || !recipient.model) continue;
          const last = MH.msg?.lastCodexModelRefusal?.(history, recipient.id);
          if (last?.model === recipient.model) { refusal = last; break; }
        }
      }
      const retrySelected = refusal && !frozen && st.retryAfterModelRefusal === refusal.key;
      const refusalNotice = refusal && !retrySelected
        ? 'Codex 上次拒绝了「' + refusal.model + '」。请从模型菜单改选其他模型或原生默认；如已切换账号，可选择「下次发送时重试」。' : '';
      if (refusalNotice && (!previousRequest || (restoredDraft && input.value !== restoredDraft.rawText))) {
        restoreLiveState(true);
        setError(refusalNotice, { refusalRetryKey: refusal.key });
        return;
      }
      if ((team || activeSpace) && M.codexModelSelectionIssue) {
        const checkSteps = team
          ? team.steps
          : (inlineGroupTargets && inlineGroupTargets.length
            ? inlineGroupTargets.map((m) => ({ engine: m.engine, model: m.model || null, role: m.name || m.role || '' }))
            : [{ engine: st.target.id, model: st.model }]);
        for (const step of checkSteps) {
          const issue = step.engine === 'codex' && M.codexModelSelectionIssue(step.model, st.project);
          if (issue) { restoreLiveState(true); setError((step.role ? step.role + '：' : '') + issue); return; }
        }
      }
      if (team && !team._requirements && (st.skillNames.length || st.mcpServerNames.length)) {
        try { team._requirements = teamRequirements(team.steps, st.skillNames, st.mcpServerNames); }
        catch (error) { restoreLiveState(true); setError(error.message); return; }
      }
      if (!isTeam && [...st.skillNames, ...st.mcpServerNames].some(name => name.startsWith('@step:'))) {
        restoreLiveState(true); setError('草稿含指定团队步骤的资源，请切回团队或移除该项'); return;
      }
      // A displayed permission is a request, never a reason to silently send a
      // different one. Re-check at dispatch too in case capabilities change.
      const detectPermRecovery = (errObj, targetObj, curMode) => {
        if (!targetObj || targetObj.kind !== 'agent' || targetObj.id === 'dsh') return null;
        if (typeof curMember === 'function' && curMember()) return null;
        const code = errObj?.code || errObj?.body?.code || '';
        const msg = String(errObj?.message || '');
        const isPermErr = code === 'IMAGE_EXECUTION_MODE_UNSUPPORTED'
          || /无法保证所选执行权限|尚未确认支持所选执行权限|不支持此执行权限|请选择受支持的权限模式/.test(msg);
        if (!isPermErr) return null;
        const modes = typeof M.executionModes === 'function' ? M.executionModes(targetObj.id) : ['project', 'full'];
        const canSwitchFull = curMode !== 'full' && (!Array.isArray(modes) || !modes.length || modes.includes('full'));
        return { engine: targetObj.id, targetMode: canSwitchFull ? 'full' : null };
      };
      try {
        if (typeof M.checkedExecutionMode === 'function') {
          if (isTeam) team.steps.forEach(step => M.checkedExecutionMode(step.engine, step.executionMode));
          else if (inlineGroupTargets && inlineGroupTargets.length) {
            inlineGroupTargets.forEach((m) => M.checkedExecutionMode(m.engine, M.normalizeExecutionMode ? M.normalizeExecutionMode(m.engine, m.executionMode) : (m.executionMode === 'full' ? 'full' : 'project')));
          }
          else M.checkedExecutionMode(st.target.id, st.mode);
        }
      } catch (err) {
        restoreLiveState(true);
        const permRecovery = !isTeam && !(inlineGroupTargets && inlineGroupTargets.length)
          ? detectPermRecovery(err, st.target, st.mode) : null;
        if (permRecovery) { st.permAlert = true; if (typeof renderBar === 'function') renderBar(); }
        setError(err.message, permRecovery ? { permRecovery } : undefined);
        return;
      }
      // 成员的强度由团队设置保存、后端按成员应用，这里不再按本机模型目录二次确认
      const activeMember = inlineGroupFirst || (activeSpace && st.memberId && typeof SP !== 'undefined' && SP ? SP.member(activeSpace, st.memberId) : (typeof curMember === 'function' ? curMember() : null));
      if (!isTeam && st.effort && !activeMember) {
        const catalog = typeof M.modelCatalog === 'function' ? M.modelCatalog(st.target.id, st.sourceConnectionId, st.project) : null;
        const models = catalog && ['ready', 'refreshing'].includes(catalog.status) && Array.isArray(catalog.models) ? catalog.models : [];
        const selectedId = st.model || (catalog && catalog.currentModel);
        const selectedModel = selectedId ? models.find((model) => model.id === selectedId || model.model === selectedId) : models.find((model) => model.isDefault);
        const advertised = selectedModel && (selectedModel.supportedEfforts || selectedModel.efforts || []);
        if (!advertised || !advertised.some((choice) => (typeof choice === 'string' ? choice : choice.id) === st.effort)) {
          restoreLiveState(true);
          if (catalog?.status === 'error' && catalog.error) {
            setError(catalog.error + '。请在模型菜单中刷新列表，草稿和推理强度已保留', { catalog: true }); return;
          }
          if (catalog?.status === 'loading' || catalog?.identityVerification === 'pending') {
            setError('正在确认模型目录，请稍后重试。草稿和推理强度已保留', { catalog: true }); return;
          }
          setError('当前模型尚未确认支持已保存的推理强度，请从强度菜单重新选择或使用引擎默认'); return;
        }
      }
      const effTarget = inlineGroupFirst ? { kind: 'agent', id: inlineGroupFirst.engine } : Object.assign({}, st.target);
      const effModel = inlineGroupFirst ? (inlineGroupFirst.model || null) : st.model;
      const effEffort = inlineGroupFirst ? (inlineGroupFirst.effort || null) : st.effort;
      const effMode = inlineGroupFirst
        ? (M.normalizeExecutionMode ? M.normalizeExecutionMode(inlineGroupFirst.engine, inlineGroupFirst.executionMode) : (inlineGroupFirst.executionMode === 'full' ? 'full' : 'project'))
        : st.mode;
      const effSourceConnectionId = inlineGroupFirst ? (inlineGroupFirst.engine === 'pi' ? inlineGroupFirst.sourceConnectionId || null : null) : st.sourceConnectionId;
      const effSourceConnectionRevision = inlineGroupFirst ? (inlineGroupFirst.engine === 'pi' ? (inlineGroupFirst.sourceConnectionRevision ?? null) : null) : st.sourceConnectionRevision;
      if (st.files.concat(st.refs).some(isImageAttachment)) {
        const problem = imageProblem(effTarget, effModel, effSourceConnectionId, st.project, team);
        if (problem) { restoreLiveState(true); setError(problem + '。草稿和附件已保留。'); return; }
      }
      if (!isTeam) {
        const checkEngines = inlineGroupTargets && inlineGroupTargets.length
          ? [...new Set(inlineGroupTargets.map((m) => m.engine))]
          : [effTarget.id];
        for (const eid of checkEngines) {
          const a = M.agents().find((x) => x.id === eid);
          if (a && a.state === 'missing') { restoreLiveState(true); setError(a.name + ' 未安装，请换一个智能体'); return; }
        }
      }
      let sourceConnectionRevision;
      if (!isTeam && effTarget.id === 'pi') {
        const source = M.modelSource(effSourceConnectionId);
        if (!source || source.enabled === false || !effModel) { restoreLiveState(true); setError('请先选择 Pi 的可用模型'); return; }
        const piMemberId = inlineGroupFirst?.id || st.memberId;
        const bound = history?.spaceId && piMemberId ? memberPiSession(history, activeSpace, piMemberId) : history;
        const binding = bound && (bound.piBinding || bound);
        if (M.piBindingLocked(bound) && (binding.sourceConnectionId !== effSourceConnectionId || binding.model !== effModel)) { restoreLiveState(true); bindingNotice(); return; }
        if (st.mcpServerNames.length && M.capabilities('pi').mcp === false) { restoreLiveState(true); setError('Pi 尚未接通 MCP，请移除所选 MCP 后再发送'); return; }
        if (st.skillNames.length && M.capabilities('pi').skills === false) { restoreLiveState(true); setError('Pi 尚未接通技能，请移除所选技能后再发送'); return; }
        if (M.piBindingLocked(bound) && M.normalizeExecutionMode('pi', bound.engine === 'pi' ? bound.executionMode : binding.executionMode) !== M.normalizeExecutionMode('pi', effMode)) { restoreLiveState(true); setError('会话权限尚未确认，请先从权限菜单切换后再发送'); return; }
        // 来源在这段对话开始后被改过（勾了图片输入、校准了思考强度、换了 Key……）：旧版本不能再发送。
        // 不悄悄换，也不让用户撞一条看不懂的 409：问一句，确认后原对话带着聊天记录按现在的设置继续。
        if (bound && (bound.piBinding || M.piBindingLocked(bound)) && binding.sourceConnectionId === effSourceConnectionId && binding.model === effModel
          && binding.sourceConnectionRevision != null && binding.sourceConnectionRevision !== source.revision) {
          if (sendOptions && sendOptions.sourceRebound) { restoreLiveState(true); setError('模型来源刚才又变了，请再点一次发送。草稿和附件已保留。'); return; }
          restoreLiveState(true);
          offerSourceRebind(bound, source, sendOptions); return;
        }
        sourceConnectionRevision = M.piBindingLocked(bound) ? binding.sourceConnectionRevision : effSourceConnectionRevision ?? source.revision;
        if (!M.piBindingLocked(bound) && sourceConnectionRevision !== source.revision) { restoreLiveState(true); setError('模型来源已更新，请重新选择模型后发送'); return; }
      }
      // 团队空间：成员必须仍在团队里；直接选智能体时模型要在允许范围内（后端也会检查，这里提前给出中文提示）
      const space = activeSpace;
      const effMemberId = inlineGroupFirst ? inlineGroupFirst.id : (space ? st.memberId || null : undefined);
      if (swarmTask && (effTarget.id !== 'antigravity' || (space && (!swarmMemberId || effMemberId !== swarmMemberId || SP.member(space, effMemberId)?.engine !== 'antigravity')))) {
        restoreLiveState(true); setError('蜂群任务的接收成员已更改，请重新选择后发送'); return;
      }
      if (space && effMemberId && !SP.member(space, effMemberId)) { restoreLiveState(true); setError('这位成员已不在团队里，请重新选择交给谁'); return; }
      if (space && !effMemberId && !isTeam) {
        if (!SP.engineInSpace(space, effTarget.id)) { restoreLiveState(true); setError(MH.engineName(effTarget.id) + ' 不能用于团队空间，请换一位成员或智能体'); return; }
        if (!spaceAllows(effTarget.id, effModel, effSourceConnectionId, effTarget.id === 'pi' ? effSourceConnectionRevision ?? (M.modelSource(effSourceConnectionId) || {}).revision : null, space)) { restoreLiveState(true); setError('该模型不在团队空间允许的范围内，请重新选择模型'); return; }
      }
      if (space && isTeam && team) {
        const bad = team.steps.find((x) => !SP.engineInSpace(space, x.engine));
        if (bad) { restoreLiveState(true); setError('团队模板「' + team.name + '」里的「' + (bad.role || MH.engineName(bad.engine)) + '」使用的智能体或模型不在团队允许范围内，请在协作团队里调整后再发送'); return; }
      }
      if (space && st.project && !SP.folderInSpace(space, st.project)) { restoreLiveState(true); setError('该文件夹不在团队空间的工作范围内，请从工作文件夹中选择'); return; }
      // Only a new, explicit submit retries a retained local file. Keep the File
      // identity so the model reuses its upload request ID; ready files stay ready.
      for (const file of st.files) if (file.status === 'error' && file.file && !file.removed) {
        file.status = 'pending'; file.error = '';
      }
      const restoredSubmissionId = !frozen && !previousRequest ? (st._restoredSubmissionId || null) : null;
      if (retrySelected) delete st.retryAfterModelRefusal;
      const directSingleMember = Boolean(!isTeam && space && effMemberId && !inlineGroupBroadcast && !(inlineGroupMembers && inlineGroupMembers.length >= 2));
      const folderContextBlock = attachedFolders.length
        ? attachedFolders.map((d) => '[附带本地文件夹：' + d.path + ']').join('\n')
        : '';
      if (folderContextBlock) {
        text = text ? folderContextBlock + '\n\n' + text : folderContextBlock;
      }
      if (attachedCrossRefs.length && MH.crossSessionRef && typeof MH.crossSessionRef.applySubmissionPrefix === 'function') {
        text = MH.crossSessionRef.applySubmissionPrefix(text, attachedCrossRefs);
      }
      const submitted = { submissionId: (frozen && frozen.submissionId) || restoredSubmissionId || (typeof nextSubmissionIdFn === 'function' ? nextSubmissionIdFn() : ('sub_' + Date.now())), ...(restoredRecoveryKey ? { restoredRecoveryKey } : {}), expectedBindingSwitchSeq: (frozen && frozen.expectedBindingSwitchSeq !== undefined) ? frozen.expectedBindingSwitchSeq : (history ? (Number.isSafeInteger(history.bindingSwitchSeq) ? history.bindingSwitchSeq : 0) : undefined), rawText: input.value, text, command, spaceId: (frozen && frozen.spaceId !== undefined ? frozen.spaceId : space?.id || null), sessionId: (frozen && frozen.originSessionId) || history?.id || null, expectedTurnId: steer?.turnId || null, target: effTarget, project: st.project, memberId: effMemberId, ...(inlineGroupMembers && inlineGroupMembers.length ? { groupMembers: inlineGroupMembers } : {}), ...(inlineGroupBroadcast ? { groupBroadcast: true } : {}), ...(directSingleMember ? { allowAutoMention: false } : {}), model: effModel, sourceConnectionId: effSourceConnectionId, sourceConnectionRevision, effort: effEffort, mode: effMode, collaborationMode: !isTeam && effTarget.id === 'codex' && ['plan', 'default'].includes(st.collaborationMode) ? st.collaborationMode : undefined, ...(literalBody ? { literalBody: true } : {}), files: st.files.slice(), refs: st.refs.slice(), crossRefs: attachedCrossRefs.slice(), folders: attachedFolders.slice(), skillNames: st.skillNames.slice(), mcpServerNames: st.mcpServerNames.slice(), sshHosts: (st.sshHosts || []).slice() };
      if (addressPlan) {
        submitted.addresses = addressPlan.addresses;
        submitted.groupDefaultMemberId = st.groupAll ? null : st.memberId || null;
        // The draft's parent owns project references. Keep that binding even
        // when only the addressed member receives this turn.
        submitted.parentChoice = { target: { ...st.target }, memberId: submitted.groupDefaultMemberId,
          model: st.model, effort: st.effort, mode: st.mode, sourceConnectionId: st.sourceConnectionId,
          sourceConnectionRevision: st.sourceConnectionRevision };
      }
      if (!frozen) {
        st._restoredRecoveryKey = null;
        st._restoredSubmissionId = null;
        st._restoredSnapshot = null;
      }
      submitted.submissionTracker = { previous: previousRequest, current: null };
      if (refusalNotice) submitted.submissionTracker.replayOnlyNotice = refusalNotice;
      submitted.viewKey = (frozen && frozen.viewKey) || submissionContextKey();
      submitted.title = (addressPlan?.memberTexts.get(effMemberId) || submitted.text || submitted.rawText.trim() || submitted.files[0]?.name || '').split('\n')[0].slice(0, 40).trim();
      const sameSubmittedView = () => el.isConnected && submissionContextKey() === submitted.viewKey;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const signal = controller?.signal;
      const cancelled = () => Object.assign(new Error('已取消本次等待；尚未确认后端停止，草稿和附件已保留'), { name: 'AbortError', status: 0 });
      const waitForSubmission = (promise) => {
        if (!signal) return promise;
        return new Promise((resolve, reject) => {
          const abort = () => reject(cancelled());
          signal.addEventListener('abort', abort, { once: true });
          Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
          if (signal.aborted) abort();
        });
      };
      const stage = (text) => { st.submitStage = text; };
      if (typeof MH.clearTyping === 'function') MH.clearTyping();
      st.submissionAbort = controller; st.receiptSessionId = null;
      if (frozen) restoreLiveState(false);
      const capturedDraft = el.isConnected ? rememberDraft() : null;
      st.sending = true;
      st.submissionCapture = submitted;
      if (capturedDraft) capturedDraft.capture = submitted;
      if (!thread && el.isConnected && typeof homeDraft !== 'undefined' && homeDraft?.owner === draftOwner) homeDraft.capture = submitted;
      let previewId = null, accepted = false, outcomeError = null, cleanupRetry = null, permRecovery = null;
      const preview = (owner) => {
        if (!isTeam && typeof M.beginSubmissionPreview === 'function') previewId = M.beginSubmissionPreview(owner.id,
          { text: submitted.text, memberId: submitted.memberId, attachments: submitted.files.concat(submitted.refs), expectedTurnId: steer ? submitted.expectedTurnId : null }, steer ? 'steer' : 'send');
      };
      if (thread && history) preview(history);
      if (!frozen) {
        input.value = ''; st.files = []; st.refs = []; st.crossRefs = []; st.folders = [];
        st.mentionedMemberIds = []; st.mentionAll = false; st.addressNotice = ''; st._swarmDraft = false;
        st.literalBody = false;
        applyDraftResources(null);
        grow();
      }
      if (el.isConnected) {
        setError('');
        closeMention();
        renderAll();
      }
      let s = null;
      let dispatched = false;
      let navigated = false;
      try {
        const recipients = team ? team.steps.map(step => step.memberId) : memberIds;
        const writes = memberPatches.filter(p => recipients.includes(p.memberId));
        if (writes.length) {
          stage('保存成员模型');
          await waitForSubmission(typeof waitMemberModelSave === 'function'
            ? waitMemberModelSave(writes) : Promise.all(writes.map(p => p.promise)));
        }
        if (isTeam && team.steps.some((step) => step.engine === 'pi')) {
          stage('核对团队模型来源');
          await waitForSubmission(M.loadModelSources());
          if (!MH._teams || !MH._teams.teamSourceProblem) throw new Error('团队模型来源校验尚未就绪，请刷新页面');
          const sourceProblem = MH._teams.teamSourceProblem(team);
          if (sourceProblem) throw new Error(sourceProblem);
          if (team.steps.some((step) => step.engine === 'pi' && !Number.isInteger(step.sourceConnectionRevision))) throw new Error('团队的 Pi 来源版本尚未保存，请在团队设置中重新选择来源并保存');
        }
        stage(thread ? '准备本轮提交' : '创建任务会话');
        if (thread) s = history;
        else if (previousRequest) s = M.session(restoredDraft?.sessionId || frozen?.originSessionId);
        else s = await waitForSubmission(ensureSession({
          signal, title: submitted.title, submitViewKey: submitted.viewKey, spaceId: submitted.spaceId, project: submitted.project, team,
          ...(submitted.parentChoice || { target: submitted.target, sourceConnectionId: submitted.sourceConnectionId,
            sourceConnectionRevision: submitted.sourceConnectionRevision, model: submitted.model, effort: submitted.effort,
            mode: submitted.mode, memberId: isTeam || submitted.groupMembers?.length >= 2 ? null : submitted.memberId })
        }));
        if (!s) throw new Error('任务不存在');
        submitted.sessionId = s.id;
        if (submitted.expectedBindingSwitchSeq == null) {
          submitted.expectedBindingSwitchSeq = Number.isSafeInteger(s.bindingSwitchSeq) ? s.bindingSwitchSeq : 0;
        }
        if (!thread) {
          preview(s);
          if (!isTeam && sameSubmittedView() && !hasComposerContent(st, input.value)) { navigated = true; MH.go('#/task/' + s.id, { replace: true }); }
        }
        const pendingFiles = submitted.files.filter(f => f.status === 'pending' || f.status === 'uploading');
        let nextFile = 0, completedFiles = 0;
        if (pendingFiles.length) stage('读取并上传附件 0/' + pendingFiles.length);
        const uploadNext = async () => {
          while (nextFile < pendingFiles.length && !signal?.aborted && !pendingFiles.some(file => file.status === 'error')) {
            const file = pendingFiles[nextFile++];
            if (file.status === 'uploading') await waitForSubmission(attachmentUploads.get(file));
            else if (file.status === 'pending') await waitForSubmission(upload(file, s.id, signal));
            completedFiles++;
            stage('读取并上传附件 ' + completedFiles + '/' + pendingFiles.length);
            if (file.status === 'error') return;
          }
        };
        await waitForSubmission(uploadNext());
        if (signal?.aborted) throw cancelled();
        const failed = submitted.files.find((f) => f.status === 'error');
        if (failed) throw new Error('「' + failed.name + '」上传失败：' + (failed.error || '未知原因'));
        // Strictly pass canonical catalog[].id values; never send terminal connectionId.
        const submittedSshHostIds = Array.from(new Set((submitted.sshHosts || []).map(h =>
          typeof h === 'string' ? h : (h && typeof h.id === 'string' ? h.id : '')
        ).map(x => x.trim()).filter(Boolean))).slice(0, 8);
        if (isTeam) {
          const steps = team.steps.map((step, index) => ({ engine: step.engine, memberId: step.memberId || null, role: step.role || '', group: step.group || '', model: step.model || null, effort: step.effort || null, executionMode: M.checkedExecutionMode(step.engine, step.executionMode),
            ...(step.memberSpaceId ? { memberSpaceId: step.memberSpaceId } : {}),
            ...(team._requirements?.[index] || step.requirements ? { requirements: team._requirements?.[index] || step.requirements } : {}),
            ...(step.engine === 'pi' ? { sourceConnectionId: step.sourceConnectionId, sourceConnectionRevision: step.sourceConnectionRevision } : {}),
            text: String(step.instruction || '').trim() ? String(step.instruction).trim() + '\n\n用户任务：\n' + text.trim() : text.trim() }));
          stage('等待团队任务受理'); dispatched = true;
          await waitForSubmission(M.createWorkflow({ sessionId: s.id, ...(team.id ? { teamId: team.id } : {}), name: team.name, goal: text, steps, autoStart: true,
            attachments: submitted.files.filter((f) => f.id).map((f) => f.id).concat(submitted.refs.map((r) => r.id)),
            references: submitted.refs.map((r) => r.id), skillNames: [...new Set(submitted.skillNames.map(key => resourceSelection(key).name))], mcpServerNames: [...new Set(submitted.mcpServerNames.map(key => resourceSelection(key).name))],
            ...(submittedSshHostIds.length ? { sshHostIds: submittedSshHostIds } : {}),
            ...(submitted.collaborationMode ? { collaborationMode: submitted.collaborationMode } : {}),
            ...(submitted.literalBody === true ? { literalBody: true } : {}),
            keepDraft: false }, { signal, submissionTracker: submitted.submissionTracker }));
        } else {
          const taskBody = {
            text, engine: submitted.target.id, model: submitted.model, effort: submitted.effort, executionMode: M.checkedExecutionMode(submitted.target.id, submitted.mode),
            ...(submitted.expectedBindingSwitchSeq != null ? { expectedBindingSwitchSeq: submitted.expectedBindingSwitchSeq } : {}),
            ...(submitted.collaborationMode ? { collaborationMode: submitted.collaborationMode } : {}),
            ...(submitted.literalBody === true ? { literalBody: true } : {}),
            ...(submitted.command ? { command: submitted.command } : {}),
            ...(submitted.memberId !== undefined ? { memberId: submitted.memberId } : {}),
            ...(submitted.addresses
              ? { groupMembers: submitted.addresses, groupDefaultMemberId: submitted.groupDefaultMemberId }
              : submitted.groupMembers?.length ? { groupMembers: submitted.groupMembers } : {}),
            ...(submitted.groupBroadcast ? { groupBroadcast: true } : {}),
            ...(submitted.allowAutoMention === false ? { allowAutoMention: false } : {}),
            ...(submitted.target.id === 'pi' ? { sourceConnectionId: submitted.sourceConnectionId, sourceConnectionRevision: submitted.sourceConnectionRevision } : {}),
            ...(submittedSshHostIds.length ? { sshHostIds: submittedSshHostIds } : {}),
            attachments: submitted.files.filter((f) => f.id).map((f) => f.id).concat(submitted.refs.map((r) => r.id)), references: submitted.refs.map((r) => r.id), skillNames: submitted.skillNames, mcpServerNames: submitted.mcpServerNames, keepDraft: false
          };
          const queue = () => {
            preview(s); stage('等待任务受理'); dispatched = true;
            return waitForSubmission(M.send(s.id, taskBody, { signal, previewId, submissionTracker: submitted.submissionTracker }));
          };
          // After reload the same draft may now face a running turn. Reconcile the
          // original delivery channel before deciding where a fresh message goes.
          const pendingTask = M.pendingSendReplay && await waitForSubmission(M.pendingSendReplay(s.id, taskBody));
          const pendingNative = !submitted.command && !submitted.groupMembers?.length && !submitted.groupBroadcast &&
            M.pendingSteerReplay && await waitForSubmission(M.pendingSteerReplay(s.id, taskBody));
          if (pendingNative && (pendingTask || !steer || steer.turnId !== pendingNative.expectedTurnId ||
              pendingNative.laneSessionId && pendingNative.laneSessionId !== (steer.laneSessionId || s.id))) {
            throw new Error('先核对这条消息在原回合的送达记录，草稿已保留');
          }
          if (pendingTask && steer) {
            M.failSubmissionPreview?.(s.id, previewId, null, false);
            steer = false;
          }
          if (steer) {
            try {
              const steerAtts = submitted.files.filter((f) => f.id).map((f) => f.id).concat(submitted.refs.map((r) => r.id));
              const steerRefs = submitted.refs.map((r) => r.id);
              stage('等待消息送达'); dispatched = true;
              await waitForSubmission(M.steer(s.id, text, submitted.expectedTurnId, {
                previewId, signal, submissionTracker: submitted.submissionTracker,
                ...(steerAtts.length ? { attachments: steerAtts } : {}),
                ...(steerRefs.length ? { references: steerRefs } : {}),
                ...(submittedSshHostIds.length ? { sshHostIds: submittedSshHostIds } : {}),
                ...(submitted.collaborationMode ? { collaborationMode: submitted.collaborationMode } : {}),
                ...(submitted.literalBody === true ? { literalBody: true } : {}),
                ...(submitted.memberId ? { memberId: submitted.memberId, laneSessionId: steer.laneSessionId || s.id } : {}),
                ...(steer.taskId ? { expectedTaskId: steer.taskId } : {}),
              }));
            } catch (err) {
              if (err?.deliveryState === 'accepted' || err?.nativeAccepted === true || err?.body?.deliveryState === 'accepted' || err?.body?.nativeAccepted === true) {
                MH.toast('引导已由引擎受理，本地记录暂未落盘；待存储恢复后同步，不会重复投递', { icon: 'corner-down-right' });
              } else if (pendingNative || err.fallback !== 'queue' || err.deliveryState === 'unknown' || err.body?.deliveryState === 'unknown' || err.receiptUnknown) {
                throw err;
              } else {
                M.failSubmissionPreview?.(s.id, previewId, err, false); steer = false;
                await queue();
              }
            }
          } else await queue();
        }
        accepted = true; st._lastAccepted = true; submitted.accepted = true;
        let clearedRecovery = false;
        const fileSig = (list) => JSON.stringify((list || []).map((f) => f && (f.id || f.key || f.name || '')).filter(Boolean));
        const refSig = (list) => JSON.stringify((list || []).map((r) => r && (r.id || r.name || '')).filter(Boolean));
        if (submitted.restoredRecoveryKey && failedSubmissions.has(submitted.restoredRecoveryKey)
          && (!previousRequest || previousRequest.id === submitted.submissionTracker.current?.id)) {
          failedSubmissions.delete(submitted.restoredRecoveryKey);
          clearedRecovery = true;
        } else {
          const sentFileSig = fileSig(submitted.files);
          const sentRefSig = refSig(submitted.refs);
          for (const [key, entry] of failedSubmissions) {
            if (entry.submitted.requestIdentity && entry.submitted.requestIdentity.id !== submitted.submissionTracker.current?.id) continue;
            const sameIdentity = Boolean(submitted.submissionId && entry.submitted.submissionId && entry.submitted.submissionId === submitted.submissionId);
            const sshSig = (list) => JSON.stringify((list || []).map((h) => typeof h === 'string' ? h : (h && h.id || '')).filter(Boolean));
            const folderSig = (list) => JSON.stringify((list || []).map((d) => typeof d === 'string' ? d : (d && d.path || '')).filter(Boolean));
            const crossRefSig = (list) => JSON.stringify((list || []).map((r) => typeof r === 'string' ? r : (r && r.id || '')).filter(Boolean));
            const samePayload = entry.submitted.viewKey === submitted.viewKey
              && entry.submitted.rawText === submitted.rawText
              && (entry.submitted.sessionId || null) === (submitted.sessionId || null)
              && (entry.submitted.spaceId || null) === (submitted.spaceId || null)
              && (entry.submitted.collaborationMode || null) === (submitted.collaborationMode || null)
              && Boolean(entry.submitted.literalBody) === Boolean(submitted.literalBody)
              && JSON.stringify(entry.submitted.skillNames || []) === JSON.stringify(submitted.skillNames || [])
              && JSON.stringify(entry.submitted.mcpServerNames || []) === JSON.stringify(submitted.mcpServerNames || [])
              && sshSig(entry.submitted.sshHosts) === sshSig(submitted.sshHosts)
              && folderSig(entry.submitted.folders) === folderSig(submitted.folders)
              && crossRefSig(entry.submitted.crossRefs) === crossRefSig(submitted.crossRefs)
              && fileSig(entry.submitted.files) === sentFileSig
              && refSig(entry.submitted.refs) === sentRefSig;
            if (sameIdentity || samePayload) {
              failedSubmissions.delete(key); clearedRecovery = true;
            }
          }
        }
        if (clearedRecovery) MH.emit?.('compose:submission-recovery');
        const sameView = sameSubmittedView();
        if (submitted.restoredRecoveryKey && st._stashedDraftBeforeRecovery) {
          const stashed = st._stashedDraftBeforeRecovery;
          if (sameView && !hasComposerContent(st, input.value)) {
            st._stashedDraftBeforeRecovery = null;
            applyRecoveryDraft(stashed, stashed.text);
          } else if (!sameView || !el.isConnected) {
            st._stashedDraftBeforeRecovery = null;
            retainStashedDraft(stashed);
          } else {
            MH.toast('原稿已发送；恢复前暂存的原草稿已保留，可随时还原或放弃', {
              icon: 'info',
              action: { label: '还原暂存草稿', run: () => restoreStashedDraft() },
            });
            MH.emit?.('compose:submission-recovery');
          }
        }
        if (thread && !st.collaborationMode && !space) threadChoices.delete(s.id);
        const fileKeys = new Set(submitted.files.map((f) => f.key).filter(Boolean));
        const sentAttIds = submitted.files.map((f) => f.id).concat(submitted.refs.map((r) => r.id)).filter(Boolean);
        const sentAttIdSet = new Set(sentAttIds);
        const refIds = new Set(submitted.refs.map((r) => r.id).filter(Boolean));
        const normDirKey = (d) => {
          const p = typeof d === 'string' ? d : (d && d.path || '');
          return typeof normPathLoose === 'function' ? normPathLoose(p) : String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        };
        const sentFolderKeys = new Set((submitted.folders || []).map(normDirKey).filter(Boolean));
        const sentCrossRefIds = new Set((submitted.crossRefs || []).map((r) => typeof r === 'string' ? r : (r && r.id || '')).filter(Boolean));
        if (typeof markSubmittedAttachments === 'function' && s?.id) {
          markSubmittedAttachments(s.id, sentAttIds, [...fileKeys]);
        }
        if (sameView) {
          st.files = st.files.filter((f) => !fileKeys.has(f.key) && (!f.id || !sentAttIdSet.has(f.id)) && !f.submissionImported);
          st.refs = st.refs.filter((r) => (!r.id || !sentAttIdSet.has(r.id)) && !r.submissionImported);
          if (thread && (space || st.skillNames.length || st.mcpServerNames.length || (st.sshHosts && st.sshHosts.length))) persistChoice();
          if (typeof clearTimeout === 'function') clearTimeout(draftTimer);
        }
        if (sameView) {
          const draft = rememberDraft();
          if (thread) persistDraft(s.id, draft);
        } else if (thread && typeof localDrafts !== 'undefined') {
          const draft = localDrafts.get(s.id);
          if (draft && draft.capture === submitted) {
            const cleared = { text: '', owner: draft.owner, files: [], refs: [], crossRefs: [], folders: [], skillNames: [], mcpServerNames: (draft.mcpServerNames || []).filter(n => n === 'mh_browser'), sshHosts: [] };
            localDrafts.set(s.id, cleared);
            persistDraft(s.id, cleared);
          } else if (draft) {
            draft.files = (draft.files || []).filter((f) => !fileKeys.has(f.key) && (!f.id || !sentAttIdSet.has(f.id)) && !f.submissionImported);
            draft.refs = (draft.refs || []).filter((r) => (!r.id || !sentAttIdSet.has(r.id)) && !r.submissionImported);
            if (Array.isArray(draft.crossRefs) && sentCrossRefIds.size) draft.crossRefs = draft.crossRefs.filter((r) => r && !sentCrossRefIds.has(r.id));
            if (Array.isArray(draft.folders) && sentFolderKeys.size) draft.folders = draft.folders.filter((d) => d && !sentFolderKeys.has(normDirKey(d)));
            if (!draft.text && typeof hasDraftSelections === 'function' && !hasDraftSelections(draft)) localDrafts.delete(s.id);
          }
        } else if (!thread && typeof homeDraft !== 'undefined' && homeDraft) {
          if (homeDraft.capture === submitted) {
            if (typeof homeText !== 'undefined' && homeText) homeText.draft = '';
            homeDraft.capture = null;
            homeDraft.skillNames = (homeDraft.skillNames || []).filter((name) => !submitted.skillNames.includes(name));
            homeDraft.mcpServerNames = (homeDraft.mcpServerNames || []).filter((name) => name === 'mh_browser' || !submitted.mcpServerNames.includes(name));
            homeDraft.sshHosts = [];
            homeDraft.crossRefs = [];
            homeDraft.folders = [];
            homeDraft.sessionId = null;
          }
          if (Array.isArray(homeDraft.files)) homeDraft.files = homeDraft.files.filter((f) => !fileKeys.has(f.key) && (!f.id || !sentAttIdSet.has(f.id)) && !f.submissionImported);
          if (Array.isArray(homeDraft.refs)) homeDraft.refs = homeDraft.refs.filter((r) => !refIds.has(r.id) && (!r.id || !sentAttIdSet.has(r.id)) && !r.submissionImported);
          if (Array.isArray(homeDraft.crossRefs) && sentCrossRefIds.size) homeDraft.crossRefs = homeDraft.crossRefs.filter((r) => r && !sentCrossRefIds.has(r.id));
          if (Array.isArray(homeDraft.folders) && sentFolderKeys.size) homeDraft.folders = homeDraft.folders.filter((d) => d && !sentFolderKeys.has(normDirKey(d)));
          if (typeof MH.save === 'function') MH.save();
        }
        if (sameView) grow();
        if (!thread) {
          if (sameView) st.draftSession = null;
          if (!navigated) {
            if (sameView && !hasComposerContent(st, input.value)) MH.go('#/task/' + s.id, { replace: true });
            else MH.toast('任务已提交', { icon: 'check-circle', action: { label: '查看任务', run: () => MH.go('#/task/' + s.id) } });
          }
        }
        if (sameView && opts.onSent) opts.onSent(s);
        return true;
      } catch (err) {
        if (accepted) return true;
        outcomeError = err;
        if (signal?.aborted) {
          for (const file of submitted.files) if (file.status === 'uploading') {
            file.uploadAttempt = (file.uploadAttempt || 0) + 1;
            file.status = 'error'; file.error = '已取消本次等待，尚未核对上传结果；文件已保留，再次发送可重试';
          }
        }
        const errCode = err?.code || err?.body?.code || '';
        const sshErrMsg = typeof formatSshError === 'function' ? formatSshError(err) : null;
        const pluginErrMsg = typeof formatPluginCommandError === 'function' ? formatPluginCommandError(err) : null;
        if (sshErrMsg) {
          MH.sshUi?.invalidateHosts?.();
          err = Object.assign(new Error(sshErrMsg), { status: err?.status, code: errCode, body: err?.body, deliveryState: err?.deliveryState || 'rejected' });
        } else if (pluginErrMsg) {
          if (typeof commandCatalog !== 'undefined') commandCatalog = null;
          if (typeof loadCommandDirectory === 'function') void loadCommandDirectory(true);
          err = Object.assign(new Error(pluginErrMsg), { status: err?.status, code: errCode, body: err?.body, deliveryState: err?.deliveryState || 'rejected' });
        }
        const isCleanupErr = errCode === 'MODEL_DISCOVERY_CLEANUP_REQUIRED' || errCode === 'MODEL_DISCOVERY_CLEANUP_FAILED';
        const definiteRejected = (typeof MH.isDefiniteRejection === 'function' && MH.isDefiniteRejection(err))
          || isCleanupErr
          || err?.accepted === false || err?.body?.accepted === false
          || err?.taskCreated === false || err?.body?.taskCreated === false
          || err?.receiptUnknown === false || err?.body?.receiptUnknown === false;
        const explicitDelivery = err?.deliveryState || err?.body?.deliveryState
          || (err?.nativeAccepted === true || err?.body?.nativeAccepted === true ? 'accepted'
            : (definiteRejected || err?.nativeAccepted === false || err?.body?.nativeAccepted === false ? 'rejected' : null));
        submitted.receiptPending = dispatched && s && explicitDelivery !== 'rejected' &&
          (explicitDelivery === 'accepted' || explicitDelivery === 'unknown' || err.status === 0 || err.status >= 500 || err.name === 'AbortError');
        if (submitted.receiptPending && explicitDelivery !== 'accepted') {
          if (sameSubmittedView()) st.receiptSessionId = s.id;
          const rawMsg = String(err?.message || '').trim().replace(/[。；;]+$/, '');
          let msg;
          if (errCode === 'LOCAL_REQUEST_TIMEOUT') {
            msg = '本机请求超时，提交结果待核对；草稿已保留，请先查看原任务，再次提交同稿会沿用原请求标识。';
          } else if (errCode === 'LOCAL_RECEIPT_UNKNOWN') {
            msg = '提交回执不完整，结果待核对；草稿已保留，请先查看原任务，再次提交同稿会沿用原请求标识。';
          } else if (!rawMsg) {
            msg = '提交回执未收到，结果待核对；请先查看原任务，再次提交同稿会沿用原请求标识。';
          } else {
            const extra = [];
            if (!/结果待核对|待核对/.test(rawMsg)) extra.push('结果待核对');
            if (!/查看原任务/.test(rawMsg)) extra.push('请先查看原任务');
            if (!/沿用原请求标识/.test(rawMsg)) extra.push('再次提交同稿会沿用原请求标识');
            msg = rawMsg + (extra.length ? '；' + extra.join('，') : '') + '。';
          }
          err = Object.assign(new Error(msg), { status: err?.status, code: errCode || undefined });
        }
        cleanupRetry = isCleanupErr ? {
          engineId: err?.body?.engineId || err?.engineId || null,
          endpoint: err?.body?.cleanupEndpoint || err?.cleanupEndpoint || '/api/runtimes/cleanup-temporary'
        } : null;
        permRecovery = !isTeam && !(submitted.groupMembers && submitted.groupMembers.length >= 2)
          ? detectPermRecovery(err, submitted.target, submitted.mode) : null;
        if (permRecovery && sameSubmittedView()) st.permAlert = true;
        const projectError = errCode === 'PROJECT_PATH_UNAVAILABLE' || errCode === 'PROJECT_PATH_REPLACED';
        const cleanupExtra = (cleanupRetry || permRecovery || projectError)
          ? { ...(cleanupRetry ? { cleanupRetry } : {}), ...(permRecovery ? { permRecovery } : {}), ...(projectError ? { projectError } : {}) }
          : undefined;
        M.failSubmissionPreview?.((s || history)?.id, previewId, err, dispatched && submitted.receiptPending);
        const composerEmpty = !hasComposerContent(st, input.value);
        if (submitted.receiptPending && restoredRecoveryKey && previousRequest?.id === submitted.submissionTracker.current?.id) submitted.submissionId = restoredRecoveryKey;
        if (sameSubmittedView() && composerEmpty) {
          const needsReceipt = submitted.receiptPending && submitted.submissionTracker.current;
          if (needsReceipt) retainFailedSubmission(submitted, err, true);
          if (needsReceipt || (submitted.restoredRecoveryKey && (!previousRequest || (refusalNotice && !submitted.submissionTracker.current)))) {
            st._restoredRecoveryKey = needsReceipt ? submitted.submissionId : submitted.restoredRecoveryKey;
            st._restoredSubmissionId = submitted.submissionId;
            st._restoredSnapshot = {
              text: submitted.rawText || '',
              ...(submitted.literalBody === true ? { literalBody: true } : {}),
              files: (submitted.files || []).slice(),
              refs: (submitted.refs || []).slice(),
              ...copyDraftResources(submitted),
            };
          }
          input.value = submitted.rawText;
          if (submitted.collaborationMode === 'plan' || submitted.collaborationMode === 'default') st.collaborationMode = submitted.collaborationMode;
          st.literalBody = submitted.literalBody === true;
          applyDraftResources(submitted);
          for (const file of submitted.files) if (!st.files.some(f => f.key === file.key || f.id && f.id === file.id)) st.files.push(file);
          for (const ref of submitted.refs) if (!st.refs.some(r => r.id === ref.id)) st.refs.push(ref);
          rememberDraft(); grow(); if (typeof syncSlashVisual === 'function') syncSlashVisual(); setError(err.message, cleanupExtra);
        } else {
          // Composer already holds a newer draft E or the user switched views:
          // never concatenate D onto E, merge D's attachments/refs into E, or bind D's submissionId to E.
          retainFailedSubmission(submitted, err);
          if (sameSubmittedView()) setError(err.message, cleanupExtra);
        }
        if (projectError) MH.emit?.('project:unavailable', { sid: (s || history)?.id, path: submitted.project });
        return false;
      } finally {
        st.submissionAbort = null; st.submitStage = ''; st.submitSlow = false;
        st.sending = false;
        MH.emit?.('compose:submission-settled', { sessionId: (s || history)?.id, submitted, accepted, error: outcomeError?.message || null, cleanupRetry, permRecovery });
        st.submissionCapture = null;
        if (el.isConnected) { renderAll(); }
      }
      } finally {
        if (frozen && !liveRestored) restoreLiveState(false);
      }
    }

    /* ---------- 事件 ---------- */
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cmp]');
      if (!b) { if (e.target.closest('.cmp-card') && !e.target.closest('button, a, textarea')) input.focus(); return; }
      if (b.disabled) return;
      const k = b.dataset.cmp;
      if (k === 'send') submit();
      else if (k === 'paste-open') setText(draftWithPaste());
      else if (k === 'paste-remove') { clearPaste(); saveDraft(); renderBar(); input.focus(); }
      else if (k === 'ssh') MH.sshUi.choose(opts.sessionId);
      else if (k === 'ssh-hosts') openSshHostPicker(b);
      else if (k === 'un-ssh') {
        const key = String(b.dataset.id || '').trim().toLowerCase();
        if (key && Array.isArray(st.sshHosts)) {
          st.sshHosts = st.sshHosts.filter(h => sshHostKey(h).toLowerCase() !== key);
          persistChoice(); rememberDraft(); renderFiles(); renderBar();
          if (input && !input.disabled && typeof input.focus === 'function') input.focus();
        }
      }
      else if (k === 'cancel-submit') st.submissionAbort?.abort();
      else if (k === 'submit-receipt' && st.receiptSessionId) {
        const targetSid = st.receiptSessionId;
        if (typeof M.reconcilePendingSubmissions === 'function') {
          M.reconcilePendingSubmissions(targetSid, { userInitiated: true }).then((res) => {
            if (!el.isConnected) return;
            if (res && res.found) {
              MH.toast?.('已核对到原任务提交记录，请勿重复发送', { icon: 'check-circle' });
            } else if (res && res.notDelivered) {
              if (st.receiptSessionId === targetSid) st.receiptSessionId = null;
              if (st.error && /待核对/.test(st.error)) {
                setError('暂未查到原任务记录，草稿已保留；再次提交同稿会沿用原请求标识。');
              }
              MH.toast?.('暂未查到已入队记录，草稿已保留', { icon: 'info' });
            }
          }).catch(() => {});
        } else {
          if (typeof M.hydrateSession === 'function') M.hydrateSession(targetSid, { force: true }).catch(() => {});
          if (typeof M.refreshTasks === 'function') M.refreshTasks().catch(() => {});
        }
        MH.go('#/task/' + enc(targetSid));
      }
      else if (k === 'stop' && local) { if (local.onStop) local.onStop(); }
      else if (k === 'stop') {
        const s = getSession();
        if (s) {
          b.disabled = true;
          b.classList.add('is-stopping');
          b.setAttribute('aria-label', '正在停止');
          b.innerHTML = '<span class="spinner"></span>';
          M.stop(s.id).catch((err) => setError(err.message));
        }
      }
      else if (k === 'target') { const sp = spaceOf(); if (sp) spaceTargetMenu(b, sp); else targetMenu(b); }
      else if (k === 'groupcfg') { const sp = spaceOf(); if (sp && SP) SP.openEditor(sp.id); }
      else if (k === 'teamcfg') { if (!local) teamConfig(b, st.target.id, st.project, spaceOf()); }
      else if (k === 'model') modelMenu(b);
      else if (k === 'source') sourceMenu(b);
      else if (k === 'effort') effortMenu(b);
      else if (k === 'mode') { const m = curMember(); if (m) memberInfoMenu(b, m, '执行权限'); else modeMenu(b); }
      else if (k === 'perm-open-menu') { modeMenu(el.querySelector('[data-cmp="mode"]') || el.querySelector('[data-cmp="add"]') || cardEl); }
      else if (k === 'perm-switch-resend' && st.permRecovery && st.permRecovery.targetMode === 'full') {
        const engine = st.target.kind === 'agent' ? st.target.id : null;
        if (engine && engine === st.permRecovery.engine) {
          b.disabled = true;
          const finishSwitch = () => {
            if (!el.isConnected) return;
            st.mode = 'full';
            st.modeExplicit = true;
            st.permAlert = false;
            st.permRecovery = null;
            setError('');
            persistChoice();
            renderAll();
            submit();
          };
          const s = thread ? getSession() : (st.draftSession && M.session(st.draftSession));
          if (s && s.engine === engine && !local && !s.spaceId && s.executionMode !== 'full' && typeof M.patchSession === 'function') {
            const patchBody = engine === 'pi'
              ? { executionMode: 'full', expectedExecutionMode: s.executionMode, expectedPermissionRevision: s.permissionRevision || 0 }
              : { executionMode: 'full' };
            Promise.resolve(M.patchSession(s.id, patchBody)).then(finishSwitch, (err) => {
              if (!el.isConnected) return;
              if (engine === 'pi') setError((err && err.message) || '权限切换失败，原权限保持不变');
              else finishSwitch();
            });
          } else {
            finishSwitch();
          }
        }
      }
      else if (k === 'project') projectMenu(b);
      else if (k === 'add') addMenu(b);
      else if (k === 'unfile') removeFile(b.dataset.key);
      else if (k === 'un-cross-ref') removeCrossRef(b.dataset.id);
      else if (k === 'un-folder') removeFolder(b.dataset.path);
      else if (k === 'retry-file') retryFile(b.dataset.key);
      else if (k === 'preview-video') {
        const file = st.files.find((f) => f.key === b.dataset.key);
        if (canPreviewVideo(file) && !MH.panel.openAttachmentVideo({
          id: file.id, preview: '/api/files/' + file.id, name: file.name, kind: file.kind, bytes: file.size, mime: file.mime,
        }, { panelSessionId: opts.sessionId })) MH.toast('视频暂时无法预览，请重新打开该会话');
      }
      else if (k === 'preview-image') {
        const file = st.files.concat(st.refs).find((f) => (f.key || f.id) === b.dataset.key);
        if (file) {
          const isOwnedFile = st.files.includes(file);
          attachmentPreviews.open(file, {
            saveLabel: isOwnedFile ? '替换原图' : '附带到输入舱',
            sendLabel: '附带发送',
            onApply: (payload) => applyAnnotatedImage(payload, isOwnedFile ? file.key : null),
          });
        }
      }
      else if (k === 'annotate-image' && MH.imageAnnotator) {
        const file = st.files.concat(st.refs).find((f) => (f.key || f.id) === b.dataset.key);
        const url = file ? attachmentPreviews.src(file) : '';
        if (file && url) {
          const isOwnedFile = st.files.includes(file);
          MH.imageAnnotator.open({
            src: url,
            name: file.name || '图片标注',
            saveLabel: isOwnedFile ? '替换原图' : '附带到输入舱',
            sendLabel: '附带发送',
            onApply: (payload) => applyAnnotatedImage(payload, isOwnedFile ? file.key : null),
          });
        }
      }
      else if (k === 'un-integration' && ['skillNames', 'mcpServerNames'].includes(b.dataset.field)) {
        if (b.dataset.field === 'mcpServerNames' && b.dataset.name === 'mh_browser' && singleBrowserTarget()) {
          closeSelectedBrowser().catch(err => setError(err.message));
          return;
        }
        st[b.dataset.field] = st[b.dataset.field].filter((name) => name !== b.dataset.name);
        persistChoice(); rememberDraft(); renderFiles(); renderBar();
      }
      else if (k === 'unref') {
        const removed = st.refs.find((r) => r.id === b.dataset.id);
        st.refs = st.refs.filter((r) => r.id !== b.dataset.id);
        renderFiles();
        const s = thread ? getSession() : (st.draftSession && M.session(st.draftSession));
        if (s) M.removeAttachment(s.id, b.dataset.id).catch((err) => {
          if (removed && !st.refs.some((r) => r.id === removed.id)) st.refs.push(removed);
          renderFiles(); renderBar(); setError(err.message);
        });
      }
      else if (k === 'retry-discovery-cleanup') retryDiscoveryCleanup();
      else if (k === 'retry-rejected-model' && st.refusalRetryKey) {
        st.retryAfterModelRefusal = st.refusalRetryKey;
        setError('');
        submit();
      }
      else if (k === 'unerror') setError('');
      else if (k === 'queue-cancel') {
        const tid = b.dataset.task;
        if (!tid) return;
        b.disabled = true;
        M.cancelTask(tid).then(() => {
          renderQueue();
          MH.toast('已取消排队消息');
        }).catch((err) => {
          b.disabled = false;
          setError(err.message || '取消排队失败');
        });
      }
      else if (k === 'queue-panel') {
        const s = getSession();
        if (s && MH.panel) MH.panel.open(s.id, 'plan');
      }
      else if (k === 'queue-check') checkQueuedGuide(b.dataset.task);
      else if (k === 'steer-check') checkSessionSteer();
      else if (k === 'submission-recover') showFailedSubmission(b.dataset.recovery);
      else if (k === 'stashed-draft-restore') restoreStashedDraft();
      else if (k === 'stashed-draft-discard') {
        st._stashedDraftBeforeRecovery = null;
        renderHistoryNotice();
        MH.emit?.('compose:submission-recovery');
      }
      else if (k === 'queue-preview-image') {
        const fid = b.dataset.id;
        if (/^a_[a-f0-9]{16}$/.test(fid || '')) {
          const title = b.dataset.name || '图片预览';
          openComposerImageModal(title, '/api/files/' + fid);
        }
      }
      else if (k === 'queue-more') queueMenu(b);
      else if (k === 'queue-guide') guideQueued(b.dataset.task);
      else if (k === 'queue-toggle') setQueuePanel(queuePanelSessionId !== getSession()?.id);
      else if (k === 'queue-hide') setQueuePanel(false);
      else if (k === 'queue-edit-save') saveQueuedEdit(b.dataset.task);
      else if (k === 'queue-edit-cancel') { qEdit = null; lastQueueSig = ''; renderQueue(); input.focus(); }
      else if (k === 'queue-edit' || k === 'queue-recall-retry') recallQueued(b.dataset.task);
    });
    el.addEventListener('contextmenu', (e) => {
      if (!MH.imageContextMenu || typeof MH.imageContextMenu.open !== 'function') return;
      const thumbBtn = e.target && e.target.closest ? e.target.closest('[data-cmp="preview-image"]') : null;
      if (!thumbBtn) return;
      const file = st.files.concat(st.refs).find((f) => (f.key || f.id) === thumbBtn.dataset.key);
      const url = file ? attachmentPreviews.src(file) : '';
      if (!file || !url) return;
      const isOwnedFile = st.files.includes(file);
      const img = thumbBtn.querySelector('img');
      MH.imageContextMenu.open(e, {
        source: img || url,
        src: url,
        name: file.name || '图片',
        allowAttach: false,
        showCopyKbd: false,
        onAnnotate: (MH.imageAnnotator && typeof MH.imageAnnotator.open === 'function') ? () => {
          MH.imageAnnotator.open({
            src: url,
            name: file.name || '图片标注',
            saveLabel: isOwnedFile ? '替换原图' : '附带到输入舱',
            sendLabel: '附带发送',
            onApply: (payload) => applyAnnotatedImage(payload, isOwnedFile ? file.key : null),
          });
        } : null,
      });
    });
    let lastPrewarmCheckAt = 0;
    function maybePrewarmAntigravity(force) {
      if (local || !M || typeof M.prewarmRuntime !== 'function' || M.noModelCalls) return;
      const now = Date.now();
      if (!force && now - lastPrewarmCheckAt < 5000) return;
      lastPrewarmCheckAt = now;
      const s = thread ? getSession() : null;
      const cwd = (s && s.project) || st.project || null;
      if (!cwd) return;
      let wantsAntigravity = false;
      let executionMode = st.mode || 'full';
      const sp = spaceOf();
      if (sp && Array.isArray(sp.members) && sp.members.length) {
        if (st.groupAll) {
          const agyMem = sp.members.find((m) => m && m.engine === 'antigravity');
          if (agyMem) { wantsAntigravity = true; executionMode = M.normalizeExecutionMode('antigravity', agyMem.executionMode); }
        } else {
          const m = curMember();
          if (m && m.engine === 'antigravity') { wantsAntigravity = true; executionMode = M.normalizeExecutionMode('antigravity', m.executionMode); }
          else if (!m && st.target && st.target.kind === 'agent' && st.target.id === 'antigravity') wantsAntigravity = true;
        }
      } else if (st.target && st.target.kind === 'agent' && st.target.id === 'antigravity') {
        wantsAntigravity = true;
      }
      if (!wantsAntigravity || executionMode !== 'full') return;
      M.prewarmRuntime({
        engine: 'antigravity',
        ...(s && s.id ? { sessionId: s.id } : {}),
        cwd,
        executionMode,
      });
    }
    let justComposedVal = null, justComposedAt = 0;
    function syncTypingBar() {
      if (isComposing) return;
      const swarmNow = !st.literalBody && typeof parseSwarmTask === 'function' && parseSwarmTask(input.value) !== null;
      if (Boolean(st._swarmDraft) !== swarmNow) {
        st._swarmDraft = swarmNow;
        renderFoot();
        renderBar();
        return;
      }
      if (!st.sending && (sendEl._lastSendMode === 'send' || sendEl._lastSendMode === 'stop')) {
        const existingSend = sendEl.firstElementChild;
        if (existingSend && existingSend.dataset && existingSend.dataset.cmp === sendEl._lastSendMode) {
          const val = input.value;
          const hasText = val.length > 0 && (val.charCodeAt(0) > 32 || val.trim().length > 0);
          const hasDraftNow = Boolean(st.pasteText || hasText || st.refs.length || (st.crossRefs && st.crossRefs.length) || (st.folders && st.folders.length) || st.files.some((f) => f.status === 'ready' || f.status === 'pending' || f.status === 'uploading' || f.status === 'error' && f.file && !f.removed));
          if (hasDraftNow === look.draft) return;
          if (sendEl._lastSendMode === 'send') {
            const busy = (thread && sessionBusy()) || !!(local && local.busy && local.busy());
            const currentSession = thread && getSession();
            const hasGroupDelivery = Boolean(currentSession && currentSession.spaceId);
            const activeSid = typeof opts !== 'undefined' && opts ? opts.sessionId : (currentSession && currentSession.id) || null;
            const autoLoading = !local && !thread && !st.draftSession && st.target.id === 'pi' && typeof M.piReasoningAutoState === 'function' && M.piReasoningAutoState(st.sourceConnectionId)?.status === 'loading';
            const readOnlyHistory = !!(thread && typeof M.nativeHistoryReadOnly === 'function' && M.nativeHistoryReadOnly(currentSession, st.target.kind === 'agent' ? st.target.id : null));
            if (!busy && !hasGroupDelivery && !readOnlyHistory && !autoLoading && !(thread && M.submissionInFlight?.(activeSid))) {
              existingSend.disabled = !hasDraftNow;
              if (typeof syncLook === 'function') syncLook();
              return;
            }
          }
        }
      }
      renderBar();
    }
    input.addEventListener('pointerdown', () => maybePrewarmAntigravity(true), { passive: true });
    input.addEventListener('scroll', () => {
      syncSlashScroll();
      if (menuOpen && st.mention && MH.menu.anchor?.() === openMenu._anchor) MH.menu.reposition?.();
    }, { passive: true });
    input.addEventListener('compositionstart', () => {
      isComposing = true;
      if (typeof MH.setComposing === 'function') MH.setComposing(true);
      noteTyping(800);
    });
    input.addEventListener('compositionupdate', () => {
      isComposing = true;
      if (typeof MH.setComposing === 'function') MH.setComposing(true);
      noteTyping(800);
    });
    input.addEventListener('input', (e) => {
      const composing = !!(e && e.isComposing) || isComposing;
      noteTyping(composing ? 800 : 340);
      if (composing) {
        // 中文 IME 组词期只做最小化高度排帧，跳过高亮 DOM 重建、草稿克隆与整栏重绘
        scheduleGrow(true);
        if (st.error && !st._cleanupBusy) setError('');
        return;
      }
      if (justComposedVal !== null && input.value === justComposedVal && Date.now() - justComposedAt < 40) {
        justComposedVal = null;
        return;
      }
      justComposedVal = null;
      if (st.literalBody && !input.value.trim()) st.literalBody = false;
      scheduleGrow(false);
      syncSlashVisual();
      maybePrewarmAntigravity(false);
      if (typeof syncMentionsFromInput === 'function') syncMentionsFromInput();
      syncTypingBar();
      saveDraft({ textOnly: true });
      if (st._restoredRecoveryKey && !hasComposerContent(st, input.value)) renderHistoryNotice();
      if (st.error && !st._cleanupBusy) setError('');
      detectMention();
    });
    input.addEventListener('compositionend', () => {
      isComposing = false;
      justComposedVal = input.value;
      justComposedAt = Date.now();
      if (typeof MH.setComposing === 'function') MH.setComposing(false);
      noteTyping(380);
      scheduleGrow(false);
      syncSlashVisual();
      maybePrewarmAntigravity(false);
      if (typeof syncMentionsFromInput === 'function') syncMentionsFromInput();
      syncTypingBar();
      saveDraft({ textOnly: true });
      if (st._restoredRecoveryKey && !hasComposerContent(st, input.value)) renderHistoryNotice();
      if (st.error && !st._cleanupBusy) setError('');
      detectMention();
    });
    input.addEventListener('keydown', (e) => {
      const composing = isComposing || e.isComposing || e.keyCode === 229;
      if (composing || (!e.ctrlKey && !e.metaKey && !e.altKey && e.key !== 'Enter' && e.key !== 'Escape' && e.key !== 'Tab')) {
        if (typeof noteTyping === 'function') noteTyping(composing ? 800 : 340);
      }
      // A complete reserved command wins over a same-name prompt or Skill in
      // the suggestion list when the active token is the leading command on line 1.
      // Partial names or an active slash/@ menu on line 2+ still use normal menu selection.
      const mentionAtLeading = !st.mention || isBasicCommandStart(input.value, st.mention.start);
      if (e.key === 'Enter' && !composing && !st.literalBody && mentionAtLeading && (parseBasicCommand(input.value) || parseNativeSlash(input.value))) {
        const mod = e.ctrlKey || e.metaKey;
        const send = (settings.sendKey || 'enter') === 'enter' ? !e.shiftKey && !mod : mod;
        if (send) { e.preventDefault(); submit(); return; }
        return; // Keep the configured newline gesture out of menu selection.
      }
      if (menuOpen && MH.menu.isOpen() && !composing) {
        if ((e.key === 'Enter' || e.key === 'Tab') && (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey)) {
          closeMention();
        } else if (MH.menu.onKey(e)) return;
      }
      if (e.key === 'Tab' && !composing && !e.altKey && !e.ctrlKey) {
        if (jumpVar(e.shiftKey ? -1 : 1)) { e.preventDefault(); return; }
      }
      if (e.key === 'Escape' && !composing) {
        // 先取消挂起中的提交等待或收起提示；只有在运行中、没有待审批、输入框是空的时候 Esc 才停止任务（避免误停、误拒审批）
        if (st.sending && st.submissionAbort) { e.preventDefault(); st.submissionAbort.abort(); return; }
        if (st.error) { setError(''); return; }
        const s = thread ? getSession() : null;
        if (s && sessionBusy() && !st.pasteText && !input.value.trim() && !M.pendingApprovals(s).length) { e.preventDefault(); M.stop(s.id).catch((err) => setError(err.message)); return; }
      }
      if (e.key === 'Enter' && !composing) {
        const k = settings.sendKey || 'enter';
        const mod = e.ctrlKey || e.metaKey;
        const send = k === 'enter' ? !e.shiftKey && !mod : mod;
        if (send) { e.preventDefault(); submit(); }
      }
    });
    input.addEventListener('click', detectMention);
    input.addEventListener('keyup', (e) => {
      if (menuOpen && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End')) detectMention();
    });
    input.addEventListener('blur', () => { setTimeout(() => { if (document.activeElement !== input && !(document.activeElement && document.activeElement.closest('.menu'))) closeMention(); }, 120); });
    input.addEventListener('paste', (e) => {
      maybePrewarmAntigravity();
      const cd = e.clipboardData;
      const files = Array.from((cd && cd.files) || []);
      const text = cd ? cd.getData('text/plain') || cd.getData('text/markdown') : '';
      const itemFiles = Array.from((cd && cd.items) || []).filter((item) => item.kind === 'file')
        .map((item) => item.getAsFile()).filter(Boolean);
      const itemImages = itemFiles.filter((file) => attKind(file) === 'image');
      // files 与 items 往往是同一批附件，只取一份。混合内容让浏览器照常插入文字一次。
      const selected = text ? (itemImages.length ? itemImages : files.filter((file) => attKind(file) === 'image'))
        : files.length ? files : itemFiles;
      if (selected.length) {
        if (!text) e.preventDefault();
        addFiles(selected);
      }
      else if (text && !input.disabled && !input.readOnly && input.selectionEnd === input.value.length &&
        (text.length >= 500 || text.split('\n', 10).length >= 10) &&
        foldPaste(text, Array.from(cd.types || []).includes('text/markdown'))) e.preventDefault();
      if (text && !local && !input.disabled && !input.readOnly && MH.crossSessionRef && typeof MH.crossSessionRef.extractRefsFromText === 'function') {
        const curSid = thread ? opts.sessionId : (st.draftSession || null);
        const extracted = MH.crossSessionRef.extractRefsFromText(text, { excludeSessionId: curSid });
        let addedCount = 0;
        let lastAdded = null;
        for (const ref of extracted) {
          if (addCrossRef(ref, { silent: true })) {
            addedCount += 1;
            lastAdded = ref;
          }
        }
        if (addedCount && typeof MH.toast === 'function') {
          const totalCount = Array.isArray(st.crossRefs) ? st.crossRefs.length : addedCount;
          const label = addedCount === 1 && totalCount === 1
            ? '已附加跨会话引用：' + (lastAdded.kind === 'team' ? '团队' : '会话') + '「' + lastAdded.title + '」'
            : '已附加 ' + totalCount + ' 条跨会话引用';
          MH.toast(label, { icon: 'link', tone: 'ok', key: 'cross-session-ref', duration: 2400 });
        }
      }
    });
    fileInput.addEventListener('change', () => {
      const picked = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (picked.length) addFiles(picked);
    });

    /* ---------- 整栏文件拖拽识别区（覆盖整个对话/新任务视图，兼容分屏独立接收） ---------- */
    const dropScope = (!local && el.closest && (el.closest('.view') || el.closest('.thread, .home'))) || el;
    const usePaneOverlay = Boolean(dropScope && dropScope !== el);
    let dropOverlay = null;
    if (usePaneOverlay && typeof document !== 'undefined' && typeof document.createElement === 'function') {
      dropOverlay = document.createElement('div');
      dropOverlay.className = 'cmp-drop-overlay';
      dropOverlay.setAttribute('aria-hidden', 'true');
      dropOverlay.hidden = true;
      dropOverlay.innerHTML =
        '<div class="cmp-drop-frame">' +
          '<div class="cmp-drop-pill">' +
            '<span class="cmp-drop-ic" aria-hidden="true">' + MH.icon('upload', 'ic-md') + '</span>' +
            '<strong class="cmp-drop-title">' + (thread ? '松开即可添加到当前对话' : '松开即可添加到新对话') + '</strong>' +
            '<span class="cmp-drop-sub">支持音视频、图片、文档、代码或本地文件夹</span>' +
          '</div>' +
        '</div>';
      dropScope.appendChild(dropOverlay);
    }
    function isOverlayBlockedTarget(target) {
      return Boolean(target && target.closest && target.closest('.modal, .modal-back, .imga-overlay, .palette-layer'));
    }
    function isExternalFileDrag(e) {
      if (!e || !e.dataTransfer || isOverlayBlockedTarget(e.target)) return false;
      const dt = e.dataTransfer;
      const types = Array.from(dt.types || []);
      if (types.includes('text/x-mh-tab')) return false;
      if (types.includes('Files') || types.includes('application/x-moz-file') || types.includes('public.file-url')) return true;
      if (dt.items && dt.items.length) {
        for (let i = 0; i < dt.items.length; i++) {
          if (dt.items[i] && dt.items[i].kind === 'file') return true;
        }
      }
      return Boolean(dt.files && dt.files.length);
    }
    let dragDepth = 0;
    let dropActive = false;
    function setDropActive(active) {
      dropActive = Boolean(active);
      el.classList.toggle('is-drop', dropActive);
      el.classList.toggle('is-drop-pane', dropActive && usePaneOverlay);
      if (usePaneOverlay && dropScope) {
        dropScope.classList.toggle('is-file-drop', dropActive);
        if (dropOverlay) {
          dropOverlay.hidden = !dropActive;
          dropOverlay.classList.toggle('is-active', dropActive);
        }
      }
    }
    function resetDropState() {
      dragDepth = 0;
      if (dropActive) setDropActive(false);
    }
    function handleDroppedTransfer(dt) {
      if (!dt) return false;
      const rawFiles = Array.from(dt.files || []);
      const fileItems = Array.from(dt.items || []).filter((item) => item && item.kind === 'file');
      let html = '';
      try { html = dt.getData('text/html') || ''; } catch (_) { html = ''; }
      const desktopBridge = (typeof window !== 'undefined' && window.mhDesktop && typeof window.mhDesktop.readDroppedFile === 'function')
        ? window.mhDesktop.readDroppedFile : null;

      // 同步配对 DataTransferItem（保留 webkitGetAsEntry 快照）与 FileList，优先以标准 dt.files[i] 作为主句柄（确保 Electron webUtils.getPathForFile 生效），并保留 getAsFile() 备选
      const candidates = [];
      if (fileItems.length) {
        const aligned = rawFiles.length === fileItems.length;
        for (let i = 0; i < fileItems.length; i++) {
          const item = fileItems[i];
          let entry = null;
          try { entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null; } catch (_) { entry = null; }
          let itemFile = null;
          try { itemFile = typeof item.getAsFile === 'function' ? item.getAsFile() : null; } catch (_) { itemFile = null; }
          const primaryFile = (aligned && rawFiles[i]) || itemFile || rawFiles[i] || null;
          const altFile = itemFile && itemFile !== primaryFile ? itemFile : null;
          if (primaryFile || entry) candidates.push({ file: primaryFile, altFile, entry });
        }
      } else {
        for (let i = 0; i < rawFiles.length; i++) {
          candidates.push({ file: rawFiles[i], altFile: null, entry: null });
        }
      }

      const filesToAdd = [];
      const folderNotices = [];
      const singleFileDrop = candidates.length === 1;
      for (let i = 0; i < candidates.length; i++) {
        const { file, altFile, entry } = candidates[i];
        if (entry && entry.isDirectory) {
          const dirName = entry.name || (file && file.name) || '文件夹';
          if (desktopBridge && file) {
            Promise.resolve(desktopBridge(file)).then((res) => {
              if (!el.isConnected) return;
              if (res && res.ok && res.kind === 'directory' && res.path) addFolder(res.path, res.name || dirName);
              else setError('「' + dirName + '」是文件夹，请点击左下角「+」→「附带本地文件夹」选择');
            }, () => {
              if (el.isConnected) setError('「' + dirName + '」是文件夹，请点击左下角「+」→「附带本地文件夹」选择');
            });
          } else {
            folderNotices.push('「' + dirName + '」是文件夹，浏览器拖拽无法获取完整路径，请点击左下角「+」→「附带本地文件夹」选择');
          }
          continue;
        }
        if (!file) continue;
        // 保留备用句柄，等 addFiles 在本次 drop 内完成大小与数量校验再读取。
        if (pendingFileSources && isReadableFileBlob(file)) {
          pendingFileSources.set(file, {
            rawFile: file,
            altFile,
            entry,
            html,
            singleFileDrop,
          });
        }
        filesToAdd.push(file);
      }

      if (filesToAdd.length) {
        addFiles(filesToAdd);
        if (folderNotices.length) setError(folderNotices[0]);
        if (historyCannotResume()) setError((st.target.kind === 'agent' && st.target.id ? MH.engineName(st.target.id) : '当前智能体') + ' 的原生会话仅供查看，请在右下角切换其他智能体后发送');
        return true;
      }
      if (folderNotices.length) {
        setError(folderNotices[0]);
        return true;
      }
      // 某些网页/聊天窗口拖入图片时 dt.files 为空，尝试安全提取 data:image 或同源附件图
      if (html && /<img\b/i.test(html)) {
        const maxImg = typeof ATT_MAX_IMAGE === 'number' ? ATT_MAX_IMAGE : 4 * 1024 * 1024;
        extractFallbackHtmlImage(html, maxImg).then((img) => {
          if (!el.isConnected) return;
          if (img && img.bytes && img.bytes.byteLength > 0) {
            const ext = img.type === 'image/jpeg' ? 'jpg' : img.type === 'image/webp' ? 'webp' : img.type === 'image/gif' ? 'gif' : 'png';
            const mem = makeMemoryFile(img.bytes, '拖入的图片.' + ext, img.type, Date.now());
            addFiles([mem]);
          } else if (typeof MH.toast === 'function') {
            MH.toast('网页图片无法直接拖入，请右键「复制图片」后 Ctrl+V 粘贴，或保存到本地后再拖入');
          }
        }, () => {});
        return true;
      }
      return false;
    }
    const onScopeDragEnter = (e) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      dragDepth++;
      setDropActive(true);
    };
    const onScopeDragOver = (e) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'copy'; } catch (_) {}
      if (!dropActive) {
        dragDepth = Math.max(1, dragDepth);
        setDropActive(true);
      }
    };
    const onScopeDragLeave = (e) => {
      if (!dropActive && dragDepth === 0) return;
      dragDepth = Math.max(0, dragDepth - 1);
      const related = e && e.relatedTarget;
      const leftScope = related ? !dropScope.contains(related) : (dragDepth === 0 || (e && e.clientX <= 0 && e.clientY <= 0));
      if (leftScope) resetDropState();
    };
    const onScopeDrop = (e) => {
      const hadExternal = isExternalFileDrag(e);
      resetDropState();
      if (!hadExternal) return;
      e.preventDefault();
      e.stopPropagation();
      handleDroppedTransfer(e.dataTransfer);
    };
    const onDocStrayDragOver = (e) => {
      if (!usePaneOverlay || !isExternalFileDrag(e)) return;
      if (dropScope.contains(e.target) || (e.target && e.target.closest && e.target.closest('.panel-slot, .ext-slot'))) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'none'; } catch (_) {}
    };
    const onDocStrayDrop = (e) => {
      resetDropState();
      if (!usePaneOverlay || !isExternalFileDrag(e)) return;
      if (dropScope.contains(e.target) || (e.target && e.target.closest && e.target.closest('.panel-slot, .ext-slot'))) return;
      e.preventDefault();
    };
    const onDropEsc = (e) => { if (dropActive && e.key === 'Escape') resetDropState(); };
    dropScope.addEventListener('dragenter', onScopeDragEnter);
    dropScope.addEventListener('dragover', onScopeDragOver);
    dropScope.addEventListener('dragleave', onScopeDragLeave);
    dropScope.addEventListener('drop', onScopeDrop);
    window.addEventListener('dragend', resetDropState);
    window.addEventListener('blur', resetDropState);
    document.addEventListener('keydown', onDropEsc, true);
    if (usePaneOverlay) {
      document.addEventListener('dragover', onDocStrayDragOver);
      document.addEventListener('drop', onDocStrayDrop);
    }

    let deferBar = false, deferAll = false;
    function scheduleBarWhileTyping() {
      if (typingNow() && typeof MH.afterTyping === 'function') {
        if (!deferBar) {
          deferBar = true;
          MH.afterTyping(() => { deferBar = false; if (el.isConnected) renderBar(); });
        }
        return;
      }
      renderBar();
    }
    function scheduleAllWhileTyping() {
      if (typingNow() && typeof MH.afterTyping === 'function') {
        if (!deferAll) {
          deferAll = true;
          MH.afterTyping(() => { deferAll = false; if (el.isConnected) renderAll(); });
        }
        return;
      }
      renderAll();
    }
    function onConnections() {
      if (typeof composerPermHidden === 'function' && composerPermHidden() && !local && !st.sending && st.target.kind === 'agent' && !st.modeExplicit && st.target.id !== 'dsh' && !(typeof curMember === 'function' && curMember()) && typeof M.executionModes === 'function' && typeof resolveGlobalMode === 'function') {
        const supported = M.executionModes(st.target.id);
        if (Array.isArray(supported) && supported.length && !supported.includes(st.mode)) {
          const resolved = resolveGlobalMode(st.target.id);
          if (supported.includes(resolved)) st.mode = resolved;
        }
      }
      scheduleAllWhileTyping();
      // A first connection scan can retire the draft's in-flight cache read.
      // Re-enter only this mounted composer's current explicit discovery intent.
      if (!local && el.isConnected && modelDiscoveryIntent && st.target.kind === 'agent') M.loadModels(st.target.id, st.project, st.sourceConnectionId, { discover: true });
    }
    let failedCatalogRetry = null;
    async function onCatalogReconnect() {
      if (local || !el.isConnected || st.target.kind !== 'agent' || st.target.id === 'pi') return;
      const catalog = M.modelCatalog(st.target.id, st.sourceConnectionId, st.project);
      if (!catalog?.offline || catalog.status !== 'error' || catalog === failedCatalogRetry) return;
      // Every successful API response signals availability. Try one passive
      // read per outage even if other endpoints recover before this one.
      const result = await M.loadModels(st.target.id, st.project, st.sourceConnectionId);
      if (result?.offline) failedCatalogRetry = result;
    }
    function onPiReasoningAuto(update) {
      // Only a still-unbound home draft may adopt this exact metadata migration.
      // Existing sessions, attachment draft sessions and queued tasks keep their revision.
      if (local || thread || st.draftSession || st.sending || !update || st.target.kind !== 'agent' || st.target.id !== 'pi' ||
        st.sourceConnectionId !== update.sourceId || st.sourceConnectionRevision !== update.fromRevision ||
        !Number.isSafeInteger(update.toRevision) || update.toRevision <= update.fromRevision) return;
      st.sourceConnectionRevision = update.toRevision;
      persistChoice(); renderAll();
    }
    function hydrateDraftAttachments(list) {
      let added = false;
      (list || []).forEach((a) => {
        if (!a || !a.id) return;
        if (a.sourcePath) {
          if (!st.refs.some((ref) => ref.id === a.id)) { st.refs.push(referenceMeta(a)); added = true; }
        } else if (!st.files.some((file) => file.id === a.id) && !st.refs.some((ref) => ref.id === a.id)) {
          st.files.push({ key: a.id, id: a.id, name: a.name || '附件', kind: normalizedAttachmentKind(a), mime: a.mime || null, preview: a.preview || null, size: a.bytes || a.size || 0, status: 'ready' });
          added = true;
        }
      });
      return added;
    }
    function belongsToInFlightSubmission(attId, name) {
      const checkList = (list) => (list || []).some(f => f && ((attId && f.id === attId) || (name && f.name === name)));
      if (st.submissionCapture && (checkList(st.submissionCapture.files) || checkList(st.submissionCapture.refs))) return true;
      if (Array.isArray(st._pendingQueue) && st._pendingQueue.some(item => checkList(item.files) || checkList(item.refs))) return true;
      return false;
    }
    function syncRecoveredImageDraft(s) {
      if (!thread || !el.isConnected || !s || st.sending || st._activeSubmission) return;
      if (st.pasteText || input.value || st.files.length || st.refs.length) return;
      if (!String(s.draft || '').trim() && !(Array.isArray(s.draftAttachments) && s.draftAttachments.length)) return;
      const msgs = s.messages || [];
      let latestFailed = null;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m || m.type === 'native_notice' || ['native_notice', 'native_command'].includes(m.kind)) continue;
        if (m.role === 'agent' && m.status === 'failed' && m.recoverableDraft) latestFailed = m;
        break;
      }
      if (!latestFailed || st._hydratedRecoverableMsgId === latestFailed.id) return;
      st._hydratedRecoverableMsgId = latestFailed.id;
      if (typeof unmarkSubmittedAttachments === 'function') {
        unmarkSubmittedAttachments(opts.sessionId, (s.draftAttachments || []).map(a => a && a.id).filter(Boolean));
      }
      input.value = s.draft || '';
      hydrateDraftAttachments(s.draftAttachments);
      rememberDraft(); grow(); renderAll();
    }
    let activityTimer = null, activityAfterTyping = false;
    function scheduleActivity() {
      if (typingNow() && typeof MH.afterTyping === 'function') {
        if (!activityAfterTyping) {
          activityAfterTyping = true;
          MH.afterTyping(() => {
            activityAfterTyping = false;
            if (el.isConnected) scheduleActivity();
          });
        }
        return;
      }
      const busyNow = (thread && sessionBusy()) || !!(local && local.busy && local.busy());
      if (!busyNow || lastBusy !== busyNow || typeof setTimeout !== 'function') {
        if (activityTimer) { clearTimeout(activityTimer); activityTimer = null; }
        renderActivity();
        return;
      }
      if (activityTimer) return;
      activityTimer = setTimeout(() => {
        activityTimer = null;
        if (!el.isConnected) return;
        if (typingNow() && typeof MH.afterTyping === 'function') { scheduleActivity(); return; }
        renderActivity();
      }, 120);
    }
    let lastSessionWarmAt = 0, lastSessionWarmBusy = null, lastSessionWarmNative = null, warmAfterTyping = false;
    function scheduleSessionWarm(s) {
      if (local || !s) return;
      const busyNow = !!s.busy;
      const nativeNow = s.nativeId || null;
      const now = Date.now();
      const changed = busyNow !== lastSessionWarmBusy || nativeNow !== lastSessionWarmNative;
      if (!changed && now - lastSessionWarmAt < 5000) return;
      if (typingNow() && typeof MH.afterTyping === 'function') {
        if (!warmAfterTyping) {
          warmAfterTyping = true;
          MH.afterTyping(() => {
            warmAfterTyping = false;
            const live = getSession();
            if (el.isConnected && live) scheduleSessionWarm(live);
          });
        }
        return;
      }
      lastSessionWarmAt = now;
      lastSessionWarmBusy = busyNow;
      lastSessionWarmNative = nativeNow;
      warmComposerCatalogs();
    }
    function runOrDeferActivity(fn) {
      if (typingNow() && typeof MH.afterTyping === 'function') {
        scheduleActivity();
        return;
      }
      fn();
    }
    function restoreDraft(text, attachments, draftOpts) {
      if (thread && typeof unmarkSubmittedAttachments === 'function') {
        unmarkSubmittedAttachments(opts.sessionId, (attachments || []).map(a => a && a.id).filter(Boolean));
      }
      st.literalBody = Boolean(draftOpts && draftOpts.literalBody === true);
      setText(text || '');
      if (hydrateDraftAttachments(attachments)) { rememberDraft(); renderAll(); }
      else if (st.literalBody) rememberDraft();
    }
    function applyAnnotatedImage(payload, replaceKey) {
      if (!payload || !payload.file || local) return;
      if (replaceKey) removeFile(replaceKey);
      addFiles([payload.file]);
      if (payload.promptText) {
        const prev = input.value;
        input.value = prev.trim() ? prev.trimEnd() + '\n\n' + payload.promptText : payload.promptText;
        grow();
        rememberDraft();
        renderBar();
      }
      if (payload.send) {
        submit();
      } else {
        input.focus();
        if (MH.toast) MH.toast(payload.toastText || (replaceKey ? '已用标注图片替换原图' : '已将标注图片附带到输入舱'));
      }
    }

    const offs = [
      MH.on('compose:annotated-image', (payload) => {
        if (!payload || payload._handled || local || !el.isConnected) return;
        const r = MH.state && MH.state.route;
        const isCurrent = thread ? (r && r.name === 'task' && r.params && r.params.id === opts.sessionId) : (r && r.name === 'home');
        if (!isCurrent) return;
        payload._handled = true;
        applyAnnotatedImage(payload, null);
      }),
      MH.on('ssh:compose', data => {
        if (thread && !local && data?.sessionId === opts.sessionId && typeof data.text === 'string') {
          const current = st.pasteText ? draftWithPaste() : input.value;
          setText(current ? current + '\n\n' + data.text : data.text);
        }
      }),
      MH.on('ssh:binding-sync', data => {
        if (thread && !local && (!data?.sessionId || data.sessionId === opts.sessionId)) renderBar();
      }),
      MH.on('ssh:changed', data => {
        if (thread && !local && (!data?.sessionId || data.sessionId === opts.sessionId)) renderBar();
      }),
      MH.on('ssh:hosts-changed', () => {
        if (!local && el.isConnected) {
          renderBar();
          if (resourceMenuOpen()) refreshSlashMenu();
        }
      }),
      MH.on('prefs:composer-ssh', () => {
        if (!local && el.isConnected) renderBar();
      }),
      MH.on('prefs:composer-perm', () => {
        if (!local && el.isConnected) renderBar();
      }),
      MH.on('prefs:global-perm', () => {
        settings = M.settings || {};
        if (cs && cs.prefs && typeof cs.prefs === 'object') {
          Object.keys(cs.prefs).forEach((k) => {
            if (cs.prefs[k] && typeof cs.prefs[k] === 'object') {
              delete cs.prefs[k].mode;
              delete cs.prefs[k].modeExplicit;
            }
          });
          if (typeof MH.save === 'function') MH.save();
        }
        threadChoices.forEach((choice) => {
          if (choice && typeof choice === 'object') {
            delete choice.mode;
            delete choice.modeExplicit;
          }
        });
        if (!local && !st.sending && st.target.kind === 'agent' && !curMember() && st.target.id !== 'dsh' && !(st.target.id === 'pi' && sourceLocked())) {
          const resolved = resolveGlobalMode(st.target.id);
          if (st.mode !== resolved) {
            st.mode = resolved;
            st.modeExplicit = false;
            st.permAlert = false;
            st.permRecovery = null;
            if (st.error && /无法保证所选执行权限|尚未确认支持所选执行权限|不支持此执行权限|请选择受支持的权限模式/.test(st.error)) setError('');
          }
        }
        if (el.isConnected) renderAll();
      }),
      MH.on('prefs:global-defaults', (ev) => {
        settings = M.settings || {};
        if (thread || local || homeSpace || spaceOf() || st.sending) return;
        const field = ev && ev.field;
        let targetChanged = false;
        let projectChanged = false;
        if (field === 'defaultProject' && !(st.refs && st.refs.length) && !(st.files || []).some((f) => f && f.id)) {
          delete cs.project;
          delete cs.projectExplicit;
          const nextProj = settings.defaultProject || (M.projects && M.projects[0] && M.projects[0].path) || null;
          if (normPathLoose(nextProj) !== normPathLoose(st.project)) {
            st.project = nextProj;
            st.projectExplicit = false;
            projectChanged = true;
          }
          if (!st.targetExplicit && st.target.kind === 'agent') {
            const pDef = projectDefaultsFor(st.project);
            const nextEngine = (pDef && pDef.engine && isAgentUsable(pDef.engine)) ? pDef.engine : firstUsableAgent();
            if (nextEngine && nextEngine !== st.target.id) {
              st.mcpServerNames = st.mcpServerNames.filter((name) => name !== 'mh_browser');
              st.target = { kind: 'agent', id: nextEngine };
              targetChanged = true;
            }
          }
          if (st.target.kind === 'agent') {
            applyAgentPrefs();
            st.mode = M.normalizeExecutionMode(st.target.id, st.mode);
          }
        } else if (field === 'defaultEngine') {
          delete cs.target;
          delete cs.targetExplicit;
          if (!hasComposerContent(st, input.value) || !st.targetExplicit) {
            const nextEngine = settings.defaultEngine || firstUsableAgent();
            if (nextEngine && (st.target.kind !== 'agent' || st.target.id !== nextEngine)) {
              st.mcpServerNames = st.mcpServerNames.filter((name) => name !== 'mh_browser');
              st.target = { kind: 'agent', id: nextEngine };
              st.targetExplicit = false;
              targetChanged = true;
            }
            if (st.target.kind === 'agent') {
              applyAgentPrefs();
              st.mode = M.normalizeExecutionMode(st.target.id, st.mode);
            }
          }
        } else if (field === 'projectDefaults') {
          const curProj = projectRecordFor(st.project);
          if (ev && ev.projectId && (!curProj || curProj.id !== ev.projectId)) return;
          const prevMode = st.mode;
          const prevModeExplicit = Boolean(st.modeExplicit);
          if (!st.targetExplicit && st.target.kind === 'agent') {
            const pDef = projectDefaultsFor(st.project);
            const nextEngine = (pDef && pDef.engine && isAgentUsable(pDef.engine))
              ? pDef.engine
              : ((settings.defaultEngine && isAgentUsable(settings.defaultEngine)) ? settings.defaultEngine : firstUsableAgent());
            if (nextEngine && nextEngine !== st.target.id) {
              st.mcpServerNames = st.mcpServerNames.filter((name) => name !== 'mh_browser');
              st.target = { kind: 'agent', id: nextEngine };
              targetChanged = true;
            }
          }
          if (st.target.kind === 'agent') {
            applyAgentPrefs();
            if (!targetChanged && prevModeExplicit) {
              st.mode = prevMode;
              st.modeExplicit = true;
            }
            st.mode = M.normalizeExecutionMode(st.target.id, st.mode);
            if (!st.modeExplicit) {
              st.permAlert = false;
              st.permRecovery = null;
            }
          }
        } else if (field === 'defaultModel' || field === 'agentModel' || field === 'defaultEffort' || field === 'agentEffort') {
          if (st.target.kind === 'agent' && (!ev.engine || ev.engine === st.target.id)) {
            applyAgentPrefs();
            st.mode = M.normalizeExecutionMode(st.target.id, st.mode);
          }
        }
        if (projectChanged && st.project) M.loadGit(st.project);
        if ((targetChanged || projectChanged) && st.target.kind === 'agent') {
          if (st.target.id === 'pi') M.loadModelSources({ cached: true }).catch((err) => setError(err.message));
          M.loadModels(st.target.id, st.project, st.sourceConnectionId, { discover: true });
        }
        if (el.isConnected) {
          renderAll();
          if (targetChanged) emitTargetChanged();
          if (projectChanged) MH.emit('compose:changed', { project: st.project });
        }
      }),
      MH.on('integrations:changed', () => {
        dismissedCatalogNotice = false;
        warmComposerCatalogs(true);
      }),
      MH.on('browser:closed', data => {
        const retired = data?.retiredGeneration || data?.state?.generation;
        if (!thread || data?.sessionId !== (st.browserSessionId || commandSnapshot().commandSessionId) || !st.mcpServerNames.includes('mh_browser')
          || (retired && st.browserGeneration && retired !== st.browserGeneration)) return;
        st.browserSessionId = st.browserGeneration = null;
        st.mcpServerNames = st.mcpServerNames.filter(name => name !== 'mh_browser');
        persistChoice(); rememberDraft(); renderFiles(); renderBar();
      }),
      MH.on('integrations', () => warmComposerCatalogs(true)),
      MH.on('resourceFilesChanged', () => warmComposerCatalogs(true)),
      MH.on('resourceProfiles', refreshSlashMenu),
      MH.on('native_commands_updated', event => {
        const snapshot = commandSnapshot();
        if (event?.sessionId === snapshot.commandSessionId && event.engine === snapshot.engine && (snapshot.coldLane || event.nativeId === snapshot.nativeId)) {
          commandCatalog = null;
          void loadCommandDirectory(true).then(refreshSlashMenu);
        }
      }),
      MH.on('models', (engine) => {
        if (st.target.kind === 'agent' && engine === st.target.id) {
          if (st.catalogError && effortsOf(engine, st.model, st.sourceConnectionId, st.project).includes(st.effort)) setError('');
          scheduleBarWhileTyping();
          if (!local) {
            const snap = commandSnapshot();
            const key = commandDirectoryKey(snap);
            const freshEnough = commandCatalog && commandCatalog.key === key && (commandCatalog.status === 'loading' || (commandCatalog.status === 'ready' && Date.now() - (commandCatalog.readyAt || 0) < 5000));
            if (!freshEnough || resourceMenuOpen()) void loadCommandDirectory(true, snap).then(refreshSlashMenu);
          }
        }
      }),
      MH.on('connections', onConnections),
      MH.on('api:online', onCatalogReconnect),
      MH.on('online', () => { failedCatalogRetry = null; return onCatalogReconnect(); }),
      MH.on('modelSources', () => { scheduleAllWhileTyping(); prefetchContextPolicyMeta(); }),
      MH.on('piContextPolicyMeta', () => { if (contextMeter && !typingNow()) contextMeter.update(); }),
      MH.on('nativeTranscript', data => {
        const session = thread ? getSession() : st.draftSession ? M.session(st.draftSession) : null;
        if (data && session && data.sid === session.id) {
          if (thread) (typeof runOrDeferActivity === 'function' ? runOrDeferActivity(renderActivity) : renderActivity());
          else if (contextMeter && !typingNow()) contextMeter.update();
        }
      }),
      MH.on('nativeSessions', () => { if (thread) (typeof runOrDeferActivity === 'function' ? runOrDeferActivity(renderActivity) : renderActivity()); }),
      MH.on('piReasoningAuto', onPiReasoningAuto),
      MH.on('harnesses', scheduleAllWhileTyping),
      MH.on('git', () => {
        if (typingNow() && typeof MH.afterTyping === 'function') scheduleAllWhileTyping();
        else { renderCtx(); renderBar(); }
      }),
      MH.on('projects', () => { if (!thread && !defaultProjectRequestPending && !st.project && M.projects[0]) setProject(M.projects[0].path); else if (typeof typingNow === 'function' && typingNow() && typeof MH.afterTyping === 'function') scheduleAllWhileTyping(); else { renderCtx(); renderBar(); } }),
      MH.on('project:available', ({ expectedPath }) => {
        if (st.projectError && projectPathKey(st.project) === projectPathKey(expectedPath)) setError('');
      }),
      MH.on('project:relocated', ({ expectedPath, project }) => {
        if (local || !el.isConnected || projectPathKey(st.project) !== projectPathKey(expectedPath)) return;
        if (thread ? getSession()?.project !== project.path : spaceOf() && !SP.folderInSpace(spaceOf(), project.path)) return;
        // Preserve the live editor and its attachment selections. A failed
        // submission stays a draft until the user explicitly sends it again.
        st.project = project.path;
        piSelectionEpoch++;
        commandCatalog = null;
        if (st.projectError) setError('');
        if (!thread) { persistChoice(); rememberDraft(); }
        renderAll({ deferCatalogs: true });
      }),
      MH.on('settings', () => {
        settings = M.settings || {};
        // Only an untouched new draft follows a live settings update. Never
        // retarget an existing conversation, team member or draft in flight.
        if (!thread && !local && !homeSpace && !spaceOf() && !st.sending && !hasComposerContent(st, input.value)) {
          let targetChanged = false;
          let projectChanged = false;
          if (!cs.project && !(st.refs && st.refs.length) && !(st.files || []).some((f) => f && f.id)) {
            const nextProj = settings.defaultProject || (M.projects && M.projects[0] && M.projects[0].path) || null;
            if (nextProj !== st.project && normPathLoose(nextProj) !== normPathLoose(st.project)) {
              st.project = nextProj;
              st.projectExplicit = false;
              projectChanged = true;
            }
          }
          if (!cs.target) {
            const pDef = projectDefaultsFor(st.project);
            const nextEngine = (pDef && pDef.engine && isAgentUsable(pDef.engine))
              ? pDef.engine
              : (typeof firstUsableAgent === 'function' ? firstUsableAgent() : (settings.defaultEngine || st.target.id));
            if (nextEngine && (st.target.kind !== 'agent' || st.target.id !== nextEngine)) {
              st.target = { kind: 'agent', id: nextEngine };
              st.targetExplicit = false;
              targetChanged = true;
            }
          }
          if (st.target.kind === 'agent' && !cs.prefs[st.target.id]) {
            const oldSource = st.sourceConnectionId, oldRevision = st.sourceConnectionRevision;
            applyAgentPrefs();
            st.mode = M.normalizeExecutionMode(st.target.id, st.mode);
            if (targetChanged || projectChanged || oldSource !== st.sourceConnectionId || oldRevision !== st.sourceConnectionRevision) {
              piSelectionEpoch++;
              M.loadModels(st.target.id, st.project, st.sourceConnectionId, { discover: true });
            }
          } else if (targetChanged && st.target.kind === 'agent') {
            piSelectionEpoch++;
            M.loadModels(st.target.id, st.project, st.sourceConnectionId, { discover: true });
          }
          if (targetChanged && typeof emitTargetChanged === 'function') emitTargetChanged();
        } else if (composerPermHidden() && !local && !st.sending && st.target.kind === 'agent' && !curMember() && !st.modeExplicit && st.target.id !== 'dsh' && !(st.target.id === 'pi' && typeof sourceLocked === 'function' && sourceLocked())) {
          const resolved = resolveGlobalMode(st.target.id);
          const supported = typeof M.executionModes === 'function' ? M.executionModes(st.target.id) : null;
          const curUnsupported = Boolean(Array.isArray(supported) && supported.length && !supported.includes(st.mode));
          if (st.mode !== resolved && (curUnsupported || resolved === 'full')) {
            st.mode = resolved;
            st.permAlert = false;
            st.permRecovery = null;
            if (st.error && /无法保证所选执行权限|尚未确认支持所选执行权限|不支持此执行权限|请选择受支持的权限模式/.test(st.error)) setError('');
          }
        }
        renderAll(); prefetchContextPolicyMeta();
      }),
      MH.on('session', (s) => {
        if (menuOpen && !(typeof typingNow === 'function' && typingNow())) refreshOpenCommandDirectory();
        if (!thread || !s || s.id !== opts.sessionId) return;
        if (!st.modelExplicit && !st.sending && st.memberId && !st.groupAll) {
          const mem = typeof curMember === 'function' ? curMember() : null;
          if (mem && typeof resolvedMemberModel === 'function') {
            const r = resolvedMemberModel(mem);
            if (r.model !== st.model || r.effort !== st.effort || (mem.engine === 'pi' && (r.sourceConnectionId !== st.sourceConnectionId || r.sourceConnectionRevision !== st.sourceConnectionRevision))) {
              st.model = r.model || null;
              st.effort = r.effort || null;
              if (mem.engine === 'pi') {
                st.sourceConnectionId = r.sourceConnectionId || null;
                st.sourceConnectionRevision = r.sourceConnectionRevision ?? null;
              }
              renderBar();
            }
          }
        }
        if (typeof scheduleSessionWarm === 'function') scheduleSessionWarm(s);
        else warmComposerCatalogs();
        if (typeof typingNow === 'function' && typingNow()) {
          if (typeof runOrDeferActivity === 'function') runOrDeferActivity(() => { syncRecoveredImageDraft(getSession()); renderActivity(); });
          else scheduleActivity();
          return;
        }
        syncRecoveredImageDraft(s);
        scheduleActivity();
      }),
      MH.on('sessions', () => {
        if (menuOpen && !(typeof typingNow === 'function' && typingNow())) refreshOpenCommandDirectory();
        const run = () => {
          if (thread) syncRecoveredImageDraft(getSession());
          renderActivity();
        };
        if (typeof runOrDeferActivity === 'function') runOrDeferActivity(run);
        else run();
      }),
      MH.on('tasks', change => {
        if (change?.urgent) renderQueue();
        if (menuOpen && !(typeof typingNow === 'function' && typingNow())) refreshOpenCommandDirectory();
        return typeof runOrDeferActivity === 'function' ? runOrDeferActivity(renderActivity) : renderActivity();
      }),
      MH.on('compose:submission-settled', data => {
        if (!thread || !el.isConnected || data?.sessionId !== opts.sessionId) return;
        // This instance already applied its own capture in catch/success.
        // The event restores only an instance mounted during home navigation.
        if (data.submitted === st.submissionCapture) return;
        const captured = data.submitted;
        if (data.accepted && captured) {
          const ids = new Set((captured.files || []).map(f => f.id).concat((captured.refs || []).map(r => r.id)).filter(Boolean));
          const keys = new Set((captured.files || []).map(f => f.key).filter(Boolean));
          if (typeof markSubmittedAttachments === 'function') markSubmittedAttachments(opts.sessionId, [...ids], [...keys]);
          st.files = st.files.filter(f => !keys.has(f.key) && (!f.id || !ids.has(f.id)) && !f.submissionImported);
          st.refs = st.refs.filter(r => (!r.id || !ids.has(r.id)) && !r.submissionImported);
          rememberDraft(); grow(); renderAll();
          return;
        }
        if (captured && captured.viewKey !== submissionContextKey()) {
          if (!data.accepted) retainFailedSubmission(captured, new Error(data.error || '发送失败，原稿已保留'));
          return;
        }
        if (!data.accepted && captured) {
          if (hasComposerContent(st, input.value)) {
            retainFailedSubmission(captured, new Error(data.error || '发送失败，草稿已保留'));
            return;
          }
          if (captured.receiptPending && captured.submissionTracker?.current) {
            if (!failedSubmissions.has(captured.submissionId)) retainFailedSubmission(captured, new Error(data.error || '提交回执待核对'), true);
            st._restoredRecoveryKey = captured.submissionId;
            st._restoredSubmissionId = captured.submissionId;
            st._restoredSnapshot = null;
          } else if (captured.submissionId && failedSubmissions.has(captured.submissionId)) {
            failedSubmissions.delete(captured.submissionId);
            MH.emit?.('compose:submission-recovery');
          }
          input.value = captured.rawText;
          applyDraftResources(captured);
          for (const file of captured.files) if (!st.files.some(f => f.key === file.key || f.id && f.id === file.id)) st.files.push(file);
          for (const ref of captured.refs) if (!st.refs.some(r => r.id === ref.id)) st.refs.push(ref);
          if (data.permRecovery) st.permAlert = true;
          const settledExtra = (data.cleanupRetry || data.permRecovery)
            ? { ...(data.cleanupRetry ? { cleanupRetry: data.cleanupRetry } : {}), ...(data.permRecovery ? { permRecovery: data.permRecovery } : {}) }
            : undefined;
          setError(data.error || '发送失败，草稿已恢复', settledExtra);
        }
        rememberDraft(); grow(); renderAll();
      }),
      MH.on('workflows', () => (typeof runOrDeferActivity === 'function' ? runOrDeferActivity(renderActivity) : renderActivity())),
      MH.on('draft:attachment', (data) => {
        if (!thread || data.sessionId !== opts.sessionId) return;
        const a = data.attachment;
        if (!a || !a.id) return;
        if (isSubmittedAttachment(opts.sessionId, a.id) || belongsToInFlightSubmission(a.id, a.name)) return;
        if (a.sourcePath) {
          if (!st.refs.some((r) => r.id === a.id)) st.refs.push({ ...referenceMeta(a), submissionImported: !!M.submissionInFlight?.(opts.sessionId) });
        } else if (!st.files.some((f) => f.id === a.id || (f.status === 'uploading' && f.name === a.name))) {
          st.files.push({ key: a.id, id: a.id, name: a.name || '附件', kind: normalizedAttachmentKind(a), mime: a.mime || null, size: a.bytes || a.size || 0, status: 'ready', submissionImported: !!M.submissionInFlight?.(opts.sessionId) });
        }
        renderAll();
      }),
      MH.on('draft:attachment:removed', (data) => {
        if (!thread || data.sessionId !== opts.sessionId) return;
        st.files = st.files.filter((f) => f.id !== data.id);
        st.refs = st.refs.filter((r) => r.id !== data.id);
        renderFiles();
        renderBar();
      }),
      MH.on('compose:focus', () => input.focus()),
      MH.on('compose:queued-recalled', applyRecalledDraft),
      MH.on('compose:queued-recall-error', data => {
        if (!thread || data.sessionId !== opts.sessionId || !el.isConnected) return;
        st.recallRecovery = data.record; setError(data.message, { recall: !!data.record });
      }),
      MH.on('compose:submission-recovery', renderHistoryNotice),
      MH.on('compose:submission-reconciled', (data) => {
        if (!el.isConnected || !data) return;
        const sid = data.sessionId;
        if (thread && sid && sid !== opts.sessionId) return;
        let clearedRecovery = false;
        for (const [k, entry] of Array.from(failedSubmissions.entries())) {
          const sub = entry && entry.submitted;
          if (!sub) continue;
          if ((data.requestId && sub.requestIdentity && sub.requestIdentity.id === data.requestId)
            || (sid && sub.sessionId === sid && sub.requestIdentity && (!data.requestId || sub.requestIdentity.id === data.requestId))) {
            failedSubmissions.delete(k);
            clearedRecovery = true;
          }
        }
        if (st._restoredRecoveryKey && !failedSubmissions.has(st._restoredRecoveryKey)) {
          st._restoredRecoveryKey = null;
        }
        if (st.receiptSessionId && (!sid || st.receiptSessionId === sid)) {
          st.receiptSessionId = null;
          if (st.error && /待核对/.test(st.error)) {
            setError('');
            MH.toast?.('已核对到原任务提交记录，请勿重复发送', { icon: 'check-circle' });
          }
        }
        if (clearedRecovery) renderHistoryNotice();
      }),
      MH.on('compose:project', (p) => { if (!thread && p) setProject(p); }),
      MH.on('compose:prompt', (id) => applyPrompt(M.prompt(id), false)),
      MH.on('compose:target', (t) => { if (t) setTarget(t); }),
      MH.on('compose:member', (id) => { if (id) setMember(id); }),
      // 团队设置改了（成员换模型、被移除、文件夹变化）：重新套用当前成员，空间被删则按个人空间重来
      MH.on('spaces', () => {
        if (local || !el.isConnected) return;
        const sp = spaceOf();
        // 能力检测晚于输入舱挂载或协作模式切换：按最新空间规则刷新
        const key = (SP && SP.supported() ? 'on:' : 'off:') + (sp ? sp.id + ':' + sp.mode : '');
        if (thread && key !== spaceKey) {
          spaceKey = key;
          if (sp) initSpace(); else { st.memberId = null; st.groupAll = false; }
          renderAll(); emitTargetChanged(); return;
        }
        if (!thread && key !== spaceKey) { spaceKey = key; st.memberId = null; st.groupAll = false; initSpace(); persistChoice(); renderAll(); emitTargetChanged(); return; }
        if (sp && st.groupAll && (sp.mode !== 'free' || (sp.members || []).length < 2)) {
          st.groupAll = false; initSpace();
        } else if (sp && st.groupAll) {
          applyGroupAll(sp);
        } else if (sp && st.memberId) { const m = SP.member(sp, st.memberId); if (m) { if (!hasPendingMemberModelSave()) applyMember(m); } else { st.memberId = null; initSpace(); } }
        if (sp && !thread && st.project && !SP.folderInSpace(sp, st.project)) st.project = sp.primaryFolder || (sp.folders || [])[0] || null;
        renderAll();
        emitTargetChanged();
      })
    ];

    /* ---------- 初始内容 ---------- */
    if (thread) {
      const s = getSession();
      const recovery = pendingRecalls.get(opts.sessionId);
      let cached = localDrafts.get(opts.sessionId) || recovery?.draft;
      if (cached && cached.capture && cached.capture.accepted) {
        if (localDrafts.get(opts.sessionId) === cached) localDrafts.delete(opts.sessionId);
        cached = null;
      }
      const inFlight = M.submissionInFlight?.(opts.sessionId);
      const showPendingCapture = inFlight && (!cached || cached.capture);
      input.value = showPendingCapture ? '' : cached ? cached.text : (s && s.draft) || '';
      if (cached) {
        st.files = (cached.files || []).filter(file => !file.removed && (recovery || !file.id || !isSubmittedAttachment(opts.sessionId, file.id))).slice();
        st.refs = (cached.refs || []).filter(ref => recovery || !ref.id || !isSubmittedAttachment(opts.sessionId, ref.id)).slice();
        st.crossRefs = (cached.crossRefs || []).slice();
        st.folders = (cached.folders || []).slice();
        st.skillNames = (cached.skillNames || []).slice(); st.mcpServerNames = (cached.mcpServerNames || []).slice();
        st.sshHosts = (cached.sshHosts || []).slice();
        if (cached.collaborationMode === 'plan' || cached.collaborationMode === 'default') st.collaborationMode = cached.collaborationMode;
        st.literalBody = cached.literalBody === true;
      }
      if (!inFlight && !recovery) ((s && s.draftAttachments) || []).forEach((a) => {
        if (!a || !a.id || isSubmittedAttachment(opts.sessionId, a.id)) return;
        if (a.sourcePath) { if (!st.refs.some(ref => ref.id === a.id)) st.refs.push(referenceMeta(a)); }
        else if (!st.files.some(file => file.id === a.id) && !st.refs.some(ref => ref.id === a.id)) st.files.push({ key: a.id, id: a.id, name: a.name || '附件', kind: normalizedAttachmentKind(a), mime: a.mime || null, size: a.bytes || a.size || 0, status: 'ready' });
      });
      if (showPendingCapture) { st.files = []; st.refs = []; st.crossRefs = []; st.folders = []; applyDraftResources(null); }
      st.recallRecovery = recovery || null;
      if (st.mcpServerNames.includes('mh_browser')) {
        const choice = threadChoices.get(opts.sessionId);
        st.browserGeneration = choice?.browserGeneration;
        st.browserSessionId = choice?.browserSessionId;
      }
    } else if (!local && (homeText.draft || (homeDraft && homeDraft.capture && homeDraft.capture.accepted))) {
      if (homeDraft && homeDraft.capture && homeDraft.capture.accepted) {
        homeText.draft = '';
        homeDraft.capture = null;
        homeDraft.files = [];
        homeDraft.refs = [];
        homeDraft.crossRefs = [];
        homeDraft.folders = [];
        homeDraft.sshHosts = [];
        st.files = [];
        st.refs = [];
        st.crossRefs = [];
        st.folders = [];
        st.sshHosts = [];
        MH.save();
      } else {
        input.value = homeText.draft;
      }
    }
    renderAll({ deferCatalogs: true });
    if (!local && Array.isArray(st.sshHosts) && st.sshHosts.some(h => h && h._pendingCatalog)) {
      void hydratePendingSshHosts();
    }
    emitTargetChanged();
    grow();
    if (thread && !local) {
      browserControls.set(opts.sessionId, browserControl);
    }
    const onUploadShortcut = (e) => {
      if (local || composerDestroyed || !el.isConnected || input.disabled || st.sending) return;
      if (!e || e.isComposing || e.keyCode === 229 || e.altKey || e.shiftKey) return;
      const mod = MH.isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
      if (!mod) return;
      const k = String(e.key || '').toLowerCase();
      const code = String(e.code || '').toLowerCase();
      if (k !== 'u' && code !== 'keyu') return;
      if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
        if (document.querySelector('.modal-back:not(.is-leaving):not(.is-out), .modal-layer:not([hidden]), .modal:not([hidden]):not(.is-leaving), .palette-layer:not(.is-leaving):not(.is-out), .imga-overlay')) return;
        const active = document.activeElement;
        if (active && active !== document.body && !el.contains(active)) {
          if (active.closest && active.closest('.cmp')) return;
          const tag = String(active.tagName || '').toUpperCase();
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable === true) return;
        }
        const firstVisibleCmp = Array.from(document.querySelectorAll('.cmp')).find((n) => n && n.isConnected && n.offsetParent !== null);
        if (firstVisibleCmp && firstVisibleCmp !== el && !(active && el.contains(active))) return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (addMenu._active) addMenu._active.close(false);
      fileInput.click();
    };
    const refreshVisibleCatalogs = () => { if (el.isConnected && document.visibilityState !== 'hidden') warmComposerCatalogs(); };
    const initialWarmTimer = local ? null : setTimeout(() => { if (el.isConnected && !composerDestroyed) warmComposerCatalogs(); }, 180);
    const initialPrewarmTimer = (thread && !local) ? setTimeout(() => { if (el.isConnected && !composerDestroyed) maybePrewarmAntigravity(false); }, 420) : null;
    const catalogTimer = local ? null : setInterval(refreshVisibleCatalogs, 65000);
    window.addEventListener('focus', refreshVisibleCatalogs);
    document.addEventListener('keydown', onUploadShortcut, true);
    if (!local) {
      window.addEventListener('pagehide', onPageHideFlush);
      document.addEventListener('visibilitychange', onVisibilityFlush);
    }
    if (st.recallRecovery?.state === 'unknown') setError('撤回回执尚未恢复，当前输入已保留', { recall: true });
    if (!local && !thread && st.project) M.loadGit(st.project);
    if (!thread && !local && cs.prompt) { const pid = cs.prompt; delete cs.prompt; MH.save(); setTimeout(() => applyPrompt(M.prompt(pid), false), 0); }

    return {
      el,
      focus: () => { if (document.activeElement === input) return; input.focus(); const n = input.value.length; input.setSelectionRange(n, n); },
      refresh: renderAll,
      setText,
      restoreDraft,
      restoreFollowup(message, text) {
        if (st.sending || hasComposerContent(st, input.value)) {
          MH.toast('请先处理输入框中的内容，当前草稿已保留');
          return;
        }
        if (message.memberId) {
          setMember(message.memberId, true);
          if (st.groupAll || curMember()?.id !== message.memberId) {
            MH.toast('无法选中原收件人，请核对团队成员');
            return;
          }
        }
        restoreDraft(text, message.attachments || [], { literalBody: message.steerLiteralBody === true || message.literalBody === true });
        MH.toast('已放回输入框。请先核对上方回复，避免重复执行');
      },
      applyPrompt: (id) => applyPrompt(M.prompt(id), false),
      setTarget,
      state: st,
      destroy() {
        composerDestroyed = true;
        extGen++;
        if (extAbort) { try { extAbort.abort(); } catch (_) {} extAbort = null; }
        if (isComposing) {
          isComposing = false;
          if (typeof MH.setComposing === 'function') MH.setComposing(false);
        }
        if (browserControls.get(opts.sessionId) === browserControl) browserControls.delete(opts.sessionId);
        clearTimeout(initialWarmTimer);
        clearTimeout(initialPrewarmTimer);
        clearInterval(catalogTimer);
        for (const record of extRecords.values()) if (typeof clearTimeout === 'function') clearTimeout(record.expiryTimer);
        extRecords = new Map();
        window.removeEventListener('focus', refreshVisibleCatalogs);
        window.removeEventListener('dragend', resetDropState);
        window.removeEventListener('blur', resetDropState);
        document.removeEventListener('keydown', onDropEsc, true);
        document.removeEventListener('keydown', onUploadShortcut, true);
        if (dropScope) {
          dropScope.removeEventListener('dragenter', onScopeDragEnter);
          dropScope.removeEventListener('dragover', onScopeDragOver);
          dropScope.removeEventListener('dragleave', onScopeDragLeave);
          dropScope.removeEventListener('drop', onScopeDrop);
          dropScope.classList.remove('is-file-drop');
        }
        if (usePaneOverlay) {
          document.removeEventListener('dragover', onDocStrayDragOver);
          document.removeEventListener('drop', onDocStrayDrop);
        }
        if (dropOverlay) { dropOverlay.remove(); dropOverlay = null; }
        if (!local) {
          window.removeEventListener('pagehide', onPageHideFlush);
          document.removeEventListener('visibilitychange', onVisibilityFlush);
        }
        if (addMenu._active) addMenu._active.close(false);
        attachmentPreviews.destroy();
        offs.forEach((f) => f());
        if (contextMeter) contextMeter.destroy();
        if (voiceInput) voiceInput.destroy();
        if (fitRo) fitRo.disconnect();
        cancelAnimationFrame(fitRaf);
        if (growRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(growRaf);
        clearTimeout(draftTimer);
        clearTimeout(fileTimer);
        clearTimeout(activityTimer);
        closeMention();
        // 离开前保留尚未还原的暂存草稿，并立即保存当前草稿
        if (st._stashedDraftBeforeRecovery) {
          retainStashedDraft(st._stashedDraftBeforeRecovery);
          st._stashedDraftBeforeRecovery = null;
        }
        const draft = rememberDraft();
        if (!local && thread && getSession()) persistDraft(opts.sessionId, draft);
        el.remove();
      }
    };
  }

  MH.composer = { create, ROLE_NAMES, browserControl: sid => browserControls.get(sid)?.() };
})();
