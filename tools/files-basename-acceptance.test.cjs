'use strict';
// Actual v05 Markdown -> click action -> panel -> HTTP. Only synthetic state,
// temporary project, random loopback and empty-profile Chrome; never a model.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const child = require('node:child_process');
const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const spawn = child.spawn;
child.spawn = function(command, ...args) { assert.equal(path.resolve(command).toLowerCase(), path.resolve(CHROME).toLowerCase()); return spawn.call(this, command, ...args); };
for (const key of ['spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) child[key] = () => { throw Error('NO_NATIVE_PROCESS_' + key); };
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');
async function fixture(t, text, items = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-basename-ui-')), project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const scanner = { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], commandFor: async () => { throw Error('NO_ENGINE'); }, subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const vault = createMemoryVault(); let credentials = 0;
  vault.get = async () => { credentials++; throw Error('NO_CREDENTIALS'); };
  const relay = createRelay({ dataDir: path.join(dir, 'data'), artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    skillRoots: [], mcpSources: [], libraryHome: path.join(dir, 'empty-home'), integrationEnv: {}, modelSourceVault: vault,
    engineScanner: scanner, harnessScanner: scanner, resolveEngines: () => [],
    nativeHistory: { home: path.join(dir, 'empty-home'), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], kimi2: [], dsh: [] } },
    createCodex() { throw Error('NO_ENGINE'); } });
  const session = relay.createSession({ project, engine: 'codex', title: 'SYNTHETIC_BASENAME' });
  relay.store.state.sessions[session.id].messages.push({ id: 'synthetic-message', role: 'agent', engine: 'codex', project, text, execution: { items }, status: 'completed', createdAt: '2026-11-15T00:00:00Z' });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '../v05'), port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  t.after(async () => {
    if (browser) await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(credentials, 0); assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-basename-ui-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  const external = [], errors = [];
  await context.route('**/*', route => { const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (req.method() === 'GET') return route.continue();
    return route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"READ_ONLY_FIXTURE"}' });
  });
  const page = await context.newPage(); page.setDefaultTimeout(5000); page.on('pageerror', e => errors.push(e.message));
  const write = (rel, content) => { const dest = path.join(project, rel); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, content); };
  async function open() {
    try { await page.goto(origin + '/#/task/' + session.id); await page.locator('.am').first().waitFor(); }
    catch (error) {
      const body = await page.locator('body').innerText({ timeout: 1000 }).catch(() => 'body unavailable');
      error.message += '\nSynthetic page errors=' + JSON.stringify(errors) + '; body=' + body.slice(0, 1800); throw error;
    }
  }
  const response = () => page.waitForResponse(r => new URL(r.url()).pathname === '/api/sessions/' + session.id + '/file');
  return { page, project, write, open, response, external, errors };
}
const options = { timeout: 30000, skip: !fs.existsSync(CHROME) && 'Chrome unavailable' };
test('a basename in a reply uses its unique execution path directly even when the project has another same-name file', options, async t => {
  const f = await fixture(t, '查看 `model.js:2`。', [{ id: 'verified-read', type: 'read', status: 'completed', locations: [{ path: 'v05/js/model.js' }] }]);
  f.write('v05/js/model.js', 'FIRST_LINE\nSYNTHETIC_NESTED_MODEL'); f.write('other/model.js', 'WRONG_OTHER_MODEL'); await f.open();
  const pending = f.response(); await f.page.locator('.am .am-text .is-path').click(); const response = await pending;
  assert.equal(response.status(), 200); assert.equal(new URL(response.url()).searchParams.has('resolve'), false);
  assert.equal(new URL(response.url()).searchParams.get('path'), 'v05/js/model.js');
  assert.equal((await response.json()).path, 'v05/js/model.js');
  await f.page.locator('.pn-body').getByText('SYNTHETIC_NESTED_MODEL', { exact: true }).waitFor();
  assert.deepEqual(f.errors, []); assert.deepEqual(f.external, []);
});
test('unlocated and ambiguous basenames remain neutral text instead of requiring a second candidate choice', options, async t => {
  const f = await fixture(t, '未定位 `same.js`；同轮歧义 `other.js`。', [{ id: 'read-many', type: 'read', status: 'completed', locations: [{ path: 'one/other.js' }, { path: 'two/other.js' }] }]);
  f.write('one/same.js', 'ONE'); f.write('two/same.js', 'TWO'); f.write('one/other.js', 'OTHER_ONE'); f.write('two/other.js', 'OTHER_TWO'); await f.open();
  assert.equal(await f.page.locator('.am .am-text [data-action="th-open-file"]').count(), 0);
  assert.equal(await f.page.locator('.am .am-text code').count(), 2);
  assert.deepEqual(f.errors, []); assert.deepEqual(f.external, []);
});
test('a short Markdown label retains the full destination while explicit dot paths stay exact', options, async t => {
  const f = await fixture(t, '精确 `./missing.js`，[model.js](v05/js/model.js:2)。'); f.write('src/missing.js', 'DO_NOT_FALL_BACK'); f.write('v05/js/model.js', 'FIRST\nFULL_DESTINATION'); f.write('model.js', 'WRONG_ROOT'); await f.open();
  const pending = f.response(); await f.page.locator('.am .is-path[data-path="./missing.js"]').click(); const absent = await pending;
  assert.equal(absent.status(), 404); assert.equal(new URL(absent.url()).searchParams.has('resolve'), false);
  const root = f.response(); await f.page.locator('.am .am-text .is-path[data-path="v05/js/model.js"]').click(); const selected = await root;
  assert.equal(selected.status(), 200); assert.equal(new URL(selected.url()).searchParams.has('resolve'), false);
  await f.page.locator('.pn-body').getByText('FULL_DESTINATION', { exact: true }).waitFor();
  assert.deepEqual(f.errors, []); assert.deepEqual(f.external, []);
});
test('literal percent filenames and URI-escaped destinations reach their different exact disk files', options, async t => {
  const f = await fixture(t, '字面 `a%20b.js:2`；[空格文件](src/a%20b.js:2)。', [{ id: 'read-both', type: 'read', status: 'completed', locations: [{ path: 'src/a b.js' }, { path: 'src/a%20b.js' }] }]);
  f.write('src/a b.js', 'FIRST\nSPACE_FILE_ONLY'); f.write('src/a%20b.js', 'FIRST\nPERCENT_FILE_ONLY'); await f.open();
  const literal = f.response(); await f.page.locator('.am .am-text code.is-path').click(); const literalResponse = await literal;
  assert.equal(literalResponse.status(), 200); assert.equal(new URL(literalResponse.url()).searchParams.get('path'), 'src/a%20b.js');
  await f.page.locator('.pn-body').getByText('PERCENT_FILE_ONLY', { exact: true }).waitFor();
  const space = f.response(); await f.page.locator('.am .am-text span.is-path').click(); const spaceResponse = await space;
  assert.equal(spaceResponse.status(), 200); assert.equal(new URL(spaceResponse.url()).searchParams.get('path'), 'src/a b.js');
  await f.page.locator('.pn-body').getByText('SPACE_FILE_ONLY', { exact: true }).waitFor();
  assert.deepEqual(f.errors, []); assert.deepEqual(f.external, []);
});
