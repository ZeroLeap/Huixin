"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { extractAcpModelState } = require("../lib/engines");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");

const state = (value = "careful") => ({
  models: { currentModelId: "synthetic-current", availableModels: [
    { modelId: "synthetic-current", name: "Current" }, { modelId: "synthetic-other", name: "Other" }] },
  configOptions: [{ id: "reasoning_effort", name: "Reasoning Effort", category: "thought_level", type: "select", currentValue: value,
    options: [{ group: "native-menu", name: "Native choices", options: [
      { value: "quick", name: "Quick" }, { value: "careful", name: "Careful" }] }] }],
});
const send = (adapter, message) => adapter.client.ingestLine(JSON.stringify(message));
const writes = adapter => adapter.client.written.map(line => JSON.parse(line));
async function adapterFixture(t, options = {}) {
  const adapter = new GrokAcpAdapter({ fake: true, ...options });
  await adapter.start();
  t.after(() => adapter.close());
  const initialized = adapter.initialize();
  send(adapter, { id: writes(adapter).at(-1).id, result: { protocolVersion: 1, agentInfo: { name: "grok", version: "synthetic-schema-0.11.4" }, agentCapabilities: {} } });
  await initialized;
  const created = adapter.sessionNew({ cwd: "C:/synthetic-isolated", mcpServers: [] });
  send(adapter, { id: writes(adapter).at(-1).id, result: { sessionId: "exact-session", ...state("quick") } });
  await created;
  return adapter;
}

test("ACP typed config advertises efforts only for its exact current model, preserving native option IDs", () => {
  const result = extractAcpModelState(state());
  assert.deepEqual(result.models[0].efforts, ["quick", "careful"]);
  assert.deepEqual(result.models[0].supportedEfforts, [{ id: "quick", name: "Quick" }, { id: "careful", name: "Careful" }]);
  assert.equal(result.models[0].effortSupportKnown, true);
  assert.equal(result.models[0].defaultEffort, null, "current selection is not a declared default");
  assert.deepEqual(result.models[1].efforts, []);
  assert.equal(result.currentEffort, "careful");
});

test("metadata read accepts wrapped current values without changing setter encoding", () => {
  const result = extractAcpModelState(state({ value: "careful" }));
  assert.equal(result.currentEffort, "careful");
});

test("effort choices without an identified current model do not spread to every model", () => {
  const input = state();
  delete input.models.currentModelId;
  const result = extractAcpModelState(input);
  assert.ok(result.models.every(model => model.efforts.length === 0));
});

test("standard session/set_config_option retains scalar value mandated by locked schema, with no speculative retry", async t => {
  const adapter = await adapterFixture(t);
  const changed = adapter.setEffort({ sessionId: "exact-session", effort: "careful" });
  const request = writes(adapter).at(-1);
  assert.equal(request.method, "session/set_config_option");
  assert.deepEqual(request.params, { sessionId: "exact-session", configId: "reasoning_effort", value: "careful" });
  send(adapter, { id: request.id, result: { configOptions: state("careful").configOptions } });
  await changed;
  assert.equal(adapter.currentEffort, "careful");
});

test("advertised effort option IDs are checked before any native write", async t => {
  const adapter = await adapterFixture(t);
  const before = writes(adapter).length;
  const pending = adapter.setEffort({ sessionId: "exact-session", effort: "not-advertised" });
  if (writes(adapter).length > before) send(adapter, { id: writes(adapter).at(-1).id, error: { code: -32602, message: "synthetic native rejection" } });
  await assert.rejects(pending, { code: "EFFORT_UNSUPPORTED" });
  assert.equal(writes(adapter).length, before);
});

test("actual config selectors take precedence over legacy model-effort extensions", async t => {
  const adapter = await adapterFixture(t);
  adapter.models.availableModels[0]._meta = { supportsReasoningEffort: true, reasoningEfforts: [{ value: "quick" }, { value: "careful" }] };
  adapter._indexModelCapabilities();
  const changed = adapter.setEffort({ sessionId: "exact-session", effort: "careful" });
  changed.catch(() => {}); // Failed assertions still close their synthetic transport.
  const request = writes(adapter).at(-1);
  assert.equal(request.method, "session/set_config_option");
  send(adapter, { id: request.id, result: { configOptions: state("careful").configOptions } });
  await changed;
});

test("runtime metadata callback captures actual new/load/update state and ignores another native session", async t => {
  const metadata = [];
  const adapter = await adapterFixture(t, { onModelMetadata(raw, context) { metadata.push({ state: extractAcpModelState(raw), context }); } });
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].context.source, "session/new");
  assert.equal(metadata[0].context.nativeId, "exact-session");
  assert.deepEqual(metadata[0].state.models[0].efforts, ["quick", "careful"]);
  send(adapter, { method: "session/update", params: { sessionId: "foreign", update: { sessionUpdate: "config_option_update", configOptions: state("careful").configOptions } } });
  assert.equal(metadata.length, 1);
  assert.equal(adapter.currentEffort, "quick");
  send(adapter, { method: "session/update", params: { sessionId: "exact-session", update: { sessionUpdate: "config_option_update", configOptions: state("careful").configOptions } } });
  assert.equal(metadata.length, 2);
  assert.equal(metadata[1].context.source, "config_option_update");
  assert.equal(metadata[1].state.currentEffort, "careful");
});

test("unknown current model does not invent legacy model-effort support", () => {
  const adapter = new GrokAcpAdapter({ fake: true });
  adapter._captureSessionModelState({ models: { currentModelId: "absent", availableModels: [{ modelId: "other" }] } });
  assert.equal(adapter._effortViaSetModel(), false);
});

test("acknowledgement without the selected effort is not reported as a successful switch", async t => {
  const adapter = await adapterFixture(t);
  const changed = adapter.setEffort({ sessionId: "exact-session", effort: "careful" });
  const request = writes(adapter).at(-1);
  send(adapter, { id: request.id, result: { configOptions: state("quick").configOptions } });
  await assert.rejects(changed, { code: "EFFORT_UNCONFIRMED" });
  assert.equal(adapter.currentEffort, "quick");
});

test("exact session load publishes its native option state without another catalog query", async t => {
  const metadata = [];
  const adapter = await adapterFixture(t, { onModelMetadata(raw, context) { metadata.push({ state: extractAcpModelState(raw), context }); } });
  adapter.initializeResult.agentCapabilities.loadSession = true;
  const loaded = adapter.sessionLoad({ sessionId: "exact-session", cwd: "C:/synthetic-isolated", mcpServers: [] });
  const request = writes(adapter).at(-1);
  send(adapter, { id: request.id, result: state("careful") });
  await loaded;
  assert.equal(metadata.at(-1).context.source, "session/load");
  assert.equal(metadata.at(-1).context.nativeId, "exact-session");
  assert.equal(metadata.at(-1).state.currentEffort, "careful");
  assert.equal(writes(adapter).filter(message => message.method === "session/new").length, 1);
});
