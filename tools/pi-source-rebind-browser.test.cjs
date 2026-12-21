'use strict';

// Real Chrome, the real page (all of v05/index.html), the real backend (relay +
// HTTP server + model sources) on a random port with a temp data directory, a
// synthetic model source and a fake Pi engine.
//
// The situation: a Pi conversation exists, then its model source is edited (the
// user ticks "image input" for the model). Sending in that conversation must
// not end in an unexplained 409: the page asks once, and after confirmation the
// same conversation continues, with the draft intact.
//
// As in streaming-e2e-browser, only the endpoints this needs reach the backend;
// everything else under /api/ is answered in the browser with 404. Writes
// nothing to the repository.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createModelSources, createMemoryVault } = require('../app/lib/model-sources');

const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const READ = [/^\/api\/state$/, /^\/api\/health$/, /^\/api\/sessions$/, /^\/api\/sessions\/[^/]+$/, /^\/api\/sessions\/[^/]+\/events$/,
  /^\/api\/tasks$/, /^\/api\/workflows$/, /^\/api\/prompts$/, /^\/api\/model-sources$/, /^\/api\/model-sources\/reasoning-profiles$/, /^\/api\/engines\/pi\/models$/];
const WRITE = [/^\/api\/sessions\/[^/]+\/pi-source\/rebind$/, /^\/api\/sessions\/[^/]+\/tasks$/, /^\/api\/sessions\/[^/]+$/];

test('a Pi conversation whose model source was edited asks once and then continues in place', { timeout: 120000, skip: !fs.existsSync(CHROME) && 'Chrome not found (set MH_CHROME_PATH)' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-e2e-rebind-'));
  const sources = createModelSources({ dataDir: path.join(dir, 'sources'), vault: createMemoryVault() });
  const body = { name: 'Fixture source', kind: 'openai-compatible', executionTopology: 'unknown', api: 'openai-completions', baseUrl: 'https://example.invalid/v1' };
  const source = await sources.upsert({ ...body, models: [{ id: 'plain-model', input: ['text'] }], credential: 'synthetic' });
  const prompts = [], loads = [];
  const relay = createRelay({
    dataDir: path.join(dir, 'data'), modelSources: sources, resolveEngines: () => [],
    createPi: (options) => ({
      capabilities: { image: true }, canSteer: false,
      async start() {}, async initialize() {}, async close() {}, async setEffort() {}, async sessionCancel() {},
      async sessionNew() { return { sessionId: '00000000-0000-4000-8000-000000000001' }; },
      async sessionLoad(params) { loads.push({ id: params.sessionId, rebind: options.piSourceRebind || null }); return { sessionId: params.sessionId }; },
      async sessionPrompt(input) {
        prompts.push(input.text);
        options.onEvent({ type: 'notification', method: 'pi/event', params: { sessionId: input.sessionId, turnId: 'turn', normalized: { kind: 'message_delta', text: 'ANSWER_' + prompts.length } } });
        return { status: 'completed', text: 'ANSWER_' + prompts.length, executionEnded: true };
      },
    }),
    artifactTimer: false, schedules: { timer: false }, skillRoots: [], mcpSources: [],
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  const server = createAppServer({ relay, publicDir: path.join(__dirname, '..', 'v05'), port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  t.after(async () => {
    if (browser) await browser.close().catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    await sources.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const project = path.join(dir, 'proj'); fs.mkdirSync(project);
  const session = relay.createSession({ project, engine: 'pi', model: 'plain-model', sourceConnectionId: source.id });
  await relay.send(session.id, 'FIRST_QUESTION');
  assert.equal(prompts.length, 1);
  // The user ticks "image input" for the model: a new revision of the source.
  const edited = await sources.upsert({ ...body, id: source.id, expectedRevision: source.revision, models: [{ id: 'plain-model', input: ['text', 'image'] }] });
  assert.equal(edited.revision, source.revision + 1);
  await assert.rejects(relay.send(session.id, 'refused without confirmation'), { statusCode: 409 });

  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors = [], external = [], writes = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await context.route('**/*', (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = request.method();
    if (method === 'GET' && READ.some((pattern) => pattern.test(url.pathname))) return route.continue();
    if (method !== 'GET' && WRITE.some((pattern) => pattern.test(url.pathname))) { writes.push(method + ' ' + url.pathname.replace(session.id, ':id')); return route.continue(); }
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not available in this test' }) });
  });

  await page.goto(origin + '/#/task/' + encodeURIComponent(session.id), { waitUntil: 'load' });
  await page.waitForFunction((id) => window.MH && MH.model && MH.model.ready && !!MH.model.session(id), session.id);
  await page.waitForFunction(() => document.body.innerText.includes('ANSWER_1'));
  await page.waitForFunction((id) => { const s = MH.model.modelSource(id); return !!s && s.revision === 2; }, source.id);

  const input = page.locator('textarea.cmp-input');
  await input.fill('SECOND_QUESTION');
  await input.press('Enter');

  // The page asks instead of sending into a refusal.
  const dialog = page.locator('.modal-title', { hasText: '模型来源的设置改过了' });
  await dialog.waitFor();
  assert.equal(prompts.length, 1, 'nothing is sent before the user answers');
  assert.deepEqual(writes.filter((call) => /rebind|\/tasks$/.test(call)), []);

  // Declining keeps everything as it was, including the draft.
  await page.locator('.modal-foot [data-close]').click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await input.inputValue(), 'SECOND_QUESTION');
  assert.equal(relay.getSession(session.id).piBinding.sourceConnectionRevision, source.revision);
  assert.equal(prompts.length, 1);

  // Confirming continues the same conversation.
  await input.press('Enter');
  await dialog.waitFor();
  await page.locator('.modal-foot [data-ok]').click();
  await page.waitForFunction(() => document.body.innerText.includes('ANSWER_2')).catch(async (error) => {
    const shown = await page.locator('.cmp-error').innerText().catch(() => '');
    throw new Error('no second answer; error on screen: ' + JSON.stringify(shown) + '; writes: ' + JSON.stringify(writes) + '; ' + error.message);
  });
  assert.deepEqual(prompts.map((text) => /SECOND_QUESTION/.test(text)), [false, true]);
  assert.deepEqual(loads, [{ id: '00000000-0000-4000-8000-000000000001', rebind: { fromRevision: source.revision, toRevision: edited.revision } }]);
  const stored = relay.getSession(session.id);
  assert.equal(stored.piBinding.sourceConnectionRevision, edited.revision);
  assert.equal(stored.messages.filter((message) => message.role === 'user').length, 2);
  assert.equal(await input.inputValue(), '', 'the draft is cleared once it was sent');
  assert.equal(await page.locator('.cmp-error:not([hidden])').count(), 0, 'no error is left on screen');
  assert.equal(writes.filter((call) => /rebind/.test(call)).length, 1);

  // The next message needs no question.
  await input.fill('THIRD_QUESTION');
  await input.press('Enter');
  await page.waitForFunction(() => document.body.innerText.includes('ANSWER_3'));
  assert.equal(await page.locator('.modal-title').count(), 0);
  assert.equal(writes.filter((call) => /rebind/.test(call)).length, 1);

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(external, []);
});
