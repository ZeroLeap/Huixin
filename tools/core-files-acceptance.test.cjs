'use strict';

// Real v05 page -> real HTTP/SSE -> real Relay/scheduler, with an in-process
// synthetic adapter. Temp data and random localhost port only. No agent CLI, model,
// credentials, existing sessions or daily instance. Browser traffic is allowlisted.
// Git comparison tests use a new temporary repository and an explicitly
// isolated Git configuration; only allowlisted read commands reach production.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const child = require('node:child_process');
const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const GIT = process.env.MH_GIT_PATH || 'git', gitRoots = new Set();
const nativeExecFile = child.execFile, nativeSpawnSync = child.spawnSync;
// Install before loading production modules: only this empty-profile browser
// and the guarded temporary-repository Git reads may start child processes.
const nativeSpawn = child.spawn;
child.spawn = function guardedSpawn(command, args, options) {
  assert.equal(path.resolve(command).toLowerCase(), path.resolve(CHROME).toLowerCase(), 'NO_CLI_OR_OTHER_PROCESS');
  return nativeSpawn.call(this, command, args, options);
};
for (const name of ['spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
  child[name] = () => { throw Error('NO_NATIVE_PROCESS_' + name); };
}
child.execFile = function guardedGit(command, args, options, callback) {
  assert.equal(path.resolve(command).toLowerCase(), path.resolve(GIT).toLowerCase(), 'NO_OTHER_EXECUTABLE');
  const at = args.indexOf('-C'), root = at >= 0 && path.resolve(args[at + 1]).toLowerCase();
  assert.ok(root && gitRoots.has(root), 'Git cwd must be this test temporary repository');
  assert.ok(['rev-parse', 'merge-base', 'ls-tree', 'ls-files', 'cat-file'].includes(args[at + 2]), 'Only read-only Git commands are allowed');
  assert.equal(options.env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(options.env.GIT_CONFIG_GLOBAL, process.platform === 'win32' ? 'NUL' : os.devNull);
  return nativeExecFile(command, args, options, callback);
};
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw Error('synthetic condition timed out'); await new Promise(r => setTimeout(r, 10)); }
};

async function fixture(t, settings = {}, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-core-files-'));
  const project = path.join(dir, 'project'); fs.mkdirSync(project);
  let gitOptions;
  if (config.git) {
    assert.ok(GIT === 'git' || fs.existsSync(GIT), 'The explicitly selected Git executable exists');
    gitRoots.add(path.resolve(project).toLowerCase());
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : os.devNull,
      GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : os.devNull, GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: path.join(dir, 'empty-hooks') };
    const prepareGit = args => {
      assert.ok(gitRoots.has(path.resolve(project).toLowerCase()));
      assert.ok(['init', 'add', 'commit', 'update-ref'].includes(args[0]));
      const result = nativeSpawnSync(GIT, ['-c', 'user.name=Synthetic Fixture', '-c', 'user.email=synthetic@example.invalid', ...args], { cwd: project, env, encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, 0, 'Temporary Git fixture command succeeds: ' + args[0]);
    };
    prepareGit(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(project, 'tracked.txt'), 'BASE_CONTENT\n');
    prepareGit(['add', '--', 'tracked.txt']); prepareGit(['commit', '-q', '-m', 'synthetic base']);
    prepareGit(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    fs.writeFileSync(path.join(project, 'committed.txt'), 'BRANCH_COMMIT_ONLY\n');
    prepareGit(['add', '--', 'committed.txt']); prepareGit(['commit', '-q', '-m', 'synthetic branch commit']);
    fs.writeFileSync(path.join(project, 'tracked.txt'), 'WORKSPACE_CURRENT_ONLY\n');
    fs.writeFileSync(path.join(project, 'untracked.txt'), 'SAFE_UNTRACKED_ONLY\n');
    gitOptions = { gitCommand: GIT, env };
  }
  const nativeRoot = path.join(dir, 'synthetic-native');
  if (config.native) {
    fs.mkdirSync(nativeRoot); fs.writeFileSync(path.join(project, 'native file.txt'), 'NATIVE_SOURCE_BOUND_CURRENT_BYTES');
    fs.writeFileSync(path.join(nativeRoot, 'rollout-synthetic.jsonl'), [
      { type: 'session_meta', payload: { id: 'synthetic-native-file-thread', cwd: project, timestamp: '2026-11-15T00:00:00Z' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'SYNTHETIC_NATIVE_FILE_CHAT' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: '[打开历史文件](native%20file.txt)' } },
    ].map(JSON.stringify).join('\n') + '\n');
  }
  const adapters = [], pageErrors = [], external = [], writes = [], blocked = [], reads = [];
  let credentialReads = 0;
  const rows = [{ id: 'codex', name: 'Codex', found: true, versionText: 'synthetic', canSteer: true }].concat(config.extraEngines || []);
  const scanner = { peek: () => rows, scan: async () => rows, scanHarnessesAsync: async () => [], commandFor: async () => 'synthetic-never-executed',
    subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error('NO_CREDENTIAL_READ'); };
  const relay = createRelay({ dataDir: path.join(dir, 'data'), artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [],
    libraryHome: path.join(dir, 'empty-home'), integrationEnv: {},
    nativeHistory: { home: path.join(dir, 'empty-home'), roots: { codex: config.native ? [nativeRoot] : [], grok: [], claude: [], kimi: [], pi: [], kimi2: [], dsh: [] }, cacheMs: 0 },
    modelSourceVault: vault, engineScanner: scanner, harnessScanner: scanner,
    git: gitOptions || { run: async () => ({ ok: false, stderr: 'synthetic' }) },
    resolveEngines: () => rows,
    createGrok() { throw Error('NO_NATIVE_PROCESS'); },
    createCodex(factory) {
      const adapter = { turn: null, turnStarts: 0, interrupts: 0, interruptAck: null, canSteer: true, steers: [], pendingSteer: null,
        async start() {}, async initialize() {},
        async threadStart() { return { thread: { id: 'synthetic-native-' + adapters.indexOf(adapter) } }; },
        async threadResume(p) { return { thread: { id: p.threadId } }; },
        async close() {
          adapter.ack();
          if (adapter.pendingSteer) adapter.rejectSteer(Object.assign(Error('synthetic cleanup'), { rpcError: { code: -32602 } }));
          adapter.end('interrupted');
        },
        turnInterrupt() { adapter.interrupts++; return new Promise(resolve => { adapter.interruptAck = resolve; }); },
        turnSteer(input) { adapter.steers.push(input); return new Promise((resolve, reject) => { adapter.pendingSteer = { resolve, reject, expectedTurnId: input.expectedTurnId }; }); },
        acceptSteer(reply) {
          assert.ok(adapter.pendingSteer);
          const pending = adapter.pendingSteer;
          // Stable TurnSteerResponse requires the exact original turn ID. Keep
          // that ID even if the turn finishes before this deferred ACK arrives.
          pending.resolve(reply === undefined ? { turnId: pending.expectedTurnId } : reply);
          adapter.pendingSteer = null;
        },
        rejectSteer(error) { assert.ok(adapter.pendingSteer); adapter.pendingSteer.reject(error); adapter.pendingSteer = null; },
        ack() { if (adapter.interruptAck) { adapter.interruptAck({}); adapter.interruptAck = null; } },
        runTurn(p) {
          const id = 'synthetic-turn-' + adapters.indexOf(adapter) + '-' + (++adapter.turnStarts);
          return new Promise(resolve => {
            adapter.turn = { id, threadId: p.threadId, resolve };
            adapter.emit('turn/started', { turn: { id, status: 'inProgress' } });
          });
        },
        emit(method, params) {
          assert.ok(adapter.turn, 'the synthetic turn exists');
          factory.onEvent({ type: 'notification', method, params: { threadId: adapter.turn.threadId, turnId: adapter.turn.id, ...params } });
        },
        diagnostic(httpStatus) { adapter.emit('error', { normalized: { errorInfo: {
          category: 'rate_limit', httpStatus, retryable: true, attempts: 2, executionEnded: null,
        } } }); },
        end(status = 'completed', extra = {}) {
          if (!adapter.turn) return;
          const turn = adapter.turn;
          adapter.emit('turn/completed', { turn: { id: turn.id, status } });
          adapter.turn = null;
          turn.resolve({ status, text: 'RECEIVED_OUTPUT', turnId: turn.id,
            completed: { id: turn.id, status }, executionEnded: true, ...extra });
        },
      };
      adapters.push(adapter); return adapter;
    },
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.patchSettings(settings);
  relay.createProject({ path: project, label: 'SYNTHETIC_PROJECT' });
  const session = relay.createSession({ project, engine: 'codex', title: 'SYNTHETIC_FILES' });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '../v05'), port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  t.after(async () => {
    if (browser) await browser.close();
    for (const adapter of adapters) { adapter.ack(); adapter.end('interrupted'); }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await relay.close();
    assert.equal(credentialReads, 0);
    const resolved = path.resolve(dir);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('mh-core-files-'));
    fs.rmSync(resolved, { recursive: true, force: true });
    gitRoots.delete(path.resolve(project).toLowerCase());
  });
  browser = await chromium.launch({ executablePath: CHROME, headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = request.method();
    if (method === 'POST' && url.pathname === '/api/sessions') return route.continue();
    if (method === 'GET' && /^\/api\/(state|health|settings|sessions(?:\/[^/]+(?:\/(events|file|project-files|project-tree|artifacts|git-diff|native-history))?)?|native-sessions(?:\/[^/]+(?:\/(messages|file))?)?|tasks(?:\/[^/]+(?:\/revert\/preview)?)?|artifacts\/[^/]+\/content|workflows|prompts|events|open-targets)$/.test(url.pathname)) {
      reads.push(url.pathname + url.search); return route.continue();
    }
    if (method !== 'GET' && /^\/api\/(settings|native-sessions\/[^/]+\/reference|sessions\/[^/]+(?:\/(tasks|stop|queue|steer(?:\/resolve)?))?|tasks\/[^/]+\/(cancel|queued|prioritize|steer(?:\/resolve)?|revert(?:\/preview)?))$/.test(url.pathname)) {
      writes.push(method + ' ' + url.pathname); return route.continue();
    }
    blocked.push(method + ' ' + url.pathname);
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not available in isolated acceptance"}' });
  });
  const page = await context.newPage(); page.setDefaultTimeout(6000);
  page.on('pageerror', err => pageErrors.push(err.message));
  async function open() {
    await page.goto(origin + '/#/task/' + encodeURIComponent(session.id));
    await page.waitForFunction(id => window.MH && MH.model && MH.model.ready && !!MH.model.session(id), session.id);
  }
  await open();
  async function send() {
    const input = page.locator('textarea.cmp-input'); await input.fill('SYNTHETIC_INPUT'); await input.press('Enter');
    try { await until(() => adapters[0]?.turn); }
    catch (error) { throw Error(error.message + '; composer=' + JSON.stringify(await page.locator('.cmp-error').allInnerTexts()) + '; tasks=' + JSON.stringify(Object.values(relay.store.state.tasks).map(x => [x.status, x.error]))); }
    await page.waitForFunction(() => document.querySelector('textarea.cmp-input')?.value === '');
    return adapters[0];
  }
  return { relay, session, page, send, open, writes, reads, pageErrors, external, dir, project, adapters, blocked };
}

const options = { timeout: 30000, skip: !fs.existsSync(CHROME) && 'Chrome not found; set MH_CHROME_PATH' };

async function completeFileTurn(f, text, file = 'result.md', content = 'SYNTHETIC_FILE_CONTENT') {
  const adapter = await f.send();
  const absolute = path.join(f.project, file); fs.mkdirSync(path.dirname(absolute), { recursive: true }); fs.writeFileSync(absolute, content);
  adapter.emit('item/completed', { item: { id: 'synthetic-file-' + adapter.turnStarts, type: 'fileChange', status: 'completed',
    changes: [{ path: file, kind: 'add', diff: '--- /dev/null\n+++ b/' + file + '\n@@ -0,0 +1 @@\n+' + content + '\n' }] } });
  adapter.end('completed', { text });
  await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.locator('.am:not(.is-live)').last().waitFor();
  return adapter;
}

test('launcher searches partial file names inside the active project and opens a keyboard selection', options, async t => {
  const f = await fixture(t);
  fs.mkdirSync(path.join(f.project,'notes'));
  fs.writeFileSync(path.join(f.project,'notes','partial-diary.md'),'PANEL_SEARCH_RESULT');
  fs.mkdirSync(path.join(f.project,'.ssh'));
  fs.writeFileSync(path.join(f.project,'.ssh','partial-secret.md'),'SYNTHETIC_PRIVATE');
  await f.page.locator('[data-action="th-panel"]').click();
  await f.page.locator('[data-action="pn-add"]').click();
  const input = f.page.locator('[data-pw-search] input');
  try { await input.fill('diar'); } catch (err) { throw Error(err.message + '\nPanel: '+await f.page.locator('#panel-slot').innerText()+'\n'+f.pageErrors.join('\n')); }
  const result = f.page.locator('[data-pw="search-file"][data-file="notes/partial-diary.md"]');
  try { await result.waitFor(); } catch (err) { throw Error(err.message + '\nPanel: '+await f.page.locator('#panel-slot').innerText()+'\n'+JSON.stringify({errors:f.pageErrors,reads:f.reads})); }
  await input.press('ArrowDown');
  assert.equal(await result.getAttribute('aria-selected'),'true');
  await input.press('Enter');
  await f.page.locator('.pn-body').getByText('PANEL_SEARCH_RESULT',{exact:true}).waitFor();
  await f.page.locator('[data-action="pn-add"]').click();
  await input.fill('partial');
  await result.waitFor();
  assert.equal(await f.page.getByRole('option',{name:/secret/}).count(),0);
  await result.click();
  await f.page.locator('.pn-body').getByText('PANEL_SEARCH_RESULT',{exact:true}).waitFor();
  assert.equal(f.page.url().endsWith('/#/task/' + f.session.id),true);
  assert.deepEqual(f.pageErrors,[]);
});

test('side chat receives its own streamed reply without changing the main conversation or draft', options, async t => {
  const f = await fixture(t);
  const main = f.page.locator('textarea.cmp-input');
  await main.fill('SYNTHETIC_MAIN_DRAFT');
  await f.page.locator('[data-action="th-panel"]').click();
  await f.page.locator('[data-action="pn-add"]').click();
  await f.page.locator('[data-pw="side-new"]').click();
  const form = f.page.locator('.pw-side-form');
  const input = form.locator('textarea');
  await input.fill('SYNTHETIC_SIDE_TASK');
  await form.locator('button').click();
  await until(() => f.adapters[0]?.turn);
  f.adapters[0].end('completed',{text:'SYNTHETIC_SIDE_ANSWER'});
  await f.page.locator('.pw-transcript').getByText('SYNTHETIC_SIDE_ANSWER',{exact:true}).waitFor();
  assert.equal(await main.inputValue(),'SYNTHETIC_MAIN_DRAFT');
  assert.equal(f.page.url().endsWith('/#/task/' + f.session.id),true);
  const owner = Object.values(f.relay.store.state.sessions).find(s => s.messages.some(m => m.text === 'SYNTHETIC_SIDE_ANSWER'));
  assert.equal(owner.parentSessionId,f.session.id);
  assert.equal(owner.panelSideChatOf,f.session.id);
  const visibleKids = await f.page.evaluate(id => MH.model.agentProjection(MH.model.session(id)).kids.map(k => k.id), f.session.id);
  assert.equal(visibleKids.includes(owner.id),false);
  assert.deepEqual(f.pageErrors,[]);
});

test('generated file body link uses actual owner-bound HTTP and opens the same disk content in the right panel', options, async t => {
  const f = await fixture(t);
  await completeFileTurn(f, '文件已生成：[打开结果](result.md)');
  const link = f.page.locator('.am .is-path[data-path="result.md"]').first(); await link.waitFor();
  const response = f.page.waitForResponse(r => new URL(r.url()).pathname === '/api/sessions/' + f.session.id + '/file', { timeout: 2000 });
  await link.click();
  const loaded = await response;
  assert.equal(loaded.status(), 200);
  assert.equal(new URL(loaded.url()).searchParams.get('path'), 'result.md');
  await f.page.locator('.pn-body').getByText('SYNTHETIC_FILE_CONTENT', { exact: true }).waitFor();
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

async function openManagedChild(f, childId) {
  if (!await f.page.locator('[data-action="pn-add"]').isVisible()) await f.page.locator('[data-action="th-panel"]').click();
  await f.page.locator('[data-action="pn-add"]').click();
  await f.page.locator('[data-pw="builtin"][data-tab="agents"]').click();
  await f.page.locator('[data-action="pn-agent"][data-sid="' + childId + '"]').click();
  await f.page.locator('.ag-view').waitFor();
}

test('a child body link and completion card open the child copy when the parent has the same filename', options, async t => {
  const f = await fixture(t);
  await completeFileTurn(f, '父文件：[打开父结果](result.md)', 'result.md', 'PARENT_COPY_ONLY');
  const childProject = path.join(f.dir, 'isolated-child'); fs.mkdirSync(childProject);
  fs.writeFileSync(path.join(childProject, 'result.md'), 'CHILD_COPY_ONLY');
  fs.writeFileSync(path.join(childProject, 'child-other.md'), 'CHILD_OTHER_ONLY');
  const child = f.relay.createSession({ project: f.project, engine: 'codex', title: 'SYNTHETIC_CHILD', parentSessionId: f.session.id });
  // Persisted synthetic child identity: createSession currently requires the
  // same cwd. This exercises owner-bound viewing of an isolated child record,
  // and does not claim the product already provisions separate workspaces.
  child.project = childProject;
  child.messages.push({ id: 'synthetic-child-message', role: 'agent', engine: 'codex', status: 'completed', createdAt: new Date().toISOString(),
    text: '子文件：[打开子结果](result.md)', execution: { items: [{ id: 'child-write', type: 'fileChange', status: 'completed',
      files: [{ path: 'result.md', diff: '--- /dev/null\n+++ b/result.md\n@@ -0,0 +1 @@\n+CHILD_COPY_ONLY\n' },
        { path: 'child-other.md', diff: '--- /dev/null\n+++ b/child-other.md\n@@ -0,0 +1 @@\n+CHILD_OTHER_ONLY\n' }] },
      { id: 'child-read', type: 'read', status: 'completed', locations: [{ path: 'result.md', line: 1 }] }], thoughts: [] } });
  f.relay.saveNow();
  await f.page.reload();
  await f.page.waitForFunction(id => window.MH && !!MH.model?.session(id), child.id);
  for (const selector of ['.ag-agent .is-path[data-path="result.md"]', '.ag-agent .am-ed-file[data-path="result.md"]']) {
    await openManagedChild(f, child.id);
    if (selector.includes('.am-ed-file')) {
      const toggle = f.page.locator('.ag-agent .am-ed-main').first();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    }
    await f.page.locator(selector).first().click();
    await f.page.locator('.pn-body').getByText('CHILD_COPY_ONLY', { exact: true }).waitFor();
    assert.equal(await f.page.locator('.pn-body').getByText('PARENT_COPY_ONLY', { exact: true }).count(), 0);
  }
  await openManagedChild(f, child.id);
  await f.page.locator('.ag-agent .am-changes [data-action="th-open-changes"]').first().click();
  await f.page.locator('.pn-body [data-action="pn-ch-pick-file"][data-path="child-other.md"]').waitFor();
  assert.equal(await f.page.locator('.pn-body .pn-ch-count').innerText(), '2');
  assert.equal(new URL(f.page.url()).hash, '#/task/' + f.session.id, 'viewing child changes keeps the parent route');
  await openManagedChild(f, child.id);
  let process = f.page.locator('.ag-agent .am-process-head');
  if (await process.getAttribute('aria-expanded') !== 'true') await process.click();
  await f.page.waitForFunction(() => document.querySelector('.ag-agent .am-process-head')?.getAttribute('aria-expanded') === 'true');
  const readLink = f.page.locator('.ag-agent .pr-row').filter({ hasText: '读取' }).locator('[data-action="th-open-file"]').first();
  await readLink.click();
  await f.page.locator('.pn-body').getByText('CHILD_COPY_ONLY', { exact: true }).waitFor();
  assert.match(await f.page.locator('.pn-body').innerText(), /定位第 1 行/);
  await openManagedChild(f, child.id);
  process = f.page.locator('.ag-agent .am-process-head');
  if (await process.getAttribute('aria-expanded') !== 'true') await process.click();
  await f.page.waitForFunction(() => document.querySelector('.ag-agent .am-process-head')?.getAttribute('aria-expanded') === 'true');
  const write = f.page.locator('.ag-agent .pr-row').filter({ hasText: '修改' });
  const head = write.locator('.pr-head'); if (await head.getAttribute('aria-expanded') !== 'true') await head.click();
  await write.locator('.pr-detail [data-action="th-open-file"][data-path="child-other.md"]').click();
  await f.page.locator('.pn-body').getByText('CHILD_OTHER_ONLY', { exact: true }).waitFor();
  assert.ok(f.reads.some(url => url.startsWith('/api/sessions/' + child.id + '/file?')));
  assert.equal(f.reads.some(url => url.startsWith('/api/sessions/' + f.session.id + '/file?')), false);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('reopening a file after a later turn reads the new disk revision without a manual refresh', options, async t => {
  const f = await fixture(t);
  await completeFileTurn(f, '[第一版](result.md)', 'result.md', 'FILE_REVISION_ONE');
  await f.page.locator('.am .is-path[data-path="result.md"]').first().click();
  await f.page.locator('.pn-body').getByText('FILE_REVISION_ONE', { exact: true }).waitFor();
  await completeFileTurn(f, '[第二版](result.md)', 'result.md', 'FILE_REVISION_TWO');
  await f.page.locator('.am .is-path[data-path="result.md"]').last().click();
  await f.page.locator('.pn-body').getByText('FILE_REVISION_TWO', { exact: true }).waitFor();
  assert.equal(await f.page.locator('.pn-body').getByText('FILE_REVISION_ONE', { exact: true }).count(), 0);
  assert.ok(f.reads.filter(url => url.startsWith('/api/sessions/' + f.session.id + '/file?')).length >= 2);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('actual revert restores disk bytes and reopening the same file shows those restored bytes', options, async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.project, 'result.md'), 'ORIGINAL_BEFORE_TURN');
  f.relay.patchSettings({ autoCollectArtifacts: true, executionMode: 'project' });
  f.relay.patchSession(f.session.id, { executionMode: 'project' });
  await f.page.reload(); await f.page.waitForFunction(id => MH.model?.session(id)?.executionMode === 'project', f.session.id);
  await completeFileTurn(f, '[修改后的文件](result.md)', 'result.md', 'CHANGED_BY_SYNTHETIC_TURN');
  await f.page.locator('.am .is-path[data-path="result.md"]').first().click();
  await f.page.locator('.pn-body').getByText('CHANGED_BY_SYNTHETIC_TURN', { exact: true }).waitFor();
  await f.page.locator('.am [data-action="th-revert"]').click();
  const dialog = f.page.locator('[role="dialog"].rv-modal'); await dialog.waitFor();
  const response = f.page.waitForResponse(r => /\/api\/tasks\/[^/]+\/revert$/.test(new URL(r.url()).pathname));
  await dialog.locator('[data-ok]').click();
  assert.equal((await response).status(), 200);
  assert.equal(fs.readFileSync(path.join(f.project, 'result.md'), 'utf8'), 'ORIGINAL_BEFORE_TURN');
  await dialog.waitFor({ state: 'detached' });
  await f.page.locator('.am .is-path[data-path="result.md"]').first().click();
  await f.page.locator('.pn-body').getByText('ORIGINAL_BEFORE_TURN', { exact: true }).waitFor();
  await f.page.locator('.am .am-ed-main[aria-expanded="false"]').click();
  const snapshot = f.page.locator('.am [data-action="th-open-file-snapshot"]').first();
  await snapshot.waitFor(); await snapshot.click();
  await f.page.locator('.pn-body').getByText('CHANGED_BY_SYNTHETIC_TURN', { exact: true }).waitFor();
  assert.match(await f.page.locator('.pn-body').innerText(), /已保存的产物快照，不代表当前磁盘内容/);
  assert.equal(fs.readFileSync(path.join(f.project, 'result.md'), 'utf8'), 'ORIGINAL_BEFORE_TURN');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('encoded Chinese paths with spaces, Windows absolute paths and line suffixes remain usable by mouse and keyboard', options, async t => {
  const f = await fixture(t), relative = '资料 目录/中文 文件.txt';
  const absolute = path.join(f.project, relative).replaceAll('\\', '/');
  const text = '[编码路径](<' + encodeURI(relative) + '#L2>)\n\n[空格路径](<' + relative + ':2>)\n\n[绝对路径](<' + absolute + '#L2>)';
  await completeFileTurn(f, text, relative, 'FIRST_LINE\nTARGET_SECOND_LINE\nTHIRD_LINE');
  for (const [label, keyboard] of [['编码路径', false], ['空格路径', true], ['绝对路径', false]]) {
    const link = f.page.locator('.am .is-path').filter({ hasText: label }); await link.waitFor();
    assert.equal(await link.getAttribute('data-line'), '2');
    const response = f.page.waitForResponse(r => new URL(r.url()).pathname === '/api/sessions/' + f.session.id + '/file');
    if (keyboard) { await link.focus(); await link.press('Enter'); } else await link.click();
    const loaded = await response;
    assert.equal(loaded.status(), 200); assert.equal(new URL(loaded.url()).searchParams.get('path'), relative);
    await f.page.locator('.pn-body').getByText('TARGET_SECOND_LINE', { exact: true }).waitFor();
    assert.match(await f.page.locator('.pn-body').innerText(), /定位第 2 行/);
  }
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('file actions explain private, missing, out-of-project and unsupported binary targets without exposing bytes', options, async t => {
  const f = await fixture(t), privateSentinel = 'SYNTHETIC_PRIVATE_BYTES_MUST_NOT_RENDER', outsideSentinel = 'SYNTHETIC_OUTSIDE_BYTES_MUST_NOT_RENDER';
  fs.writeFileSync(path.join(f.project, '.env'), privateSentinel);
  fs.writeFileSync(path.join(f.dir, 'outside.md'), outsideSentinel);
  fs.writeFileSync(path.join(f.project, 'binary.pdf'), Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 0xff]));
  await completeFileTurn(f, '[私密](.env)\n\n[不存在](missing.md)\n\n[越界](../outside.md)\n\n[二进制](binary.pdf)');
  for (const [label, status, reason] of [['私密', 403, /私密配置/], ['不存在', 404, /不存在/], ['二进制', 200, /不能在这里预览/]]) {
    const response = f.page.waitForResponse(r => new URL(r.url()).pathname === '/api/sessions/' + f.session.id + '/file');
    await f.page.locator('.am .is-path').filter({ hasText: label }).click();
    const loaded = await response;
    assert.equal(loaded.status(), status);
    assert.doesNotMatch(await loaded.text(), new RegExp(privateSentinel + '|' + outsideSentinel));
    await f.page.waitForFunction(pattern => new RegExp(pattern).test(document.querySelector('.pn-body')?.innerText || ''), reason.source);
  }
  const before = f.reads.filter(url => url.startsWith('/api/sessions/' + f.session.id + '/file?')).length;
  await f.page.locator('.am .is-path').filter({ hasText: '越界' }).click();
  await f.page.getByText(/文件路径不在所属项目目录内/).waitFor();
  assert.equal(f.reads.filter(url => url.startsWith('/api/sessions/' + f.session.id + '/file?')).length, before);
  const backendGuard = await f.page.request.get(new URL('/api/sessions/' + f.session.id + '/file?path=' + encodeURIComponent('../outside.md'), f.page.url()).href);
  assert.ok([400, 403].includes(backendGuard.status()));
  assert.doesNotMatch(await backendGuard.text(), new RegExp(outsideSentinel));
  assert.doesNotMatch(await f.page.locator('body').innerText(), new RegExp(privateSentinel + '|' + outsideSentinel));
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('confirmed paths without a diff remain counted and listed while failed writes stay separate attempts', options, async t => {
  const f = await fixture(t), adapter = await f.send();
  fs.writeFileSync(path.join(f.project, 'no-diff.md'), 'CONFIRMED_WITHOUT_DIFF');
  adapter.emit('item/completed', { item: { id: 'successful-empty-diff', type: 'fileChange', status: 'completed',
    changes: [{ path: 'no-diff.md', kind: 'update', diff: '' }] } });
  adapter.emit('item/completed', { item: { id: 'failed-write-attempt', type: 'fileChange', status: 'failed',
    changes: [{ path: 'failed.md', kind: 'add', diff: '' }] } });
  adapter.end('failed', { text: '一处成功，一处写入失败。', error: { message: 'SYNTHETIC_WRITE_REJECTED' },
    errorInfo: { category: 'runtime', executionEnded: true, retryable: false } });
  await until(() => !f.relay.getSession(f.session.id).busy);
  const card = f.page.locator('.am .am-changes'); await card.waitFor();
  assert.match(await card.innerText(), /改动了 1 个文件/);
  const filesToggle = card.locator('.am-ed-main');
  assert.equal(await filesToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await card.locator('.am-ed-file').count(), 0);
  await filesToggle.click();
  assert.equal(await filesToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await card.locator('.am-ed-file[data-path="no-diff.md"]').count(), 1);
  assert.equal(await card.locator('.am-ed-file[data-path="failed.md"]').count(), 0);
  await filesToggle.click();
  assert.equal(await filesToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await card.locator('.am-ed-list').count(), 0);
  const attempts = f.page.locator('.am-attempts-toggle');
  assert.equal(await attempts.getAttribute('aria-expanded'), 'false');
  await attempts.click();
  assert.equal(await attempts.getAttribute('aria-expanded'), 'true');
  await f.page.locator('.am-file-attempts').filter({ hasText: 'failed.md' }).waitFor();
  await card.locator('[data-action="th-open-changes"]').first().click();
  const body = f.page.locator('.pn-body'); await body.locator('.pn-ch-count').waitFor();
  assert.equal(await body.locator('.pn-ch-count').innerText(), '1');
  assert.equal(await body.locator('[data-action="pn-ch-pick-file"][data-path="no-diff.md"]').count(), 1);
  assert.equal(await body.locator('[data-action="pn-ch-pick-file"][data-path="failed.md"]').count(), 0);
  assert.match(await body.innerText(), /未提供可显示的差异/);
  assert.match(await body.innerText(), /写入尝试（未确认改动）[\s\S]*failed.md/);
  assert.doesNotMatch(await body.innerText(), /还没有文件改动/);
  await body.locator('[data-action="pn-ch-open-file"][data-path="no-diff.md"]').click();
  await f.page.locator('.pn-body').getByText('CONFIRMED_WITHOUT_DIFF', { exact: true }).waitFor();
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('native history file clicks use the verified source and owner revision instead of the current managed session', options, async t => {
  const f = await fixture(t, {}, { native: true });
  const native = f.page.locator('[data-action="native-session-open"]').first(); await native.waitFor();
  const sourceId = await native.getAttribute('data-native-id');
  await native.click();
  const link = f.page.locator('.is-path').filter({ hasText: '打开历史文件' }); await link.waitFor();
  const response = f.page.waitForResponse(r => new URL(r.url()).pathname === '/api/native-sessions/' + sourceId + '/file');
  await link.click();
  const loaded = await response;
  assert.equal(loaded.status(), 200);
  const url = new URL(loaded.url()), data = await loaded.json();
  assert.equal(url.searchParams.get('path'), 'native file.txt');
  assert.match(url.searchParams.get('sourceRevision'), /^[a-f0-9]{64}$/);
  assert.equal(url.searchParams.get('ownerSessionId'), data.ownerSessionId);
  assert.notEqual(data.ownerSessionId, f.session.id);
  assert.equal(data.sourceId, sourceId);
  await f.page.locator('.pn-body').getByText('NATIVE_SOURCE_BOUND_CURRENT_BYTES', { exact: true }).waitFor();
  assert.match(await f.page.locator('.pn-body').innerText(), /原生会话工作目录的当前磁盘内容/);
  assert.equal(f.adapters.length, 0, 'viewing native file history never creates an engine');
  fs.appendFileSync(path.join(f.dir, 'synthetic-native', 'rollout-synthetic.jsonl'), JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'SYNTHETIC_NEW_NATIVE_REVISION' } }) + '\n');
  const staleResponse = f.page.waitForResponse(r => new URL(r.url()).pathname === '/api/native-sessions/' + sourceId + '/file');
  await link.click();
  assert.equal((await staleResponse).status(), 409);
  await f.page.waitForFunction(() => /原生历史来源已变化/.test(document.querySelector('.pn-body')?.innerText || ''));
  assert.equal(f.adapters.length, 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('Git workspace and branch comparisons use separate real baselines and lazily load the selected file', options, async t => {
  const f = await fixture(t, {}, { git: true });
  await f.page.locator('[data-action="th-panel"]').click();
  await f.page.locator('[data-action="pn-add"]').click();
  try { await f.page.locator('[data-pw="changes"]').click(); }
  catch (error) { throw Error(error.message + '\nPanel: ' + await f.page.locator('#panel-slot').innerText() + '\n' + f.pageErrors.join('\n')); }
  await f.page.locator('[data-action="pn-ch-scope"]').click();
  const workspaceResponse = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/git-diff') && new URL(r.url()).searchParams.get('scope') === 'workspace');
  await f.page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: '当前工作区' }).click();
  const workspace = await workspaceResponse;
  assert.equal(workspace.status(), 200);
  const workspaceData = await workspace.json();
  assert.equal(workspaceData.scope, 'workspace');
  assert.deepEqual(workspaceData.files.map(file => file.path).sort(), ['tracked.txt', 'untracked.txt']);
  await f.page.locator('.pn-body [data-action="pn-git-file"][data-path="tracked.txt"]').waitFor();
  assert.match(await f.page.locator('.pn-body').innerText(), /HEAD.*当前工作区/);
  const detailResponse = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/git-diff') && new URL(r.url()).searchParams.get('path') === 'tracked.txt');
  await f.page.locator('.pn-body [data-action="pn-git-file"][data-path="tracked.txt"]').click();
  const detail = await detailResponse, detailUrl = new URL(detail.url());
  assert.equal(detail.status(), 200);
  assert.equal(detailUrl.searchParams.get('expectedHeadRevision'), workspaceData.headRevision);
  assert.equal(detailUrl.searchParams.get('expectedBaseRevision'), workspaceData.baseRevision);
  assert.equal(detailUrl.searchParams.get('expectedWorkspaceRevision'), workspaceData.workspaceRevision);
  await f.page.locator('.pn-body').getByText('WORKSPACE_CURRENT_ONLY', { exact: true }).waitFor();
  fs.writeFileSync(path.join(f.project, 'untracked.txt'), 'WORKSPACE_CHANGED_AFTER_LIST\n');
  const staleResponse = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/git-diff') && new URL(r.url()).searchParams.get('path') === 'untracked.txt');
  await f.page.locator('.pn-body [data-action="pn-git-file"][data-path="untracked.txt"]').click();
  assert.equal((await staleResponse).status(), 409);
  await f.page.waitForFunction(() => /重新读取比较列表/.test(document.querySelector('.pn-body')?.innerText || ''));
  await f.page.locator('[data-action="pn-ch-scope"]').click();
  const branchResponse = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/git-diff') && new URL(r.url()).searchParams.get('scope') === 'branch');
  await f.page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: '分支提交比较' }).click();
  const branch = await branchResponse;
  assert.equal(branch.status(), 200); assert.equal(new URL(branch.url()).searchParams.get('baseRef'), 'origin/main');
  const branchData = await branch.json();
  assert.equal(branchData.scope, 'branch'); assert.deepEqual(branchData.files.map(file => file.path), ['committed.txt']);
  await f.page.locator('.pn-body [data-action="pn-git-file"][data-path="committed.txt"]').waitFor();
  assert.match(await f.page.locator('.pn-body').innerText(), /merge-base.*HEAD/);
  assert.equal(await f.page.locator('.pn-body [data-action="pn-git-file"][data-path="tracked.txt"]').count(), 0);
  assert.equal(await f.page.locator('.pn-body [data-action="pn-git-file"][data-path="untracked.txt"]').count(), 0);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('scrolling an open right-panel file never flashes, refetches, or jumps during live streaming and preserves scroll on silent disk updates', options, async t => {
  const longLines = Array.from({ length: 220 }, (_, i) => `const line_${i + 1} = "row_${i + 1}_payload";`).join('\n') + '\n';
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.project, 'prior.js'), 'const a = 1;\n');
  fs.writeFileSync(path.join(f.project, 'long-file.js'), longLines);
  // Turn 1 edits prior.js so the session already has an execution file fact (previous s.rev bug trigger).
  const firstAdapter = await f.send('turn 1 edit');
  fs.writeFileSync(path.join(f.project, 'prior.js'), 'const a = 2;\n');
  firstAdapter.emit('item/completed', { item: { id: 'fc-prior', type: 'fileChange', status: 'completed',
    changes: [{ path: 'prior.js', kind: 'update', diff: '@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n' }] } });
  firstAdapter.end('completed', { text: '已更新 [prior.js](prior.js)，请查看 [long-file.js](long-file.js)。' });
  await until(() => !f.relay.getSession(f.session.id).busy);
  await f.page.locator('.am .is-path[data-path="long-file.js"]').first().click();
  await f.page.locator('.pn-tree-preview .cv-l[data-n="200"]').waitFor();

  // Scroll the right file viewer down and watch for any loading flash or DOM replacement.
  await f.page.evaluate(() => {
    const stage = document.querySelector('.pn-tree-preview .pv-stage');
    stage.scrollTop = 320;
    stage.dispatchEvent(new Event('scroll', { bubbles: false }));
    window.__stageRef = stage;
    window.__loadingFlashes = 0;
    const preview = document.querySelector('.pn-tree-preview');
    window.__previewMo = new MutationObserver(() => {
      if (preview.querySelector('.pn-loading')) window.__loadingFlashes++;
    });
    window.__previewMo.observe(preview, { childList: true, subtree: true });
  });
  let fileFetchesDuringStream = 0;
  const onReq = (req) => {
    try {
      const u = new URL(req.url());
      if (u.pathname.endsWith('/file') && u.searchParams.get('path') === 'long-file.js') fileFetchesDuringStream++;
    } catch (_) {}
  };
  f.page.on('request', onReq);

  // Turn 2 streams many s.rev increments (commands, reads, text deltas) without touching long-file.js.
  const secondAdapter = await f.send('turn 2 stream');
  for (let i = 0; i < 8; i++) {
    secondAdapter.emit('item/completed', { item: { id: 'cmd-' + i, type: 'commandExecution', status: 'completed', command: 'git status --short', output: 'M prior.js' } });
    secondAdapter.emit('item/agentMessage/delta', { delta: `chunk ${i} ` });
    await new Promise(r => setTimeout(r, 25));
  }
  await new Promise(r => setTimeout(r, 150));
  const duringStream = await f.page.evaluate(() => {
    const stage = document.querySelector('.pn-tree-preview .pv-stage');
    return { sameNode: stage === window.__stageRef, scrollTop: stage ? stage.scrollTop : -1, flashes: window.__loadingFlashes };
  });
  assert.equal(fileFetchesDuringStream, 0, 'streaming non-write events must not refetch the open file');
  assert.equal(duringStream.sameNode, true, 'open file viewer DOM must stay untouched during streaming');
  assert.equal(duringStream.scrollTop, 320, 'scroll position must remain intact while streaming');
  assert.equal(duringStream.flashes, 0, 'file viewer must never flash a loading state');

  // Now actually update long-file.js on disk and complete Turn 2: silent stale-while-revalidate must update without flashing or jumping to top.
  const updatedLines = longLines.replace('row_1_payload', 'ROW_1_SILENT_UPDATED');
  fs.writeFileSync(path.join(f.project, 'long-file.js'), updatedLines);
  const updatedResp = f.page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/file') && new URL(r.url()).searchParams.get('path') === 'long-file.js');
  secondAdapter.end('completed', { text: '已静默更新 [long-file.js](long-file.js)。' });
  await until(() => !f.relay.getSession(f.session.id).busy);
  assert.equal((await updatedResp).status(), 200);
  await f.page.locator('.pn-tree-preview').getByText('ROW_1_SILENT_UPDATED').waitFor();
  const afterUpdate = await f.page.evaluate(() => {
    if (window.__previewMo) window.__previewMo.disconnect();
    const stage = document.querySelector('.pn-tree-preview .pv-stage');
    return { scrollTop: stage ? stage.scrollTop : -1, flashes: window.__loadingFlashes };
  });
  assert.equal(afterUpdate.flashes, 0, 'silent background refresh must not flash a loading spinner');
  assert.ok(afterUpdate.scrollTop >= 280, `expected scrollTop preserved near 320, got ${afterUpdate.scrollTop}`);
  f.page.off('request', onReq);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});

test('file tree and file tab icons preserve vivid per-type colors and agent switching unlocks read-only native history', options, async t => {
  const f = await fixture(t, { extraEngines: [{ id: 'antigravity', name: 'Antigravity', found: true, versionText: 'synthetic' }] });
  await f.page.setViewportSize({ width: 1500, height: 860 });
  await f.page.evaluate(() => { MH.state.panelW = 640; });
  fs.writeFileSync(path.join(f.project, 'apply-hotfix.cjs'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(f.project, 'run-fix.cmd'), '@echo off\n');
  fs.writeFileSync(path.join(f.project, 'frontend.patch'), '--- a/x\n+++ b/x\n');
  fs.writeFileSync(path.join(f.project, 'manifest.json'), '{"ok":true}\n');
  fs.writeFileSync(path.join(f.project, 'README.md'), '# Notes\n');

  await completeFileTurn(f, '查看 [apply-hotfix.cjs](apply-hotfix.cjs) 与目录文件。');
  await f.page.locator('.am .is-path[data-path="apply-hotfix.cjs"]').first().click();
  await f.page.locator('.pn-tree-aside .pn-tree-row').filter({ hasText: 'apply-hotfix.cjs' }).waitFor();

  for (const theme of ['dark', 'light']) {
    await f.page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    const colors = await f.page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--text-3)';
      document.body.appendChild(probe);
      const gray = getComputedStyle(probe).color;
      probe.remove();
      const byName = {};
      document.querySelectorAll('.pn-tree-aside .pn-tree-row[data-path]').forEach((row) => {
        const icon = row.querySelector('.pn-tree-icon.ft-badge');
        if (icon) byName[row.dataset.path] = { ft: icon.dataset.ft, color: getComputedStyle(icon).color };
      });
      const tabBadge = document.querySelector('.pn-tab[aria-selected="true"] .pn-tab-ic.ft-badge');
      return { gray, byName, tabColor: tabBadge ? getComputedStyle(tabBadge).color : null };
    });
    for (const [file, expectedFt] of [['apply-hotfix.cjs', 'js'], ['run-fix.cmd', 'sh'], ['frontend.patch', 'sys'], ['manifest.json', 'cfg'], ['README.md', 'doc']]) {
      assert.ok(colors.byName[file], `${theme}: expected tree badge for ${file}`);
      assert.equal(colors.byName[file].ft, expectedFt, `${theme}: ${file} data-ft`);
      assert.notEqual(colors.byName[file].color, colors.gray, `${theme}: ${file} icon must not be overridden to gray --text-3`);
    }
    const distinct = new Set(['apply-hotfix.cjs', 'run-fix.cmd', 'frontend.patch', 'manifest.json', 'README.md'].map(k => colors.byName[k].color));
    assert.equal(distinct.size, 5, `${theme}: all 5 file types should have distinct semantic colors, got ${[...distinct].join(', ')}`);
    assert.equal(colors.tabColor, colors.byName['apply-hotfix.cjs'].color, `${theme}: active file tab badge should keep its JS color`);
  }

  // Verify switching away from a read-only external Antigravity native-history session unlocks the composer.
  const roSession = f.relay.createSession({ title: 'External AGY History', project: f.project, engine: 'antigravity', nativeId: 'ext-agy-ro-1', executionMode: 'read-only' });
  roSession.nativeHistory = { id: 'nh_ext_agy', engine: 'antigravity', nativeId: 'ext-agy-ro-1', canResume: false, reason: 'antigravity_native_history_view_only' };
  roSession.nativeHistories = { antigravity: roSession.nativeHistory };
  f.relay.saveNow();

  await f.page.goto(new URL('/?switch=1#/task/' + encodeURIComponent(roSession.id), f.page.url()).href);
  await f.page.waitForFunction(id => window.MH && MH.model && MH.model.ready && !!MH.model.session(id), roSession.id);
  await f.page.waitForFunction(() => document.querySelector('.cmp-input')?.disabled === true);
  const lockedPlaceholder = await f.page.locator('.cmp-input').getAttribute('placeholder');
  assert.match(lockedPlaceholder, /Antigravity.*原生会话仅供查看/);
  assert.equal(await f.page.locator('[data-cmp="send"]').isDisabled(), true);

  await f.page.evaluate(() => {
    const ensure = (id, name) => {
      const hit = MH.model.connections.find(c => c.id === id);
      if (hit) { hit.enabled = true; hit.found = true; }
      else MH.model.connections.push({ id, name, enabled: true, found: true, capabilities: { executionModes: ['read-only', 'project', 'full'] } });
    };
    ensure('codex', 'Codex');
    ensure('antigravity', 'Antigravity');
  });
  // Open target menu: Antigravity should be badged 仅历史, and clicking Codex should unlock input immediately.
  await f.page.locator('[data-cmp="target"]').click();
  await f.page.locator('.menu .menu-item').filter({ hasText: 'Antigravity' }).waitFor();
  const agyRowText = await f.page.locator('.menu .menu-item').filter({ hasText: 'Antigravity' }).innerText();
  assert.match(agyRowText, /仅历史/);
  await f.page.locator('.menu .menu-item').filter({ hasText: 'Codex' }).click();
  await f.page.waitForFunction(() => document.querySelector('.cmp-input')?.disabled === false);
  await f.page.locator('.cmp-input').fill('switched to codex');
  assert.equal(await f.page.locator('[data-cmp="send"]').isDisabled(), false);

  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});


