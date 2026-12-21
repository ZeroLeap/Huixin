'use strict';
// Actual loopback HTTP -> Relay -> attachment index. Synthetic PNG and private
// temp data only; all native/model/credential/network discovery is forbidden.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const child = require('node:child_process');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[name] = () => { throw Error('UPLOAD_RECEIPT_NO_PROCESS:' + name); };
globalThis.fetch = () => { throw Error('UPLOAD_RECEIPT_NO_EXTERNAL_FETCH'); };
const {createRelay} = require('../lib/relay'), {createAppServer} = require('../lib/http'), {createMemoryVault} = require('../lib/model-sources');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const image = key => ({name: 'synthetic.png', mime: 'image/png', data: PNG, clientRequestId: key});
function request(port, method, route, body) {
  const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: '127.0.0.1', port, method, path: route, headers: {Host: '127.0.0.1:' + port, Origin: 'http://127.0.0.1:' + port,
      ...(data ? {'Content-Type': 'application/json', 'Content-Length': data.length} : {})}}, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject); res.on('end', () => {
        const bytes = Buffer.concat(chunks); let json; try {json = JSON.parse(bytes.toString('utf8'));} catch (_) {}
        resolve({status: res.statusCode, json, bytes});
      });
    });
    req.on('error', reject); req.setTimeout(5000, () => req.destroy(Error('SYNTHETIC_UPLOAD_HTTP_TIMEOUT'))); req.end(data);
  });
}
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-upload-receipts-')), project = path.join(root, 'project'), home = path.join(root, 'empty-home');
  fs.mkdirSync(project); const vault = createMemoryVault(); vault.get = async () => { throw Error('UPLOAD_RECEIPT_NO_CREDENTIAL'); };
  const options = {dataDir: path.join(root, 'data'), artifactTimer: false, schedules: {timer: false}, projectMenu: {timer: false},
    resolveEngines: () => [], libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    harnessScanner: {peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({scanning: false}), readLocalAuthAsync: async () => ({status: 'unknown'}), async close() {}},
    nativeHistory: {home, roots: {codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: []}},
    git: {run: async () => ({ok: false, stderr: 'synthetic'})}, managedBrowserOptions: {profileRoot: path.join(root, 'browser-profile')},
    createCodex() {throw Error('UPLOAD_RECEIPT_NO_ADAPTER');}, createPi() {throw Error('UPLOAD_RECEIPT_NO_ADAPTER');}, createGrok() {throw Error('UPLOAD_RECEIPT_NO_ADAPTER');}};
  let relay, server, port;
  const stop = async () => {
    if (server) {server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); server = null;}
    if (relay) {await relay.close(); relay = null;}
  };
  const start = async () => {
    relay = createRelay(options); relay.patchSettings({autoCollectArtifacts: false});
    server = createAppServer({relay, publicDir: project, port: 0});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); port = server.address().port;
    assert.ok(![8787, 8809].includes(port));
  };
  t.after(async () => {await stop(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-upload-receipts-/); fs.rmSync(root, {recursive: true, force: true});});
  await start();
  return {get relay() {return relay;}, session: () => relay.createSession({engine: 'codex', project}), post: (sid, body) => request(port, 'POST', `/api/sessions/${sid}/attachments`, body),
    remove: (sid, id) => request(port, 'DELETE', `/api/sessions/${sid}/attachments/${id}`),
    get: route => request(port, 'GET', route), async restart() {await stop(); await start();}};
}

test('HTTP uploads and removals commit the small index without a synchronous state snapshot', async t => {
  const f = await fixture(t), session = f.session(), relay = f.relay;
  const save = t.mock.method(relay.store, 'save'), soon = t.mock.method(relay, 'saveSoon');
  const index = () => JSON.parse(fs.readFileSync(path.join(relay.store.dataDir, 'attachments.json'), 'utf8'));
  const a = await f.post(session.id, image('coalesced-first'));
  const b = await f.post(session.id, image('coalesced-second'));
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(index()[a.json.id].sessionId, session.id);
  assert.equal((await f.remove(session.id, a.json.id)).status, 200);
  assert.equal(index()[a.json.id], undefined);
  assert.equal(index()[b.json.id].clientRequestId, 'coalesced-second');
  assert.equal(save.mock.callCount(), 0);
  assert.ok(soon.mock.callCount() >= 3);
  await f.restart();
  const draft = (await f.get('/api/sessions/' + session.id)).json.draftAttachments;
  assert.deepEqual(draft.map(item => item.id), [b.json.id]);
});

test('restart with an older draft snapshot does not resurrect a committed removal', async t => {
  const f = await fixture(t), session = f.session();
  const removed = await f.post(session.id, image('removed')), kept = await f.post(session.id, image('kept'));
  f.relay.saveNow();
  // Model the on-disk boundary after index replacement but before the draft
  // worker runs. A final control save also sees the older draft in this case.
  f.relay.files.remove(removed.json.id, session.id);
  assert.equal(session.draftAttachments.length, 2);
  await f.restart();
  const restored = (await f.get('/api/sessions/' + session.id)).json.draftAttachments;
  assert.deepEqual(restored.map(item => item.id), [kept.json.id]);
});

test('project references publish source metadata in the first and only index commit', async t => {
  const f = await fixture(t), session = f.session();
  const source = path.join(session.project, 'fixture.txt');
  fs.writeFileSync(source, 'project reference');
  const index = path.join(f.relay.store.dataDir, 'attachments.json');
  const rename = fs.renameSync;
  const commits = [];
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === index) commits.push(JSON.parse(fs.readFileSync(from, 'utf8')));
    return rename(from, to);
  });
  f.relay.addReference(session.id, {path: 'fixture.txt'});
  assert.equal(commits.length, 1);
  const record = Object.values(commits[0])[0];
  assert.equal(record.sourcePath, 'fixture.txt');
  assert.equal(record.absoluteSource, fs.realpathSync(source));
  assert.match(record.hash, /^[a-f0-9]{64}$/);
  assert.equal(session.draftAttachments[0].absoluteSource, undefined);
});

test('retrying the eighth accepted upload returns its original receipt without consuming a ninth draft slot', {timeout: 10000}, async t => {
  const f = await fixture(t), session = f.session();
  for (let i = 0; i < 7; i++) assert.equal((await f.post(session.id, image('synthetic-prefix-' + i))).status, 201);
  const eighth = await f.post(session.id, image('synthetic-eighth')); assert.equal(eighth.status, 201);
  const repeated = await f.post(session.id, image('synthetic-eighth'));
  assert.equal(repeated.status, 201); assert.equal(repeated.json.id, eighth.json.id);
  const state = await f.get('/api/sessions/' + session.id);
  assert.equal(state.json.draftAttachments.length, 8);
  assert.equal(new Set(state.json.draftAttachments.map(file => file.id)).size, 8);
  assert.equal((await f.post(session.id, image('synthetic-genuinely-new-ninth'))).status, 400);
  const bytes = await f.get('/api/files/' + eighth.json.id); assert.equal(bytes.status, 200); assert.deepEqual(bytes.bytes, Buffer.from(PNG, 'base64'));
});

test('one upload key with different bytes is a conflict and retains the original attachment', {timeout: 10000}, async t => {
  const f = await fixture(t), session = f.session(), body = image('synthetic-exact-content');
  const first = await f.post(session.id, body); assert.equal(first.status, 201);
  const changed = await f.post(session.id, {...body, data: Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from([0])]).toString('base64')});
  assert.equal(changed.status, 409);
  const state = await f.get('/api/sessions/' + session.id); assert.equal(state.json.draftAttachments.length, 1);
  const bytes = await f.get('/api/files/' + first.json.id); assert.deepEqual(bytes.bytes, Buffer.from(PNG, 'base64'));
});

test('upload receipt keys are isolated by owner and survive a normal close and same-data-directory restart', {timeout: 10000}, async t => {
  const f = await fixture(t), a = f.session(), b = f.session(), body = image('synthetic-shared-client-key');
  const first = await f.post(a.id, body), other = await f.post(b.id, body);
  assert.equal(first.status, 201); assert.equal(other.status, 201); assert.notEqual(first.json.id, other.json.id);
  await f.restart();
  const againA = await f.post(a.id, body), againB = await f.post(b.id, body);
  assert.equal(againA.status, 201); assert.equal(againB.status, 201);
  assert.equal(againA.json.id, first.json.id); assert.equal(againB.json.id, other.json.id);
  for (const owner of [a, b]) assert.equal((await f.get('/api/sessions/' + owner.id)).json.draftAttachments.length, 1);
});
