"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { tmpDir, waitUntil } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer, disposition } = require("../lib/http");
const { createStore, loadState, SETTINGS_DEFAULTS } = require("../lib/store");
const { attachBackendServices, ARCHIVE_MANIFEST } = require("../lib/backend-services");
const { listProjectFiles, parseGitignore, isIgnored } = require("../lib/workspace-files");
const { buildZip, parseZip } = require("../lib/zip");

function mockCodex() {
  return {
    async start() {},
    async initialize() {},
    async close() {},
    async threadStart() { return { thread: { id: "thr_real" } }; },
    async threadResume() {},
    async runTurn() {
      return { status: "completed", completed: { status: "completed" }, text: "ok", turnId: "u1" };
    },
  };
}

const createdRelays = [];
after(async () => {
  while (createdRelays.length) {
    const r = createdRelays.pop();
    try { await r.close(); } catch (_) {}
  }
});

function setup() {
  const dataDir = tmpDir("int-svc");
  const adapter = mockCodex();
  const relay = createRelay({
    dataDir,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    createCodex: () => adapter,
    createGrok: () => adapter,
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "test" },
      { id: "grok", name: "Grok", found: true, versionText: "test" },
    ],
  });
  createdRelays.push(relay);
  attachBackendServices(relay);
  const project = path.join(dataDir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const session = relay.createSession({ project, engine: "codex" });
  return { dataDir, adapter, relay, project, session };
}

function request(port, method, urlPath, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Host: `127.0.0.1:${port}`, ...(extraHeaders || {}) };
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
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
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

test("settings include new fields and persist agentDefaults after reload", async (t) => {
  const { relay, dataDir } = setup();
  const settings = relay.getSettings();
  assert.equal(settings.autoCollapse, true);
  assert.equal(settings.shareContext, true);
  assert.equal(settings.respectGitignore, true);
  assert.equal(settings.gitignoreExtra, "");
  assert.equal(settings.autoCollectArtifacts, true);
  assert.deepEqual(settings.agentOrder, []);
  assert.equal(settings.agentDefaults.codex, undefined);
  const patched = relay.patchSettings({
    autoCollapse: false,
    agentOrder: ["grok", "codex"],
    agentDefaults: { grok: { model: "grok-only", outputStyle: "concise", showThoughts: false } },
  });
  assert.equal(patched.autoCollapse, false);
  assert.deepEqual(patched.agentOrder, ["grok", "codex"]);
  assert.equal(patched.agentDefaults.grok.model, "grok-only");
  assert.equal(patched.agentDefaults.grok.outputStyle, "concise");
  assert.equal(patched.agentDefaults.grok.showThoughts, false);
  assert.equal(patched.agentDefaults.grok.effort, null);
  await relay.close();
  const again = createRelay({ dataDir, createCodex: () => mockCodex() });
  t.after(() => again.close());
  attachBackendServices(again);
  const loaded = again.getSettings();
  assert.equal(loaded.autoCollapse, false);
  assert.equal(loaded.agentDefaults.grok.model, "grok-only");
  assert.equal(SETTINGS_DEFAULTS.autoCollapse, true);
});

test("prompt CRUD persists across restart and rejects duplicate cmd", async (t) => {
  const { relay, dataDir } = setup();
  const listed = relay.listPrompts();
  assert.ok(listed.prompts.some((p) => p.cmd === "/refactor"));
  const created = relay.createPrompt({
    name: "补充注释",
    cmd: "/comment",
    agent: "codex",
    model: "gpt-5-codex",
    desc: "给 {file} 补注释",
    vars: ["{file}"],
    prompt: "为 {file} 补充中文注释。",
  });
  assert.equal(created.cmd, "/comment");
  assert.equal(created.model, "gpt-5-codex");
  assert.throws(() => relay.createPrompt({ name: "dup", cmd: "/comment", prompt: "x" }), /已存在/);
  const updated = relay.patchPrompt(created.id, { name: "注释模板", prompt: "请给 {file} 写注释。" });
  assert.equal(updated.name, "注释模板");
  assert.equal(relay.deletePrompt(created.id).ok, true);
  assert.throws(() => relay.deletePrompt(created.id), /不存在/);
  const custom = relay.createPrompt({ name: "保留", cmd: "/keep", prompt: "keep {selection}" });
  await relay.close();
  const again = createRelay({ dataDir, createCodex: () => mockCodex() });
  t.after(() => again.close());
  attachBackendServices(again);
  const after = again.listPrompts({ q: "keep" });
  assert.equal(after.prompts.length, 1);
  assert.equal(after.prompts[0].id, custom.id);
  assert.ok(again.listPrompts().prompts.some((p) => p.cmd === "/refactor"));
});

test("environment returns only runtime metadata", () => {
  const { relay } = setup();
  const env = relay.getEnvironment();
  assert.deepEqual(Object.keys(env).sort(), ["arch", "nodeVersion", "platform"]);
  assert.equal(env.platform, process.platform);
  assert.equal(env.arch, process.arch);
  assert.equal(env.nodeVersion, process.version);
  assert.equal(Object.prototype.hasOwnProperty.call(env, "env"), false);
});

test("project file listing stays in session project, skips deps, and applies root gitignore", () => {
  const { relay, session, project } = setup();
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.mkdirSync(path.join(project, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(project, "src", "app.js"), "ok", "utf8");
  fs.writeFileSync(path.join(project, "secret.log"), "nope", "utf8");
  fs.writeFileSync(path.join(project, "keep.log"), "yes", "utf8");
  fs.writeFileSync(path.join(project, "node_modules", "pkg", "x.js"), "dep", "utf8");
  fs.writeFileSync(path.join(project, ".gitignore"), "*.log\n!keep.log\n", "utf8");
  const all = relay.listSessionProjectFiles(session.id, {});
  const paths = all.files.map((f) => f.path);
  assert.ok(paths.includes("src/app.js"));
  assert.ok(paths.includes("keep.log"));
  assert.equal(paths.includes("secret.log"), false);
  fs.writeFileSync(path.join(project, "scratch.tmp"), "tmp", "utf8");
  relay.patchSettings({ gitignoreExtra: "*.tmp\n" });
  const extra = relay.listSessionProjectFiles(session.id, {});
  assert.equal(extra.files.some((f) => f.path === "scratch.tmp"), false);
  assert.equal(paths.some((p) => p.startsWith("node_modules/")), false);
  const filtered = relay.listSessionProjectFiles(session.id, { q: "app" });
  assert.deepEqual(filtered.files.map((f) => f.path), ["src/app.js"]);
  const tiny = listProjectFiles(project, { maxFiles: 1, respectGitignore: false });
  assert.equal(tiny.truncated, true);
});

test("usage treats recorded zero as zero and missing usage as unknown", () => {
  const { relay, session } = setup();
  session.messages = [
    { id: "m1", role: "user", text: "hi" },
    { id: "m2", role: "agent", engine: "codex", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    { id: "m3", role: "agent", engine: "codex", usage: null },
    { id: "m4", role: "agent", engine: "grok", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } },
  ];
  const usage = relay.getUsage({ sessionId: session.id });
  const codex = usage.engines.find((e) => e.engine === "codex");
  const grok = usage.engines.find((e) => e.engine === "grok");
  assert.equal(codex.recordedTurns, 1);
  assert.equal(codex.unknownTurns, 1);
  assert.equal(codex.inputTokens, 0);
  assert.equal(codex.outputTokens, 0);
  assert.equal(grok.recordedTurns, 1);
  assert.equal(grok.unknownTurns, 0);
  assert.equal(grok.inputTokens, 10);
  assert.equal(usage.totals.recordedTurns, 2);
  assert.equal(usage.totals.unknownTurns, 1);
  assert.equal(usage.totals.inputTokens, 10);
  const empty = relay.getUsage({ sessionId: session.id });
  void empty;
  const other = relay.createSession({ project: session.project, engine: "codex" });
  const none = relay.getUsage({ sessionId: other.id });
  assert.equal(none.totals.recordedTurns, 0);
  assert.equal(none.totals.unknownTurns, 0);
  assert.equal(none.totals.inputTokens, null);
  assert.equal(none.engines.length, 0);
});

test("delete session removes app records but not project files, and reset starts a blank native mapping", () => {
  const { relay, session, project } = setup();
  const keep = path.join(project, "keep-me.txt");
  fs.writeFileSync(keep, "project-bytes", "utf8");
  session.nativeId = "thr_old";
  session.nativeIds.codex = "thr_old";
  relay.store.state.tasks.t_block = {
    id: "t_block",
    sessionId: session.id,
    status: "queued",
    input: { text: "queued-work" },
  };
  assert.throws(() => relay.deleteSession(session.id), /运行或排队/);
  relay.store.state.tasks.t_block.status = "running";
  assert.throws(() => relay.resetSession(session.id), /未结束/);
  relay.store.state.tasks.t_block.status = "completed";
  const next = relay.resetSession(session.id);
  assert.notEqual(next.id, session.id);
  assert.equal(relay.getSession(session.id).archived, true);
  assert.equal(next.project, project);
  assert.equal(next.nativeId, null);
  assert.equal(next.nativeIds.codex, null);
  assert.equal((next.messages || []).length, 0);
  const goneProjectFile = fs.readFileSync(keep, "utf8");
  assert.equal(goneProjectFile, "project-bytes");
  assert.equal(relay.deleteSession(next.id).ok, true);
  assert.throws(() => relay.getSession(next.id), /不存在/);
  assert.equal(fs.readFileSync(keep, "utf8"), "project-bytes");
  assert.ok(relay.getSession(session.id).archived);
});

test("artifact zip unpacks snapshot bytes, skips deleted content, and avoids path overwrite", async () => {
  const { relay, session, project } = setup();
  const file = path.join(project, "note.txt");
  fs.writeFileSync(file, "v1", "utf8");
  const before = await relay.beforeTurn(session, { id: "m1" }, { executionMode: "project" });
  fs.writeFileSync(file, "v2-exact", "utf8");
  const first = await relay.afterTurn(session, { id: "m1", taskId: "t1" }, { executionMode: "project", taskId: "t1" }, before);
  const before2 = await relay.beforeTurn(session, { id: "m2" }, { executionMode: "project" });
  fs.writeFileSync(file, "v3-later", "utf8");
  fs.unlinkSync(path.join(project, "note.txt"));
  fs.writeFileSync(path.join(project, "other.txt"), "other", "utf8");
  const second = await relay.afterTurn(session, { id: "m2", taskId: "t2" }, { executionMode: "project", taskId: "t2" }, before2);
  assert.ok(first.artifacts.length >= 1);
  assert.ok(second.artifacts.some((a) => a.action === "deleted" || a.relPath === "other.txt"));
  const zip = relay.downloadSessionArtifacts(session.id);
  const files = parseZip(zip.body);
  assert.ok(files[ARCHIVE_MANIFEST]);
  const manifest = JSON.parse(files[ARCHIVE_MANIFEST].toString("utf8"));
  const deleted = manifest.entries.filter((e) => e.action === "deleted");
  assert.ok(deleted.length >= 1);
  for (const rec of deleted) {
    assert.equal(rec.included, false);
    assert.equal(Object.prototype.hasOwnProperty.call(files, rec.zipPath), false);
  }
  const included = manifest.entries.filter((e) => e.included);
  assert.ok(included.length >= 2);
  const zipPaths = included.map((e) => e.zipPath);
  assert.equal(new Set(zipPaths).size, zipPaths.length);
  for (const rec of included) {
    const buf = files[rec.zipPath];
    assert.ok(buf);
    const { buf: snapshot } = relay.readArtifactContent(rec.id);
    assert.deepEqual(buf, snapshot);
  }
  const roundTrip = parseZip(buildZip([{ name: "a.txt", data: Buffer.from("abc") }]));
  assert.equal(roundTrip["a.txt"].toString("utf8"), "abc");
});

test("HTTP surfaces prompts, environment, usage, files, delete and zip", async () => {
  const { relay, session, project } = setup();
  fs.writeFileSync(path.join(project, "listed.txt"), "file", "utf8");
  session.messages = [
    { id: "a1", role: "agent", engine: "codex", usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } },
  ];
  const { server, port } = await listen(relay);
  try {
    const prompts = await request(port, "GET", "/api/prompts?q=refactor");
    assert.equal(prompts.status, 200);
    assert.ok(Array.isArray(prompts.json.prompts));
    assert.ok(prompts.json.prompts.some((p) => p.cmd === "/refactor"));
    const created = await request(port, "POST", "/api/prompts", { name: "HTTP模板", cmd: "/http-one", prompt: "hi {file}" });
    assert.equal(created.status, 201);
    const env = await request(port, "GET", "/api/environment");
    assert.equal(env.status, 200);
    assert.deepEqual(Object.keys(env.json).sort(), ["arch", "nodeVersion", "platform"]);
    const usage = await request(port, "GET", `/api/usage?sessionId=${session.id}`);
    assert.equal(usage.status, 200);
    assert.equal(usage.json.totals.recordedTurns, 1);
    assert.equal(usage.json.totals.inputTokens, 3);
    const files = await request(port, "GET", `/api/sessions/${session.id}/project-files?q=listed`);
    assert.equal(files.status, 200);
    assert.ok(files.json.files.some((f) => f.path === "listed.txt"));
    const zip = await request(port, "GET", `/api/sessions/${session.id}/artifacts/download`);
    assert.equal(zip.status, 200);
    assert.match(String(zip.headers["content-type"]), /zip/);
    const unpacked = parseZip(zip.body);
    assert.ok(unpacked[ARCHIVE_MANIFEST]);
    // 永久删除会话要求同源 Origin（http.js 的 same_origin_required 校验；无 Origin 返回 403 由
    // session-deletion-http.test.js 专门断言），这里像浏览器界面一样带上本服务的 Origin。
    const deleted = await request(port, "DELETE", `/api/sessions/${session.id}`, undefined, { Origin: `http://127.0.0.1:${port}` });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});

test("HTTP /tasks uses agentDefaults over session/project values, honors explicit and null, and does not leak models", async () => {
  const { relay, session, project } = setup();
  relay.createProject({
    path: project,
    label: "defaults-project",
    defaults: { engine: "codex", model: "project-codex", effort: "low", executionMode: "read-only" },
  });
  session.engine = "codex";
  session.model = "session-codex";
  session.effort = "high";
  session.executionMode = "read-only";
  relay.patchSettings({
    defaultEngine: "codex",
    defaultModel: "global-codex",
    defaultEffort: "low",
    executionMode: "project",
    agentDefaults: {
      codex: { model: "agent-codex", effort: "medium", executionMode: "project", outputStyle: "concise" },
      grok: { model: "agent-grok", effort: "high", executionMode: "full", outputStyle: "detailed" },
    },
  });
  const { server, port } = await listen(relay);
  try {
    const omitted = await request(port, "POST", `/api/sessions/${session.id}/tasks`, {
      text: "omit-fields",
      engine: "codex",
      attachments: [],
    });
    assert.equal(omitted.status, 202);
    assert.equal(omitted.json.task.input.model, "agent-codex");
    assert.equal(omitted.json.task.input.effort, "medium");
    assert.equal(omitted.json.task.input.executionMode, "project");
    assert.equal(omitted.json.task.input.outputStyle, "concise");

    const explicit = await request(port, "POST", `/api/sessions/${session.id}/tasks`, {
      text: "explicit-fields",
      engine: "codex",
      model: "round-codex",
      effort: "low",
      executionMode: "full",
      outputStyle: "detailed",
      attachments: [],
    });
    assert.equal(explicit.status, 202);
    assert.equal(explicit.json.task.input.model, "round-codex");
    assert.equal(explicit.json.task.input.effort, "low");
    assert.equal(explicit.json.task.input.executionMode, "full");
    assert.equal(explicit.json.task.input.outputStyle, "detailed");

    const native = await request(port, "POST", `/api/sessions/${session.id}/tasks`, {
      text: "native-null",
      engine: "codex",
      model: null,
      effort: null,
      attachments: [],
    });
    assert.equal(native.status, 202);
    assert.equal(native.json.task.input.model, null);
    assert.equal(native.json.task.input.effort, null);
    assert.notEqual(native.json.task.input.model, "agent-codex");

    const switched = await request(port, "POST", `/api/sessions/${session.id}/tasks`, {
      text: "switch-agent",
      engine: "grok",
      attachments: [],
    });
    assert.equal(switched.status, 202);
    assert.equal(switched.json.task.input.engine, "grok");
    assert.equal(switched.json.task.input.model, "agent-grok");
    assert.equal(switched.json.task.input.effort, "high");
    assert.equal(switched.json.task.input.executionMode, "full");
    assert.equal(switched.json.task.input.outputStyle, "detailed");
    assert.notEqual(switched.json.task.input.model, "session-codex");
    assert.notEqual(switched.json.task.input.model, "agent-codex");
    assert.notEqual(switched.json.task.input.model, "project-codex");

    relay.patchSettings({
      agentDefaults: { grok: { model: "later-grok", effort: "low" } },
    });
    const frozen = relay.getTask(switched.json.task.id);
    assert.equal(frozen.input.model, "agent-grok");
    assert.equal(frozen.input.effort, "high");
    assert.equal(relay.getTask(omitted.json.task.id).input.model, "agent-codex");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});

test("Content-Disposition uses ASCII fallback and UTF-8 filename* for Chinese titles", () => {
  const header = disposition("attachment", "新会话.zip");
  assert.match(header, /filename="download\.zip"/);
  assert.match(header, /filename\*=UTF-8''/);
  assert.match(header, /%E6%96%B0%E4%BC%9A%E8%AF%9D/);
  assert.equal(/[^\x20-\x7E]/.test(header), false);
  const ascii = disposition("attachment", "notes.zip");
  assert.match(ascii, /filename="notes\.zip"/);
  assert.doesNotMatch(ascii, /notes\.zipnotes/);
});

test("HTTP ZIP download with Chinese session title does not 500", async () => {
  const { relay, session, project } = setup();
  relay.patchSession(session.id, { title: "新会话" });
  fs.writeFileSync(path.join(project, "a.txt"), "v1", "utf8");
  const before = await relay.beforeTurn(session, { id: "m-zh" }, { executionMode: "project" });
  fs.writeFileSync(path.join(project, "a.txt"), "中文内容", "utf8");
  await relay.afterTurn(session, { id: "m-zh", taskId: "t-zh" }, { executionMode: "project", taskId: "t-zh" }, before);
  const { server, port } = await listen(relay);
  try {
    const zip = await request(port, "GET", `/api/sessions/${session.id}/artifacts/download`);
    assert.equal(zip.status, 200);
    const disp = String(zip.headers["content-disposition"] || "");
    assert.match(disp, /filename="download\.zip"/);
    assert.match(disp, /filename\*=UTF-8''/);
    assert.match(disp, /%E6%96%B0/);
    assert.equal(/[^\x20-\x7E]/.test(disp), false);
    const files = parseZip(zip.body);
    assert.ok(files[ARCHIVE_MANIFEST]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
  }
});

test("delete and reset 409 while a direct send is busy and do not touch project files", async () => {
  const dataDir = tmpDir("int-busy-send");
  const adapter = {
    hold: true,
    release: null,
    async start() {},
    async initialize() {},
    async close() {},
    async threadStart() { return { thread: { id: "thr_busy" } }; },
    async threadResume() {},
    async runTurn() {
      if (this.hold) await new Promise((resolve) => { this.release = resolve; });
      return { status: "completed", completed: { status: "completed" }, text: "ok", turnId: "u1" };
    },
  };
  const relay = createRelay({
    dataDir,
    createCodex: () => adapter,
    createGrok: () => adapter,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true, versionText: "t" }],
  });
  attachBackendServices(relay);
  const project = path.join(dataDir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const keep = path.join(project, "stay.txt");
  fs.writeFileSync(keep, "keep-bytes", "utf8");
  const session = relay.createSession({ project, engine: "codex" });
  const sendP = relay.send(session.id, "direct-no-task-record");
  await waitUntil(() => relay.getSession(session.id).busy || (relay.job && relay.job.sessionId === session.id));
  assert.equal(Object.keys(relay.store.state.tasks).length, 0);
  assert.throws(() => relay.deleteSession(session.id), /任务/);
  assert.throws(() => relay.resetSession(session.id), /任务/);
  assert.equal(fs.readFileSync(keep, "utf8"), "keep-bytes");
  adapter.hold = false;
  if (adapter.release) adapter.release();
  await sendP;
  assert.equal(fs.readFileSync(keep, "utf8"), "keep-bytes");
  assert.equal(relay.deleteSession(session.id).ok, true);
  assert.equal(fs.readFileSync(keep, "utf8"), "keep-bytes");
  await relay.close();
});

test("gitignore generated/** does not skip the directory so negated keep files remain searchable", () => {
  const root = tmpDir("int-globstar");
  fs.mkdirSync(path.join(root, "generated"), { recursive: true });
  fs.writeFileSync(path.join(root, "generated", "keep.txt"), "keep", "utf8");
  fs.writeFileSync(path.join(root, "generated", "drop.txt"), "drop", "utf8");
  fs.writeFileSync(path.join(root, ".gitignore"), "generated/**\n!generated/keep.txt\n", "utf8");
  const { rules } = parseGitignore("generated/**\n!generated/keep.txt\n");
  assert.equal(isIgnored("generated", true, rules), false);
  assert.equal(isIgnored("generated/drop.txt", false, rules), true);
  assert.equal(isIgnored("generated/keep.txt", false, rules), false);
  const listed = listProjectFiles(root, { respectGitignore: true });
  const paths = listed.files.map((f) => f.path);
  assert.ok(paths.includes("generated/keep.txt"));
  assert.equal(paths.includes("generated/drop.txt"), false);
});

test("ZIP catalog name is reserved and same-path snapshots both unpack", async () => {
  const { relay, session, project } = setup();
  const file = path.join(project, "MANIFEST.json");
  fs.writeFileSync(file, "first-bytes", "utf8");
  const before = await relay.beforeTurn(session, { id: "m-a" }, { executionMode: "project" });
  fs.writeFileSync(file, "SECOND_BYTES_UNIQUE", "utf8");
  await relay.afterTurn(session, { id: "m-a", taskId: "t-a" }, { executionMode: "project", taskId: "t-a" }, before);
  const before2 = await relay.beforeTurn(session, { id: "m-b" }, { executionMode: "project" });
  fs.writeFileSync(file, "THIRD_BYTES_UNIQUE", "utf8");
  await relay.afterTurn(session, { id: "m-b", taskId: "t-b" }, { executionMode: "project", taskId: "t-b" }, before2);
  const zip = relay.downloadSessionArtifacts(session.id);
  const files = parseZip(zip.body);
  assert.ok(files[ARCHIVE_MANIFEST]);
  const manifest = JSON.parse(files[ARCHIVE_MANIFEST].toString("utf8"));
  assert.equal(manifest.catalog, ARCHIVE_MANIFEST);
  const included = manifest.entries.filter((e) => e.included);
  assert.ok(included.length >= 2);
  const keys = included.map((e) => e.zipPath.toLowerCase());
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys.includes(ARCHIVE_MANIFEST.toLowerCase()), false);
  const catalogText = files[ARCHIVE_MANIFEST].toString("utf8");
  assert.match(catalogText, /sessionId/);
  const bodies = [];
  for (const rec of included) {
    const buf = files[rec.zipPath];
    assert.ok(buf);
    assert.notEqual(buf.toString("utf8"), catalogText);
    const { buf: snapshot } = relay.readArtifactContent(rec.id);
    assert.deepEqual(buf, snapshot);
    bodies.push(buf.toString("utf8"));
  }
  assert.ok(bodies.includes("SECOND_BYTES_UNIQUE"));
  assert.ok(bodies.includes("THIRD_BYTES_UNIQUE"));
});

test("flat directory listing respects visit deadline and marks truncated without query hits", () => {
  const root = tmpDir("int-flat");
  for (let i = 0; i < 8; i += 1) {
    fs.writeFileSync(path.join(root, `file-${i}.txt`), "x", "utf8");
  }
  const listed = listProjectFiles(root, { q: "nomatch-zzzz", maxFiles: 3, respectGitignore: false });
  assert.equal(listed.truncated, true);
  assert.equal(listed.files.length, 0);
});
