"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { planTransfer } = require("../lib/context");
const { planExecutionEvidence, readContextEvidence } = require("../lib/context-evidence");

const FACT = "SYNTHETIC_ORIGINAL_TEST_RESULT=FAIL_REASON_ALPHA";
const message = () => ({ id: "message-a", role: "agent", engine: "grok", nativeId: "native-a",
  text: "Inspection finished; consult the recorded tool result.", finalText: "Inspection finished; consult the recorded tool result.",
  execution: { items: [{ id: "tool-a", type: "execute", title: "Check synthetic fixture", status: "failed", texts: [FACT],
    rawInput: "PRIVATE_ARGUMENTS", headers: { authorization: "PRIVATE_HEADER" } }] } });

test("cross-engine transfer includes actual tool evidence even when nonempty final prose omits it", () => {
  const old = message(), session = { id: "session-a", nativeIds: { grok: "native-a" }, messages: [old] };
  const transfer = planTransfer({ engine: "codex", currentText: "Continue from the exact failure.", unseen: [old], session });
  assert.match(transfer.text, /FAIL_REASON_ALPHA/);
  assert.match(transfer.text, /tool-a/);
  assert.match(transfer.text, /failed/);
  assert.doesNotMatch(transfer.text, /PRIVATE_ARGUMENTS|PRIVATE_HEADER/);
  assert.equal(transfer.coverage.executionEvidence.includedToolCalls, 1);
  assert.equal(transfer.coverage.executionEvidence.omittedToolCalls, 0);
  assert.equal(transfer.coverage.omitted, 0);
});

const plan = (old, extra = {}) => {
  const session = { id: "session-a", nativeIds: { grok: "native-a" }, messages: [old] };
  return { session, transfer: planTransfer({ engine: "codex", currentText: "CURRENT_TASK", unseen: [old], session, ...extra }) };
};
const refParams = ref => ({ kind: ref.kind, ownerSessionId: ref.ownerSessionId, messageId: ref.messageId,
  ...(ref.kind === "message" ? {} : { toolCallId: ref.toolCallId }), revision: ref.revision });
function readAll(session, ref, limit = 1024) {
  let offset = 0, joined = "", page;
  do { page = readContextEvidence(session, { ...refParams(ref), offset, limit });
    assert.ok(page.text.length <= limit); joined += page.text; offset = page.nextOffset; } while (offset !== null);
  return { value: JSON.parse(joined), page };
}

test("evidence reads bind exact owner, message, task, call and version and reject invalid pages", () => {
  const old = message(), { session, transfer } = plan(old), ref = transfer.coverage.executionEvidence.references[0];
  const first = readAll(session, ref, 64);
  assert.equal(first.value.output, FACT); assert.equal(first.page.source, "stored_execution_projection");
  for (const patch of [{ ownerSessionId: "another-session" }, { messageId: "missing-message" },
    { toolCallId: "missing-call" }, { revision: "0".repeat(64) }, { taskId: "wrong-task" },
    { offset: 999999 }, { limit: 8193 }, { offset: -1 }, { limit: 0 }]) {
    assert.throws(() => readContextEvidence(session, { ...refParams(ref), ...patch }), error => [400, 403, 404, 409].includes(error.statusCode));
  }
  old.execution.items[0].texts = ["CHANGED_RESULT"];
  assert.throws(() => readContextEvidence(session, refParams(ref)), error => error.statusCode === 409);
});

test("a partial excerpt is not delivered without a real retrieval tool and is recoverable only through its versioned tool", () => {
  const old = message(); old.execution.items[0].output = "LONG_SYNTHETIC_RESULT_".repeat(1300);
  const without = plan(old);
  assert.equal(without.transfer.coverage.omitted, 0, "body messages and execution evidence have independent coverage");
  assert.equal(without.transfer.coverage.executionEvidence.partialToolCalls, 1);
  assert.equal(without.transfer.coverage.executionEvidence.projectionComplete, false);
  assert.equal(without.transfer.coverage.executionEvidence.modelRetrievalAvailable, false);
  assert.equal(without.transfer.fullyIncluded.length, 0); assert.equal(without.transfer.truncated, true);
  const withTool = plan(old, { modelRetrievalAvailable: true });
  assert.equal(withTool.transfer.coverage.executionEvidence.projectionComplete, true);
  assert.equal(withTool.transfer.fullyIncluded.length, 1);
  const ref = withTool.transfer.coverage.executionEvidence.references.find(entry => entry.kind === "tool");
  assert.equal(readAll(withTool.session, ref).value.output, old.execution.items[0].output);
  assert.match(withTool.transfer.text, /mh_read_context_evidence/);
  assert.equal(withTool.transfer.coverage.executionEvidence.rawResultCompleteness, "unknown");
});

test("a message manifest enumerates budget-omitted tool calls without inventing a tool ID", () => {
  const old = message(); old.execution.items = Array.from({ length: 8 }, (_, index) => ({ id: "call-" + index, type: "execute", status: "failed", output: FACT + "X".repeat(2400) }));
  const { session, transfer } = plan(old, { maxChars: 3000, modelRetrievalAvailable: true });
  const coverage = transfer.coverage.executionEvidence, manifest = coverage.references.find(entry => entry.kind === "message");
  assert.ok(manifest); assert.equal(Object.hasOwn(manifest, "toolCallId"), false);
  assert.ok(coverage.referencedToolCalls > 0); assert.equal(coverage.omittedToolCalls, 0);
  assert.equal(coverage.projectionComplete, true);
  const index = readAll(session, manifest, 256).value;
  assert.equal(index.toolCalls.length, 8);
  for (const entry of index.toolCalls) {
    assert.equal(readAll(session, entry, 512).value.output, FACT + "X".repeat(2400));
    assert.match(entry.reference, /^mh-context-evidence:\?kind=tool&/);
  }
  old.execution.items[0].output = "changed";
  assert.throws(() => readContextEvidence(session, refParams(manifest)), error => error.statusCode === 409);
});

test("a compact prose summary does not silently cover the earlier tool facts", () => {
  const old = message(), { transfer } = plan(old, { compact: { source: "user", summary: "Compact prose without the tool failure.", throughMessageId: old.id } });
  assert.match(transfer.text, /FAIL_REASON_ALPHA/);
  assert.equal(transfer.coverage.messageCount, 0);
  assert.equal(transfer.coverage.executionEvidence.includedToolCalls, 1);
});

test("projection gaps, missing or duplicate tool identities stay unknown and cannot be delivered as complete", () => {
  for (const items of [[], [{ type: "execute", status: "failed", output: FACT }],
    [{ id: "duplicate", output: "one" }, { id: "duplicate", output: "two" }]]) {
    const old = message(); old.execution.items = items; old.tools = [{ id: "known-legacy-call" }];
    const { transfer } = plan(old, { modelRetrievalAvailable: true });
    assert.equal(transfer.coverage.executionEvidence.projectionComplete, false);
    assert.equal(transfer.fullyIncluded.length, 0); assert.equal(transfer.truncated, true);
  }
});

test("evidence scanning is hard bounded and reports unscanned items instead of reading them", () => {
  const old = message(), items = Array.from({ length: 1000 }, (_, index) => ({ id: "call-" + index, output: "result" }));
  Object.defineProperty(items, 0, { get() { throw Error("UNBOUNDED_SCAN"); } }); old.execution.items = items;
  const { session, transfer } = plan(old, { modelRetrievalAvailable: true });
  const coverage = transfer.coverage.executionEvidence;
  assert.equal(coverage.scannedItems, 128); assert.equal(coverage.unknownItemCount, 872);
  assert.equal(coverage.projectionComplete, false); assert.equal(transfer.fullyIncluded.length, 0);
  const manifest = coverage.references.find(entry => entry.kind === "message");
  const read = readAll(session, manifest).value;
  assert.equal(read.toolCalls.length, 128); assert.equal(read.unknownItemCount, 872);
  assert.throws(() => readContextEvidence(session, refParams(read.toolCalls[0])), error => error.statusCode === 409);
});

test("same tool IDs in different messages retain their own contents and child references retain their source owner", () => {
  const one = message(), two = message(); two.id = "message-b"; two.execution.items[0].texts = ["SECOND_CALL_RESULT"];
  const session = { id: "session-a", messages: [one, two] };
  const evidence = planExecutionEvidence({ session, messages: [one, two], maxChars: 12000 });
  const refs = evidence.coverage.references.filter(entry => entry.kind === "tool");
  assert.equal(refs.length, 2); assert.equal(new Set(refs.map(entry => entry.messageId)).size, 2);
  assert.deepEqual(new Set(refs.map(ref => readAll(session, ref).value.output)), new Set([FACT, "SECOND_CALL_RESULT"]));
  const child = { id: "child-session", messages: [one] }, proxy = { ...one, id: "teamresult:task-a", taskId: undefined,
    evidenceSource: { ownerSessionId: child.id, messageId: one.id, taskId: null } };
  const copied = planExecutionEvidence({ session, messages: [proxy], maxChars: 12000 }).coverage.references[0];
  assert.equal(copied.ownerSessionId, child.id); assert.equal(copied.messageId, one.id);
  assert.equal(readAll(child, copied).value.output, FACT);
  const missingOwner = { ...proxy, evidenceSource: { messageId: one.id } };
  const rejected = planExecutionEvidence({ session, messages: [missingOwner], maxChars: 12000, modelRetrievalAvailable: true }).coverage;
  assert.equal(rejected.references.length, 0); assert.equal(rejected.unavailableToolCalls, 1);
  assert.equal(rejected.projectionComplete, false, "a pruned child binding cannot fall back to the parent owner");
});

test("emitted tool and message references carry the exact child task through strict team authorization", async t => {
  const { createContextEvidenceHost, parseReference } = require("../lib/context-evidence-host");
  const old = message(); old.taskId = "task-child 中文 &/?=";
  const child = { id: "child-session", messages: [old] }, parent = { id: "parent-session", messages: [] };
  const proxy = { ...old, id: "teamresult:task-child", taskId: undefined,
    evidenceSource: { ownerSessionId: child.id, messageId: old.id, taskId: old.taskId } };
  const planned = planExecutionEvidence({ session: parent, messages: [proxy], maxChars: 12000, modelRetrievalAvailable: true });
  const references = planned.text.match(/mh-context-evidence:\?[^\s]+/g);
  assert.equal(references.length, 2);
  assert.deepEqual(new Set(references.map(reference => parseReference(reference).kind)), new Set(["tool", "message"]));
  const sessions = new Map([[parent.id, parent], [child.id, child]]);
  const host = createContextEvidenceHost({ getSession: sid => sessions.get(sid), readEvidence: readContextEvidence,
    resolveAllowedOwner: (requester, binding) => requester === parent && binding.ownerSessionId === child.id
      && binding.messageId === old.id && binding.taskId === old.taskId ? child : null });
  t.after(() => host.close());
  const handle = host.forSession(parent.id);
  for (const reference of references) {
    const binding = parseReference(reference);
    assert.equal(binding.taskId, old.taskId);
    const result = await handle.read({ reference, limit: 8192 });
    assert.equal(result.ownerSessionId, child.id); assert.equal(result.taskId, old.taskId);
    const body = JSON.parse(result.text);
    if (binding.kind === "tool") assert.equal(body.output, FACT);
    else {
      assert.equal(body.toolCalls.length, 1);
      assert.equal(parseReference(body.toolCalls[0].reference).taskId, old.taskId);
      assert.equal((await handle.read({ reference: body.toolCalls[0].reference, limit: 8192 })).taskId, old.taskId);
    }
    const withoutTask = new URLSearchParams(reference.slice("mh-context-evidence:?".length)); withoutTask.delete("taskId");
    await assert.rejects(handle.read({ reference: "mh-context-evidence:?" + withoutTask }), error => error.statusCode === 403);
  }
  const noTask = planExecutionEvidence({ session: { id: "session-a" }, messages: [message()], maxChars: 12000, modelRetrievalAvailable: true });
  for (const reference of noTask.text.match(/mh-context-evidence:\?[^\s]+/g)) assert.equal(Object.hasOwn(parseReference(reference), "taskId"), false);
});

test("explicit empty final prose stays empty and sharing disabled transfers no foreign facts", () => {
  const old = message(); old.text = "COMMENTARY_MUST_NOT_BECOME_FINAL"; old.finalText = "";
  assert.doesNotMatch(plan(old).transfer.text, /COMMENTARY_MUST_NOT_BECOME_FINAL/);
  const off = plan(old, { shareContext: false }).transfer;
  assert.doesNotMatch(off.text, /FAIL_REASON_ALPHA|COMMENTARY_MUST_NOT_BECOME_FINAL/);
  assert.equal(off.coverage.executionEvidence.includedToolCalls, 0);
});

test("a failed empty final carries the recorded failure without substituting commentary or arbitrary diagnostics", () => {
  const old = message(); old.finalText = ""; old.text = "OLD_COMMENTARY"; old.status = "failed";
  old.error = "REQUEST_FAILED_AFTER_ACCEPTANCE token=synthetic-private";
  old.errorInfo = { category: "network", phase: "response_body", httpStatus: 503, executionEnded: true,
    headers: { authorization: "PRIVATE_HEADER" }, input: "PRIVATE_INPUT" };
  const { transfer } = plan(old);
  assert.match(transfer.text, /REQUEST_FAILED_AFTER_ACCEPTANCE/);
  assert.match(transfer.text, /response_body/);
  assert.doesNotMatch(transfer.text, /OLD_COMMENTARY|synthetic-private|PRIVATE_HEADER|PRIVATE_INPUT/);
});

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-context-evidence-"));
  const project = path.join(dir, "project"); fs.mkdirSync(project);
  const { createRelay } = require("../lib/relay"), { createAppServer } = require("../lib/http"), { createMemoryVault } = require("../lib/model-sources");
  const requests = [], resumed = [], rows = [{ id: "grok", name: "Grok", found: true }, { id: "codex", name: "Codex", found: true }];
  let scans = 0, credentialReads = 0, relay, server, origin;
  const scanner = { peek: () => rows, status: () => ({ scanning: false }), subscribe: () => () => {}, close: async () => {}, commandFor: async () => "synthetic-never-executed",
    scan: async () => { scans++; throw Error("NO_REAL_SCAN"); } };
  function factory(engine) { return opts => {
    let nativeId;
    return { async start() {}, async initialize() {}, async close() {}, pickAuthMethod() { return null; },
      async sessionNew() { nativeId = "synthetic-grok-native"; return { sessionId: nativeId }; },
      async threadStart() { nativeId = "synthetic-codex-native"; return { thread: { id: nativeId } }; },
      async sessionLoad(p) { nativeId = p.sessionId; resumed.push({ engine, nativeId }); return { sessionId: nativeId }; },
      async threadResume(p) { nativeId = p.threadId; resumed.push({ engine, nativeId }); return { thread: { id: nativeId } }; },
      async sessionPrompt(p) {
        requests.push({ engine, nativeId, text: p.text });
        if (p.text === "FIRST_SYNTHETIC_INSPECTION") opts.onEvent({ type: "notification", method: "session/update", params: { sessionId: nativeId,
          update: { sessionUpdate: "tool_call", toolCallId: "actual-tool-call-a", kind: "execute", title: "Synthetic command", status: "failed",
            content: [{ type: "content", content: { type: "text", text: FACT } }] } } });
        return { stopReason: "end_turn", text: "Nonempty summary; consult the tool result.", executionEnded: true };
      },
      async runTurn(p) { requests.push({ engine, nativeId, text: p.text });
        return { status: "completed", completed: { status: "completed" }, text: "Synthetic second-engine result.", turnId: "synthetic-turn", executionEnded: true }; },
    };
  }; }
  async function start() {
    const vault = createMemoryVault(); vault.get = async () => { credentialReads++; throw Error("NO_REAL_CREDENTIALS"); };
    relay = createRelay({ dataDir: path.join(dir, "data"), artifactTimer: false, skillRoots: [], mcpSources: [], integrationEnv: {},
      engineScanner: scanner, harnessScanner: scanner, modelSourceVault: vault,
      resolveEngines: () => rows, createGrok: factory("grok"), createCodex: factory("codex"),
      nativeHistory: { home: path.join(dir, "home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
      schedules: { timer: false }, projectMenu: { timer: false } });
    relay.patchSettings({ autoCollectArtifacts: false, shareContext: true });
    server = createAppServer({ relay, port: 0 }); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  }
  async function stop() {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); server = null; }
    if (relay) { await relay.close(); relay = null; }
  }
  async function request(route, body) {
    const response = await fetch(origin + route, { method: body === undefined ? "GET" : "POST", headers: { Origin: origin, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json(); assert.equal(response.ok, true, result.error); return result;
  }
  t.after(async () => { await stop(); assert.equal(scans, 0); assert.equal(credentialReads, 0);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-context-evidence-/);
    fs.rmSync(dir, { recursive: true, force: true }); });
  await start();
  return { requests, resumed, request, start, stop, get relay() { return relay; }, project };
}

test("real HTTP handoff carries tool failure into the actual request and keeps incremental native resume after restart", async t => {
  const f = await fixture(t), session = f.relay.createSession({ project: f.project, engine: "grok", executionMode: "read-only" });
  await f.request(`/api/sessions/${session.id}/messages`, { text: "FIRST_SYNTHETIC_INSPECTION" });
  const first = await f.request(`/api/sessions/${session.id}`);
  assert.match(JSON.stringify(first.messages), /FAIL_REASON_ALPHA/);
  const nativeId = first.nativeIds.grok;
  await f.request(`/api/sessions/${session.id}/messages`, { text: "SAME_ENGINE_DELTA" });
  assert.equal(f.requests.at(-1).text, "SAME_ENGINE_DELTA");
  await f.request(`/api/sessions/${session.id}/messages`, { text: "CROSS_ENGINE_CONTINUATION", engine: "codex" });
  const transferred = f.requests.at(-1);
  assert.match(transferred.text, /FAIL_REASON_ALPHA/); assert.match(transferred.text, /actual-tool-call-a/);
  const after = await f.request(`/api/sessions/${session.id}`), coverage = after.messages.at(-1).contextTransfer;
  assert.equal(coverage.executionEvidence.includedToolCalls, 1); assert.equal(coverage.executionEvidence.omittedToolCalls, 0);
  assert.equal(coverage.omitted, 0);
  await f.stop(); await f.start();
  await f.request(`/api/sessions/${session.id}/messages`, { text: "AFTER_RESTART_BACK_TO_ORIGINAL", engine: "grok" });
  assert.equal(f.requests.at(-1).nativeId, nativeId);
  assert.equal(f.requests.at(-1).text.includes(FACT), false, "own engine history is kept in its resumed native session, not reinjected");
  assert.ok(f.resumed.some(row => row.engine === "grok" && row.nativeId === nativeId));
  await f.request(`/api/sessions/${session.id}/messages`, { text: "AFTER_RESTART_SAME_ENGINE_DELTA" });
  assert.equal(f.requests.at(-1).text, "AFTER_RESTART_SAME_ENGINE_DELTA");
});
