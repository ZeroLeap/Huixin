"use strict";

// Authorized staging/send contract; exact async intake is covered separately by HTTP tests.
// Actual Relay attachment storage and the actual ACP serializer/initialize
// adapter, with memory JSON-RPC transport only. No CLI, auth, model or browser.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("ACP_IMAGE_FIXTURE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("ACP_IMAGE_FIXTURE_NO_EXTERNAL_FETCH"); };
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { engineCapabilities } = require("../lib/engine-capabilities");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const image = () => ({ name: "synthetic-pixel.png", mime: "image/png", data: PNG });
const TRUE = { promptCapabilities: { image: true, embeddedContext: false } };
const FALSE = { promptCapabilities: { image: false } };

function fixture(t, capabilities, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-acp-image-")), project = path.join(root, "project");
  fs.mkdirSync(project);
  const home = path.join(root, "empty-home"), transports = [], adapters = [], unexpected = [];
  const vault = createMemoryVault(); let credentialReads = 0;
  vault.get = async () => { credentialReads++; throw Error("ACP_IMAGE_FIXTURE_NO_CREDENTIAL_READ"); };
  const scanner = { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
    status: () => ({ scanning: false }), readLocalAuthAsync: async () => ({ status: "unknown" }), async close() {} };
  const profiles = new Map(["claude", "grok", "kimi", "antigravity"].map(engine => [engine, structuredClone(capabilities[0] || {})]));
  const rows = ["claude", "grok", "kimi", "antigravity"].map(id => ({ id, name: id, found: true, protocol: "acp", versionText: "synthetic" }));
  const relay = createRelay({ dataDir: path.join(root, "data"), resolveEngines: () => rows, harnessScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, libraryHome: home,
    skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    createCodex() { throw Error("UNEXPECTED_CODEX_ADAPTER"); },
    createGrok(factoryOptions) {
      const index = adapters.length;
      const caps = structuredClone(!factoryOptions.metadataOnly && options.actualCapabilities !== undefined ? options.actualCapabilities : profiles.get(factoryOptions.engineId) || {});
      const requests = [], nativeId = "synthetic-acp-image-" + index;
      const adapter = new GrokAcpAdapter({ ...factoryOptions, fake: true, command: "synthetic-acp-never-executed" });
      const start = adapter.start.bind(adapter);
      adapter.start = async () => {
        await start();
        const write = adapter.client.proc.stdin.write;
        adapter.client.proc.stdin.write = function (line) {
          const result = write.call(this, line), request = JSON.parse(line);
          if (request.id != null && request.method) {
            requests.push(request);
            let response;
            if (request.method === "initialize") response = { protocolVersion: 1, agentCapabilities: caps, authMethods: [] };
            else if (request.method === "session/new") response = { sessionId: nativeId };
            else if (request.method === "session/load") response = {};
            else if (request.method === "session/prompt") response = { stopReason: "end_turn" };
            else { unexpected.push(request.method); response = null; }
            queueMicrotask(() => adapter.client.ingestLine(JSON.stringify(response
              ? { jsonrpc: "2.0", id: request.id, result: response }
              : { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Unexpected synthetic RPC" } })));
          }
          return result;
        };
      };
      adapters.push(adapter); transports.push({ engine: factoryOptions.engineId, metadataOnly: Boolean(factoryOptions.metadataOnly), requests, adapter, capabilities: caps });
      return adapter;
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false, executionMode: "read-only" });
  for (const engine of ["claude", "kimi", "antigravity"]) relay.putConnection(engine, {
    name: "Synthetic " + engine, protocol: "acp", command: "synthetic-" + engine + "-never-executed", enabled: true,
  });
  t.after(async () => {
    await relay.close();
    assert.equal(credentialReads, 0); assert.deepEqual(unexpected, []);
    const absolute = path.resolve(root);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.match(path.basename(absolute), /^mh-acp-image-/);
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const session = (engine = "claude") => relay.createSession({ project, engine, executionMode: "read-only" });
  const prompts = transport => transport.requests.filter(request => request.method === "session/prompt");
  return { relay, session, transports, adapters, prompts, setCapabilities: (engine, value) => profiles.set(engine, structuredClone(value)),
    actual: () => transports.filter(transport => !transport.metadataOnly), metadata: () => transports.filter(transport => transport.metadataOnly) };
}

async function rejectedImage(f, session, file) {
  let error;
  try { await f.relay.send(session.id, "SYNTHETIC_IMAGE_MUST_NOT_REACH_UNSUPPORTED_AGENT", { attachments: [file.id] }); }
  catch (failure) { error = failure; }
  const message = session.messages.filter(item => item.role === "agent").at(-1);
  if (error) {
    assert.equal(error.statusCode, 400); assert.match(error.message, /图片|image/i);
  } else {
    assert.ok(message, "negotiated rejection has an explicit failure outcome");
    assert.equal(message.status, "failed"); assert.equal(message.executionEnded, true);
    assert.match(message.error, /图片|image/i);
  }
  assert.equal(f.relay.files.get(file.id).sessionId, session.id);
  assert.deepEqual(f.relay.files.readBuffer(file.id), Buffer.from(PNG, "base64"));
  assert.ok((session.draftAttachments || []).some(item => item.id === file.id) || session.messages.some(message => (message.attachments || []).some(item => item.id === file.id)), "rejected negotiation keeps an owner-bound reference to the original upload");
  assert.equal(session.busy, false); assert.equal(f.relay.jobs.size, 0);
}

test("ACP image:true negotiates before sending actual staged PNG bytes through the real serializer", async t => {
  for (const engine of ["claude", "grok", "kimi"]) await t.test(engine, async subtest => {
    const f = fixture(subtest, [TRUE]), session = f.session(engine);
    assert.equal(f.adapters.length, 0);
    const file = f.relay.addAttachment(session.id, image());
    assert.equal(file.kind, "image"); assert.equal(f.adapters.length, 0, "upload staging cannot secretly start a CLI handshake");
    await f.relay.send(session.id, "SYNTHETIC_LOOK_AT_PIXEL", { attachments: [file.id] });
    assert.equal(f.actual().length, 1); assert.equal(f.metadata().length, 1);
    const transport = f.actual()[0], prompts = f.prompts(transport);
    assert.equal(transport.requests[0].method, "initialize");
    assert.equal(transport.adapter.initializeResult.agentCapabilities.promptCapabilities.image, true);
    assert.equal(prompts.length, 1);
    const blocks = prompts[0].params.prompt;
    assert.equal(blocks.find(block => block.type === "text").text, "SYNTHETIC_LOOK_AT_PIXEL");
    assert.deepEqual(blocks.filter(block => block.type === "image"), [{ type: "image", data: PNG, mimeType: "image/png" }]);
    assert.deepEqual(Buffer.from(blocks.find(block => block.type === "image").data, "base64"), Buffer.from(PNG, "base64"));
    assert.equal(session.messages.at(-1).status, "completed");
    assert.equal(session.draftAttachments.length, 0);
  });
});

test("ACP false, absent, or standard-false-with-legacy-true negotiation never sends the staged image and keeps the source attachment recoverable", async t => {
  for (const [name, capabilities] of [
    ["false", FALSE], ["absent", {}],
    ["standard false overrides legacy true", { promptCapabilities: { image: false }, prompt: { image: true }, image: true }],
  ]) await t.test(name, async subtest => {
    const f = fixture(subtest, [capabilities]), session = f.session();
    const file = f.relay.addAttachment(session.id, image());
    await rejectedImage(f, session, file);
    assert.equal(f.metadata().length, 1, "send checks the initialized metadata adapter for its exact engine/project binding");
    assert.equal(f.metadata()[0].requests.filter(request => request.method === "initialize").length, 1);
    assert.equal(f.actual().length, 0);
    assert.equal(f.transports.reduce((count, transport) => count + f.prompts(transport).length, 0), 0, "image rejection occurs before session/prompt");
  });
});

test("ACP standard image:false overrides legacy image:true in the published capability", () => {
  const caps = { promptCapabilities: { image: false }, prompt: { image: true }, image: true };
  assert.equal(engineCapabilities("acp", { agentCapabilities: () => caps }, "claude").image, false);
});

test("a second MH conversation and another ACP engine cannot borrow the first adapter's image capability", async t => {
  const f = fixture(t, [TRUE]), first = f.session("claude");
  await f.relay.send(first.id, "SYNTHETIC_TEXT_WARMUP");
  const fileA = f.relay.addAttachment(first.id, image());
  await f.relay.send(first.id, "SYNTHETIC_SUPPORTED_IMAGE", { attachments: [fileA.id] });
  assert.equal(f.prompts(f.actual()[0]).length, 2);
  f.setCapabilities("claude", FALSE);
  const second = f.session("claude"), fileB = f.relay.addAttachment(second.id, image());
  await rejectedImage(f, second, fileB);
  assert.equal(f.actual().length, 1);
  assert.equal(f.prompts(f.metadata().at(-1)).length, 0);
  assert.equal(f.metadata().at(-1).engine, "claude");
  f.setCapabilities("kimi", {});
  const otherEngine = f.session("kimi"), fileC = f.relay.addAttachment(otherEngine.id, image());
  await rejectedImage(f, otherEngine, fileC);
  assert.equal(f.actual().length, 1); assert.equal(f.prompts(f.metadata().at(-1)).length, 0);
  assert.equal(f.metadata().at(-1).engine, "kimi");
  assert.equal(f.prompts(f.actual()[0]).length, 2);
});

test("ACP dispatch refuses images when its actual adapter disagrees with the successful metadata preflight", async t => {
  const f = fixture(t, [TRUE], { actualCapabilities: FALSE }), session = f.session();
  const file = f.relay.addAttachment(session.id, image());
  await rejectedImage(f, session, file);
  assert.equal(f.metadata().length, 1); assert.equal(f.actual().length, 1);
  assert.equal(f.metadata()[0].adapter.agentCapabilities().promptCapabilities.image, true);
  assert.equal(f.actual()[0].adapter.agentCapabilities().promptCapabilities.image, false);
  assert.equal(f.prompts(f.actual()[0]).length, 0, "successful preflight cannot override actual dispatch capability");
});
