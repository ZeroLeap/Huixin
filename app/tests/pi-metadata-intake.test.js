"use strict";
// Pure scheduler metadata intake fixtures. No server, credentials or network.
const {test} = require("node:test"), assert = require("node:assert/strict");
const {attachPiMetadataIntake} = require("../lib/pi-metadata-intake");
const {PI_CONTEXT_SNAPSHOT, resolvePiContext} = require("../lib/pi-context-policy");
const {emptyState} = require("../lib/store");
function fixture() {
  const state = emptyState(), calls = [];
  const sources = {a: {id: "a", revision: 1, api: "openai-completions", baseUrl: "https://a-fixture.invalid/v1", models: [{id: "model-a"}]},
    b: {id: "b", revision: 2, api: "openai-completions", baseUrl: "https://b-fixture.invalid/v1", models: [{id: "model-b"}]}};
  const session = {id: "s", project: "D:/synthetic-metadata-project", engine: "pi", model: "model-a", sourceConnectionId: "a", sourceConnectionRevision: 1,
    messages: [], draftAttachments: []};
  state.sessions.s = session;
  const relay = {store: {state}, getSession(id) {const found = state.sessions[id]; if (!found) throw Error("Unknown fixture session"); return found;},
    modelSources: {get(id) {calls.push({kind: "get", id}); return sources[id] ? structuredClone(sources[id]) : null;}, async ensureModelMetadata(id, options) {calls.push({kind: "ensure", id, revision: options.expectedRevision}); return {status: "ready"};}}};
  attachPiMetadataIntake(relay); return {state, sources, session, relay, calls};
}
test("normal intake resolves source defaults and freezes selected source revision before synchronous acceptance", async () => {
  const f = fixture(); f.session.engine = "codex"; f.session.sourceConnectionId = null; f.session.model = null;
  f.state.settings.agentDefaults.pi = {sourceConnectionId: "a", sourceConnectionRevision: 1, model: "model-a"};
  const prepared = await f.relay.preparePiModelMetadata("s", {engine: "pi", text: "synthetic", clientRequestId: "request-1"});
  assert.equal(prepared.model, "model-a"); assert.equal(prepared.sourceConnectionId, "a"); assert.equal(prepared.sourceConnectionRevision, 1);
  assert.equal(f.calls.filter(call => call.kind === "ensure").length, 1);
  f.sources.a.revision = 2; assert.throws(() => f.relay.assertPiMetadataIntake(prepared), {statusCode: 409});
});
test("accepted duplicate and trusted resume snapshot do not consult current metadata", async () => {
  const f = fixture(); f.state.tasks.t = {sessionId: "s", input: {clientRequestId: "existing"}};
  const duplicate = {text: "synthetic", clientRequestId: "existing"};
  assert.strictEqual(await f.relay.preparePiModelMetadata("s", duplicate), duplicate);
  const trusted = {text: "synthetic", [PI_CONTEXT_SNAPSHOT]: {accepted: true}};
  assert.strictEqual(await f.relay.preparePiModelMetadata("s", trusted), trusted); assert.equal(f.calls.length, 0);
});
test("frozen sessions, native Pi bindings and accepted task chains skip metadata fetching", async () => {
  for (const mode of ["snapshot", "native", "task", "message"]) {
    const f = fixture(), snapshot = resolvePiContext(f.sources.a.models[0], f.sources.a.api, undefined, f.sources.a);
    if (mode === "snapshot") f.session.piContextSnapshot = snapshot;
    if (mode === "native") f.session.nativeIds = {pi: "exact-native-fixture"};
    if (mode === "task") f.state.tasks.t = {sessionId: "s", input: {engine: "pi", model: "model-a", sourceConnectionId: "a", sourceConnectionRevision: 1}};
    if (mode === "message") f.session.messages.push({role: "agent", engine: "pi", piContextSnapshot: snapshot});
    await f.relay.preparePiModelMetadata("s", {text: "synthetic"}); assert.equal(f.calls.some(call => call.kind === "ensure"), false);
  }
});
test("no-model-calls and native requests do not fetch source credentials or catalogs", async () => {
  const f = fixture(); f.relay.noModelCalls = true; f.relay.getSession = () => {throw Error("Must not inspect execution");};
  const input = {text: "synthetic"}; assert.strictEqual(await f.relay.preparePiModelMetadata("s", input), input);
  const workflow = {autoStart: true}; assert.strictEqual(await f.relay.prepareWorkflowPiMetadata(workflow), workflow); assert.equal(f.calls.length, 0);
  const native = fixture(); await native.relay.preparePiModelMetadata("s", {engine: "codex", text: "synthetic"});
  assert.equal(native.calls.length, 0);
});
test("source/model/revision validation and cancellation happen before dispatch", async () => {
  const f = fixture();
  await assert.rejects(f.relay.preparePiModelMetadata("s", {text: "synthetic", model: "unknown"}), {statusCode: 400});
  await assert.rejects(f.relay.preparePiModelMetadata("s", {text: "synthetic", sourceConnectionRevision: 2}), {statusCode: 409});
  await assert.rejects(f.relay.preparePiModelMetadata("s", {text: ""}), {statusCode: 400});
  assert.equal(f.calls.some(call => call.kind === "ensure"), false);
  const abort = new AbortController(); abort.abort(); await assert.rejects(f.relay.preparePiModelMetadata("s", {text: "synthetic"}, {signal: abort.signal}), /cancelled/);
});
test("source catalog failure status is retained for later policy validation without fake success", async () => {
  const f = fixture(); f.relay.modelSources.ensureModelMetadata = async () => ({status: "error", errorCode: "model_discovery_unavailable"});
  const input = await f.relay.preparePiModelMetadata("s", {text: "synthetic"});
  assert.equal(input.sourceConnectionRevision, 1); assert.equal(Object.hasOwn(input, "piContextSnapshot"), false);
});
test("workflow drafts and already accepted steps never create metadata requests", async () => {
  const f = fixture(), draft = {sessionId: "s", steps: [{engine: "pi", text: "synthetic"}]};
  assert.strictEqual(await f.relay.prepareWorkflowPiMetadata(draft), draft);
  f.state.tasks.t = {id: "t"};
  await f.relay.prepareWorkflowPiMetadata({...draft, autoStart: true, steps: [{engine: "pi", text: "synthetic", taskId: "t"}]});
  assert.equal(f.calls.length, 0);
});
test("persisted legacy workflows without a metadata policy marker never adopt a new catalog on start or resume", async () => {
  const f = fixture(), old = {id: "legacy-workflow", sessionId: "s", status: "paused", steps: [{engine: "pi", text: "synthetic"}]};
  for (const action of ["start", "resume"]) assert.strictEqual(await f.relay.prepareWorkflowPiMetadata(old, {action}), old);
  assert.equal(f.calls.length, 0);
});
test("workflow resume skips server-held step snapshots but never trusts client-supplied snapshot JSON", async () => {
  const f = fixture(), accepted = resolvePiContext(f.sources.a.models[0], f.sources.a.api, undefined, f.sources.a);
  f.state.workflows.w = {id: "w", sessionId: "s", piMetadataPolicyVersion: 1, status: "paused", steps: [{id: "step", engine: "pi", text: "synthetic", piContextSnapshot: accepted}]};
  const publicInput = {...f.state.workflows.w, steps: [{id: "step", engine: "pi", text: "synthetic"}]};
  await f.relay.prepareWorkflowPiMetadata(publicInput, {action: "resume"}); assert.equal(f.calls.length, 0);
  await f.relay.prepareWorkflowPiMetadata({sessionId: "s", autoStart: true, steps: [{engine: "pi", text: "synthetic", model: "model-a",
    sourceConnectionId: "a", sourceConnectionRevision: 1, piContextSnapshot: accepted}]});
  assert.equal(f.calls.filter(call => call.kind === "ensure").length, 1);
});
test("workflow template resolves only its Pi source and preserves submitted intent fingerprint", async () => {
  const f = fixture(); f.state.settings.teams = [{id: "team", steps: [{engine: "pi", model: "model-a", sourceConnectionId: "a", sourceConnectionRevision: 1, instruction: "synthetic instruction"}]}];
  const body = {sessionId: "s", teamId: "team", goal: "synthetic goal", autoStart: true}, before = JSON.stringify(body);
  const prepared = await f.relay.prepareWorkflowPiMetadata(body);
  assert.equal(JSON.stringify(prepared), before); assert.equal(JSON.stringify(body), before);
  assert.deepEqual(f.calls.filter(call => call.kind === "ensure").map(call => call.id), ["a"]);
});
for (const mutation of ["defaults", "space", "source", "team template"]) test(`workflow delayed catalog cannot accept changed ${mutation} after preflight`, async () => {
  const f = fixture(); f.state.settings.agentDefaults.pi = {sourceConnectionId: "a", sourceConnectionRevision: 1};
  f.state.settings.teams = [{id: "template", steps: [{engine: "pi", model: "model-a", sourceConnectionId: "a", sourceConnectionRevision: 1}]}];
  let release; const gate = new Promise(resolve => {release = resolve;}); f.relay.modelSources.ensureModelMetadata = async () => gate;
  const run = f.relay.prepareWorkflowPiMetadata(mutation === "team template" ? {sessionId: "s", autoStart: true, teamId: "template", goal: "synthetic"}
    : {sessionId: "s", autoStart: true, steps: [{engine: "pi", text: "synthetic"}]});
  await Promise.resolve();
  if (mutation === "defaults") f.state.settings.agentDefaults.pi = {sourceConnectionId: "b", sourceConnectionRevision: 2};
  if (mutation === "space") f.session.spaceId = "changed-space";
  if (mutation === "source") f.sources.a.revision = 2;
  if (mutation === "team template") f.state.settings.teams[0].steps[0] = {engine: "pi", model: "model-b", sourceConnectionId: "b", sourceConnectionRevision: 2};
  release({status: "ready"}); await assert.rejects(run, {statusCode: 409});
});
