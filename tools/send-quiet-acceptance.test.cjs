'use strict';
// Owned temp HTTP + empty-profile Chrome only. Every task POST is intercepted
// before the real scheduler; no installed agent, real model, account or live UI.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const child = require('node:child_process');
const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const spawn = child.spawn;
child.spawn = function (command, args, options) {
  assert.equal(path.resolve(command).toLowerCase(), path.resolve(CHROME).toLowerCase(), 'NO_NATIVE_CLI');
  assert.ok(args.some(value => value.startsWith('--user-data-dir=')), 'EMPTY_OWNED_BROWSER_PROFILE_REQUIRED');
  return spawn.call(this, command, args, options);
};
for (const name of ['spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[name] = () => { throw Error('NO_NATIVE_PROCESS_' + name); };
const origins = new Set(), realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert.ok(origins.has(url.origin), 'NO_EXTERNAL_OR_DAILY_FETCH'); return realFetch(input, init);
};
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');
const until = async predicate => { const end = Date.now() + 6000; while (!predicate()) { if (Date.now() > end) throw Error('OWNED_FIXTURE_TIMEOUT'); await new Promise(resolve => setTimeout(resolve, 10)); } };
const options = { timeout: 30000, skip: !fs.existsSync(CHROME) && 'Chrome unavailable; never attach to a user browser' };
async function fixture(t, busy = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-send-quiet-')), project = path.join(dir, 'project'); fs.mkdirSync(project);
  const rows = [{ id: 'codex', name: 'Codex', protocol: 'codex', found: true, versionText: 'synthetic' }];
  const scanner = { peek: () => rows, scan: async () => rows, commandFor: () => 'synthetic-never-executed', scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
  const vault = createMemoryVault(); vault.get = async () => { throw Error('NO_CREDENTIAL_READ'); };
  const relay = createRelay({ dataDir: path.join(dir, 'data'), noModelCalls: true, modelSourceVault: vault,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [], integrationEnv: {}, libraryHome: path.join(dir, 'empty-home'),
    nativeHistory: { home: path.join(dir, 'empty-home'), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    engineScanner: scanner, harnessScanner: scanner, resolveEngines: () => rows, git: { run: async () => ({ ok: false, stderr: 'synthetic' }) },
    createCodex: () => { throw Error('NO_NATIVE_OR_MODEL'); }, createGrok: () => { throw Error('NO_NATIVE_OR_MODEL'); }, createPi: () => { throw Error('NO_NATIVE_OR_MODEL'); } });
  relay.createProject({ path: project, label: 'SYNTHETIC_QUIET_PROJECT' });
  const session = relay.createSession({ project, engine: 'codex', executionMode: 'read-only', title: 'SYNTHETIC_QUIET_SEND' });
  session.messages.push({ id: 'synthetic-history-user', role: 'user', text: 'SYNTHETIC_PREVIOUS_REQUEST', createdAt: new Date().toISOString() },
    { id: 'synthetic-history-agent', role: 'agent', engine: 'codex', text: 'SYNTHETIC_PREVIOUS_ANSWER', status: 'completed', createdAt: new Date().toISOString() });
  if (busy) {
    session.messages[1].status = 'streaming';
    session.busy = true;
  }
  const attachment = relay.addAttachment(session.id, { name: 'existing-safe.txt', mime: 'text/plain', data: Buffer.from('OWNED_ATTACHMENT_FACT').toString('base64') });
  relay.saveNow();
  const server = createAppServer({ relay, publicDir: path.resolve(__dirname, '../v05'), port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  assert.ok(![8787, 8809].includes(server.address().port)); const origin = 'http://127.0.0.1:' + server.address().port; origins.add(origin);
  let browser, pending = null, requestCount = 0, laterUploads = 0; const external = [], pageErrors = [], assets = {};
  t.after(async () => {
    const errors = [], close = async fn => { try { await fn(); } catch (error) { errors.push(error); } };
    if (pending) { pending.resolve({ status: 400, body: { error: 'SYNTHETIC_CLEANUP_REJECTION' } }); pending = null; }
    if (browser) await close(() => browser.close());
    server.closeAllConnections(); await close(() => new Promise(resolve => server.close(resolve))); await close(() => relay.close()); origins.delete(origin);
    t.diagnostic(JSON.stringify({ assets, taskRequests: requestCount, laterUploads, externalCount: external.length, pageErrorCount: pageErrors.length }));
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-send-quiet-/); fs.rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(external, []); assert.deepEqual(pageErrors, []); if (errors.length) throw new AggregateError(errors, 'OWNED_QUIET_FIXTURE_CLEANUP_FAILED');
  });
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), method = request.method();
    if (url.origin !== origin) { external.push(url.href); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/tasks$/.test(url.pathname)) {
      assert.equal(url.pathname, '/api/sessions/' + session.id + '/tasks'); assert.equal(pending, null); requestCount++;
      const result = await new Promise(resolve => { pending = { resolve, body: request.postDataJSON() }; });
      return route.fulfill({ status: result.status, contentType: 'application/json', body: JSON.stringify(result.body) });
    }
    if (method === 'POST' && url.pathname === '/api/sessions/' + session.id + '/attachments') { laterUploads++; return route.continue(); }
    if (method === 'PATCH' && url.pathname === '/api/sessions/' + session.id) return route.continue();
    if (method === 'GET' && /^\/api\/(state|health|settings|capabilities|model-sources|spaces|prompts|tasks|workflows|events|sessions(?:\/[^/]+(?:\/(events|artifacts|project-tree|file))?)?)$/.test(url.pathname)) return route.continue();
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not enabled in owned quiet fixture"}' });
  });
  const page = await context.newPage(); page.setDefaultTimeout(6000); page.on('pageerror', error => pageErrors.push(error.message));
  page.on('response', async response => { const url = new URL(response.url()); if (url.origin === origin && /^\/js\/(model|composer|view-thread|agent-view)\.js$/.test(url.pathname)) {
    try { assets[url.pathname] = crypto.createHash('sha256').update(await response.body()).digest('hex'); } catch (_) { /* cancelled unused asset: no hash claimed */ }
  } });
  await page.goto(origin + '/#/task/' + session.id);
  await page.waitForFunction(id => window.MH?.model?.ready && MH.model.session(id), session.id);
  await page.locator('.um').filter({ hasText: 'SYNTHETIC_PREVIOUS_REQUEST' }).waitFor();
  await page.locator('.cmp-file').filter({ hasText: attachment.name }).waitFor();
  return { page, relay, session, attachment, origin, get pending() { return pending; }, get requestCount() { return requestCount; },
    async submit(text) { await page.locator('textarea.cmp-input').fill(text); await page.locator('[data-cmp="send"]').click(); await until(() => pending); },
    async reply(status, body, waitForIdle = true) { const request = pending; assert.ok(request); pending = null; request.resolve({ status, body });
      if (waitForIdle) await page.waitForFunction(id => !MH.model.submissionInFlight(id), session.id); },
    async queued() {
      const body = pending.body, task = { id: 'synthetic-queued-' + requestCount, sessionId: session.id, status: 'queued', queueReason: 'global_limit',
        createdAt: new Date().toISOString(), input: { ...body, sessionId: session.id } };
      // Trusted synthetic server state, never enqueue/kick/run the scheduler.
      relay.store.state.tasks[task.id] = task; await this.reply(200, { task }); return task;
    },
  };
}
const userBubble = (page, text) => page.locator('.um').filter({ hasText: text });
test('queue shows file names during an in-flight upload and sends the acknowledged files once', options, async t => {
  const f = await fixture(t, true), url = f.origin + '/api/sessions/' + f.session.id + '/attachments';
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let uploadCount = 0;
  await f.page.route(url, async route => {
    uploadCount++;
    await wait;
    await route.fallback();
  });
  try {
    await f.page.locator('input.cmp-file-input').setInputFiles({ name: 'slow-file.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic') });
    await until(() => uploadCount === 1);
    await f.page.locator('[data-cmp="send"]').click();
    const row = userBubble(f.page, 'slow-file.txt');
    await row.waitFor();
    assert.match(await row.getAttribute('data-mid'), /^pending:/);
    await row.locator('[role="status"]', { hasText: '发送中…' }).waitFor();
    assert.equal(f.requestCount, 0);
    release();
    await until(() => f.pending);
    assert.equal(uploadCount, 1);
    assert.equal(new Set(f.pending.body.attachments).size, 2);
    await f.queued();
    await f.page.locator('.um[data-mid^="task-user:"]').filter({ hasText: 'slow-file.txt' }).waitFor();
    assert.equal(await row.count(), 1);
    assert.equal(f.requestCount, 1);
  } finally { release(); }
});
for (const first of ['parent', 'lane']) test('group ' + first + ' first, delayed HTTP keeps the same message visible in the thread', options, async t => {
  const f = await fixture(t, true), text = '群聊先收到的消息';
  const lane = f.relay.createSession({ project: f.session.project, engine: 'codex' });
  f.session.groupLanes = { receiver: lane.id };
  f.relay.touchSession(f.session); f.relay.emitSession(f.session);
  await f.page.waitForFunction(id => MH.model.session(id)?.groupLanes?.receiver, f.session.id);
  await f.submit(text);
  const bubble = userBubble(f.page, text);
  await bubble.waitFor();
  assert.match(await bubble.getAttribute('data-mid'), /^pending:/);
  const id = 'test-lane-task', createdAt = new Date().toISOString(), requestId = f.pending.body.clientRequestId;
  const user = { id: 'group-user', taskId: id, groupFirstTaskId: id, clientRequestId: requestId, groupRoundId: 'round', role: 'user', text, createdAt };
  const turn = { roundId: 'round', triggerUserMessageId: user.id, parentClientRequestId: requestId };
  const publishParent = async () => {
    f.session.messages.push(user, { id: 'mirror', role: 'agent', taskId: id, status: 'streaming', deliveryState: 'queued',
      laneSessionId: lane.id, groupTurn: turn, text: '', createdAt });
    f.relay.touchSession(f.session); f.relay.emitSession(f.session);
    await f.page.waitForFunction(id => MH.model.session(id)?.messages.some(m => m.id === 'group-user'), f.session.id);
  };
  if (first === 'parent') {
    await publishParent();
    await f.page.locator('.um[data-mid="group-user"]').waitFor();
    assert.equal(await bubble.count(), 1);
  }
  const task = { id, createdAt, sessionId: lane.id, status: 'queued', groupTurn: turn, input: { text },
    queueReason: { code: 'session-busy' } };
  f.relay.store.state.tasks[id] = task;
  await f.page.evaluate(() => MH.model.refreshTasks());
  assert.equal(await bubble.count(), 1);
  if (first === 'lane') await publishParent();
  await f.reply(200, { task: { ...task, sessionId: f.session.id, laneSessionId: lane.id } });
  await f.page.locator('.um[data-mid="group-user"]').waitFor();
  assert.equal(await bubble.count(), 1);
  await bubble.locator('[role="status"]', { hasText: '待处理' }).waitFor();
});
test('busy queue displays attached and consecutive drafts before acknowledgement, merging task-first delivery by request ID', options, async t => {
  const f = await fixture(t, true), input = f.page.locator('textarea.cmp-input');
  const localRow = text => userBubble(f.page, text);
  await f.submit('第一条');
  await localRow('第一条').waitFor();
  assert.match(await localRow('第一条').getAttribute('data-mid'), /^pending:/);
  assert.match(await localRow('第一条').innerText(), /existing-safe\.txt/);
  assert.equal(await localRow('第一条').locator('[data-task]').count(), 0);
  assert.equal(await userBubble(f.page, '第一条').count(), 1);
  await input.fill('第二条');
  await f.page.locator('[data-cmp="send"]').click();
  await localRow('第二条').waitFor();
  assert.match(await localRow('第二条').getAttribute('data-mid'), /^waiting:/);
  assert.equal(f.requestCount, 1);
  await input.fill('保留在输入框');
  const task = { id: 'task-before-ack', sessionId: f.session.id, status: 'queued', input: f.pending.body,
    createdAt: new Date().toISOString(), queueReason: { code: 'session-busy' } };
  f.relay.store.state.tasks[task.id] = task;
  await f.page.evaluate(() => MH.model.refreshTasks());
  const confirmed = f.page.locator('.um[data-mid="task-user:task-before-ack"]');
  await confirmed.waitFor();
  assert.equal(await localRow('第一条').count(), 1);
  await f.reply(200, { task }, false);
  await until(() => f.pending && f.pending.body.text === '第二条');
  await f.page.locator('.um[data-mid^="pending:"]').filter({ hasText: '第二条' }).waitFor();
  await f.reply(400, { error: 'SYNTHETIC_REJECT' });
  await f.page.locator('[data-cmp="submission-recover"]').first().waitFor();
  assert.equal(await localRow('第二条').count(), 0);
  assert.equal(await input.inputValue(), '保留在输入框');
  assert.equal(f.requestCount, 2);
});
async function quiet(page) {
  assert.equal(await page.locator('.cmp-queue-item,.cmp-submit-status,.am-live,.am-live-sec,.am-cache,.am-cache-summary,.am-cache-details,[data-cache-request]').count(), 0);
  assert.equal(await page.locator('.th-bar:visible').count(), 0);
  assert.doesNotMatch(await page.locator('.th-head-main').innerText(), /排队|等待/);
  assert.doesNotMatch(await page.locator('body').innerText(), /等待响应|等待任务受理|已排队|马上开始|高级缓存与请求诊断|prompt_cache_key|HMAC|已等\s*\d/);
}
test('existing thread shows ordinary text/file bubble and clears composer while task receipt is still blocked', options, async t => {
  const f = await fixture(t), text = 'SYNTHETIC_IMMEDIATE_SUBMISSION'; await f.submit(text);
  await userBubble(f.page, text).waitFor(); assert.equal(await userBubble(f.page, text).count(), 1);
  assert.match(await userBubble(f.page, text).getAttribute('data-mid'), /^pending:/);
  const box = await userBubble(f.page, text).boundingBox();
  assert.ok(box && box.y < 860 && box.y + box.height > 0, 'pending user bubble is visibly painted inside the viewport');
  assert.match(await userBubble(f.page, text).innerText(), /existing-safe\.txt/);
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), ''); assert.equal(await f.page.locator('.cmp-file').count(), 0);
  const retained = await f.page.evaluate(id => MH.model.session(id).draftAttachments.map(file => file.id), f.session.id);
  assert.ok(retained.includes(f.attachment.id)); assert.equal(f.relay.getJob(f.session.id), null); assert.equal(f.requestCount, 1); await quiet(f.page);
  // Text typed after the visual clear is a new draft, even if byte-for-byte
  // identical to the just-submitted text. The old ACK must never erase it.
  await f.page.locator('textarea.cmp-input').fill(text);
  await f.queued(); assert.equal(await userBubble(f.page, text).count(), 1);
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), text, 'late success cannot clear a newly typed identical draft');
  await quiet(f.page);
});
test('queued receipt stays one ordinary bubble and actual task-bound user SSE removes the provisional duplicate', options, async t => {
  const f = await fixture(t), text = 'SYNTHETIC_QUEUED_DEDUP'; await f.submit(text); const task = await f.queued();
  await f.page.locator('.um[data-mid="task-user:' + task.id + '"]').waitFor();
  assert.equal(await userBubble(f.page, text).count(), 1); await quiet(f.page);
  f.session.messages.push({ id: 'synthetic-server-user', taskId: task.id, role: 'user', text, attachments: [f.attachment], createdAt: new Date().toISOString() });
  f.session.draftAttachments = []; f.relay.touchSession(f.session); f.relay.saveNow(); f.relay.emitSession(f.session);
  await f.page.locator('.um[data-mid="synthetic-server-user"]').waitFor();
  assert.equal(await userBubble(f.page, text).count(), 1); assert.equal(await f.page.locator('.um[data-mid^="task-user:"]').count(), 0);
  assert.equal(await f.page.locator('.um[data-mid^="pending:"]').count(), 0); assert.equal(f.requestCount, 1); await quiet(f.page);
});
test('definite rejection preserves newer draft cleanly without concatenation and retains rejected text/files for explicit recovery', options, async t => {
  const f = await fixture(t), text = 'SYNTHETIC_ORIGINAL_DRAFT', later = 'SYNTHETIC_LATER_INPUT'; await f.submit(text);
  await userBubble(f.page, text).waitFor(); await f.page.locator('textarea.cmp-input').fill(later);
  await f.page.locator('input.cmp-file-input').setInputFiles({ name: 'later-safe.txt', mimeType: 'text/plain', buffer: Buffer.from('OWNED_LATER_FILE') });
  await until(() => f.session.draftAttachments.some(file => file.name === 'later-safe.txt'));
  await f.reply(400, { error: 'SYNTHETIC_DEFINITE_REJECTION' });
  await f.page.locator('.cmp-error').filter({ hasText: 'SYNTHETIC_DEFINITE_REJECTION' }).waitFor();
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), later, 'newer draft is never concatenated with rejected draft');
  assert.equal(await f.page.locator('.cmp-file').filter({ hasText: 'later-safe.txt' }).count(), 1);
  assert.equal(await f.page.locator('.cmp-file').filter({ hasText: 'existing-safe.txt' }).count(), 0, 'rejected attachment is not mixed into newer draft');
  assert.equal(await userBubble(f.page, text).count(), 0); assert.equal(f.requestCount, 1); await quiet(f.page);
  const recoverBtn = f.page.locator('[data-cmp="submission-recover"]').first();
  await recoverBtn.waitFor();
  await recoverBtn.click();
  const modal = f.page.locator('[role="dialog"]').filter({ hasText: '提交失败的原稿' });
  await modal.waitFor();
  assert.equal(await modal.locator('textarea').inputValue(), text);
  await modal.locator('[data-submission-restore]').click();
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), text);
  assert.equal(await f.page.locator('.cmp-file').filter({ hasText: 'existing-safe.txt' }).count(), 1);
  assert.equal(await f.page.locator('.cmp-file').filter({ hasText: 'later-safe.txt' }).count(), 0);
  // Resending the restored draft succeeds and automatically restores the stashed newer draft & attachment.
  await f.page.locator('[data-cmp="send"]').click();
  await until(() => f.pending);
  await f.queued();
  assert.equal(await f.page.locator('textarea.cmp-input').inputValue(), later, 'stashed newer draft returns intact after sending restored draft');
  assert.equal(await f.page.locator('.cmp-file').filter({ hasText: 'later-safe.txt' }).count(), 1);
  assert.equal(await f.page.locator('.cmp-file').filter({ hasText: 'existing-safe.txt' }).count(), 0);
});
