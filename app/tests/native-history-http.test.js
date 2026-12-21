"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { unseenMessages } = require("../lib/context");

function records(id, cwd, suffix = []) {
  return [{ type: "session_meta", payload: { id, cwd, timestamp: "2026-10-25T10:00:00.000Z" } },
    { type: "response_item", timestamp: "2026-10-25T10:01:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Original synthetic question" }] } },
    { type: "response_item", timestamp: "2026-10-25T10:02:00.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Original synthetic answer" }] } }, ...suffix];
}
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-history-http-"));
  const project = path.join(dir, "project"), source = path.join(dir, "codex", "2026", "10", "25", "rollout-synthetic.jsonl");
  fs.mkdirSync(project); fs.mkdirSync(path.dirname(source), { recursive: true });
  const write = rows => fs.writeFileSync(source, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  write(records("native-exact", project));
  let factories = 0, vaultReads = 0;
  const vault = createMemoryVault(); vault.get = async () => { vaultReads++; throw Error("NO_VAULT_READ"); };
  const scanner = { peek: () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, close: async () => {}, scan: async () => [] };
  const relay = createRelay({ dataDir: path.join(dir, "mh"), nativeHistory: { home: dir, roots: { codex: [path.join(dir, "codex")] }, cacheMs: 0 },
    engineScanner: scanner, harnessScanner: scanner, skillRoots: [], mcpSources: [], modelSourceVault: vault,
    artifactTimer: false, schedules: { timer: false }, createCodex: () => { factories++; throw Error("NO_ENGINE_FACTORY"); } });
  const server = createAppServer({ relay, publicDir: path.join(dir, "public"), port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, route, body, origin = base) => {
    const response = await fetch(base + route, { method, headers: { ...(origin ? { Origin: origin } : {}), "Content-Type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(factories, 0); assert.equal(vaultReads, 0); assert.equal(relay.jobs.size, 0); assert.equal(relay.runtimes.size, 0);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-history-http-/);
    fs.rmSync(dir, { recursive: true });
  });
  return { relay, dir, project, source, write, request };
}

test("real files to HTTP sidebar/import are read-only, idempotent, retain identity/cwd and do not inherit native overrides", async t => {
  const f = await fixture(t), before = fs.readFileSync(f.source, "utf8");
  f.relay.patchSettings({ defaultModel: "wrong-default", defaultEffort: "high", executionMode: "full" });
  const listed = await f.request("GET", "/api/native-sessions"); assert.equal(listed.status, 200);
  const item = listed.body.items[0]; assert.equal(item.engine, "codex"); assert.equal(item.linkedSessionId, null);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, 0);
  const imported = await Promise.all(Array.from({ length: 5 }, () => f.request("POST", `/api/native-sessions/${item.id}/import`, {})));
  const ids = new Set(imported.map(result => result.body.session.id)); assert.equal(ids.size, 1);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, 1);
  const session = imported[0].body.session;
  assert.equal(session.nativeHistories.codex.sourceUpdatedAt, item.updatedAt, 'persist the source catalog ordering stamp across later page loads and restarts');
  assert.equal(session.nativeHistory.sourceUpdatedAt, item.updatedAt);
  const saved = JSON.parse(fs.readFileSync(path.join(f.dir, 'mh', 'state.json'), 'utf8')).sessions[session.id];
  assert.equal(require('../lib/store').migrateSession(saved).nativeHistories.codex.sourceUpdatedAt, item.updatedAt);
  assert.equal(session.nativeId, "native-exact"); assert.equal(session.nativeIds.codex, "native-exact"); assert.equal(session.project, f.project);
  assert.equal(session.model, null); assert.equal(session.effort, null); assert.equal(session.executionMode, "project");
  assert.equal(session.messages.length, 2); assert.equal(session.messages[1].usage, null); assert.equal(session.messages[1].status, "done");
  assert.deepEqual(unseenMessages(session, "codex"), []);
  assert.equal(Object.keys(f.relay.store.state.projects).length, 0); assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  assert.equal(fs.readFileSync(f.source, "utf8"), before);
  const relisted = await f.request("GET", "/api/native-sessions"); assert.equal(relisted.body.items[0].linkedSessionId, session.id);
});

test("refresh links hidden/archived sessions, appends native history once and preserves MH tools/usage without replaying old prompts", async t => {
  const f = await fixture(t);
  const session = f.relay.createSession({ project: f.project, engine: "codex", nativeId: "native-exact" });
  session.archived = true; session.parentSessionId = "synthetic-parent";
  session.messages = [{ id: "u1", role: "user", text: "Original synthetic question" },
    { id: "a1", role: "agent", engine: "codex", text: "commentary", finalText: "Original synthetic answer", status: "done", tools: [{ id: "preserved-tool" }], usage: { inputTokens: 5 } }];
  const list = (await f.request("GET", "/api/native-sessions")).body.items[0];
  assert.equal(list.linkedSessionId, session.id); assert.equal(list.linkedHidden, true); assert.equal(list.linkedArchived, true);
  const extra = [{ type: "response_item", timestamp: "2026-10-25T10:03:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "External follow up" }] } }];
  f.write(records("native-exact", f.project, extra));
  const first = await f.request("POST", `/api/native-sessions/${list.id}/import`, {}); assert.equal(first.status, 200);
  await f.request("POST", `/api/native-sessions/${list.id}/import`, {});
  assert.equal(session.messages.length, 3); assert.equal(session.messages[1].id, "a1"); assert.equal(session.messages[1].tools[0].id, "preserved-tool");
  assert.equal(session.messages[1].usage.inputTokens, 5); assert.deepEqual(unseenMessages(session, "codex"), []);
  session.messages.push({ id: "fresh", role: "user", text: "Continue now" });
  assert.deepEqual(unseenMessages(session, "codex").map(m => m.text), ["Continue now"]);
});

test("missing cwd remains browseable and cannot enqueue or send via any engine/default-project fallback", async t => {
  const f = await fixture(t); f.write(records("native-exact", null));
  f.relay.patchSettings({ defaultProject: f.project });
  const item = (await f.request("GET", "/api/native-sessions")).body.items[0];
  const imported = await f.request("POST", `/api/native-sessions/${item.id}/import`, {}); assert.equal(imported.status, 201);
  const session = imported.body.session; assert.equal(session.project, null); assert.equal(session.nativeHistory.canResume, false);
  const send = await f.request("POST", "/api/tasks", { sessionId: session.id, engine: "codex", text: "Do not execute" }); assert.equal(send.status, 409);
  await assert.rejects(f.relay.send(session.id, "Do not execute", { engine: "grok" }), e => e.statusCode === 409);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
});

test("history APIs reject cross-origin writes/reads, client paths and import options before mutating state", async t => {
  const f = await fixture(t), item = (await f.request("GET", "/api/native-sessions")).body.items[0];
  const url = `/api/native-sessions/${item.id}/import`;
  assert.equal((await f.request("POST", url, {}, null)).status, 403);
  assert.equal((await f.request("POST", url, {}, "http://127.0.0.1:1")).status, 403);
  assert.equal((await f.request("GET", "/api/native-sessions", undefined, "http://127.0.0.1:1")).status, 403);
  assert.equal((await f.request("GET", "/api/native-sessions?path=auth.json")).status, 400);
  assert.equal((await f.request("POST", url, { project: f.project, nativeId: "other" })).status, 400);
  assert.equal((await f.request("GET", "/api/native-sessions/arbitrary-file")).status, 404);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, 0);
});

test("active tasks block external import and changed native cwd never silently rebinds an existing MH session", async t => {
  const f = await fixture(t), item = (await f.request("GET", "/api/native-sessions")).body.items[0];
  const session = (await f.request("POST", `/api/native-sessions/${item.id}/import`, {})).body.session;
  f.relay.store.state.tasks.synthetic = { sessionId: session.id, status: "queued" };
  assert.equal((await f.request("POST", `/api/native-sessions/${item.id}/import`, {})).status, 409);
  delete f.relay.store.state.tasks.synthetic;
  const other = path.join(f.dir, "other-project"); fs.mkdirSync(other); f.write(records("native-exact", other));
  const changed = await f.request("POST", `/api/native-sessions/${item.id}/import`, {});
  assert.equal(changed.body.session.project, f.project); assert.equal(changed.body.session.nativeHistory.canResume, false);
});

test("imported history resumes the exact native ID and rejects an explicit different ID without starting a new session", async t => {
  const f = await fixture(t), item = (await f.request("GET", "/api/native-sessions")).body.items[0];
  const imported = (await f.request("POST", `/api/native-sessions/${item.id}/import`, {})).body.session;
  const session = f.relay.getSession(imported.id);
  const resumed = []; let closed = 0, started = 0;
  f.relay._createAdapter = async () => ({ start: async () => {}, initialize: async () => ({}),
    threadResume: async params => { resumed.push(params); return { thread: { id: "wrong-native-id" } }; },
    threadStart: async () => { started++; throw Error("MUST_NOT_START_NEW"); },
    close: async () => { closed++; return { exited: true }; } });
  await assert.rejects(f.relay._ensureAdapter(session, { engine: "codex", protocol: "codex", nativeId: "native-exact", executionMode: "read-only", integrations: {} }), /ID.*不一致/);
  assert.equal(resumed.length, 1); assert.equal(resumed[0].threadId, "native-exact");
  assert.equal(started, 0); assert.equal(closed, 1); assert.equal(session.nativeId, "native-exact"); assert.equal(f.relay.runtimes.size, 0);
});

test("same text from another engine is not mistaken for the imported engine response", async t => {
  const f = await fixture(t);
  const session = f.relay.createSession({ project: f.project, engine: "codex", nativeId: "native-exact" });
  session.messages = [{ id: "u", role: "user", text: "Original synthetic question" },
    { id: "g", role: "agent", engine: "grok", text: "Original synthetic answer", status: "done" }];
  const item = (await f.request("GET", "/api/native-sessions")).body.items[0];
  await f.request("POST", `/api/native-sessions/${item.id}/import`, {});
  assert.equal(session.messages.filter(message => message.role === "agent" && message.engine === "codex").length, 1);
  assert.equal(session.messages.find(message => message.id === "g").engine, "grok");
});

test("reading changed native history does not start/close an idle engine but invalidates its next-send reuse", async t => {
  const f = await fixture(t), item = (await f.request("GET", "/api/native-sessions")).body.items[0];
  const imported = (await f.request("POST", `/api/native-sessions/${item.id}/import`, {})).body.session;
  const session = f.relay.getSession(imported.id), first = session.nativeHistory.sourceFingerprint;
  let closed = 0;
  const idle = { engine: "codex", nativeId: session.nativeId, project: f.project, nativeHistoryFingerprint: first,
    executionMode: "read-only", initializing: false, lastUsedAt: Date.now(), adapter: { close: async () => { closed++; return { exited: true }; } } };
  f.relay.runtimes.set(session.id, idle);
  f.write(records("native-exact", f.project, [{ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Changed externally" }] } }]));
  await f.request("POST", `/api/native-sessions/${item.id}/import`, {});
  assert.equal(closed, 0); assert.equal(idle.nativeHistoryFingerprint, first); assert.notEqual(session.nativeHistory.sourceFingerprint, first);
  f.relay._createAdapter = async () => { throw Error("NEXT_SEND_RECONNECTS"); };
  await assert.rejects(f.relay._ensureAdapter(session, { engine: "codex", protocol: "codex", nativeId: session.nativeId, integrations: {} }), /NEXT_SEND_RECONNECTS/);
  assert.equal(closed, 1); assert.equal(f.relay.runtimes.size, 0);
});

test("unchanged imported history preserves the confirmed runtime fingerprint and reuses its exact loaded session", async t => {
  const f = await fixture(t), item = (await f.request("GET", "/api/native-sessions")).body.items[0];
  const imported = (await f.request("POST", `/api/native-sessions/${item.id}/import`, {})).body.session;
  const session = f.relay.getSession(imported.id);
  let creates = 0, resumes = 0;
  const adapter = { start: async () => {}, initialize: async () => ({}),
    threadResume: async params => { resumes++; return { thread: { id: params.threadId } }; },
    close: async () => ({ exited: true }) };
  f.relay._createAdapter = async () => { creates++; return adapter; };
  const job = () => ({ engine: "codex", protocol: "codex", nativeId: session.nativeId, model: null, effort: null, executionMode: "read-only", integrations: {} });
  assert.equal(await f.relay._ensureAdapter(session, job()), adapter);
  assert.equal(f.relay.runtimes.get(session.id).nativeHistoryFingerprint, session.nativeHistory.sourceFingerprint);
  await f.request("POST", `/api/native-sessions/${item.id}/import`, {});
  assert.equal(await f.relay._ensureAdapter(session, job()), adapter);
  assert.equal(creates, 1); assert.equal(resumes, 1);
});

test("a read-only historical binding is scoped to its engine and cannot lock another native engine in the shared MH chat", async t => {
  const f = await fixture(t);
  const session = f.relay.createSession({ project: f.project, engine: "codex", nativeId: "native-exact" });
  session.nativeIds.kimi = "kimi-synthetic";
  session.nativeHistories = { kimi: { id: "nh_synthetic", engine: "kimi", nativeId: "kimi-synthetic", canResume: false, reason: "native_working_directory_unavailable" } };
  assert.doesNotThrow(() => f.relay.assertNativeHistoryWritable(session, "codex"));
  assert.throws(() => f.relay.assertNativeHistoryWritable(session, "kimi"), error => error.statusCode === 409);
  const item = (await f.request("GET", "/api/native-sessions")).body.items[0];
  await f.request("POST", `/api/native-sessions/${item.id}/import`, {});
  assert.equal(session.nativeHistory.engine, "codex"); assert.equal(session.nativeHistories.kimi.canResume, false);
  assert.doesNotThrow(() => f.relay.assertNativeHistoryWritable(session, "codex"));
  assert.throws(() => f.relay.assertNativeHistoryWritable(session, "kimi"), error => error.statusCode === 409);
});

test("native rollback replaces only its imported preview and cannot revive an abandoned branch", async t => {
  const f = await fixture(t), item = (await f.request("GET", "/api/native-sessions")).body.items[0];
  const imported = (await f.request("POST", `/api/native-sessions/${item.id}/import`, {})).body.session;
  const session = f.relay.getSession(imported.id);
  session.messages.push({ id: "mh-owned", role: "agent", engine: "grok", text: "MH-owned record", status: "completed", usage: { inputTokens: 3 } });
  f.write([...records("native-exact", f.project), { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } },
    { type: "event_msg", payload: { type: "user_message", message: "Current question" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Current answer" }] } }]);
  const refreshed = await f.request("POST", `/api/native-sessions/${item.id}/import`, {});
  assert.equal(refreshed.status, 200);
  assert.deepEqual(session.messages.filter(message => message.nativeHistoryId === item.id).map(message => message.text), ["Current question", "Current answer"]);
  assert.equal(session.messages.find(message => message.id === "mh-owned").usage.inputTokens, 3);
  assert.equal(session.messages.some(message => message.text === "Original synthetic question"), false);
  assert.deepEqual(unseenMessages(session, "codex").map(message => message.text), ["MH-owned record"]);
});
