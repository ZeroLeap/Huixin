"use strict";

// Actual pinned SDK + actual custom tools + actual owned localhost HTTP.
// Every model response is an injected synthetic SSE fixture. No provider,
// search service, credentials, browser profile or daily instance is accessed.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const { createWebToolsHost } = require("../../app/lib/web-tools-host");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
assert.equal(detectPiRuntime(runtimePath).compatible, true, "web wire requires the exact installed SDK, not an implicit skip");
const MODEL = "synthetic-web-model";
function response(api, tool, args, completeText = "MODEL_READ_ACTUAL_SEARCH_AND_FETCH") {
  let rows;
  if (api === "openai-completions") rows = tool ? [
    { id: "fixture", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "web-call-" + tool, type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ] : [{ id: "fixture", choices: [{ index: 0, delta: { content: completeText }, finish_reason: null }] },
    { id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }];
  if (api === "openai-responses") {
    const item = tool ? { id: "fc_" + tool, type: "function_call", call_id: "web-call-" + tool, name: tool, arguments: JSON.stringify(args), status: "completed" }
      : { id: "msg_fixture", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: completeText, annotations: [] }] };
    rows = [{ type: "response.created", response: { id: "resp_fixture", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: tool ? { ...item, arguments: "", status: "in_progress" } : { ...item, content: [] } },
      tool ? { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: JSON.stringify(args) }
        : { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: completeText },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
  }
  if (api === "anthropic-messages") rows = [
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: "web-call-" + tool, name: tool, input: {} } : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(args) } : { type: "text_delta", text: completeText } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" }];
  return new Response(rows.map(row => (api === "openai-completions" ? "" : "event: " + row.type + "\n") + "data: " + JSON.stringify(row) + "\n\n").join("")
    + (api === "openai-completions" ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } });
}
for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) test(`${api} actual SDK schema -> host HTTP search/fetch -> result -> followup and native reload`, { timeout: 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-web-wire-")), project = path.join(root, "project"), sessions = path.join(root, "sessions");
  await fs.mkdir(project); await fs.mkdir(sessions);
  const requests = [], payloads = [], adapters = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url.startsWith("/search?")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ url: "http://public.example:" + server.address().port + "/article", title: "Actual local source", content: "ACTUAL_SEARCH_HOST_FACT" }] }));
    } else { res.writeHead(200, { "content-type": "text/plain" }); res.end("ACTUAL_FETCH_HOST_FACT"); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const source = { id: "source-a", revision: 1, api, baseUrl: "https://synthetic.invalid/v1", apiKey: "synthetic-not-a-real-key",
    models: [{ id: MODEL, reasoning: { mode: "disabled" }, input: ["text"],
      ...(api === "anthropic-messages" ? { outputBudget: { mode: "explicit", maxTokens: 1024 } } : {}) }] };
  const webHost = createWebToolsHost({ resolveBinding: () => ({ sourceId: source.id, revision: source.revision, endpoint: source.baseUrl, api,
    provider: "unknown", model: MODEL, adapterVersion: "pi-sdk-1.4.0" }),
    configuration: { search: { enabled: true, endpoint: "http://127.0.0.1:" + server.address().port + "/search" }, fetch: { enabled: true } },
    allowLoopbackTest: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
  t.after(async () => {
    for (const adapter of adapters.reverse()) await adapter.close(); webHost.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    const absolute = await fs.realpath(root), temp = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(absolute), temp); assert.match(path.basename(absolute), /^mh-web-wire-/);
    await fs.rm(absolute, { recursive: true, force: true });
  });
  function createAdapter() {
    const adapter = new PiSdkAdapter({ runtimePath, cwd: project, projectRoot: project, sessionRoot: sessions, mhSessionId: "session-a",
      modelSource: source, model: MODEL, executionMode: "read-only", webTools: webHost.forSession("session-a"),
      getToolExecutionContext: () => ({ taskId: "task-a" }),
      recoveryTransport: { fetch: async (url, init) => {
        assert.equal(new URL(url).hostname, "synthetic.invalid");
        const payload = JSON.parse(init.body); payloads.push(payload);
        const names = payload.tools.map(tool => api === "openai-completions" ? tool.function.name : tool.name);
        assert.ok(names.includes("mh_web_search")); assert.ok(names.includes("mh_web_fetch"));
        if (payloads.length === 1) return response(api, "mh_web_search", { query: "actual current synthetic query", requireFresh: true });
        if (payloads.length === 2) {
          assert.match(JSON.stringify(payload), /ACTUAL_SEARCH_HOST_FACT/); assert.match(JSON.stringify(payload), /retrievedAt/);
          return response(api, "mh_web_fetch", { url: "http://public.example:" + server.address().port + "/article", requireFresh: true });
        }
        assert.match(JSON.stringify(payload), /ACTUAL_SEARCH_HOST_FACT/); assert.match(JSON.stringify(payload), /ACTUAL_FETCH_HOST_FACT/);
        return response(api, null, null, payloads.length > 3 ? "MODEL_READ_RESTORED_OWNED_WEB_FACTS" : undefined);
      } } });
    adapters.push(adapter); return adapter;
  }
  const adapter = createAdapter(); await adapter.start(); const created = await adapter.sessionNew();
  const output = await adapter.sessionPrompt({ sessionId: created.sessionId, text: "Use configured web tools for this synthetic request, then cite returned URLs." });
  assert.equal(output.status, "completed"); assert.equal(output.text, "MODEL_READ_ACTUAL_SEARCH_AND_FETCH");
  assert.equal(payloads.length, 3); assert.equal(requests.length, 2);
  const events = adapter.events.map(event => event.params?.normalized).filter(event => event?.kind === "tool_result" && event.result?.details?.web);
  assert.equal(events.length, 2); assert.equal(events[0].result.details.web.ownerSessionId, "session-a");
  assert.equal(events[1].result.details.web.results[0].content, "ACTUAL_FETCH_HOST_FACT");
  await adapter.close(); const restored = createAdapter(); await restored.start(); await restored.sessionLoad({ sessionId: created.sessionId });
  const followup = await restored.sessionPrompt({ sessionId: created.sessionId, text: "Continue from the already retrieved facts; do not fetch again." });
  assert.equal(followup.status, "completed"); assert.equal(followup.text, "MODEL_READ_RESTORED_OWNED_WEB_FACTS");
  assert.equal(payloads.length, 4); assert.equal(requests.length, 2, "native reload reuses actual stored tool evidence without another host request");
});
