"use strict";
// Editing a model source gives it a new revision. These tests pin down what
// that does to Pi conversations that already use the source, and the explicit
// way to let such a conversation continue. Synthetic source, fake engine.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const http = require("node:http");
const { createModelSources, createMemoryVault } = require("../lib/model-sources");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");

async function setup(t, models = [{ id: "plain", input: ["text"] }, { id: "vision", input: ["text", "image"] }]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-pi-rebind-"));
  const sources = createModelSources({ dataDir: path.join(dir, "sources"), vault: createMemoryVault() });
  const body = { name: "Fixture", kind: "openai-compatible", executionTopology: "unknown", api: "openai-completions", baseUrl: "https://example.invalid/v1", models };
  const source = await sources.upsert({ ...body, credential: "synthetic" });
  const engine = { created: [], loads: [], prompts: [], failStart: false, hold: null };
  let serial = 0;
  const relay = createRelay({ dataDir: path.join(dir, "data"), modelSources: sources, schedules: { timer: false }, artifactTimer: false, createPi: (options) => {
    engine.created.push(options);
    const model = options.modelSource.models.find((row) => row.id === options.model) || {};
    const image = !Array.isArray(model.input) || model.input.includes("image");
    return { capabilities: { image }, model, canSteer: true, async turnSteer() {},
      async start() { if (engine.failStart) throw new Error("synthetic start failure"); }, async initialize() {},
      async sessionNew() { return { sessionId: `00000000-0000-4000-8000-${String(++serial).padStart(12, "0")}` }; },
      async sessionLoad(params) { engine.loads.push({ sessionId: params.sessionId, rebind: options.piSourceRebind || null, revision: options.modelSource.revision }); return { sessionId: params.sessionId }; },
      async setEffort() {}, async sessionCancel() {}, async close() {},
      async sessionPrompt(input) { engine.prompts.push(input); if (engine.hold) await engine.hold; return { status: "completed", text: "done", executionEnded: true }; } };
  } });
  relay.store.state.settings.autoCollectArtifacts = false;
  t.after(async () => { await relay.close().catch(() => {}); await sources.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const project = path.join(dir, "project"); fs.mkdirSync(project);
  const create = (model) => relay.createSession({ project, engine: "pi", model, sourceConnectionId: source.id });
  const edit = async (nextModels, extra = {}) => sources.upsert({ ...body, ...extra, id: source.id, expectedRevision: sources.get(source.id).revision, models: nextModels });
  const image = (session) => relay.addAttachment(session.id, { name: "pixel.png", mime: "image/png", data: png.toString("base64") });
  return { dir, relay, sources, source, engine, create, edit, image, body };
}

test("a conversation on a text-only Pi model does not switch image input off for the whole engine", async (t) => {
  const f = await setup(t);
  assert.equal(f.relay.engineCapabilities("pi").image, true);
  const plain = f.create("plain");
  await f.relay.send(plain.id, "text only");
  assert.equal(f.relay.runtimes.size, 1, "the text-only conversation keeps an idle runtime");
  // The page reads this engine-wide flag before it lets any Pi conversation attach an image.
  assert.equal(f.relay.engineCapabilities("pi").image, true);
  assert.equal(f.relay.snapshot().connections.pi.capabilities.image, true);
  const vision = f.create("vision");
  await f.relay.send(vision.id, "look", { attachments: [f.image(vision).id] });
  assert.equal(f.engine.prompts.at(-1).images.length, 1);
  // The model itself still decides: the text-only conversation refuses the image, with a hint that names the setting.
  await assert.rejects(f.relay.send(plain.id, "look", { attachments: [f.image(plain).id] }), { statusCode: 400, message: /仅文字输入.*图片输入设置/ });
});

test("after the source is edited the conversation stops, and continues with its history once the user confirms", async (t) => {
  const f = await setup(t);
  const session = f.create("plain");
  await f.relay.send(session.id, "first");
  const nativeId = session.nativeIds.pi;
  await assert.rejects(f.relay.send(session.id, "look", { attachments: [f.image(session).id] }), /仅文字输入/);
  // The user follows the hint and ticks "image input" for this model.
  const edited = await f.edit([{ id: "plain", input: ["text", "image"] }, { id: "vision", input: ["text", "image"] }]);
  assert.equal(edited.revision, f.source.revision + 1);
  // Nothing is adopted silently: the old binding refuses, for text as well.
  await assert.rejects(f.relay.send(session.id, "plain text"), { statusCode: 409 });
  assert.equal(f.engine.prompts.length, 1);

  const result = await f.relay.rebindPiSource(session.id);
  assert.deepEqual([result.changed, result.fromRevision, result.toRevision], [true, f.source.revision, edited.revision]);
  assert.equal(session.piBinding.sourceConnectionRevision, edited.revision);
  assert.equal(session.sourceConnectionRevision, edited.revision);
  assert.equal(session.piContextSnapshot.binding.sourceConnectionRevision, edited.revision);
  assert.equal(session.nativeIds.pi, nativeId, "the native conversation is kept");
  assert.equal(f.relay.runtimes.has(session.id), false, "the runtime of the old revision is released");
  assert.deepEqual(session.piSourceRebind && [session.piSourceRebind.fromRevision, session.piSourceRebind.toRevision], [f.source.revision, edited.revision]);

  const draft = (session.draftAttachments || []).find((file) => file.kind === "image");
  await f.relay.send(session.id, "look now", { attachments: [draft.id] });
  assert.equal(f.engine.prompts.length, 2);
  assert.equal(f.engine.prompts[1].images.length, 1, "the image reaches the engine");
  assert.deepEqual(f.engine.loads, [{ sessionId: nativeId, rebind: { fromRevision: f.source.revision, toRevision: edited.revision }, revision: edited.revision }]);
  assert.equal(session.piSourceRebind, undefined, "the approved step is used once");
  assert.equal(session.messages.filter((message) => message.role === "user").length, 2, "one conversation, same history");
  // Confirming again when nothing changed is a no-op.
  assert.equal((await f.relay.rebindPiSource(session.id)).changed, false);
  await f.relay.send(session.id, "and again");
  assert.equal(f.engine.prompts.length, 3);
});

test("two edits before the next turn still name the revision the saved session was written with", async (t) => {
  const f = await setup(t);
  const session = f.create("plain");
  await f.relay.send(session.id, "first");
  await f.edit([{ id: "plain", input: ["text", "image"] }]);
  await f.relay.rebindPiSource(session.id);
  const second = await f.edit([{ id: "plain", name: "Renamed", input: ["text", "image"] }]);
  await f.relay.rebindPiSource(session.id);
  await f.relay.send(session.id, "continue");
  assert.deepEqual(f.engine.loads.at(-1).rebind, { fromRevision: f.source.revision, toRevision: second.revision });
});

test("the source can only be re-confirmed for an idle conversation whose model is still there", async (t) => {
  const f = await setup(t);
  const session = f.create("plain");
  await f.relay.send(session.id, "first");
  // Running.
  let release; f.engine.hold = new Promise((resolve) => { release = resolve; });
  const running = f.relay.send(session.id, "second");
  for (let i = 0; !f.engine.prompts[1] && i < 200; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(f.relay.rebindPiSource(session.id), { statusCode: 409, message: /仍在执行/ });
  release(); f.engine.hold = null; await running;
  // Queued.
  await f.edit([{ id: "plain", input: ["text", "image"] }, { id: "vision", input: ["text", "image"] }]);
  f.relay.store.state.tasks.t_fixture = { id: "t_fixture", sessionId: session.id, status: "queued", input: { engine: "pi" } };
  await assert.rejects(f.relay.rebindPiSource(session.id), { statusCode: 409, message: /排队或执行中/ });
  delete f.relay.store.state.tasks.t_fixture;
  // Wire protocol changed: the stored transcript is not replayed through another API.
  const before = session.piBinding.sourceConnectionRevision;
  await f.edit([{ id: "plain" }, { id: "vision" }], { api: "anthropic-messages", credential: "synthetic" });
  await assert.rejects(f.relay.rebindPiSource(session.id), { statusCode: 409, message: /接口类型已改变/ });
  await f.edit([{ id: "plain" }, { id: "vision" }], { api: "openai-completions", credential: "synthetic" });
  // Model no longer registered.
  await f.edit([{ id: "vision", input: ["text", "image"] }]);
  await assert.rejects(f.relay.rebindPiSource(session.id), { statusCode: 409, message: /不再登记模型 plain/ });
  assert.equal(session.piBinding.sourceConnectionRevision, before, "a refused request changes nothing");
  // Not a Pi conversation.
  const other = f.relay.createSession({ project: session.project, engine: "codex" });
  await assert.rejects(f.relay.rebindPiSource(other.id), { statusCode: 400 });
});

test("a first turn that never reached the model does not strand the conversation after the source is fixed", async (t) => {
  const f = await setup(t);
  const session = f.create("plain");
  f.engine.failStart = true;
  await f.relay.send(session.id, "first").catch(() => {});
  assert.equal(session.messages.at(-1).status, "failed");
  assert.equal(session.nativeIds.pi || null, null);
  f.engine.failStart = false;
  // The user repairs the source (for example re-enters the API key), which is a new revision.
  const edited = await f.edit([{ id: "plain", input: ["text"] }, { id: "vision", input: ["text", "image"] }], { credential: "synthetic-2" });
  assert.equal(edited.revision, f.source.revision + 1);
  await assert.rejects(f.relay.send(session.id, "retry"), { statusCode: 409 });
  assert.equal((await f.relay.rebindPiSource(session.id)).changed, true);
  assert.equal(session.piSourceRebind, undefined, "there is no saved native session to carry over");
  await f.relay.send(session.id, "retry");
  assert.equal(session.messages.at(-1).status, "completed");
  assert.equal(f.engine.loads.length, 0);
});

test("POST /api/sessions/:id/pi-source/rebind answers with the session, or with a reason a person can act on", async (t) => {
  const f = await setup(t);
  const server = createAppServer({ relay: f.relay, publicDir: path.join(__dirname, "..", "..", "v05"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (id) => new Promise((resolve, reject) => {
    const request = http.request(`${origin}/api/sessions/${id}/pi-source/rebind`, { method: "POST", headers: { "content-type": "application/json", origin } }, (response) => {
      let text = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
    });
    request.on("error", reject); request.end("{}");
  });
  const session = f.create("plain");
  await f.relay.send(session.id, "first");
  await f.edit([{ id: "plain", input: ["text", "image"] }, { id: "vision", input: ["text", "image"] }]);
  const ok = await post(session.id);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.changed, true);
  assert.equal(ok.body.session.id, session.id);
  assert.equal(ok.body.session.piBinding.sourceConnectionRevision, f.sources.get(f.source.id).revision);
  assert.equal(JSON.stringify(ok.body).includes("synthetic"), false, "no credential in the response");
  await f.edit([{ id: "vision", input: ["text", "image"] }]);
  const refused = await post(session.id);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /不再登记模型 plain.*新建对话/);
  assert.equal((await post("s_missing")).status, 404);
});
