'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { compactPersistedSession, createStore, fileOf } = require('../app/lib/store');
const { createIncrementalStateSerializer } = require('../app/lib/store-persistence');

function requestJson(baseUrl, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const url = new URL(urlPath, baseUrl);
    const req = http.request(url, {
      method,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text, json: JSON.parse(text) });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('PATCH /api/sessions/:id { draft } defers persistence and ?compact=1 returns a tiny receipt while default stays full', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-draft-lag-'));
  let syncWrites = 0;
  const io = {
    ...fs,
    writeFileSync(...args) {
      syncWrites++;
      return fs.writeFileSync(...args);
    },
  };
  const relay = createRelay({
    dataDir: root,
    persistenceFs: io,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    nativeHistory: { home: path.join(root, 'empty-home'), env: {}, roots: {} },
    harnessScanner: { subscribe: () => () => {}, peek: () => [], status: () => ({}), async close() {} },
  });
  const server = createAppServer({ relay, publicDir: path.join(ROOT, 'v05'), port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await relay.close({ discardWrites: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const session = relay.createSession({ engine: 'codex', project: path.join(root, 'proj') });
  session.messages.push({ id: 'm1', role: 'user', text: 'payload '.repeat(2000), status: 'completed' });
  relay.saveNow();

  const writesBefore = syncWrites;
  const compactRes = await requestJson(baseUrl, 'PATCH', `/api/sessions/${encodeURIComponent(session.id)}?compact=1`, { draft: 'hello world' });
  assert.equal(compactRes.status, 200);
  assert.equal(syncWrites, writesBefore, 'draft PATCH must defer persistence instead of calling synchronous store.save()');
  assert.equal(compactRes.json.compact, true);
  assert.equal(compactRes.json.id, session.id);
  assert.equal(compactRes.json.draft, 'hello world');
  assert.equal(typeof compactRes.json.rev, 'number');
  assert.equal('messages' in compactRes.json, false, 'compact receipt must omit large messages array');
  assert.ok(compactRes.text.length < 512, `compact response should be tiny, got ${compactRes.text.length} bytes`);

  // Ephemeral unread / scrollTop compact PATCH also defers persistence (guards wrapper arg forwarding)
  const unreadRes = await requestJson(baseUrl, 'PATCH', `/api/sessions/${encodeURIComponent(session.id)}?compact=1`, { unread: true });
  assert.equal(unreadRes.status, 200);
  assert.equal(unreadRes.json.compact, true);
  assert.equal(unreadRes.json.unread, true);
  assert.equal(syncWrites, writesBefore, 'unread PATCH must defer persistence through session-deletion wrapper');

  const scrollRes = await requestJson(baseUrl, 'PATCH', `/api/sessions/${encodeURIComponent(session.id)}?compact=1`, { scrollTop: 320 });
  assert.equal(scrollRes.status, 200);
  assert.equal(scrollRes.json.scrollTop, 320);
  assert.equal(syncWrites, writesBefore, 'scrollTop PATCH must defer persistence');

  // Default PATCH without ?compact=1 preserves full session response contract
  const fullRes = await requestJson(baseUrl, 'PATCH', `/api/sessions/${encodeURIComponent(session.id)}`, { draft: 'hello full' });
  assert.equal(fullRes.status, 200);
  assert.equal(syncWrites, writesBefore, 'default draft PATCH also defers persistence');
  assert.equal(fullRes.json.draft, 'hello full');
  assert.ok(Array.isArray(fullRes.json.messages) && fullRes.json.messages.length === 1);
});

test('compactPersistedSession shrinks completed read items and deduplicates output/texts while keeping failed reads, image notes and cmd output', () => {
  const big = 'HEAD_' + 'a'.repeat(5000) + '_TAIL';
  const imgText = '已载入图片 foo.png (PNG 800x600 12KB sha256: ' + '0'.repeat(64) + ') ' + 'z'.repeat(400);
  const session = {
    id: 's_read_compact',
    engine: 'antigravity',
    messages: [{
      id: 'a1',
      role: 'agent',
      status: 'completed',
      text: 'done',
      execution: {
        items: [
          { id: 'r_ok', type: 'read', status: 'completed', texts: [big], output: big, detail: big },
          { id: 'r_fail', type: 'read', status: 'failed', isError: true, texts: [big] },
          { id: 'r_img', type: 'read', status: 'completed', texts: [imgText] },
          { id: 'cmd1', type: 'execute', status: 'completed', output: 'CMD_OUT', aggregatedOutput: 'CMD_OUT', texts: ['CMD_OUT'] },
        ],
      },
    }],
  };
  compactPersistedSession(session);
  const [rOk, rFail, rImg, cmd1] = session.messages[0].execution.items;
  assert.ok(rOk.output.length <= 320, `completed read output should compact tightly, got ${rOk.output.length}`);
  assert.ok(rOk.detail.length <= 320, `completed read detail should compact tightly, got ${rOk.detail.length}`);
  assert.equal(rOk.texts, undefined, 'duplicate read texts matching output should be dropped');
  assert.ok(rFail.texts[0].length > 1000 && rFail.texts[0].length <= 2600, 'failed read preserves diagnostic window');
  assert.equal(rImg.texts[0], imgText, 'image note read stays intact for thumbnail parsing');
  assert.equal(cmd1.output, 'CMD_OUT');
  assert.equal(cmd1.texts, undefined, 'duplicate command texts dropped when output exists');
  assert.equal(cmd1.aggregatedOutput, undefined, 'duplicate aggregatedOutput dropped when equal to output');
});

test('incremental state serializer + reusable snapshot worker produces bit-exact state.json off-thread', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-inc-worker-'));
  const store = createStore(root, { incrementalDeferredSnapshot: true });
  t.after(async () => {
    await store.closeDeferred();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  store.state.sessions.s1 = { id: 's1', rev: 1, title: 'A', draft: 'one', messages: [{ id: 'm1', role: 'user', text: 'hi' }], busy: false };
  store.state.sessions.s2 = { id: 's2', rev: 2, title: 'B', draft: 'two', messages: [{ id: 'm2', role: 'user', text: 'yo' }], busy: false };
  store.state.artifacts.a1 = { id: 'a1', sessionId: 's1', action: 'modified', diff: '+hello', hasContent: true };
  store.save();

  // Check serializer bit-exactness across mutations and deletions
  const ser = createIncrementalStateSerializer();
  const b1 = Buffer.from(ser.serializeToTransferableBytes(store.state));
  assert.equal(b1.toString('utf8'), JSON.stringify(store.state) + '\n');
  store.state.sessions.s1.draft = 'updated';
  store.state.sessions.s1.rev = 2;
  delete store.state.sessions.s2;
  const b2 = Buffer.from(ser.serializeToTransferableBytes(store.state));
  assert.equal(b2.toString('utf8'), JSON.stringify(store.state) + '\n');

  // Verify real reusable worker runs off-thread twice without parent-thread writes
  const origWrite = fs.writeFileSync, origFsync = fs.fsyncSync;
  let parentWrites = 0, parentFsyncs = 0;
  try {
    fs.writeFileSync = () => { parentWrites++; throw new Error('NO_PARENT_WRITE'); };
    fs.fsyncSync = () => { parentFsyncs++; throw new Error('NO_PARENT_FSYNC'); };
    store.state.sessions.s1.draft = 'worker-pass-1';
    store.state.sessions.s1.rev = 3;
    const r1 = await store.saveDeferred();
    assert.equal(r1.persisted, true);
    store.state.sessions.s1.draft = 'worker-pass-2';
    store.state.sessions.s1.rev = 4;
    const r2 = await store.saveDeferred();
    assert.equal(r2.persisted, true);
  } finally {
    fs.writeFileSync = origWrite;
    fs.fsyncSync = origFsync;
  }
  assert.equal(parentWrites, 0);
  assert.equal(parentFsyncs, 0);
  const onDisk = JSON.parse(fs.readFileSync(fileOf(root), 'utf8'));
  assert.equal(onDisk.sessions.s1.draft, 'worker-pass-2');
  assert.equal(onDisk.sessions.s2, undefined);
});

test('model.js O(1) native session index matches semantics, stays fast, and compact patchSession preserves object identity without emitting sessions', async () => {
  const emits = [];
  const patches = [];
  const MH = {
    state: { theme: 'light', panel: { open: false, tab: 'preview' }, projOpen: {}, tabs: [], compose: {} },
    on: () => () => {},
    emit: (evt, data) => emits.push({ evt, data }),
    save: () => {},
    api: {
      get: async () => ({}),
      post: async () => ({}),
      patch: async (url, body) => {
        patches.push({ url, body });
        return { id: 'sess_0', rev: 9, updatedAt: '2026-12-05T11:00:00Z', draft: body.draft, unread: false, scrollTop: 0, pinned: false, compact: true };
      },
      del: async () => ({}),
      qs: () => '',
      base: '',
    },
    engineName: (x) => x,
  };
  const ctx = {
    window: { MH, addEventListener: () => {} },
    MH,
    document: { hidden: false, addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    Map, Set, WeakMap, Date, Promise, setTimeout, clearTimeout, setInterval, clearInterval,
    console, URLSearchParams, encodeURIComponent,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'v05/js/model.js'), 'utf8'), ctx);
  const M = MH.model;

  // Semantics: exact binding > linked > nativeId, plus nativeFormat conflict guard
  const sExact = { id: 's_exact', engine: 'codex', nativeId: 'nid_1', nativeHistory: { id: 'nh_exact', engine: 'codex', nativeFormat: 'v2' }, messages: [] };
  const sConflict = { id: 's_conflict', engine: 'codex', nativeId: 'nid_2', nativeHistory: { id: 'nh_other', engine: 'codex', nativeFormat: 'v2' }, messages: [] };
  const sFallback = { id: 's_fallback', engine: 'codex', nativeId: 'nid_2', messages: [] };
  M.sessions = [sExact, sConflict, sFallback];
  M.nativeSessions = [
    { id: 'nh_exact', engine: 'codex', nativeId: 'nid_1', nativeFormat: 'v2' },
    { id: 'nh_old_fmt', engine: 'codex', nativeId: 'nid_2', nativeFormat: 'v1', linkedSessionId: 's_conflict' },
  ];
  assert.equal(M.nativeSessionLink(M.nativeSessions[0]), sExact);
  assert.equal(M.nativeSessionLink(M.nativeSessions[1]), sFallback, 'conflicting nativeFormat must skip s_conflict and match s_fallback');
  assert.equal(M.nativeSessionFor(sExact).id, 'nh_exact');
  assert.equal(M.nativeSessionFor(sFallback).id, 'nh_old_fmt');

  // Speed benchmark: 80 sessions x 300 native rows x 5 passes
  const mockSessions = [];
  for (let i = 0; i < 80; i++) {
    mockSessions.push({
      id: 'sess_' + i,
      title: 'Session ' + i,
      engine: i % 2 === 0 ? 'antigravity' : 'codex',
      project: 'D:/Proj' + (i % 8),
      nativeId: 'nat_' + i,
      nativeIds: { [i % 2 === 0 ? 'antigravity' : 'codex']: 'nat_' + i },
      nativeHistory: i < 30 ? { id: 'nh_' + i, engine: i % 2 === 0 ? 'antigravity' : 'codex', nativeId: 'nat_' + i } : null,
      messages: [{ id: 'msg_' + i, role: 'user', text: 'hi' }],
      rev: 1,
      updatedAt: '2026-12-05T10:00:00Z',
    });
  }
  const mockNative = [];
  for (let i = 0; i < 300; i++) {
    mockNative.push({
      id: 'nh_' + i,
      engine: i % 2 === 0 ? 'antigravity' : 'codex',
      nativeId: 'nat_' + i,
      project: 'D:/Proj' + (i % 8),
      linkedSessionId: i < 50 ? 'sess_' + i : null,
      updatedAt: '2026-12-05T09:00:00Z',
    });
  }
  M.sessions = mockSessions;
  M.nativeSessions = mockNative;
  const t0 = performance.now();
  for (let r = 0; r < 5; r++) {
    for (const s of M.sessions) M.nativeSessionFor(s);
    M.nativeSessionRows();
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 25, `5 indexed passes over 80x300 should be < 25ms, got ${elapsedMs.toFixed(2)}ms`);

  // Compact patchSession preserves object/message identities and emits 0 'sessions' events
  const originalSession = M.session('sess_0');
  const originalMessage = originalSession.messages[0];
  emits.length = 0;
  const updated = await M.patchSession('sess_0', { draft: 'typing fast' }, { compact: true });
  assert.equal(patches[0].url, '/api/sessions/sess_0?compact=1');
  assert.equal(updated, originalSession, 'compact patch keeps session object reference');
  assert.equal(updated.messages[0], originalMessage, 'compact patch keeps message object references');
  assert.equal(updated.draft, 'typing fast');
  assert.equal(updated.rev, 9);
  assert.equal(emits.filter((e) => e.evt === 'sessions').length, 0, 'ordinary draft typing must not trigger full sessions re-render');
});

test('frontend typing and switching fast-paths are wired in composer.js, view-thread.js, and panel.js', () => {
  const composerSrc = fs.readFileSync(path.join(ROOT, 'v05/js/composer.js'), 'utf8');
  assert.match(composerSrc, /M\.patchSession\(sessionId,\s*\{\s*draft:\s*draft\.text\s*\},\s*\{\s*compact:\s*true\s*\}\)/);
  assert.match(composerSrc, /const hasMention = val\.includes\('@'\) \|\| val\.includes\('＠'\);/);
  assert.match(composerSrc, /if \(!hasMention && !hadRecipients\) return;/);
  assert.match(composerSrc, /function syncTypingBar\(\)/);
  assert.match(composerSrc, /syncTypingBar\(\);/);

  const threadSrc = fs.readFileSync(path.join(ROOT, 'v05/js/view-thread.js'), 'utf8');
  assert.match(threadSrc, /function shouldRefreshNativeHistory\(s\)/);
  assert.doesNotMatch(threadSrc, /if \(hasNativeTranscript\(s\)\) loadNativeHistory\(\{ refresh: true \}\)/);

  const panelSrc = fs.readFileSync(path.join(ROOT, 'v05/js/panel.js'), 'utf8');
  assert.match(panelSrc, /if \(ch !== 'open'\) return false;/);
  assert.match(panelSrc, /if \(show \|\| !a\.dataset\.panelMode\) layout\(\);/);
});

test('GET /api/files/:id caches immutable image attachments privately with ETag/304 while text stays no-store', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-img-cache-'));
  const relay = createRelay({
    dataDir: root,
    defaultWorkspace: root,
    persistence: { incrementalDeferredSnapshot: true },
  });
  const server = createAppServer({ relay, publicDir: path.join(ROOT, 'v05'), port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const s = relay.createSession({ engine: 'codex', project: root });
  // Minimal valid 1x1 PNG
  const png1x1 = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex'
  );
  const imgMeta = relay.addAttachment(s.id, { name: 'image.png', mime: 'image/png', data: png1x1.toString('base64') });
  const txtMeta = relay.addAttachment(s.id, { name: 'note.txt', mime: 'text/plain', data: Buffer.from('hello').toString('base64') });

  const rawGet = (urlPath, headers = {}) => new Promise((resolve, reject) => {
    http.get(new URL(urlPath, baseUrl), { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });

  const imgRes = await rawGet(`/api/files/${imgMeta.id}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers['cache-control'], 'private, max-age=3600, immutable');
  assert.ok(imgRes.headers.etag, 'image response should include ETag');
  assert.deepEqual(imgRes.body, png1x1);

  const notModified = await rawGet(`/api/files/${imgMeta.id}`, { 'if-none-match': imgRes.headers.etag });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);

  const txtRes = await rawGet(`/api/files/${txtMeta.id}`);
  assert.equal(txtRes.status, 200);
  assert.equal(txtRes.headers['cache-control'], 'no-store');
});

test('image preview modals show loading stage without header-only collapse and handle sync failure + retry', () => {
  const agentViewSrc = fs.readFileSync(path.join(ROOT, 'v05/js/agent-view.js'), 'utf8');
  assert.match(agentViewSrc, /function mountImageModal\(dialog, src, onRecovered\)/);
  assert.match(agentViewSrc, /um-image-loading/);
  assert.match(agentViewSrc, /data-image-retry/);
  assert.match(agentViewSrc, /if \(img\.complete\)\s*\{\s*if \(img\.naturalWidth > 0\) markLoaded\(\);\s*else markFailed\(\);/);

  const composerSrc = fs.readFileSync(path.join(ROOT, 'v05/js/composer.js'), 'utf8');
  assert.match(composerSrc, /function openComposerImageModal\(title, url, onClose\)/);
  assert.match(composerSrc, /openComposerImageModal\(title, '\/api\/files\/' \+ fid\)/);
  assert.match(composerSrc, /cmp-image-loading/);

  const threadCss = fs.readFileSync(path.join(ROOT, 'v05/css/thread.css'), 'utf8');
  assert.match(threadCss, /\.um-image-full\.is-loading\s*\{[^}]*min-height:\s*200px/);
  assert.match(threadCss, /\.um-image-full\.is-loading > \.um-image-loading\s*\{\s*display:\s*flex/);

  const composerCss = fs.readFileSync(path.join(ROOT, 'v05/css/composer.css'), 'utf8');
  assert.match(composerCss, /\.cmp-image-stage\.is-loading\s*\{[^}]*min-height:\s*200px/);
  assert.match(composerCss, /\.cmp-image-stage\.is-loading > \.cmp-image-loading\s*\{\s*display:\s*flex/);
});

test('Delta Worker invalidates cache on control save() and non-rev artifactCapture mutations without losing data', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-delta-invalidate-'));
  const store = createStore(root, { incrementalDeferredSnapshot: true });
  t.after(async () => {
    await store.closeDeferred();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  store.state.sessions.s1 = {
    id: 's1',
    rev: 5,
    busy: false,
    updatedAt: '2026-12-05T10:00:00Z',
    draft: '',
    messages: [{ id: 'm1', role: 'agent', status: 'completed', text: 'done', artifacts: [] }],
  };
  store.state.sessions.s2 = {
    id: 's2',
    rev: 1,
    busy: false,
    updatedAt: '2026-12-05T10:00:00Z',
    draft: 'a',
    messages: [],
  };
  store.state.artifacts.art1 = { id: 'art1', sessionId: 's1', rel: 'a.js', status: 'ready', bytes: 12 };

  // 1. Warm the persistent delta worker cache
  await store.saveDeferred();
  let disk = JSON.parse(fs.readFileSync(fileOf(root), 'utf8'));
  assert.deepEqual(disk.sessions.s1.messages[0].artifacts, []);

  // 2. Non-rev mutation like artifacts.js captureTurn -> saveDeferred MUST persist it
  store.state.sessions.s1.messages[0].artifacts = ['art1'];
  store.state.sessions.s1.messages[0].artifactCapture = { ids: ['art1'], basis: 'turn-workspace-snapshot', baselineStatus: 'complete' };
  store.state.artifacts.art1.revertedAt = '2026-12-05T10:01:00Z';
  await store.saveDeferred();
  disk = JSON.parse(fs.readFileSync(fileOf(root), 'utf8'));
  assert.deepEqual(disk.sessions.s1.messages[0].artifacts, ['art1']);
  assert.equal(disk.sessions.s1.messages[0].artifactCapture.baselineStatus, 'complete');
  assert.equal(disk.artifacts.art1.revertedAt, '2026-12-05T10:01:00Z');

  // 3. Direct control save() after an arbitrary field mutation without rev bump ->
  //    a subsequent deferred save on s2 MUST NOT overwrite s1 with stale worker cache!
  store.state.sessions.s1.customControlNote = 'must-survive-next-deferred-save';
  store.state.artifacts.art1.customMeta = 'fresh-control-save';
  store.save();

  store.state.sessions.s2.rev = 2;
  store.state.sessions.s2.draft = 'ab';
  await store.saveDeferred();

  disk = JSON.parse(fs.readFileSync(fileOf(root), 'utf8'));
  assert.equal(disk.sessions.s1.customControlNote, 'must-survive-next-deferred-save');
  assert.equal(disk.artifacts.art1.customMeta, 'fresh-control-save');
  assert.equal(disk.sessions.s2.draft, 'ab');
});

test('MH.modal close moves image children into leaving ghost instead of deep-cloning <img>', () => {
  const coreSrc = fs.readFileSync(path.join(ROOT, 'v05/js/core.js'), 'utf8');
  assert.match(coreSrc, /const moveChildren = node === dlg && typeof node\.querySelector === 'function' && !!node\.querySelector\('img'\);/);
  assert.match(coreSrc, /const ghost = node\.cloneNode\(!moveChildren\);/);
  assert.match(coreSrc, /while \(node\.firstChild\) ghost\.appendChild\(node\.firstChild\);/);
});
