"use strict";

// Independent offline review: no executable, provider, credential or daily data.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const cp = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) cp[name] = () => { throw Error("IMAGE_REVIEW_PROCESS_FORBIDDEN"); };
globalThis.fetch = () => { throw Error("IMAGE_REVIEW_NETWORK_FORBIDDEN"); };
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { createEngineRegistry } = require("../lib/engines");
const { validateImageFiles, buildGrokPrompt } = require("../lib/attachments");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
function deferred() { let resolve; return { promise: new Promise(r => { resolve = r; }), resolve: value => resolve(value) }; }
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-image-review-")), home = path.join(root, "empty-home"), project = path.join(root, "project");
  fs.mkdirSync(home); fs.mkdirSync(project);
  const scanner = { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), readLocalAuthAsync: async () => { throw Error("AUTH_FORBIDDEN"); }, async close() {} };
  const vault = createMemoryVault(); vault.get = async () => { throw Error("CREDENTIAL_FORBIDDEN"); };
  let prompts = 0, sessionCreates = 0;
  const promptCalls = [];
  const relay = createRelay({ dataDir: path.join(root, "data"), resolveEngines: () => [], harnessScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } }, git: { run: async () => ({ ok: false }) },
    createCodex: () => ({ async start() {}, async initialize() {}, async threadStart() { sessionCreates++; return { thread: { id: "review-synthetic-codex" } }; }, async runTurn(p) { prompts++; promptCalls.push(p); return { status: "completed", completed: { status: "completed" }, text: "synthetic", turnId: "review-synthetic-codex-turn" }; }, async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; } }),
    createGrok: () => ({ ...(options.nativeAgy ? { antigravityTransport: "native-acp" } : {}), initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } }, async start() {}, async initialize() { options.onInitialize?.(); }, async sessionNew() { sessionCreates++; return { sessionId: "review-synthetic-native" }; }, async sessionPrompt(p) { prompts++; promptCalls.push(p); return { stopReason: "end_turn", text: "synthetic" }; }, async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; } }),
  });
  relay.patchSettings({ autoCollectArtifacts: false, executionMode: "read-only" });
  relay.registry.imageCapabilities = async () => ({ image: true });
  const engine = options.codex ? "codex" : options.nativeAgy ? "antigravity" : "grok";
  if (options.nativeAgy) relay.putConnection(engine, { name: "synthetic native AGy", protocol: "acp", command: "synthetic-never-run", enabled: true });
  const session = relay.createSession({ engine, project, executionMode: options.mode || "read-only" });
  function upload(owner = session, data = PNG) { return relay.addAttachment(owner.id, { name: "synthetic.png", mime: "image/png", data }); }
  t.after(async () => { await relay.close(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-image-review-/); fs.rmSync(root, { recursive: true, force: true }); });
  return { relay, session, upload, project, prompts: () => prompts, promptCalls, sessionCreates: () => sessionCreates };
}
test("image intake rejects a changed connection after the exact capability await", { timeout: 10000 }, async t => {
  const f = fixture(t), file = f.upload(), gate = deferred(); let entered = false;
  f.relay.registry.imageCapabilities = async () => { entered = true; await gate.promise; return { image: true }; };
  const pending = f.relay.prepareImageInput(f.session.id, { text: "synthetic", attachments: [file.id] });
  assert.equal(entered, true); f.relay.store.state.connections.grok.args = ["synthetic-new-binding"]; gate.resolve();
  await assert.rejects(pending, { statusCode: 409 });
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0); assert.equal(f.prompts(), 0); assert.equal(f.session.draftAttachments[0].id, file.id);
});
test("image intake rejects cancelled, foreign and invalid bytes without accepting or sending", { timeout: 10000 }, async t => {
  const f = fixture(t), file = f.upload(), controller = new AbortController(); controller.abort();
  await assert.rejects(f.relay.prepareImageInput(f.session.id, { text: "synthetic", attachments: [file.id] }, { signal: controller.signal }), { statusCode: 409 });
  const other = f.relay.createSession({ engine: "grok", project: f.project, executionMode: "read-only" });
  await assert.rejects(f.relay.prepareImageInput(other.id, { text: "synthetic", references: [file.id] }), /归属/);
  fs.writeFileSync(f.relay.files.absPath(file.id), Buffer.from("synthetic invalid image"));
  await assert.rejects(f.relay.prepareImageInput(f.session.id, { text: "synthetic", attachments: [file.id] }), /格式|图片/);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0); assert.equal(f.prompts(), 0);
});
test("ACP image enqueue requires trusted intake even when clearDraft is false", { timeout: 10000 }, async t => {
  const f = fixture(t), file = f.upload();
  assert.throws(() => f.relay.enqueueTask({ sessionId: f.session.id, text: "synthetic", attachments: [file.id], keepDraft: true, clearDraft: false }), /图片.*核对|核对.*图片/);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 0); assert.equal(f.prompts(), 0);
});
test("a JSON or same-description Symbol cannot forge the image intake proof", { timeout: 10000 }, async t => {
  const f = fixture(t), file = f.upload(), body = { text: "synthetic", attachments: [file.id] };
  const prepared = await f.relay.prepareImageInput(f.session.id, body);
  f.relay.assertImageInputIntake(f.session.id, prepared);
  const forged = { ...body, "trusted-image-input": { sessionId: f.session.id }, [Symbol("trusted-image-input")]: { sessionId: f.session.id } };
  assert.throws(() => f.relay.assertImageInputIntake(f.session.id, forged), /核对/);
  assert.throws(() => f.relay.assertImageInputIntake(f.session.id, JSON.parse(JSON.stringify(prepared))), /核对/);
  fs.writeFileSync(f.relay.files.absPath(file.id), Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from([1])]));
  assert.throws(() => f.relay.assertImageInputIntake(f.session.id, prepared), /核对|版本已改变/);
});
test("an already accepted request reuses its receipt without another capability handshake", { timeout: 10000 }, async t => {
  const f = fixture(t), file = f.upload(); let calls = 0;
  f.relay.registry.imageCapabilities = async () => { calls++; throw Error("MUST_REUSE_PRIOR_RECEIPT"); };
  const body = { clientRequestId: "synthetic-prior-image", text: "synthetic", attachments: [file.id] };
  const prior = { id: "synthetic-prior-task", sessionId: f.session.id, input: { ...body }, status: "completed" };
  f.relay.store.state.tasks[prior.id] = prior;
  assert.equal(await f.relay.prepareImageInput(f.session.id, body), body);
  const receipt = f.relay.enqueueTask({ ...body, sessionId: f.session.id, clearDraft: true });
  assert.equal(receipt.id, prior.id); assert.equal(calls, 0); assert.equal(Object.keys(f.relay.store.state.tasks).length, 1);
});
test("image preflight rejects a missing close receipt and keeps cleanup retryable", { timeout: 10000 }, async () => {
  let closed = 0;
  const registry = createEngineRegistry({ getConnections: () => ({ grok: { id: "grok", protocol: "acp", enabled: true, command: "synthetic-never-run" } }), resolveEngines: () => [],
    createGrok: () => ({ initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } }, agentCapabilities() { return this.initializeResult.agentCapabilities; }, async start() {}, async initialize() {}, async close() { closed++; } }),
  });
  await assert.rejects(registry.imageCapabilities("grok", { project: os.tmpdir() }), { code: "MODEL_DISCOVERY_CLEANUP_FAILED" });
  assert.equal(closed, 1);
  await assert.rejects(registry.imageCapabilities("grok", { project: os.tmpdir() }), { code: "MODEL_DISCOVERY_CLEANUP_REQUIRED" });
});
test("image preflight cannot treat an empty or explicitly unverified close receipt as verified", { timeout: 10000 }, async () => {
  for (const receipt of [{}, { exited: true, processExitConfirmed: true, cleanupVerified: false }]) {
    const registry = createEngineRegistry({ getConnections: () => ({ grok: { id: "grok", protocol: "acp", enabled: true, command: "synthetic-never-run" } }), resolveEngines: () => [],
      createGrok: () => ({ initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } }, agentCapabilities() { return this.initializeResult.agentCapabilities; }, async start() {}, async initialize() {}, async close() { return receipt; } }),
    });
    await assert.rejects(registry.imageCapabilities("grok", { project: os.tmpdir() }), { code: "MODEL_DISCOVERY_CLEANUP_FAILED" });
  }
});
test("final merged ACP history image quota preserves current image and trims oldest history within 8-image cap; >8 current images still fail before prompt", { timeout: 10000 }, async t => {
  const f = fixture(t), historical = [];
  for (let i = 0; i < 8; i++) historical.push(f.relay.files.add({ sessionId: f.session.id, name: `synthetic-history-${i + 1}.png`, mime: "image/png", data: PNG, currentIds: [] }));
  f.session.messages.push({ id: "review-prior-user", role: "user", text: "synthetic old images", attachments: historical, createdAt: new Date().toISOString() });
  const file = f.upload();
  await f.relay.send(f.session.id, "synthetic current", { attachments: [file.id] });
  assert.equal(f.prompts(), 1, "current explicit image succeeds while trimming oldest historical image to stay within 8");
  const message = f.session.messages.filter(m => m.role === "agent").at(-1);
  assert.equal(message.status, "completed");
  assert.deepEqual(message.contextTransfer?.omittedImages?.map(x => x.name), ["synthetic-history-1.png"]);
  const tooManyCurrent = Array.from({ length: 9 }, (_, i) => f.relay.files.add({ sessionId: f.session.id, name: `cur-${i + 1}.png`, mime: "image/png", data: PNG, currentIds: [] }).id);
  await assert.rejects(f.relay.send(f.session.id, "nine current images", { attachments: tooManyCurrent }), /一次最多 8 个图片附件/);
  assert.equal(f.prompts(), 1, "exceeding 8 current-turn images is still rejected before native prompt");
});
test("native AGy preflight cannot silently upgrade a restricted request to full access", { timeout: 10000 }, async t => {
  const f = fixture(t, { nativeAgy: true }), file = f.upload();
  f.relay.registry.imageCapabilities = async () => ({ image: true, executionModes: ["full"] });
  await assert.rejects(f.relay.prepareImageInput(f.session.id, { text: "synthetic", attachments: [file.id] }), { code: "IMAGE_EXECUTION_MODE_UNSUPPORTED" });
  assert.equal(f.session.executionMode, "project"); assert.equal(f.sessionCreates(), 0); assert.equal(f.prompts(), 0); assert.equal(f.session.draftAttachments[0].id, file.id);
});
test("actual native AGy independently rejects unverified restrictions before session creation", { timeout: 10000 }, async t => {
  const f = fixture(t, { nativeAgy: true });
  // No image preflight can substitute for the actual initialized runtime guard.
  await f.relay.send(f.session.id, "synthetic text-only restricted control");
  assert.equal(f.sessionCreates(), 0); assert.equal(f.prompts(), 0);
  const message = f.session.messages.filter(m => m.role === "agent").at(-1);
  assert.equal(message.status, "failed"); assert.equal(message.executionEnded, true); assert.match(message.error, /限制|完全访问/);
});
test("explicit full native AGy remains usable without claiming a restriction guarantee", { timeout: 10000 }, async t => {
  const f = fixture(t, { nativeAgy: true, mode: "full" }), file = f.upload();
  f.relay.registry.imageCapabilities = async () => ({ image: true, executionModes: ["full"] });
  await f.relay.send(f.session.id, "synthetic explicit full image", { attachments: [file.id] });
  assert.equal(f.sessionCreates(), 1); assert.equal(f.prompts(), 1);
  const caps = f.relay.engineCapabilities("antigravity");
  assert.equal(caps.restrictionGuarantee, "none"); assert.deepEqual(caps.executionModes, ["full"]);
});
test("handoff includes an explicitly referenced image from the accepted source task", { timeout: 10000 }, async t => {
  const f = fixture(t), file = f.upload();
  const user = { id: "review-reference-user", role: "user", text: "synthetic referenced image", attachments: [file] };
  const source = { id: "review-reference-reply", role: "agent", engine: "grok", status: "completed", text: "synthetic result", taskId: "review-reference-task" };
  f.session.messages.push(user, source);
  f.relay.store.state.tasks[source.taskId] = { id: source.taskId, sessionId: f.session.id, status: "completed", responseMessageId: source.id,
    input: { engine: "grok", attachments: [], references: [file.id] } };
  const preview = f.relay.previewHandoff(f.session.id, { sourceMessageId: source.id, toEngine: "codex" });
  assert.deepEqual(preview.imageAttachmentIds, [file.id], "an image sent through references must not disappear from the handoff");
});
test("Codex final merged image quota preserves current image within 8-image budget and rejects >8 current images before turn/start", { timeout: 10000 }, async t => {
  const f = fixture(t, { codex: true }), historical = [];
  for (let i = 0; i < 8; i++) historical.push(f.relay.files.add({ sessionId: f.session.id, name: `synthetic-codex-history-${i + 1}.png`, mime: "image/png", data: PNG, currentIds: [] }));
  f.session.messages.push({ id: "review-codex-prior-user", role: "user", text: "synthetic old images", attachments: historical, createdAt: new Date().toISOString() });
  const file = f.upload(); await f.relay.send(f.session.id, "synthetic current", { attachments: [file.id] });
  assert.equal(f.prompts(), 1, "merged historical and current images trim oldest history to keep request budget <= 8");
  const message = f.session.messages.filter(m => m.role === "agent").at(-1);
  assert.equal(message.status, "completed");
  assert.deepEqual(message.contextTransfer?.omittedImages?.map(x => x.name), ["synthetic-codex-history-1.png"]);
  const tooManyCurrent = Array.from({ length: 9 }, (_, i) => f.relay.files.add({ sessionId: f.session.id, name: `codex-cur-${i + 1}.png`, mime: "image/png", data: PNG, currentIds: [] }).id);
  await assert.rejects(f.relay.send(f.session.id, "nine current codex images", { attachments: tooManyCurrent }), /一次最多 8 个图片附件/);
  assert.equal(f.prompts(), 1, "exceeding 8 current-turn images is still rejected before turn/start");
});
test("oversized image counts are rejected before filesystem reads or base64 allocation", () => {
  const files = Array.from({ length: 9 }, (_, index) => ({ kind: "image", mime: "image/png", absPath: path.join(os.tmpdir(), "synthetic-image-review-must-not-read", String(index)) }));
  assert.throws(() => validateImageFiles(files), /最多.*8|8.*图片|数量/);
  const adapter = { initializeResult: { agentCapabilities: { promptCapabilities: { image: true } } } };
  assert.throws(() => buildGrokPrompt("synthetic", files, adapter), /最多.*8|8.*图片|数量/);
});
test("a queued image cannot be replaced by different valid bytes after durable acceptance", { timeout: 10000 }, async t => {
  const f = fixture(t), file = f.upload();
  const input = await f.relay.prepareImageInput(f.session.id, { sessionId: f.session.id, text: "synthetic frozen image", attachments: [file.id], keepDraft: true });
  const task = f.relay.enqueueTask(input);
  // Scheduler kicks in a microtask; replacement occurs synchronously after
  // acceptance, before any runtime can serialize this input.
  fs.writeFileSync(f.relay.files.absPath(file.id), Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from([1])]));
  for (let i = 0; i < 300; i++) {
    if (["completed", "failed", "interrupted", "paused"].includes(f.relay.getTask(task.id).status)) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(f.prompts(), 0, "actual execution must compare accepted image identity rather than merely revalidate its format");
  assert.ok(["failed", "paused"].includes(f.relay.getTask(task.id).status));
  if (f.relay.getTask(task.id).status === "failed") assert.equal(f.relay.getTask(task.id).executionEnded, true, "a rejected image before any prompt is definitively not running");
});
test("client imageEvidence cannot replace the image identity captured by trusted enqueue", { timeout: 10000 }, async t => {
  const f = fixture(t), file = f.upload(), trusted = f.relay.files.readImageForTransfer(file.id, f.session.id);
  const forged = { version: 1, images: [{ id: file.id, sha256: "b".repeat(64), ownerSessionId: "foreign" }] };
  const input = await f.relay.prepareImageInput(f.session.id, { sessionId: f.session.id, text: "synthetic", attachments: [file.id], imageEvidence: forged });
  const task = f.relay.enqueueTask({ ...input, imageEvidence: forged });
  const evidence = JSON.stringify(f.relay.getTask(task.id).input.imageEvidence);
  assert.equal(typeof evidence, "string", "accepted tasks retain trusted image version evidence");
  assert.ok(evidence.includes(trusted.sha256)); assert.equal(evidence.includes("b".repeat(64)), false); assert.equal(evidence.includes("foreign"), false);
});
test("legacy queued image evidence is rechecked after asynchronous native initialization", { timeout: 10000 }, async t => {
  let f, file;
  f = fixture(t, { onInitialize() { fs.writeFileSync(f.relay.files.absPath(file.id), Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from([1])])); } });
  file = f.upload(); delete f.relay.files.get(file.id).sha256; // Old attachment index contract.
  const input = await f.relay.prepareImageInput(f.session.id, { sessionId: f.session.id, text: "synthetic legacy image", attachments: [file.id] });
  const task = f.relay.enqueueTask(input);
  for (let i = 0; i < 300; i++) {
    if (["completed", "failed", "interrupted", "paused"].includes(f.relay.getTask(task.id).status)) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(f.prompts(), 0, "persistent task evidence must protect legacy uploads across adapter awaits too");
  assert.equal(f.relay.getTask(task.id).status, "failed"); assert.equal(f.relay.getTask(task.id).executionEnded, true);
});
test("direct legacy uploads keep their original image identity across native initialization", { timeout: 10000 }, async t => {
  let f, file;
  f = fixture(t, { onInitialize() { fs.writeFileSync(f.relay.files.absPath(file.id), Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from([1])])); } });
  file = f.upload(); delete f.relay.files.get(file.id).sha256;
  await f.relay.send(f.session.id, "synthetic direct legacy image", { attachments: [file.id] });
  assert.equal(f.prompts(), 0);
  const message = f.session.messages.filter(m => m.role === "agent").at(-1);
  assert.equal(message.status, "failed"); assert.equal(message.executionEnded, true); assert.equal(f.session.busy, false);
});

test("team space allows full-access native AGy, accepts ACP images with member brief once, and strips brief from title", { timeout: 10000 }, async t => {
  const f = fixture(t, { nativeAgy: true, mode: "full" });
  // Simulate an active native-ACP AGy runtime so engineCapabilities reports restrictionGuarantee:"none", executionModes:["full"].
  f.relay.runtimes.set("synthetic-agy-runtime", { engine: "antigravity", adapter: { antigravityTransport: "native-acp" } });
  const caps = f.relay.engineCapabilities("antigravity");
  assert.equal(caps.restrictionGuarantee, "none");
  assert.deepEqual(caps.executionModes, ["full"]);
  // Restricted mode on native-ACP AGy in a team space must still be rejected.
  assert.throws(() => f.relay.createSpace({
    name: "RestrictedAGy", folders: [f.project], mode: "mention",
    members: [{ id: "m_agyres1", name: "AGy", engine: "antigravity", executionMode: "project", brief: "MEMBER_BRIEF" }],
  }), /完全访问/);
  // Explicit full access on native-ACP AGy in a team space must be allowed.
  const { space } = f.relay.createSpace({
    name: "FullAGyTeam", folders: [f.project], mode: "mention",
    members: [{ id: "m_agyfull1", name: "AGy", engine: "antigravity", executionMode: "full", brief: "MEMBER_BRIEF_LINE1\nMEMBER_BRIEF_LINE2" }],
  });
  const teamSession = f.relay.createSession({ engine: "antigravity", project: f.project, spaceId: space.id, memberId: "m_agyfull1", executionMode: "full" });
  const file = f.upload(teamSession);
  f.relay.registry.imageCapabilities = async () => ({ image: true, executionModes: ["full"] });
  const prepared = await f.relay.prepareImageInput(teamSession.id, {
    sessionId: teamSession.id, text: "为什么首字这么慢", attachments: [file.id], memberId: "m_agyfull1",
  });
  const task = f.relay.enqueueTask(prepared);
  assert.equal(task.input.text, "为什么首字这么慢", "antigravity stores clean user text and carries member brief in spaceBrief");
  assert.equal(task.input.spaceBrief, "MEMBER_BRIEF_LINE1\nMEMBER_BRIEF_LINE2", "brief must be carried separately in spaceBrief, not rejected with 409");
  for (let i = 0; i < 300; i++) {
    if (["completed", "failed", "interrupted", "paused"].includes(f.relay.getTask(task.id).status)) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(f.relay.getTask(task.id).status, "completed");
  assert.equal(f.relay.getSession(teamSession.id).title, "为什么首字这么慢", "session title must strip member brief");
  assert.equal(f.prompts(), 1);
  assert.equal(f.promptCalls[0].text, "【成员职责】\nMEMBER_BRIEF_LINE1\nMEMBER_BRIEF_LINE2\n\n为什么首字这么慢", "wire prompt must prepend member brief exactly once");
  // Resending text that already starts with the brief must not double-prepend it.
  const deduped = await f.relay.prepareImageInput(teamSession.id, {
    sessionId: teamSession.id, text: "MEMBER_BRIEF_LINE1\nMEMBER_BRIEF_LINE2\n\n第二条消息", attachments: [file.id], memberId: "m_agyfull1",
  });
  const task2 = f.relay.enqueueTask(deduped);
  assert.equal(task2.input.text, "MEMBER_BRIEF_LINE1\nMEMBER_BRIEF_LINE2\n\n第二条消息");
  assert.equal(task2.input.spaceBrief, undefined, "already-delivered brief must not be queued a second time");
  for (let i = 0; i < 300; i++) {
    if (["completed", "failed", "interrupted", "paused"].includes(f.relay.getTask(task2.id).status)) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(f.relay.getTask(task2.id).status, "completed");
  assert.equal(f.promptCalls[1].text, "MEMBER_BRIEF_LINE1\nMEMBER_BRIEF_LINE2\n\n第二条消息");
});
