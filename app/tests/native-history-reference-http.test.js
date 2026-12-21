"use strict";

// Synthetic roots, throw-on-use factories and vault: never discover local agents.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");

async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-reference-http-"));
  const project = path.join(dir, "project"), source = path.join(dir, "codex", "rollout-synthetic.jsonl");
  fs.mkdirSync(project); fs.mkdirSync(path.dirname(source), { recursive: true });
  const rows = [{ type: "session_meta", payload: { id: "native-exact", cwd: options.noProject ? null : project, timestamp: "2026-10-25T10:00:00.000Z" } },
    ...Array.from({ length: 610 }, (_, i) => ({ type: "event_msg", timestamp: "2026-10-25T10:01:00.000Z", payload: { type: i % 2 ? "agent_message" : "user_message", message: `Synthetic reference message ${i}` } }))];
  const write = () => fs.writeFileSync(source, rows.map(JSON.stringify).join("\n") + "\n"); write();
  let factories = 0, vaultReads = 0, scans = 0;
  const vault = createMemoryVault(); vault.get = async () => { vaultReads++; throw Error("NO_VAULT_READ"); };
  const scanner = { peek: () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, close: async () => {}, scan: async () => { scans++; throw Error("NO_SCANNING"); } };
  const relay = createRelay({ dataDir: path.join(dir, "mh"), nativeHistory: { home: dir, roots: { codex: [path.dirname(source)], grok: [path.join(dir, "grok")], claude: [path.join(dir, "claude")], kimi: [path.join(dir, "kimi")], kimi2: [path.join(dir, "kimi2")], pi: [path.join(dir, "external-pi")], ...(options.antigravityRoot ? { antigravity: [options.antigravityRoot] } : {}) }, cacheMs: 0 },
    noModelCalls: true, engineScanner: scanner, harnessScanner: scanner, skillRoots: [], mcpSources: [], modelSourceVault: vault,
    artifactTimer: false, schedules: { timer: false }, createCodex: () => { factories++; throw Error("NO_FACTORY"); } });
  const server = createAppServer({ relay, publicDir: path.join(dir, "public"), port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, route, body, origin = base) => {
    const response = await fetch(base + route, { method, headers: { ...(origin ? { Origin: origin } : {}), "Content-Type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(factories, 0); assert.equal(vaultReads, 0); assert.equal(scans, 0);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-reference-http-/);
    fs.rmSync(dir, { recursive: true });
  });
  const listed = await request("GET", "/api/native-sessions"); assert.equal(listed.status, 200);
  return { relay, dir, project, source, rows, write, request, item: listed.body.items[0] };
}

test("HTTP pages expose the entire native source without MH copies or writes; reference persists metadata only and is idempotent", async t => {
  const f = await fixture(t), before = fs.readFileSync(f.source), stateBefore = JSON.stringify(f.relay.store.state);
  let cursor, seen = [], pages = 0;
  do {
    const out = await f.request("GET", `/api/native-sessions/${f.item.id}/messages?limit=71${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    assert.equal(out.status, 200); seen.unshift(...out.body.messages); cursor = out.body.nextCursor; pages++;
    assert.ok(pages < 30);
  } while (cursor);
  assert.equal(seen.length, 610); assert.equal(seen[0].text, "Synthetic reference message 0"); assert.equal(seen.at(-1).text, "Synthetic reference message 609");
  assert.equal(new Set(seen.map(m => m.id)).size, 610); assert.equal(JSON.stringify(f.relay.store.state), stateBefore);
  f.relay.patchSettings({ defaultProject: f.project, defaultModel: "must-not-inherit", defaultEffort: "high" });
  f.relay.nativeHistory.read = async () => { throw Error("REFERENCE_MUST_NOT_READ_LEGACY_PREVIEW"); };
  const results = await Promise.all(Array.from({ length: 4 }, () => f.request("POST", `/api/native-sessions/${f.item.id}/reference`, {})));
  assert.equal(new Set(results.map(r => r.body.session.id)).size, 1);
  const { session, source } = results[0].body; assert.deepEqual(session.messages, []); assert.equal(source.messages, undefined);
  assert.equal(session.model, null); assert.equal(session.effort, null); assert.equal(session.project, f.project);
  assert.equal(session.nativeHistories.codex.sourceUpdatedAt, f.item.updatedAt); assert.equal(session.nativeHistories.codex.mode, "reference");
  assert.equal(session.lastActivityAt, null); assert.deepEqual(session.contextCursors, {});
  const saved = fs.readFileSync(path.join(f.dir, "mh", "state.json"), "utf8");
  // Catalog titles may derive from the first question; transcript bodies/roles
  // must remain exclusively in the native source and the transient HTTP page.
  assert.equal(saved.includes("Synthetic reference message 609"), false); assert.equal(saved.includes('"role":'), false);
  const stable = JSON.stringify(f.relay.getSession(session.id));
  assert.equal((await f.request("POST", `/api/native-sessions/${f.item.id}/reference`, {})).status, 200);
  assert.equal(JSON.stringify(f.relay.getSession(session.id)), stable); assert.equal(fs.readFileSync(path.join(f.dir, "mh", "state.json"), "utf8"), saved);
  assert.deepEqual(fs.readFileSync(f.source), before);
});

test("reference can view an active linked chat without changing tasks, messages, cursors or runtime", async t => {
  const f = await fixture(t), session = f.relay.createSession({ project: f.project, engine: "codex", nativeId: "native-exact", model: "chosen" });
  session.messages = [{ id: "mh-user", role: "user", text: "MH record" }, { id: "legacy", role: "agent", text: "Old copied record", nativeHistoryId: f.item.id, status: "running", approvals: [{ status: "pending" }] }];
  session.contextCursors.codex = "legacy"; session.busy = true;
  f.relay.store.state.tasks.synthetic = { sessionId: session.id, status: "queued" };
  let closes = 0; const runtime = { initializing: true, adapter: { close: async () => { closes++; return { exited: true }; } } }; f.relay.runtimes.set(session.id, runtime);
  const before = JSON.stringify(f.relay.store.state);
  const out = await f.request("POST", `/api/native-sessions/${f.item.id}/reference`, {});
  assert.equal(out.status, 200); assert.equal(out.body.session.id, session.id); assert.equal(out.body.created, false); assert.equal(out.body.source.id, f.item.id);
  assert.equal(JSON.stringify(f.relay.store.state), before); assert.equal(f.relay.runtimes.get(session.id), runtime); assert.equal(closes, 0);
  f.relay.runtimes.delete(session.id);
});

test("reference preserves legacy/MH content and source bindings from other engines, changing only safe metadata", async t => {
  const f = await fixture(t), session = f.relay.createSession({ project: f.project, engine: "grok", nativeId: "shared-native" });
  session.nativeIds.codex = "native-exact"; session.nativeHistories = { grok: { id: "legacy-grok", engine: "grok", sourceFingerprint: "keep" } }; session.nativeHistory = session.nativeHistories.grok;
  session.title = "My custom title"; session.updatedAt = "2026-10-01T00:00:00Z"; session.lastActivityAt = "2026-09-30T00:00:00Z";
  session.messages = [{ id: "old", role: "user", text: "Retain old copy", nativeHistoryId: f.item.id }]; session.contextCursors.codex = "old";
  const beforeMessages = JSON.stringify(session.messages), beforeCursors = JSON.stringify(session.contextCursors);
  const out = await f.request("POST", `/api/native-sessions/${f.item.id}/reference`, {}); assert.equal(out.status, 200);
  assert.equal(out.body.session.id, session.id); assert.equal(session.title, "My custom title"); assert.equal(session.nativeHistories.grok.sourceFingerprint, "keep"); assert.equal(session.nativeHistory.engine, "grok");
  assert.equal(session.nativeHistories.codex.nativeId, "native-exact"); assert.equal(session.updatedAt, "2026-10-01T00:00:00Z"); assert.equal(session.lastActivityAt, "2026-09-30T00:00:00Z");
  assert.equal(JSON.stringify(session.messages), beforeMessages); assert.equal(JSON.stringify(session.contextCursors), beforeCursors);
  const fingerprint = session.nativeHistories.codex.sourceFingerprint;
  f.rows.push({ type: "event_msg", payload: { type: "user_message", message: "Externally appended" } }); f.write();
  await f.request("POST", `/api/native-sessions/${f.item.id}/reference`, {});
  assert.notEqual(session.nativeHistories.codex.sourceFingerprint, fingerprint);
});

test("missing native cwd creates a read-only metadata reference without default-project fallback", async t => {
  const f = await fixture(t, { noProject: true }); f.relay.patchSettings({ defaultProject: f.project });
  const out = await f.request("POST", `/api/native-sessions/${f.item.id}/reference`, {}); assert.equal(out.status, 201);
  assert.equal(out.body.session.project, null); assert.equal(out.body.session.nativeHistory.canResume, false); assert.deepEqual(out.body.session.messages, []);
  assert.throws(() => f.relay.assertNativeHistoryWritable(f.relay.getSession(out.body.session.id), "codex"), e => e.statusCode === 409);
});

test("reference and page routes reject unsafe origins, bodies, paths, query options and malformed cursors", async t => {
  const f = await fixture(t), prefix = `/api/native-sessions/${f.item.id}`;
  for (const origin of [null, "http://127.0.0.1:1"]) assert.equal((await f.request("POST", prefix + "/reference", {}, origin)).status, 403);
  assert.equal((await f.request("GET", prefix + "/messages", undefined, "http://127.0.0.1:1")).status, 403);
  for (const body of [null, [], { path: f.source }, { nativeId: "replacement" }]) assert.equal((await f.request("POST", prefix + "/reference", body)).status, 400);
  assert.equal((await f.request("POST", prefix + "/reference", { payload: "x".repeat(2048) })).status, 413);
  for (const query of ["path=auth.json", "engine=grok", "limit=0", "limit=-1", "limit=999999", "limit=2x", "cursor=../../outside", "limit=2&limit=3"]) assert.equal((await f.request("GET", prefix + "/messages?" + query)).status, 400, query);
  assert.equal((await f.request("POST", prefix + "/reference?path=x", {})).status, 400);
  assert.equal((await f.request("GET", "/api/native-sessions/arbitrary-file/messages")).status, 404);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, 0);
});

test("stored per-engine source references bypass sidebar pagination without copying body or rebinding the chat", async t => {
  const f = await fixture(t), session = f.relay.createSession({ project: f.project, engine: "grok", nativeId: "native-exact" });
  session.nativeIds.codex = "native-exact"; session.nativeIds.kimi = "not-on-disk"; session.nativeIds.unknown = "unsupported-source";
  const grok = path.join(f.dir, "grok", "encoded-project", "native-exact"); fs.mkdirSync(grok, { recursive: true });
  fs.writeFileSync(path.join(grok, "summary.json"), JSON.stringify({ info: { id: "native-exact", cwd: f.project }, generated_title: "Grok source" }));
  fs.writeFileSync(path.join(grok, "updates.jsonl"), JSON.stringify({ sessionId: "native-exact", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Synthetic Grok body" } } }) + "\n");
  // Make the target Codex record older than an entire sidebar page.
  const old = new Date("2026-09-01T00:00:00Z"); fs.utimesSync(f.source, old, old);
  for (let i = 0; i < 35; i++) fs.writeFileSync(path.join(path.dirname(f.source), `rollout-new-${i}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: `unlinked-${i}`, cwd: f.project } }) + "\n");
  const list = await f.request("GET", "/api/native-sessions?limit=30&refresh=1"); assert.equal(list.body.items.some(x => x.id === f.item.id), false);
  const before = JSON.stringify(f.relay.store.state);
  const result = await f.request("GET", `/api/native-sessions/for-session/${session.id}`);
  assert.equal(result.status, 200); assert.deepEqual(result.body.sources.map(x => x.engine).sort(), ["codex", "grok"]);
  assert.equal(result.body.sources.find(x => x.engine === "codex").id, f.item.id);
  assert.equal(result.body.statuses.find(x => x.engine === "kimi").status, "missing"); assert.equal(result.body.statuses.find(x => x.engine === "unknown").status, "unsupported");
  assert.equal(result.body.sources.every(x => !Object.hasOwn(x, "messages")), true); assert.equal(JSON.stringify(result.body).includes("Synthetic Grok body"), false);
  assert.equal(JSON.stringify(f.relay.store.state), before);
  assert.equal((await f.request("GET", `/api/native-sessions/for-session/${session.id}?engine=codex`)).status, 400);
  assert.equal((await f.request("GET", `/api/native-sessions/for-session/${session.id}`, undefined, "http://127.0.0.1:1")).status, 403);
});

test("HTTP history cursors reject other sources and changed snapshots", async t => {
  const f = await fixture(t), initial = await f.request("GET", `/api/native-sessions/${f.item.id}/messages?limit=2`); assert.equal(initial.status, 200); assert.ok(initial.body.nextCursor);
  const other = path.join(path.dirname(f.source), "rollout-other.jsonl"); fs.writeFileSync(other, JSON.stringify({ type: "session_meta", payload: { id: "other-native", cwd: f.project } }) + "\n");
  const otherItem = (await f.request("GET", "/api/native-sessions?refresh=1")).body.items.find(x => x.nativeId === "other-native");
  assert.equal((await f.request("GET", `/api/native-sessions/${otherItem.id}/messages?cursor=${encodeURIComponent(initial.body.nextCursor)}`)).status, 400);
  f.rows.push({ type: "event_msg", payload: { type: "agent_message", message: "Snapshot changed" } }); f.write();
  assert.equal((await f.request("GET", `/api/native-sessions/${f.item.id}/messages?cursor=${encodeURIComponent(initial.body.nextCursor)}`)).status, 409);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, 0);
});

test("relay close reports native-index cleanup failure and retries it", async t => {
  const f = await fixture(t); let attempts = 0;
  const originalClose = f.relay.nativeHistory.close.bind(f.relay.nativeHistory);
  f.relay.nativeHistory.close = async () => { if (++attempts === 1) throw Error("SYNTHETIC_INDEX_CLOSE_FAILURE"); await originalClose(); };
  await assert.rejects(f.relay.close(), e => e instanceof AggregateError && e.errors.some(x => x.message === "SYNTHETIC_INDEX_CLOSE_FAILURE"));
  await f.relay.close(); assert.equal(attempts, 2);
});

test("synthetic adapter simulation reuses unchanged native reference and refreshes externally changed source only on next execution", async t => {
  const f = await fixture(t), referenced = await f.request("POST", `/api/native-sessions/${f.item.id}/reference`, {});
  assert.equal(referenced.status, 201); const session = f.relay.getSession(referenced.body.session.id);
  let creates = 0, closes = 0, starts = 0; const resumed = [];
  f.relay._createAdapter = async () => {
    creates++; return { start: async () => {}, initialize: async () => ({}),
      threadResume: async params => { resumed.push(params.threadId); return { thread: { id: params.threadId } }; },
      threadStart: async () => { starts++; throw Error("MUST_NOT_START_NEW_NATIVE_SESSION"); }, close: async () => { closes++; return { exited: true }; } };
  };
  const job = () => ({ engine: "codex", protocol: "codex", nativeId: "native-exact", executionMode: "read-only", model: null, effort: null, integrations: {} });
  const first = await f.relay._ensureAdapter(session, job()), fingerprint = session.nativeHistory.sourceFingerprint, snapshot = JSON.stringify(session);
  assert.equal(await f.relay._ensureAdapter(session, job()), first); assert.equal(creates, 1); assert.equal(JSON.stringify(session), snapshot);
  f.rows.push({ type: "event_msg", payload: { type: "user_message", message: "External tail must not get copied" } }); f.write();
  const read = await f.request("GET", `/api/native-sessions/${f.item.id}/messages?limit=2`); assert.equal(read.status, 200);
  assert.equal(closes, 0); assert.equal(session.nativeHistory.sourceFingerprint, fingerprint);
  const second = await f.relay._ensureAdapter(session, job()); assert.notEqual(second, first); assert.equal(creates, 2); assert.equal(closes, 1);
  assert.deepEqual(resumed, ["native-exact", "native-exact"]); assert.equal(starts, 0); assert.notEqual(session.nativeHistory.sourceFingerprint, fingerprint);
  assert.deepEqual(session.messages, []); assert.equal(session.lastActivityAt, null);
});

test("next execution fails before any adapter operation if native source identity or requested binding changes", async t => {
  const f = await fixture(t), out = await f.request("POST", `/api/native-sessions/${f.item.id}/reference`, {}); assert.equal(out.status, 201);
  const session = f.relay.getSession(out.body.session.id), before = JSON.stringify(session);
  let adapterCalls = 0; f.relay._createAdapter = async () => { adapterCalls++; throw Error("NO_ADAPTER_FOR_WRONG_BINDING"); };
  await assert.rejects(f.relay._ensureAdapter(session, { engine: "codex", protocol: "codex", nativeId: "other-native" }), e => e.statusCode === 409);
  f.rows[0].payload.id = "substituted-native"; f.write();
  await assert.rejects(f.relay._ensureAdapter(session, { engine: "codex", protocol: "codex", nativeId: "native-exact" }), e => e.statusCode === 409 || e.statusCode === 404);
  assert.equal(adapterCalls, 0); assert.equal(JSON.stringify(session), before); assert.equal(f.relay.runtimes.size, 0);
});

test("HTTP exact source references isolate Kimi formats with the same native ID and never substitute a missing bound source", async t => {
  const f = await fixture(t), legacyDir = path.join(f.dir, "kimi", "legacy-hash", "shared-id"), modernDir = path.join(f.dir, "kimi2", "workspace", "shared-id");
  fs.mkdirSync(legacyDir, { recursive: true }); fs.mkdirSync(path.join(modernDir, "agents", "main"), { recursive: true });
  const legacyFile = path.join(legacyDir, "context.jsonl"); fs.writeFileSync(legacyFile, JSON.stringify({ role: "user", content: "Legacy source body" }) + "\n");
  fs.writeFileSync(path.join(modernDir, "state.json"), JSON.stringify({ cwd: f.project, title: "Modern title", createdAt: 1792972800000 }));
  fs.writeFileSync(path.join(modernDir, "agents", "main", "wire.jsonl"), JSON.stringify({ type: "context.append_message", message: { role: "user", content: "Modern source body" } }) + "\n");
  const list = await f.request("GET", "/api/native-sessions?engine=kimi&refresh=1"); assert.equal(list.body.items.length, 2);
  const modern = list.body.items.find(x => x.nativeFormat === "kimi2"), legacy = list.body.items.find(x => x.nativeFormat === "kimi-legacy"); assert.ok(modern && legacy);
  const a = await f.request("POST", `/api/native-sessions/${modern.id}/reference`, {}), b = await f.request("POST", `/api/native-sessions/${legacy.id}/reference`, {});
  assert.equal(a.status, 201); assert.equal(b.status, 201); assert.notEqual(a.body.session.id, b.body.session.id);
  assert.equal(a.body.session.nativeHistories.kimi.nativeFormat, "kimi2"); assert.equal(b.body.session.nativeHistories.kimi.nativeFormat, "kimi-legacy");
  const relisted = await f.request("GET", "/api/native-sessions?engine=kimi");
  assert.equal(relisted.body.items.find(x => x.id === modern.id).linkedSessionId, a.body.session.id); assert.equal(relisted.body.items.find(x => x.id === legacy.id).linkedSessionId, b.body.session.id);
  for (const [id, sourceId] of [[a.body.session.id, modern.id], [b.body.session.id, legacy.id]]) {
    const before = JSON.stringify(f.relay.store.state), refs = await f.request("GET", `/api/native-sessions/for-session/${id}`);
    assert.equal(refs.status, 200); assert.deepEqual(refs.body.sources.map(x => x.id), [sourceId]); assert.equal(refs.body.statuses[0].status, "ready"); assert.equal(JSON.stringify(f.relay.store.state), before);
  }
  const session = f.relay.store.state.sessions[a.body.session.id]; session.nativeHistories.kimi.nativeFormat = "kimi-legacy";
  const mismatched = await f.request("GET", `/api/native-sessions/for-session/${session.id}`); assert.deepEqual(mismatched.body.sources, []); assert.equal(mismatched.body.statuses[0].status, "changed");
  session.nativeHistories.kimi.nativeFormat = "kimi2";
  fs.unlinkSync(legacyFile); await f.request("GET", "/api/native-sessions?refresh=1");
  const missing = await f.request("GET", `/api/native-sessions/for-session/${b.body.session.id}`); assert.deepEqual(missing.body.sources, []); assert.ok(["missing", "changed"].includes(missing.body.statuses[0].status));
});

test("only trusted app Pi sessions with a native restore handle are resumable; explicit roots remain isolated", async t => {
  const f = await fixture(t), managed = path.join(f.dir, "mh", "pi-sessions"), external = path.join(f.dir, "external-pi");
  fs.mkdirSync(managed, { recursive: true }); fs.mkdirSync(external, { recursive: true });
  const source = (id, cwd) => [{ type: "session", version: 3, id, cwd, timestamp: "2026-10-26T00:00:00Z" }, { type: "message", id: "u", parentId: null, message: { role: "user", content: "Synthetic Pi body" } }].map(JSON.stringify).join("\n") + "\n";
  fs.writeFileSync(path.join(managed, "managed.jsonl"), source("managed-pi", f.project));
  fs.writeFileSync(path.join(managed, "managed-pi.index.json"), JSON.stringify({ syntheticRestoreHandle: true }));
  fs.writeFileSync(path.join(managed, "no-handle.jsonl"), source("without-handle-pi", f.project));
  fs.writeFileSync(path.join(managed, "invalid-project.jsonl"), source("invalid-project-pi", path.join(f.dir, "missing-project")));
  fs.writeFileSync(path.join(managed, "invalid-project-pi.index.json"), "{}");
  fs.writeFileSync(path.join(external, "external.jsonl"), source("external-pi", f.project)); fs.writeFileSync(path.join(external, "external-pi.index.json"), "{}");
  const out = await f.request("GET", "/api/native-sessions?engine=pi&refresh=1"); assert.equal(out.status, 200); assert.equal(out.body.items.length, 4);
  const byNative = Object.fromEntries(out.body.items.map(x => [x.nativeId, x]));
  assert.equal(byNative["managed-pi"].canResume, true); assert.equal(byNative["without-handle-pi"].canResume, false); assert.equal(byNative["invalid-project-pi"].canResume, false); assert.equal(byNative["external-pi"].canResume, false);
  assert.ok(out.body.items.every(x => x.nativeFormat === "pi")); assert.deepEqual(Object.keys(f.relay.store.state.sessions), []);
  fs.unlinkSync(path.join(managed, "managed-pi.index.json")); assert.equal((await f.relay.nativeHistory.describe(byNative["managed-pi"].id)).canResume, false);
  fs.writeFileSync(path.join(managed, "managed-pi.index.json"), "{}"); assert.equal((await f.relay.nativeHistory.describe(byNative["managed-pi"].id)).canResume, true);
});

test("MH-authored Antigravity session is never poisoned into read-only by native history reference while external Antigravity stays read-only", async t => {
  const agyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mh-agy-root-"));
  t.after(() => fs.rmSync(agyRoot, { recursive: true, force: true }));
  const writeAgy = (convId, text) => {
    const logs = path.join(agyRoot, "brain", convId, ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, "transcript_full.jsonl"), [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-20T10:00:00Z", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-20T10:00:02Z", content: "Done." },
    ].map(JSON.stringify).join("\n") + "\n");
  };
  writeAgy("agy-mh-owned", "MH authored turn");
  writeAgy("agy-external-only", "IDE external turn");

  const f = await fixture(t, { antigravityRoot: agyRoot });

  const origAllowed = f.relay._engineAllowed.bind(f.relay);
  f.relay._engineAllowed = engine => engine === "antigravity" || origAllowed(engine);

  const list = await f.request("GET", "/api/native-sessions?engine=antigravity&refresh=1");
  assert.equal(list.status, 200);
  const mhRow = list.body.items.find(x => x.nativeId === "agy-mh-owned");
  const extRow = list.body.items.find(x => x.nativeId === "agy-external-only");
  assert.ok(mhRow && extRow);
  assert.equal(mhRow.canResume, false);
  assert.equal(extRow.canResume, false);

  // Create an MH-authored Antigravity session carrying nativeId="agy-mh-owned" and an MH agent turn.
  const mhSession = f.relay.createSession({ title: "MH Antigravity", project: f.project, engine: "antigravity", nativeId: "agy-mh-owned" });
  mhSession.messages.push(
    { id: "u1", role: "user", text: "MH authored turn", createdAt: "2026-11-20T10:00:00Z" },
    { id: "a1", role: "agent", engine: "antigravity", text: "Done.", status: "completed", createdAt: "2026-11-20T10:00:02Z" }
  );
  f.relay.saveNow();

  // Referencing its matching native source must NOT poison it into canResume: false.
  const refMh = await f.request("POST", `/api/native-sessions/${mhRow.id}/reference`, {});
  assert.equal(refMh.status, 200);
  assert.equal(refMh.body.session.id, mhSession.id);
  assert.equal(refMh.body.session.nativeHistories.antigravity.canResume, true);
  assert.doesNotThrow(() => f.relay.assertNativeHistoryWritable(mhSession, "antigravity"));

  // Even a stale persisted poisoned binding on an MH-authored session self-heals on write & refresh.
  mhSession.nativeHistories.antigravity.canResume = false;
  assert.doesNotThrow(() => f.relay.assertNativeHistoryWritable(mhSession, "antigravity"));
  const refreshed = await f.relay.refreshNativeHistoryReference(mhSession, "antigravity", "agy-mh-owned");
  assert.ok(refreshed);
  assert.equal(mhSession.nativeHistories.antigravity.canResume, true);

  // Pure external Antigravity history without trajectory/cwd stays read-only for antigravity, writable for codex.
  const refExt = await f.request("POST", `/api/native-sessions/${extRow.id}/reference`, {});
  assert.equal(refExt.status, 201);
  const extSession = f.relay.store.state.sessions[refExt.body.session.id];
  extSession.project = f.project;
  assert.equal(extSession.nativeHistories.antigravity.canResume, false);
  assert.throws(() => f.relay.assertNativeHistoryWritable(extSession, "antigravity"), /只能查看历史/);
  assert.doesNotThrow(() => f.relay.assertNativeHistoryWritable(extSession, "codex"));
});

test("external Antigravity history with trajectory DB is resumable, resolves storage root, and heals legacy view-only bindings", async t => {
  const { DatabaseSync } = require("node:sqlite");
  const { pathToFileURL } = require("node:url");
  const agyBase = fs.mkdtempSync(path.join(os.tmpdir(), "mh-agy-resume-"));
  const agyRoot = path.join(agyBase, "antigravity");
  fs.mkdirSync(agyRoot, { recursive: true });
  t.after(() => fs.rmSync(agyBase, { recursive: true, force: true }));

  const f = await fixture(t, { antigravityRoot: agyRoot });
  const origAllowed = f.relay._engineAllowed.bind(f.relay);
  f.relay._engineAllowed = engine => engine === "antigravity" || origAllowed(engine);

  const db = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    last_modified_time TEXT NOT NULL DEFAULT '',
    workspace_uris TEXT NOT NULL DEFAULT '',
    parent_conversation_id TEXT NOT NULL DEFAULT '',
    nesting_depth INTEGER NOT NULL DEFAULT 0
  )`);
  const wsJson = JSON.stringify([pathToFileURL(f.project).href]);
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "agy-ide-resumable", "IDE Session", "preview", "2026-11-23T01:00:00Z", wsJson, "", 0
  );
  db.close();
  const logs = path.join(agyRoot, "brain", "agy-ide-resumable", ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "transcript_full.jsonl"), [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-23T01:00:00Z", content: "<USER_REQUEST>\nHello IDE\n</USER_REQUEST>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-23T01:00:02Z", content: "Hi!" },
  ].map(JSON.stringify).join("\n") + "\n");
  fs.mkdirSync(path.join(agyRoot, "conversations"), { recursive: true });
  fs.writeFileSync(path.join(agyRoot, "conversations", "agy-ide-resumable.db"), "synthetic-db");

  const list = await f.request("GET", "/api/native-sessions?engine=antigravity&refresh=1");
  assert.equal(list.status, 200);
  const row = list.body.items.find(x => x.nativeId === "agy-ide-resumable");
  assert.ok(row);
  assert.equal(row.canResume, true);
  assert.equal(row.reason, null);
  assert.equal(JSON.stringify(row).includes(agyRoot), false, "HTTP catalog DTO must never leak storage root");

  const ref = await f.request("POST", `/api/native-sessions/${row.id}/reference`, {});
  assert.equal(ref.status, 201);
  const session = f.relay.store.state.sessions[ref.body.session.id];
  assert.equal(session.nativeHistories.antigravity.canResume, true);
  assert.doesNotThrow(() => f.relay.assertNativeHistoryWritable(session, "antigravity"));
  assert.equal(await f.relay.resolveAntigravityStorageRoot(session), agyRoot);

  // Simulate legacy persisted state.json entry with reason=antigravity_native_history_view_only
  session.nativeHistories.antigravity.canResume = false;
  session.nativeHistories.antigravity.reason = "antigravity_native_history_view_only";
  session.nativeHistory = session.nativeHistories.antigravity;
  f.relay.saveNow();

  assert.throws(() => f.relay.assertNativeHistoryWritable(session, "antigravity"), /只能查看历史/);
  await f.relay.healLegacyNativeHistoryBinding(session.id, "antigravity");
  assert.equal(session.nativeHistories.antigravity.canResume, true);
  assert.equal(session.nativeHistories.antigravity.reason, null);
  assert.doesNotThrow(() => f.relay.assertNativeHistoryWritable(session, "antigravity"));

  // Verify _ensureAdapter forwards antigravityStorageRoot to _createAdapter and calls sessionLoad
  let capturedOpts = null, loadedId = null;
  f.relay._createAdapter = async (engine, opts) => {
    capturedOpts = opts;
    return {
      antigravityTransport: "native-acp",
      start: async () => {},
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } }),
      sessionLoad: async p => { loadedId = p.sessionId; return { sessionId: p.sessionId }; },
      close: async () => ({ exited: true }),
    };
  };
  await f.relay._ensureAdapter(session, { engine: "antigravity", protocol: "acp", nativeId: "agy-ide-resumable", executionMode: "full", integrations: {} });
  assert.equal(capturedOpts.antigravityStorageRoot, agyRoot);
  assert.equal(loadedId, "agy-ide-resumable");
});
