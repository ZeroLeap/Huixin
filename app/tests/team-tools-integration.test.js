"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");

function setup(t) {
  const dataDir = tmpDir("team-tools");
  const project = path.join(dataDir, "project");
  fs.mkdirSync(project);
  const relay = createRelay({ dataDir, artifactTimer: false, schedules: { timer: false }, resolveEngines: () => [],
    skillRoots: [], mcpSources: [], integrationEnv: {},
    harnessScanner: { subscribe: () => () => {}, peek: () => null, status: () => ({ scanning: false }), async close() {} },
    createCodex() { throw new Error("This dispatch contract test must not invoke a CLI"); },
  });
  relay.patchSettings({ maxConcurrentTasks: 4, maxConcurrentPerEngine: 4, autoCollectArtifacts: false });
  const session = relay.createSession({ project, engine: "codex" });
  const sent = [];
  relay.resolveIntegrations = (selection) => {
    if ((selection.skillNames || []).includes("missing")) throw Object.assign(new Error("Unknown skill"), { statusCode: 400 });
    return { unsupportedCodexServers: [] };
  };
  relay.send = async (sessionId, text, extra) => {
    sent.push({ sessionId, text, extra });
    const target = relay.getSession(sessionId);
    target.messages.push({ id: `reply-${extra.taskId}`, role: "agent", taskId: extra.taskId, status: "completed", text: "fixture result" });
    return target;
  };
  t.after(() => relay.close());
  return { relay, session, sent, project };
}

async function flush() { for (let i = 0; i < 120; i++) await Promise.resolve(); }
function step(engine, group) { return { engine: engine || "codex", text: "read selected tools and files", executionMode: "read-only", group: group || null }; }

for (const group of [null, "parallel"]) test(`step-specific capabilities reach only their owning ${group || "serial"} member`, async t => {
  const h = setup(t);
  const scopes = [];
  h.relay.resolveIntegrations = (selection, scope) => {
    scopes.push(scope);
    assert.equal(scope.engine, "codex");
    assert.equal(scope.project, h.project);
    assert.deepEqual(selection.skillNames, ["shared-guide"]);
    return { unsupportedCodexServers: [] };
  };
  const wf = h.relay.createWorkflow({ sessionId: h.session.id, skillNames: ["legacy-default"], autoStart: true,
    steps: [{ ...step("codex", group), requirements: { skillNames: ["shared-guide"] } },
      { ...step("grok", group), requirements: {} }] });
  await flush();
  assert.equal(h.relay.getWorkflow(wf.id).status, "completed");
  assert.ok(scopes.length >= 2);
  assert.deepEqual(h.sent.find(turn => turn.extra.engine === "grok").extra.skillNames, []);
  if (!group) assert.match(h.sent[1].text, /来源能力记录.*shared-guide/s);
});

test("failed target recheck pauses at that step and resume does not replay its completed predecessor", async t => {
  const h = setup(t);
  let available = true;
  h.relay.resolveIntegrations = () => {
    if (!available) throw Object.assign(Error("guide changed"), { statusCode: 409 });
    return {};
  };
  const send = h.relay.send;
  h.relay.send = async (...args) => {
    if (args[2].engine === "codex") available = false;
    return send(...args);
  };
  const created = h.relay.createWorkflow({ sessionId: h.session.id, autoStart: true,
    steps: [step("codex"), { ...step("grok"), requirements: { skillNames: ["guide"] } }] });
  await flush();
  const paused = h.relay.getWorkflow(created.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.currentStep, 1);
  assert.match(paused.error, /步骤 2.*guide changed/);
  assert.equal(h.sent.length, 1);
  h.relay.patchWorkflowStep(created.id, 1, { requirements: {} });
  h.relay.resumeWorkflow(created.id, {});
  await flush();
  assert.equal(h.relay.getWorkflow(created.id).status, "completed");
  assert.deepEqual(h.sent.map(turn => turn.extra.engine), ["codex", "grok"]);
});

test("incompatible recipient is rejected at assignment, before any task starts", t => {
  const h = setup(t);
  h.relay.resolveIntegrations = () => ({ unsupportedCodexServers: ["source-only"] });
  assert.throws(() => h.relay.createWorkflow({ sessionId: h.session.id, autoStart: true,
    steps: [step("grok"), { ...step("codex"), requirements: { mcpServerNames: ["source-only"] } }] }), /步骤 2.*source-only/);
  assert.equal(Object.keys(h.relay.store.state.workflows).length, 0);
  assert.equal(h.sent.length, 0);
});

test("explicit start rechecks later requirements after a plan has been idle", t => {
  const h = setup(t);
  const wf = h.relay.createWorkflow({ sessionId: h.session.id,
    steps: [step("codex"), { ...step("grok"), requirements: { skillNames: ["guide"] } }] });
  h.relay.resolveIntegrations = () => { throw Object.assign(Error("guide removed"), {statusCode: 409}); };
  assert.throws(() => h.relay.startWorkflow(wf.id), /步骤 2.*guide removed/);
  assert.equal(h.relay.getWorkflow(wf.id).status, "idle");
  assert.equal(h.sent.length, 0);
});

test("serial team steps preserve selected files, references, skills and MCP through scheduler dispatch", async (t) => {
  const h = setup(t);
  const file = h.relay.addAttachment(h.session.id, { name: "input.txt", data: Buffer.from("file context") });
  fs.writeFileSync(path.join(h.project, "source.txt"), "reference context");
  const reference = h.relay.addReference(h.session.id, { path: "source.txt" });
  const refId = reference.id || reference.attachment.id;
  const wf = h.relay.createWorkflow({ sessionId: h.session.id, attachments: [file.id], references: [refId],
    skillNames: ["selected-skill"], mcpServerNames: ["selected-mcp"], steps: [step(), step("grok")], autoStart: true });
  await flush();
  assert.equal(h.relay.getWorkflow(wf.id).status, "completed");
  assert.equal(h.sent.length, 2);
  for (const { extra } of h.sent) {
    assert.deepEqual(extra.attachments, [file.id]);
    assert.deepEqual(extra.references, [refId]);
    assert.deepEqual(extra.skillNames, ["selected-skill"]);
    assert.deepEqual(extra.mcpServerNames, ["selected-mcp"]);
  }
  assert.equal(h.session.draftAttachments.length, 0);
});

test("parallel children receive distinct owned copies and references, never parent draft IDs", async (t) => {
  const h = setup(t);
  const file = h.relay.addAttachment(h.session.id, { name: "selected.txt", data: Buffer.from("selected contents") });
  const other = h.relay.addAttachment(h.session.id, { name: "unsent.txt", data: Buffer.from("private unsent draft") });
  const wf = h.relay.createWorkflow({ sessionId: h.session.id, references: [{ id: file.id }], skillNames: ["skill"], mcpServerNames: ["mcp"],
    steps: [step("codex", "parallel"), step("grok", "parallel")], autoStart: true });
  await flush();
  assert.equal(h.relay.getWorkflow(wf.id).status, "completed");
  assert.equal(h.sent.length, 2);
  const ids = new Set();
  for (const turn of h.sent) {
    assert.equal(turn.extra.attachments.length, 1);
    const id = turn.extra.attachments[0]; ids.add(id);
    assert.notEqual(id, file.id);
    assert.equal(h.relay.files.get(id).sessionId, turn.sessionId);
    assert.equal(h.relay.files.readText(id), "selected contents");
    assert.deepEqual(turn.extra.references, [id]);
    assert.deepEqual(turn.extra.skillNames, ["skill"]);
    assert.deepEqual(turn.extra.mcpServerNames, ["mcp"]);
  }
  assert.equal(ids.size, 2);
  assert.deepEqual(h.session.draftAttachments.map((item) => item.id), [other.id]);
  h.relay.removeAttachment(h.session.id, file.id);
  assert.ok(h.relay.files.get(file.id), "workflow retains original snapshot for retry and serial stages");
});

test("unsupported images, foreign attachments and invalid integrations reject before creating children", async (t) => {
  const h = setup(t);
  const image = h.relay.addAttachment(h.session.id, { name: "image.png", data: Buffer.from("test image bytes") });
  const create = (extra) => h.relay.createWorkflow({ sessionId: h.session.id, steps: [step("codex", "p"), step("grok", "p")], autoStart: true, ...extra });
  assert.throws(() => create({ attachments: [image.id] }), (err) => err.statusCode === 409 && /图片尚未按各目标连接核对/.test(err.message));
  await assert.rejects(h.relay.prepareWorkflowImageInput({ sessionId: h.session.id, steps: [step()], attachments: [image.id] }),
    (err) => err.statusCode === 400 && /图片/.test(err.message));
  assert.throws(() => create({ references: ["foreign-id"] }), (err) => err.statusCode === 400);
  assert.throws(() => create({ skillNames: ["missing"] }), (err) => err.statusCode === 400);
  assert.equal(Object.keys(h.relay.store.state.workflows).length, 0);
  assert.equal(Object.keys(h.relay.store.state.sessions).length, 1);
  assert.equal(h.session.draftAttachments.length, 1);
  assert.equal(h.sent.length, 0);
});

test("task retries retain skill and MCP selections", async (t) => {
  const h = setup(t);
  h.relay.send = async () => { throw new Error("fixture model failure"); };
  const task = h.relay.enqueueTask({ sessionId: h.session.id, text: "retry", skillNames: ["skill"], mcpServerNames: ["mcp"] });
  await flush();
  h.session.nativeIds.codex = "synthetic-exact-failed-session";
  h.relay.store.state.tasks[task.id].nativeId = h.session.nativeIds.codex;
  h.relay.store.state.tasks[task.id].executionEnded = true;
  const resumed = h.relay.resumeTask(task.id, {});
  assert.deepEqual(resumed.input.skillNames, ["skill"]);
  assert.deepEqual(resumed.input.mcpServerNames, ["mcp"]);
  await flush();
});
