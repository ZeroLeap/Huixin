'use strict';
// Actual browser -> HTTP/SSE -> Relay, synthetic owned sessions/files only.
// Reuses the audited isolated core fixture in memory; none of its tests run.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const root = path.resolve(__dirname, '..'), fixturePath = path.join(__dirname, 'core-chain-acceptance.test.cjs');
const hooks = {};
let source = fs.readFileSync(fixturePath, 'utf8');
function seam(before, after) {assert.equal(source.split(before).length, 2, 'audited isolated fixture seam remains exact'); source = source.replace(before, after);}
seam("await context.route('**/*', route => {", "await context.route('**/*', async route => {");
seam("if (!url.pathname.startsWith('/api/')) return route.continue();", "if (!url.pathname.startsWith('/api/')) return route.continue(); if (__hooks.route && await __hooks.route(route, url)) return;");
seam('  await open();', '  if (__hooks.beforeOpen) await __hooks.beforeOpen({relay, session, page, context, dir, project, adapters, origin});\n  await open();');
source = "const __hooks = require('__hooks');\n" + source + '\nmodule.exports={fixture,until,queueText,queuedRow,queueMenuAction};\n';
const loaded = new Module(fixturePath, module); loaded.filename = fixturePath; loaded.paths = Module._nodeModulePaths(__dirname);
const localRequire = Module.createRequire(fixturePath);
loaded.require = name => name === 'node:test' ? () => {} : name === '__hooks' ? hooks : localRequire(name);
loaded._compile(source, fixturePath);
const {fixture: baseFixture, until, queueText, queuedRow, queueMenuAction} = loaded.exports;
async function fixture(t, seed) {
  const reads = [], posts = [], states = [], errors = []; let seeded;
  hooks.route = async (route, url) => {
    if (route.request().method() === 'GET' && (url.pathname === '/api/usage' || /^\/api\/files\/[^/]+$/.test(url.pathname))) {await route.continue(); return true;}
    if (route.request().method() === 'POST' && /^\/api\/tasks\/[^/]+\/recall$/.test(url.pathname)) {await route.continue(); return true;}
    return false;
  };
  hooks.beforeOpen = async context => {
    context.page.on('request', request => {
      const url = new URL(request.url());
      if (request.method() === 'GET') reads.push(url.pathname + url.search);
      if (request.method() === 'POST' && url.pathname.startsWith('/api/')) posts.push({path: url.pathname, body: request.postDataJSON()});
    });
    context.page.on('response', response => {
      if (new URL(response.url()).pathname === '/api/state') response.json().then(body => states.push(body), error => errors.push(error.message));
    });
    seeded = await seed(context);
  };
  const f = await baseFixture(t, {maxConcurrentTasks: 1, maxConcurrentPerEngine: 1});
  return {...f, seeded, reads, posts, states, responseErrors: errors};
}
const message = (id, text, usage) => ({id, role: 'agent', engine: 'pi', protocol: 'pi-sdk', status: 'completed', text,
  startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), executionEnded: true, ...(usage === undefined ? {} : {usage})});

test('first boot carries metadata for more than four histories and only hydrates the watched session, including after an actual route switch', {timeout: 30000}, async t => {
  const f = await fixture(t, async ({relay, session, project}) => {
    session.messages = [message('active-history', 'ACTIVE_FULL_BODY_SYNTHETIC')]; relay.touchSession(session);
    const others = [];
    for (let i = 0; i < 9; i++) {
      const other = relay.createSession({engine: 'codex', project, title: 'HISTORY_META_' + i});
      other.messages = [message('history-' + i, 'INACTIVE_FULL_BODY_' + i + '_' + 'X'.repeat(16000))]; relay.touchSession(other); others.push(other.id);
    }
    relay.saveNow(); return {others};
  });
  await until(() => f.states.length > 0);
  const boot = f.states[0], rows = Object.values(boot.sessions || {});
  assert.ok(rows.length >= 10, 'the initial directory includes histories beyond the former four-request window');
  for (const id of f.seeded.others) {
    const row = rows.find(row => row.id === id); assert.ok(row, 'inactive session retains its metadata row');
    assert.equal((row.messages || []).length, 0, 'boot must not transfer inactive full history');
  }
  assert.doesNotMatch(JSON.stringify(boot), /INACTIVE_FULL_BODY_/);
  await f.page.getByText('ACTIVE_FULL_BODY_SYNTHETIC', {exact: true}).waitFor();
  await f.page.evaluate(() => MH.model.kick());
  assert.equal(await f.page.evaluate(id => MH.model.session(id)?.messages?.[0]?.text, f.session.id), 'ACTIVE_FULL_BODY_SYNTHETIC',
    'same-revision metadata polling must retain the already hydrated active history');
  const inactiveDetails = f.reads.filter(route => /^\/api\/sessions\/[^/?]+$/.test(route)
    && f.seeded.others.includes(decodeURIComponent(route.split('/').at(-1))));
  assert.equal(inactiveDetails.length, 0, 'metadata polling does not hydrate inactive sessions; the selected session may hydrate through its dedicated endpoint');
  const target = f.seeded.others[8]; await f.page.evaluate(id => MH.go('#/task/' + id), target);
  await f.page.waitForFunction(id => MH.model.session(id)?.messages?.[0]?.text?.startsWith('INACTIVE_FULL_BODY_8_'), target);
  await f.page.locator('.th-list').filter({hasText: 'INACTIVE_FULL_BODY_8_'}).waitFor();
  assert.equal(await f.page.evaluate(id => MH.model.session(id).messages.length, target), 1);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []); assert.deepEqual(f.responseErrors, []);
});

function piUsage(prompt, read, unknown = false) {
  if (unknown) return {usageSource: 'pi_turn', inputIncludesCached: false, inputTokens: prompt, outputTokens: 10, totalTokens: prompt + 10};
  return {usageSource: 'pi_turn', inputIncludesCached: false, inputTokens: prompt - read, cachedInputTokens: read, cacheWriteInputTokens: 0,
    outputTokens: 10, totalTokens: prompt + 10, usageComplete: true,
    cacheAccounting: {version: 1, basis: 'provider_request_observer', requestCount: 1, coverageComplete: true, complete: true,
      promptKnown: true, freshKnown: true, readKnown: true, writeKnown: true, promptInputTokens: prompt, freshInputTokens: prompt - read, cachedInputTokens: read, cacheWriteInputTokens: 0}};
}
test('a cold metadata-only native session starts the existing native-history loader after its full identity arrives', {timeout: 30000}, async t => {
  const f = await fixture(t, async ({relay, project}) => {
    const native = relay.createSession({engine: 'codex', project, title: 'SYNTHETIC_NATIVE_COLD'});
    native.nativeId = 'SYNTHETIC_NATIVE_COLD_ID'; native.nativeIds = {codex: native.nativeId};
    relay.touchSession(native); relay.saveNow(); return {native: native.id};
  });
  assert.equal(await f.page.evaluate(id => MH.model.session(id)._summary, f.seeded.native), true);
  await f.page.evaluate(id => {
    window.reportTwoNativeLoads = [];
    MH.model.loadNativeTranscript = async (sessionId, options) => {window.reportTwoNativeLoads.push({sessionId, options}); return null;};
    MH.go('#/task/' + id);
  }, f.seeded.native);
  await f.page.waitForFunction(id => MH.model.session(id)?.nativeId === 'SYNTHETIC_NATIVE_COLD_ID', f.seeded.native);
  await f.page.waitForFunction(id => window.reportTwoNativeLoads.some(row => row.sessionId === id && row.options?.refresh === true), f.seeded.native);
  const calls = await f.page.evaluate(() => window.reportTwoNativeLoads);
  assert.ok(calls.every(row => row.sessionId === f.seeded.native));
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});
test('switching away and back preserves a queued image and project reference when recalling and explicitly resending the message', {timeout: 30000}, async t => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN2kAAAAASUVORK5CYII=';
  const f = await fixture(t, async ({relay, session, project, adapters}) => {
    const running = relay.send(session.id, 'SYNTHETIC_BLOCKER'); running.catch(() => {}); t.after(() => running);
    await until(() => adapters[0]?.turn);
    const image = relay.addAttachment(session.id, {name: 'REPORT_TWO_OWNER_A.png', mime: 'image/png', data: png});
    fs.writeFileSync(path.join(project, 'REPORT_TWO_REFERENCE.txt'), 'SYNTHETIC_PROJECT_REFERENCE');
    const reference = relay.addReference(session.id, {path: 'REPORT_TWO_REFERENCE.txt'});
    const other = relay.createSession({engine: 'codex', project, title: 'REPORT_TWO_OTHER_B'});
    relay.saveNow(); return {image, reference, other: other.id};
  });
  assert.equal(await f.page.locator('.cmp-file-name').count(), 2, 'the starting composer actually has the owned image and reference');
  // Exercise the actual composer so both the image and reference bindings are sent.
  const sendAttached = async () => {
    const input = f.page.locator('textarea.cmp-input');
    const receipt = f.page.waitForResponse(r => r.request().method() === 'POST' &&
      new URL(r.url()).pathname === '/api/sessions/' + f.session.id + '/tasks');
    await input.press('Enter');
    await until(() => f.adapters[0].pendingSteer);
    f.adapters[0].rejectSteer(Object.assign(Error('Synthetic active turn rejected live input'), { fallback: 'queue', delivered: false }));
    const response = await receipt;
    assert.equal(response.status(), 202);
    const task = (await response.json()).task;
    assert.equal(task.status, 'queued');
    assert.equal(task.input.text, 'REPORT_TWO_QUEUED_IMAGE_AND_REF');
    return task.id;
  };
  await f.page.locator('textarea.cmp-input').fill('REPORT_TWO_QUEUED_IMAGE_AND_REF');
  const oldTask = await sendAttached();
  const original = f.relay.getTask(oldTask);
  assert.deepEqual([...original.input.attachments].sort(), [f.seeded.image.id, f.seeded.reference.id].sort());
  assert.deepEqual(original.input.references, [f.seeded.reference.id]);
  await f.page.evaluate(id => MH.go('#/task/' + id), f.seeded.other);
  await f.page.locator('textarea.cmp-input').fill('REPORT_TWO_B_DRAFT_UNCHANGED');
  await f.page.evaluate(id => MH.go('#/task/' + id), f.session.id);
  await require('./open-queue-panel.cjs')(f.page, oldTask);
  await queuedRow(f, oldTask).waitFor();
  await queueMenuAction(f, oldTask, '撤回到输入框');
  await until(() => f.relay.getTask(oldTask).status === 'cancelled');
  await f.page.waitForFunction(() => document.querySelector('textarea.cmp-input')?.value.includes('REPORT_TWO_QUEUED_IMAGE_AND_REF'));
  assert.equal(await f.page.locator('.cmp-file-name').count(), 2, 'recall restores both kinds after the original composer was unmounted');
  assert.ok((await f.page.locator('.cmp-file-name').allTextContents()).includes('REPORT_TWO_OWNER_A.png'));
  assert.ok((await f.page.locator('.cmp-file-name').allTextContents()).includes('REPORT_TWO_REFERENCE.txt'));
  const recall = f.posts.find(row => row.path.endsWith('/' + oldTask + '/recall'));
  assert.ok(recall, 'UI uses the atomic owner-bound recall endpoint'); assert.equal(recall.body.sessionId, f.session.id);
  await f.page.reload();
  await f.page.waitForFunction(() => document.querySelector('textarea.cmp-input')?.value.includes('REPORT_TWO_QUEUED_IMAGE_AND_REF'));
  assert.equal(await f.page.locator('.cmp-file-name').count(), 2, 'the restored image/reference draft also survives a real page reload');
  const newTask = await sendAttached(); assert.notEqual(newTask, oldTask);
  const resent = f.relay.getTask(newTask);
  assert.deepEqual([...resent.input.attachments].sort(), [...original.input.attachments].sort());
  assert.deepEqual(resent.input.references, original.input.references);
  const posts = f.posts.filter(row => row.path.endsWith('/sessions/' + f.session.id + '/tasks'));
  assert.equal(posts.length, 2, 'only the original and the explicit resend are submitted');
  await f.page.evaluate(id => MH.go('#/task/' + id), f.seeded.other);
  await f.page.waitForFunction(() => document.querySelector('textarea.cmp-input')?.value === 'REPORT_TWO_B_DRAFT_UNCHANGED');
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});
test('actual usage aggregation and page show the paired known sample without treating missing cache observations as zero', {timeout: 30000}, async t => {
  const f = await fixture(t, async ({relay, session}) => {
    session.messages = [message('known-hit', 'SYNTHETIC_USAGE_KNOWN', piUsage(100, 80)), message('unknown-cache', 'SYNTHETIC_USAGE_MISSING', piUsage(1000, 0, true)),
      message('known-zero', 'SYNTHETIC_USAGE_ZERO', piUsage(200, 0)), message('unknown-all', 'SYNTHETIC_USAGE_NO_DATA', null)];
    relay.touchSession(session); relay.saveNow();
  });
  const usage = f.relay.getUsage(new URLSearchParams());
  assert.equal(usage.totals.cacheHitReadTokens, 80); assert.equal(usage.totals.cacheHitInputTokens, 300);
  assert.equal(usage.totals.cacheHitUnknownTurns, 2); assert.equal(usage.totals.unknownTurns, 1);
  await f.page.evaluate(() => MH.go('#/usage'));
  await f.page.getByText('已知样本命中率', {exact: true}).first().waitFor();
  assert.match(await f.page.locator('.us-page, .usage, main').first().innerText(), /26\.7%/);
  const hitKpi = f.page.locator('.us-kpi').filter({has: f.page.getByText('缓存命中率', {exact: true})});
  assert.equal(await hitKpi.locator('.us-kpi-val').innerText(), '未知', 'known sample does not impersonate complete overall coverage');
  assert.match(await hitKpi.innerText(), /已知样本命中率\s*26\.7%（2\/4\s*轮）/);
  await f.page.locator('details.us-notes summary').click();
  assert.match(await f.page.locator('details.us-notes').innerText(), /缓存口径已知\s*2\s*\/\s*4\s*轮/);
  assert.match(await f.page.locator('details.us-notes').innerText(), /已知样本缓存读取\s*80\s*token/);
  assert.match(await f.page.locator('details.us-notes').innerText(), /未知\s*2\s*轮|2\s*轮未知/);
  assert.deepEqual(f.pageErrors, []); assert.deepEqual(f.external, []);
});
