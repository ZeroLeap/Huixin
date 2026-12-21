"use strict";

// Pinned SDK, actual attachment store/Relay/managed scheduler and injected
// provider SSE only. Temporary synthetic PNGs; no native process or real model.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../../app/lib/relay");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const compatible = detectPiRuntime(runtimePath).compatible;
const CURRENT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const OLD = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const delta = (value, finish_reason = null) => ({ id: "managed-image-fixture", choices: [{ index: 0, delta: value, finish_reason }] });
const sse = rows => new Response(rows.map(row => "data: " + JSON.stringify(row) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const answer = content => sse([delta({ content }), delta({}, "stop")]);
const toolCall = args => sse([delta({ tool_calls: [{ index: 0, id: "delegate-with-current-image", type: "function", function: { name: "mh_delegate_tasks", arguments: JSON.stringify(args) } }] }), delta({}, "tool_calls")]);
const images = payload => payload.messages.filter(message => message.role === "user").flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part.type === "image_url").map(part => part.image_url.url) : []);
async function until(check) {
  for (let i = 0; i < 1500; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.ok(check(), "synthetic managed image task did not settle");
}
test("fixed SDK sends current parent image bytes to the owned child, excludes old history and honors opt-out", { skip: !compatible, timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-managed-image-wire-")), project = path.join(root, "project"); await fs.mkdir(project);
  const model = "managed-image-model", source = { id: "managed-image-source", revision: 1, api: "openai-completions", baseUrl: "https://synthetic.invalid/v1",
    models: [{ id: model, input: ["text", "image"], reasoning: { mode: "disabled" } }] };
  const scanners = { peek: () => [], scan: async () => { throw Error("NO_SCANS"); }, subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const payloads = [], adapters = [];
  const relay = createRelay({ dataDir: path.join(root, "data"), resolveEngines: () => [], harnessScanner: scanners, engineScanner: scanners,
    modelSources: { get: id => id === source.id ? source : null, resolve: async () => ({ ...source, apiKey: "synthetic-only-key" }), getModels: async () => source.models, list: async () => [] },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, integrationEnv: {}, skillRoots: [], mcpSources: [], libraryHome: path.join(root, "home"),
    nativeHistory: { home: path.join(root, "home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    createCodex: () => { throw Error("NO_NATIVE_PROCESS"); }, createGrok: () => { throw Error("NO_NATIVE_PROCESS"); },
    createPi: options => {
      const index = adapters.length;
      const adapter = new PiSdkAdapter({ ...options, runtimePath, recoveryTransport: { fetch: async (url, init) => {
        assert.ok(String(url).startsWith("https://synthetic.invalid/"));
        const payload = JSON.parse(init.body), count = payloads.filter(row => row.index === index).length + 1; payloads.push({ index, payload });
        if (index === 0 && count === 1) {
          assert.ok(images(payload).includes("data:image/png;base64," + CURRENT));
          const schema = payload.tools.find(tool => tool.function.name === "mh_delegate_tasks").function.parameters;
          assert.equal(schema.properties.tasks.items.properties.inheritCurrentImages.type, "boolean");
          return toolCall({ tasks: [{ title: "image child", instruction: "Read the current synthetic image input" }, { title: "text child", instruction: "Perform a text-only check", inheritCurrentImages: false }] });
        }
        if (index === 1) {
          assert.deepEqual(images(payload), ["data:image/png;base64," + CURRENT]);
          assert.equal(JSON.stringify(payload).includes(OLD), false);
          return answer("SYNTHETIC_IMAGE_CHILD_RECEIVED_BYTES");
        }
        if (index === 2) { assert.deepEqual(images(payload), []); return answer("SYNTHETIC_EXPLICIT_TEXT_CHILD"); }
        assert.equal(index, 0); assert.equal(count, 2);
        const result = payload.messages.filter(message => message.role === "tool").map(message => message.content).join("\n");
        assert.match(result, /SYNTHETIC_IMAGE_CHILD_RECEIVED_BYTES/); assert.match(result, /SYNTHETIC_EXPLICIT_TEXT_CHILD/);
        return answer("Synthetic image transfer assertions passed.");
      } } }); adapters.push(adapter); return adapter;
    },
  });
  t.after(async () => { await relay.close(); const actual = await fs.realpath(root), temporary = await fs.realpath(os.tmpdir()); assert.equal(path.dirname(actual), temporary); assert.match(path.basename(actual), /^mh-managed-image-wire-/); await fs.rm(actual, { recursive: true, force: true }); });
  relay.patchSettings({ maxConcurrentTasks: 1, maxConcurrentPerEngine: 1, autoCollectArtifacts: false });
  const prepare = relay.prepareImageInput, imagePreflights = [];
  relay.prepareImageInput = async (sessionId, input, options) => {
    if (relay.getSession(sessionId).managedOrigin) { assert.ok(options?.signal instanceof AbortSignal, "managed image metadata uses the live parent tool signal"); imagePreflights.push(options.signal); }
    return prepare(sessionId, input, options);
  };
  const parent = relay.createSession({ engine: "pi", project, executionMode: "read-only", model, sourceConnectionId: source.id, sourceConnectionRevision: source.revision });
  const old = relay.addAttachment(parent.id, { name: "old-history.png", mime: "image/png", data: OLD });
  parent.messages.push({ id: "old-user-image", role: "user", text: "Earlier history image; not explicitly attached now", attachments: [old] }); relay.touchSession(parent); relay.saveNow();
  const current = relay.addAttachment(parent.id, { name: "current-turn.png", mime: "image/png", data: CURRENT });
  const input = await relay.prepareImageInput(parent.id, { sessionId: parent.id, text: "Delegate these current image and text checks.", attachments: [current.id], engine: "pi" });
  const task = relay.enqueueTask(input); await until(() => ["completed", "failed", "interrupted"].includes(relay.getTask(task.id).status));
  assert.equal(relay.getTask(task.id).status, "completed", relay.getTask(task.id).error);
  assert.deepEqual(payloads.map(row => row.index), [0, 1, 2, 0]);
  assert.equal(imagePreflights.length, 1); assert.equal(imagePreflights[0].aborted, false);
  const invocation = Object.values(parent.managedInvocations)[0], first = invocation.children[0], second = invocation.children[1];
  assert.deepEqual(first.imageRequest.sourceAttachmentIds, [current.id]); assert.deepEqual(second.imageRequest.sourceAttachmentIds, []);
  assert.equal(first.imageBindings[0].sourceOwnerSessionId, parent.id); assert.equal(first.imageBindings[0].sourceAttachmentId, current.id);
  assert.equal(first.imageBindings[0].targetOwnerSessionId, first.sessionId); assert.notEqual(first.imageAttachmentIds[0], current.id);
  const copied = relay.files.readImageForTransfer(first.imageAttachmentIds[0], first.sessionId);
  assert.equal(copied.buffer.toString("base64"), CURRENT);
  assert.equal(relay.getSession(first.sessionId).messages.find(message => message.role === "user").attachments[0].id, first.imageAttachmentIds[0]);
  assert.equal(relay.getSession(second.sessionId).messages.find(message => message.role === "user").attachments.length, 0);
});
