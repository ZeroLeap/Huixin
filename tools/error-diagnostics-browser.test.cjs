'use strict';
// Isolated real HTTP + SSE + production v05 + Chrome. Synthetic records, no CLI,
// login reads, external navigation, model calls or dependency installation.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const child = require('node:child_process');
const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const nativeSpawn = child.spawn;
child.spawn = function guardedSpawn(command, args, options) {
  assert.equal(path.resolve(command).toLowerCase(), path.resolve(CHROME).toLowerCase(), 'NO_CLI_OR_OTHER_PROCESS');
  return nativeSpawn.call(this, command, args, options);
};
for (const name of ['spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) child[name] = () => { throw Error('NO_NATIVE_PROCESS_' + name); };
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');
test('actual SSE diagnostics repaint existing blocks; manual folds survive updates and failure history reopens after reload', {
  timeout: 60000, skip: !fs.existsSync(CHROME) && 'Chrome unavailable'
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-errors-ui-'));
  const rows = [{ id: 'codex', found: true, name: 'Codex', versionText: 'synthetic' }];
  const scanner = { peek: () => rows, scan: async () => rows, scanHarnessesAsync: async () => [],
    subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  let credentialReads = 0;
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error('NO_CREDENTIAL_READ'); };
  const relay = createRelay({ dataDir: dir, noModelCalls: true, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [],
    libraryHome: path.join(dir, 'empty-home'), integrationEnv: {},
    nativeHistory: { home: path.join(dir, 'empty-home'), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], kimi2: [], dsh: [] } },
    modelSourceVault: vault, engineScanner: scanner, harnessScanner: scanner,
    git: { run: async () => ({ ok: false, stderr: 'synthetic' }) },
    resolveEngines: () => rows,
    createCodex: () => { throw new Error('NO_NATIVE_PROCESS'); }, createGrok: () => { throw new Error('NO_NATIVE_PROCESS'); } });
  relay.store.state.settings.autoCollectArtifacts = false;
  const project = path.join(dir, 'project'); fs.mkdirSync(project);
  const session = relay.createSession({ project, engine: 'codex', title: 'DIAGNOSTIC_FIXTURE' });
  const task = { id: 'diagnostic-task', sessionId: session.id, engine: 'codex', status: 'running', input: { text: 'SYNTHETIC_INPUT', executionMode: 'read-only' }, createdAt: '2026-11-15T00:00:00.000Z' };
  relay.store.state.tasks[task.id] = task;
  const m = { id: 'error-fixture', taskId: task.id, role: 'agent', engine: 'codex', status: 'streaming', text: 'RECEIVED_OUTPUT',
    execution: { thoughts: [{ id: 'thought', text: 'RECEIVED_REASONING' }], items: [{ id: 'mcp-call', type: 'mcpToolCall', status: 'running', server: 'fixture', tool: 'inspect' }] } };
  session.messages.push(m); relay.touchSession(session); relay.saveNow();
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '../v05'), port: 0 });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  t.after(async () => {
    if (browser) await browser.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); await relay.close();
    const target = path.resolve(dir), tempRoot = path.resolve(os.tmpdir());
    assert.equal(path.dirname(target).toLowerCase(), tempRoot.toLowerCase());
    assert.ok(path.basename(target).startsWith('mh-errors-ui-'));
    fs.rmSync(target, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (route.request().method() === 'GET' && /^\/api\/(state|health|sessions(?:\/[^/]+(?:\/events)?)?|tasks|workflows|prompts|events)$/.test(url.pathname)) return route.continue();
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"disabled in isolated fixture"}' });
  });
  await page.goto(origin + '/#/task/' + session.id);
  await page.getByText('RECEIVED_OUTPUT', { exact: true }).waitFor();
  await page.waitForFunction(() => window.MH.model.ready && !!window.MH.model.task('diagnostic-task'));
  const block = page.locator('[data-block="error-fixture"]');
  // Task-only diagnostics must cross the actual HTTP refresh event boundary too.
  task.errorInfo = { category: 'transient', httpStatus: 502, retryable: true, attempts: 1, executionEnded: null };
  assert.equal(await page.evaluate(() => window.MH.model.refreshTasks()), true, 'a diagnostic-only task refresh emits its change');
  await block.getByText('HTTP 502', { exact: false }).waitFor();
  // Only diagnostics change: message text and status stay identical.
  m.errorInfo = { category: 'rate_limit', httpStatus: 429, retryable: true, attempts: 2, executionEnded: null };
  relay.touchSession(session); relay.emitSession(session);
  await block.getByText('HTTP 429', { exact: false }).waitFor();
  // Real failure event must keep both received reasoning and failure details visible.
  m.status = 'failed'; m.error = 'PUBLIC_FAILURE'; m.errorInfo.executionEnded = true;
  task.status = 'failed'; task.errorInfo = m.errorInfo;
  Object.assign(m.execution.items[0], { status: 'failed', error: { message: 'MCP_FAILURE', code: 'E_SYNTHETIC', httpStatus: 502 } });
  relay.touchSession(session); relay.saveNow(); relay.emitSession(session);
  await block.locator('.am-process.is-open').waitFor();
  await block.locator('.am-thought.is-open').waitFor();
  await block.getByText('MCP_FAILURE', { exact: false }).waitFor();
  // User collapse is remembered while a diagnostic-only event repaints the same block.
  await block.locator('[data-key="error-fixture:process"] > button').click();
  await block.locator('.am-process[data-key="error-fixture:process"]:not(.is-open)').waitFor();
  m.errorInfo.httpStatus = 503; relay.touchSession(session); relay.emitSession(session);
  await block.getByText('HTTP 503', { exact: false }).waitFor();
  assert.equal(await block.locator('.am-process.is-open').count(), 0);
  // Actual diagnostic expand and clipboard action; copied text excludes hidden request data.
  await page.evaluate(() => { window.__copied = ''; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__copied = text; } } }); });
  await block.locator('[data-key="error-fixture:diagnostic"] > button').click();
  await block.locator('[data-key="error-fixture:diagnostic"] [data-action="th-copy-diagnostic"]').click();
  assert.match(await page.evaluate(() => window.__copied), /原因：PUBLIC_FAILURE/);
  assert.match(await page.evaluate(() => window.__copied), /HTTP：503/);
  await page.reload();
  await page.getByText('RECEIVED_OUTPUT', { exact: true }).waitFor();
  await page.locator('[data-block="error-fixture"] .am-process.is-open').waitFor();
  await page.locator('[data-block="error-fixture"] .am-thought.is-open').waitFor();
  assert.deepEqual(errors, []);
  assert.equal(credentialReads, 0);
});
