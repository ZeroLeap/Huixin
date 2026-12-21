"use strict";

// Fixed SDK → Pi adapter → Relay → task projection → final serialized request.
// Everything is synthetic: cache proofs, in-memory credentials, SSE, projects,
// sessions and approvals. No server/listen, CLI, auth scan or external fetch.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { resolvePiContext, legacyPiContext, PI_CONTEXT_SNAPSHOT } = require("../lib/pi-context-policy");
const { PiSdkAdapter, detectPiRuntime } = require("../../probes/adapters/pi-sdk");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
assert.equal(detectPiRuntime(runtimePath).compatible, true, "requires pinned SDK 1.4.0, cannot silently skip");
const MODEL = "synthetic-continuation-model", ORIGINAL = "ORIGINAL_USER_PROMPT_MUST_NOT_BE_REPLAYED";
const FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];
const APIS = ["openai-completions", "openai-responses", "anthropic-messages"];
const terminal = task => ["completed", "failed", "interrupted", "cancelled", "paused"].includes(task.status);
async function until(predicate, tick = () => {}, details) {
  const deadline = Date.now() + 8000;
  while (!predicate() && Date.now() < deadline) { tick(); await new Promise(resolve => setImmediate(resolve)); }
  tick(); assert.ok(predicate(), "synthetic E2E boundary reached" + (details ? ": " + JSON.stringify(details()) : ""));
}
function wire(api, { text = "", finish = "stop", output = 7, tool = null, thinking = null } = {}) {
  let rows;
  if (api === "openai-completions") {
    const delta = { ...(text ? { content: text } : {}), ...(thinking ? { reasoning_content: thinking } : {}),
      ...(tool ? { tool_calls: [{ index: 0, id: "synthetic-write", type: "function", function: { name: "mh_write_file", arguments: JSON.stringify(tool) } }] } : {}) };
    rows = [{ id: "synthetic", choices: [{ index: 0, delta, finish_reason: null }] },
      { id: "synthetic", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: output, total_tokens: 10 + output } }];
  }
  if (api === "openai-responses") {
    const item = { id: "msg_synthetic", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    rows = [{ type: "response.created", response: { id: "resp_synthetic", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
      { type: "response.output_item.done", output_index: 0, item },
      { type: finish === "length" ? "response.incomplete" : "response.completed", response: { id: "resp_synthetic", status: finish === "length" ? "incomplete" : "completed", output: [item],
        ...(finish === "length" ? { incomplete_details: { reason: "max_output_tokens" } } : {}), usage: { input_tokens: 10, output_tokens: output, total_tokens: 10 + output } } }];
  }
  if (api === "anthropic-messages") rows = [
    { type: "message_start", message: { id: "msg_synthetic", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ...(text ? [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }] : []),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: finish === "length" ? "max_tokens" : "end_turn", stop_sequence: null }, usage: { output_tokens: output } }, { type: "message_stop" }];
  return new Response(rows.map(row => `${api === "openai-completions" ? "" : "event: " + row.type + "\n"}data: ${JSON.stringify(row)}\n\n`).join("") + (api === "openai-completions" ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } });
}
function exactCap(payload, api, amount) {
  const fields = FIELDS.filter(field => Object.hasOwn(payload, field)); assert.equal(fields.length, 1);
  assert.equal(payload[fields[0]], amount);
  if (api === "openai-responses") assert.equal(fields[0], "max_output_tokens");
  if (api === "anthropic-messages") assert.equal(fields[0], "max_tokens");
}
async function fixture(t, specifications = [{}], settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-output-continuation-e2e-"));
  const specs = specifications.map((spec, index) => {
    const api = spec.api || "openai-completions", id = "synthetic-source-" + index, modelId = spec.modelId || MODEL;
    const source = { id, revision: 1, api, kind: "cpa", executionTopology: "unknown", baseUrl: "https://synthetic.invalid/v1", models: [{ id: modelId, reasoning: { mode: "disabled" },
      ...(spec.outputBudget ? { outputBudget: spec.outputBudget } : {}) }] };
    const proof = { binding: { sourceConnectionId: id, sourceConnectionRevision: 1, api, baseUrl: source.baseUrl, modelId },
      contextWindow: 1000000, maxOutputTokens: spec.cap || 128000, provenance: "configured-source-catalog", catalogOnly: true, providerValidated: false,
      fetchedAt: "2026-10-31T00:00:00.000Z", expiresAt: "2026-10-31T00:15:00.000Z" };
    return { ...spec, api, modelId, source, proof, calls: [], adapters: [] };
  });
  const byId = id => specs.find(spec => spec.source.id === id);
  const scanner = { peek: () => [], scan: async () => [], commandFor: async () => "synthetic-no-spawn", scanHarnessesAsync: async () => [],
    subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  let relay, approvals = 0;
  relay = createRelay({ dataDir: path.join(dir, "relay"), piRuntimePath: runtimePath, now: () => new Date("2026-10-31T00:00:00Z"),
    resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    integrationEnv: {}, skillRoots: [], mcpSources: [], libraryHome: path.join(dir, "home"),
    modelSources: { get: id => structuredClone(byId(id).source), listMetadata: () => specs.map(spec => structuredClone(spec.source)),
      getModelMetadata: (id, model) => model === byId(id).modelId ? structuredClone(byId(id).proof) : null,
      resolve: async id => ({ ...structuredClone(byId(id).source), apiKey: "synthetic-literal-key" }), close: async () => {} },
    createCodex: () => { throw Error("NO_NATIVE_PROCESS"); }, createGrok: () => { throw Error("NO_NATIVE_PROCESS"); },
    createPi(options) {
      const spec = byId(options.modelSource.id);
      const adapter = new PiSdkAdapter({ ...options, runtimePath, recoveryTransport: { fetch: async (_url, init) => {
        const payload = JSON.parse(init.body); spec.calls.push(payload);
        if (spec.onRequest) return spec.onRequest(payload, spec.calls.length, { signal: init.signal, relay, spec });
        const step = spec.plan?.[spec.calls.length - 1] || { text: "synthetic complete" };
        return wire(spec.api, step);
      } } }); spec.adapters.push(adapter); return adapter;
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4,
    piContextPolicy: { contextWindow: 1000000, autoCompactTokens: 990000, autoCompactEnabled: true }, ...settings });
  t.after(async () => { await relay.close(); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-output-continuation-e2e-")); fs.rmSync(dir, { recursive: true, force: true }); });
  const sessions = specs.map((spec, index) => {
    const project = path.join(dir, "project-" + index); fs.mkdirSync(project);
    return relay.createSession({ engine: "pi", project, model: spec.modelId, sourceConnectionId: spec.source.id, sourceConnectionRevision: spec.source.revision, executionMode: spec.write ? "project" : "read-only" });
  });
  function pulse() {
    for (const session of sessions) for (const message of session.messages) for (const approval of message.approvals || []) {
      if (approval.status === "pending" && specs[sessions.indexOf(session)].write) { approvals++; relay.respondApproval(session.id, approval.id, "allow_once"); }
    }
  }
  function enqueue(index = 0, text = ORIGINAL, snapshot) {
    const session = sessions[index], spec = specs[index];
    return relay.enqueueTask({ sessionId: session.id, text, model: spec.modelId, sourceConnectionId: spec.source.id, sourceConnectionRevision: spec.source.revision,
      ...(snapshot ? { [PI_CONTEXT_SNAPSHOT]: snapshot } : {}) });
  }
  async function settle(task) {
    await until(() => terminal(relay.getTask(task.id)), pulse, () => ({ status: relay.getTask(task.id).status, calls: specs.map(spec => spec.calls.length) }));
    return relay.getTask(task.id);
  }
  const message = task => relay.getSession(task.sessionId).messages.find(row => row.role === "agent" && row.taskId === task.id);
  return { relay, specs, sessions, enqueue, settle, pulse, message, approvals: () => approvals, dir };
}

for (const api of APIS) test(`${api} AUTO 128000 cap and one internal continuation survive Relay/task projection`, async t => {
  let taskId;
  const f = await fixture(t, [{ api, onRequest(payload, index, { relay }) {
    exactCap(payload, api, 128000);
    if (index === 2) {
      const task = relay.getTask(taskId), message = relay.getSession(task.sessionId).messages.find(row => row.role === "agent" && row.taskId === taskId);
      assert.equal(task.status, "running"); assert.equal(task.finishedAt, null); assert.equal(task.outputContinuation.active, true);
      assert.equal(message.usage.outputTokens, 7); assert.equal(message.outputContinuation.active, true);
    }
    return wire(api, { text: index === 1 ? "first segment " : "final segment", finish: index === 1 ? "length" : "stop" });
  } }]);
  const accepted = f.enqueue(); taskId = accepted.id; const result = await f.settle(accepted), message = f.message(accepted), spec = f.specs[0];
  assert.equal(result.status, "completed"); assert.equal(message.text, "first segment final segment"); assert.equal(message.usage.outputTokens, 14); assert.equal(message.usage.totalTokens, 34);
  assert.deepEqual(result.outputContinuation, { attempts: 1, maxAttempts: 3, active: false, reason: "completed" });
  assert.equal(accepted.input.piContextSnapshot.effective.contextWindow, 1000000); assert.equal(accepted.input.piContextSnapshot.effective.compaction.reserveTokens, 10000);
  assert.equal(spec.calls.length, 2); assert.equal(Object.keys(f.relay.store.state.tasks).length, 1);
  assert.equal(f.sessions[0].messages.filter(row => row.role === "user").length, 1);
  for (const payload of spec.calls) assert.equal(JSON.stringify(payload).split(ORIGINAL).length - 1, 1);
  const custom = spec.adapters[0].session.messages.filter(row => row.role === "custom" && row.customType === "mh_output_continuation");
  assert.equal(custom.length, 1); assert.equal(custom[0].display, false); assert.equal(JSON.stringify(custom).includes(ORIGINAL), false);
});

for (const modelId of ["claude-opus-5-5", "proxy-claude-opus-5-5-fast"]) test(`CPA OpenAI ${modelId} uses exact catalog 128000 at context 1M / threshold 990000`, async t => {
  const f = await fixture(t, [{ modelId, plan: [{ text: "exact source partial ", finish: "length" }, { text: "exact source complete" }] }]);
  const task = f.enqueue(), result = await f.settle(task), snapshot = task.input.piContextSnapshot;
  assert.equal(result.status, "completed"); assert.equal(snapshot.effective.contextWindow, 1000000);
  assert.equal(snapshot.effective.compaction.triggerTokens, 990000); assert.equal(snapshot.requestOutputPolicy.maxTokens, 128000);
  assert.equal(snapshot.capacityMetadata.binding.modelId, modelId); assert.equal(f.specs[0].source.kind, "cpa");
  assert.equal(f.specs[0].calls.length, 2);
  for (const payload of f.specs[0].calls) { assert.equal(payload.model, modelId); exactCap(payload, "openai-completions", 128000); }
});

for (const api of APIS) test(`${api} explicit budget wins over trusted AUTO capacity at final wire`, async t => {
  const f = await fixture(t, [{ api, outputBudget: { mode: "explicit", maxTokens: 24000 }, plan: [{ text: "explicit done" }] }]);
  const task = f.enqueue(); assert.equal((await f.settle(task)).status, "completed"); exactCap(f.specs[0].calls[0], api, 24000);
});

for (const api of APIS.slice(0, 2)) test(`${api} explicit upstream mode omits optional fields despite trusted AUTO capacity`, async t => {
  const f = await fixture(t, [{ api, outputBudget: { mode: "upstream" }, plan: [{ text: "upstream done" }] }]);
  const task = f.enqueue(); assert.equal((await f.settle(task)).status, "completed");
  for (const field of FIELDS) assert.equal(Object.hasOwn(f.specs[0].calls[0], field), false);
});

test("three extra length requests exhaust within one task and preserve cumulative partial output/usage", async t => {
  const f = await fixture(t, [{ plan: [0, 1, 2, 3].map(index => ({ text: `segment-${index}\n`, finish: "length" })) }]);
  const task = f.enqueue(), result = await f.settle(task), message = f.message(task);
  assert.equal(result.status, "failed"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED"); assert.equal(result.stopReason, "length");
  assert.deepEqual(result.outputContinuation, { attempts: 3, maxAttempts: 3, active: false, reason: "limit" });
  assert.equal(f.specs[0].calls.length, 4); assert.equal(message.text, "segment-0\nsegment-1\nsegment-2\nsegment-3\n");
  assert.equal(message.usage.outputTokens, 28); assert.equal(message.usage.totalTokens, 68); assert.equal(Object.keys(f.relay.store.state.tasks).length, 1);
});

test("a completed write tool executes once before text continuation without replaying the original prompt", async t => {
  const f = await fixture(t, [{ write: true, plan: [
    { tool: { path: "once.txt", content: "written exactly once" }, finish: "tool_calls", output: 3 },
    { text: "partial answer ", finish: "length", output: 7 }, { text: "remaining answer", output: 5 },
  ] }]);
  const task = f.enqueue(), result = await f.settle(task);
  assert.equal(result.status, "completed"); assert.equal(f.specs[0].calls.length, 3); assert.equal(f.approvals(), 1);
  assert.equal(fs.readFileSync(path.join(f.sessions[0].project, "once.txt"), "utf8"), "written exactly once");
  assert.equal(f.message(task).usage.outputTokens, 15);
  assert.equal(f.specs[0].adapters[0].events.filter(event => event.params?.normalized?.kind === "tool_start").length, 1);
  for (const payload of f.specs[0].calls) assert.equal(JSON.stringify(payload).split(ORIGINAL).length - 1, 1);
});

test("length with a tool-call fragment stops without tool effects or another model request", async t => {
  const f = await fixture(t, [{ write: true, plan: [{ text: "partial text", tool: { path: "must-not-exist.txt", content: "must not write" }, finish: "length" }] }]);
  const task = f.enqueue(), result = await f.settle(task);
  assert.equal(result.status, "failed"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED"); assert.equal(f.specs[0].calls.length, 1);
  assert.equal(f.approvals(), 0); assert.equal(fs.existsSync(path.join(f.sessions[0].project, "must-not-exist.txt")), false);
  assert.equal(result.outputContinuation.reason, "tool_call"); assert.equal(f.message(task).text, "partial text");
});

for (const [name, plan] of [
  ["empty initial output", [{ finish: "length" }]],
  ["thinking-only output", [{ thinking: "synthetic private reasoning", finish: "length" }]],
  ["empty extra output", [{ text: "initial text", finish: "length" }, { text: "", finish: "stop" }]],
  ["repeated length output", [{ text: "same text", finish: "length" }, { text: "same text", finish: "length" }]],
  ["repeated normal stop output", [{ text: "same text", finish: "length" }, { text: "same text", finish: "stop" }]],
]) test(`${name} cannot loop or masquerade as a completed task`, async t => {
  const f = await fixture(t, [{ plan }]), task = f.enqueue(), result = await f.settle(task);
  assert.equal(result.status, "failed"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED"); assert.equal(f.specs[0].calls.length, plan.length);
  assert.ok(["no_text", "no_progress"].includes(result.outputContinuation.reason));
  if (name.startsWith("repeated")) assert.equal(f.message(task).text, "same text");
});

for (const status of [400, 401, 429, 503]) test(`HTTP ${status} is never mistaken for output-length recovery`, async t => {
  const f = await fixture(t, [{ onRequest() { return new Response(JSON.stringify({ error: { message: "synthetic provider failure" } }),
    { status, headers: { "content-type": "application/json", ...(status === 429 || status === 503 ? { "retry-after": "3600" } : {}) } }); } }]);
  const task = f.enqueue(), result = await f.settle(task);
  assert.equal(result.status, "failed"); assert.equal(f.specs[0].calls.length, 1); assert.equal(result.outputContinuation.attempts, 0);
  assert.equal(result.errorInfo.httpStatus, status); assert.notEqual(result.errorCode, "PI_OUTPUT_TRUNCATED");
});

test("content_filter is not auto-continued or turned into success", async t => {
  const f = await fixture(t, [{ plan: [{ finish: "content_filter" }] }]), task = f.enqueue(), result = await f.settle(task);
  assert.equal(result.status, "failed"); assert.equal(result.errorInfo.category, "content_filter"); assert.equal(f.specs[0].calls.length, 1); assert.equal(result.outputContinuation.attempts, 0);
});

test("HTTP2 midstream failure retains partial text and never starts a length continuation", async t => {
  const f = await fixture(t, [{ onRequest() {
    let sent = false;
    return new Response(new ReadableStream({ pull(controller) {
      if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial before disconnect" }, finish_reason: null }] })}\n\n`)); }
      else controller.error(Error("synthetic HTTP/2 stream failure"));
    } }), { headers: { "content-type": "text/event-stream" } });
  } }]);
  const task = f.enqueue(), result = await f.settle(task);
  assert.equal(result.status, "failed"); assert.equal(result.errorInfo.category, "transport"); assert.equal(f.message(task).text, "partial before disconnect");
  assert.equal(f.specs[0].calls.length, 1); assert.equal(result.outputContinuation.attempts, 0);
});

test("cancelling an active continuation prevents further requests and preserves partial output", async t => {
  const f = await fixture(t, [{ onRequest(_payload, index, { signal }) {
    if (index === 1) return wire("openai-completions", { text: "initial partial", finish: "length" });
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(Error("synthetic aborted"), { name: "AbortError" })), { once: true }));
  } }]);
  const task = f.enqueue(); await until(() => f.specs[0].calls.length === 2, f.pulse);
  await f.relay.cancelTask(task.id); const result = await f.settle(task);
  assert.ok(["interrupted", "cancelled"].includes(result.status)); assert.equal(f.specs[0].calls.length, 2); assert.equal(f.message(task).text, "initial partial");
  assert.equal(result.outputContinuation.active, false);
});

test("new queued input stops the old continuation and executes only as its own next task", async t => {
  const f = await fixture(t, [{ onRequest(_payload, index, { signal }) {
    if (index === 1) return wire("openai-completions", { text: "initial partial", finish: "length" });
    if (index === 2) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(Error("synthetic new input abort"), { name: "AbortError" })), { once: true }));
    return wire("openai-completions", { text: "fresh user result" });
  } }]);
  const first = f.enqueue(); await until(() => f.specs[0].calls.length === 2, f.pulse);
  const next = f.enqueue(0, "FRESH_USER_PROMPT");
  const [oldResult, newResult] = await Promise.all([f.settle(first), f.settle(next)]);
  assert.notEqual(oldResult.status, "completed"); assert.equal(newResult.status, "completed"); assert.equal(f.message(next).text, "fresh user result");
  assert.equal(f.specs[0].calls.length, 3); assert.equal(Object.keys(f.relay.store.state.tasks).length, 2);
  assert.equal(JSON.stringify(f.specs[0].calls[1]).includes("FRESH_USER_PROMPT"), false); assert.equal(JSON.stringify(f.specs[0].calls[2]).includes("FRESH_USER_PROMPT"), true);
});

test("a duplicate accepted request ID cannot cancel an already active automatic continuation", async t => {
  let release, signal;
  const f = await fixture(t, [{ onRequest(_payload, index, context) {
    if (index === 1) return wire("openai-completions", { text: "first segment ", finish: "length" });
    signal = context.signal;
    return new Promise((resolve, reject) => {
      release = () => resolve(wire("openai-completions", { text: "final segment" }));
      signal.addEventListener("abort", () => reject(Object.assign(Error("synthetic unexpected abort"), { name: "AbortError" })), { once: true });
    });
  } }]);
  const request = { sessionId: f.sessions[0].id, text: ORIGINAL, model: MODEL,
    sourceConnectionId: f.specs[0].source.id, sourceConnectionRevision: 1, clientRequestId: "synthetic-idempotent-intent" };
  const task = f.relay.enqueueTask(request); await until(() => f.specs[0].calls.length === 2, f.pulse);
  const duplicate = f.relay.enqueueTask({ ...request });
  assert.equal(duplicate.id, task.id); assert.equal(signal.aborted, false); assert.equal(f.relay.getTask(task.id).status, "running");
  release(); const result = await f.settle(task);
  assert.equal(result.status, "completed"); assert.equal(f.message(task).text, "first segment final segment");
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 1); assert.equal(f.specs[0].calls.length, 2);
});

test("new input accepted synchronously on continuation SSE prevents the next internal wire request", async t => {
  const f = await fixture(t, [{ plan: [{ text: "first partial", finish: "length" }, { text: "fresh boundary result" }] }]);
  let first, next, injected = false;
  const off = f.relay.subscribe(f.sessions[0].id, { write(chunk) {
    const marker = chunk.indexOf("data: "); if (marker < 0) return;
    const data = JSON.parse(chunk.slice(marker + 6).trim());
    if (!injected && first && data.session?.messages.some(message => message.taskId === first.id && message.outputContinuation?.active)) {
      injected = true; next = f.enqueue(0, "FRESH_BOUNDARY_INPUT");
    }
  } });
  t.after(off); first = f.enqueue(); await until(() => !!next, f.pulse);
  const [oldResult, newResult] = await Promise.all([f.settle(first), f.settle(next)]);
  assert.notEqual(oldResult.status, "completed"); assert.equal(oldResult.outputContinuation.reason, "new_input"); assert.equal(oldResult.outputContinuation.attempts, 0);
  assert.equal(newResult.status, "completed"); assert.equal(f.specs[0].calls.length, 2);
  assert.equal(JSON.stringify(f.specs[0].calls[1]).includes("FRESH_BOUNDARY_INPUT"), true);
  assert.equal(f.specs[0].adapters[0].session.messages.filter(message => message.role === "custom" && message.customType === "mh_output_continuation").length, 0);
});

test("concurrent sessions keep continuation attempts, budgets, text and usage isolated", async t => {
  const f = await fixture(t, [{ cap: 128000, plan: [{ text: "A partial ", finish: "length" }, { text: "A remainder" }] },
    { cap: 64000, plan: [{ text: "B complete" }] }]);
  const a = f.enqueue(0, "A_ORIGINAL"), b = f.enqueue(1, "B_ORIGINAL");
  const [ra, rb] = await Promise.all([f.settle(a), f.settle(b)]);
  assert.equal(ra.status, "completed"); assert.equal(rb.status, "completed"); assert.equal(ra.outputContinuation.attempts, 1); assert.equal(rb.outputContinuation.attempts, 0);
  assert.equal(f.specs[0].calls.length, 2); assert.equal(f.specs[1].calls.length, 1);
  assert.equal(f.message(a).text, "A partial A remainder"); assert.equal(f.message(b).text, "B complete");
  assert.equal(f.message(a).usage.outputTokens, 14); assert.equal(f.message(b).usage.outputTokens, 7);
  for (const payload of f.specs[0].calls) exactCap(payload, "openai-completions", 128000); exactCap(f.specs[1].calls[0], "openai-completions", 64000);
});

for (const version of [1, 2]) test(`frozen v${version} task retains zero automatic output continuations`, async t => {
  const f = await fixture(t, [{ plan: [{ text: "legacy partial", finish: "length" }] }]);
  const spec = f.specs[0];
  let snapshot;
  if (version === 1) snapshot = legacyPiContext(spec.source.models[0], spec.api, spec.source);
  else {
    snapshot = resolvePiContext({ ...spec.source.models[0], providerMetadata: spec.proof }, spec.api, undefined, spec.source);
    snapshot.version = 2; delete snapshot.outputContinuation;
    snapshot.requestOutputPolicy = { version: 1, api: spec.api, modelId: MODEL, mode: "upstream", maxTokens: null, basis: "upstream-default" };
  }
  const task = f.enqueue(0, ORIGINAL, snapshot), result = await f.settle(task);
  assert.equal(result.status, "failed"); assert.equal(result.errorCode, "PI_OUTPUT_TRUNCATED"); assert.equal(f.specs[0].calls.length, 1);
  assert.equal(result.outputContinuation.maxAttempts, 0); assert.equal(result.outputContinuation.attempts, 0);
  assert.equal(f.relay.getTask(task.id).input.piContextSnapshot.version, version);
});
