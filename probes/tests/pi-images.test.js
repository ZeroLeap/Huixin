"use strict";
const {test} = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path"), {randomUUID} = require("node:crypto");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) childProcess[name] = () => { throw Error("PI_IMAGE_SDK_FIXTURE_NO_REAL_PROCESS:" + name); };
globalThis.fetch = () => { throw Error("PI_IMAGE_SDK_FIXTURE_NO_EXTERNAL_FETCH"); };
const {PiSdkAdapter} = require("../adapters/pi-sdk");
for (const vision of [true, false, "unknown"]) test(`Pi fixed-SDK image boundary: explicit image capability ${vision}`, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-pi-image-sdk-")), project = path.join(root, "project"), sessions = path.join(root, "sessions");
  let adapter;
  await fs.mkdir(project); await fs.mkdir(sessions);
  t.after(async () => {await adapter?.close(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith("mh-pi-image-sdk-")); await fs.rm(root, {recursive: true, force: true});});
  const calls = [], id = randomUUID(); let session, models;
  const sdk = {
    ModelRuntime: {async create(options) {models = JSON.parse(await fs.readFile(options.modelsPath, "utf8")); return {async setRuntimeApiKey() {}, getModel(provider, model) {return models.providers[provider].models.find(row => row.id === model);}};}},
    SettingsManager: {inMemory: value => value}, createExtensionRuntime: () => ({}),
    SessionManager: {create: () => ({getSessionId: () => id, getCwd: () => project, getSessionFile: () => path.join(sessions, `${id}.jsonl`)})},
    async createAgentSession(options) { assert.equal(options.settingsManager.images.autoResize, false); session = {thinkingLevel: options.thinkingLevel, async setThinkingLevel(value) {this.thinkingLevel = value;}, subscribe(fn) {this.listener = fn; return () => {};},
      async prompt(text, promptOptions) {calls.push({text, options: promptOptions}); this.listener({type: "message_start", message: {role: "user", content: [{type: "text", text: "private fixture prompt"}, ...promptOptions.images]}}); this.listener({type: "message_end", message: {role: "assistant", stopReason: "stop"}});}, async abort() {}, clearQueue() {}, dispose() {}}; return {session};},
    AgentSessionRuntime: class {async dispose() {session.dispose();}},
  };
  adapter = new PiSdkAdapter({cwd: project, projectRoot: project, sessionRoot: sessions, sdkLoader: async () => sdk,
    modelSource: {id: "fixture", revision: 1, api: "openai-completions", baseUrl: "https://example.invalid/v1", apiKey: "synthetic", models: [{id: "vision", ...(vision === "unknown" ? {} : {input: vision ? ["text", "image"] : ["text"]})}]}});
  await adapter.start(); await adapter.sessionNew();
  assert.equal(adapter.capabilities.image, vision !== false); assert.equal(adapter.model.input.includes("image"), vision !== false);
  assert.equal(adapter.capabilities.imageInputStatus, vision === "unknown" ? "unknown" : vision ? "declared" : "text-only");
  const image = {type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="};
  const run = () => adapter.sessionPrompt({sessionId: id, text: "look", images: [image]});
  if (!vision) {await assert.rejects(run(), {code: "PI_IMAGE_UNSUPPORTED"}); assert.equal(calls.length, 0); return;}
  assert.equal((await run()).status, "completed"); assert.equal(calls.length, 1); assert.deepEqual(calls[0].options.images, [image]);
  assert.equal(JSON.stringify(adapter.events).includes(image.data), false);
  assert.equal(JSON.stringify(adapter.events).includes("private fixture prompt"), false);
});
