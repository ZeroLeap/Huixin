"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const OTHER_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJXcAAAAASUVORK5CYII=", "base64");

async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-handoff-images-")), project = path.join(dir, "project"); fs.mkdirSync(project);
  const skillRoots = [];
  if (options.withSkill) {
    const root = path.join(project, ".agents", "skills");
    fs.mkdirSync(path.join(root, "handoff-guide"), { recursive: true });
    fs.writeFileSync(path.join(root, "handoff-guide", "SKILL.md"), "---\nname: handoff-guide\ndescription: Check the fixture artifact\n---\nRead the result file.\n");
    skillRoots.push({ source: "agents-project", label: "Fixture project", dir: root });
  }
  const rows = [{ id: "codex", name: "Codex", protocol: "codex", found: true }, { id: "codex-peer", name: "Synthetic peer", protocol: "codex", found: true }];
  let scans = 0, credentialReads = 0, serial = 0;
  const scanner = { peek: () => rows, status: () => ({ scanning: false }), subscribe: () => () => {}, async close() {},
    commandFor: async () => "synthetic-not-launched", scan: async () => { scans++; throw Error("NO_REAL_DISCOVERY"); } };
  const vault = createMemoryVault(); vault.get = async () => { credentialReads++; throw Error("NO_REAL_CREDENTIALS"); };
  const calls = [], relay = createRelay({ dataDir: path.join(dir, "data"), resolveEngines: () => rows,
    engineScanner: scanner, harnessScanner: scanner, modelSourceVault: vault,
    artifactTimer: false, libraryHome: path.join(dir, "empty-home"), skillRoots, mcpSources: [], integrationEnv: {}, schedules: { timer: false }, projectMenu: { timer: false },
    nativeHistory: { home: path.join(dir, "empty-home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    createCodex() {
      const instance = ++serial;
      return { async start() {}, async initialize() {}, async close() {},
        async threadStart() { return { thread: { id: "synthetic-image-thread-" + instance } }; },
        async threadResume(input) { return { thread: { id: input.threadId } }; },
        async runTurn(input) { calls.push(input); return { status: "completed", text: "SYNTHETIC_IMAGE_INSPECTION", executionEnded: true,
          completed: { status: "completed" }, turnId: "synthetic-image-turn-" + calls.length }; } };
    } });
  relay.store.state.connections["codex-peer"] = { id: "codex-peer", name: "Synthetic peer", protocol: "codex", enabled: true, command: null, args: null };
  relay.patchSettings({ autoCollectArtifacts: false });
  t.after(async () => { await relay.close(); assert.equal(scans, 0); assert.equal(credentialReads, 0);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-handoff-images-/);
    fs.rmSync(dir, { recursive: true, force: true }); });
  const session = relay.createSession({ project, engine: "codex", executionMode: "read-only" });
  const add = (name, bytes = PNG) => relay.addAttachment(session.id, { name, mime: "image/png", data: bytes.toString("base64") });
  const waitTask = async task => {
    for (let index = 0; index < 300; index++) {
      const value = relay.getTask(task.id);
      if (["completed", "failed", "interrupted"].includes(value.status)) return value;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error("SYNTHETIC_HANDOFF_TASK_TIMEOUT");
  };
  return { relay, session, calls, add, waitTask };
}

async function legacyReplayFixture(t) {
  const f = await fixture(t);
  const { relay, session } = f;
  await relay.send(session.id, "Prepare a handoff");
  const sourceMessageId = session.messages.at(-1).id;
  async function commit(id, note, { edited = false, fingerprint = "six" } = {}) {
    const body = { sourceMessageId, toEngine: "codex-peer", clientRequestId: id, extraText: note };
    if (edited) body.text = relay.previewHandoff(session.id, body).text + "\nOne more review step.";
    const result = await relay.handoff(session.id, body);
    assert.equal((await f.waitTask(result.task)).status, "completed");
    const handoff = relay.store.state.tasks[result.task.id].handoff;
    if (fingerprint !== "current") {
      delete handoff.extraText;
      delete handoff.explicitText;
      if (fingerprint === "six") {
        handoff.fingerprint = JSON.stringify([sourceMessageId, body.toEngine, body.text ?? null, null, null, null]);
      } else {
        delete handoff.fingerprint;
      }
    }
    return {
      async matches(extraText) {
        const retry = await relay.handoff(session.id, { ...body, extraText });
        assert.equal(retry.task.id, result.task.id);
      },
      async conflicts(extraText) {
        await assert.rejects(relay.handoff(session.id, { ...body, extraText }), { statusCode: 409 });
      },
    };
  }
  return { commit };
}

test("legacy edited previews keep their own notes even when all generated headings are retained", async t => {
  const f = await legacyReplayFixture(t);
  const first = await f.commit("edited-a", "A", { edited: true });
  const second = await f.commit("edited-b", "B", { edited: true });
  await first.matches("A");
  await second.matches("B");
  await first.conflicts("B");
  await second.conflicts("");
});

test("legacy generated packets distinguish the last note from inherited numbered multiline notes", async t => {
  const f = await legacyReplayFixture(t);
  const multiline = "review the output\n2. retain this literal numbered item";
  await f.commit("auto-a", multiline, { fingerprint: "missing" });
  const empty = await f.commit("auto-empty", "", { fingerprint: "missing" });
  const last = await f.commit("auto-last", "last");
  await empty.matches("");
  await empty.conflicts(multiline);
  await last.matches("last");
  await last.conflicts("");
});

test("ambiguous legacy manual and automatic note ownership conflicts without affecting provable retries", async t => {
  const f = await legacyReplayFixture(t);
  const manual = await f.commit("mixed-manual", "A", { edited: true });
  const auto = await f.commit("mixed-auto", "", { fingerprint: "missing" });
  const last = await f.commit("mixed-last", "B");
  const current = await f.commit("current", "B", { fingerprint: "current" });
  for (const uncertain of [manual, auto]) {
    await uncertain.conflicts("");
    await uncertain.conflicts("A");
  }
  await last.matches("B");
  await last.conflicts("");
  await current.matches("B");
  await current.conflicts("");
});

test("manual handoff sends only the selected source request image under the same MH owner", async t => {
  const f = await fixture(t), old = f.add("earlier.png", OTHER_PNG);
  await f.relay.send(f.session.id, "EARLIER_UNRELATED_IMAGE", { attachments: [old.id] });
  const selected = f.add("selected-source.png");
  await f.relay.send(f.session.id, "INSPECT_SELECTED_IMAGE", { attachments: [selected.id] });
  const source = f.session.messages.at(-1);
  assert.equal(f.calls.at(-1).input.filter(block => block.type === "localImage").length, 1, "normal source-image control is real");
  const draft = f.add("unsent-draft.png", OTHER_PNG); f.session.draft = "UNSENT_DRAFT_MUST_STAY";
  const result = await f.relay.handoff(f.session.id, { sourceMessageId: source.id, toEngine: "codex-peer", clientRequestId: "synthetic-image-handoff-once" });
  const task = await f.waitTask(result.task); assert.equal(task.status, "completed", task.error);
  const imageBlocks = f.calls.at(-1).input.filter(block => block.type === "localImage");
  assert.equal(imageBlocks.length, 1, "handoff must carry its source image rather than text alone or every historical image");
  assert.deepEqual(fs.readFileSync(imageBlocks[0].path), PNG);
  assert.equal(path.basename(imageBlocks[0].path), selected.id, "switching native engines keeps the existing attachment under its unchanged MH owner");
  assert.equal(f.session.draft, "UNSENT_DRAFT_MUST_STAY");
  assert.deepEqual(f.session.draftAttachments.map(item => item.id), [draft.id]);
  assert.equal(result.handoffMessage.attachments.length, 1);
  const before = Object.keys(f.relay.files.index).length;
  const repeated = await f.relay.handoff(f.session.id, { sourceMessageId: source.id, toEngine: "codex-peer", clientRequestId: "synthetic-image-handoff-once" });
  assert.equal(repeated.task.id, result.task.id); assert.equal(Object.keys(f.relay.files.index).length, before);
});

test("manual handoff separates observed source calls from the exact recipient selections and retry identity", async t => {
  const f = await fixture(t);
  await f.relay.send(f.session.id, "PRODUCE_SOURCE_ARTIFACT", {});
  const source = f.session.messages.at(-1);
  source.selectedCapabilities = { skillNames: ["original-guide"], mcpServerNames: ["source-only"] };
  source.usedSkillNames = ["read-on-demand"];
  source.execution.items.push({ type: "mcpToolCall", server: "source-only", tool: "inspect", status: "completed" });
  f.relay.resolveIntegrations = (selection, scope) => {
    assert.equal(scope.engine, "codex-peer");
    assert.deepEqual(selection.mcpServerNames, []);
    return { codexInput: [], codexConfig: {}, acpMcpServers: [], skillContext: "", fingerprint: "" };
  };
  const body = { sourceMessageId: source.id, toEngine: "codex-peer", clientRequestId: "distinct-requirements" };
  const preview = f.relay.previewHandoff(f.session.id, body);
  assert.equal(preview.sourceCapabilities.calls[0].tool, "inspect");
  assert.deepEqual(preview.sourceCapabilities.readSkillNames, ["read-on-demand"]);
  assert.equal(preview.requirements, undefined);
  const result = await f.relay.handoff(f.session.id, { ...body, requirements: { skillNames: ["receiver-guide"] } });
  assert.deepEqual(result.task.input.skillNames, ["receiver-guide"]);
  assert.deepEqual(result.task.input.mcpServerNames, []);
  assert.equal((await f.waitTask(result.task)).status, "completed");
  await assert.rejects(f.relay.handoff(f.session.id, { ...body, requirements: {} }), /clientRequestId/);
});

test("a discovered project skill reaches each assigned native adapter without import and the result-only member omits it", async t => {
  const f = await fixture(t, { withSkill: true });
  const source = await f.relay.prepareCapabilityCatalog({ engine: "codex", sessionId: f.session.id });
  const guide = source.skills.find(item => item.displayName === "handoff-guide");
  assert.ok(guide?.name.startsWith("mhcap_"));
  const body = { sessionId: f.session.id, autoStart: true, steps: [
    { engine: "codex", text: "Produce the artifact", requirements: { skillNames: [guide.name] } },
    { engine: "codex-peer", text: "Verify using the same guide", requirements: { skillNames: [guide.name] } },
    { engine: "codex", text: "Consume the verification result", requirements: {} },
  ] };
  await f.relay.prepareWorkflowCapabilities(body);
  const workflow = f.relay.createWorkflow(body);
  const { waitUntil } = require("./helpers");
  await waitUntil(() => f.relay.getWorkflow(workflow.id).status !== "running", 5000);
  const finished = f.relay.getWorkflow(workflow.id);
  assert.equal(finished.status, "completed", finished.error);
  assert.deepEqual(f.calls.map(call => call.input.filter(block => block.type === "skill").length), [1, 1, 0]);
  assert.equal(f.calls[0].input.find(block => block.type === "skill").path, f.calls[1].input.find(block => block.type === "skill").path);
});
