"use strict";
// Contract regressions use real loopback HTTP and isolated synthetic data.
// Synthetic adapter results below test relay persistence only, not native/model acceptance.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const os = require("node:os");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const cleanupGroups = new WeakMap();
const plain = value => JSON.parse(JSON.stringify(value));
function scanner() {
  return { peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [],
    subscribe: () => () => {}, status: () => ({ scanning: false }), isFile: async () => false,
    commandFor: async () => null, resolveEngine: async () => null, async close() {} };
}
function request(port, method, route, body) {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: route,
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`,
        ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}) } }, res => {
      const chunks = []; res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => { try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.setTimeout(5000, () => req.destroy(new Error("ISOLATED_HTTP_TIMEOUT"))); req.end(payload);
  });
}
async function fixture(t, options = {}) {
  const dataDir = options.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), "mh-session-metadata-")); fs.mkdirSync(dataDir, { recursive: true });
  const project = path.join(dataDir, "synthetic-project"); fs.mkdirSync(project, { recursive: true });
  const attempts = { engine: 0 };
  const deny = () => { attempts.engine++; throw new Error("ENGINE_CREATION_FORBIDDEN"); };
  const relay = createRelay({ dataDir, noModelCalls: true, modelSourceVault: createMemoryVault(),
    resolveEngines: () => [], engineScanner: scanner(), harnessScanner: scanner(), skillRoots: [], mcpSources: [],
    artifactTimer: false, schedules: { timer: false }, createCodex: deny, createGrok: deny, createPi: deny,
    ...options.relayOptions });
  relay.patchSettings({ autoCollectArtifacts: false });
  const server = createAppServer({ relay, port: 0, publicDir: path.join(__dirname, "../public"), noModelCalls: relay.noModelCalls });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const port = server.address().port;
  assert.notEqual(port, 8787); assert.notEqual(port, 8809);
  let group = cleanupGroups.get(t);
  if (!group) {
    group = { fixtures: [], ownedDirectories: new Set() }; cleanupGroups.set(t, group);
    t.after(async () => {
      for (const item of group.fixtures) {
        item.server.closeAllConnections();
        if (item.server.listening) await new Promise((resolve, reject) => item.server.close(error => error ? reject(error) : resolve()));
        await item.relay.close(); assert.equal(item.attempts.engine, 0);
      }
      // Delete only directories created by this test, after every reloaded relay
      // using them has closed. Never derive cleanup from a supplied dataDir.
      for (const directory of group.ownedDirectories) {
        const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
        assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
        assert.match(path.basename(directory), /^mh-session-metadata-/);
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  }
  group.fixtures.push({ server, relay, attempts });
  if (!options.dataDir) group.ownedDirectories.add(dataDir);
  return { relay, project, dataDir, port, attempts, api: (method, route, body) => request(port, method, route, body),
    create: body => relay.createSession({ project, engine: "codex", title: "Synthetic metadata", ...body }) };
}
async function unchangedAfter(f, session, patch, status) {
  const before = plain(session), storedBefore = fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8");
  const result = await f.api("PATCH", "/api/sessions/" + session.id, patch);
  assert.equal(result.status, status); assert.deepEqual(plain(session), before);
  assert.equal(fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8"), storedBefore);
  return result;
}
async function until(check) { for (let i = 0; i < 200; i++) { const value = check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 5)); } throw new Error("CONTRACT_WAIT_TIMEOUT"); }

test("manual unread is boolean in create/list/state/GET/PATCH and persists across independent data reload", async t => {
  const f = await fixture(t), session = f.create(); assert.equal(session.unread, false);
  const patched = await f.api("PATCH", "/api/sessions/" + session.id, { unread: true }); assert.equal(patched.status, 200); assert.equal(patched.body.unread, true);
  for (const route of ["/api/sessions/" + session.id, "/api/sessions", "/api/state"]) {
    const result = await f.api("GET", route); assert.equal(result.status, 200);
    const found = route === "/api/sessions" ? result.body.sessions.find(s => s.id === session.id) : route === "/api/state" ? result.body.sessions[session.id] : result.body;
    assert.equal(found.unread, true);
  }
  await f.relay.close();
  const restarted = await fixture(t, { dataDir: f.dataDir });
  assert.equal((await restarted.api("GET", "/api/sessions/" + session.id)).body.unread, true);
  const reset = await restarted.api("PATCH", "/api/sessions/" + session.id, { unread: false }); assert.equal(reset.status, 200); assert.equal(reset.body.unread, false);
  await restarted.relay.close();
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8")).sessions[session.id].unread, false);
});

test("automatic seen stamps remain independent of explicit manual unread metadata", async t => {
  const f = await fixture(t), session = f.create();
  await f.api("PATCH", "/api/sessions/" + session.id, { unread: true });
  const seenAt = "2026-10-25T00:00:00.000Z";
  const seen = await f.api("PATCH", "/api/ui", { seen: { [session.id]: seenAt } }); assert.equal(seen.status, 200);
  assert.equal(f.relay.store.state.ui.seen[session.id], seenAt); assert.equal(session.unread, true);
  await f.api("PATCH", "/api/sessions/" + session.id, { unread: false }); assert.equal(f.relay.store.state.ui.seen[session.id], seenAt);
});

test("all invalid PATCH fields reject before any title/draft/process or persistent revision mutation", async t => {
  const f = await fixture(t), session = f.create();
  session.messages.push({ id: "process-message", role: "agent", status: "completed", text: "Synthetic", processOpen: false }); f.relay.saveNow();
  const invalid = [
    { unread: "true" }, { unread: 1 }, { unread: null }, { unread: [] }, { pinned: 1 }, { archived: "false" },
    { title: 7 }, { title: " " }, { draft: false }, { scrollTop: -1 }, { scrollTop: "1" },
    { model: {} }, { effort: [] }, { executionMode: "unsupported" }, { executionMode: null }, { executionMode: "" }, { skillNames: [7] }, { mcpServerNames: {} },
    { sourceConnectionId: {} }, { sourceConnectionId: "unsupported-native-source" }, { sourceConnectionRevision: 2 }, { sourceConnectionRevision: "2" }, { sourceConnectionRevision: 0 },
    { process: { messageId: "process-message", open: "true" } }, { process: { messageId: "process-message", open: true, extra: 1 } },
    { project: "relative/project" }, { project: null }, { unexpected: true }, { nativeId: "not-a-rebind" }, { accountConnectionId: "unsupported-alias" }
  ];
  for (const bad of invalid) await unchangedAfter(f, session, { title: "Should never apply", draft: "Should never apply", process: { messageId: "process-message", open: true }, ...bad }, 400);
  for (const body of [null, [], "not-an-object", true]) await unchangedAfter(f, session, body, 400);
  await unchangedAfter(f, session, { title: "No partial mutation", process: { messageId: "missing", open: true } }, 404);
});

test("project changes uniformly return 501 even for empty sessions, with no partial metadata save", async t => {
  const f = await fixture(t), session = f.create();
  const rejected = await unchangedAfter(f, session, { project: path.join(f.dataDir, "other-project"), title: "Never saved", draft: "Never saved", unread: true }, 501);
  assert.match(rejected.body.error, /项目移动尚不支持/); assert.match(rejected.body.error, /新建会话/);
});

test("same-project normalized PATCH is a true no-op even for bound/waiting/queued/referenced sessions", async t => {
  const f = await fixture(t), session = f.create({ nativeId: "native-synthetic" });
  session.piBinding = { project: session.project, model: "synthetic", sourceConnectionId: "synthetic-source", sourceConnectionRevision: 1, executionMode: "read-only" };
  session.messages.push({ id: "waiting-message", role: "agent", status: "streaming", approvals: [{ id: "approval", status: "pending" }] }); session.busy = true;
  f.relay.store.state.tasks["queued-task"] = { id: "queued-task", sessionId: session.id, status: "queued", input: { project: session.project, sourceConnectionRevision: 1 } };
  f.relay.store.state.workflows["referenced-workflow"] = { id: "referenced-workflow", sessionId: session.id, status: "paused", steps: [{ sessionId: session.id }] }; f.relay.saveNow();
  const before = plain(session), tasks = plain(f.relay.store.state.tasks), workflows = plain(f.relay.store.state.workflows);
  const result = await f.api("PATCH", "/api/sessions/" + session.id, { project: path.join(session.project, "." ) });
  assert.equal(result.status, 200); assert.deepEqual(plain(session), before); assert.deepEqual(plain(f.relay.store.state.tasks), tasks); assert.deepEqual(plain(f.relay.store.state.workflows), workflows);
  await unchangedAfter(f, session, { project: "./" + path.basename(session.project), title: "Never saved" }, 400);
});

test("different project rejects without changing native IDs, Pi binding, runtime or queued snapshots", async t => {
  const f = await fixture(t);
  for (const mode of ["nativeId", "nativeIds", "piBinding", "runtime", "pending", "queued", "workflow"]) {
    const session = f.create(), key = mode + "-fixture";
    if (mode === "nativeId") session.nativeId = "native-synthetic";
    if (mode === "nativeIds") session.nativeIds.pi = "pi-synthetic";
    if (mode === "piBinding") session.piBinding = { project: session.project, model: "m", executionMode: "read-only", sourceConnectionId: "s", sourceConnectionRevision: 2 };
    if (mode === "runtime") f.relay.runtimes.set(session.id, { sessionId: session.id, project: session.project, nativeId: "runtime-synthetic" });
    if (mode === "pending") { session.busy = true; session.messages.push({ id: key, role: "agent", status: "streaming", approvals: [{ id: "approval", status: "pending" }] }); }
    if (mode === "queued") f.relay.store.state.tasks[key] = { id: key, sessionId: session.id, status: "queued", input: { project: session.project, sourceConnectionRevision: 2 } };
    if (mode === "workflow") f.relay.store.state.workflows[key] = { id: key, sessionId: session.id, status: "paused", steps: [{ sessionId: session.id }] };
    f.relay.saveNow(); const tasks = plain(f.relay.store.state.tasks), workflows = plain(f.relay.store.state.workflows), runtime = f.relay.runtimes.get(session.id);
    await unchangedAfter(f, session, { project: path.join(f.dataDir, "another-project"), title: "Never applied", draft: "Never applied", unread: true }, 501);
    assert.deepEqual(plain(f.relay.store.state.tasks), tasks); assert.deepEqual(plain(f.relay.store.state.workflows), workflows); assert.equal(f.relay.runtimes.get(session.id), runtime);
  }
});

test("valid mixed metadata PATCH persists source revision and rejects bound Pi reconfiguration atomically", async t => {
  const f = await fixture(t), session = f.create(); session.engine = "pi";
  const update = await f.api("PATCH", "/api/sessions/" + session.id, { title: "Renamed", draft: "Synthetic draft", unread: true, pinned: true, model: "m", effort: null, executionMode: "project", sourceConnectionId: "synthetic-source", sourceConnectionRevision: 4 });
  assert.equal(update.status, 200); assert.equal(update.body.sourceConnectionRevision, 4); assert.equal(update.body.unread, true);
  session.nativeIds.pi = "exact-native-pi"; f.relay.saveNow();
  await unchangedAfter(f, session, { title: "No partial", draft: "No partial", model: "different", sourceConnectionRevision: 5 }, 409);
});

function approvalJob(f, session) {
  const adapter = {}, message = { id: "approval-message", role: "agent", status: "streaming", text: "", approvals: [] };
  session.messages.push(message); session.nativeId = "synthetic-thread"; session.nativeIds.codex = session.nativeId;
  const job = { sessionId: session.id, engine: "codex", protocol: "codex", nativeId: session.nativeId, turnId: "synthetic-turn", agentMsgId: message.id,
    adapter, consumeEvents: true, events: [], pendingApprovals: new Map(), pendingUserInputs: new Map(), pendingInteractionRequests: new Map() };
  f.relay.jobs.set(session.id, job);
  return { job, adapter, message, event: (method, params) => f.relay._onAdapterEvent(session.id, { type: "notification", method, params }, adapter, "codex"),
    wait: () => f.relay._waitApproval(session.id, "codex", { id: 7001, method: "item/commandExecution/requestApproval", params: { threadId: session.nativeId, turnId: job.turnId, command: "synthetic command" } }, adapter) };
}

test("native request resolved expires only exact-thread/request/turn approval immediately and old POST is 409", async t => {
  const f = await fixture(t), session = f.create(), a = approvalJob(f, session); const pending = a.wait(), card = a.message.approvals[0];
  for (const params of [{ threadId: "other", requestId: 7001 }, { threadId: session.nativeId, requestId: "7001" }, { threadId: session.nativeId, turnId: "other-turn", requestId: 7001 }]) {
    a.event("serverRequest/resolved", params); assert.equal(card.status, "pending"); assert.equal(a.job.pendingApprovals.size, 1);
  }
  a.event("serverRequest/resolved", { threadId: session.nativeId, requestId: 7001 });
  assert.equal(await pending, "decline"); assert.equal(card.status, "expired"); assert.equal(card.decisionReason, "native-resolved"); assert.equal(a.job.pendingApprovals.size, 0);
  assert.equal((await f.api("POST", `/api/sessions/${session.id}/approvals/${card.id}`, { decision: "allow_once" })).status, 409);
});

test("matching turn completion and transport closure expire approvals while cross-turn completion cannot", async t => {
  const f = await fixture(t);
  for (const kind of ["turn", "transport"]) {
    const session = f.create(), a = approvalJob(f, session), pending = a.wait(), card = a.message.approvals[0];
    a.event("turn/completed", { threadId: session.nativeId, turn: { id: "other-turn", status: "completed" } }); assert.equal(card.status, "pending");
    f.relay._onAdapterEvent(session.id, { type: "transport_closed", params: { threadId: "other-thread" } }, a.adapter, "codex"); assert.equal(card.status, "pending");
    if (kind === "turn") a.event("turn/completed", { threadId: session.nativeId, turn: { id: a.job.turnId, status: "completed" } });
    else f.relay._onAdapterEvent(session.id, { type: "transport_closed" }, a.adapter, "codex");
    assert.equal(await pending, "decline"); assert.equal(card.status, "expired"); assert.equal(card.decisionReason, kind === "turn" ? "turn-ended" : "disconnect");
  }
});

test("relay close shares concurrent work and retries retained runtime after unconfirmed terminal cleanup", async t => {
  const f = await fixture(t), session = f.create(); let closes = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const adapter = { async close() { closes++; if (closes === 1) { await gate; return { exited: true, processExitConfirmed: true, terminalCleanup: { processExitConfirmed: false, remaining: ["synthetic-terminal"] } }; } return { exited: true, processExitConfirmed: true, terminalCleanup: { processExitConfirmed: true, remaining: [] } }; } };
  f.relay.runtimes.set(session.id, { sessionId: session.id, adapter, nativeId: "synthetic-native", project: session.project });
  const first = f.relay.close(), concurrent = f.relay.close(); await until(() => closes === 1); release();
  const result = await Promise.allSettled([first, concurrent]); assert.deepEqual(result.map(item => item.status), ["rejected", "rejected"]);
  assert.equal(closes, 1); assert.equal(f.relay.runtimes.has(session.id), true); assert.equal(f.relay.closing, true);
  await f.relay.close(); assert.equal(closes, 2); assert.equal(f.relay.runtimes.size, 0);
});

function resultFactory(turn, calls) {
  return () => { calls.creates++; return { async start() {}, async initialize() {}, async threadStart() { return { thread: { id: "synthetic-phase-thread" } }; },
    async threadResume() {}, async runTurn() { calls.turns++; return turn; }, async close() { return { processExitConfirmed: true, exited: true }; } }; };
}
test("synthetic result contract persists final JSON separately from display commentary and survives reload", async t => {
  const final = '{"mh_review":{"verdict":"pass","summary":"Synthetic","issues":[]}}', commentary = "COMMENTARY_MUST_NOT_BE_HANDOFF_RESULT", calls = { creates: 0, turns: 0 };
  const answer = { selection: "final_answer", itemIds: ["final-item"], phaseKnown: true, issue: null };
  const f = await fixture(t, { relayOptions: { noModelCalls: false, createCodex: resultFactory({ status: "completed", completed: { status: "completed" }, text: final, displayText: commentary + "\n" + final, answer }, calls) } });
  const session = f.create(); await f.relay.send(session.id, "Synthetic result test"); const message = session.messages.at(-1);
  assert.equal(message.status, "completed"); assert.equal(message.finalText, final); assert.match(message.text, /COMMENTARY/); assert.deepEqual(message.answer, answer); assert.equal(calls.turns, 1);
  const handoff = f.relay.previewHandoff(session.id, { sourceMessageId: message.id, toEngine: "grok" }); assert.match(handoff.text, /mh_review/); assert.doesNotMatch(handoff.text, /COMMENTARY_MUST_NOT/);
  await f.relay.close(); const reloaded = await fixture(t, { dataDir: f.dataDir }); const restored = reloaded.relay.getSession(session.id).messages.at(-1);
  assert.equal(restored.finalText, final); assert.deepEqual(restored.answer, answer);
});

test("synthetic missing-final/error result cannot become task success because native completed", async t => {
  for (const errorMode of ["answerError", "error"]) {
    const calls = { creates: 0, turns: 0 }, turn = { status: "completed", completed: { status: "completed" }, text: "", displayText: "COMMENTARY_ONLY", answer: { selection: "none", itemIds: [], phaseKnown: true, issue: "missing_final_answer" } };
    if (errorMode === "answerError") { turn.failed = true; turn.answerError = { code: "CODEX_FINAL_ANSWER_MISSING", message: "明确阶段流缺少最终答案" }; }
    else turn.error = { message: "Synthetic semantic error" };
    const f = await fixture(t, { relayOptions: { noModelCalls: false, createCodex: resultFactory(turn, calls) } }), session = f.create();
    const task = f.relay.enqueueTask({ sessionId: session.id, engine: "codex", text: "Synthetic missing result" }); await until(() => f.relay.getTask(task.id).status === "failed");
    const message = session.messages.at(-1); assert.equal(message.status, "failed"); assert.equal(message.finalText, ""); assert.equal(message.text, "COMMENTARY_ONLY"); assert.equal(calls.turns, 1);
    if (errorMode === "answerError") { assert.equal(message.errorCode, "CODEX_FINAL_ANSWER_MISSING"); assert.deepEqual(message.answerError, turn.answerError); }
  }
});

test("manual handoff respects deliberately empty canonical final instead of falling back to commentary", async t => {
  const f = await fixture(t), session = f.create(); session.messages.push({ id: "empty-final", role: "agent", engine: "codex", status: "completed", text: "COMMENTARY_ONLY", finalText: "" });
  const handoff = f.relay.previewHandoff(session.id, { sourceMessageId: "empty-final", toEngine: "grok" }); assert.doesNotMatch(handoff.text, /COMMENTARY_ONLY/);
});

test("terminal root exited before coverage observation releases only its handle and retains explicit unknown warning", async t => {
  const f = await fixture(t), session = f.create();
  const terminalCleanup = { rootProcessExitConfirmed: true, observedTargetsReleased: true, processExitConfirmed: false, cleanupVerified: false, coverageIncomplete: true, descendants: "unknown", remaining: [] };
  f.relay.runtimes.set(session.id, { sessionId: session.id, project: session.project, nativeId: "synthetic-root-exited", adapter: { async close() { return { exited: true, processExitConfirmed: false, terminalCleanup }; } } });
  const result = await f.relay.releaseIdleRuntime(session.id);
  assert.equal(result.released, true); assert.equal(result.cleanupVerified, false); assert.equal(result.warning, "TERMINAL_PROCESS_TREE_UNOBSERVED");
  assert.equal(f.relay.runtimes.size, 0); assert.equal(f.relay.runtimeStatus().warnings.at(-1).code, "TERMINAL_PROCESS_TREE_UNOBSERVED");
});

test("Pi create supports full and defaults to approval; invalid modes never write session state", async t => {
  const f = await fixture(t);
  for (const executionMode of ["auto-approve", "unsupported-mode"]) {
    const before = plain(f.relay.store.state), disk = fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8");
    const result = await f.api("POST", "/api/sessions", { project: f.project, engine: "pi", title: "Must not create", executionMode });
    assert.equal(result.status, 400);
    assert.deepEqual(plain(f.relay.store.state), before); assert.equal(fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8"), disk);
  }
  for (const executionMode of [undefined, null, ""]) {
    const inherited = f.relay.createSession({ project: f.project, engine: "pi", executionMode });
    assert.equal(inherited.executionMode, "project");
  }
  const pi = await f.api("POST", "/api/sessions", { project: f.project, engine: "pi", executionMode: "full" });
  assert.equal(pi.status, 201); assert.equal(pi.body.executionMode, "full");
  Object.assign(f.relay.store.state.settings, { defaultEngine: "pi", defaultProject: f.project, executionMode: "full", agentDefaults: {} }); f.relay.saveNow();
  const inherited = await f.api("POST", "/api/sessions", { title: "Explicit configured full default" });
  assert.equal(inherited.status, 201); assert.equal(inherited.body.executionMode, "full");
  const native = await f.api("POST", "/api/sessions", { project: f.project, engine: "codex", executionMode: "full" });
  assert.equal(native.status, 201); assert.equal(native.body.executionMode, "full"); assert.equal(f.attempts.engine, 0);
});

test("unbound Pi PATCH accepts full atomically, rejects invalid modes and leaves native full supported", async t => {
  const f = await fixture(t), pi = f.create({ engine: "pi", executionMode: "read-only" });
  assert.deepEqual(f.relay.engineCapabilities("pi").executionModes, ["read-only", "project", "full"]);
  await unchangedAfter(f, pi, { title: "Must not apply", draft: "Must not apply", unread: true, executionMode: "auto-approve" }, 400);
  const before = plain(pi), disk = fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8");
  assert.throws(() => f.relay.patchSession(pi.id, { title: "No partial", draft: "No partial", executionMode: undefined }), error => error.statusCode === 400);
  assert.deepEqual(plain(pi), before); assert.equal(fs.readFileSync(path.join(f.dataDir, "state.json"), "utf8"), disk);
  const applied = await f.api("PATCH", "/api/sessions/" + pi.id, {executionMode: "full", expectedPermissionRevision: 0});
  assert.equal(applied.status, 200); assert.equal(applied.body.executionMode, "full"); assert.equal(applied.body.permissionRevision, 1);
  const native = f.create(), allowed = await f.api("PATCH", "/api/sessions/" + native.id, { executionMode: "full", title: "Native full" });
  assert.equal(allowed.status, 200); assert.equal(allowed.body.executionMode, "full"); assert.equal(f.attempts.engine, 0);
});
