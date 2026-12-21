"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) childProcess[name] = () => { throw Error("PI_IMAGE_FIXTURE_NO_REAL_PROCESS:" + name); };
globalThis.fetch = () => { throw Error("PI_IMAGE_FIXTURE_NO_EXTERNAL_FETCH"); };
const {buildPiPrompt} = require("../lib/attachments");
const {modelInput, validatePiImages} = require("../../probes/lib/pi-image-input");
const {createModelSources, createMemoryVault} = require("../lib/model-sources");
const {createRelay} = require("../lib/relay");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const tempOwners = new WeakMap();
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-pi-image-"));
  const closers = []; tempOwners.set(t, closers);
  t.after(async () => {
    for (const close of closers.slice().reverse()) await close();
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-pi-image-")); fs.rmSync(dir, {recursive: true, force: true});
  });
  return dir;
}
const model = {id: "vision-fixture", input: ["text", "image"]};
test("Pi image contract attempts unknown models but rejects explicit text-only, bad format and oversized/count inputs", () => {
  const image = {type: "image", data: png.toString("base64"), mimeType: "image/png"};
  assert.deepEqual(modelInput({id: "unknown"}), ["text", "image"]);
  assert.deepEqual(validatePiImages([image], model), [image]);
  assert.deepEqual(validatePiImages([image], {}), [image]);
  assert.throws(() => validatePiImages([image], {input:["text"]}), {code: "PI_IMAGE_UNSUPPORTED"});
  assert.throws(() => validatePiImages([{...image, mimeType: "image/jpeg"}], model), /格式不一致/);
  assert.throws(() => validatePiImages([{...image, data: "not base64"}], model), /格式无效/);
  assert.throws(() => validatePiImages(Array(9).fill(image), model), /最多 8/);
  assert.throws(() => validatePiImages([{...image, data: Buffer.alloc(4*1024*1024+1).toString("base64")}], model), /大小限制|格式无效/);
});
test("Pi prompt contains actual image content and separate text, without silently dropping images", t => {
  const dir = temp(t), file = path.join(dir, "fixture-image"); fs.writeFileSync(file, png);
  const adapter = {model, capabilities: {image: true}};
  const prompt = buildPiPrompt("look", [{kind: "text", name: "note", text: "context"}, {kind: "image", name: "pixel.png", mime: "image/png", absPath: file}], adapter);
  assert.match(prompt.text, /look/); assert.match(prompt.text, /context/);
  assert.equal(prompt.images.length, 1); assert.equal(prompt.images[0].data, png.toString("base64"));
  assert.throws(() => buildPiPrompt("look", [{kind: "image", mime: "image/png", absPath: file}], {model, capabilities: {image: false}}), /未声明支持图片/);
});
test("explicit image metadata is revision-bound, preserved by old editors, and can be disabled", async t => {
  const manager = createModelSources({dataDir: temp(t), vault: createMemoryVault()}); tempOwners.get(t).push(() => manager.close());
  const body = {name: "Fixture", kind: "openai-compatible", executionTopology: "unknown", api: "openai-completions", baseUrl: "https://example.invalid/v1", models: [model]};
  const first = await manager.upsert(body);
  assert.deepEqual((await manager.getModels(first.id))[0].input, ["text", "image"]);
  const roundTrip = await manager.upsert({...body, id: first.id, expectedRevision: first.revision, models: [{id: model.id}]});
  assert.equal(roundTrip.revision, first.revision);
  const disabled = await manager.upsert({...body, id: first.id, expectedRevision: first.revision, models: [{id: model.id, input: ["text"]}]});
  assert.equal(disabled.revision, first.revision + 1); assert.deepEqual(disabled.models[0].input, ["text"]);
  await assert.rejects(manager.upsert({...body, id: first.id, expectedRevision: first.revision}), {statusCode: 409});
  await assert.rejects(manager.upsert({...body, models: [{id: "bad", input: ["text", "video"]}]}), /invalid_model_source_input/);
});
test("isolated relay sends Pi images once and rejects unsupported or foreign attachments before dispatch", async t => {
  const dir = temp(t), calls = []; let creates = 0;
  const home = path.join(dir, "empty-home"), vault = createMemoryVault();
  vault.get = async () => { throw Error("PI_IMAGE_FIXTURE_NO_CREDENTIAL_READ"); };
  const source = {id: "fixture", revision: 1, api: "openai-completions", models: [model], baseUrl: "https://example.invalid/v1"};
  const relay = createRelay({dataDir: dir, artifactTimer: false, schedules: {timer: false}, projectMenu: {timer: false},
    resolveEngines: () => [], libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    harnessScanner: {peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({scanning: false}), readLocalAuthAsync: async () => ({status: "unknown"}), async close() {}},
    nativeHistory: {home, roots: {codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: []}},
    managedBrowserOptions: {profileRoot: path.join(dir, "browser-profile")}, git: {run: async () => ({ok: false, stderr: "synthetic"})},
    createCodex() {throw Error("PI_IMAGE_FIXTURE_UNEXPECTED_CODEX");},
    modelSources: {get: () => source, resolve: async () => ({...source, apiKey: "synthetic"})}, createPi: () => {
    creates++;
    return {capabilities: {image: true}, model, async start() {}, async initialize() {}, async sessionNew() {return {sessionId: "pi-fixture"};}, async setEffort() {}, async sessionPrompt(input) {calls.push(input); return {status: "completed", text: "done"};}, async close() {}};
  }});
  tempOwners.get(t).push(() => relay.close()); relay.store.state.settings.autoCollectArtifacts = false;
  const session = relay.createSession({project: path.join(dir, "project"), engine: "pi", model: model.id, sourceConnectionId: source.id});
  const file = relay.addAttachment(session.id, {name: "pixel.png", mime: "image/png", data: png.toString("base64")});
  await relay.send(session.id, "look", {attachments: [file.id]});
  assert.equal(calls.length, 1); assert.equal(calls[0].images[0].data, png.toString("base64"));
  const other = relay.createSession({project: session.project, engine: "pi", model: model.id, sourceConnectionId: source.id});
  await assert.rejects(relay.send(other.id, "foreign", {attachments: [file.id]}), /附件无效/);
  source.models = [{id: model.id, input: ["text"]}];
  const unknown = relay.createSession({project: session.project, engine: "pi", model: model.id, sourceConnectionId: source.id});
  const unknownFile = relay.addAttachment(unknown.id, {name: "pixel.png", mime: "image/png", data: png.toString("base64")});
  await assert.rejects(relay.send(unknown.id, "unknown", {attachments: [unknownFile.id]}), /仅文字/);
  assert.equal(calls.length, 1); assert.equal(creates, 1);
});
