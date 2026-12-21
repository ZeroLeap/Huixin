"use strict";
// Synthetic temporary transcripts only; no adapter, auth discovery, model or CLI.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const {attachPiContextRecompute, loadProjectionTools} = require("../lib/pi-context-recompute");
const {resolvePiContext} = require("../lib/pi-context-policy");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-context-recompute-"));
  t.after(async () => {assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith("mh-context-recompute-")); await fs.rm(root, {recursive: true, force: true});});
  const nativeId = "11111111-2222-4333-8444-555555555555", project = root;
  const usage = {source: "pi_sdk_estimate", usedTokens: 10000, capacityTokens: 200000, engine: "pi", nativeSessionId: nativeId,
    model: "synthetic-model", project, sourceConnectionId: "synthetic-source", sourceConnectionRevision: 1, observedAt: "2026-11-08T00:00:00Z"};
  const snapshot = resolvePiContext({id: usage.model}, "openai-completions", {contextWindow: 200000, autoCompactRatio: 0.8}, {id: usage.sourceConnectionId, revision: 1});
  const message = {id: "assistant", role: "agent", engine: "pi", nativeId, confirmedModel: usage.model, contextUsage: usage, piContextSnapshot: snapshot};
  const session = {id: "synthetic-session", project, engine: "pi", nativeId, piBinding: {model: usage.model, sourceConnectionId: usage.sourceConnectionId, sourceConnectionRevision: 1}, messages: [message]};
  const sessionRoot = path.join(root, "pi-sessions"); await fs.mkdir(sessionRoot);
  const file = path.join(sessionRoot, "synthetic.jsonl"), indexPath = path.join(sessionRoot, `${nativeId}.index.json`);
  const rows = [{type: "session", version: 3, id: nativeId, cwd: project},
    {type: "message", id: "u1", parentId: null, message: {role: "user", content: [{type: "text", text: "synthetic question"}], timestamp: 1}},
    {type: "message", id: "a1", parentId: "u1", message: {role: "assistant", content: [{type: "text", text: "synthetic answer"}], timestamp: 2, stopReason: "stop",
      usage: {input: 9990, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 10000}}}];
  await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const index = {sessionId: nativeId, cwd: project, sourceId: usage.sourceConnectionId, sourceRevision: 1, model: usage.model, file, piContextSnapshot: snapshot};
  await fs.writeFile(indexPath, JSON.stringify(index));
  let saves = 0, emits = 0;
  const relay = {store: {dataDir: root, state: {tasks: {}}, save: () => {saves++;}}, jobs: new Map(),
    getSession: id => id === session.id ? session : null, emitSession: () => {emits++;}};
  attachPiContextRecompute(relay, {runtimePath, ...options});
  return {relay, session, message, usage, file, rows, index, indexPath, saves: () => saves, emits: () => emits};
}

test("real installed SDK pure projection reclassifies only the last Pi sample without changing native files", async t => {
  const f = await fixture(t), original = await fs.readFile(f.file), originalIndex = await fs.readFile(f.indexPath);
  const earlier = {id: "earlier", role: "agent", engine: "pi", contextUsage: {usedTokens: 50}};
  f.session.messages.unshift(earlier);
  const result = await f.relay.recomputePiContextUsage(f.session.id);
  assert.equal(result.updated, true); assert.equal(result.messageId, "assistant");
  assert.equal(result.contextUsage.usedTokens, 10000); assert.equal(result.contextUsage.observedAt, f.usage.observedAt);
  assert.equal(result.contextUsage.components.method, "usage_anchor_scaled");
  assert.equal(Object.values(result.contextUsage.components.categories).reduce((sum, item) => sum + (item.tokens || 0), 0), 10000);
  assert.equal(result.contextUsage.budget.triggerTokens, 160000);
  assert.deepEqual(earlier.contextUsage, {usedTokens: 50});
  assert.deepEqual(await fs.readFile(f.file), original); assert.deepEqual(await fs.readFile(f.indexPath), originalIndex);
  assert.equal(f.saves(), 1); assert.equal(f.emits(), 1);
});

test("recompute rejects an occupancy mismatch without writing", async t => {
  const f = await fixture(t); f.message.contextUsage.usedTokens++;
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_sample_changed"});
  assert.equal(f.saves(), 0); assert.equal(f.message.contextUsage.components, undefined);
});

test("recompute rejects cross-binding, active tasks, and external history", async t => {
  const f = await fixture(t);
  f.message.contextUsage.sourceConnectionRevision = 2;
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_binding_mismatch"});
  f.message.contextUsage.sourceConnectionRevision = 1;
  f.relay.store.state.tasks.one = {sessionId: f.session.id, status: "queued"};
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_session_busy"});
  delete f.relay.store.state.tasks.one;
  f.index.file = path.join(path.dirname(f.relay.store.dataDir), "outside.jsonl"); await fs.writeFile(f.indexPath, JSON.stringify(f.index));
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_source_mismatch"});
  assert.equal(f.saves(), 0);
});

test("recompute does not write if session or native transcript changes across projection loading", async t => {
  let mutate;
  const f = await fixture(t, {loadProjectionTools: async () => {await mutate(); return loadProjectionTools(runtimePath);}});
  mutate = async () => {f.session.messages.push({role: "user", text: "synthetic new turn"});};
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_sample_changed"});
  mutate = async () => {await fs.appendFile(f.file, "\n");};
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_source_changed"});
  assert.equal(f.saves(), 0);
});

test("recompute rejects malformed native history and restores memory if persistence fails", async t => {
  const f = await fixture(t), original = await fs.readFile(f.file);
  await fs.appendFile(f.file, "malformed\n");
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_source_invalid"});
  await fs.writeFile(f.file, original);
  f.relay.store.save = () => {throw Error("synthetic save failed");};
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), /synthetic save failed/);
  assert.equal(f.message.contextUsage, f.usage);
});

test("unconfigured SDK runtime explicitly reports unavailable", async t => {
  const f = await fixture(t, {runtimePath: undefined});
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_estimators_unavailable", statusCode: 503});
  assert.equal(f.saves(), 0);
});

test("damaged frozen budget and malformed indexes are not used to fabricate classification", async t => {
  const f = await fixture(t);
  f.message.piContextSnapshot.effective.compaction.reserveTokens++;
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_budget_unavailable"});
  await fs.writeFile(f.indexPath, "null");
  await assert.rejects(f.relay.recomputePiContextUsage(f.session.id), {code: "pi_context_binding_mismatch"});
  assert.equal(f.saves(), 0);
});

test("HTTP recompute requires same origin, POST, no query, and an empty object", async t => {
  const {createAppServer} = require("../lib/http");
  const f = await fixture(t); f.relay._backendServices = true;
  const server = createAppServer({relay: f.relay, port: 0, publicDir: path.resolve(__dirname, "../../v05"), noModelCalls: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const base = `http://127.0.0.1:${server.address().port}`, endpoint = `${base}/api/sessions/${f.session.id}/context-usage/recompute`;
  const request = (suffix = "", body = {}, extra = {}) => fetch(endpoint + suffix, {method: "POST", headers: {"content-type": "application/json", origin: base, ...extra}, body: JSON.stringify(body)});
  assert.equal((await request("", {}, {origin: "http://untrusted.invalid"})).status, 403);
  assert.equal((await fetch(endpoint, {method: "POST", headers: {"content-type": "application/json"}, body: "{}"})).status, 403);
  const methodResponse = await fetch(endpoint, {headers: {origin: base}});
  assert.equal(methodResponse.status, 405, await methodResponse.text());
  assert.equal((await request("?path=outside")).status, 400);
  assert.equal((await request("", {path: "outside"})).status, 400);
  const response = await request(); assert.equal(response.status, 200, await response.text());
  assert.equal(f.saves(), 1);
});
