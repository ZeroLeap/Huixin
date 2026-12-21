'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '../v05/js', file), 'utf8');

test('Audit #6: Pi model with undeclared input capability is allowed to attempt image send (single & team) and preserves draft + attachments on rejection', async () => {
  const composerSrc = read('composer.js');
  const submitCode = composerSrc.slice(composerSrc.indexOf('    async function submit(sendOptions)'), composerSrc.indexOf('    /* ---------- 事件 ---------- */'));
  const imgCode = composerSrc.slice(composerSrc.indexOf('  function imageInputState('), composerSrc.indexOf('  function modelName('))
    + composerSrc.slice(composerSrc.indexOf('  function imageProblem('), composerSrc.indexOf('  /** 团队步骤按并行小组分段'));

  const source = {
    id: 'src-new',
    enabled: true,
    revision: 3,
    models: [{ id: 'brand-new-model', name: 'Brand New Model' }], // no input array declared!
  };
  const team = {
    id: 'team-mixed',
    name: 'Mixed Team',
    steps: [
      { engine: 'codex', role: 'Planner', executionMode: 'project' },
      { engine: 'pi', role: 'Reviewer', model: 'brand-new-model', sourceConnectionId: 'src-new', sourceConnectionRevision: 3, executionMode: 'project' },
    ],
  };

  const makeEnv = (target, rejectSend = false) => {
    const sends = [], workflows = [], errors = [];
    const imgFile = { key: 'img-1', id: 'a_0123456789abcdef', name: 'diagram.png', kind: 'image', status: 'ready' };
    const st = {
      target,
      model: target.kind === 'agent' ? 'brand-new-model' : null,
      sourceConnectionId: target.kind === 'agent' ? 'src-new' : null,
      sourceConnectionRevision: target.kind === 'agent' ? 3 : null,
      effort: null,
      mode: 'project',
      project: 'D:/synthetic',
      files: [imgFile],
      refs: [],
      skillNames: [],
      mcpServerNames: [],
    };
    const input = { value: 'Inspect attached screenshot' };
    const session = { id: 'sess-1', engine: 'pi', project: 'D:/synthetic', executionMode: 'project', sourceConnectionId: 'src-new', sourceConnectionRevision: 3, model: 'brand-new-model' };
    const noop = () => {};
    const M = {
      connection: () => ({ capabilities: { image: true } }),
      modelSource: (id) => (id === 'src-new' ? source : null),
      modelInfo: () => null,
      teams: () => [team],
      loadModelSources: async () => [source],
      checkedExecutionMode: (_e, m) => m || 'project',
      normalizeExecutionMode: (_e, m) => m || 'project',
      piBindingLocked: () => false,
      capabilities: () => ({}),
      agents: () => [{ id: 'pi', state: 'ok' }, { id: 'codex', state: 'ok' }],
      session: () => session,
      beginSubmissionPreview: () => 'prev-1',
      failSubmissionPreview: noop,
      send: async (sid, body) => {
        sends.push({ sid, body });
        if (rejectSend) throw Object.assign(new Error('Upstream rejected image payload'), { status: 400 });
        return { id: 'task-1' };
      },
      createWorkflow: async (body) => {
        workflows.push(body);
        return { id: 'wf-1' };
      },
    };
    const MH = {
      model: M,
      engineName: String,
      toast: noop,
      go: noop,
      _teams: { teamSourceProblem: () => '', effectiveSpaceStep: (s) => s, spaceMember: () => true },
    };
    const env = {
      window: { MH },
      MH,
      M,
      st,
      input,
      AbortController,
      clearTimeout,
      setTimeout,
      thread: true,
      local: false,
      opts: { sessionId: 'sess-1' },
      el: { isConnected: true },
      getSession: () => session,
      parseBasicCommand: () => null,
      steerable: () => false,
      curMember: () => null,
      spaceOf: () => null,
      teamById: (id) => (id === team.id ? team : null),
      isImageAttachment: (f) => f && f.kind === 'image',
      submissionContextKey: () => 'ctx-1',
      setError: (m) => { if (m) errors.push(m); },
      closeMention: noop,
      renderAll: noop,
      renderFiles: noop,
      renderBar: noop,
      grow: noop,
      saveDraft: noop,
      rememberDraft: () => ({ text: input.value }),
      persistDraft: noop,
      threadChoices: new Map(),
      failedSubmissions: new Map(),
      pendingRecalls: new Map(),
      draftTimer: null,
      draftOwner: {},
      retainFailedSubmission: noop,
    };
    vm.runInNewContext(imgCode + '\n' + submitCode + '\nthis.submit = submit;', env);
    return { env, st, input, sends, workflows, errors };
  };

  // 1. Single Pi unknown model sends image request to backend
  const singleOk = makeEnv({ kind: 'agent', id: 'pi' }, false);
  assert.equal(await singleOk.env.submit(), true);
  assert.equal(singleOk.sends.length, 1);
  assert.deepEqual(Array.from(singleOk.sends[0].body.attachments), ['a_0123456789abcdef']);

  // 2. Team with an unknown Pi member is NOT blocked pre-request
  const teamOk = makeEnv({ kind: 'team', id: 'team-mixed' }, false);
  assert.equal(await teamOk.env.submit(), true);
  assert.equal(teamOk.workflows.length, 1);
  assert.deepEqual(Array.from(teamOk.workflows[0].attachments), ['a_0123456789abcdef']);

  // 3. When backend rejects image attempt, original text and image attachment are preserved in draft
  const singleFail = makeEnv({ kind: 'agent', id: 'pi' }, true);
  assert.equal(await singleFail.env.submit(), false);
  assert.equal(singleFail.input.value, 'Inspect attached screenshot');
  assert.equal(singleFail.st.files.length, 1);
  assert.equal(singleFail.st.files[0].id, 'a_0123456789abcdef');
});

test('Audit #8: Model source editor lets explicit endpoint text-only declaration override name-based vision guess while preserving explicit user overrides', async () => {
  const src = read('view-model-sources.js');
  let postedBody = null;
  let discoverModels = [];

  function makeElement(tag = 'div') {
    return {
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
      hidden: false,
      disabled: false,
      innerHTML: '',
      textContent: '',
      dataset: {},
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = v; },
      focus() {},
      scrollIntoView() {},
      addEventListener(type, fn) { (this._listeners ||= {})[type] = fn; },
      removeEventListener() {},
      querySelector(sel) { return this._map?.[sel] || null; },
      querySelectorAll(sel) { return this._all?.[sel] || []; },
    };
  }

  const fields = {
    '[data-ms-editor]': makeElement('form'),
    '#ms-credential': makeElement('input'),
    '[data-ms-error]': makeElement('p'),
    '[data-ms-feedback]': makeElement('p'),
    '[data-ms="refresh"]': makeElement('button'),
    '[data-ms="new"]': makeElement('button'),
    '[data-ms-list]': makeElement('div'),
    '[data-ms-catalog]': makeElement('div'),
    '[data-ms-selection-count]': makeElement('span'),
    '[data-ms-catalog-count]': makeElement('span'),
    '[data-ms-catalog-list]': makeElement('div'),
    '#ms-catalog-search': makeElement('input'),
    '[data-ms-discovery-note]': makeElement('p'),
    '#ms-clear-credential': makeElement('input'),
    '#ms-name': makeElement('input'),
    '#ms-kind': makeElement('select'),
    '#ms-api': makeElement('select'),
    '#ms-baseUrl': makeElement('input'),
    '#ms-topology': makeElement('select'),
    '[data-ms-models]': makeElement('div'),
    '[data-ms-title]': makeElement('h2'),
  };
  const root = makeElement('section');
  root._map = fields;
  root._all = { 'button, input, select': Object.values(fields), '.ms-model-row': [], '[data-ms-catalog-model]': [] };

  const legacySource = {
    id: 'src_1',
    name: 'Legacy Source',
    kind: 'openai-compatible',
    api: 'openai-completions',
    baseUrl: 'https://api.example.com/v1',
    executionTopology: 'direct',
    revision: 2,
    models: [
      { id: 'gpt-5-legacy', name: 'GPT-5 Legacy' }, // missing input -> name guess would say vision
      { id: 'gpt-5-user-vision', name: 'GPT-5 Explicit Vision', input: ['text', 'image'] }, // explicit user config
    ],
  };

  const MH = {
    esc: String,
    icon: () => '',
    emit: () => {},
    model: { settings: {} },
    api: {
      get: async () => ({ sources: [legacySource] }),
      post: async (url, body) => {
        if (url === '/api/model-sources/discover') return { catalogOnly: true, models: discoverModels };
        if (url === '/api/model-sources') { postedBody = JSON.parse(JSON.stringify(body)); return { source: { id: 'src_1' } }; }
        throw new Error('unexpected url ' + url);
      },
    },
  };
  const ctx = vm.createContext({ window: { MH }, URL, AbortController });
  vm.runInContext(src, ctx);
  MH.modelSourcesSettings.mount(root);
  await new Promise(r => setImmediate(r));

  // Open legacySource in editor
  root._listeners.click({ target: { closest: () => ({ dataset: { ms: 'edit', sourceId: 'src_1' } }) } });
  // Endpoint explicitly declares both models are text-only:
  discoverModels = [
    { id: 'gpt-5-legacy', name: 'GPT-5 Legacy', input: ['text'] },
    { id: 'gpt-5-user-vision', name: 'GPT-5 Explicit Vision', input: ['text'] },
  ];
  await root._listeners.click({ target: { closest: () => ({ dataset: { ms: 'discover' } }) } });
  await fields['[data-ms-editor]']._listeners.submit({ preventDefault() {} });

  assert.ok(postedBody, 'saved source payload submitted');
  const savedLegacy = postedBody.models.find(m => m.id === 'gpt-5-legacy');
  const savedExplicit = postedBody.models.find(m => m.id === 'gpt-5-user-vision');
  assert.deepEqual(savedLegacy.input, ['text'], 'endpoint explicit text-only overrides name-based vision guess');
  assert.deepEqual(savedExplicit.input, ['text', 'image'], 'explicit saved user override is preserved');

  // Two-save flow: newly discovered name-only model (no endpoint input, user did not toggle checkbox)
  // Save #1 must NOT persist inferred ['text', 'image']; reopen + endpoint ['text'] Save #2 persists ['text']!
  const storedSources = [];
  MH.api.get = async () => ({ sources: storedSources });
  MH.api.post = async (url, body) => {
    if (url === '/api/model-sources/discover') return { catalogOnly: true, models: discoverModels };
    if (url === '/api/model-sources') {
      postedBody = JSON.parse(JSON.stringify(body));
      const rec = { ...postedBody, id: postedBody.id || 'src_new', revision: (storedSources[0]?.revision || 0) + 1 };
      storedSources.splice(0, storedSources.length, rec);
      return { source: rec };
    }
    throw new Error('unexpected url ' + url);
  };
  root._listeners.click({ target: { closest: () => ({ dataset: { ms: 'new' } }) } });
  fields['#ms-name'].value = 'Fresh Source';
  fields['#ms-kind'].value = 'openai-compatible';
  fields['#ms-api'].value = 'openai-completions';
  fields['#ms-baseUrl'].value = 'https://api.example.com/v1';
  fields['#ms-topology'].value = 'direct';
  discoverModels = [{ id: 'gpt-5.4-preview', name: 'GPT-5.4 Preview' }];
  await root._listeners.click({ target: { closest: () => ({ dataset: { ms: 'discover' } }) } });
  // User selects model checkbox ONLY (never touches image checkbox)
  await root._listeners.change({ target: { dataset: { msCatalogModel: 'gpt-5.4-preview' }, checked: true } });
  await fields['[data-ms-editor]']._listeners.submit({ preventDefault() {} });
  assert.equal(Object.hasOwn(postedBody.models[0], 'input'), false, 'Save #1 must not bake name guess into persisted input');

  // Reopen saved source, endpoint now explicitly declares input: ['text'], Save #2 must persist ['text']!
  await new Promise(r => setImmediate(r));
  root._listeners.click({ target: { closest: () => ({ dataset: { ms: 'edit', sourceId: 'src_new' } }) } });
  discoverModels = [{ id: 'gpt-5.4-preview', name: 'GPT-5.4 Preview', input: ['text'] }];
  await root._listeners.click({ target: { closest: () => ({ dataset: { ms: 'discover' } }) } });
  await fields['[data-ms-editor]']._listeners.submit({ preventDefault() {} });
  assert.deepEqual(postedBody.models[0].input, ['text'], 'Save #2 adopts endpoint text-only instead of sticky name guess');
});

test('Audit #9 & #13: /switch-execution installs local timeout, rejects truncated 200 JSON, and reconciles authoritative session binding', async () => {
  const apiSrc = read('api.js');
  const modelSrc = read('model.js');
  let scheduledTimeoutMs = null;
  let fetchResponder = null;

  const MH = { state: {}, on: () => () => {}, emit: () => {} };
  const windowObj = { MH };
  const ctx = vm.createContext({
    window: windowObj,
    AbortController,
    URL,
    encodeURIComponent,
    setTimeout: (fn, ms) => { scheduledTimeoutMs = ms; return setTimeout(fn, ms); },
    clearTimeout,
    fetch: (url, init) => fetchResponder(url, init),
  });
  vm.runInContext(apiSrc, ctx);

  // 1. Verify /switch-execution installs a bounded local timeout timer and throws LOCAL_RECEIPT_UNKNOWN on truncated HTTP 200 JSON
  fetchResponder = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => { throw new SyntaxError('Unexpected end of JSON input'); },
  });
  await assert.rejects(
    MH.api.post('/api/sessions/s_1/switch-execution', { engine: 'pi', model: 'm2', sourceConnectionId: 'src1' }),
    (err) => {
      assert.equal(err.code, 'LOCAL_RECEIPT_UNKNOWN');
      assert.equal(err.status, 0);
      return true;
    },
  );
  assert.equal(scheduledTimeoutMs, 60000, 'bounded local request timer installed for /switch-execution');

  // 2. Verify M.switchExecutionBinding validates target model/source/revision, bounds reconcile GETs,
  //    never falsely claims reconciled when both GETs fail, and M.rebindPiSource validates receipts too!
  const upserted = [];
  const fnSlice = modelSrc.slice(modelSrc.indexOf('  function isValidRebindReceipt('), modelSrc.indexOf('  M.reconcileDelivery ='));
  const modelEnv = {
    MH,
    M: {},
    Date,
    api: {
      post: async () => ({ session: { id: 's_1', engine: 'pi', model: 'wrong-model', sourceConnectionId: 'src1', sourceConnectionRevision: 1 } }),
      get: async () => ({ session: { id: 's_1', engine: 'pi', model: 'authoritative-model', sourceConnectionId: 'src1', sourceConnectionRevision: 2 } }),
    },
    enc: encodeURIComponent,
    touch: () => {},
    upsertSession: (s) => upserted.push(s),
    emit: () => {},
  };
  vm.runInNewContext(fnSlice, modelEnv);
  await assert.rejects(
    modelEnv.M.switchExecutionBinding('s_1', { engine: 'pi', model: 'target-model', sourceConnectionId: 'src1', sourceConnectionRevision: 2 }),
    (err) => {
      assert.equal(err.code, 'SWITCH_RECEIPT_INVALID');
      assert.equal(err.reconciled, true);
      assert.match(err.message, /已重新读取/);
      return true;
    },
  );
  assert.equal(upserted.length, 1);
  assert.equal(upserted[0].model, 'authoritative-model');

  // When BOTH status GET and session GET hang/fail, reconcile terminates within bounded timeout and does NOT claim reconciled!
  const hungEnv = {
    MH,
    M: {},
    Date,
    api: MH.api,
    enc: encodeURIComponent,
    touch: () => {},
    upsertSession: (s) => upserted.push(s),
    emit: () => {},
  };
  vm.runInNewContext(fnSlice, hungEnv);
  fetchResponder = () => new Promise(() => {}); // hangs forever on POST AND on both fallback GETs!
  const tStart = Date.now();
  await assert.rejects(
    hungEnv.M.switchExecutionBinding('s_1', { engine: 'pi', model: 'm2', sourceConnectionId: 'src1' }, { timeoutMs: 30, reconcileTimeoutMs: 60 }),
    (err) => {
      assert.equal(err.code, 'LOCAL_REQUEST_TIMEOUT');
      assert.equal(err.reconciled, false);
      return true;
    },
  );
  assert.ok(Date.now() - tStart < 1000, 'bounded timeout covers POST + both reconcile GETs without hanging forever');

  // When receipt is invalid and BOTH reconcile GETs fail, message must NOT claim "已重新读取"
  modelEnv.api.get = async () => { throw new Error('network down'); };
  await assert.rejects(
    modelEnv.M.switchExecutionBinding('s_1', { engine: 'pi', model: 'target-model', sourceConnectionId: 'src1', sourceConnectionRevision: 2 }),
    (err) => {
      assert.equal(err.code, 'SWITCH_RECEIPT_INVALID');
      assert.equal(err.reconciled, false);
      assert.doesNotMatch(err.message, /已重新读取/);
      return true;
    },
  );

  // M.rebindPiSource rejects empty {} and wrong session ID without upserting wrong session!
  const upsertedBefore = upserted.length;
  modelEnv.api.post = async () => ({});
  await assert.rejects(modelEnv.M.rebindPiSource('s_1'), { code: 'REBIND_RECEIPT_INVALID' });
  modelEnv.api.post = async () => ({ changed: true, session: { id: 's_OTHER', engine: 'pi', sourceConnectionRevision: 9 } });
  await assert.rejects(modelEnv.M.rebindPiSource('s_1'), { code: 'REBIND_RECEIPT_INVALID' });
  assert.equal(upserted.length, upsertedBefore, 'wrong session ID must never be upserted');

  // Audit #7 UI: relayHtml displays omitted historical image filenames
  const agentViewSrc = read('agent-view.js');
  const relayHtmlCode = agentViewSrc.slice(agentViewSrc.indexOf('  function relayHtml('), agentViewSrc.indexOf('  /** 团队步骤按并行小组归组'));
  const avEnv = {
    MH: { tile: () => '', icon: () => '', engineName: String },
    esc: String,
  };
  vm.runInNewContext(relayHtmlCode + '\nthis.relayHtml = relayHtml;', avEnv);
  const renderedRelay = avEnv.relayHtml('grok', 'codex', { messageCount: 2, truncated: true, omittedImages: [{ name: 'g1_1.png' }] });
  assert.match(renderedRelay, /未附带较早图片（1 张）：g1_1\.png/);
});

test('Audit #15: Pressing send for B while A awaits receipt freezes B so subsequent unconfirmed edit C stays in draft (sends A, B — never C)', async () => {
  const composerSrc = read('composer.js');
  const submitCode = composerSrc.slice(composerSrc.indexOf('    async function submit(sendOptions)'), composerSrc.indexOf('    /* ---------- 事件 ---------- */'));

  const sentPayloads = [];
  let releaseA = null;
  const session = { id: 'sess-freeze', title: 'Freeze Test', engine: 'codex', project: 'D:/synthetic', executionMode: 'project' };
  const st = {
    target: { kind: 'agent', id: 'codex' },
    model: 'gpt-5',
    effort: null,
    mode: 'project',
    project: 'D:/synthetic',
    files: [],
    refs: [],
    skillNames: [],
    mcpServerNames: [],
  };
  const input = { value: 'Message A' };
  const noop = () => {};
  const M = {
    checkedExecutionMode: (_e, m) => m,
    normalizeExecutionMode: (_e, m) => m,
    agents: () => [{ id: 'codex', state: 'ok' }],
    modelCatalog: () => ({ status: 'ready', models: [{ id: 'gpt-5', supportedEfforts: [] }] }),
    session: () => session,
    beginSubmissionPreview: () => 'prev',
    failSubmissionPreview: noop,
    send: (_sid, body) => {
      sentPayloads.push(body.text);
      if (body.text === 'Message A') {
        return new Promise((resolve) => { releaseA = () => resolve({ id: 'task-a' }); });
      }
      return Promise.resolve({ id: 'task-b' });
    },
  };
  const env = {
    MH: { engineName: String, toast: noop, go: noop },
    M,
    st,
    input,
    AbortController,
    clearTimeout,
    setTimeout,
    thread: true,
    local: false,
    opts: { sessionId: session.id },
    el: { isConnected: true },
    getSession: () => session,
    parseBasicCommand: () => null,
    steerable: () => false,
    curMember: () => null,
    spaceOf: () => null,
    teamById: () => null,
    isImageAttachment: () => false,
    submissionContextKey: () => 'ctx-freeze',
    setError: noop,
    closeMention: noop,
    renderAll: noop,
    renderFiles: noop,
    renderBar: noop,
    grow: noop,
    saveDraft: noop,
    rememberDraft: () => ({ text: input.value }),
    persistDraft: noop,
    threadChoices: new Map(),
    failedSubmissions: new Map(),
    pendingRecalls: new Map(),
    draftTimer: null,
    draftOwner: {},
    retainFailedSubmission: noop,
  };
  vm.runInNewContext(submitCode + '\nthis.submit = submit;', env);

  // 1. Send A (stays in flight awaiting receipt)
  const promiseA = env.submit();
  await new Promise(r => setImmediate(r));
  assert.equal(typeof releaseA, 'function');
  assert.equal(input.value, '');

  // 2. Type B and press Send shortcut while A is still awaiting receipt
  input.value = 'Message B';
  const promiseB = env.submit();
  assert.equal(input.value, '', 'pressing send for B freezes B and clears input for subsequent draft');

  // 3. Edit input box to unconfirmed draft C (without pressing send!)
  input.value = 'Unconfirmed Draft C';

  // 4. Release A -> B sends automatically; C remains untouched in draft!
  releaseA();
  await Promise.all([promiseA, promiseB]);

  assert.deepEqual(sentPayloads, ['Message A', 'Message B']);
  assert.equal(input.value, 'Unconfirmed Draft C');

  // 5. Audit #15 unmount case: A awaits receipt, user submits B WITH IMAGE, then switches away (el.isConnected = false) BEFORE A settles!
  //    B MUST still submit to original session with its image (never dropped)!
  const sentFull = [];
  let releaseA2 = null;
  let rejectA2 = null;
  env.el.isConnected = true;
  env.localDrafts = new Map();
  const retainedFailures = [];
  env.retainFailedSubmission = (sub, err) => retainedFailures.push({ sub, err });
  env.M.send = (sid, body) => {
    sentFull.push({ sid, text: body.text, attachments: Array.from(body.attachments || []) });
    if (body.text === 'A2') return new Promise((res, rej) => { releaseA2 = () => res({ id: 't-a2' }); rejectA2 = rej; });
    return Promise.resolve({ id: 't-b2' });
  };
  env.isImageAttachment = (f) => f && f.kind === 'image';
  env.imageProblem = () => '';
  input.value = 'A2';
  const pA2 = env.submit();
  await new Promise(r => setImmediate(r));
  input.value = 'B2 with image';
  st.files = [{ key: 'img-b2', id: 'a_b2', name: 'b2.png', kind: 'image', status: 'ready' }];
  const pB2 = env.submit();
  // User switches to another conversation BEFORE A2's receipt arrives!
  env.el.isConnected = false;
  releaseA2();
  await Promise.all([pA2, pB2]);
  assert.deepEqual(sentFull, [
    { sid: 'sess-freeze', text: 'A2', attachments: [] },
    { sid: 'sess-freeze', text: 'B2 with image', attachments: ['a_b2'] },
  ], 'switching conversation while A awaits receipt must still deliver frozen B + image to original session');

  // 6. And if A3 fails while user has switched away, B3 + its image are preserved in recovery & localDrafts (NEVER dropped!)
  env.el.isConnected = true;
  input.value = 'A2';
  const pA3 = env.submit();
  await new Promise(r => setImmediate(r));
  input.value = 'B3 unsent with image';
  st.files = [{ key: 'img-b3', id: 'a_b3', name: 'b3.png', kind: 'image', status: 'ready' }];
  const pB3 = env.submit();
  env.el.isConnected = false;
  rejectA2(new Error('A3 network failed'));
  await Promise.all([pA3, pB3]);
  const b3Retained = retainedFailures.find(x => x.sub.rawText === 'B3 unsent with image');
  assert.ok(b3Retained, 'B3 retained in recovery records after unmount + A failure');
  assert.equal(b3Retained.sub.files[0].id, 'a_b3');
  assert.equal(env.localDrafts.get('sess-freeze')?.text || '', '', 'unmounted failed B3 stays isolated in recovery records without polluting unsubmitted localDrafts');
});

test('Audit #15 (Round 2): Multiple failed/unsent submissions (A, B+attachment+ref, D, draft C) preserve distinct recovery entries without overwriting, and home-page queued team/space submissions freeze team config and origin space', async () => {
  const src = read('composer.js');
  const retainCode = src.slice(src.indexOf('    function retainFailedSubmission('), src.indexOf('    function showFailedSubmission('));
  const submitCode = src.slice(src.indexOf('    async function submit('), src.indexOf('    /* ---------- 事件 ---------- */'));
  const spaceAllowsCode = src.slice(src.indexOf('    function spaceAllows('), src.indexOf('    function applyMember('));

  // Part 1: A succeeds, B (with attachment + ref) explicitly fails, D unsent, C in draft, after switching away!
  // Neither failedSubmissions nor localDrafts may drop B or overwrite B with D.
  const noop = () => {};
  const failedSubmissions = new Map();
  const localDrafts = new Map();
  const input = { value: 'A_msg' };
  const st = {
    sending: false, permissionUpdating: false, files: [], refs: [], skillNames: [], mcpServerNames: [],
    target: { kind: 'agent', id: 'codex' }, project: 'D:/proj', memberId: null, model: 'm1',
    sourceConnectionId: null, sourceConnectionRevision: null, effort: null, mode: 'project',
    collaborationMode: null, draftSession: null, submitStage: '', submissionAbort: null,
    receiptSessionId: null, submissionCapture: null,
  };
  let releaseA, rejectB;
  const dispatched = [];
  const env = {
    MH: {
      uid: (() => { let n = 0; return (p) => `${p}_${++n}`; })(),
      emit: noop, toast: noop, go: noop, save: noop, engineName: String,
    },
    M: {
      session: (id) => (id === 's_multi' ? { id: 's_multi', engine: 'codex', project: 'D:/proj' } : null),
      submissionInFlight: () => false,
      nativeHistoryReadOnly: () => false,
      agents: () => [{ id: 'codex', name: 'Codex', state: 'ready' }],
      checkedExecutionMode: (_e, m) => m,
      modelCatalog: () => null,
      lastAgent: () => null,
      send: (sid, body) => {
        dispatched.push({ sid, text: body.text });
        if (body.text === 'A_msg') return new Promise((res) => { releaseA = () => res({ id: 't_a' }); });
        if (body.text === 'B_fail') return new Promise((_res, rej) => { rejectB = () => rej(new Error('B rejected')); });
        return Promise.resolve({ id: 't_other' });
      },
      beginSubmissionPreview: () => 'prev',
      failSubmissionPreview: noop,
    },
    SP: null,
    el: { isConnected: true },
    thread: true,
    opts: { sessionId: 's_multi', local: null },
    st,
    input,
    getSession: () => ({ id: 's_multi', engine: 'codex', project: 'D:/proj' }),
    steerable: () => false,
    spaceOf: () => null,
    curMember: () => null,
    spaceAllows: () => true,
    isImageAttachment: (f) => f && f.kind === 'image',
    imageProblem: () => '',
    submissionContextKey: () => 'view:s_multi',
    rememberDraft: () => {
      const d = { text: input.value, files: st.files.slice(), refs: st.refs.slice(), owner: env.draftOwner };
      localDrafts.set('s_multi', d);
      return d;
    },
    persistDraft: noop,
    saveDraft: () => env.rememberDraft(),
    grow: noop, setError: noop, closeMention: noop, renderAll: noop, renderBar: noop,
    threadChoices: new Map(),
    localDrafts,
    failedSubmissions,
    recoveryKey: 'rk_mount',
    pendingRecalls: new Map(),
    draftTimer: null,
    draftOwner: {},
    showFailedSubmission: noop,
  };
  vm.runInNewContext(retainCode + '\n' + submitCode + '\nthis.submit = submit;', env);

  const pA = env.submit();
  await new Promise(r => setImmediate(r));
  input.value = 'B_fail';
  st.files = [{ key: 'f_b', id: 'a_b', name: 'b.png', kind: 'image', status: 'ready' }];
  st.refs = [{ id: 'r_b', name: 'ref.png', kind: 'image' }];
  const pB = env.submit();
  input.value = 'D_pending';
  const pD = env.submit();
  input.value = 'C_draft';
  env.rememberDraft();
  // User switches away before A settles
  env.el.isConnected = false;

  releaseA();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(typeof rejectB, 'function', 'B should have been dispatched after A succeeded');
  rejectB();
  await Promise.all([pA, pB, pD]);

  assert.deepEqual(dispatched, [
    { sid: 's_multi', text: 'A_msg' },
    { sid: 's_multi', text: 'B_fail' },
  ], 'only A and B were dispatched; D remained unsent after B failed');
  const recoveredValues = [...failedSubmissions.values()];
  const recB = recoveredValues.find(e => e.submitted.rawText === 'B_fail');
  const recD = recoveredValues.find(e => e.submitted.rawText === 'D_pending');
  assert.ok(recB, 'B must remain in failedSubmissions without being overwritten by D');
  assert.equal(recB.submitted.files[0].id, 'a_b');
  assert.equal(recB.submitted.refs[0].id, 'r_b');
  assert.equal(recB.submitted.sessionId, 's_multi');
  assert.ok(recD, 'D must also be in failedSubmissions as its own entry');
  const cachedDraft = localDrafts.get('s_multi');
  assert.equal(cachedDraft.text, 'C_draft', 'unsubmitted draft C must stay clean without mixing failed B or paused D');
  assert.equal(cachedDraft.files.length, 0, 'B attachments must stay exclusively on B recovery record, never leaked into draft C');
  assert.equal(cachedDraft.refs.length, 0, 'B refs must stay exclusively on B recovery record, never leaked into draft C');

  // Part 2: Home-page queued team submission freezes team config & origin space at keypress!
  const workflowsCreated = [];
  const sessionsCreated = [];
  let releaseHomeA;
  const space1 = { id: 'sp_1', name: 'Space 1 (allows Pi)', allowPi: true };
  const space2 = { id: 'sp_2', name: 'Space 2 (forbids Pi)', allowPi: false };
  let activeSpace = space1;
  const liveTeam = {
    id: 'team_1',
    name: 'Frozen Team',
    steps: [{ engine: 'codex', role: 'Dev', model: 'model-v1', executionMode: 'project', instruction: 'ORIG_INSTRUCTION' }],
  };
  const homeInput = { value: 'Home A' };
  const homeSt = {
    sending: false, permissionUpdating: false, files: [], refs: [], skillNames: [], mcpServerNames: [],
    target: { kind: 'team', id: 'team_1' }, project: 'D:/proj', memberId: null, model: null,
    sourceConnectionId: null, sourceConnectionRevision: null, effort: null, mode: 'project',
    collaborationMode: null, draftSession: null, submitStage: '', submissionAbort: null,
    receiptSessionId: null, submissionCapture: null,
  };
  const homeEnv = {
    MH: {
      uid: (() => { let n = 0; return (p) => `${p}_${++n}`; })(),
      emit: noop, toast: noop, go: noop, save: noop, engineName: String,
      _teams: {
        spaceMember: () => true,
        effectiveSpaceStep: (step) => ({ ...step }),
        teamSourceProblem: () => '',
      },
    },
    M: {
      session: () => null,
      submissionInFlight: () => false,
      nativeHistoryReadOnly: () => false,
      agents: () => [{ id: 'codex', name: 'Codex', state: 'ready' }, { id: 'pi', name: 'Pi', state: 'ready' }],
      checkedExecutionMode: (_e, m) => m,
      modelCatalog: () => null,
      modelSource: (id) => (id === 'src_pi' ? { id: 'src_pi', revision: 1, enabled: true, models: [{ id: 'pi-m1' }] } : null),
      piBindingLocked: () => false,
      capabilities: () => ({ mcp: true, skills: true }),
      normalizeExecutionMode: (_e, m) => m,
      loadModelSources: async () => {},
      lastAgent: () => null,
      createWorkflow: (payload) => {
        workflowsCreated.push(payload);
        if (payload.goal === 'Home A') return new Promise((res) => { releaseHomeA = () => res({ id: 'wf_a' }); });
        return Promise.resolve({ id: 'wf_b' });
      },
      send: (sid, body) => {
        sessionsCreated.push({ sid, body });
        return Promise.resolve({ id: 't_pi' });
      },
      beginSubmissionPreview: () => 'prev',
      failSubmissionPreview: noop,
    },
    SP: {
      member: () => null,
      engineInSpace: (sp, eng) => (eng === 'pi' ? sp.allowPi : true),
      modelAllowed: (sp, req) => (req.engine === 'pi' ? sp.allowPi : true),
      folderInSpace: () => true,
      byId: (id) => (id === 'sp_1' ? space1 : id === 'sp_2' ? space2 : null),
    },
    el: { isConnected: true },
    thread: false,
    opts: { local: null },
    st: homeSt,
    input: homeInput,
    getSession: () => null,
    steerable: () => false,
    spaceOf: () => activeSpace,
    curMember: () => null,
    teamById: () => liveTeam,
    ensureSession: async (o) => ({ id: `sess_${o.spaceId || 'personal'}_${sessionsCreated.length + workflowsCreated.length}`, spaceId: o.spaceId || null }),
    isImageAttachment: () => false,
    imageProblem: () => '',
    submissionContextKey: () => `home:${activeSpace?.id}:${homeSt.target.id}`,
    rememberDraft: () => ({ text: homeInput.value }),
    persistDraft: noop, saveDraft: noop, grow: noop, setError: (e) => { if (e) homeEnv._errors.push(e); },
    _errors: [],
    closeMention: noop, renderAll: noop, renderBar: noop,
    threadChoices: new Map(),
    localDrafts: new Map(),
    failedSubmissions: new Map(),
    recoveryKey: 'rk_home',
    pendingRecalls: new Map(),
    draftTimer: null,
    draftOwner: {},
    showFailedSubmission: noop,
  };
  vm.runInNewContext(spaceAllowsCode + '\n' + retainCode + '\n' + submitCode + '\nthis.submit = submit;', homeEnv);

  const pHomeA = homeEnv.submit();
  await new Promise(r => setImmediate(r));
  // Queue B as team submission while A awaits receipt
  homeInput.value = 'Home B Team';
  const pHomeB = homeEnv.submit();
  // Mutate team config AFTER B was pressed!
  liveTeam.steps[0].model = 'model-MUTATED';
  liveTeam.steps[0].instruction = 'MUTATED_INSTRUCTION';
  // Also queue C as Pi submission in Space 1 (which allows Pi), then switch to Space 2 (which forbids Pi)!
  homeSt.target = { kind: 'agent', id: 'pi' };
  homeSt.sourceConnectionId = 'src_pi';
  homeSt.sourceConnectionRevision = 1;
  homeSt.model = 'pi-m1';
  homeInput.value = 'Home C Pi in Space 1';
  const pHomeC = homeEnv.submit();
  activeSpace = space2;

  releaseHomeA();
  await Promise.all([pHomeA, pHomeB, pHomeC]);

  assert.equal(homeEnv._errors.length, 0, `unexpected errors: ${homeEnv._errors.join('; ')}`);
  const wfB = workflowsCreated.find(w => w.goal === 'Home B Team');
  assert.ok(wfB, 'Home B team workflow must be dispatched');
  assert.equal(wfB.steps[0].model, 'model-v1', 'B must use frozen team model at keypress, not mutated model');
  assert.match(wfB.steps[0].text, /ORIG_INSTRUCTION/, 'B must use frozen instruction, not mutated instruction');
  assert.equal(sessionsCreated.length, 1, 'C queued in Space 1 must NOT be falsely rejected after switching to Space 2');
  assert.match(sessionsCreated[0].sid, /^sess_sp_1_/, 'C must bind to origin Space 1');
});

test('Audit #13, #9 & #8 (Round 2): Strict receipt validation (rebind/Codex model/bare-ID GET), conditional switch cancel, and endpoint capability addition/retraction vs user override', async () => {
  // 1. #13 & #9 client receipt & conditional cancel checks in model.js
  const modelSrc = read('model.js');
  const fnSlice = modelSrc.slice(modelSrc.indexOf('  function isValidRebindReceipt('), modelSrc.indexOf('  M.reconcileDelivery ='));
  const postCalls = [];
  const upserted = [];
  const env = {
    MH: {
      ApiError: class ApiError extends Error {
        constructor(status, message, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
      },
    },
    M: {},
    Date,
    api: {
      post: async (url, body) => { postCalls.push({ url, body }); return env._nextPost(url, body); },
      get: async (url) => env._nextGet(url),
    },
    enc: encodeURIComponent,
    touch: () => {},
    upsertSession: (s) => upserted.push(s),
    emit: () => {},
    _nextPost: async () => ({}),
    _nextGet: async () => ({}),
  };
  vm.runInNewContext(fnSlice, env);

  // Rebind receipt containing only { changed: true, session: { id } } MUST be rejected and trigger reconcile
  env._nextPost = async () => ({ changed: true, session: { id: 's_1' } });
  env._nextGet = async () => ({ session: { id: 's_1' } }); // bare-ID GET must stay unverified!
  await assert.rejects(
    env.M.rebindPiSource('s_1'),
    (err) => {
      assert.equal(err.code, 'REBIND_RECEIPT_INVALID');
      assert.equal(err.reconciled, false, 'bare-ID GET must remain unverified');
      return true;
    },
  );
  assert.equal(upserted.length, 0);

  // Codex switch to model B receiving Codex model A MUST be rejected!
  env._nextPost = async () => ({ session: { id: 's_1', engine: 'codex', executionMode: 'project', model: 'model-A' } });
  env._nextGet = async () => ({ id: 's_1' }); // bare-ID GET stays unverified
  await assert.rejects(
    env.M.switchExecutionBinding('s_1', { engine: 'codex', model: 'model-B', executionMode: 'project' }),
    (err) => {
      assert.equal(err.code, 'SWITCH_RECEIPT_INVALID');
      assert.equal(err.reconciled, false);
      return true;
    },
  );

  // Complete valid Codex switch receipt succeeds
  env._nextPost = async () => ({ session: { id: 's_1', engine: 'codex', executionMode: 'project', model: 'model-B' } });
  const okSwitch = await env.M.switchExecutionBinding('s_1', { engine: 'codex', model: 'model-B', executionMode: 'project' });
  assert.equal(okSwitch.session.model, 'model-B');

  // Conditional cancel forwards clientRequestId/operationId
  env._nextPost = async () => ({ cancelled: false, stale: true, session: { id: 's_1', engine: 'codex', executionMode: 'project', model: 'model-B' } });
  await env.M.cancelSwitchExecution('s_1', { clientRequestId: 'sw-B' });
  assert.deepEqual(JSON.parse(JSON.stringify(postCalls.at(-1).body)), { clientRequestId: 'sw-B' });

  // 2. #8: Endpoint declares text+image -> Save #1 -> Reopen -> Endpoint retracts to text-only -> Save #2 ->
  //        Reopen -> Endpoint adds back text+image -> Save #3 -> User manual toggle OFF -> Save #4 -> Endpoint says text+image -> User override preserved!
  const vmsSrc = read('view-model-sources.js');
  const extract = (startMarker, endMarker) => vmsSrc.slice(vmsSrc.indexOf(startMarker), vmsSrc.indexOf(endMarker));
  const helperCode = extract('  const KINDS =', '  function render()') + '\n' + extract('  function modelInputFields(', '  function errorText(');
  const vmsEnv = { window: { MH: { esc: String, icon: () => '' } }, URL };
  vm.runInNewContext(helperCode + '\nthis.buildDraft = buildDraft; this.modelInputFields = modelInputFields; this.inferCatalogInput = inferCatalogInput;', vmsEnv);

  const values = { name: 'Src', kind: 'openai-compatible', api: 'openai-completions', baseUrl: 'https://example.invalid/v1', topology: 'unknown' };
  const simulateReopenAndDiscover = (savedModels, endpointModels, userToggle = null) => {
    const selectedModels = new Map();
    for (const model of savedModels) {
      const explicit = vmsEnv.modelInputFields(model);
      const savedOrigin = explicit.input ? (model.inputSource === 'endpoint' ? 'endpoint' : 'explicit') : 'legacy_inferred';
      selectedModels.set(model.id, {
        id: model.id,
        name: model.name || model.id,
        ...(explicit.input ? { ...explicit, inputOrigin: savedOrigin } : { ...vmsEnv.inferCatalogInput(model), inputOrigin: 'legacy_inferred' }),
      });
    }
    const catalog = endpointModels.map(m => {
      const explicit = vmsEnv.modelInputFields(m);
      return { id: m.id, name: m.name, ...(explicit.input ? { ...explicit, inputOrigin: 'endpoint' } : { ...vmsEnv.inferCatalogInput(m), inputOrigin: 'inferred' }) };
    });
    for (const model of catalog) {
      const saved = selectedModels.get(model.id);
      if (!saved || saved.inputOrigin === 'explicit') continue;
      if (model.inputOrigin === 'endpoint') {
        selectedModels.set(model.id, { ...saved, input: [...model.input], inputOrigin: 'endpoint' });
      }
    }
    if (userToggle) {
      const cur = selectedModels.get(userToggle.id);
      selectedModels.set(userToggle.id, { ...cur, input: userToggle.input, inputOrigin: 'explicit' });
    }
    return vmsEnv.buildDraft(values, [...selectedModels.values()]).models;
  };

  const plain = (v) => JSON.parse(JSON.stringify(v));
  // Save #1: Endpoint initially declares text+image; user selects model without toggling image override
  const save1 = plain(vmsEnv.buildDraft(values, [{ id: 'gpt-5-new', name: 'GPT-5 New', input: ['text', 'image'], inputOrigin: 'endpoint' }]).models);
  assert.deepEqual(save1[0].input, ['text', 'image']);
  assert.equal(save1[0].inputSource, 'endpoint');

  // Save #2: Reopen & endpoint retracts image -> text-only!
  const save2 = plain(simulateReopenAndDiscover(save1, [{ id: 'gpt-5-new', name: 'GPT-5 New', input: ['text'] }]));
  assert.deepEqual(save2[0].input, ['text'], 'endpoint retraction from text+image to text-only must update saved input');
  assert.equal(save2[0].inputSource, 'endpoint');

  // Save #3: Reopen & endpoint adds image back -> text+image!
  const save3 = plain(simulateReopenAndDiscover(save2, [{ id: 'gpt-5-new', name: 'GPT-5 New', input: ['text', 'image'] }]));
  assert.deepEqual(save3[0].input, ['text', 'image'], 'endpoint adding image support back must update saved input');
  assert.equal(save3[0].inputSource, 'endpoint');

  // Save #4: User explicitly toggles image OFF -> saved with inputSource='user' -> future endpoint text+image does NOT clobber!
  const save4 = plain(simulateReopenAndDiscover(save3, [{ id: 'gpt-5-new', name: 'GPT-5 New', input: ['text', 'image'] }], { id: 'gpt-5-new', input: ['text'] }));
  assert.deepEqual(save4[0].input, ['text']);
  assert.equal(save4[0].inputSource, 'user');
  const save5 = plain(simulateReopenAndDiscover(save4, [{ id: 'gpt-5-new', name: 'GPT-5 New', input: ['text', 'image'] }]));
  assert.deepEqual(save5[0].input, ['text'], 'true manual user override must survive later endpoint refresh');
  assert.equal(save5[0].inputSource, 'user');
});

test('Audit #15, #16, #13 & #8 (Round 4): Recovery restores D/B cleanly without mixing C or wrong attachments; same-text diff-image never clears prior recoveries; UI steer classifies 503 accepted/rejected/unknown accurately; rebind confirms targetRevision; legacy model offers explicit origin choice', async () => {
  // 1. #15 (Round 4): Restore D via showFailedSubmission -> manual submit sends ONLY D, clears ONLY D, restores unsubmitted C;
  // then restore B -> sends ONLY B + B's image + ref; sending same text with a 3rd image never clears prior distinct-image recoveries!
  const compSrc = read('composer.js');
  const retainAndShow = compSrc.slice(compSrc.indexOf('    function retainFailedSubmission('), compSrc.indexOf('    /* ---------- 来源设置改过之后'));
  const submitCode = compSrc.slice(compSrc.indexOf('    async function submit('), compSrc.indexOf('    /* ---------- 事件 ---------- */'));
  const failedSubmissions = new Map();
  const localDrafts = new Map();
  const input = { value: 'C_draft_only' };
  const st = {
    sending: false, permissionUpdating: false, files: [], refs: [], skillNames: [], mcpServerNames: [],
    target: { kind: 'agent', id: 'codex' }, project: 'D:/proj', memberId: null, model: 'm1',
    sourceConnectionId: null, sourceConnectionRevision: null, effort: null, mode: 'project',
    collaborationMode: null, draftSession: null, submitStage: '', submissionAbort: null,
    receiptSessionId: null, submissionCapture: null,
  };
  const sentPayloads = [];
  let modalOnMount = null;
  const noop = () => {};
  const compEnv = {
    esc: String,
    MH: {
      uid: (() => { let n = 0; return (p) => `${p}_${++n}`; })(),
      esc: String, emit: noop, toast: noop, go: noop, save: noop, engineName: String,
      modal: (cfg) => { modalOnMount = cfg.onMount; },
    },
    M: {
      session: (id) => (id === 's_rec' ? { id: 's_rec', engine: 'codex', project: 'D:/proj', bindingSwitchSeq: 0 } : null),
      submissionInFlight: () => false,
      nativeHistoryReadOnly: () => false,
      agents: () => [{ id: 'codex', name: 'Codex', state: 'ready' }],
      checkedExecutionMode: (_e, m) => m,
      modelCatalog: () => null,
      lastAgent: () => null,
      send: async (sid, body) => {
        sentPayloads.push({ sid, text: body.text, attachments: (body.attachments || []).slice(), references: (body.references || []).slice() });
        return { id: 't_' + sentPayloads.length };
      },
      beginSubmissionPreview: () => 'prev',
      failSubmissionPreview: noop,
    },
    SP: null,
    el: { isConnected: true },
    thread: true,
    opts: { sessionId: 's_rec', local: null },
    st,
    input,
    getSession: () => ({ id: 's_rec', engine: 'codex', project: 'D:/proj', bindingSwitchSeq: 0 }),
    steerable: () => false,
    spaceOf: () => null,
    curMember: () => null,
    spaceAllows: () => true,
    isImageAttachment: (f) => f && f.kind === 'image',
    imageProblem: () => '',
    submissionContextKey: () => 'view:s_rec',
    rememberDraft: () => {
      const d = { text: input.value, files: st.files.slice(), refs: st.refs.slice(), owner: compEnv.draftOwner };
      localDrafts.set('s_rec', d);
      return d;
    },
    persistDraft: noop,
    saveDraft: () => compEnv.rememberDraft(),
    grow: noop, setError: noop, closeMention: noop, renderAll: noop, renderBar: noop,
    threadChoices: new Map(),
    localDrafts,
    failedSubmissions,
    recoveryKey: 'rk_mount',
    pendingRecalls: new Map(),
    draftTimer: null,
    draftOwner: {},
  };
  vm.runInNewContext(retainAndShow + '\n' + submitCode + '\nthis.retainFailedSubmission = retainFailedSubmission; this.showFailedSubmission = showFailedSubmission; this.submit = submit;', compEnv);
  // Seed two distinct failed recoveries B (with image+ref) and D, while unsubmitted draft C sits in composer
  compEnv.retainFailedSubmission({
    submissionId: 'sub_B', viewKey: 'view:s_rec', sessionId: 's_rec', spaceId: null,
    rawText: 'B_msg', files: [{ key: 'fb', id: 'a_b', name: 'b.png', kind: 'image', status: 'ready' }],
    refs: [{ id: 'r_b', name: 'ref.png', kind: 'image' }],
  }, new Error('B failed'));
  compEnv.retainFailedSubmission({
    submissionId: 'sub_D', viewKey: 'view:s_rec', sessionId: 's_rec', spaceId: null,
    rawText: 'D_msg', files: [], refs: [],
  }, new Error('D paused'));
  const keyB = 'sub_B';
  const keyD = 'sub_D';
  assert.equal(failedSubmissions.size, 2);

  // Click Restore D -> composer has ONLY D (no B, no C, no B's attachments)
  compEnv.showFailedSubmission(keyD);
  let clickRestore = null;
  modalOnMount({ querySelector: () => ({ addEventListener: (_ev, fn) => { clickRestore = fn; } }) }, noop);
  clickRestore();
  assert.equal(input.value, 'D_msg', 'restoring D must load ONLY D text');
  assert.equal(st.files.length, 0, 'restoring D must NOT include B attachments');
  assert.equal(st.refs.length, 0, 'restoring D must NOT include B refs');

  // Manually submit D -> sends ONLY D, clears ONLY D, restores unsubmitted draft C!
  await compEnv.submit();
  assert.deepEqual(sentPayloads[0], { sid: 's_rec', text: 'D_msg', attachments: [], references: [] });
  assert.equal(failedSubmissions.has(keyD), false, 'D recovery must be cleared');
  assert.equal(failedSubmissions.has(keyB), true, 'B recovery must remain intact');
  assert.equal(input.value, 'C_draft_only', 'unsubmitted draft C must be restored after sending D');

  // Click Restore B -> composer has ONLY B + B's image + ref; send B -> sends ONLY B + B's attachments/refs, restores C!
  compEnv.showFailedSubmission(keyB);
  modalOnMount({ querySelector: () => ({ addEventListener: (_ev, fn) => { clickRestore = fn; } }) }, noop);
  clickRestore();
  assert.equal(input.value, 'B_msg');
  assert.deepEqual(st.files.map(f => f.id), ['a_b']);
  assert.deepEqual(st.refs.map(r => r.id), ['r_b']);
  await compEnv.submit();
  assert.deepEqual(sentPayloads[1], { sid: 's_rec', text: 'B_msg', attachments: ['a_b', 'r_b'], references: ['r_b'] });
  assert.equal(failedSubmissions.size, 0);
  assert.equal(input.value, 'C_draft_only');

  // Same text with different images: sending same text + 3rd image MUST NOT clear recoveries with img1/img2!
  compEnv.retainFailedSubmission({
    submissionId: 'sub_same1', viewKey: 'view:s_rec', sessionId: 's_rec', spaceId: null,
    rawText: 'SAME_CAPTION', files: [{ key: 'f1', id: 'a_img1', name: '1.png', kind: 'image', status: 'ready' }], refs: [],
  }, new Error('fail1'));
  compEnv.retainFailedSubmission({
    submissionId: 'sub_same2', viewKey: 'view:s_rec', sessionId: 's_rec', spaceId: null,
    rawText: 'SAME_CAPTION', files: [{ key: 'f2', id: 'a_img2', name: '2.png', kind: 'image', status: 'ready' }], refs: [],
  }, new Error('fail2'));
  const kImg1 = 'sub_same1';
  const kImg2 = 'sub_same2';
  input.value = 'SAME_CAPTION';
  st.files = [{ key: 'f3', id: 'a_img3', name: '3.png', kind: 'image', status: 'ready' }];
  st.refs = [];
  await compEnv.submit();
  assert.equal(failedSubmissions.has(kImg1), true, 'same-text with 3rd image must NOT clear recovery for img1');
  assert.equal(failedSubmissions.has(kImg2), true, 'same-text with 3rd image must NOT clear recovery for img2');

  // 2. #16 (Round 4): Real model.js M.steerQueued, M.steer & M.refreshTasks classify 503 rejected, 503 accepted, and unknown accurately!
  const modelSrc = read('model.js');
  const storeMem = new Map();
  let nextPostFn = async () => ({});
  let nextGetFn = async () => ({ tasks: [] });
  const apiStub = {
    post: (url, body, opts) => nextPostFn(url, body, opts),
    get: (url, opts) => nextGetFn(url, opts),
  };
  const modelWin = {
    document: { addEventListener: noop, visibilityState: 'visible' },
    MH: {
      api: apiStub,
      ApiError: class ApiError extends Error { constructor(status, message, body) { super(message); this.status = status; this.body = body; } },
      emit: noop,
    },
    sessionStorage: {
      getItem: (k) => (storeMem.has(k) ? storeMem.get(k) : null),
      setItem: (k, v) => { storeMem.set(k, String(v)); },
      removeItem: (k) => { storeMem.delete(k); },
    },
    crypto: {
      randomUUID: (() => { let n = 0; return () => `uuid-${++n}`; })(),
      subtle: { digest: async (_alg, buf) => new Uint8Array(require('node:crypto').createHash('sha256').update(buf).digest()).buffer },
    },
    TextEncoder,
    setTimeout,
    clearTimeout,
  };
  modelWin.window = modelWin;
  vm.runInNewContext(modelSrc, modelWin);
  const M = modelWin.MH.model;
  M.kick = noop;
  M.sessions = [{ id: 's_st', engine: 'pi', messages: [{ role: 'agent', turnId: 'turn_live', status: 'streaming' }] }];
  M.tasks = [{ id: 't_q1', sessionId: 's_st', status: 'queued', input: { text: 'steer me' }, createdAt: '2026-11-30T00:00:00Z' }];

  // 2a. Pre-dispatch 503 with explicit deliveryState='rejected', nativeAccepted=false (NO body.task) -> NOT unknown, refreshTasks does NOT re-inject unknown!
  nextPostFn = async () => { throw new modelWin.MH.ApiError(503, 'disk full before dispatch', { code: 'STORE_DURABILITY_FAILED', deliveryState: 'rejected', nativeAccepted: false }); };
  await assert.rejects(M.steerQueued('t_q1', 'turn_live'), (e) => e.deliveryState === 'rejected' && e.nativeAccepted === false);
  assert.equal(M.queueSteerBlocked(M.task('t_q1')), false, 'pre-dispatch 503 rejected must NOT block queued task');
  nextGetFn = async () => ({ tasks: [{ id: 't_q1', sessionId: 's_st', status: 'queued', input: { text: 'steer me' }, createdAt: '2026-11-30T00:00:00Z' }] });
  await M.refreshTasks();
  assert.equal(M.task('t_q1').steerDelivery, undefined, 'refreshTasks must NOT re-inject stale local unknown after pre-dispatch rejection');
  assert.equal(M.queueSteerBlocked(M.task('t_q1')), false);

  // 2b. Post-accept 503 with explicit deliveryState='accepted', nativeAccepted=true (NO body.task) -> NOT unknown, NOT blocked!
  nextPostFn = async () => { throw new modelWin.MH.ApiError(503, 'disk full after accept', { code: 'STORE_DURABILITY_FAILED', deliveryState: 'accepted', nativeAccepted: true }); };
  await assert.rejects(M.steerQueued('t_q1', 'turn_live'), (e) => e.deliveryState === 'accepted' && e.nativeAccepted === true && e.persistencePending === true);
  assert.equal(M.task('t_q1').steerDelivery?.state, 'accepted', 'post-accept 503 must keep accepted state, not unknown');
  assert.equal(M.queueSteerBlocked(M.task('t_q1')), false);

  // 2c. Direct M.steer with post-accept 503 -> NO fallback, preserves clientRequestId on second call, session marked accepted (not unknown)!
  const seenSteerIds = [];
  nextPostFn = async (_url, body) => {
    seenSteerIds.push(body.clientRequestId);
    throw new modelWin.MH.ApiError(503, 'disk full after accept', { code: 'STORE_DURABILITY_FAILED', deliveryState: 'accepted', nativeAccepted: true });
  };
  await assert.rejects(M.steer('s_st', 'direct steer', 'turn_live'), (e) => e.deliveryState === 'accepted' && e.nativeAccepted === true && !e.fallback);
  assert.equal(M.session('s_st').steerDelivery?.state, 'accepted');
  await assert.rejects(M.steer('s_st', 'direct steer', 'turn_live'), (e) => e.deliveryState === 'accepted');
  assert.equal(seenSteerIds.length, 2);
  assert.equal(seenSteerIds[0], seenSteerIds[1], 'post-accept 503 retry must reuse identical clientRequestId');

  // 2d. True transport drop (status 0) -> MUST mark unknown & block!
  M.tasks = [{ id: 't_q2', sessionId: 's_st', status: 'queued', input: { text: 'steer drop' }, createdAt: '2026-11-30T00:00:01Z' }];
  nextPostFn = async () => { throw new modelWin.MH.ApiError(0, 'connection reset', null); };
  await assert.rejects(M.steerQueued('t_q2', 'turn_live'), (e) => e.deliveryState === 'unknown');
  assert.equal(M.task('t_q2').steerDelivery?.state, 'unknown');
  assert.equal(M.queueSteerBlocked(M.task('t_q2')), true);

  // 3. #13 (Round 4): offerSourceRebind sends confirmed targetRevision; on 409 REBIND_VERSION_CONFLICT it refreshes and re-prompts for v3 without submitting!
  const rebindFnSrc = compSrc.slice(compSrc.indexOf('    function offerSourceRebind('), compSrc.indexOf('    /* ---------- 发送 ---------- */'));
  const confirmCalls = [];
  const rebindPosts = [];
  const submitCalls = [];
  let sourceRev = 2;
  const rebindEnv = {
    st: { sending: false, sourceConnectionRevision: 1 },
    el: { isConnected: true },
    renderBar: noop,
    setError: noop,
    submit: (opts) => { submitCalls.push(opts); },
    MH: {
      confirm: (cfg) => { confirmCalls.push(cfg); },
    },
    M: {
      rebindPiSource: async (sid, body) => {
        rebindPosts.push({ sid, body });
        if (body?.targetRevision === 2) {
          throw Object.assign(new Error('版本已更新至 v3'), { status: 409, code: 'REBIND_VERSION_CONFLICT', body: { code: 'REBIND_VERSION_CONFLICT', currentRevision: 3, targetRevision: 2 } });
        }
        return { session: { id: sid, engine: 'pi', sourceConnectionRevision: 3 }, changed: true, fromRevision: 1, toRevision: 3 };
      },
      refreshModelSources: async () => { sourceRev = 3; },
      modelSource: (id) => ({ id, name: 'PiSrc', revision: sourceRev }),
      session: (id) => ({ id, engine: 'pi', sourceConnectionRevision: 1 }),
    },
  };
  vm.runInNewContext(rebindFnSrc + '\nthis.offerSourceRebind = offerSourceRebind;', rebindEnv);
  rebindEnv.offerSourceRebind({ id: 's_rb' }, { id: 'src_rb', name: 'PiSrc', revision: 2 }, { fromClick: true });
  assert.equal(confirmCalls.length, 1);
  assert.match(confirmCalls[0].desc, /v2/);
  await confirmCalls[0].onOk();
  assert.deepEqual(JSON.parse(JSON.stringify(rebindPosts[0])), { sid: 's_rb', body: { targetRevision: 2 } });
  assert.equal(submitCalls.length, 0, 'conflict on rev 2->3 must NOT auto-submit');
  assert.equal(confirmCalls.length, 2, 'conflict must re-open confirmation modal for latest rev v3');
  assert.match(confirmCalls[1].desc, /v3/);
  await confirmCalls[1].onOk();
  assert.deepEqual(JSON.parse(JSON.stringify(rebindPosts[1])), { sid: 's_rb', body: { targetRevision: 3 } });
  assert.equal(rebindEnv.st.sourceConnectionRevision, 3);
  assert.equal(submitCalls.length, 1);

  // 4. #8 (Round 4): Legacy saved model without inputSource shows explicit origin selector allowing follow-endpoint OR keep-override!
  const vmsSrc = read('view-model-sources.js');
  const boxes = new Map();
  const makeEl = () => ({ value: '', checked: false, disabled: false, hidden: false, textContent: '', innerHTML: '', dataset: {}, handlers: {},
    addEventListener(k, fn) { this.handlers[k] = fn; }, removeEventListener(k) { delete this.handlers[k]; },
    setAttribute() {}, focus() {}, scrollIntoView() {} });
  const root = {
    handlers: {},
    querySelector(sel) { if (!boxes.has(sel)) { const e = makeEl(); if (sel.startsWith('#')) e.id = sel.slice(1); boxes.set(sel, e); } return boxes.get(sel); },
    querySelectorAll() { return []; },
    addEventListener(k, fn) { this.handlers[k] = fn; },
    removeEventListener(k) { delete this.handlers[k]; },
  };
  let savedDraftBody = null;
  const legacySource = {
    id: 'src_leg', revision: 1, name: 'LegacySrc', kind: 'openai-compatible', api: 'openai-completions',
    baseUrl: 'https://example.invalid/v1', executionTopology: 'direct',
    models: [{ id: 'legacy-m', name: 'Legacy M', input: ['text', 'image'] }], // NO inputSource!
  };
  const vmsWin = {
    MH: {
      esc: String, icon: () => '', emit: noop,
      api: {
        get: async () => ({ sources: [legacySource] }),
        post: async (url, body) => {
          if (url === '/api/model-sources/discover') return { catalogOnly: true, models: [{ id: 'legacy-m', name: 'Legacy M', input: ['text'] }] };
          savedDraftBody = JSON.parse(JSON.stringify(body));
          return { source: { id: 'src_leg' } };
        },
      },
    },
    URL, AbortController, console,
  };
  vmsWin.window = vmsWin;
  vm.runInNewContext(vmsSrc, vmsWin);
  const unmount = vmsWin.MH.modelSourcesSettings.mount(root);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  // Open editor on legacy source
  root.handlers.click({ target: { closest: () => ({ dataset: { ms: 'edit', sourceId: 'src_leg' } }) } });
  // Discover returns text-only from endpoint -> legacy_unknown is NOT silently overwritten yet, AND renders origin selector!
  await root.handlers.click({ target: { closest: () => ({ dataset: { ms: 'discover' } }) } });
  const catalogHtml = root.querySelector('[data-ms-catalog-list]').innerHTML;
  assert.match(catalogHtml, /data-ms-catalog-origin="legacy-m"/, 'legacy record must offer explicit follow-endpoint vs manual-override selector');
  assert.match(catalogHtml, /跟随端点声明/);
  assert.match(catalogHtml, /保留手工覆盖/);
  // User explicitly chooses "跟随端点声明" -> immediately adopts endpoint ['text'] and saves inputSource: 'endpoint'!
  await root.handlers.change({ target: { dataset: { msCatalogOrigin: 'legacy-m' }, value: 'endpoint' } });
  await root.querySelector('[data-ms-editor]').handlers.submit({ preventDefault: noop });
  assert.deepEqual(savedDraftBody.models[0].input, ['text']);
  assert.equal(savedDraftBody.models[0].inputSource, 'endpoint');
  unmount();
});

test('Review Fixes (Round 5): Stashed draft C survives typing E before recovered D settles; clearing manual override on undeclared endpoint emits input:null', async () => {
  const noop = () => {};

  // 1. P1-1: Composer has draft C (text + file + ref), user restores failed D, sends D,
  // types E before D receipt arrives -> D succeeds -> composer keeps E AND stashed C stays
  // intact with text, files, and refs until explicitly restored or discarded!
  const compSrc = read('composer.js');
  const helperCode = compSrc.slice(
    compSrc.indexOf('    function retainFailedSubmission('),
    compSrc.indexOf('    /* ---------- 来源设置改过之后'),
  );
  const submitCode = compSrc.slice(
    compSrc.indexOf('    /* ---------- 发送 ---------- */'),
    compSrc.indexOf('    /* ---------- 事件 ---------- */'),
  );
  let releaseD = null;
  const modals = [];
  const toasts = [];
  const input = { value: 'Draft C text' };
  const fileC = { key: 'fc_1', id: 'att_c', name: 'c.png', kind: 'image', status: 'ready' };
  const refC = { id: 'ref_c', name: 'c.md' };
  const fileD = { key: 'fd_1', id: 'att_d', name: 'd.png', kind: 'image', status: 'ready' };
  const refD = { id: 'ref_d', name: 'd.md' };
  const st = {
    sending: false,
    project: '/p',
    target: { kind: 'agent', id: 'codex' },
    mode: 'project',
    model: null,
    effort: null,
    files: [fileC],
    refs: [refC],
    skillNames: [],
    mcpServerNames: [],
    _pendingQueue: [],
  };
  const failedSubmissions = new Map();
  failedSubmissions.set('sub_d', {
    submitted: {
      submissionId: 'sub_d',
      rawText: 'Failed draft D',
      viewKey: 'thread:s1',
      spaceId: null,
      project: '/p',
      sessionId: 's1',
      files: [fileD],
      refs: [refD],
    },
    error: 'network error',
  });
  const env = {
    URL, Map, Set, Date, JSON, Promise, setTimeout, clearTimeout,
    AbortController,
    esc: String,
    el: { isConnected: true },
    input,
    st,
    thread: true,
    local: null,
    opts: { sessionId: 's1' },
    cs: { draft: '' },
    homeDraft: null,
    draftTimer: null,
    draftOwner: {},
    threadChoices: new Map(),
    localDrafts: new Map(),
    failedSubmissions,
    recoveryKey: 'rk_s1',
    pendingRecalls: new Map(),
    M: {
      online: true,
      agents: () => [{ id: 'codex', name: 'Codex', state: 'ok' }],
      session: () => ({ id: 's1', engine: 'codex', project: '/p', executionMode: 'project', busy: false }),
      getSession: () => ({ id: 's1', engine: 'codex', project: '/p', executionMode: 'project', busy: false }),
      settings: {},
      checkedExecutionMode: (_, m) => m || 'project',
      normalizeExecutionMode: (_, m) => m || 'project',
      send: () => new Promise((resolve) => { releaseD = () => resolve({ task: { id: 't_d' } }); }),
      addSubmissionPreview: () => 'prev_d',
      failSubmissionPreview: noop,
    },
    MH: {
      emit: noop,
      save: noop,
      go: noop,
      toast: (msg, cfg) => toasts.push({ msg, cfg }),
      modal: (cfg) => {
        const listeners = {};
        const box = {
          querySelector: (sel) => ({ addEventListener: (_, fn) => { listeners[sel] = fn; } }),
        };
        const record = { cfg, listeners, closed: false };
        modals.push(record);
        if (cfg.onMount) cfg.onMount(box, () => { record.closed = true; });
      },
    },
    SP: null,
    spaceOf: () => null,
    getSession: () => ({ id: 's1', engine: 'codex', project: '/p', executionMode: 'project', busy: false }),
    projectPathKey: (p) => String(p || ''),
    submissionContextKey: () => 'thread:s1',
    steerable: () => false,
    isImageAttachment: () => false,
    imageProblem: () => '',
    rememberDraft: () => ({ text: input.value, files: st.files.slice(), refs: st.refs.slice() }),
    persistDraft: noop,
    saveDraft: noop,
    grow: noop,
    setError: noop,
    closeMention: noop,
    renderAll: noop,
    renderBar: noop,
    renderHistoryNotice: noop,
    persistChoice: noop,
    setText: (v) => { input.value = v; },
    syncTarget: noop,
  };
  vm.runInNewContext(
    helperCode + '\n' + submitCode + '\nthis.showFailedSubmission = showFailedSubmission;\nthis.restoreStashedDraft = restoreStashedDraft;\nthis.submit = submit;',
    env,
  );

  // Restore D while composer holds C (text + fileC + refC)
  env.showFailedSubmission('sub_d');
  modals.at(-1).listeners['[data-submission-restore]']();
  assert.equal(input.value, 'Failed draft D');
  assert.equal(st._stashedDraftBeforeRecovery.text, 'Draft C text');
  assert.equal(st._stashedDraftBeforeRecovery.files.length, 1);
  assert.equal(st._stashedDraftBeforeRecovery.refs.length, 1);

  // Send D, then type E before D's receipt returns
  const sendD = env.submit();
  await new Promise((r) => setImmediate(r));
  input.value = 'New draft E';
  st.files = [{ key: 'fe_1', id: 'att_e', name: 'e.txt', kind: 'file', status: 'ready' }];
  st.refs = [];
  releaseD();
  await sendD;

  // Composer keeps E intact AND C is STILL preserved (NOT cleared!) with text, files, and refs!
  assert.equal(input.value, 'New draft E');
  assert.ok(st._stashedDraftBeforeRecovery, 'stashed draft C must remain preserved when composer has E');
  assert.equal(st._stashedDraftBeforeRecovery.text, 'Draft C text');
  assert.equal(st._stashedDraftBeforeRecovery.files[0].id, 'att_c');
  assert.equal(st._stashedDraftBeforeRecovery.refs[0].id, 'ref_c');

  // Clicking restore while E is in composer opens swap modal; swapping restores C and stashes E without losing either!
  env.restoreStashedDraft();
  assert.ok(modals.at(-1).listeners['[data-stashed-swap]']);
  modals.at(-1).listeners['[data-stashed-swap]']();
  assert.equal(input.value, 'Draft C text');
  assert.equal(st.files[0].id, 'att_c');
  assert.equal(st.refs[0].id, 'ref_c');
  assert.equal(st._stashedDraftBeforeRecovery.text, 'New draft E');
  assert.equal(st._stashedDraftBeforeRecovery.files[0].id, 'att_e');

  // Clearing composer and clicking restore puts E directly into composer and clears stash
  input.value = '';
  st.files = [];
  st.refs = [];
  env.restoreStashedDraft();
  assert.equal(input.value, 'New draft E');
  assert.equal(st.files[0].id, 'att_e');
  assert.equal(st._stashedDraftBeforeRecovery, null);

  // 2. #8: Switching a manually overridden model back to "跟随端点声明" when endpoint declares NO input emits input: null
  const vmsSrc = read('view-model-sources.js');
  const boxes = new Map();
  const makeEl = () => ({ value: '', checked: false, disabled: false, hidden: false, textContent: '', innerHTML: '', dataset: {}, handlers: {},
    addEventListener(k, fn) { this.handlers[k] = fn; }, removeEventListener(k) { delete this.handlers[k]; },
    setAttribute() {}, focus() {}, scrollIntoView() {} });
  const root = {
    handlers: {},
    querySelector(sel) { if (!boxes.has(sel)) { const e = makeEl(); if (sel.startsWith('#')) e.id = sel.slice(1); boxes.set(sel, e); } return boxes.get(sel); },
    querySelectorAll() { return []; },
    addEventListener(k, fn) { this.handlers[k] = fn; },
    removeEventListener(k) { delete this.handlers[k]; },
  };
  let savedBody = null;
  const overriddenSource = {
    id: 'src_ovr', revision: 2, name: 'UndeclaredEP', kind: 'openai-compatible', api: 'openai-completions',
    baseUrl: 'https://example.invalid/v1', executionTopology: 'direct',
    models: [{ id: 'custom-m', name: 'Custom M', input: ['text', 'image'], inputSource: 'user' }],
  };
  const vmsWin = {
    MH: {
      esc: String, icon: () => '', emit: noop,
      api: {
        get: async () => ({ sources: [overriddenSource] }),
        post: async (url, body) => {
          // Endpoint does NOT declare input modalities!
          if (url === '/api/model-sources/discover') return { catalogOnly: true, models: [{ id: 'custom-m', name: 'Custom M' }] };
          savedBody = JSON.parse(JSON.stringify(body));
          return { source: { id: 'src_ovr' } };
        },
      },
    },
    URL, AbortController, console,
  };
  vmsWin.window = vmsWin;
  vm.runInNewContext(vmsSrc, vmsWin);
  const unmount = vmsWin.MH.modelSourcesSettings.mount(root);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  root.handlers.click({ target: { closest: () => ({ dataset: { ms: 'edit', sourceId: 'src_ovr' } }) } });
  await root.handlers.click({ target: { closest: () => ({ dataset: { ms: 'discover' } }) } });
  await root.handlers.change({ target: { dataset: { msCatalogOrigin: 'custom-m' }, value: 'endpoint' } });
  await root.querySelector('[data-ms-editor]').handlers.submit({ preventDefault: noop });
  assert.equal(savedBody.models[0].id, 'custom-m');
  assert.equal(savedBody.models[0].input, null, 'switching manual override to endpoint on undeclared endpoint must emit input:null');
  assert.equal(Object.prototype.hasOwnProperty.call(savedBody.models[0], 'inputSource'), false);
  unmount();
});

test('Review Fixes (Round 6): Switching away from edited failed recovery D preserves edits; 409 resend never merges D onto E; retracted endpoint input clears on save', async () => {
  const noop = () => {};
  const compSrc = read('composer.js');
  const helperCode = compSrc.slice(
    compSrc.indexOf('    function retainFailedSubmission('),
    compSrc.indexOf('    /* ---------- 来源设置改过之后'),
  );
  const submitCode = compSrc.slice(
    compSrc.indexOf('    /* ---------- 发送 ---------- */'),
    compSrc.indexOf('    /* ---------- 事件 ---------- */'),
  );
  let rejectD = null;
  const modals = [];
  const errors = [];
  const input = { value: '' };
  const fileD = { key: 'fd_1', id: 'att_d', name: 'd.png', kind: 'image', status: 'ready' };
  const fileEdit = { key: 'fe_edit', id: 'att_edit', name: 'edit.txt', kind: 'file', status: 'ready' };
  const refEdit = { id: 'ref_edit', name: 'edit.md' };
  const fileB = { key: 'fb_1', id: 'att_b', name: 'b.png', kind: 'image', status: 'ready' };
  const fileE = { key: 'fe_new', id: 'att_e', name: 'e.txt', kind: 'file', status: 'ready' };
  const st = {
    sending: false,
    project: '/p',
    target: { kind: 'agent', id: 'codex' },
    mode: 'project',
    model: null,
    effort: null,
    files: [],
    refs: [],
    skillNames: [],
    mcpServerNames: [],
    _pendingQueue: [],
  };
  const failedSubmissions = new Map();
  failedSubmissions.set('sub_d', {
    submitted: {
      submissionId: 'sub_d',
      rawText: 'Original D',
      viewKey: 'thread:s1',
      spaceId: null,
      project: '/p',
      sessionId: 's1',
      files: [fileD],
      refs: [],
    },
    error: 'failed D',
  });
  failedSubmissions.set('sub_b', {
    submitted: {
      submissionId: 'sub_b',
      rawText: 'Original B',
      viewKey: 'thread:s1',
      spaceId: null,
      project: '/p',
      sessionId: 's1',
      files: [fileB],
      refs: [],
    },
    error: 'failed B',
  });
  const env = {
    URL, Map, Set, Date, JSON, Promise, setTimeout, clearTimeout,
    AbortController,
    esc: String,
    el: { isConnected: true },
    input,
    st,
    thread: true,
    local: null,
    opts: { sessionId: 's1' },
    cs: { draft: '' },
    homeDraft: null,
    draftTimer: null,
    draftOwner: {},
    threadChoices: new Map(),
    localDrafts: new Map(),
    failedSubmissions,
    recoveryKey: 'rk_s1',
    pendingRecalls: new Map(),
    M: {
      online: true,
      agents: () => [{ id: 'codex', name: 'Codex', state: 'ok' }],
      session: () => ({ id: 's1', engine: 'codex', project: '/p', executionMode: 'project', busy: false }),
      getSession: () => ({ id: 's1', engine: 'codex', project: '/p', executionMode: 'project', busy: false }),
      settings: {},
      checkedExecutionMode: (_, m) => m || 'project',
      normalizeExecutionMode: (_, m) => m || 'project',
      send: () => new Promise((_, reject) => { rejectD = reject; }),
      addSubmissionPreview: () => 'prev_d',
      failSubmissionPreview: noop,
    },
    MH: {
      emit: noop,
      save: noop,
      go: noop,
      toast: noop,
      modal: (cfg) => {
        const listeners = {};
        const box = {
          querySelector: (sel) => ({ addEventListener: (_, fn) => { listeners[sel] = fn; } }),
        };
        const record = { cfg, listeners };
        modals.push(record);
        if (cfg.onMount) cfg.onMount(box, noop);
      },
    },
    SP: null,
    spaceOf: () => null,
    getSession: () => ({ id: 's1', engine: 'codex', project: '/p', executionMode: 'project', busy: false }),
    projectPathKey: (p) => String(p || ''),
    submissionContextKey: () => 'thread:s1',
    steerable: () => false,
    isImageAttachment: () => false,
    imageProblem: () => '',
    rememberDraft: () => ({ text: input.value, files: st.files.slice(), refs: st.refs.slice() }),
    persistDraft: noop,
    saveDraft: noop,
    grow: noop,
    setError: (m) => { if (m) errors.push(m); },
    closeMention: noop,
    renderAll: noop,
    renderBar: noop,
    renderHistoryNotice: noop,
    persistChoice: noop,
    setText: (v) => { input.value = v; },
    syncTarget: noop,
  };
  vm.runInNewContext(
    helperCode + '\n' + submitCode + '\nthis.showFailedSubmission = showFailedSubmission;\nthis.submit = submit;',
    env,
  );

  // 1. P1-A: Restore D, edit text + add attachment + add ref, then switch to B -> edited D MUST be retained!
  env.showFailedSubmission('sub_d');
  modals.at(-1).listeners['[data-submission-restore]']();
  assert.equal(input.value, 'Original D');
  input.value = 'Edited D with extra note';
  st.files.push(fileEdit);
  st.refs.push(refEdit);
  env.showFailedSubmission('sub_b');
  modals.at(-1).listeners['[data-submission-restore]']();
  assert.equal(input.value, 'Original B');
  const stashedEditedD = [...failedSubmissions.values()].find((e) => e.kind === 'stashed-draft' && e.submitted.rawText === 'Edited D with extra note');
  assert.ok(stashedEditedD, 'edited draft D must be preserved when switching to another failed recovery B');
  assert.equal(stashedEditedD.submitted.files.length, 2);
  assert.equal(stashedEditedD.submitted.refs[0].id, 'ref_edit');
  assert.ok(failedSubmissions.has('sub_d'), 'original failed D remains intact');

  // 2. P2-F: Send recovered B, type new draft E (with fileE) before B fails with 409 ->
  // composer MUST keep E untouched (never "Original B\nNew E"), never merge fileB onto E, and never bind sub_b to E!
  const sendB = env.submit();
  await new Promise((r) => setImmediate(r));
  input.value = 'New draft E';
  st.files = [fileE];
  st.refs = [];
  rejectD(Object.assign(new Error('状态冲突 409'), { status: 409 }));
  await sendB;
  assert.equal(input.value, 'New draft E', '409 failure must never prepend B onto newer draft E');
  assert.deepEqual(st.files.map((f) => f.id), ['att_e'], '409 failure must never merge B attachments into E');
  assert.equal(st._restoredRecoveryKey, null, '409 failure must never bind B recovery key onto E');
  assert.equal(st._restoredSubmissionId, null, '409 failure must never bind B submissionId onto E');
  assert.ok(failedSubmissions.has('sub_b'), 'failed B must stay in failedSubmissions');

  // 3. P2-E: Model saved as inputSource:'endpoint' (['text','image']) -> endpoint retracts `input` on discover ->
  // direct save MUST emit input:null instead of writing back stale ['text','image']!
  const vmsSrc = read('view-model-sources.js');
  const boxes = new Map();
  const makeEl = () => ({ value: '', checked: false, disabled: false, hidden: false, textContent: '', innerHTML: '', dataset: {}, handlers: {},
    addEventListener(k, fn) { this.handlers[k] = fn; }, removeEventListener(k) { delete this.handlers[k]; },
    setAttribute() {}, focus() {}, scrollIntoView() {} });
  const root = {
    handlers: {},
    querySelector(sel) { if (!boxes.has(sel)) { const e = makeEl(); if (sel.startsWith('#')) e.id = sel.slice(1); boxes.set(sel, e); } return boxes.get(sel); },
    querySelectorAll() { return []; },
    addEventListener(k, fn) { this.handlers[k] = fn; },
    removeEventListener(k) { delete this.handlers[k]; },
  };
  let savedBody = null;
  const endpointSource = {
    id: 'src_ep_retract', revision: 1, name: 'EndpointRetract', kind: 'openai-compatible', api: 'openai-completions',
    baseUrl: 'https://example.invalid/v1', executionTopology: 'direct',
    models: [{ id: 'ep-vision', name: 'EP Vision', input: ['text', 'image'], inputSource: 'endpoint' }],
  };
  const vmsWin = {
    MH: {
      esc: String, icon: () => '', emit: noop,
      api: {
        get: async () => ({ sources: [endpointSource] }),
        post: async (url, body) => {
          if (url === '/api/model-sources/discover') return { catalogOnly: true, models: [{ id: 'ep-vision', name: 'EP Vision' }] };
          savedBody = JSON.parse(JSON.stringify(body));
          return { source: { id: 'src_ep_retract' } };
        },
      },
    },
    URL, AbortController, console,
  };
  vmsWin.window = vmsWin;
  vm.runInNewContext(vmsSrc, vmsWin);
  const unmount = vmsWin.MH.modelSourcesSettings.mount(root);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  root.handlers.click({ target: { closest: () => ({ dataset: { ms: 'edit', sourceId: 'src_ep_retract' } }) } });
  await root.handlers.click({ target: { closest: () => ({ dataset: { ms: 'discover' } }) } });
  await root.querySelector('[data-ms-editor]').handlers.submit({ preventDefault: noop });
  assert.equal(savedBody.models[0].id, 'ep-vision');
  assert.equal(savedBody.models[0].input, null, 'retracted endpoint input on follow-endpoint model must clear via input:null');
  assert.equal(Object.prototype.hasOwnProperty.call(savedBody.models[0], 'inputSource'), false);
  unmount();
});
