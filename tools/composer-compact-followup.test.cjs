'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const COMPOSER_SRC = fs.readFileSync(path.join(WEB, 'js', 'composer.js'), 'utf8');

const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));
const browserOpts = { timeout: 60000, skip: !CHROME && 'Chrome unavailable' };

// Valid 1x1 transparent PNG buffer
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

function createUnitFixture(options = {}) {
  const calls = [];
  const errors = [];
  const toasts = [];
  const st = {
    target: { kind: 'agent', id: 'codex' },
    project: 'C:/synthetic',
    model: 'gpt-5',
    sourceConnectionId: null,
    sourceConnectionRevision: null,
    effort: null,
    mode: 'project',
    collaborationMode: null,
    literalBody: false,
    sending: false,
    files: [],
    refs: [],
    folders: [],
    skillNames: [],
    mcpServerNames: [],
    sshHosts: [],
    mentionedMemberIds: [],
    mentionAll: false,
    addressNotice: '',
    ...options.state,
  };
  const session = options.session === undefined
    ? {
        id: 's',
        engine: 'codex',
        nativeIds: { codex: 'native-s' },
        project: st.project,
        model: st.model,
        accountConnectionId: 'local-native',
        messages: [],
      }
    : options.session;
  const input = { value: options.text || '', selectionStart: 0 };
  const defaultCommands = options.commands || [
    { name: 'compact', kind: 'native', supported: true, enabled: true },
    { name: 'fork', kind: 'native', supported: true, enabled: true },
    { name: 'review', kind: 'native', supported: true, enabled: true },
    { name: 'goal', kind: 'native', nativeRpc: true, supported: true, enabled: true, draftArgument: 'objective' },
    { name: 'boost', kind: 'native', advertised: true, supported: true, enabled: true },
  ];
  const catalog = {
    engine: st.target.id,
    sessionId: session ? session.id : null,
    identity: options.identity === undefined ? 'cat-id-1' : options.identity,
    binding: {
      nativeSessionId: 'native-s',
      project: st.project,
      model: st.model,
      sourceConnectionId: null,
      sourceConnectionRevision: null,
      accountConnectionId: 'local-native',
      executionMode: st.mode,
    },
    commands: defaultCommands,
  };
  const MH = {
    engineName: (x) => x,
    modal: (o) => calls.push(['modal', o]),
    actions: { 'new-task': () => calls.push(['new']) },
    go: (url) => calls.push(['go', url]),
    toast: (text, opts) => toasts.push({ text, opts }),
    api: {
      get: async (url) => {
        calls.push(['get', url]);
        return options.get ? options.get(url) : catalog;
      },
      post: async (url, body) => {
        calls.push(['post', url, body]);
        return options.post ? options.post(url, body) : { session, command: { name: body.command, status: 'completed' } };
      },
    },
  };
  const epochs = { codex: 1, antigravity: 1, grok: 1 };
  const M = {
    session: (id) => (session && (!id || id === session.id) ? session : null),
    agents: () => [
      { id: 'codex', state: 'ok' },
      { id: 'antigravity', state: 'ok' },
    ],
    connection: () => ({ capabilities: { image: true, skills: true, mcp: true } }),
    capabilities: () => ({ image: true, skills: true, mcp: true }),
    sessionStatus: () => ({ key: session && session.busy ? 'running' : 'idle', label: '空闲' }),
    modelSource: () => null,
    modelCatalogEpoch: (engine) => epochs[engine] || 0,
    normalizeExecutionMode: (_, mode) => mode,
    checkedExecutionMode: (_, mode) => mode,
    stop: async (sid) => {
      calls.push(['stop', sid]);
      return options.stop ? options.stop(sid) : { confirmed: true };
    },
    send: async (sid, body) => {
      calls.push(['ordinarySend', sid, JSON.parse(JSON.stringify(body))]);
      if (options.send) return options.send(sid, body);
      return { id: 't_' + calls.length };
    },
  };
  const noop = () => {};
  const env = {
    MH,
    M,
    st,
    input,
    local: null,
    opts: { sessionId: session ? session.id : null },
    thread: true,
    getSession: () => session,
    el: { isConnected: true, querySelector: () => ({ isConnected: true }) },
    cardEl: {},
    piSelectionEpoch: 0,
    esc: String,
    enc: encodeURIComponent,
    closeMention: () => calls.push(['close']),
    setError: (e) => { if (e) errors.push(e); },
    grow: () => calls.push(['grow']),
    syncSlashVisual: () => calls.push(['syncSlashVisual']),
    saveDraft: () => calls.push(['save']),
    renderBar: () => calls.push(['renderBar']),
    renderAll: noop,
    renderFiles: noop,
    rememberDraft: () => null,
    persistChoice: noop,
    persistDraft: noop,
    modelMenu: async () => calls.push(['models']),
    effortMenu: () => calls.push(['efforts']),
    modeMenu: () => calls.push(['permissions']),
    integrationMenu: async (kind) => calls.push(['integration', kind]),
    attachmentUploads: new Map(),
    steerable: () => false,
    spaceOf: () => null,
    teamById: () => null,
    isImageAttachment: (att) => Boolean(att && att.kind === 'image'),
    imageProblem: () => null,
    threadChoices: new Map(),
    draftTimer: null,
    failedSubmissions: new Map(),
    draftOwner: 'fixture',
    recoveryKey: 'fixture',
    clearTimeout,
  };
  vm.createContext(env);
  const topStart = COMPOSER_SRC.indexOf('  const BASIC_COMMANDS =');
  const topEnd = COMPOSER_SRC.indexOf('  function supportsImage(', topStart);
  const cmdStart = COMPOSER_SRC.indexOf('    let commandEpoch =');
  const cmdEnd = COMPOSER_SRC.indexOf('    /* / 菜单复用', cmdStart);
  const helpers =
    COMPOSER_SRC.slice(COMPOSER_SRC.indexOf('  function projectPathKey('), COMPOSER_SRC.indexOf('  function projectDisplayLabel(')) +
    COMPOSER_SRC.slice(COMPOSER_SRC.indexOf('    function submissionContextKey()'), COMPOSER_SRC.indexOf('    /* ---------- 来源设置改过之后'));
  const submitStart = COMPOSER_SRC.indexOf('    async function submit(');
  const submitEnd = COMPOSER_SRC.indexOf('    /* ---------- 事件 ---------- */', submitStart);
  assert.ok(topStart >= 0 && topEnd > topStart);
  assert.ok(cmdStart > 0 && cmdEnd > cmdStart);
  assert.ok(submitStart > 0 && submitEnd > submitStart);

  vm.runInContext(
    COMPOSER_SRC.slice(topStart, topEnd) +
      COMPOSER_SRC.slice(cmdStart, cmdEnd) +
      helpers +
      COMPOSER_SRC.slice(submitStart, submitEnd) +
      '\nthis.parseBasic = parseBasicCommand;' +
      '\nthis.parseNative = parseNativeSlash;' +
      '\nthis.compactFollowUpText = compactFollowUpText;' +
      '\nthis.runBasic = runBasicCommand;' +
      '\nthis.runNative = runNativeSlash;' +
      '\nthis.loadCatalog = loadCommandDirectory;' +
      '\nthis.submit = submit;' +
      '\nthis.isCommandPending = () => commandPending;',
    env
  );
  M.normPath = env.projectPathKey;
  return { env, M, MH, st, input, session, catalog, calls, errors, toasts, epochs };
}

test('unit: parseBasicCommand & compactFollowUpText handle single-line, newline-after-compact, blank lines, and keep non-leading literal', () => {
  const f = createUnitFixture();
  const single = f.env.parseBasic('/compact 请继续排查');
  assert.equal(single.name, 'compact');
  assert.equal(single.rest, '请继续排查');
  assert.equal(f.env.compactFollowUpText(single.rest), '请继续排查');

  const multi = f.env.parseBasic('/compact\n多行说明第一行\n第二行');
  assert.equal(multi.name, 'compact');
  assert.equal(multi.rest, '\n多行说明第一行\n第二行');
  assert.equal(f.env.compactFollowUpText(multi.rest), '多行说明第一行\n第二行');

  const blankLines = f.env.parseBasic('/compact  \r\n   \r\n第一行\n\n第二行');
  assert.equal(blankLines.name, 'compact');
  assert.equal(f.env.compactFollowUpText(blankLines.rest), '第一行\n\n第二行');

  const trailingSpacesOnly = f.env.parseBasic('/compact\n   \n  ');
  assert.equal(trailingSpacesOnly.name, 'compact');
  assert.equal(f.env.compactFollowUpText(trailingSpacesOnly.rest), '');

  const nativeMulti = f.env.parseNative('/native:compact\n为什么这个对话还是有问题\n第二行补充');
  assert.equal(nativeMulti.name, 'compact');
  assert.equal(f.env.compactFollowUpText(nativeMulti.argument), '为什么这个对话还是有问题\n第二行补充');

  for (const literal of ['explain /compact', ' \n/compact', '```\n/compact\n```', '/compact/file', 'C:/compact']) {
    assert.equal(f.env.parseBasic(literal), null, literal);
  }
});

test('unit: single-line /compact 请继续排查 runs standalone compact RPC first (no argument), preserves draft while pending, then auto-submits follow-up', async () => {
  let releaseCompact;
  const f = createUnitFixture({
    text: '/compact 请继续排查',
    post: () => new Promise((resolve) => { releaseCompact = resolve; }),
  });

  const pending = f.env.submit();
  await new Promise((r) => setImmediate(r));

  assert.equal(typeof releaseCompact, 'function', 'compact POST dispatched');
  assert.equal(f.input.value, '/compact 请继续排查', 'draft stays untouched while compact runs');
  assert.ok(f.toasts.some((t) => t.text.includes('正在压缩上下文，完成后将自动发送后续内容')));
  assert.equal(f.calls.some((c) => c[0] === 'ordinarySend'), false, 'follow-up must wait for compact completion');

  const compactCall = f.calls.find((c) => c[0] === 'post');
  assert.equal(compactCall[1], '/api/sessions/s/commands');
  assert.equal(compactCall[2].command, 'compact');
  assert.equal(compactCall[2].argument, undefined, 'never send argument on compact RPC');
  assert.strictEqual(compactCall[2].expectedBinding, f.catalog.binding);
  assert.equal(compactCall[2].expectedCatalogIdentity, 'cat-id-1');

  releaseCompact({ session: f.session, command: { name: 'compact', status: 'completed' } });
  const res = await pending;

  assert.equal(res, true);
  assert.equal(f.env.isCommandPending(), false);
  assert.deepEqual(f.errors, []);
  assert.ok(f.toasts.some((t) => t.text === '原生上下文已压缩，正在发送后续内容…' && t.opts?.icon === 'check-circle'));

  const postIdx = f.calls.findIndex((c) => c[0] === 'post');
  const sendIdx = f.calls.findIndex((c) => c[0] === 'ordinarySend');
  assert.ok(postIdx >= 0 && sendIdx > postIdx, 'compact completes strictly before follow-up send');
  assert.equal(f.calls[sendIdx][2].text, '请继续排查');
  assert.equal(f.input.value, '');

  // Subsequent ordinary send works cleanly with no stuck state
  f.input.value = '压缩后的下一条普通消息';
  const res2 = await f.env.submit();
  assert.equal(res2, true);
  assert.equal(f.calls.filter((c) => c[0] === 'ordinarySend').at(-1)[2].text, '压缩后的下一条普通消息');
});

test('unit: /native:compact multiline + image + refs + folders + skills + MCP runs standalone compact then submits all preserved resources (both ACP advertised and Codex native)', async () => {
  for (const variant of [
    { label: 'acp-advertised', commands: [{ name: 'compact', kind: 'native', advertised: true, supported: true, enabled: true }], identity: 'acp-id-1' },
    { label: 'codex-native', commands: [{ name: 'compact', kind: 'native', supported: true, enabled: true }], identity: null },
  ]) {
    const raw = '/native:compact\n多行说明第一行\n第二行';
    const f = createUnitFixture({
      text: raw,
      commands: variant.commands,
      identity: variant.identity,
      state: {
        files: [{ id: 'img_1', key: 'k1', name: 'shot.png', kind: 'image', status: 'ready' }],
        refs: [{ id: 'ref_1', name: 'composer.js', path: 'v05/js/composer.js', kind: 'file' }],
        folders: [{ path: 'D:/work/repo', name: 'repo' }],
        skillNames: ['debug-skill'],
        mcpServerNames: ['context7'],
      },
    });

    const res = await f.env.submit();
    assert.equal(res, true, variant.label);
    assert.deepEqual(f.errors, [], variant.label);

    const compactCall = f.calls.find((c) => c[0] === 'post');
    assert.ok(compactCall, variant.label);
    assert.equal(compactCall[2].command, 'compact');
    assert.equal(compactCall[2].argument, undefined, `${variant.label}: compact must never carry argument`);
    assert.equal(compactCall[2].attachments, undefined, `${variant.label}: compact must never carry attachments`);
    if (variant.identity) assert.equal(compactCall[2].expectedCatalogIdentity, variant.identity);
    else assert.equal(Object.prototype.hasOwnProperty.call(compactCall[2], 'expectedCatalogIdentity'), false);

    const sendCall = f.calls.find((c) => c[0] === 'ordinarySend');
    assert.ok(sendCall, variant.label);
    assert.match(sendCall[2].text, /多行说明第一行\n第二行$/);
    assert.match(sendCall[2].text, /\[附带本地文件夹：D:\/work\/repo\]/);
    assert.deepEqual(Array.from(sendCall[2].attachments), ['img_1', 'ref_1']);
    assert.deepEqual(Array.from(sendCall[2].references), ['ref_1']);
    assert.deepEqual(Array.from(sendCall[2].skillNames), ['debug-skill']);
    assert.deepEqual(Array.from(sendCall[2].mcpServerNames), ['context7']);
    assert.equal(f.input.value, '');
    assert.equal(f.st.files.length, 0);
    assert.equal(f.st.refs.length, 0);
  }
});

test('unit: /compact with ONLY an attached image (no trailing text) compacts first then submits the image', async () => {
  const f = createUnitFixture({
    text: '/compact',
    state: { files: [{ id: 'img_only', key: 'k1', name: 'only.png', kind: 'image', status: 'ready' }] },
  });
  const res = await f.env.submit();
  assert.equal(res, true);
  assert.deepEqual(f.errors, []);
  const postIdx = f.calls.findIndex((c) => c[0] === 'post');
  const sendIdx = f.calls.findIndex((c) => c[0] === 'ordinarySend');
  assert.ok(postIdx >= 0 && sendIdx > postIdx);
  assert.equal(f.calls[postIdx][2].command, 'compact');
  assert.equal(f.calls[postIdx][2].argument, undefined);
  assert.equal(f.calls[sendIdx][2].text, '');
  assert.deepEqual(Array.from(f.calls[sendIdx][2].attachments), ['img_only']);
});

test('unit: compact failure or non-completed status preserves full draft + attachments and never sends follow-up', async () => {
  for (const raw of ['/native:compact\n排查第一行\n第二行', '/compact 排查第一行\n第二行']) {
    for (const status of ['failed', 'accepted', 'running', 'interrupted']) {
      const f = createUnitFixture({
        text: raw,
        state: {
          files: [{ id: 'img_keep', key: 'k1', name: 'keep.png', kind: 'image', status: 'ready' }],
          refs: [{ id: 'ref_keep', name: 'a.js', path: 'a.js' }],
          skillNames: ['keep-skill'],
          mcpServerNames: ['keep-mcp'],
        },
        post: () => ({ session: f.session, command: { name: 'compact', status, error: status === 'failed' ? '压缩失败' : undefined } }),
      });
      await f.env.submit();
      assert.equal(f.input.value, raw, `${raw} (${status}) must preserve exact draft`);
      assert.deepEqual(f.st.files.map((x) => x.id), ['img_keep']);
      assert.deepEqual(f.st.refs.map((x) => x.id), ['ref_keep']);
      assert.deepEqual(f.st.skillNames, ['keep-skill']);
      assert.deepEqual(f.st.mcpServerNames, ['keep-mcp']);
      assert.equal(f.calls.some((c) => c[0] === 'ordinarySend'), false);
      assert.ok(f.errors.length > 0);
      assert.equal(f.env.isCommandPending(), false);
    }
  }
});

test('unit: if follow-up submission fails after compact succeeds, keep stripped follow-up text + attachments without re-prepending /compact', async () => {
  for (const raw of ['/compact\n继续排查问题\n第二行', '/native:compact\n继续排查问题\n第二行']) {
    const f = createUnitFixture({
      text: raw,
      state: { files: [{ id: 'img_1', key: 'k1', name: 'shot.png', kind: 'image', status: 'ready' }] },
      send: async () => { throw new Error('后端暂时不可用 503'); },
    });
    const res = await f.env.submit();
    assert.equal(res, false);
    assert.equal(f.calls.filter((c) => c[0] === 'post').length, 1);
    assert.equal(f.calls.filter((c) => c[0] === 'ordinarySend').length, 1);
    assert.equal(f.input.value, '继续排查问题\n第二行', 'must keep follow-up text without re-prepending /compact');
    assert.deepEqual(Array.from(f.st.files, (x) => x.id), ['img_1']);
    assert.ok(f.errors.some((e) => e.includes('503')));
    assert.equal(f.env.isCommandPending(), false);
  }
});

test('unit: editing draft or switching context while compact is running skips auto-send safely', async () => {
  // Draft modified while compact runs (both /compact and /native:compact)
  for (const raw of ['/compact 旧后续', '/native:compact\n旧后续']) {
    let release;
    const f = createUnitFixture({
      text: raw,
      post: () => new Promise((r) => { release = r; }),
    });
    const pending = f.env.submit();
    await new Promise((r) => setImmediate(r));
    assert.equal(typeof release, 'function');
    f.input.value = '用户在等待期间改写的草稿';
    release({ session: f.session, command: { name: 'compact', status: 'completed' } });
    const res = await pending;
    assert.equal(res, true);
    assert.equal(f.input.value, '用户在等待期间改写的草稿');
    assert.equal(f.calls.some((c) => c[0] === 'ordinarySend'), false);
    assert.ok(f.toasts.some((t) => t.text === '原生上下文已压缩（草稿已修改，未自动发送）'));
    assert.equal(f.env.isCommandPending(), false);
  }

  // Context changed while compact runs -> retire cleanly
  let releaseCtx;
  const fc = createUnitFixture({
    text: '/native:compact\n切换前草稿',
    post: () => new Promise((r) => { releaseCtx = r; }),
  });
  const pendingCtx = fc.env.submit();
  await new Promise((r) => setImmediate(r));
  fc.st.target.id = 'antigravity';
  releaseCtx({ session: fc.session, command: { name: 'compact', status: 'completed' } });
  await pendingCtx;
  assert.equal(fc.input.value, '/native:compact\n切换前草稿');
  assert.equal(fc.calls.some((c) => c[0] === 'ordinarySend'), false);
  assert.equal(fc.toasts.some((t) => t.text.includes('正在发送后续内容')), false);
  assert.equal(fc.env.isCommandPending(), false);
});

test('unit: recursive /compact, concurrent st.sending, standalone /compact, and strict isolation for /new /stop /fork /review /native:goal /native:boost', async () => {
  // Recursive compact variants
  for (const bad of ['/compact /compact', '/compact\n/compact', '/compact /native:compact', '/native:compact\n/compact 继续', '/native:compact /native:compact']) {
    const f = createUnitFixture({ text: bad });
    await f.env.submit();
    assert.equal(f.input.value, bad);
    assert.equal(f.calls.some((c) => ['get', 'post', 'ordinarySend'].includes(c[0])), false, bad);
    assert.ok(f.errors.includes('请勿在 /compact 后重复输入 /compact'), bad);
  }

  // Concurrent st.sending with follow-up
  for (const [fn, raw] of [['runBasic', '/compact 请继续'], ['runNative', '/native:compact\n请继续']]) {
    const f = createUnitFixture({ text: raw, state: { sending: true } });
    const parsed = fn === 'runBasic' ? f.env.parseBasic(raw) : f.env.parseNative(raw);
    const res = await f.env[fn](parsed);
    assert.equal(res, false, raw);
    assert.equal(f.input.value, raw);
    assert.equal(f.calls.some((c) => ['get', 'post', 'ordinarySend'].includes(c[0])), false);
    assert.ok(f.errors.includes('当前任务仍在提交，压缩与后续任务未发送，草稿已保留'));
  }

  // Standalone /compact and /native:compact with trailing blank newline still work without follow-up send
  for (const raw of ['/compact', '/compact\n   ', '/native:compact', '/native:compact\n  ']) {
    const f = createUnitFixture({ text: raw });
    await f.env.submit();
    assert.equal(f.input.value, '', raw);
    assert.equal(f.calls.filter((c) => c[0] === 'post').length, 1, raw);
    assert.equal(f.calls.some((c) => c[0] === 'ordinarySend'), false, raw);
    assert.deepEqual(f.errors, [], raw);
  }

  // Strict isolation for /new, /stop, /fork, non-workflow /review
  for (const cmd of ['new', 'stop', 'fork', 'review']) {
    for (const extra of [{ text: '/' + cmd + ' 附带内容' }, { text: '/' + cmd, state: { files: [{ id: 'f1' }] } }]) {
      const f = createUnitFixture(extra);
      const before = f.input.value;
      await f.env.submit();
      assert.equal(f.input.value, before);
      assert.equal(f.calls.some((c) => ['get', 'post', 'stop', 'new', 'ordinarySend'].includes(c[0])), false, cmd);
      assert.ok(f.errors.some((e) => e.includes('需要单独输入')), cmd);
    }
  }

  // Strict isolation for non-compact native commands (/native:goal with attachment, /native:boost with newline)
  const goalWithFile = createUnitFixture({
    text: '/native:goal 新目标',
    state: { files: [{ id: 'f1', status: 'ready' }] },
  });
  await goalWithFile.env.submit();
  assert.equal(goalWithFile.input.value, '/native:goal 新目标');
  assert.equal(goalWithFile.calls.some((c) => ['get', 'post', 'ordinarySend'].includes(c[0])), false);
  assert.ok(goalWithFile.errors.includes('请单独执行原生命令，草稿和所选资源已保留'));

  const boostMultiline = createUnitFixture({ text: '/native:boost 第一行\n第二行' });
  await boostMultiline.env.submit();
  assert.equal(boostMultiline.input.value, '/native:boost 第一行\n第二行');
  assert.equal(boostMultiline.calls.some((c) => ['post', 'ordinarySend'].includes(c[0])), false);
  assert.ok(boostMultiline.errors.includes('当前原生命令只接受单行参数'));
});

async function createE2E(t, opts = {}) {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1440, height: 900 },
  });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.setDefaultTimeout(10000);

  const origin = 'http://127.0.0.1:48327';
  const project = 'D:/Synthetic/CompactFollowUp';
  const engine = opts.engine || 'codex';
  const session = {
    id: 's1',
    project,
    title: '压缩上下文后续发送验收',
    engine,
    executionMode: 'project',
    nativeId: 'native_s1',
    nativeIds: { [engine]: 'native_s1' },
    rev: 1,
    messages: [
      { id: 'm1', role: 'user', text: '初始问题' },
      { id: 'm2', role: 'agent', status: 'completed', engine, text: '初始回复' },
    ],
  };
  const connections = [
    {
      id: 'codex',
      name: 'Codex',
      enabled: true,
      found: true,
      available: true,
      protocol: 'codex',
      models: ['gpt-5'],
      capabilities: { image: true, skills: true, mcp: true, executionModes: ['read-only', 'project', 'full'] },
    },
  ];
  const posts = [];
  let attSeq = 0;

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(WEB + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({ path: file })
        : route.fulfill({ status: 404 });
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    const body = req.method() === 'POST' || req.method() === 'PATCH' ? (req.postDataJSON() || {}) : {};
    if (req.method() === 'POST') posts.push({ key, body });

    if (key === 'state') {
      return route.fulfill({
        json: {
          sessions: { s1: session },
          tasks: {},
          workflows: {},
          ui: {},
          settings: { defaultEngine: engine, defaultProject: project, defaultExecutionMode: 'project' },
          projects: { p1: { id: 'p1', path: project, label: 'CompactFollowUp' } },
          connections: Object.fromEntries(connections.map((c) => [c.id, c])),
          engines: connections,
          prompts: [],
        },
      });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: [session] } });
    if (key === 'sessions/s1') return route.fulfill({ json: session });
    if (key === 'connections') return route.fulfill({ json: { connections } });
    if (key === 'projects') return route.fulfill({ json: { projects: [{ id: 'p1', path: project, label: 'CompactFollowUp' }] } });
    if (key === 'tasks') return route.fulfill({ json: { tasks: [] } });
    if (key === 'workflows') return route.fulfill({ json: { workflows: [] } });
    if (key === 'spaces') return route.fulfill({ json: { spaces: [] } });
    if (key === 'teams') return route.fulfill({ json: { teams: [] } });
    if (key === 'prompts') return route.fulfill({ json: { prompts: [] } });
    if (key === 'schedules') return route.fulfill({ json: { schedules: [] } });
    if (key === 'resource-profiles') return route.fulfill({ json: { roles: [], prompts: [] } });
    if (key === 'capability-catalog' || key === 'capability-catalog/prepare') {
      return route.fulfill({ json: { engine, project, status: 'ready', skills: [], mcp: [] } });
    }
    if (key === 'commands') {
      return route.fulfill({
        json: {
          engine,
          sessionId: url.searchParams.get('sessionId') || null,
          identity: 'e2e-cat-id',
          binding: { nativeSessionId: 'native_s1', project, accountConnectionId: 'local-native', executionMode: 'project' },
          commands: [
            { name: 'compact', kind: 'native', advertised: true, supported: true, enabled: true, argumentHint: '[可选]' },
            { name: 'fork', kind: 'native', supported: true, enabled: true },
            { name: 'goal', kind: 'native', nativeRpc: true, supported: true, enabled: true, draftArgument: 'objective' },
          ],
        },
      });
    }
    if (req.method() === 'GET' && /^files\/a_[a-f0-9]{16}$/.test(key)) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
    if (req.method() === 'POST' && key === 'sessions/s1/attachments') {
      attSeq += 1;
      return route.fulfill({
        json: {
          id: 'a_' + String(attSeq).padStart(16, '0'),
          sessionId: 's1',
          name: body.name || 'shot.png',
          kind: 'image',
          mime: body.mime || 'image/png',
          size: TINY_PNG.length,
        },
      });
    }
    if (req.method() === 'POST' && key === 'sessions/s1/commands') {
      if (typeof opts.onCommand === 'function') {
        const custom = await opts.onCommand(body);
        if (custom) return route.fulfill({ json: custom });
      }
      return route.fulfill({ json: { session, command: { name: body.command, status: 'completed' } } });
    }
    if (req.method() === 'POST' && key === 'sessions/s1/tasks') {
      const task = { id: 't_' + posts.length, sessionId: 's1', status: 'queued', engine: body.engine || engine, input: body };
      return route.fulfill({ json: { task, session } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto(origin + '/#/task/s1', { waitUntil: 'domcontentloaded' });
  const input = page.locator('.th-composer textarea.cmp-input').first();
  await input.waitFor({ timeout: 10000 });
  await page.evaluate(() => document.fonts.ready);
  return { page, input, pageErrors, posts, session };
}

test('Real Chrome E2E: /native:compact multiline + attached PNG (screenshot 1 repro) compacts first then auto-submits text and image', browserOpts, async (t) => {
  let releaseCompact;
  const compactStarted = new Promise((resolve) => {
    t._notifyCompactStarted = resolve;
  });
  const { page, input, pageErrors, posts, session } = await createE2E(t, {
    onCommand: async (body) => {
      t._notifyCompactStarted(body);
      await new Promise((resolve) => { releaseCompact = resolve; });
      return { session, command: { name: body.command, status: 'completed' } };
    },
  });

  // Attach real PNG image via file input
  const fileInput = page.locator('.th-composer input.cmp-file-input');
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/attachments')),
    fileInput.setInputFiles({ name: 'bug-screenshot.png', mimeType: 'image/png', buffer: TINY_PNG }),
  ]);
  await page.locator('.th-composer .cmp-file.is-image').waitFor();

  const rawDraft = '/native:compact\n多行说明第一行\n第二行';
  await input.fill(rawDraft);
  await page.locator('.th-composer [data-cmp="send"]').click();

  // Wait for standalone compact RPC to be in-flight
  const compactBody = await compactStarted;
  assert.equal(compactBody.command, 'compact');
  assert.equal(compactBody.argument, undefined, 'compact RPC must not include follow-up text as argument');
  assert.equal(compactBody.attachments, undefined, 'compact RPC must not include attachments');

  // While compact is running: NO error banner, draft + image chip stay intact, no task posted yet
  assert.equal(await page.locator('.th-composer .cmp-error:not([hidden])').count(), 0);
  assert.equal(await input.inputValue(), rawDraft);
  assert.equal(await page.locator('.th-composer .cmp-file.is-image').count(), 1);
  assert.equal(posts.some((p) => p.key === 'sessions/s1/tasks'), false);

  // Complete compact -> follow-up task with multiline text + PNG submits automatically
  const taskResponse = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/tasks'));
  releaseCompact();
  await taskResponse;

  await page.waitForFunction(() => document.querySelector('.th-composer textarea.cmp-input')?.value === '');
  assert.equal(await page.locator('.th-composer .cmp-file.is-image').count(), 0);
  assert.equal(await page.locator('.th-composer .cmp-error:not([hidden])').count(), 0);

  const cmdIdx = posts.findIndex((p) => p.key === 'sessions/s1/commands');
  const taskIdx = posts.findIndex((p) => p.key === 'sessions/s1/tasks');
  assert.ok(cmdIdx >= 0 && taskIdx > cmdIdx, 'compact RPC precedes follow-up task POST');
  assert.equal(posts[taskIdx].body.text, '多行说明第一行\n第二行');
  assert.deepEqual(posts[taskIdx].body.attachments, ['a_0000000000000001']);
  assert.deepEqual(pageErrors, []);
});

test('Real Chrome E2E: single-line /compact 请继续排查 compacts then auto-sends follow-up, and subsequent sends work', browserOpts, async (t) => {
  const { page, input, pageErrors, posts } = await createE2E(t);

  await input.fill('/compact 请继续排查');
  const taskResponse = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/tasks'));
  await page.keyboard.press('Enter');
  await taskResponse;
  await page.waitForFunction(() => document.querySelector('.th-composer textarea.cmp-input')?.value === '');

  const cmdIdx = posts.findIndex((p) => p.key === 'sessions/s1/commands');
  const taskIdx = posts.findIndex((p) => p.key === 'sessions/s1/tasks');
  assert.ok(cmdIdx >= 0 && taskIdx > cmdIdx);
  assert.equal(posts[cmdIdx].body.command, 'compact');
  assert.equal(posts[cmdIdx].body.argument, undefined);
  assert.equal(posts[taskIdx].body.text, '请继续排查');

  // Standalone /compact still works cleanly without firing a task POST
  await input.fill('/compact');
  const standaloneCmd = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/commands'));
  await page.keyboard.press('Enter');
  await standaloneCmd;
  await page.waitForFunction(() => document.querySelector('.th-composer textarea.cmp-input')?.value === '');
  assert.equal(posts.filter((p) => p.key === 'sessions/s1/commands').length, 2);
  assert.equal(posts.filter((p) => p.key === 'sessions/s1/tasks').length, 1);

  assert.deepEqual(pageErrors, []);
});

test('Real Chrome E2E: compact failure preserves full /native:compact draft + PNG and shows error; guards & isolation remain strict', browserOpts, async (t) => {
  const { page, input, pageErrors, posts, session } = await createE2E(t, {
    onCommand: async (body) => ({ session, command: { name: body.command, status: 'failed', error: '压缩服务繁忙' } }),
  });

  // Attach PNG and trigger failing /native:compact
  const fileInput = page.locator('.th-composer input.cmp-file-input');
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/attachments')),
    fileInput.setInputFiles({ name: 'keep-me.png', mimeType: 'image/png', buffer: TINY_PNG }),
  ]);
  await page.locator('.th-composer .cmp-file.is-image').waitFor();

  const rawDraft = '/native:compact\n失败时必须完整保留草稿\n第二行';
  await input.fill(rawDraft);
  const cmdResponse = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/sessions/s1/commands'));
  await page.locator('.th-composer [data-cmp="send"]').click();
  await cmdResponse;

  const errBanner = page.locator('.th-composer .cmp-error:not([hidden])');
  await errBanner.waitFor();
  assert.match(await errBanner.innerText(), /压缩服务繁忙/);
  assert.equal(await input.inputValue(), rawDraft);
  assert.equal(await page.locator('.th-composer .cmp-file.is-image').count(), 1);
  assert.equal(posts.some((p) => p.key === 'sessions/s1/tasks'), false);

  // /native:goal with attached PNG stays strictly rejected
  const beforePosts = posts.length;
  await input.fill('/native:goal 测试目标');
  await page.locator('.th-composer [data-cmp="send"]').click();
  await errBanner.waitFor();
  assert.match(await errBanner.innerText(), /请单独执行原生命令，草稿和所选资源已保留/);
  assert.equal(await input.inputValue(), '/native:goal 测试目标');
  assert.equal(await page.locator('.th-composer .cmp-file.is-image').count(), 1);
  assert.equal(posts.length, beforePosts);

  // /compact /compact is rejected safely
  await input.fill('/compact /compact');
  await page.locator('.th-composer [data-cmp="send"]').click();
  await errBanner.waitFor();
  assert.match(await errBanner.innerText(), /请勿在 \/compact 后重复输入 \/compact/);
  assert.equal(posts.length, beforePosts);

  // /fork with prose/attachment stays strictly isolated
  await input.fill('/fork 附带内容');
  await page.locator('.th-composer [data-cmp="send"]').click();
  await errBanner.waitFor();
  assert.match(await errBanner.innerText(), /\/fork 需要单独输入/);
  assert.equal(posts.length, beforePosts);

  assert.deepEqual(pageErrors, []);
});
