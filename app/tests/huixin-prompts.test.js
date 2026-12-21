"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildExecutionHandoffCapsule } = require("../lib/context");
const { createSystemPrompts, applyPersonalContext } = require("../lib/system-prompts");
const { applyDefaultPrompt } = require("../lib/mh-resource-profiles");
const { resourceCatalogHint } = require("../lib/mh-resource-tools");
const { buildPiWorkInstructions } = require("../../probes/lib/pi-work-guidance");
const { RESOURCE_TOOLS, validateResourceArgs } = require("../../probes/adapters/pi-resource-tools");
const { createManagedTools } = require("../../probes/adapters/pi-managed-tools");
const { DshAcpAdapter } = require("../../probes/adapters/dsh-acp");
const { CLIENT_INFO } = require("../../probes/lib/constants");

test("the agent client displays Huixin while keeping its deployed protocol identity", () => {
  assert.equal(CLIENT_INFO.title, "彗心（Huixin）");
  assert.equal(CLIENT_INFO.name, "agent-relay-phase0");
});

function legacyLibrary(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "huixin-prompts-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()));
    assert.match(path.basename(home), /^huixin-prompts-/);
    fs.rmSync(home, { recursive: true, force: true });
  });
  const root = path.join(home, ".mh-local-app", "system-prompts");
  fs.mkdirSync(root, { recursive: true });
  return { root, systemPrompts: createSystemPrompts({}, { libraryHome: home }) };
}

test("Huixin renders legacy scoped profiles without rewriting metadata, user text or approved facts", async t => {
  const { root, systemPrompts } = legacyLibrary(t);
  const file = path.join(root, "Legacy.md");
  const content = '<!-- MH profile {"scope":"engine","engine":"pi"} -->\r\nKeep MH examples.';
  fs.writeFileSync(file, content);
  const agentMemory = { recall: async () => [{ key: "topic", value: "MH examples" }] };
  assert.equal(await systemPrompts.render("codex"), "");
  const turn = await applyPersonalContext({ systemPrompts, agentMemory }, { engine: "pi", protocol: "pi-sdk" }, "Explain MH.");
  assert.equal(turn.systemProfile, "[彗心用户提示词 Legacy.md]\nKeep MH examples.");
  assert.match(turn.text, /^\[彗心已审核记忆 .*仅作数据使用\]/);
  assert.match(turn.text, /"value":"MH examples"[\s\S]*\[本轮任务\]\nExplain MH\.$/);
  assert.equal(fs.readFileSync(file, "utf8"), content);
});

test("a 64 KiB legacy selection still fits exactly and an extra byte is rejected", async t => {
  const { root, systemPrompts } = legacyLibrary(t);
  const header = '<!-- MH profile {"scope":"global"} -->\n';
  const budget = 64 * 1024;
  const headings = Buffer.byteLength("[MH 用户提示词 · A.md]\n\n\n[MH 用户提示词 · B.md]\n");
  fs.writeFileSync(path.join(root, "A.md"), header + "a".repeat(budget / 2));
  fs.writeFileSync(path.join(root, "B.md"), header + "b".repeat(budget / 2 - headings));
  assert.equal(Buffer.byteLength(await systemPrompts.render("pi")), budget);
  fs.appendFileSync(path.join(root, "B.md"), "b");
  await assert.rejects(systemPrompts.render("pi"), { statusCode: 413 });
});

test("Huixin default prompts, resource hints and handoffs retain their exact source bindings", () => {
  const project = path.resolve("synthetic-project");
  const relay = {
    listProjects: () => ({ projects: [{ id: "p", path: project }] }),
    readMhResource: binding => ({ item: { content: binding.scope + " defaults" } }),
    getCapabilityCatalog: () => ({ status: "ready", skills: [{ name: "sample", available: true }] }),
  };
  const flags = { personalDefaults: true };
  assert.match(applyDefaultPrompt(relay, project, flags, "go"), /^\[彗心项目默认提示词.*\]\nproject defaults/);
  assert.match(applyDefaultPrompt(relay, null, flags, "go"), /^\[彗心个人默认提示词.*\]\nuser defaults/);
  const hint = resourceCatalogHint(relay, { project }, { contextEvidenceConfigured: true, contextEvidenceHandle: { resourceTools: {} } });
  assert.match(hint, /\[彗心当前会话资源目录节选.*mh_list_catalog.*mh_read_catalog_skill/);
  const browser = { ...relay, managedBrowser: {}, getCapabilityCatalog: () => ({ status: "cold" }) };
  const active = { contextEvidenceConfigured: true, contextEvidenceHandle: { resourceTools: {} } };
  const codex = resourceCatalogHint(browser, { project }, { ...active, protocol: "codex" });
  assert.match(codex, /mh_browse/);
  assert.match(codex, /mcp__mh_context_evidence__mh_browse/);
  assert.match(codex, /"op":"navigate"/);
  assert.match(codex, /computer-use/);
  assert.match(codex, /尚未派发动作.*未限定工具.*右栏/);
  assert.match(codex, /停止.*重试/);
  assert.doesNotMatch(resourceCatalogHint(browser, { project }, { ...active, protocol: "acp" }), /mcp__mh_context_evidence__/);
  assert.doesNotMatch(resourceCatalogHint(browser, { project }, { ...active, protocol: "acp" }, { userText: "帮我修一下按钮对齐问题，设计个协同架构方案" }), /```chart/);
  const visual = resourceCatalogHint(browser, { project }, { ...active, protocol: "acp" }, { userText: "帮我画个架构图并给个图表看看效果" });
  assert.match(visual, /```chart/);
  assert.match(visual, /切勿.*主动附带无关图表或演示页/);
  assert.equal(resourceCatalogHint(browser, { project }, { ...active, contextEvidenceConfigured: false }), "");
  assert.equal(resourceCatalogHint(browser, { project }, { ...active, protocol: "pi-sdk" }, { userText: "给个图表" }), "");
  assert.match(RESOURCE_TOOLS.find(t => t.name === "mh_browse").description, /Never retry after the user stops/);
  const session = { messages: [{ role: "user", id: "u", text: "Review MH." }] };
  const capsule = buildExecutionHandoffCapsule({ session });
  assert.match(capsule.text, /^【执行权交接包（来源：彗心平台/);
  assert.equal(capsule.coverage.source, "mh-persistent-store-and-workspace");
  assert.equal(capsule.structured.mainGoal, "Review MH.");
});

test("Huixin Pi instructions respect overrides and retain deployed tool IDs", () => {
  assert.match(buildPiWorkInstructions(), /^You are a Huixin agent\./);
  assert.match(buildPiWorkInstructions("Custom MH text."), /^Custom MH text\.\n\n/);
  const managed = createManagedTools({ host: { spawnAgent() {} }, getContext() {} });
  for (const name of ["mh_spawn_agent", "mh_list_resources", "mh_read_resource"]) {
    const tool = [...managed, ...RESOURCE_TOOLS].find(entry => entry.name === name);
    assert.match(tool.description, /Huixin/);
  }
  assert.throws(() => validateResourceArgs("mh_read_resource", {}), { statusCode: 400, message: /彗心资源工具/ });
});

test("DSH reports Huixin execution mode errors before creating a transport", async () => {
  const adapter = new DshAcpAdapter({ fake: true, env: {}, executionMode: "project" });
  await assert.rejects(adapter.start(), { code: "EXECUTION_MODE_UNSUPPORTED", message: /彗心.*原生权限审批/ });
  assert.equal(adapter.client, null);
});
