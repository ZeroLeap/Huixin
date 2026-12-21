"use strict";
// Real pinned SDK + real read-only host tool round trips. Only synthetic model
// responses and temp files; no sockets, model calls, auth discovery or history.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { pathToFileURL } = require("node:url");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const { resolvePiContext } = require("../../app/lib/pi-context-policy");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const MODEL = "synthetic-prefix-model";

function response(api, sequence, tool = false) {
  const call = "prefix-call-" + sequence, args = JSON.stringify({ path: "." }); let rows;
  if (api === "openai-completions") rows = [
    { id: "synthetic", choices: [{ index: 0, delta: tool ? { tool_calls: [{ index: 0, id: call, type: "function", function: { name: "mh_list_directory", arguments: args } }] } : { content: "synthetic-completed" }, finish_reason: null }] },
    { id: "synthetic", choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } } },
  ];
  if (api === "openai-responses") {
    const item = tool ? { id: "fc_" + sequence, type: "function_call", call_id: call, name: "mh_list_directory", arguments: args, status: "completed" }
      : { id: "msg_" + sequence, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "synthetic-completed", annotations: [] }] };
    rows = [{ type: "response.created", response: { id: "resp_" + sequence, status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: tool ? { ...item, arguments: "", status: "in_progress" } : { ...item, content: [] } },
      tool ? { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: args }
        : { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: "synthetic-completed" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_" + sequence, status: "completed", output: [item], usage: { input_tokens: 100, output_tokens: 1, total_tokens: 101, input_tokens_details: { cached_tokens: 0 } } } }];
  }
  if (api === "anthropic-messages") rows = [
    { type: "message_start", message: { id: "msg_" + sequence, type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: call, name: "mh_list_directory", input: {} } : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: args } : { type: "text_delta", text: "synthetic-completed" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" }];
  return new Response(rows.map(row => `${api === "openai-completions" ? "" : `event: ${row.type}\n`}data: ${JSON.stringify(row)}\n\n`).join("")
    + (api === "openai-completions" ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } });
}
function withoutMarkers(value) {
  if (Array.isArray(value)) return value.map(withoutMarkers);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control").map(([key, item]) => [key, withoutMarkers(item)]));
  return value;
}
const messages = (api, payload) => api === "openai-responses" ? payload.input : payload.messages;
const system = (api, payload) => {
  if (api === "anthropic-messages") return payload.system;
  if (api === "openai-responses" && payload.instructions !== undefined) return payload.instructions;
  return messages(api, payload).filter(message => ["system", "developer"].includes(message.role));
};

async function fixture(t, api, retention, ambient = "short", baseUrl = "https://synthetic.invalid/v1") {
  assert.equal(detectPiRuntime(runtimePath).compatible, true);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-cache-prefix-")), project = path.join(root, "project"), sessions = path.join(root, "sessions");
  await fs.mkdir(project); await fs.mkdir(sessions); await fs.writeFile(path.join(project, "fact.txt"), "SYNTHETIC_DIRECTORY_FACT");
  const adapters = [], payloads = [], streamOptions = [];
  const savedFetch = globalThis.fetch; let externalAttempts = 0;
  globalThis.fetch = async () => { externalAttempts++; throw Error("NO_EXTERNAL_NETWORK"); };
  t.after(async () => {
    try { for (const adapter of adapters.reverse()) await adapter.close(); } finally {
      globalThis.fetch = savedFetch; assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
      assert.match(path.basename(root), /^mh-cache-prefix-/); await fs.rm(root, { recursive: true, force: true });
    }
    assert.equal(externalAttempts, 0);
  });
  const sdk = await import(pathToFileURL(runtimePath).href);
  // Supply the SDK's documented scoped provider-env seam. This simulates a
  // known ambient setting without reading/changing the process environment.
  const sdkLoader = async () => ({ ...sdk, ModelRuntime: { create: async options => {
    const runtime = await sdk.ModelRuntime.create(options);
    for (const name of ["stream", "streamSimple"]) {
      const original = runtime[name].bind(runtime);
      runtime[name] = (model, context, opts = {}) => { streamOptions.push({ cacheRetention: opts.cacheRetention, sessionId: opts.sessionId });
        return original(model, context, { env: { PI_CACHE_RETENTION: ambient }, ...opts }); };
    }
    return runtime;
  } } });
  const source = { id: "synthetic-prefix-source", revision: 1, api, baseUrl, apiKey: "SYNTHETIC_ONLY",
    models: [{ id: MODEL, input: ["text"], reasoning: { mode: "disabled" }, outputBudget: { mode: "explicit", maxTokens: 1024 } }] };
  const create = () => {
    const adapter = new PiSdkAdapter({ runtimePath, sdkLoader, cwd: project, projectRoot: project, sessionRoot: sessions, modelSource: source, model: MODEL,
      mhSessionId: "synthetic-mh-prefix-owner", sourceConnectionId: source.id,
      ...(retention === undefined ? {} : { cacheRetention: retention }),
      piContextSnapshot: resolvePiContext(source.models[0], api, { contextWindow: 32768, autoCompactEnabled: false }, source),
      recoveryTransport: { fetch: async (_url, init) => {
        const payload = JSON.parse(init.body); payloads.push(payload);
        if (payloads.length === 2 || payloads.length === 3) assert.match(JSON.stringify(payload), /fact\.txt/, "actual host tool result returns to the next model request");
        return response(api, payloads.length, payloads.length <= 2);
      } } });
    adapters.push(adapter); return adapter;
  };
  return { create, payloads, streamOptions };
}

for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) {
  test(`${api} replaces the native system profile per turn and clears it across resume`, async t => {
    const f = await fixture(t, api, "short"), adapter = f.create();
    await adapter.start();
    const { sessionId } = await adapter.sessionNew();
    const first = await adapter.sessionPrompt({ sessionId, text: "Use the available directory tool.", systemProfile: "SYNTHETIC_PROFILE_ONE" });
    assert.equal(first.status, "completed");
    assert.equal(f.payloads.length, 3, "tool followups used the same frozen profile");
    for (const payload of f.payloads) {
      const actual = JSON.stringify(system(api, payload));
      assert.match(actual, /SYNTHETIC_PROFILE_ONE/);
      assert.ok(actual.length > 300, "original system instructions remain present");
      const user = messages(api, payload).filter(message => message.role === "user");
      assert.doesNotMatch(JSON.stringify(user), /SYNTHETIC_PROFILE/);
    }
    await adapter.sessionPrompt({ sessionId, text: "Next.", systemProfile: "SYNTHETIC_PROFILE_TWO" });
    assert.match(JSON.stringify(system(api, f.payloads.at(-1))), /SYNTHETIC_PROFILE_TWO/);
    assert.doesNotMatch(JSON.stringify(f.payloads.at(-1)), /SYNTHETIC_PROFILE_ONE/);
    await adapter.close();
    const restored = f.create();
    await restored.start();
    await restored.sessionLoad({ sessionId });
    await restored.sessionPrompt({ sessionId, text: "Resume with preferences disabled." });
    assert.doesNotMatch(JSON.stringify(f.payloads.at(-1)), /SYNTHETIC_PROFILE/);
    assert.deepEqual(f.payloads[0].tools, f.payloads.at(-1).tools);
  });
  test(`${api} preserves system/tools/order/native cache identity across tools, turns and reload`, async t => {
    const f = await fixture(t, api, "short"), adapter = f.create(); await adapter.start(); const { sessionId } = await adapter.sessionNew();
    const first = await adapter.sessionPrompt({ sessionId, text: "List the synthetic project twice, then finish." });
    assert.equal(first.status, "completed"); assert.equal(f.payloads.length, 3);
    await adapter.sessionPrompt({ sessionId, text: "Continue using the already returned facts." });
    const observations = [...new Map(adapter.events.map(event => event.params?.normalized).filter(event => event?.kind === "request_observation")
      .map(event => [event.observation.requestId, event.observation])).values()];
    assert.equal(observations.length, 4); assert.equal(observations[0].prefix.drift.comparable, false);
    for (let index = 1; index < observations.length; index++) {
      const previous = observations[index - 1], current = observations[index];
      assert.equal(current.identity.provider, adapter.provider); assert.ok(current.identity.cacheNamespaceHash);
      assert.equal(current.identity.cacheNamespaceHash, previous.identity.cacheNamespaceHash);
      assert.equal(current.prefix.systemHash, previous.prefix.systemHash); assert.equal(current.prefix.toolsHash, previous.prefix.toolsHash);
      assert.equal(current.prefix.drift.comparable, true); assert.equal(current.prefix.drift.firstChangedRegion, "history");
      assert.equal(current.prefix.drift.cacheKeyChanged, false); assert.equal(current.prefix.drift.cacheControlOnly, false);
      assert.equal(current.prefix.segmentLengths.complete, true);
      assert.equal(current.prefix.drift.semanticCommonPrefixMessages, previous.prefix.messageCount,
        "known protocol cache checkpoints do not count as rewritten conversation content");
      assert.equal(current.prefix.drift.cacheCheckpointsChanged, api === "anthropic-messages");
      if (api !== "anthropic-messages") {
        assert.equal(current.prefix.drift.firstChangedMessageIndex, previous.prefix.messageCount);
        assert.equal(current.prefix.drift.stableHistoryUtf8Bytes, previous.prefix.segmentLengths.historyUtf8Bytes);
      }
    }
    assert.equal(JSON.stringify(observations).includes(sessionId), false, "namespace/native cache key stays inside the HMAC boundary");
    await adapter.close(); const restored = f.create(); await restored.start(); await restored.sessionLoad({ sessionId });
    await restored.sessionPrompt({ sessionId, text: "Continue the same synthetic session after reload." });
    const restoredObservation = restored.events.map(event => event.params?.normalized).filter(event => event?.kind === "request_observation").at(-1).observation;
    assert.equal(restoredObservation.prefix.drift.comparable, false, "a new observer runtime cannot borrow its predecessor's HMAC baseline");
    assert.equal(f.payloads.length, 5);
    for (let index = 1; index < f.payloads.length; index++) {
      assert.deepEqual(system(api, f.payloads[index]), system(api, f.payloads[0])); assert.deepEqual(f.payloads[index].tools, f.payloads[0].tools);
      const previous = withoutMarkers(messages(api, f.payloads[index - 1])), current = withoutMarkers(messages(api, f.payloads[index]));
      assert.deepEqual(current.slice(0, previous.length), previous, "conversation prefix is append-only, apart from SDK cache checkpoints");
    }
    for (const opts of f.streamOptions) assert.equal(opts.sessionId, sessionId);
    if (api === "openai-responses") for (const payload of f.payloads) assert.equal(payload.prompt_cache_key, sessionId);
    if (api === "openai-completions") assert.ok(f.payloads.every(payload => !Object.hasOwn(payload, "prompt_cache_key")), "custom chat short cache does not blindly add unsupported compatibility fields");
    assert.equal(first.usage.cacheAccounting.cachedInputTokens, 0, "synthetic wire structure never manufactures a cache hit");
    if (api === "openai-responses") {
      const other = f.create(); await other.start(); const next = await other.sessionNew();
      await other.sessionPrompt({ sessionId: next.sessionId, text: "Synthetic independent session." });
      assert.notEqual(next.sessionId, sessionId); assert.equal(f.payloads.at(-1).prompt_cache_key, next.sessionId);
    }
  });
  for (const retention of [undefined, "none", "long"]) test(`${api} trusted retention ${retention ?? "default short"} is explicit at the real SDK fetch boundary`, async t => {
    const f = await fixture(t, api, retention, retention === undefined ? "long" : "short"), adapter = f.create(); await adapter.start(); const { sessionId } = await adapter.sessionNew();
    await adapter.sessionPrompt({ sessionId, text: "Synthetic retention roundtrip." });
    const expected = retention ?? "short";
    for (const payload of f.payloads) {
      const serialized = JSON.stringify(payload);
      if (api === "anthropic-messages") {
        assert.equal(serialized.includes('"cache_control"'), expected !== "none");
        assert.equal(serialized.includes('"ttl":"1h"'), expected === "long");
      } else {
        assert.equal(payload.prompt_cache_retention, expected === "long" ? "24h" : undefined);
        assert.equal(payload.prompt_cache_key, expected !== "none" && (api === "openai-responses" || expected === "long") ? sessionId : undefined);
      }
    }
    assert.ok(f.streamOptions.every(opts => opts.cacheRetention === expected), "ambient SDK preference cannot silently replace the trusted runtime policy");
    if (retention === "long") {
      // Compaction uses the same streamSimple boundary with an explicit none.
      // Preserve its own routing identity and cache opt-out rather than replace
      // them with ordinary session settings. The acceptance suite also exercises
      // the full manual-compaction journey.
      const stream = adapter.modelRuntime.streamSimple(adapter.model, { messages: [{ role: "user", content: [{ type: "text", text: "Synthetic summary request." }], timestamp: 1 }] },
        { cacheRetention: "none", sessionId: "synthetic-summary-routing" });
      await stream.result();
      const payload = f.payloads.at(-1);
      assert.equal(payload.prompt_cache_key, undefined); assert.equal(payload.prompt_cache_retention, undefined);
      assert.equal(JSON.stringify(payload).includes('"cache_control"'), false);
      assert.equal(f.streamOptions.at(-1).cacheRetention, "none"); assert.equal(f.streamOptions.at(-1).sessionId, "synthetic-summary-routing");
    }
  });
}

test("explicit long never forces unsupported retention fields past SDK compatibility", async t => {
  // A recognized incompatible endpoint name is parsed only; all HTTP still
  // terminates in the same injected synthetic fetch, never this public host.
  const f = await fixture(t, "openai-completions", "long", "short", "https://api.together.xyz/v1"), adapter = f.create();
  await adapter.start(); const { sessionId } = await adapter.sessionNew(); await adapter.sessionPrompt({ sessionId, text: "Synthetic compatibility check." });
  for (const payload of f.payloads) { assert.equal(payload.prompt_cache_key, undefined); assert.equal(payload.prompt_cache_retention, undefined); }
});

test("invalid runtime cache retention is rejected without constructing an SDK or contacting any provider", () => {
  for (const cacheRetention of ["auto", "24h", "", false, {}, []]) assert.throws(() => new PiSdkAdapter({ cacheRetention }), { code: "PI_CACHE_RETENTION_INVALID" });
});

test("SDK native binding passes the stable projection policy to its immutable evidence store", async t => {
  const f = await fixture(t, "openai-completions", "short"), adapter = f.create(); await adapter.start(); await adapter.sessionNew();
  const proof = await adapter.toolEvidence.capture({ toolCallId: "synthetic-policy-call", toolName: "mh_read_file", turnId: "synthetic-turn",
    result: { content: [{ type: "text", text: "SYNTHETIC_POLICY_TEXT" }] } });
  assert.deepEqual(proof.projectionPolicy, { version: 1, mode: "stable-v1", maxChars: 16384 });
});

test("invalid runtime tool-result projection is rejected before SDK construction", () => {
  for (const toolResultProjection of ["auto", "stable", "", false, {}, []]) assert.throws(() => new PiSdkAdapter({ toolResultProjection }), { code: "PI_TOOL_PROJECTION_INVALID" });
});

test("SDK coverage distinguishes first stable preview, unchanged full text, legacy age trimming and mixed records", async t => {
  const f = await fixture(t, "openai-completions", "short"), adapter = f.create(); await adapter.start(); await adapter.sessionNew();
  const large = "SYNTHETIC_PROJECTION_TEXT_".repeat(1000), content = text => [{ type: "text", text }];
  const proof = await adapter.toolEvidence.capture({ toolCallId: "stable-call", toolName: "mh_read_file", turnId: "synthetic-turn", result: { content: content(large) } });
  for (const item of [
    { stable: large, legacy: false, reasons: ["tool_result_stable_projection"] },
    { stable: "small synthetic text", legacy: false, reasons: [] },
    { stable: null, legacy: true, reasons: ["old_tool_result_compacted"] },
    { stable: large, legacy: true, reasons: ["tool_result_stable_projection", "old_tool_result_compacted"] },
  ]) {
    const messages = [{ role: "user", content: "one" },
      { role: "assistant", content: [{ type: "toolCall", id: "stable-call", name: "mh_read_file", arguments: { path: "fact.txt" } },
        { type: "toolCall", id: "legacy-call", name: "mh_read_file", arguments: { path: "old.txt" } }] },
      ...(item.stable === null ? [] : [{ role: "toolResult", toolName: "mh_read_file", toolCallId: "stable-call", content: content(item.stable), details: { toolEvidence: proof } }]),
      ...(item.legacy ? [{ role: "toolResult", toolName: "mh_read_file", toolCallId: "legacy-call", content: content(large) }] : []),
      ...["two", "three", "four"].map(text => ({ role: "user", content: text }))];
    await adapter.session.agent.transformContext(messages);
    assert.deepEqual(adapter._contextCoverage.reasons, item.reasons);
    assert.equal(adapter._contextCoverage.omittedToolResults, item.reasons.length);
  }
});

test("compaction provenance marks an attempted summary separately and consumes a successful boundary only at the next fetch", async () => {
  const adapter = new PiSdkAdapter({ mhSessionId: "synthetic-owner" });
  adapter.sessionId = "synthetic-native"; adapter.turnId = "synthetic-turn"; adapter.provider = "synthetic-provider"; adapter.currentModel = MODEL;
  adapter.source = { id: "synthetic-source", revision: 1, api: "openai-completions" }; adapter._startCacheObservation();
  const fetch = adapter.requestObservation.wrapFetch(async () => response("openai-completions", 1));
  const send = async () => { const result = await fetch("synthetic", { body: JSON.stringify({ model: MODEL, messages: [] }) }); await result.text(); return adapter.requestObservation.snapshot().at(-1); };
  try {
    adapter._sdkEvent({ type: "compaction_start", reason: "manual" });
    const summaryBody = await fetch("synthetic", { body: JSON.stringify({ model: MODEL, messages: [] }) });
    const summary = adapter.requestObservation.snapshot().at(-1); assert.deepEqual(summary.declaredChangeReasons, ["compaction_request"]);
    adapter._sdkEvent({ type: "compaction_end", aborted: false, result: { summary: "synthetic compacted summary", tokensBefore: 100 } });
    await summaryBody.text();
    assert.equal(adapter._pendingContextCompacted, true, "late body observations from the summary request cannot consume its later commit");
    adapter.turnId = "synthetic-no-request"; adapter._startCacheObservation();
    assert.equal(adapter._pendingContextCompacted, true, "starting an operation without a fetch cannot consume its boundary evidence");
    const next = await send(); assert.deepEqual(next.declaredChangeReasons, ["context_compacted"]);
    assert.equal(adapter._pendingContextCompacted, false); assert.deepEqual((await send()).declaredChangeReasons, []);
    adapter._sdkEvent({ type: "compaction_start", reason: "manual" });
    adapter._sdkEvent({ type: "compaction_end", aborted: true });
    assert.deepEqual((await send()).declaredChangeReasons, [], "cancelled compaction cannot claim a committed boundary");
  } finally { adapter.requestObservation.close(); }
});
