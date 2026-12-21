"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { tmpDir, waitUntil: rawWaitUntil } = require("./helpers");
const waitUntil = (fn, ms = 5000) => rawWaitUntil(fn, ms);
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const {
  createStore,
  loadState,
  emptyState,
  SETTINGS_DEFAULTS,
  fileOf,
  lastGoodOf,
} = require("../lib/store");
const { attachBackendServices } = require("../lib/backend-services");
const { continuationText } = require("../lib/tasks");
const { snapshotProject, diffSnapshots } = require("../lib/artifacts");
const { createHarnessScanner } = require("../lib/harnesses");

function mockCodex() {
  return {
    threadStarts: 0,
    turns: [],
    hold: false,
    release: null,
    turnText: "ok",
    failNext: false,
    interruptNext: false,
    closed: false,
    async start() {},
    async initialize() {},
    async close() { this.closed = true; },
    async threadStart() {
      this.threadStarts += 1;
      return { thread: { id: "thr_real" } };
    },
    async threadResume() {},
    async runTurn(p) {
      this.turns.push(p);
      if (this.hold) await new Promise((resolve) => { this.release = resolve; });
      if (this.failNext) {
        this.failNext = false;
        return { status: "failed", completed: { status: "failed", error: { message: "boom" } }, text: "", turnId: `u${this.turns.length}` };
      }
      if (this.interruptNext) {
        this.interruptNext = false;
        return { status: "interrupted", completed: { status: "interrupted" }, text: "partial", turnId: `u${this.turns.length}` };
      }
      return {
        status: "completed",
        completed: { status: "completed" },
        text: this.turnText || "ok",
        turnId: `u${this.turns.length}`,
      };
    },
    async turnInterrupt() {},
  };
}

const createdRelays = [];
after(async () => {
  while (createdRelays.length) {
    const r = createdRelays.pop();
    try { await r.close(); } catch (_) {}
  }
});

function setup(overrides) {
  const dataDir = tmpDir("svc");
  const adapter = mockCodex();
  const relay = createRelay({
    dataDir,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    createCodex: () => adapter,
    createGrok: () => adapter,
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "test-cli" },
      { id: "grok", name: "Grok", found: false, versionText: "" },
    ],
    ...overrides,
  });
  createdRelays.push(relay);
  attachBackendServices(relay, overrides && overrides.services);
  const project = path.join(dataDir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const session = relay.createSession({ project, engine: "codex" });
  return { dataDir, adapter, relay, project, session };
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Host: `127.0.0.1:${port}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: urlPath,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString("utf8")); } catch (_) {}
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: buf,
          text: buf.toString("utf8"),
          json,
        });
      });
    });
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

async function listen(relay) {
  const server = createAppServer({
    relay,
    publicDir: path.join(__dirname, "..", "public"),
    port: 0,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

test("empty state includes settings defaults and dictionaries", () => {
  const state = emptyState();
  assert.equal(state.settings.defaultEngine, SETTINGS_DEFAULTS.defaultEngine);
  assert.equal(state.settings.executionMode, "project");
  assert.equal(state.settings.contextMaxChars, 64000);
  assert.ok(state.connections.codex);
  assert.equal(state.connections.grok.protocol, "acp");
  assert.deepEqual(state.projects, {});
  assert.deepEqual(state.tasks, {});
  assert.deepEqual(state.workflows, {});
});

test("damaged state.json is not replaced with empty history", () => {
  const dir = tmpDir("bad-state");
  const file = fileOf(dir);
  fs.writeFileSync(file, "{not json", "utf8");
  assert.throws(() => loadState(dir), /损坏/);
  assert.equal(fs.readFileSync(file, "utf8"), "{not json");
});

test("atomic save keeps last-good and recovers from corrupt current file", () => {
  const dir = tmpDir("save");
  const store = createStore(dir);
  store.state.settings.theme = "dark";
  store.save();
  store.state.settings.theme = "light";
  store.save();
  assert.equal(JSON.parse(fs.readFileSync(fileOf(dir), "utf8")).settings.theme, "light");
  assert.equal(JSON.parse(fs.readFileSync(lastGoodOf(dir), "utf8")).settings.theme, "dark");
  fs.writeFileSync(fileOf(dir), "{broken", "utf8");
  const recovered = loadState(dir);
  assert.equal(recovered.settings.theme, "dark");
});

test("restart marks running tasks interrupted and queued tasks paused", () => {
  const dir = tmpDir("restart");
  const store = createStore(dir);
  store.state.sessions.s1 = {
    id: "s1",
    title: "t",
    project: dir,
    engine: "codex",
    nativeIds: { codex: "thr_1", grok: null },
    messages: [{ id: "m1", role: "agent", status: "streaming", text: "..." }],
    busy: true,
    draftAttachments: [],
  };
  store.state.order = ["s1"];
  store.state.tasks = {
    t1: { id: "t1", sessionId: "s1", status: "running", input: { text: "a" }, createdAt: "2026-01-01T00:00:00.000Z" },
    t2: { id: "t2", sessionId: "s1", status: "queued", input: { text: "b" }, createdAt: "2026-01-01T00:00:01.000Z" },
  };
  store.state.workflows = {
    w1: { id: "w1", sessionId: "s1", status: "running", steps: [], createdAt: "2026-01-01T00:00:00.000Z" },
  };
  store.save();
  const loaded = loadState(dir);
  assert.equal(loaded.sessions.s1.busy, false);
  assert.equal(loaded.sessions.s1.messages[0].status, "interrupted");
  assert.equal(loaded.tasks.t1.status, "interrupted");
  assert.equal(loaded.tasks.t2.status, "paused");
  assert.equal(loaded.workflows.w1.status, "paused");
});

test("settings persist and reject invalid execution mode", async (t) => {
  const { relay, dataDir } = setup();
  const patched = relay.patchSettings({
    defaultEngine: "grok",
    defaultModel: "real-model",
    theme: "dark",
    executionMode: "project",
  });
  assert.equal(patched.defaultModel, "real-model");
  assert.equal(patched.theme, "dark");
  assert.throws(() => relay.patchSettings({ executionMode: "yolo" }), /executionMode/);
  await relay.close();
  const again = createRelay({ dataDir, createCodex: () => mockCodex() });
  t.after(() => again.close());
  attachBackendServices(again);
  assert.equal(again.getSettings().defaultModel, "real-model");
  assert.equal(again.getSettings().theme, "dark");
});

test("connections save overrides without credentials and list cheap discovery", async (t) => {
  const harnessScanner = createHarnessScanner({
    catalog: [], platform: "linux", now: () => Date.UTC(2026, 9, 13),
    spawn: () => { throw new Error("this isolated connection test must not launch a process"); },
    setTimeout: () => { throw new Error("this empty scanner must not schedule a process timeout"); },
    clearTimeout: () => {},
  });
  const { relay } = setup({ harnessScanner });
  t.after(() => relay.close());
  assert.equal((await relay.listConnections()).connections.find((c) => c.id === "codex").found, true);
  assert.throws(() => relay.putConnection("codex", { apiKey: "sk-secret" }), /凭据/);
  const saved = relay.putConnection("codex", { command: "C:\\\\bin\\\\codex.exe", args: ["app-server"], enabled: true });
  assert.equal(saved.command, "C:\\\\bin\\\\codex.exe");
  assert.equal(Object.prototype.hasOwnProperty.call(saved, "apiKey"), false);
  const listed = await relay.listConnections();
  assert.ok(Array.isArray(listed.connections));
  const codex = listed.connections.find((c) => c.id === "codex");
  const grok = listed.connections.find((c) => c.id === "grok");
  assert.equal(codex.found, false, "a missing configured command does not reuse installed CLI availability");
  assert.equal(codex.versionText, "test-cli");
  assert.equal(grok.found, false);
});

test("projects and session filters/export keep authors and native mapping", () => {
  const { relay, project, session } = setup();
  const created = relay.createProject({ path: project, label: "Demo", defaults: { engine: "codex", model: "m1" } });
  assert.equal(created.defaults.model, "m1");
  assert.equal(created.defaults.engine, "codex");
  const patched = relay.patchProject(created.id, { archived: true, label: "Demo 2", defaults: { engine: "codex", model: "m2" } });
  assert.equal(patched.archived, true);
  assert.equal(patched.label, "Demo 2");
  assert.equal(patched.defaults.model, "m2");
  relay.patchSession(session.id, { title: "Alpha", pinned: true });
  const s2 = relay.createSession({ project, engine: "codex" });
  relay.patchSession(s2.id, { title: "Beta search-hit", archived: true });
  const pinned = relay.listSessions({ pinned: "true" });
  assert.equal(pinned.sessions.length, 1);
  assert.equal(pinned.sessions[0].title, "Alpha");
  const found = relay.listSessions({ q: "search-hit", archived: "true" });
  assert.equal(found.sessions.length, 1);
  const md = relay.exportSession(session.id, "markdown");
  assert.match(md.contentType, /markdown/);
  assert.match(md.body, /Alpha/);
  const json = relay.exportSession(session.id, "json");
  assert.match(json.contentType, /application\/json/);
  assert.match(json.body, /thr_real|nativeIds/);
});

test("queued tasks snapshot attachments and keep later drafts", async () => {
  const { relay, adapter, session } = setup();
  const a1 = relay.addAttachment(session.id, { name: "one.txt", mime: "text/plain", data: Buffer.from("AAA").toString("base64") });
  adapter.hold = true;
  const sends = [];
  const inner = relay.send.bind(relay);
  relay.send = async function send(id, text, extra) {
    sends.push({ text, extra: { ...extra, attachments: extra && extra.attachments && extra.attachments.slice() } });
    return inner(id, text, extra);
  };
  const t1 = relay.enqueueTask({
    sessionId: session.id,
    text: "first",
    attachments: [a1.id],
    engine: "codex",
    model: "pick-a",
    executionMode: "read-only",
    clearDraft: true,
  });
  await waitUntil(() => typeof adapter.release === "function");
  const a2 = relay.addAttachment(session.id, { name: "two.txt", mime: "text/plain", data: Buffer.from("BBB").toString("base64") });
  const live = relay.getSession(session.id);
  live.draft = "later draft";
  live.draftAttachments = [a2];
  assert.equal(t1.status === "queued" || t1.status === "running", true);
  adapter.release();
  await waitUntil(() => relay.getTask(t1.id).status === "completed");
  assert.deepEqual(sends[0].extra.attachments, [a1.id]);
  assert.equal(sends[0].extra.keepDraft, true);
  assert.equal(sends[0].extra.model, "pick-a");
  const after = relay.getSession(session.id);
  assert.equal(after.draft, "later draft");
  assert.equal(after.draftAttachments[0].id, a2.id);
});

test("same-chat queue is FIFO and cancelling pending never calls send", async () => {
  const { relay, adapter, session } = setup();
  adapter.hold = true;
  const t1 = relay.enqueueTask({ sessionId: session.id, text: "one" });
  await waitUntil(() => typeof adapter.release === "function");
  const t2 = relay.enqueueTask({ sessionId: session.id, text: "two" });
  const t3 = relay.enqueueTask({ sessionId: session.id, text: "three" });
  assert.equal(relay.getTask(t2.id).status, "queued");
  relay.cancelTask(t2.id);
  assert.equal(relay.getTask(t2.id).status, "cancelled");
  adapter.hold = false;
  adapter.release();
  await waitUntil(() => relay.getTask(t1.id).status === "completed");
  await waitUntil(() => relay.getTask(t3.id).status === "completed");
  assert.equal(adapter.turns.length, 2);
  assert.match(JSON.stringify(adapter.turns[0]), /one/);
  assert.match(JSON.stringify(adapter.turns[1]), /three/);
  assert.equal(relay.getTask(t2.id).status, "cancelled");
});

test("clientRequestId de-duplicates acceptance and refresh does not enqueue again", async () => {
  const { relay, session } = setup();
  const a = relay.enqueueTask({ sessionId: session.id, text: "hello", clientRequestId: "c1" });
  const b = relay.enqueueTask({ sessionId: session.id, text: "hello", clientRequestId: "c1" });
  assert.equal(a.id, b.id);
  await waitUntil(() => relay.getTask(a.id).status === "completed" || relay.getTask(a.id).status === "failed");
  const listed = relay.listTasks({ sessionId: session.id });
  assert.equal(listed.tasks.filter((t) => t.input.clientRequestId === "c1").length, 1);
});

test("resume of started work uses continuation text instead of repeating the original write", async () => {
  const { relay, adapter, session } = setup();
  adapter.interruptNext = true;
  const first = relay.enqueueTask({
    sessionId: session.id,
    text: "请把 foo.txt 写成 hello",
    executionMode: "project",
  });
  await waitUntil(() => ["interrupted", "failed", "completed"].includes(relay.getTask(first.id).status));
  assert.equal(relay.getTask(first.id).status, "interrupted");
  const original = relay.getTask(first.id).input.text;
  const resumed = relay.resumeTask(first.id);
  assert.notEqual(resumed.id, first.id);
  assert.equal(resumed.resumedFrom, first.id);
  assert.match(resumed.input.text, /继续/);
  assert.match(resumed.input.text, /不要重复已经完成的文件修改/);
  assert.equal(relay.getTask(first.id).input.text, original);
  assert.notEqual(resumed.input.text, original);
  await waitUntil(() => relay.getTask(resumed.id).status === "completed");
  assert.equal(adapter.turns.length, 2);
  assert.match(JSON.stringify(adapter.turns[1]), /继续/);
});

test("continuation helper uses precise existing context and never resubmits the original goal", () => {
  const text = continuationText({
    input: { text: "创建 a.txt 写入 SECRET", executionMode: "project" },
  }, {});
  assert.equal(text.includes("创建 a.txt"), false);
  assert.equal(text.includes("SECRET"), false);
  assert.notEqual(text, "创建 a.txt 写入 SECRET");
  assert.match(text, /不要重复/);
  const explicit = continuationText({ input: { text: "创建 a.txt 写入 SECRET" } }, { text: "接着补测试" });
  assert.equal(explicit, "接着补测试");
});

test("paused never-started task resumes original input in a new child attempt", () => {
  const { relay, session } = setup();
  const id = "t_paused_manual";
  relay.store.state.tasks[id] = {
    id,
    sessionId: session.id,
    input: {
      text: "queued-only",
      engine: "codex",
      model: null,
      effort: null,
      executionMode: "read-only",
      attachments: [],
      keepDraft: false,
      clientRequestId: null,
    },
    status: "paused",
    engine: "codex",
    model: null,
    nativeId: null,
    turnId: null,
    responseMessageId: null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    error: "服务已重启，排队任务未执行",
    workflowId: null,
    stepIndex: null,
    resumedFrom: null,
    resumedBy: null,
    pausedReason: "restart",
    artifactIds: [],
    deliveryError: null,
  };
  const resumed = relay.resumeTask(id);
  assert.notEqual(resumed.id, id);
  assert.equal(resumed.resumedFrom, id);
  assert.equal(relay.getTask(id).status, "paused");
  assert.equal(resumed.status, "queued");
  assert.equal(resumed.input.text, "queued-only");
});

test("artifacts capture real disk changes and keep immutable bytes", async () => {
  const { relay, session, project } = setup({ services: { artifactMaxFiles: 50 } });
  const target = path.join(project, "note.txt");
  fs.writeFileSync(target, "v1", "utf8");
  const before = await relay.beforeTurn(session, { id: "m1" }, { executionMode: "project" });
  assert.equal(before.mode, "project");
  fs.writeFileSync(target, "v2", "utf8");
  fs.writeFileSync(path.join(project, "new.txt"), "created", "utf8");
  const after = await relay.afterTurn(session, { id: "m1" }, { executionMode: "project", taskId: "t-art" }, before);
  assert.ok(after.artifacts.length >= 2);
  const changed = after.artifacts.find((a) => a.relPath === "note.txt");
  assert.equal(changed.action, "modified");
  assert.match(String(changed.diff || ""), /v2/);
  const { buf } = relay.readArtifactContent(changed.id);
  assert.equal(buf.toString("utf8"), "v2");
  fs.writeFileSync(target, "v3", "utf8");
  const { buf: again } = relay.readArtifactContent(changed.id);
  assert.equal(again.toString("utf8"), "v2");
});

test("project snapshot skips dependency dirs and reports truncation", () => {
  const root = tmpDir("snap");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.txt"), "a", "utf8");
  fs.writeFileSync(path.join(root, "node_modules", "pkg", "x.js"), "secret", "utf8");
  fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref", "utf8");
  const snap = snapshotProject(root, { maxFiles: 200 });
  assert.ok(snap.files["src/a.txt"]);
  assert.equal(snap.files["node_modules/pkg/x.js"], undefined);
  const tiny = snapshotProject(root, { maxFiles: 0 });
  assert.equal(tiny.truncated, true);
  const after = snapshotProject(root, { maxFiles: 200 });
  fs.writeFileSync(path.join(root, "src", "b.txt"), "b", "utf8");
  const diff = diffSnapshots(snap, snapshotProject(root, { maxFiles: 200 }));
  assert.ok(diff.added.includes("src/b.txt"));
  void after;
});

test("workflow runs bounded steps, pauses on failure, and continues manually", async () => {
  const { relay, adapter, session } = setup();
  let n = 0;
  adapter.runTurn = async function runTurn(p) {
    this.turns.push(p);
    n += 1;
    if (n === 2) {
      return { status: "failed", completed: { status: "failed", error: { message: "review failed" } }, text: "", turnId: `u${n}` };
    }
    return { status: "completed", completed: { status: "completed" }, text: `ok-${n}`, turnId: `u${n}` };
  };
  const wf = relay.createWorkflow({
    sessionId: session.id,
    name: "实现-审查-修复",
    autoStart: true,
    steps: [
      { engine: "codex", text: "实现" },
      { engine: "codex", text: "审查" },
      { engine: "codex", text: "修复" },
    ],
  });
  await waitUntil(() => relay.getWorkflow(wf.id).status === "paused", 4000);
  const paused = relay.getWorkflow(wf.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.steps[0].status, "completed");
  assert.equal(paused.steps[1].status, "failed");
  assert.equal(paused.steps[2].status, "pending");
  assert.equal(adapter.turns.length, 2);
  assert.throws(() => relay.createWorkflow({
    sessionId: session.id,
    name: "too-long",
    steps: Array.from({ length: 13 }, () => ({ engine: "codex", text: "x" })),
  }), /步骤不能超过/);
  relay.resumeWorkflow(wf.id);
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed", 4000);
  const done = relay.getWorkflow(wf.id);
  assert.equal(done.status, "completed");
  assert.equal(done.steps[2].status, "completed");
  assert.ok(adapter.turns.length >= 4);
});

test("HTTP keeps sync messages at 200 and async:true returns 202 task", async () => {
  const { relay, adapter, session } = setup();
  const { server, port } = await listen(relay);
  try {
    const sync = await request(port, "POST", `/api/sessions/${session.id}/messages`, { text: "sync-one", model: "m-sync" });
    assert.equal(sync.status, 200);
    assert.equal(sync.json.messages[0].role, "user");
    adapter.hold = true;
    const asyncRes = await request(port, "POST", `/api/sessions/${session.id}/messages`, {
      text: "async-two",
      async: true,
      model: "m-async",
    });
    assert.equal(asyncRes.status, 202);
    assert.ok(asyncRes.json.task.id);
    assert.notEqual(asyncRes.json.task.status, "completed");
    const got = await request(port, "GET", `/api/tasks/${asyncRes.json.task.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.id, asyncRes.json.task.id);
    assert.equal(typeof got.json.status, "string");
    await waitUntil(() => typeof adapter.release === "function");
    adapter.release();
    await waitUntil(() => relay.getTask(asyncRes.json.task.id).status === "completed");
    const settings = await request(port, "PATCH", "/api/settings", { theme: "light" });
    assert.equal(settings.status, 200);
    assert.equal(settings.json.theme, "light");
    const exported = await request(port, "GET", `/api/sessions/${session.id}/export?format=markdown`);
    assert.equal(exported.status, 200);
    assert.match(String(exported.headers["content-type"]), /markdown/);
    assert.match(exported.text, /sync-one/);
    const models = await request(port, "GET", "/api/engines/codex/models");
    if (models.status === 501) {
      assert.match(models.json.error, /尚未接入/);
    } else {
      assert.equal(models.status, 200);
      assert.equal(Object.prototype.hasOwnProperty.call(models.json, "models") || Array.isArray(models.json), true);
    }
  } finally {
    adapter.release && adapter.release();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});

test("HTTP references, artifacts download type, and task SSE", async () => {
  const { relay, session, project } = setup();
  fs.writeFileSync(path.join(project, "ref.txt"), "quoted", "utf8");
  const { server, port } = await listen(relay);
  try {
    const ref = await request(port, "POST", `/api/sessions/${session.id}/references`, { path: "ref.txt" });
    assert.equal(ref.status, 201);
    assert.equal(ref.json.sourcePath, "ref.txt");
    assert.ok(ref.json.hash);
    const before = await relay.beforeTurn(session, { id: "m-art" }, { executionMode: "project" });
    fs.writeFileSync(path.join(project, "out.txt"), "payload", "utf8");
    const captured = await relay.afterTurn(session, { id: "m-art" }, { executionMode: "project" }, before);
    const art = captured.artifacts.find((a) => a.relPath === "out.txt");
    const view = await request(port, "GET", `/api/artifacts/${art.id}/content`);
    assert.equal(view.status, 200);
    assert.match(String(view.headers["content-type"]), /text\/plain/);
    assert.match(String(view.headers["content-disposition"] || "inline"), /inline/);
    const dl = await request(port, "GET", `/api/artifacts/${art.id}/content?download=1`);
    assert.equal(dl.status, 200);
    assert.match(String(dl.headers["content-disposition"]), /attachment/);
    assert.equal(dl.text, "payload");
    const meta = await request(port, "GET", `/api/artifacts/${art.id}`);
    assert.equal(meta.status, 200);
    assert.equal(meta.json.id, art.id);
    assert.equal(Object.prototype.hasOwnProperty.call(meta.json, "artifact"), false);

    const queued = relay.enqueueTask({ sessionId: session.id, text: "sse-task" });
    const events = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path: `/api/tasks/${queued.id}/events`,
        method: "GET",
        headers: { Host: `127.0.0.1:${port}` },
      }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers["content-type"]), /text\/event-stream/);
        let raw = "";
        res.on("data", (c) => {
          raw += c.toString("utf8");
          if (raw.includes("event: task")) {
            req.destroy();
            resolve(raw);
          }
        });
        res.on("error", reject);
      });
      req.on("error", (err) => {
        if (err && err.code === "ECONNRESET") return;
        reject(err);
      });
      req.end();
    });
    assert.match(events, /event: task/);
    assert.match(events, new RegExp(queued.id));
    assert.match(events, /"message"/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});

test("snapshotInput does not forward another engine's model or effort", async () => {
  const { relay, adapter, session, project } = setup();
  adapter.hold = true;
  session.engine = "codex";
  session.model = "codex-model";
  session.effort = "high";
  relay.createProject({
    path: project,
    label: "scoped",
    defaults: { engine: "grok", model: "grok-only", effort: "low" },
  });
  const same = relay.enqueueTask({
    sessionId: session.id,
    text: "stay on codex",
    engine: "codex",
    attachments: [],
  });
  const switched = relay.enqueueTask({
    sessionId: session.id,
    text: "review as grok",
    engine: "grok",
    attachments: [],
  });
  assert.equal(same.input.model, "codex-model");
  assert.equal(same.input.effort, "high");
  assert.equal(switched.input.engine, "grok");
  assert.equal(switched.input.model, "grok-only");
  assert.equal(switched.input.effort, "low");
  adapter.hold = false;
  if (adapter.release) adapter.release();
});

test("send error before a task message stays failed and does not inherit the previous reply", async () => {
  const { relay, session } = setup();
  const first = relay.enqueueTask({ sessionId: session.id, text: "first-ok" });
  await waitUntil(() => relay.getTask(first.id).status === "completed");
  const orig = relay.send.bind(relay);
  relay.send = async function failSend() {
    const err = new Error("附件无效");
    err.statusCode = 400;
    throw err;
  };
  const second = relay.enqueueTask({ sessionId: session.id, text: "second-should-fail" });
  await waitUntil(() => relay.getTask(second.id).status === "failed");
  assert.equal(relay.getTask(second.id).status, "failed");
  assert.equal(relay.getTask(second.id).responseMessageId, null);
  assert.equal(relay.getTask(first.id).status, "completed");
  relay.send = orig;
});

test("cancel of a running task waits for native stop instead of reporting cancelled immediately", async () => {
  const { relay, adapter, session } = setup();
  adapter.hold = true;
  adapter.interruptNext = true;
  const task = relay.enqueueTask({ sessionId: session.id, text: "long-running" });
  await waitUntil(() => typeof adapter.release === "function");
  const pending = relay.cancelTask(task.id);
  assert.equal(relay.getTask(task.id).status, "stopping");
  adapter.release();
  const result = await pending;
  assert.notEqual(result.status, "cancelled");
  assert.ok(["interrupted", "failed", "completed"].includes(result.status));
});

test("queued cancel stays immediate and noModelCalls blocks dispatch entries", async () => {
  const { relay, adapter, session } = setup();
  adapter.hold = true;
  relay.enqueueTask({ sessionId: session.id, text: "blocker" });
  await waitUntil(() => typeof adapter.release === "function");
  const queued = relay.enqueueTask({ sessionId: session.id, text: "will-cancel" });
  assert.equal(queued.status, "queued");
  const cancelled = await relay.cancelTask(queued.id);
  assert.equal(cancelled.status, "cancelled");
  adapter.hold = false;
  if (adapter.release) adapter.release();
  const offline = setup({ noModelCalls: true });
  assert.throws(
    () => offline.relay.enqueueTask({ sessionId: offline.session.id, text: "nope" }),
    /已禁用模型调用/
  );
  assert.throws(
    () => offline.relay.startWorkflow("missing"),
    /已禁用模型调用/
  );
  const { server, port } = await listen(offline.relay);
  try {
    const blocked = await request(port, "POST", `/api/sessions/${offline.session.id}/tasks`, { text: "offline" });
    assert.equal(blocked.status, 403);
    const settings = await request(port, "GET", "/api/settings");
    assert.equal(settings.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await offline.relay.close();
  }
});

test("workflow resume after a naturally completed paused step starts the next step", async () => {
  const { relay, adapter, session } = setup();
  adapter.hold = true;
  const wf = relay.createWorkflow({
    sessionId: session.id,
    name: "pause-running",
    autoStart: true,
    steps: [
      { engine: "codex", text: "FIRST_STEP" },
      { engine: "codex", text: "SECOND_STEP" },
    ],
  });
  await waitUntil(() => typeof adapter.release === "function");
  relay.pauseWorkflow(wf.id);
  adapter.hold = false;
  adapter.release();
  await waitUntil(() => {
    const current = relay.getWorkflow(wf.id);
    return current.status === "paused" && current.steps[0].status === "completed";
  });
  assert.equal(adapter.turns.length, 1);
  const resumed = relay.resumeWorkflow(wf.id);
  assert.equal(resumed.status, "running");
  await waitUntil(() => relay.getWorkflow(wf.id).status === "completed");
  assert.equal(relay.getWorkflow(wf.id).steps[1].status, "completed");
  assert.equal(adapter.turns.length, 2);
});

test("HTTP connections are an array, task resume is 202, workflow actions wrap workflow", async () => {
  const { relay, adapter, session } = setup();
  const { server, port } = await listen(relay);
  try {
    const connections = await request(port, "GET", "/api/connections");
    assert.equal(connections.status, 200);
    assert.ok(Array.isArray(connections.json.connections));
    assert.ok(connections.json.connections.some((c) => c.id === "codex"));
    adapter.interruptNext = true;
    const created = await request(port, "POST", `/api/sessions/${session.id}/tasks`, { text: "to-resume", attachments: [] });
    assert.equal(created.status, 202);
    await waitUntil(() => ["interrupted", "failed", "completed"].includes(relay.getTask(created.json.task.id).status));
    if (relay.getTask(created.json.task.id).status === "interrupted") {
      const resumed = await request(port, "POST", `/api/tasks/${created.json.task.id}/resume`, { text: "continue only" });
      assert.equal(resumed.status, 202);
      assert.ok(resumed.json.task.id);
      assert.notEqual(resumed.json.task.id, created.json.task.id);
      await waitUntil(() => ["completed", "failed"].includes(relay.getTask(resumed.json.task.id).status));
    }
    const other = relay.createSession({ project: relay.getSession(session.id).project, engine: "codex" });
    const wf = await request(port, "POST", "/api/workflows", {
      sessionId: other.id,
      name: "shape",
      steps: [{ engine: "codex", text: "only" }],
    });
    assert.equal(wf.status, 201);
    assert.ok(wf.json.id);
    const started = await request(port, "POST", `/api/workflows/${wf.json.id}/start`, {});
    assert.equal(started.status, 200);
    assert.ok(started.json.workflow);
    assert.equal(started.json.workflow.id, wf.json.id);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});
