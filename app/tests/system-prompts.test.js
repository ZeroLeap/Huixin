"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createSystemPrompts } = require("../lib/system-prompts");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mh-system-prompts-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, "alpha");
  const relay = {
    listProjects: () => ({ projects: [{ id: "alpha", path: project }] }), store: { state: { connections: {} } },
    _protocol: engine => ({ codex: "codex", pi: "pi-sdk", gemini: "acp", claude: "acp" })[engine],
  };
  const prompts = createSystemPrompts(relay, { libraryHome: home });
  const put = (name, content, options = {}) => prompts.write({ name, content, scope: "global", expectedRevision: null, ...options }).item;
  return { home, root: path.join(home, ".mh-local-app", "system-prompts"), project, prompts, put };
}

test("scopes and styles persist in Markdown and external edits invalidate previous revisions", async t => {
  const { root, project, prompts, put } = fixture(t);
  assert.equal((await prompts.list()).mapping.length, 4);
  assert.equal(fs.existsSync(root), false);
  const style = put("中文风格.md", "use plain language");
  put("Engine.md", "engine-only", { scope: "engine", engine: "pi" });
  put("Project.md", "project-only", { scope: "project", projectId: "alpha" });
  fs.writeFileSync(path.join(root, "Draft.md"), "plain Markdown");
  assert.equal((await prompts.read("Draft.md")).item.scope, "off");
  assert.deepEqual((await prompts.list()).items.map(item => item.name), ["Draft.md", "Engine.md", "Project.md", "中文风格.md"]);
  assert.ok((await prompts.list()).items.every(item => !("content" in item)));
  assert.match(await prompts.render("pi", project), /use plain language[\s\S]*engine-only[\s\S]*project-only/);
  assert.doesNotMatch(await prompts.render("codex", project + "2"), /engine-only|project-only|plain Markdown/);
  const file = path.join(root, style.name);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("use plain language", "prefer examples"));
  assert.equal((await prompts.read(style.name)).item.content, "prefer examples");
  assert.throws(() => put(style.name, "stale", { expectedRevision: style.revision }), { statusCode: 409 });
  put(style.name, "revised", { scope: "off", expectedRevision: (await prompts.read(style.name)).item.revision });
  assert.equal(await prompts.render("codex", project + "2"), "");
});

test("rejects path escapes, linked content, invalid scopes and writes over another owner", async t => {
  const { home, root, prompts, put } = fixture(t);
  for (const name of ["../x.md", "NUL.md", "a.md:foo", "COM¹.md", "a\\x.md"]) {
    assert.throws(() => put(name, "x"), { statusCode: 400 });
  }
  assert.throws(() => put("P.md", "x", { scope: "project", projectId: "unknown" }), { statusCode: 400 });
  assert.throws(() => put("P.md", "x", { scope: "global", engine: "pi" }), { statusCode: 400 });
  assert.throws(() => put("P.md", "x", { scope: "engine", engine: "unknown" }), { statusCode: 400 });
  put("Safe.md", "safe");
  const outside = path.join(home, "outside.md");
  fs.writeFileSync(outside, "external");
  fs.linkSync(outside, path.join(root, "Hard.md"));
  await assert.rejects(prompts.read("Hard.md"), { statusCode: 409 });
  assert.ok(!(await prompts.list()).items.some(item => item.name === "Hard.md"));
  assert.throws(() => put("Hard.md", "overwritten"), { statusCode: 409 });
  assert.equal(fs.readFileSync(outside, "utf8"), "external");
  const writer = require("../lib/store-ownership").acquireDataOwnership(root);
  try { assert.throws(() => put("New.md", "x"), { statusCode: 409 }); }
  finally { writer.release(); }
});

test("bounds the library and aggregate outgoing profile bytes independently", async t => {
  const { root, project, put, prompts } = fixture(t);
  const content = "x".repeat(32 * 1024);
  assert.throws(() => put("Too-large.md", content + "x"), { statusCode: 413 });
  put("Global.md", content);
  put("Pi.md", content, { scope: "engine", engine: "pi" });
  assert.match(await prompts.render("codex", project), /Global\.md/);
  await assert.rejects(prompts.render("pi", project), { statusCode: 413 });
  for (let i = 2; i < 256; i++) fs.writeFileSync(path.join(root, `Draft-${i}.md`), "draft");
  assert.throws(() => put("Another.md", "x"), { statusCode: 413 });
  assert.equal((await prompts.list()).items.length, 256);
  assert.match(await prompts.render("codex", project), /Global\.md/);
});

test("deleting an exact revision preserves links, stale edits and a replacement created during removal", async t => {
  const { root, project, put, prompts, home } = fixture(t);
  const saved = put("Current.md", "original");
  await prompts.render("pi", project);
  const remove = (name, expectedRevision) => prompts.remove({ name, expectedRevision });
  assert.throws(() => remove(saved.name, null), { statusCode: 400 });
  assert.throws(() => remove("../outside.md", saved.revision), { statusCode: 400 });
  assert.throws(() => remove(saved.name, "0".repeat(64)), { statusCode: 409 });
  const outside = path.join(home, "outside.md"), hard = path.join(root, "Other.md");
  fs.writeFileSync(outside, "external");
  fs.linkSync(outside, hard);
  assert.throws(() => remove("Other.md", saved.revision), { statusCode: 409 });
  assert.equal(fs.readFileSync(outside, "utf8"), "external");
  const file = path.join(root, saved.name), rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (from === file) fs.writeFileSync(from, "edited during revision check");
    rename(from, to);
  };
  try { assert.throws(() => remove(saved.name, saved.revision), { statusCode: 409 }); }
  finally { fs.renameSync = rename; }
  const beforeRemoval = (await prompts.read(saved.name)).item;
  assert.equal(beforeRemoval.content, "edited during revision check");
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (from === file) fs.writeFileSync(from, "new editor version");
  };
  try { assert.equal(remove(saved.name, beforeRemoval.revision).removed, true); }
  finally { fs.renameSync = rename; }
  assert.equal((await prompts.read(saved.name)).item.content, "new editor version");
  assert.equal(await prompts.render("pi", project), "");
  const updated = (await prompts.read(saved.name)).item;
  assert.equal(remove(updated.name, updated.revision).removed, true);
  await assert.rejects(prompts.read(saved.name), { statusCode: 404 });
});

test("Codex, Claude, Pi and Gemini send the selected profile and reviewed memory without mutating the stored prompt", async t => {
  const { home, project } = fixture(t);
  fs.mkdirSync(project);
  const calls = [];
  const model = { id: "fixture", name: "Fixture", input: ["text"], contextWindow: 100000, maxTokens: 1024 };
  const source = { id: "fixture", revision: 1, api: "openai-completions", models: [model], baseUrl: "https://example.invalid/v1" };
  const adapter = engine => ({
    model, async start() {}, async initialize() {}, async close() {}, async setEffort() {},
    async threadStart() { return { thread: { id: "synthetic-thread" } }; },
    async sessionNew() { return { sessionId: "synthetic-" + engine }; },
    async runTurn(input) { calls.push({ text: input.input[0].text }); return { status: "completed", text: "ok", completed: { status: "completed" } }; },
    async sessionPrompt(input) {
      calls.push({ text: engine === "pi" ? input.text : input.prompt[0].text, systemProfile: input.systemProfile });
      return { status: "completed", stopReason: "end_turn", text: "ok" };
    },
  });
  const relay = createRelay({ dataDir: path.join(home, "data"), libraryHome: home, resolveEngines: () => [], artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, skillRoots: [], mcpSources: [], integrationEnv: {},
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    modelSources: { get: () => source, resolve: async () => ({ ...source, apiKey: "synthetic" }) },
    createCodex: () => adapter("codex"), createPi: () => adapter("pi"), createGrok: o => adapter(o.engineId),
  });
  try {
    for (const id of ["claude", "gemini"]) relay.putConnection(id, { name: id, protocol: "acp", command: "synthetic", enabled: true });
    relay.store.state.settings.autoCollectArtifacts = false;
    relay.agentMemory.recall = async directory => { assert.equal(directory, project); return [{ key: "tone", value: "concise" }]; };
    relay.systemPrompts.write({ name: "Notes.md", scope: "global", content: "Write in paragraphs.", expectedRevision: null });
    for (const engine of ["codex", "claude", "pi", "gemini"]) {
      const session = relay.createSession({ engine, project, ...(engine === "pi" ? { model: model.id, sourceConnectionId: source.id } : {}) });
      await relay.send(session.id, "Review this.");
      const message = session.messages.filter(m => m.role === "agent").at(-1);
      assert.equal(message?.status, "completed", engine + " " + (message?.error || ""));
      const sent = calls.at(-1);
      const mapping = (await relay.systemPrompts.list()).mapping.find(row => row.engine === engine);
      assert.equal(mapping.role, engine === "pi" ? "system" : "user");
      assert.match(sent.text, /"value":"concise"[\s\S]*Review this\./);
      if (engine === "pi") {
        assert.match(sent.systemProfile, /Write in paragraphs\./);
        assert.doesNotMatch(sent.text, /Write in paragraphs/);
        assert.doesNotMatch(sent.systemProfile, /"value":"concise"|Review this/);
      } else {
        assert.match(sent.text, /Write in paragraphs\./);
        assert.equal(sent.systemProfile, undefined);
      }
      assert.equal(session.messages.find(m => m.role === "user").text, "Review this.");
    }
    assert.equal(calls.length, 4);
  } finally { await relay.close(); }
});

for (const pathMode of ["resume", "load", "no-append", "no-reopen"]) {
  test(`Antigravity ${pathMode} negotiates profile application, replacement and removal on one native ID`, async t => {
    const { home, project } = fixture(t);
    fs.mkdirSync(project);
    const wire = [], nativeId = "native-fixture-identity";
    const capable = pathMode === "load" || pathMode === "resume";
    const relay = createRelay({ dataDir: path.join(home, "data"), libraryHome: home, resolveEngines: () => [],
      skillRoots: [], mcpSources: [], integrationEnv: {}, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
      nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
      git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
      harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
      createGrok(options) {
        const adapter = new GrokAcpAdapter({ ...options, fake: true, command: "synthetic-agy" });
        adapter.antigravityTransport = "native-acp";
        const start = adapter.start.bind(adapter);
        adapter.start = async () => {
          await start();
          adapter.client.request = async (method, params) => {
            wire.push({ method, params });
            switch (method) {
              case "initialize": return { protocolVersion: 1, agentCapabilities: {
                _meta: { antigravity: { systemPrompt: { append: pathMode !== "no-append" } } },
                loadSession: pathMode !== "no-reopen", sessionCapabilities: pathMode === "resume" ? { resume: {} } : {},
              } };
              case "session/new": return { sessionId: nativeId };
              case "session/load":
              case "session/resume": assert.equal(params.sessionId, nativeId); return {};
              case "session/prompt":
                adapter._onNotification("session/update", { sessionId: nativeId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture" } } });
                return { stopReason: "end_turn" };
              default: throw Error("unexpected fixture request " + method);
            }
          };
        };
        return adapter;
      },
    });
    try {
      relay.store.state.settings.autoCollectArtifacts = false;
      relay.putConnection("antigravity", { protocol: "acp", command: "synthetic-agy", args: ["acp"], enabled: true });
      const session = relay.createSession({ engine: "antigravity", project, executionMode: "full" });
      const profile = { name: "AGY.md", scope: "global" };
      const first = relay.systemPrompts.write({ ...profile, content: "profile-one", expectedRevision: null }).item;
      const send = async () => {
        await relay.send(session.id, "test turn");
        assert.equal(session.messages.at(-1).status, "completed", session.messages.at(-1).error);
      };
      await send(); await send();
      const second = relay.systemPrompts.write({ ...profile, content: "profile-two", expectedRevision: first.revision }).item;
      await send();
      relay.systemPrompts.remove({ name: profile.name, expectedRevision: second.revision });
      await send();
      assert.equal(wire.filter(req => req.method === "session/new").length, 1);
      const setups = wire.filter(req => ["session/new", "session/resume", "session/load"].includes(req.method));
      const prompts = wire.filter(req => req.method === "session/prompt");
      assert.equal(prompts.length, 4);
      assert.ok(prompts.every(req => req.params.sessionId === nativeId));
      const texts = prompts.map(req => req.params.prompt.filter(b => b.type === "text").map(b => b.text).join(" "));
      if (capable) {
        assert.deepEqual(setups.map(req => req.method), ["session/new", "session/" + pathMode, "session/" + pathMode]);
        const additions = setups.map(req => req.params._meta.antigravity.systemPrompt.append);
        assert.match(additions[0], /profile-one/); assert.match(additions[1], /profile-two/); assert.equal(additions[2], "");
        assert.doesNotMatch(texts.join(" "), /profile-one|profile-two/);
      } else {
        assert.equal(setups.length, 1);
        assert.equal(setups[0].params._meta?.antigravity, undefined);
        assert.match(texts[0], /profile-one/); assert.match(texts[2], /profile-two/); assert.doesNotMatch(texts[3], /profile-/);
      }
    } finally { await relay.close(); }
  });
}
