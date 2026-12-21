"use strict";
// Exact stored-projection references, private localhost HTTP and real MCP wire.
// Synthetic sessions only; no Relay, CLI, browser, credentials or external service.
const test = require("node:test"), assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const http = require("node:http");
const { createContextEvidenceHost } = require("../lib/context-evidence-host");
const { ContextEvidenceProxy, runContextEvidenceStdio } = require("../lib/context-evidence-mcp");
const { createContextEvidenceTools } = require("../../probes/adapters/pi-context-evidence-tools");
const { planExecutionEvidence, readContextEvidence } = require("../lib/context-evidence");
const { redact } = require("../../probes/lib/redact");
const tick = () => new Promise(resolve => setImmediate(resolve));
function reference(session) {
  const record = planExecutionEvidence({ session, messages: session.messages, maxChars: 12000 }).coverage.references.find(record => record.toolCallId);
  return "mh-context-evidence:?" + new URLSearchParams({ ownerSessionId: record.ownerSessionId, messageId: record.messageId, toolCallId: record.toolCallId, revision: record.revision });
}
function fixture(t, options = {}) {
  const make = id => ({ id, project: "/synthetic/" + id, messages: [{ id: "message-" + id, role: "agent", taskId: "task-" + id,
    execution: { items: [{ id: "tool-" + id, type: "execute", status: "failed", output: ("ORIGINAL_" + id + "_").repeat(1400), rawInput: "PRIVATE_ARGUMENTS", headers: { authorization: "PRIVATE_HEADER" } }] } }] });
  const sessions = new Map([["a", make("a")], ["b", make("b")]]);
  const calls = [];
  const host = createContextEvidenceHost({ getSession: id => sessions.get(id), readEvidence: (s, params) => { calls.push({ owner: s.id, params }); return readContextEvidence(s, params); }, ...options });
  t.after(() => host.close());
  return { host, sessions, calls, ref: id => reference(sessions.get(id)) };
}
function proxyFrom(descriptor) {
  return new ContextEvidenceProxy({ url: descriptor.codex.env.MH_CONTEXT_EVIDENCE_BRIDGE_URL, token: descriptor.codex.env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN });
}
test("opening a second client after five quiet minutes keeps the original browser and answer channel usable", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const calls = [];
  const f = fixture(t, { resourceToolsForSession: () => ({
    supportsAskUser: () => true,
    call: name => { calls.push(name); return { done: true }; },
  }) });
  const handle = f.host.forSession("a"), descriptor = await handle.integration();
  const first = proxyFrom(descriptor), second = proxyFrom(descriptor);
  try {
    await first.attach();
    await first.resource("mh_browse", { op: "snapshot" });
    now += 300001; // OS sleep or a paused event loop can delay heartbeat timers.
    assert.deepEqual(handle.connectionStatus(), { attached: false });
    await second.attach();
    await first.resource("mh_browse", { op: "snapshot" });
    await first.resource("huixin_ask_user", { questions: [{ title: "Continue?" }] });
    await assert.rejects(first.read({ reference: f.ref("b") }), { statusCode: 403 });
    assert.deepEqual(calls, ["mh_browse", "mh_browse", "huixin_ask_user"]);
  } finally { await Promise.all([first.detach(), second.detach()]); }
});
test("idle stdio heartbeats preserve a reported answer channel without replay, reattachment or extra grants", async t => {
  let now = Date.now(), allowed = true;
  t.mock.method(Date, "now", () => now);
  const timers = new Set();
  t.mock.method(globalThis, "setInterval", (fn, ms) => {
    assert.ok(ms >= 30000 && ms < 300000);
    const timer = { fn, ms, unref() { this.unreferenced = true; } };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", timer => timers.delete(timer));
  const f = fixture(t, { resourceToolsForSession: () => ({
    supportsAskUser: () => allowed, call: () => assert.fail("heartbeat dispatched a tool"),
  }) });
  const handle = f.host.forSession("a"), descriptor = await handle.integration();
  const client = proxyFrom(descriptor), input = new PassThrough(), output = new PassThrough();
  const transport = runContextEvidenceStdio({ input, output, client });
  try {
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n");
    await transport.drained();
    assert.equal(timers.size, 1);
    const [timer] = timers;
    assert.equal(timer.unreferenced, true);
    for (let elapsed = 0; elapsed < 360000; elapsed += timer.ms) {
      now += timer.ms;
      await timer.fn();
    }
    assert.deepEqual(handle.connectionStatus(), { attached: true, askUser: true });
    assert.equal(f.calls.length, 0);
    await assert.rejects(client.call("heartbeat", { arbitrary: true }), { statusCode: 400 });
    await transport.close();
    assert.equal(timers.size, 0);
    assert.deepEqual(handle.connectionStatus(), { attached: false });
    await assert.rejects(client.call("heartbeat"), { statusCode: 410 });
    allowed = false;
    const other = proxyFrom(descriptor);
    await other.attach();
    allowed = true;
    const [otherTimer] = timers;
    await otherTimer.fn();
    assert.deepEqual(handle.connectionStatus(), { attached: true });
    assert.equal((await other.call("attach")).askUser, undefined);
    await handle.close();
    await otherTimer.fn();
    assert.equal(timers.size, 0);
    await assert.rejects(other.attach(), { statusCode: 410 });
    await assert.rejects(other.read({ reference: f.ref("a") }), e => [403, 410].includes(e.statusCode));
    await other.detach();
  } finally { await transport.close(); }
});
test("at capacity protect in-flight reads and questions, then reclaim one stale channel without replay", async t => {
  let now = Date.now(), questions = 0;
  t.mock.method(Date, "now", () => now);
  const reading = Promise.withResolvers(), asking = Promise.withResolvers(), gate = Promise.withResolvers();
  const f = fixture(t, {
    readEvidence: async (session, params) => { reading.resolve(); await gate.promise; return readContextEvidence(session, params); },
    resourceToolsForSession: () => ({ supportsAskUser: () => true,
      async call() { questions++; asking.resolve(); await gate.promise; return { ok: true }; } }),
  });
  const handle = f.host.forSession("a"), descriptor = await handle.integration();
  const clients = Array.from({ length: 33 }, () => proxyFrom(descriptor));
  const [reader, asker, oldest, next] = clients;
  const pending = [];
  try {
    await reader.attach(); await asker.attach();
    pending.push(reader.read({ reference: f.ref("a"), limit: 8 }));
    pending.push(asker.resource("huixin_ask_user", { questions: [{ title: "Proceed?" }] }));
    await Promise.all([reading.promise, asking.promise]);
    now += 60000;
    for (const p of clients.slice(2, 32)) { await p.attach(); now++; }
    now += 245000;
    await assert.rejects(clients[32].attach(), { statusCode: 409, code: "CONTEXT_EVIDENCE_BUSY" });
    gate.resolve();
    const [page, response] = await Promise.all(pending);
    assert.equal(page.text.length, 8);
    assert.deepEqual(response, { ok: true });
    now += 60000;
    await clients[32].attach();
    await assert.rejects(oldest.resource("mh_browse", { op: "snapshot" }), { statusCode: 410, code: "CONTEXT_EVIDENCE_CLOSED" });
    assert.equal((await next.read({ reference: f.ref("a"), limit: 8 })).text.length, 8);
    assert.equal(questions, 1);
  } finally {
    gate.resolve();
    await Promise.allSettled(pending);
    await Promise.all(clients.map(p => p.detach()));
  }
});
test("model tools expose only bounded reference retrieval and Pi reads the exact old projection", async t => {
  const f = fixture(t), handle = f.host.forSession("a"), tools = createContextEvidenceTools({ host: handle });
  assert.deepEqual(createContextEvidenceTools(), []); assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "mh_read_context_evidence");
  assert.deepEqual(Object.keys(tools[0].parameters.properties), ["reference", "offset", "limit"]);
  const result = await tools[0].execute("call", { reference: f.ref("a"), offset: 0, limit: 200 });
  assert.equal(result.details.retrieved, true); assert.equal(result.details.ownerSessionId, "a");
  assert.match(result.details.text, /ORIGINAL_a/); assert.equal(result.details.text.length, 200);
  assert.ok(result.details.nextOffset > 0); assert.equal(result.details.rawResultCompleteness, "unknown");
  assert.equal(result.details.retrieval.tool, "mh_read_context_evidence");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ARGUMENTS|PRIVATE_HEADER/);
  const oldRef = f.ref("a"); f.sessions.get("a").messages[0].execution.items[0].output = "NEW_VERSION";
  await assert.rejects(handle.read({ reference: oldRef }), error => error.statusCode === 409);
});
test("foreign owners and model-selected scope/path parameters are rejected before reading", async t => {
  const f = fixture(t), handle = f.host.forSession("a");
  await assert.rejects(handle.read({ reference: f.ref("b") }), error => error.statusCode === 403);
  for (const params of [{ reference: f.ref("a"), path: "/synthetic/secret" }, { reference: f.ref("a"), ownerSessionId: "b" },
    { reference: "http://127.0.0.1/anything" }, { reference: f.ref("a") + "&ownerSessionId=b" }, { reference: f.ref("a") + "&url=http://foreign.invalid" },
    { reference: f.ref("a"), offset: -1 }, { reference: f.ref("a"), limit: 8193 }]) {
    await assert.rejects(handle.read(params), error => error.statusCode === 400);
  }
  assert.equal(f.calls.length, 0);
});
test("an explicit exact-reference owner resolver permits only the trusted team binding", async t => {
  let accepted;
  const f = fixture(t, { resolveAllowedOwner: (requester, binding) => requester.id === "a" && binding.revision === accepted && binding.ownerSessionId === "b" ? f.sessions.get("b") : null });
  accepted = new URLSearchParams(f.ref("b").slice("mh-context-evidence:?".length)).get("revision");
  const result = await f.host.forSession("a").read({ reference: f.ref("b"), limit: 256 });
  assert.equal(result.ownerSessionId, "b"); assert.equal(result.retrieval.requesterSessionId, "a");
  accepted = null;
  await assert.rejects(f.host.forSession("a").read({ reference: f.ref("b") }), error => error.statusCode === 403);
});
test("private bridge descriptors isolate owners, hide tokens from argv/public records and revoke on close", async t => {
  const f = fixture(t), a = f.host.forSession("a"), b = f.host.forSession("b");
  const da = await a.integration(), db = await b.integration();
  const token = da.codex.env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN;
  assert.notEqual(token, db.codex.env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN);
  assert.equal(da.acp.name, "mh_context_evidence");
  assert.equal(da.codex.args.some(arg => arg.includes(token)), false);
  assert.equal(JSON.stringify([...f.sessions.values()]).includes(token), false);
  assert.equal(JSON.stringify(redact(da)).includes(token), false);
  const pa = proxyFrom(da); await pa.attach();
  assert.equal((await pa.read({ reference: f.ref("a"), limit: 64 })).text.length, 64);
  await assert.rejects(pa.read({ reference: f.ref("b") }), error => error.statusCode === 403);
  await f.host.closeSession("a");
  await assert.rejects(pa.read({ reference: f.ref("a") }), error => [403, 410].includes(error.statusCode));
  await assert.rejects(a.read({ reference: f.ref("a") }), error => error.statusCode === 410);
  const pb = proxyFrom(db); await pb.attach(); assert.equal((await pb.read({ reference: f.ref("b"), limit: 16 })).ownerSessionId, "b"); await pb.detach();
});
test("MCP tools/list and tools/call retrieve over the same private bridge; EOF only detaches", async t => {
  const f = fixture(t), handle = f.host.forSession("a"), descriptor = await handle.integration();
  // A configured descriptor alone is not evidence that the native model client connected.
  assert.deepEqual(handle.connectionStatus(), { attached: false });
  const proxy = proxyFrom(descriptor), input = new PassThrough(), output = new PassThrough(); let wire = "";
  output.on("data", chunk => { wire += chunk; });
  const server = runContextEvidenceStdio({ input, output, client: proxy });
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n"); await server.drained();
  assert.deepEqual(handle.connectionStatus(), { attached: true });
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n"); await server.drained();
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mh_read_context_evidence", arguments: { reference: f.ref("a"), limit: 100 } } }) + "\n"); await server.drained();
  const messages = wire.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(messages[1].result.tools[0].name, "mh_read_context_evidence");
  assert.equal(messages[2].result.isError, false); assert.match(messages[2].result.structuredContent.text, /ORIGINAL_a/);
  assert.doesNotMatch(wire, /PRIVATE_ARGUMENTS|PRIVATE_HEADER/);
  input.end(); await tick(); await server.close();
  assert.equal(proxy.attached, false);
  assert.deepEqual(handle.connectionStatus(), { attached: false });
  assert.equal((await handle.read({ reference: f.ref("a"), limit: 30 })).retrieved, true);
});
test("message manifests page through omitted tool references without claiming complete original logs", async t => {
  const f = fixture(t), session = f.sessions.get("a");
  const record = planExecutionEvidence({ session, messages: session.messages, maxChars: 12000, modelRetrievalAvailable: true }).coverage.references.find(record => record.kind === "message");
  assert.ok(record);
  const ref = "mh-context-evidence:?" + new URLSearchParams({ kind: "message", ownerSessionId: record.ownerSessionId, messageId: record.messageId, revision: record.revision });
  let offset = 0, text = "";
  do { const page = await f.host.forSession("a").read({ reference: ref, offset, limit: 80 }); assert.equal(page.source, "stored_execution_manifest"); assert.equal(page.retrieved, true); text += page.text; offset = page.nextOffset; } while (offset !== null);
  const manifest = JSON.parse(text); assert.equal(manifest.toolCalls[0].toolCallId, "tool-a"); assert.match(manifest.toolCalls[0].reference, /^mh-context-evidence:\?/);
  const retrieved = await f.host.forSession("a").read({ reference: manifest.toolCalls[0].reference, limit: 180 });
  assert.match(retrieved.text, /ORIGINAL_a/); assert.equal(retrieved.rawResultCompleteness, "unknown");
});
test("strict reference kinds, duplicate identities and changed tool bindings never fall back to live content", async t => {
  const f = fixture(t), handle = f.host.forSession("a"), original = f.ref("a");
  for (const ref of [original + "&kind=", original + "&kind=unknown", original + "&kind=message", original + "&path=C%3A%2Fsecret", original + "&revision=" + "f".repeat(64)]) {
    await assert.rejects(handle.read({ reference: ref }), error => error.statusCode === 400);
  }
  await assert.rejects(handle.read({ reference: original + "&taskId=foreign-task" }), error => error.statusCode === 409);
  f.sessions.get("a").messages[0].execution.items.push({ ...f.sessions.get("a").messages[0].execution.items[0] });
  await assert.rejects(handle.read({ reference: original }), error => error.statusCode === 409);
  assert.equal(f.calls.length, 2);
});
test("HTTP capabilities reject foreign Origin, wrong Host, unknown operations and oversized arguments", async t => {
  const f = fixture(t), descriptor = await f.host.forSession("a").integration();
  const url = descriptor.codex.env.MH_CONTEXT_EVIDENCE_BRIDGE_URL, token = descriptor.codex.env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN;
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  for (const extra of [{ Origin: "https://foreign.invalid" }, { authorization: "Bearer " + "a".repeat(64) }]) {
    const response = await fetch(url, { method: "POST", headers: { ...headers, ...extra }, body: "{}" }); assert.equal(response.status, 403);
  }
  const wrongHost = await new Promise((resolve, reject) => { const req = http.request(url, { method: "POST", headers: { ...headers, host: "127.0.0.1:1" } }, response => { response.resume(); response.on("end", () => resolve(response.statusCode)); }); req.on("error", reject); req.end("{}"); });
  assert.equal(wrongHost, 403);
  const badOperation = await fetch(url, { method: "POST", headers, body: JSON.stringify({ op: "navigate", connectionId: "11111111-1111-1111-1111-111111111111" }) });
  assert.equal(badOperation.status, 400);
  const oversized = await fetch(url, { method: "POST", headers, body: JSON.stringify({ payload: "x".repeat(9000) }) }); assert.equal(oversized.status, 413);
  assert.equal(f.calls.length, 0);
});
test("closing a capability during read suppresses late evidence and old handles cannot close replacements", async t => {
  let release, reading;
  const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { reading = resolve; });
  const f = fixture(t, { readEvidence: async (session, params) => { reading(); await gate; return readContextEvidence(session, params); } });
  const old = f.host.forSession("a"), pending = old.read({ reference: f.ref("a"), limit: 20 });
  await entered; await f.host.closeSession("a"); release();
  await assert.rejects(pending, error => error.statusCode === 410);
  const replacement = f.host.forSession("a"); await old.close();
  assert.equal((await replacement.read({ reference: f.ref("a"), limit: 20 })).retrieved, true);
});
test("cancelled Pi calls and malformed oversized MCP lines do not read evidence", async t => {
  const f = fixture(t), handle = f.host.forSession("a"), abort = new AbortController(); abort.abort();
  const tool = createContextEvidenceTools({ host: handle })[0];
  await assert.rejects(tool.execute("cancelled", { reference: f.ref("a") }, abort.signal), error => error.code === "ABORT_ERR");
  const descriptor = await handle.integration(), input = new PassThrough(), output = new PassThrough(); let wire = "";
  output.on("data", chunk => { wire += chunk; });
  const transport = runContextEvidenceStdio({ input, output, client: proxyFrom(descriptor) });
  input.write("x".repeat(17000)); input.write("\n"); await transport.drained();
  assert.equal(JSON.parse(wire.trim()).error.code, -32700);
  input.end(); await transport.close(); assert.equal(f.calls.length, 0);
});
test("reader pages cannot skip text, omit truncation facts or leak arbitrary payload fields", async t => {
  let mutation = page => ({ ...page, headers: { authorization: "PRIVATE_READER_HEADER" }, path: "/PRIVATE_PATH" });
  const f = fixture(t, { readEvidence: (session, params) => mutation(readContextEvidence(session, params)) });
  const handle = f.host.forSession("a"), ref = f.ref("a");
  assert.doesNotMatch(JSON.stringify(await handle.read({ reference: ref, limit: 100 })), /PRIVATE_READER_HEADER|PRIVATE_PATH/);
  mutation = page => ({ ...page, nextOffset: page.nextOffset + 1 });
  await assert.rejects(handle.read({ reference: ref, limit: 100 }), error => error.statusCode === 409);
  mutation = page => { const { sourceTruncated, ...rest } = page; return rest; };
  await assert.rejects(handle.read({ reference: ref, limit: 100 }), error => error.statusCode === 409);
  mutation = () => { throw Error("PRIVATE_ERROR_CREDENTIAL_PAYLOAD"); };
  await assert.rejects(handle.read({ reference: ref }), error => error.statusCode === 500 && !error.message.includes("PRIVATE"));
});
test("an authorized team reference revoked while awaiting a read cannot return a late page", async t => {
  let allowed = true, release, entered;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  const f = fixture(t, { resolveAllowedOwner: (requester, binding) => allowed && requester.id === "a" && binding.ownerSessionId === "b" ? f.sessions.get("b") : null,
    readEvidence: async (session, params) => { entered(); await gate; return readContextEvidence(session, params); } });
  const pending = f.host.forSession("a").read({ reference: f.ref("b"), limit: 20 });
  await started; allowed = false; release();
  await assert.rejects(pending, error => error.statusCode === 403);
});
