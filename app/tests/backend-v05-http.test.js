"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { performance } = require("perf_hooks");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("V05_HTTP_FIXTURE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("V05_HTTP_FIXTURE_NO_EXTERNAL_FETCH"); };
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { createAppServer } = require("../lib/http");
const { createHarnessScanner } = require("../lib/harnesses");
const { tmpDir, waitUntil } = require("./helpers");

const START = Date.parse("2026-10-13T02:00:00.000Z");
const APPROVAL_REASON = "需要运行 npm test";

// Controlled adapters never spawn a CLI. Tests release each turn explicitly.
function fakeAdapter(engine, options, index) {
  const adapter = {
    engine,
    turns: [],
    steerCalls: [],
    interruptCalls: [],
    pendingTurns: new Set(),
    nativeId: `native_${engine}_${index}`,
    canSteer: engine === "codex",
    supportsSessionApproval: true,
    onEvent: options.onEvent,
    onApproval: options.onApproval,
    onPermission: options.onPermission,
    initializeResult: { protocolVersion: 1, authMethods: [] },
    async start() {},
    async initialize() { return this.initializeResult; },
    async close() { this.releaseAll("interrupted"); },
    async threadStart() { return { thread: { id: this.nativeId } }; },
    async threadResume(p) { this.nativeId = p.threadId; return { thread: { id: this.nativeId } }; },
    async sessionNew() { return { sessionId: this.nativeId }; },
    async sessionLoad(p) { this.nativeId = p.sessionId; return { sessionId: this.nativeId }; },
    pickAuthMethod() { return null; },
    async setModel(p) { this.currentModel = p.model; },
    async setEffort(p) { this.currentEffort = p.effort; },
    runTurn(p) { return this.holdTurn(p); },
    sessionPrompt(p) { return this.holdTurn(p); },
    holdTurn(p) {
      const turnId = `turn_${index}_${this.turns.length + 1}`;
      this.turns.push({ ...p, turnId });
      if (engine === "codex") {
        this.onEvent({
          type: "notification", method: "turn/started",
          params: { threadId: this.nativeId, turn: { id: turnId, status: "inProgress" } },
        });
      }
      return new Promise((resolve) => {
        const rec = { turnId, resolve };
        this.pendingTurns.add(rec);
      });
    },
    releaseAll(status = "completed", text = "FAKE_COMPLETED_REPLY") {
      for (const rec of this.pendingTurns) {
        this.pendingTurns.delete(rec);
        rec.resolve({
          status, text, turnId: rec.turnId,
          completed: { id: rec.turnId, status },
          stopReason: status === "completed" ? "end_turn" : "cancelled",
        });
      }
    },
    async turnSteer(p) { this.steerCalls.push(p); return { turnId: p.expectedTurnId }; },
    async turnInterrupt(p) { this.interruptCalls.push(p); this.releaseAll("interrupted"); },
    sessionCancel(p) { this.interruptCalls.push(p); this.releaseAll("interrupted"); },
  };
  return adapter;
}

function staticScanner() {
  return {
    scanHarnessesAsync: async () => [],
    peek: () => [],
    status: () => ({ scannedAt: new Date(START).toISOString(), scanning: false }),
    subscribe: () => () => {},
    readLocalAuthAsync: async () => ({ status: "unknown" }),
    async close() {},
  };
}

function request(port, method, route, body, options = {}) {
  const payload = options.rawBody || (body === undefined ? null : Buffer.from(JSON.stringify(body)));
  return new Promise((resolve, reject) => {
    const headers = { Host: `127.0.0.1:${port}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const startedAt = performance.now();
    const req = http.request({ hostname: "127.0.0.1", port, method, path: route, headers, agent: options.agent }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("HTTP response aborted before completion")));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, json, text, complete: res.complete, elapsedMs: performance.now() - startedAt });
      });
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error(`HTTP test timed out: ${method} ${route}`)));
    req.end(payload || undefined);
  });
}

async function setup(t, options = {}) {
  const dataDir = tmpDir("v05-http");
  const project = path.join(dataDir, "project");
  fs.mkdirSync(project);
  const clock = options.clock || { now: START };
  const adapters = [];
  const home = path.join(dataDir, "empty-home");
  let credentialReads = 0;
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error("V05_HTTP_FIXTURE_NO_CREDENTIAL_READ"); };
  const resolveEngines = options.resolveEngines || (!options.engineScanner ? () => [
    { id: "codex", name: "Codex", found: true, versionText: "fake", canSteer: true },
    { id: "grok", name: "Grok", found: true, versionText: "fake", canSteer: false },
  ] : null);
  const make = (engine, opts) => {
    const adapter = fakeAdapter(engine, opts, adapters.length + 1);
    adapters.push(adapter);
    return adapter;
  };
  const relay = createRelay({
    dataDir, now: () => clock.now,
    noModelCalls: Boolean(options.noModelCalls),
    ...(resolveEngines ? { resolveEngines } : {}),
    ...(options.engineScanner ? { engineScanner: options.engineScanner } : {}),
    createCodex: (opts) => make("codex", opts),
    createGrok: (opts) => make(opts.engineId || "grok", opts),
    harnessScanner: options.harnessScanner || staticScanner(),
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.putConnection("claude", { name: "Fake Claude", protocol: "acp", command: "fake-claude", enabled: true });
  relay.putConnection("disabled", { name: "Disabled", protocol: "acp", command: "fake-disabled", enabled: false });
  const session = relay.createSession({ project, engine: options.engine || "codex" });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  t.after(async () => {
    const closing = relay.close();
    for (const adapter of adapters) adapter.releaseAll("interrupted");
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await closing;
    await waitUntil(() => relay.jobs.size === 0, 2000);
    assert.equal(credentialReads, 0);
    const absolute = path.resolve(dataDir);
    const relative = path.relative(path.resolve(os.tmpdir()), absolute);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "test cleanup stays inside temporary directory");
    assert.match(path.basename(absolute), /^agent-relay-app-v05-http-/);
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  assert.notEqual(port, 8787);
  return { dataDir, project, clock, relay, session, adapters, server, port };
}

function seedHistory(fixture) {
  const { session, relay, project } = fixture;
  session.originalTask = "ORIGINAL_TASK_MARKER";
  session.messages.push(
    { id: "user-seed", role: "user", text: session.originalTask, status: "completed" },
    {
      id: "source-seed", role: "agent", engine: "codex", status: "completed", text: "SOURCE_REPLY_MARKER",
      execution: { items: [{ files: [{ path: path.join(project, "src", "index.js") }], reads: [{ path: "README.md" }] }] },
    },
  );
  relay.saveNow();
  return "source-seed";
}

async function startHeld(fixture, engine, extra = {}) {
  const before = fixture.adapters.length;
  const response = await request(fixture.port, "POST", `/api/sessions/${fixture.session.id}/tasks`, {
    text: "HELD_TASK", ...(engine ? { engine } : {}), ...extra,
  });
  assert.equal(response.status, 202);
  await waitUntil(() => fixture.adapters.length > before && fixture.adapters.at(-1).turns.length > 0, 2000);
  return { task: response.json.task, adapter: fixture.adapters.at(-1) };
}

function pendingApproval(fixture, adapter, options) {
  const lastTurn = adapter.turns.at(-1);
  const acp = adapter.engine !== "codex";
  const req = {
    id: 71,
    method: acp ? "session/request_permission" : "item/commandExecution/requestApproval",
    params: acp
      ? { sessionId: adapter.nativeId, options, reason: APPROVAL_REASON, toolCall: { toolCallId: "tool-1", title: "write file" } }
      : { threadId: adapter.nativeId, turnId: lastTurn.turnId, itemId: "cmd-1", command: ["node", "-v"], reason: APPROVAL_REASON },
    options: options || [],
  };
  const promise = (acp ? adapter.onPermission : adapter.onApproval)(req);
  const msg = fixture.session.messages.find((message) => message.role === "agent" && message.status === "streaming");
  assert.ok(msg && msg.approvals.length);
  return { promise, card: msg.approvals.at(-1) };
}

test("v05 HTTP arbitrary handoff preview includes source, task, relative files and works without model calls", async (t) => {
  const f = await setup(t, { noModelCalls: true });
  const sourceMessageId = seedHistory(f);
  const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/handoff/preview`, { sourceMessageId, toEngine: "claude" });
  assert.equal(result.status, 200);
  assert.equal(result.json.toEngine, "claude");
  assert.match(result.json.text, /ORIGINAL_TASK_MARKER/);
  assert.match(result.json.text, /SOURCE_REPLY_MARKER/);
  assert.deepEqual(result.json.fileRefs.map((name) => name.replace(/\\/g, "/")).sort(), ["README.md", "src/index.js"]);
  assert.equal(f.adapters.length, 0);
});

test("v05 HTTP explicit handoff preview remains available during a running task", async (t) => {
  const f = await setup(t);
  const sourceMessageId = seedHistory(f);
  await startHeld(f);
  const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/handoff/preview`, { sourceMessageId, toEngine: "claude" });
  assert.equal(result.status, 200);
  assert.equal(f.session.busy, true);
});

test("v05 HTTP handoff queues edited text once and links reply without repeating context", async (t) => {
  const f = await setup(t);
  const sourceMessageId = seedHistory(f);
  const first = await startHeld(f);
  const originalNativeId = f.session.nativeId;
  const body = { sourceMessageId, toEngine: "claude", text: "EDITED_HANDOFF_ONLY", clientRequestId: "handoff-exactly-once" };
  const queued = await request(f.port, "POST", `/api/sessions/${f.session.id}/handoff`, body);
  assert.equal(queued.status, 202);
  assert.equal(queued.json.task.status, "queued");
  assert.equal(queued.json.task.engine, "claude");
  assert.equal(queued.json.handoffMessage.role, "handoff");
  assert.equal(queued.json.handoffMessage.text, body.text);
  assert.equal(queued.json.handoffMessage.createdAt, new Date(f.clock.now).toISOString());
  assert.equal(f.session.engine, "codex");
  assert.equal(f.session.nativeId, originalNativeId);
  const repeated = await request(f.port, "POST", `/api/sessions/${f.session.id}/handoff`, body);
  assert.equal(repeated.status, 202);
  assert.equal(repeated.json.task.id, queued.json.task.id);
  assert.equal(repeated.json.handoffMessage.id, queued.json.handoffMessage.id);
  assert.equal(f.session.messages.filter((message) => message.role === "handoff").length, 1);
  first.adapter.releaseAll();
  await waitUntil(() => f.adapters.some((adapter) => adapter.engine === "claude" && adapter.turns.length), 2000);
  const second = f.adapters.find((adapter) => adapter.engine === "claude");
  assert.equal(second.turns[0].text, "EDITED_HANDOFF_ONLY");
  assert.equal(f.session.engine, "claude");
  second.releaseAll();
  await waitUntil(() => f.relay.getTask(queued.json.task.id).status === "completed", 2000);
  const reply = f.session.messages.find((message) => message.taskId === queued.json.task.id && message.role === "agent");
  assert.deepEqual(reply.handoff, { fromEngine: "codex", toEngine: "claude", handoffMessageId: queued.json.handoffMessage.id });
  assert.equal(f.session.messages.filter((message) => message.role === "handoff").length, 1);
  const following = await request(f.port, "POST", `/api/sessions/${f.session.id}/tasks`, { text: "NEXT_ROUND" });
  await waitUntil(() => second.turns.length === 2, 2000);
  assert.equal(second.turns[1].text.includes("SOURCE_REPLY_MARKER"), false);
  assert.equal(following.status, 202);
});

test("v05 HTTP executing explicit handoff still enforces no-model-calls", async (t) => {
  const f = await setup(t, { noModelCalls: true });
  const sourceMessageId = seedHistory(f);
  const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/handoff`, { sourceMessageId, toEngine: "claude" });
  assert.equal(result.status, 403);
  assert.match(result.json.error, /禁用模型调用/);
  assert.equal(f.session.messages.filter((message) => message.role === "handoff").length, 0);
});

test("v05 HTTP handoff rejects missing, disabled, same-engine and unfinished sources", async (t) => {
  for (const check of [
    { name: "unknown engine", toEngine: "missing", error: "没有这个智能体，或它没有启用" },
    { name: "disabled engine", toEngine: "disabled", error: "没有这个智能体，或它没有启用" },
    { name: "same engine", toEngine: "codex", error: "请交给另一个智能体" },
    { name: "unfinished source", toEngine: "claude", status: "streaming", error: "请选择一条已完成的智能体回复" },
    { name: "wrong role", toEngine: "claude", sourceMessageId: "user-seed", error: "请选择一条已完成的智能体回复" },
  ]) {
    await t.test(check.name, async (sub) => {
      const f = await setup(sub);
      const sourceMessageId = seedHistory(f);
      if (check.status) f.session.messages.at(-1).status = check.status;
      const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/handoff/preview`, {
        sourceMessageId: check.sourceMessageId || sourceMessageId, toEngine: check.toEngine,
      });
      assert.equal(result.status, 400);
      assert.equal(result.json.error, check.error);
      assert.equal(f.adapters.length, 0);
    });
  }
});

test("v05 HTTP legacy handoff without toEngine retains synchronous behavior", async (t) => {
  const f = await setup(t);
  const sourceMessageId = seedHistory(f);
  const preview = await request(f.port, "POST", `/api/sessions/${f.session.id}/handoff/preview`, { sourceMessageId });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.toEngine, "grok");
  const sending = request(f.port, "POST", `/api/sessions/${f.session.id}/handoff`, { sourceMessageId });
  await waitUntil(() => f.adapters.length && f.adapters[0].turns.length, 2000);
  f.adapters[0].releaseAll();
  const result = await sending;
  assert.equal(result.status, 200);
  assert.equal(result.json.id, f.session.id);
  assert.equal(result.json.engine, "grok");
});

test("v05 HTTP message times reflect real activity while draft, scroll and pin only advance rev", async (t) => {
  const f = await setup(t);
  const sending = request(f.port, "POST", `/api/sessions/${f.session.id}/messages`, { text: "TIMESTAMP_TASK" });
  await waitUntil(() => f.adapters.length && f.adapters[0].turns.length, 2000);
  const initialActivity = f.session.lastActivityAt;
  const initialRev = f.session.rev;
  f.clock.now += 1000;
  const patched = await request(f.port, "PATCH", `/api/sessions/${f.session.id}`, { draft: "new draft", scrollTop: 123, pinned: true });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.lastActivityAt, initialActivity);
  assert.ok(patched.json.rev > initialRev);
  f.clock.now += 1000;
  f.adapters[0].releaseAll();
  const completed = await sending;
  const user = completed.json.messages.find((message) => message.role === "user");
  const reply = completed.json.messages.find((message) => message.role === "agent");
  assert.equal(user.createdAt, new Date(START).toISOString());
  assert.equal(reply.createdAt, new Date(START).toISOString());
  assert.equal(reply.startedAt, new Date(START).toISOString());
  assert.equal(reply.finishedAt, new Date(START + 2000).toISOString());
  assert.equal(completed.json.lastActivityAt, reply.finishedAt);
});

test("v05 HTTP task alias enqueues once per session/clientRequestId", async (t) => {
  const f = await setup(t);
  const body = { sessionId: f.session.id, text: "TASK_ALIAS", clientRequestId: "alias-once" };
  const first = await request(f.port, "POST", "/api/tasks", body);
  assert.equal(first.status, 202);
  assert.equal(first.json.task.sessionId, f.session.id);
  await waitUntil(() => f.adapters.length && f.adapters[0].turns.length, 2000);
  const repeated = await request(f.port, "POST", "/api/tasks", body);
  assert.equal(repeated.status, 202);
  assert.equal(repeated.json.task.id, first.json.task.id);
  assert.equal(f.adapters[0].turns.length, 1);
});

test("v05 HTTP task alias enforces no-model-calls without adding a task", async (t) => {
  const f = await setup(t, { noModelCalls: true });
  const response = await request(f.port, "POST", "/api/tasks", { sessionId: f.session.id, text: "TASK_ALIAS" });
  assert.equal(response.status, 403);
  assert.match(response.json.error, /禁用模型调用/);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  assert.equal(f.adapters.length, 0);
});

test("v05 HTTP task alias rejects JSON null with Chinese 400", async (t) => {
  const f = await setup(t);
  const response = await request(f.port, "POST", "/api/tasks", null);
  assert.equal(response.status, 400);
  assert.match(response.json.error, /[\u4e00-\u9fff]/);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0);
  assert.equal(f.adapters.length, 0);
});

test("v05 HTTP failed reply receives finishedAt and lastActivityAt from the injected task clock", async (t) => {
  const f = await setup(t);
  const { task, adapter } = await startHeld(f);
  f.clock.now += 2000;
  adapter.releaseAll("failed", "");
  await waitUntil(() => f.relay.getTask(task.id).status === "failed", 2000);
  const response = await request(f.port, "GET", `/api/sessions/${f.session.id}`);
  const reply = response.json.messages.find((message) => message.role === "agent" && message.taskId === task.id);
  assert.equal(reply.status, "failed");
  assert.equal(reply.startedAt, new Date(START).toISOString());
  assert.equal(reply.finishedAt, new Date(f.clock.now).toISOString());
  assert.equal(response.json.lastActivityAt, reply.finishedAt);
});

test("v05 HTTP streaming SSE snapshots and GET share strictly advancing rev", async (t) => {
  const f = await setup(t);
  const { adapter } = await startHeld(f);
  const snapshots = [];
  let stream = "";
  const subscription = http.get({ hostname: "127.0.0.1", port: f.port, path: `/api/sessions/${f.session.id}/events` }, (res) => {
    res.on("data", (chunk) => {
      stream += chunk.toString("utf8");
      let split;
      while ((split = stream.indexOf("\n\n")) >= 0) {
        const frame = stream.slice(0, split);
        stream = stream.slice(split + 2);
        const data = frame.split("\n").find((line) => line.startsWith("data: "));
        if (data) snapshots.push(JSON.parse(data.slice(6)).session);
      }
    });
  });
  subscription.on("error", () => {});
  t.after(() => subscription.destroy());
  await waitUntil(() => snapshots.length > 0, 2000);
  const rev = snapshots[0].rev;
  for (const delta of ["first ", "second"]) {
    adapter.onEvent({ type: "notification", method: "item/agentMessage/delta", params: {
      threadId: adapter.nativeId, turnId: adapter.turns[0].turnId, itemId: "reply-1", delta,
    } });
  }
  // Streaming progress is coalesced, so two deltas in one tick may arrive as
  // one snapshot or two. What must hold is that the latest state arrives and
  // that every snapshot's rev is higher than the one before it.
  const agentText = (session) => session.messages.find((message) => message.role === "agent")?.text;
  await waitUntil(() => agentText(snapshots.at(-1)) === "first second", 2000);
  assert.ok(snapshots.length >= 2);
  assert.ok(snapshots.at(-1).rev >= rev + 2);
  for (let i = 1; i < snapshots.length; i++) assert.ok(snapshots[i].rev > snapshots[i - 1].rev);
  const get = await request(f.port, "GET", `/api/sessions/${f.session.id}`);
  assert.equal(get.json.rev, snapshots.at(-1).rev);
  assert.equal(get.json.messages.find((message) => message.role === "agent").text, "first second");
  subscription.destroy();
});

test("v05 HTTP decided approvals retain explanations in POST, GET, state and live SSE", async (t) => {
  for (const [decision, status, native] of [
    ["allow_once", "accepted", "accept"],
    ["allow_session", "accepted", "acceptForSession"],
    ["reject", "declined", "decline"],
  ]) {
    await t.test(decision, async (sub) => {
      const f = await setup(sub);
      const { adapter } = await startHeld(f);
      const snapshots = [];
      let stream = "";
      const subscription = http.get({
        hostname: "127.0.0.1", port: f.port, path: `/api/sessions/${f.session.id}/events`,
      }, (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          stream += chunk;
          let split;
          while ((split = stream.indexOf("\n\n")) >= 0) {
            const frame = stream.slice(0, split);
            stream = stream.slice(split + 2);
            const data = frame.split("\n").find((line) => line.startsWith("data: "));
            if (data) snapshots.push(JSON.parse(data.slice(6)).session);
          }
        });
      });
      subscription.on("error", () => {});
      sub.after(() => subscription.destroy());
      await waitUntil(() => snapshots.length > 0, 2000);
      const approval = pendingApproval(f, adapter);
      const findCard = (session) => session.messages.flatMap((message) => message.approvals || [])
        .find((card) => card.id === approval.card.id);
      await waitUntil(() => snapshots.some((session) => findCard(session)), 2000);
      const pending = findCard(snapshots.at(-1));
      assert.equal(pending.reason, APPROVAL_REASON);
      assert.equal(Object.hasOwn(pending, "decisionReason"), false);
      const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/approvals/${approval.card.id}`, { decision });
      assert.equal(result.status, 200);
      assert.equal(await approval.promise, native);
      await waitUntil(() => snapshots.some((session) => findCard(session)?.decisionReason === "user"), 2000);
      const get = await request(f.port, "GET", `/api/sessions/${f.session.id}`);
      const state = await request(f.port, "GET", "/api/state");
      assert.equal(get.status, 200);
      assert.equal(state.status, 200);
      for (const [surface, card] of [
        ["POST", result.json], ["GET", findCard(get.json)],
        ["state", findCard(state.json.sessions[f.session.id])], ["SSE", findCard(snapshots.at(-1))],
      ]) {
        assert.equal(card.status, status, `${surface} status`);
        assert.equal(card.decidedBy, "user", `${surface} decidedBy`);
        assert.equal(card.decisionReason, "user", `${surface} decisionReason`);
        assert.equal(card.reason, APPROVAL_REASON, `${surface} original explanation`);
        assert.equal(card.scope, decision === "allow_session" ? "session" : undefined, `${surface} scope`);
      }
      subscription.destroy();
    });
  }
});

test("v05 HTTP ACP legacy session choice uses advertised allow_always with native scope", async (t) => {
  const f = await setup(t, { engine: "claude" });
  const { adapter } = await startHeld(f);
  const approval = pendingApproval(f, adapter, [
    { optionId: "allow-one", kind: "allow_once" }, { optionId: "allow-session", kind: "allow_always" }, { optionId: "deny", kind: "reject_once" },
  ]);
  assert.ok(approval.card.decisions.includes("allow_session"));
  const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/approvals/${approval.card.id}`, { decision: "allow_session" });
  assert.equal(result.status, 200);
  assert.equal(result.json.status, "accepted");
  assert.equal(result.json.scope, "native");
  assert.equal(result.json.decidedBy, "user");
  assert.equal(result.json.decisionReason, "user");
  assert.equal(result.json.reason, APPROVAL_REASON);
  assert.deepEqual(await approval.promise, { outcome: { outcome: "selected", optionId: "allow-session" } });
});

test("v05 HTTP ACP cannot upgrade once-only permission to session scope", async (t) => {
  const f = await setup(t, { engine: "claude" });
  const { adapter } = await startHeld(f);
  const approval = pendingApproval(f, adapter, [{ optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }]);
  assert.equal(approval.card.decisions.includes("allow_session"), false);
  const invalid = await request(f.port, "POST", `/api/sessions/${f.session.id}/approvals/${approval.card.id}`, { decision: "allow_session" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error, "这个请求不支持总是允许");
  assert.equal(approval.card.status, "pending");
  const rejected = await request(f.port, "POST", `/api/sessions/${f.session.id}/approvals/${approval.card.id}`, { decision: "reject" });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.json.decidedBy, "user");
  assert.equal(rejected.json.decisionReason, "user");
  assert.equal(rejected.json.reason, APPROVAL_REASON);
  await approval.promise;
});

test("v05 HTTP Codex session approval forwards acceptForSession only when supported", async (t) => {
  for (const supported of [true, false]) {
    await t.test(supported ? "supported" : "unsupported", async (sub) => {
      const f = await setup(sub);
      const { adapter } = await startHeld(f);
      adapter.supportsSessionApproval = supported;
      const approval = pendingApproval(f, adapter);
      assert.equal(approval.card.decisions.includes("allow_session"), supported);
      const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/approvals/${approval.card.id}`, { decision: "allow_session" });
      assert.equal(result.status, supported ? 200 : 400);
      if (supported) {
        assert.equal(await approval.promise, "acceptForSession");
        assert.equal(result.json.scope, "session");
        assert.equal(result.json.decisionReason, "user");
        assert.equal(result.json.reason, APPROVAL_REASON);
      } else {
        const once = await request(f.port, "POST", `/api/sessions/${f.session.id}/approvals/${approval.card.id}`, { decision: "allow_once" });
        assert.equal(once.status, 200);
        assert.equal(once.json.decisionReason, "user");
        assert.equal(once.json.reason, APPROVAL_REASON);
        assert.equal(await approval.promise, "accept");
      }
    });
  }
});

test("v05 HTTP stop declines pending approval as system/stop and stamps interrupted reply", async (t) => {
  const f = await setup(t);
  const { task, adapter } = await startHeld(f);
  const approval = pendingApproval(f, adapter);
  f.clock.now += 1500;
  const stopped = await request(f.port, "POST", `/api/sessions/${f.session.id}/stop`, {});
  assert.equal(stopped.status, 200);
  assert.equal(await approval.promise, "decline");
  assert.equal(approval.card.decidedBy, "system");
  assert.equal(approval.card.decisionReason, "stop");
  assert.equal(approval.card.reason, APPROVAL_REASON);
  await waitUntil(() => f.relay.getTask(task.id).status === "interrupted", 2000);
  const reply = f.session.messages.find((message) => message.taskId === task.id && message.role === "agent");
  assert.equal(reply.finishedAt, new Date(f.clock.now).toISOString());
  assert.equal(f.session.stopState, null);
});

test("v05 HTTP a second stop after unconfirmed interruption recovers without stuck stopping", async (t) => {
  const f = await setup(t);
  const { task, adapter } = await startHeld(f);
  adapter.turnInterrupt = async (params) => {
    adapter.interruptCalls.push(params);
    if (adapter.interruptCalls.length === 1) throw new Error("模拟停止未确认，请重试");
    adapter.releaseAll("interrupted");
  };
  const first = await request(f.port, "POST", `/api/sessions/${f.session.id}/stop`, {});
  assert.equal(first.status, 200);
  assert.equal(first.json.confirmed, false);
  assert.equal(f.session.stopState, "unconfirmed");
  const second = await request(f.port, "POST", `/api/sessions/${f.session.id}/stop`, {});
  assert.equal(second.status, 200);
  await waitUntil(() => f.relay.getTask(task.id).status === "interrupted", 2000);
  assert.equal(adapter.interruptCalls.length, 2);
  assert.deepEqual(adapter.interruptCalls[0], adapter.interruptCalls[1]);
  assert.equal(f.session.stopState, null);
  assert.equal(f.session.busy, false);
});

test("v05 HTTP steering a running Codex turn targets its native turn and stamps user input", async (t) => {
  const f = await setup(t);
  const { adapter } = await startHeld(f);
  f.clock.now += 500;
  const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/steer`, { text: "先别动 tests 目录", expectedTurnId: adapter.turns[0].turnId, clientRequestId: "clicked-guide-1" });
  assert.equal(result.status, 200);
  assert.equal(result.json.message.role, "user");
  assert.equal(result.json.message.steer, true);
  assert.equal(result.json.message.text, "先别动 tests 目录");
  assert.equal(result.json.message.createdAt, new Date(f.clock.now).toISOString());
  assert.equal(adapter.steerCalls.length, 1);
  assert.equal(adapter.steerCalls[0].threadId, adapter.nativeId);
  assert.equal(adapter.steerCalls[0].expectedTurnId, adapter.turns[0].turnId);
  assert.deepEqual(adapter.steerCalls[0].input, [{ type: "text", text: "先别动 tests 目录" }]);
  assert.equal(f.session.lastActivityAt, result.json.message.createdAt);
  const state = await request(f.port, "GET", "/api/state");
  assert.equal(state.json.connections.codex.canSteer, true);
  assert.equal(state.json.connections.claude.canSteer, false);
});

test("v05 HTTP steering unsupported ACP falls back to queue without adding a message", async (t) => {
  const f = await setup(t, { engine: "claude" });
  await startHeld(f);
  const count = f.session.messages.length;
  const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/steer`, { text: "改用方案二", expectedTurnId: "unsupported-turn", clientRequestId: "clicked-unsupported" });
  assert.equal(result.status, 409);
  assert.deepEqual(result.json, { error: "这个智能体不支持运行中插话", fallback: "queue", deliveryState: "rejected", nativeAccepted: false });
  assert.equal(f.session.messages.length, count);
});

test("v05 HTTP steering an idle session returns queue fallback", async (t) => {
  const f = await setup(t);
  const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/steer`, { text: "继续", expectedTurnId: "previous-turn", clientRequestId: "clicked-idle" });
  assert.equal(result.status, 409);
  assert.deepEqual(result.json, { error: "当前没有运行中的任务", fallback: "queue", deliveryState: "rejected", nativeAccepted: false });
});

test("v05 HTTP attachment request one byte over 36 MiB receives complete Chinese 413 and server remains responsive", async (t) => {
  const f = await setup(t, { noModelCalls: true });
  const body = Buffer.alloc(36 * 1024 * 1024 + 1, "A");
  body.write('{"name":"oversized.pdf","mime":"application/pdf","data":"');
  body.write('"}', body.length - 2);
  const result = await request(f.port, "POST", `/api/sessions/${f.session.id}/attachments`, undefined, { rawBody: body });
  assert.equal(result.status, 413);
  assert.equal(result.complete, true);
  assert.deepEqual(result.json, { error: "请求内容过大，单个附件不能超过 25MB，原生图片不能超过 4MB" });
  assert.deepEqual(Object.keys(f.relay.files.index), []);
  assert.deepEqual(fs.readdirSync(f.relay.files.dir), []);
  const healthy = await request(f.port, "GET", "/api/health");
  assert.equal(healthy.status, 200);
  assert.equal(healthy.json.ok, true);
  assert.equal(f.session.draftAttachments.length, 0);
});

test("v05 HTTP models refresh route forces fake catalog reload while GET serves persisted cache", async (t) => {
  const f = await setup(t);
  let calls = 0;
  f.relay.registry.models = async (engineId) => ({ engineId, models: [{ id: `fake-${++calls}` }], error: null });
  const route = `/api/engines/codex/models?project=${encodeURIComponent(f.project)}`;
  const first = await request(f.port, "GET", route);
  const cached = await request(f.port, "GET", route);
  assert.equal(first.status, 200);
  assert.equal(cached.status, 200);
  assert.equal(cached.json.cached, true);
  assert.equal(calls, 1);
  const refreshed = await request(f.port, "POST", "/api/engines/codex/models/refresh", { project: f.project });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.json.models[0].id, "fake-2");
  assert.equal(calls, 2);
});

test("v05 HTTP malformed model refresh parameters return 400 without launching a reader", async (t) => {
  for (const check of [
    { name: "JSON null", body: null },
    { name: "JSON array", body: [] },
    { name: "JSON false", body: false },
    { name: "project false", body: { project: false } },
    { name: "project zero", body: { project: 0 } },
  ]) {
    await t.test(check.name, async (sub) => {
      const f = await setup(sub);
      let calls = 0;
      f.relay.registry.models = async (engineId) => {
        calls += 1;
        return { engineId, models: [{ id: "unreachable-fake" }], error: null };
      };
      const response = await request(f.port, "POST", "/api/engines/codex/models/refresh", check.body);
      assert.equal(response.status, 400);
      assert.match(response.json.error, /[\u4e00-\u9fff]/);
      assert.equal(calls, 0);
    });
  }
});

test("v05 HTTP parallel workflow hides children by default and exposes child metadata on request", async (t) => {
  const f = await setup(t);
  f.relay.patchSettings({ maxConcurrentTasks: 2 });
  const created = await request(f.port, "POST", "/api/workflows", {
    sessionId: f.session.id, name: "HTTP 并行工作流", autoStart: true,
    steps: [
      { engine: "codex", role: "审查", text: "REVIEW_ONE", executionMode: "read-only", group: "review" },
      { engine: "claude", role: "验证", text: "REVIEW_TWO", executionMode: "read-only", group: "review" },
    ],
  });
  assert.equal(created.status, 201);
  await waitUntil(() => f.adapters.length === 2 && f.adapters.every((adapter) => adapter.turns.length), 2000);
  const parent = await request(f.port, "GET", `/api/sessions/${f.session.id}`);
  const fanout = parent.json.messages.find((message) => message.role === "fanout");
  assert.ok(fanout);
  assert.equal(fanout.children.length, 2);
  assert.ok(fanout.children.every((child) => child.status === "running"));
  const defaults = await request(f.port, "GET", "/api/sessions");
  assert.deepEqual(defaults.json.sessions.map((session) => session.id), [f.session.id]);
  const including = await request(f.port, "GET", "/api/sessions?includeChildren=1");
  assert.equal(including.json.sessions.length, 3);
  for (const child of fanout.children) {
    assert.ok(including.json.sessions.some((session) => session.id === child.sessionId));
    const result = await request(f.port, "GET", `/api/sessions/${child.sessionId}`);
    assert.equal(result.status, 200);
    assert.equal(result.json.parentSessionId, f.session.id);
    assert.equal(result.json.workflowId, created.json.id);
    assert.equal(result.json.stepIndex, child.stepIndex);
    assert.equal(result.json.project, f.project);
  }
  const health = await request(f.port, "GET", "/api/health");
  const state = await request(f.port, "GET", "/api/state");
  assert.equal(health.json.runningTasks.length, 2);
  assert.equal(state.json.runningTasks.length, 2);
  for (const adapter of f.adapters) adapter.releaseAll();
  await waitUntil(() => f.relay.getWorkflow(created.json.id).status === "completed", 2000);
  const finished = await request(f.port, "GET", `/api/sessions/${f.session.id}`);
  assert.ok(finished.json.messages.find((message) => message.role === "fanout").children.every((child) => child.status === "completed"));
});

test("v05 HTTP revert preview and execution restore captured fake-task bytes exactly once", async (t) => {
  const f = await setup(t);
  f.relay.patchSettings({ autoCollectArtifacts: true });
  const modified = path.join(f.project, "modified.bin");
  const deleted = path.join(f.project, "deleted.bin");
  const added = path.join(f.project, "added.txt");
  const before = Buffer.from([0, 128, 255, 13, 10, 65]);
  const beforeDeleted = Buffer.from([255, 0, 129, 5]);
  fs.writeFileSync(modified, before);
  fs.writeFileSync(deleted, beforeDeleted);
  const { task, adapter } = await startHeld(f, undefined, { executionMode: "project" });
  fs.writeFileSync(modified, Buffer.from([7, 8, 9]));
  fs.unlinkSync(deleted);
  fs.writeFileSync(added, "new artifact");
  adapter.releaseAll();
  await waitUntil(() => f.relay.getTask(task.id).status === "completed", 2000);
  const preview = await request(f.port, "GET", `/api/tasks/${task.id}/revert/preview`);
  assert.equal(preview.status, 200);
  assert.equal(preview.json.canRevert, true);
  assert.equal(preview.json.files.length, 3);
  assert.ok(preview.json.files.every((file) => file.revertable && !file.conflict));
  f.clock.now += 1000;
  const result = await request(f.port, "POST", `/api/tasks/${task.id}/revert`, {});
  assert.equal(result.status, 200);
  assert.deepEqual(fs.readFileSync(modified), before);
  assert.deepEqual(fs.readFileSync(deleted), beforeDeleted);
  assert.equal(fs.existsSync(added), false);
  assert.equal(result.json.systemMessage.role, "system");
  assert.equal(result.json.systemMessage.kind, "revert");
  assert.equal(result.json.revertedAt, new Date(f.clock.now).toISOString());
  assert.equal(f.session.lastActivityAt, result.json.revertedAt);
  const repeated = await request(f.port, "POST", `/api/tasks/${task.id}/revert`, {});
  assert.equal(repeated.status, 409);
  assert.equal(repeated.json.error, "这一轮已经撤销过");
});

test("v05 HTTP revert conflict returns file list and leaves every project file untouched", async (t) => {
  const f = await setup(t);
  f.relay.patchSettings({ autoCollectArtifacts: true });
  const edited = path.join(f.project, "edited.txt");
  const added = path.join(f.project, "added.txt");
  fs.writeFileSync(edited, "before");
  const { task, adapter } = await startHeld(f, undefined, { executionMode: "project" });
  fs.writeFileSync(edited, "fake task changed");
  fs.writeFileSync(added, "must remain");
  adapter.releaseAll();
  await waitUntil(() => f.relay.getTask(task.id).status === "completed", 2000);
  fs.writeFileSync(edited, "user edit after task");
  const preview = await request(f.port, "GET", `/api/tasks/${task.id}/revert/preview`);
  assert.equal(preview.status, 200);
  assert.equal(preview.json.canRevert, false);
  assert.equal(preview.json.files.find((file) => file.relPath === "edited.txt").conflict, true);
  const result = await request(f.port, "POST", `/api/tasks/${task.id}/revert`, {});
  assert.equal(result.status, 409);
  assert.deepEqual(result.json.conflicts, ["edited.txt"]);
  assert.equal(fs.readFileSync(edited, "utf8"), "user edit after task");
  assert.equal(fs.readFileSync(added, "utf8"), "must remain");
  assert.equal(f.relay.getTask(task.id).revertedAt, null);
});

test("v05 HTTP discovery coalesces concurrent requests while health and draft complete within 100 ms", async (t) => {
  const clock = { now: START };
  const children = [];
  const calls = [];
  const timers = new Map();
  let nextTimer = 0;
  const command = "C:/fake/codex-test.exe";
  const scanner = createHarnessScanner({
    now: () => clock.now, platform: "win32", env: { PATH: "" }, cwd: "C:/fake/empty",
    catalog: [{ id: "codex", name: "Fake Codex", protocol: "codex", bins: [], knownPaths: [command], args: ["app-server"] }],
    authSpecs: {},
    fs: {
      existsSync: (file) => String(file).replace(/\\/g, "/").toLowerCase() === command.toLowerCase(),
      statSync: () => ({ isFile: () => true, isDirectory: () => false }),
      readFileSync: () => "",
    },
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
    spawn: (file, args) => {
      calls.push({ file, args });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => child.emit("close", null, "SIGTERM");
      if (args.includes("--version")) children.push(child);
      else setImmediate(() => child.emit("close", 0));
      return child;
    },
  });
  const f = await setup(t, { clock, harnessScanner: scanner });
  const connectionsA = request(f.port, "GET", "/api/connections");
  const connectionsB = request(f.port, "GET", "/api/connections");
  await waitUntil(() => children.length >= 1, 2000);
  const [health, draft] = await Promise.all([
    request(f.port, "GET", "/api/health"),
    request(f.port, "PATCH", `/api/sessions/${f.session.id}`, { draft: "while discovery is pending" }),
  ]);
  assert.equal(health.status, 200);
  assert.equal(draft.status, 200);
  t.diagnostic(`pending fake 3000 ms discovery: health ${health.elapsedMs.toFixed(1)} ms; draft ${draft.elapsedMs.toFixed(1)} ms`);
  assert.ok(health.elapsedMs < 100, `health took ${health.elapsedMs.toFixed(1)} ms`);
  assert.ok(draft.elapsedMs < 100, `draft took ${draft.elapsedMs.toFixed(1)} ms`);
  clock.now += 3000;
  for (const child of children) {
    child.stdout.emit("data", Buffer.from("codex-test 1.0.0\n"));
    child.emit("close", 0);
  }
  const results = await Promise.all([connectionsA, connectionsB]);
  assert.ok(results.every((result) => result.status === 200));
  assert.ok(results.every((result) => result.json.scannedAt === new Date(clock.now).toISOString()));
  assert.ok(results.every((result) => result.json.scanning === false));
  assert.equal(calls.filter((call) => call.args.includes("--version")).length, 1);
  assert.equal(calls.filter((call) => call.args.includes("/list")).length, 1);
  const harnesses = await request(f.port, "GET", "/api/harnesses");
  assert.equal(harnesses.status, 200);
  assert.equal(harnesses.json.harnesses[0].versionText, "codex-test 1.0.0");
  assert.equal(harnesses.json.scannedAt, new Date(clock.now).toISOString());
  assert.equal(timers.size, 0);
});

test("v05 HTTP supplemental Codex discovery stays asynchronous, caches task starts and supports forced refresh", async (t) => {
  const { createAsyncCliResolver } = require("../../probes/lib/resolve-cli");
  const { createEngineScanner } = require("../lib/engine-discovery");
  const clock = { now: START };
  const command = process.execPath;
  const normalize = (file) => String(file).replace(/\\/g, "/").toLowerCase();
  const filesystem = {
    existsSync: (file) => normalize(file) === normalize(command),
    statSync: () => ({ isFile: () => true, isDirectory: () => false }),
  };
  const calls = [];
  const heldVersions = new Set();
  const timers = new Map();
  let nextTimer = 0;
  let holdVersions = true;
  let version = "codex-cli 0.154.1";
  const resolver = createAsyncCliResolver({
    platform: "win32", env: { PATH: "" }, fs: filesystem,
    knownCodexPaths: [command], knownGrokPaths: [], now: () => clock.now,
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
    spawn: (file, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.complete = (code, text = "") => {
        if (text) child.stdout.emit("data", Buffer.from(text));
        heldVersions.delete(child);
        child.emit("close", code);
      };
      child.kill = () => child.complete(null);
      calls.push({ file, args });
      if (normalize(file) === normalize(command) && args[0] === "--version") {
        if (holdVersions) heldVersions.add(child);
        else queueMicrotask(() => child.complete(0, version));
      } else if (String(file).toLowerCase() === "where.exe") {
        queueMicrotask(() => child.complete(args[0] === "codex" ? 0 : 1, args[0] === "codex" ? `${command}\n` : ""));
      } else {
        queueMicrotask(() => child.complete(0, args[0] === "login" ? "Logged in\n" : "fake help\n"));
      }
      return child;
    },
  });
  let codexResolutions = 0;
  const nativeResolveCodex = resolver.resolveCodexAsync.bind(resolver);
  resolver.resolveCodexAsync = (...args) => { codexResolutions += 1; return nativeResolveCodex(...args); };
  const scanner = createEngineScanner({ resolver, now: () => clock.now, fs: filesystem });
  const f = await setup(t, { clock, engineScanner: scanner });
  const connectionsA = request(f.port, "GET", "/api/connections");
  const connectionsB = request(f.port, "GET", "/api/connections");
  let enginesFinished = false;
  const enginesPending = request(f.port, "GET", "/api/engines").then((response) => {
    enginesFinished = true;
    return response;
  });
  await waitUntil(() => heldVersions.size > 0, 2000);
  const [health, draft] = await Promise.all([
    request(f.port, "GET", "/api/health"),
    request(f.port, "PATCH", `/api/sessions/${f.session.id}`, { draft: "while resolveCodexAsync is pending" }),
  ]);
  assert.equal(health.status, 200);
  assert.equal(draft.status, 200);
  t.diagnostic(`pending fake resolveCodexAsync 3000 ms version: health ${health.elapsedMs.toFixed(1)} ms; draft ${draft.elapsedMs.toFixed(1)} ms`);
  assert.ok(health.elapsedMs < 100, `health took ${health.elapsedMs.toFixed(1)} ms`);
  assert.ok(draft.elapsedMs < 100, `draft took ${draft.elapsedMs.toFixed(1)} ms`);
  assert.equal(enginesFinished, false);
  clock.now += 3000;
  holdVersions = false;
  for (const child of [...heldVersions]) child.complete(0, version);
  const [first, concurrent, engines] = await Promise.all([connectionsA, connectionsB, enginesPending]);
  assert.equal(first.status, 200);
  assert.equal(concurrent.status, 200);
  assert.equal(engines.status, 200);
  assert.equal(engines.json.engines.find((engine) => engine.id === "codex").versionText, version);
  assert.equal(codexResolutions, 1);
  await request(f.port, "GET", "/api/connections");
  await request(f.port, "GET", "/api/connections");
  assert.equal(codexResolutions, 1);
  const heldTask = await startHeld(f);
  assert.equal(codexResolutions, 1, "starting a task reuses a valid cached command");
  heldTask.adapter.releaseAll();
  await waitUntil(() => f.relay.getTask(heldTask.task.id).status === "completed", 2000);
  holdVersions = true;
  version = "codex-cli 0.154.2";
  let refreshFinished = false;
  const refreshedPending = request(f.port, "GET", "/api/connections?refresh=1").then((response) => {
    refreshFinished = true;
    return response;
  });
  await waitUntil(() => heldVersions.size > 0, 2000);
  const responsive = await request(f.port, "GET", "/api/health");
  assert.equal(responsive.status, 200);
  assert.equal(refreshFinished, false);
  clock.now += 3000;
  holdVersions = false;
  for (const child of [...heldVersions]) child.complete(0, version);
  const refreshed = await refreshedPending;
  assert.equal(refreshed.status, 200);
  assert.equal(codexResolutions, 2);
  assert.equal(refreshed.json.connections.find((engine) => engine.id === "codex").versionText, version);
  assert.equal(refreshed.json.scannedAt, new Date(clock.now).toISOString());
  assert.notEqual(refreshed.json.scannedAt, first.json.scannedAt);
  assert.equal(refreshed.json.scanning, false);
  assert.equal(calls.filter((call) => String(call.file).toLowerCase() === "where.exe" && call.args[0] === "codex").length, 2);
  assert.equal(timers.size, 0);
});

test("v05 HTTP harness refresh query waits for new scan metadata while health remains responsive", async (t) => {
  const clock = { now: START };
  let scannedAt = START;
  let rows = [{ id: "codex", name: "Fake", protocol: "codex", found: true, command: process.execPath, versionText: "fake-old" }];
  let finish;
  let inFlight;
  let refreshes = 0;
  const scanner = {
    scanHarnessesAsync(force) {
      if (!force) return Promise.resolve(rows);
      if (!inFlight) {
        refreshes += 1;
        inFlight = new Promise((resolve) => {
          finish = () => {
            rows = [{ ...rows[0], versionText: "fake-new" }];
            scannedAt = clock.now;
            inFlight = null;
            resolve(rows);
          };
        });
      }
      return inFlight;
    },
    peek: () => rows,
    status: () => ({ scannedAt: new Date(scannedAt).toISOString(), scanning: Boolean(inFlight) }),
    subscribe: () => () => {},
    async close() { if (finish && inFlight) finish(); },
  };
  const f = await setup(t, { clock, harnessScanner: scanner });
  const old = await request(f.port, "GET", "/api/harnesses");
  assert.equal(old.status, 200);
  assert.equal(old.json.harnesses[0].versionText, "fake-old");
  let finished = false;
  const refreshedPending = request(f.port, "GET", "/api/harnesses?refresh=1").then((response) => {
    finished = true;
    return response;
  });
  await waitUntil(() => refreshes === 1, 2000);
  const health = await request(f.port, "GET", "/api/health");
  assert.equal(health.status, 200);
  assert.equal(finished, false);
  clock.now += 3000;
  finish();
  const refreshed = await refreshedPending;
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.json.harnesses[0].versionText, "fake-new");
  assert.equal(refreshed.json.scannedAt, new Date(clock.now).toISOString());
  assert.notEqual(refreshed.json.scannedAt, old.json.scannedAt);
  assert.equal(refreshed.json.scanning, false);
  await request(f.port, "GET", "/api/harnesses");
  assert.equal(refreshes, 1);
});
