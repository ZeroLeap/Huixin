"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildGrokPrompt, grokAllowsImage } = require("../lib/attachments");
const { createRelay } = require("../lib/relay");

const adapterWith = (caps) => ({ initializeResult: { agentCapabilities: caps } });
const file = { kind: "text", name: "需求.md", absPath: path.resolve("fixture-note.md"), mime: "text/markdown", text: "第一行\nsecond line\n" };

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-acp-content-"));
  t.after(() => {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(dir));
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.match(path.basename(dir), /^mh-acp-content-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("ACP standard embeddedContext false preserves full text for text-only harnesses", () => {
  const blocks = buildGrokPrompt("分析", [file], adapterWith({ promptCapabilities: { embeddedContext: false } }));
  assert.ok(blocks.every((block) => block.type === "text"));
  assert.equal(blocks[0].text, "分析");
  assert.equal(blocks[1].text, "附件 需求.md");
  assert.equal(blocks[2].text, file.text);
});

test("ACP absent capabilities and null adapter never imply embedded resource support", () => {
  for (const adapter of [adapterWith({}), {}, null, undefined]) {
    const blocks = buildGrokPrompt("", [file], adapter);
    assert.deepEqual(blocks.map((block) => block.type), ["text", "text"]);
    assert.equal(blocks[1].text, file.text);
  }
});

test("ACP advertised embeddedContext retains the attachment URI, MIME and exact contents", () => {
  const blocks = buildGrokPrompt("", [file], adapterWith({ promptCapabilities: { embeddedContext: true } }));
  assert.equal(blocks[1].type, "resource");
  assert.equal(blocks[1].resource.text, file.text);
  assert.equal(blocks[1].resource.mimeType, file.mime);
  assert.match(blocks[1].resource.uri, /^file:/);
});

test("ACP standard explicit false overrides legacy true; legacy aliases remain compatible", () => {
  const standard = adapterWith({ embeddedContext: true, image: true, promptCapabilities: { embeddedContext: false, image: false } });
  assert.equal(grokAllowsImage(standard), false);
  assert.equal(buildGrokPrompt("", [file], standard)[1].type, "text");
  for (const caps of [{ embeddedContext: true, image: true }, { prompt: { embeddedContext: true, image: true } }]) {
    assert.equal(grokAllowsImage(adapterWith(caps)), true);
    assert.equal(buildGrokPrompt("", [file], adapterWith(caps))[1].type, "resource");
  }
});

test("legacy two-argument text helper contract remains a resource", () => {
  assert.equal(buildGrokPrompt("", [file])[1].type, "resource");
});

test("ACP standard image blocks carry real bytes instead of an empty text resource", (t) => {
  const dir = temporary(t);
  const absPath = path.join(dir, "image.png");
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  fs.writeFileSync(absPath, bytes);
  const blocks = buildGrokPrompt("图片", [{ kind: "image", name: "image.png", absPath, mime: "image/png" }], adapterWith({ promptCapabilities: { image: true } }));
  assert.deepEqual(blocks[2], { type: "image", data: bytes.toString("base64"), mimeType: "image/png" });
  assert.equal(blocks.some((block) => block.type === "resource"), false);
});

test("unsupported ACP images fail before reading a file", () => {
  for (const adapter of [adapterWith({}), adapterWith({ promptCapabilities: { image: false } })]) {
    assert.throws(() => buildGrokPrompt("", [{ kind: "image", absPath: "missing-image.png", mime: "image/png" }], adapter), { statusCode: 400 });
  }
});

test("Relay sends text attachments to a generic ACP text-only harness without dropping bytes", async (t) => {
  const dir = temporary(t);
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const prompts = [];
  const relay = createRelay({
    dataDir: path.join(dir, "state"), resolveEngines: () => [],
    harnessScanner: {
      scanHarnessesAsync: async () => [], peek: () => [], status: () => ({ scanning: false }),
      subscribe: () => () => {}, close: async () => {},
    },
    schedules: { timer: false }, artifactTimer: false,
    createCodex: () => { throw new Error("Codex must not be started in ACP test"); },
    createGrok: () => ({
      initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: { image: false, embeddedContext: false } } },
      agentCapabilities() { return this.initializeResult.agentCapabilities; },
      async start() {}, async initialize() {}, async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; }, pickAuthMethod() { return null; },
      async sessionNew() { return { sessionId: "fixture-acp-session" }; },
      async sessionPrompt(params) { prompts.push(params); return { stopReason: "end_turn", text: "已收到" }; },
    }),
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.putConnection("text-only", { name: "Fixture ACP", protocol: "acp", command: "fixture-no-spawn", enabled: true });
  try {
    const session = relay.createSession({ project, engine: "text-only" });
    const attachment = relay.addAttachment(session.id, { name: file.name, mime: file.mime, data: Buffer.from(file.text).toString("base64") });
    await relay.send(session.id, "阅读附件", { attachments: [attachment.id] });
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].prompt.every((block) => block.type === "text"));
    assert.ok(prompts[0].prompt.some((block) => block.text === file.text));
    assert.equal(session.messages.at(-1).status, "completed");
    // ACP image staging succeeds without spawning; negotiation rejects unsupported image before session/prompt.
    const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
    const stagedImg = relay.addAttachment(session.id, { name: "image.png", mime: "image/png", data: PNG_1X1 });
    assert.equal(stagedImg.kind, "image");
    await assert.rejects(
      () => relay.send(session.id, "检查图片", { attachments: [stagedImg.id] }),
      (err) => err.statusCode === 400 && /图片|image/i.test(err.message),
    );
    assert.equal(prompts.length, 1, "unsupported ACP image must never reach session/prompt");
  } finally {
    await relay.close();
  }
});

test("the capability the page reads reflects advertised ACP image support and sends real image blocks", async (t) => {
  const dir = temporary(t);
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const prompts = [];
  const relay = createRelay({
    dataDir: path.join(dir, "state"), resolveEngines: () => [],
    harnessScanner: {
      scanHarnessesAsync: async () => [], peek: () => [], status: () => ({ scanning: false }),
      subscribe: () => () => {}, close: async () => {},
    },
    schedules: { timer: false }, artifactTimer: false,
    createCodex: () => { throw new Error("Codex must not be started in ACP test"); },
    createGrok: () => ({
      initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: { image: true, embeddedContext: true } } },
      agentCapabilities() { return this.initializeResult.agentCapabilities; },
      async start() {}, async initialize() {}, async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; }, pickAuthMethod() { return null; },
      async sessionNew() { return { sessionId: "fixture-acp-vision" }; },
      async sessionPrompt(params) { prompts.push(params); return { stopReason: "end_turn", text: "已收到" }; },
    }),
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.putConnection("vision-acp", { name: "Fixture ACP", protocol: "acp", command: "fixture-no-spawn", enabled: true });
  try {
    const session = relay.createSession({ project, engine: "vision-acp" });
    await relay.send(session.id, "你好");
    assert.equal(relay.runtimes.size, 1, "the adapter that advertises image input is live");
    const capabilities = relay.snapshot().connections["vision-acp"].capabilities;
    assert.equal(capabilities.image, true);
    assert.equal(capabilities.imageUpload, true);
    assert.equal(capabilities.imageRequiresNegotiation, true);
    const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
    const img = relay.addAttachment(session.id, { name: "image.png", mime: "image/png", data: PNG_1X1 });
    await relay.send(session.id, "看图", { attachments: [img.id] });
    assert.equal(prompts.length, 2);
    assert.deepEqual(prompts[1].prompt.filter((b) => b.type === "image"), [{ type: "image", data: PNG_1X1, mimeType: "image/png" }]);
  } finally {
    await relay.close();
  }
});
