"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createWebTools } = require("../adapters/pi-web-tools");
const { createWebToolsHost } = require("../../app/lib/web-tools-host");
const binding = { sourceId: "source-a", revision: 1, endpoint: "https://synthetic.invalid/v1", api: "openai-completions",
  provider: "unknown", model: "synthetic-model", adapterVersion: "pi-sdk-1.4.0" };
const context = id => ({ sessionId: "session-a", nativeSessionId: "native-a", turnId: "turn-a", taskId: "task-a", toolCallId: id });
test("web tool schemas are registered only for configured host capabilities", () => {
  assert.deepEqual(createWebTools(), []);
  const disabled = createWebToolsHost({ resolveBinding: () => binding });
  assert.deepEqual(createWebTools({ host: disabled.forSession("session-a"), getContext: context }), []); disabled.close();
  const configured = createWebToolsHost({ resolveBinding: () => binding, configuration: { fetch: { enabled: true }, search: { enabled: true, endpoint: "https://search.example/search" } } });
  const tools = createWebTools({ host: configured.forSession("session-a"), getContext: context });
  assert.deepEqual(tools.map(tool => tool.name), ["mh_web_search", "mh_web_fetch"]);
  for (const tool of tools) {
    assert.equal(tool.parameters.additionalProperties, false);
    for (const key of ["sourceId", "ownerSessionId", "headers", "apiKey", "credentialRef"]) assert.equal(Object.hasOwn(tool.parameters.properties, key), false);
  }
  configured.close();
});
test("model-visible web tool performs actual host HTTP and returns owned citations in SDK content/details", async t => {
  let requests = 0;
  const server = http.createServer((_req, res) => { requests++; res.writeHead(200, { "content-type": "text/plain" }); res.end("ACTUAL_HOST_RESULT"); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const h = createWebToolsHost({ resolveBinding: () => binding, configuration: { fetch: { enabled: true } }, allowLoopbackTest: true });
  t.after(async () => { h.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const tool = createWebTools({ host: h.forSession("session-a"), getContext: context })[0];
  const result = await tool.execute("actual-call", { url: "http://127.0.0.1:" + server.address().port });
  assert.equal(requests, 1); assert.equal(result.isError, false);
  const delivered = JSON.parse(result.content[0].text);
  assert.equal(delivered.results[0].content, "ACTUAL_HOST_RESULT");
  assert.equal(delivered.ownerSessionId, "session-a"); assert.equal(delivered.callId, "actual-call");
  assert.equal(delivered.citations[0].url, delivered.results[0].url);
  assert.deepEqual(result.details.web, delivered);
});
test("web tools reject owner/source override and stale or cancelled native scope before HTTP", async t => {
  let requests = 0;
  const server = http.createServer((_req, res) => { requests++; res.end(); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const h = createWebToolsHost({ resolveBinding: () => binding, configuration: { fetch: { enabled: true } }, allowLoopbackTest: true });
  t.after(async () => { h.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = "http://127.0.0.1:" + server.address().port, tool = createWebTools({ host: h.forSession("session-a"), getContext: context })[0];
  await assert.rejects(tool.execute("1", { url, ownerSessionId: "other" }), error => error.code === "WEB_INPUT_INVALID");
  const stale = createWebTools({ host: h.forSession("session-a"), getContext: () => context("other-id") })[0];
  await assert.rejects(stale.execute("2", { url }), error => error.code === "WEB_OWNER_INVALID");
  const controller = new AbortController(); controller.abort();
  await assert.rejects(tool.execute("3", { url }, controller.signal), error => error.code === "ABORT_ERR");
  assert.equal(requests, 0);
});
