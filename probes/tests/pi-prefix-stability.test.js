"use strict";
// Pure synthetic messages through the pinned SDK's real Chat serializer.
// No model runtime, credentials, user history, CLI, provider or fetch is used.
const { test } = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { pathToFileURL } = require("node:url"), crypto = require("node:crypto");
const fs = require("node:fs/promises"), os = require("node:os");
const { compactOldToolResults } = require("../lib/pi-context-transform");
const { createToolEvidenceStore } = require("../lib/pi-tool-evidence");
const POLICY = Object.freeze({ version: 1, mode: "stable-v1", maxChars: 16384 });
const serializerPath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js");
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const tools = [{ name: "mh_read_file", description: "Read a synthetic fixture", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const model = { id: "synthetic-prefix-model", api: "openai-completions", provider: "synthetic-prefix-provider", reasoning: false, input: ["text"] };
const assistant = (text, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], api: model.api,
  provider: model.provider, model: model.id, stopReason, timestamp: 0 });
function conversation(proof) {
  return [{ role: "system", content: "稳定的合成系统指令", toolsAdded: tools },
    { role: "user", content: "Read fixture A", timestamp: 0 },
    { ...assistant("", "toolUse"), content: [{ type: "toolCall", id: "read-A", name: "mh_read_file", arguments: { path: "evidence.txt" } }] },
    { role: "toolResult", toolCallId: "read-A", toolName: "mh_read_file", content: [{ type: "text", text: "SYNTHETIC_ORIGINAL_ALPHA\n" + "旧证据行\n".repeat(1500) }],
      details: proof ? { toolEvidence: proof } : {}, isError: false, timestamp: 0 },
    assistant("Read complete"), { role: "user", content: "Turn two", timestamp: 0 }, assistant("Second complete"),
    { role: "user", content: "Turn three", timestamp: 0 }];
}
async function wire(messages) {
  const { convertMessages } = await import(pathToFileURL(serializerPath).href);
  return { model: model.id, stream: true,
    tools: tools.map(tool => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } })),
    messages: convertMessages(model, { messages }, {}) };
}
function prefixFacts(before, after) {
  const a = Buffer.from(JSON.stringify(before), "utf8"), b = Buffer.from(JSON.stringify(after), "utf8");
  let commonBytes = 0, commonMessages = 0;
  while (commonBytes < Math.min(a.length, b.length) && a[commonBytes] === b[commonBytes]) commonBytes++;
  while (commonMessages < Math.min(before.messages.length, after.messages.length)
    && JSON.stringify(before.messages[commonMessages]) === JSON.stringify(after.messages[commonMessages])) commonMessages++;
  return { commonBytes, commonMessages, beforeBytes: a.length, afterBytes: b.length,
    systemEqual: digest(before.messages.filter(message => message.role === "system")) === digest(after.messages.filter(message => message.role === "system")),
    toolsEqual: digest(before.tools) === digest(after.tools), providerCachedTokens: "unknown", measure: "serialized_utf8_bytes_and_messages" };
}

test("legacy age-based compaction measurably rewrites an earlier serialized tool result at turn four", async t => {
  const before = conversation(), original = structuredClone(before);
  const after = [...before, assistant("Third complete"), { role: "user", content: "Turn four", timestamp: 0 }];
  const a = await wire(compactOldToolResults(before, () => 500, { ownerSessionId: "native-prefix" }));
  const b = await wire(compactOldToolResults(after, () => 500, { ownerSessionId: "native-prefix" }));
  const facts = prefixFacts(a, b);
  assert.equal(facts.systemEqual, true); assert.equal(facts.toolsEqual, true);
  assert.equal(facts.commonMessages, 3, "the fourth serialized message is rewritten before the newly appended turn");
  assert.equal(a.messages[3].tool_call_id, b.messages[3].tool_call_id);
  assert.match(String(a.messages[3].content), /SYNTHETIC_ORIGINAL_ALPHA/);
  assert.doesNotMatch(String(b.messages[3].content), /SYNTHETIC_ORIGINAL_ALPHA/);
  assert.deepEqual(before, original);
  t.diagnostic(JSON.stringify(facts));
});

async function archive(t, projectionPolicy = POLICY) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-pi-prefix-"));
  t.after(async () => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-pi-prefix-/);
    await fs.rm(root, { recursive: true, force: true }); });
  const options = { sessionRoot: root, ownerSessionId: "native-prefix", mhSessionId: "mh-prefix" };
  const store = createToolEvidenceStore({ ...options, projectionPolicy });
  const capture = (value, extra = {}) => store.capture({ turnId: "turn-A", taskId: "task-A", toolCallId: "read-A", toolName: "mh_read_file",
    result: { content: [{ type: "text", text: value }], details: {} }, ...extra });
  return { root, store, options, capture };
}

test("a declared stable proof preserves the serialized prefix instead of rewriting it after the third user turn", async t => {
  const proof = { ownerSessionId: "native-prefix", toolCallId: "read-A", toolName: "mh_read_file", recoverable: true,
    reference: "ev_" + "a".repeat(64), contentHash: "b".repeat(64), projectionPolicy: POLICY };
  const before = conversation(proof); before[3].content[0].text += "large first-visible result\n".repeat(1600);
  const after = [...before, assistant("Third complete"), { role: "user", content: "Fourth", timestamp: 0 }];
  const a = await wire(compactOldToolResults(before, () => 500, { ownerSessionId: "native-prefix" }));
  const b = await wire(compactOldToolResults(after, () => 500, { ownerSessionId: "native-prefix" }));
  const facts = prefixFacts(a, b); t.diagnostic(JSON.stringify(facts));
  assert.equal(facts.commonMessages, a.messages.length, "no earlier serialized message may change under its frozen stable policy");
});

test("stable first-exposure projection keeps every existing real serialized message byte-identical across adjacent turns", async t => {
  const f = await archive(t), original = "SYNTHETIC_LARGE_BEGIN\n" + "中间证据行\n".repeat(6000) + "SYNTHETIC_LARGE_END";
  const proof = await f.capture(original); assert.deepEqual(proof.projectionPolicy, POLICY);
  const before = conversation(proof); before[3].content = [{ type: "text", text: original }];
  const source = structuredClone(before), after = [...before, assistant("Third complete"), { role: "user", content: "Turn four", timestamp: 0 }];
  let estimates = 0;
  const aProjection = compactOldToolResults(before, () => { estimates++; return 500; }, { ownerSessionId: "native-prefix" });
  const bProjection = compactOldToolResults(after, () => { estimates++; return 98765; }, { ownerSessionId: "native-prefix" });
  const a = await wire(aProjection), b = await wire(bProjection), facts = prefixFacts(a, b);
  assert.equal(facts.systemEqual, true); assert.equal(facts.toolsEqual, true);
  assert.equal(facts.commonMessages, a.messages.length, "all prior serialized messages stay unchanged; only a new suffix is appended");
  assert.equal(estimates, 0, "stable projection cannot depend on a dynamic token estimator");
  assert.ok(aProjection[3].content[0].text.length <= POLICY.maxChars);
  assert.match(aProjection[3].content[0].text, /SYNTHETIC_LARGE_BEGIN/); assert.match(aProjection[3].content[0].text, /SYNTHETIC_LARGE_END/);
  assert.match(aProjection[3].content[0].text, new RegExp(proof.reference)); assert.match(aProjection[3].content[0].text, new RegExp(proof.contentHash));
  assert.deepEqual(before, source); assert.equal(aProjection[3].toolCallId, "read-A");
  assert.equal(compactOldToolResults(aProjection, () => 1, { ownerSessionId: "native-prefix" })[3], aProjection[3], "a fixed projection is idempotent");
  t.diagnostic(JSON.stringify(facts));
});

test("stable small results stay complete and policy does not cross error, unsupported content or owner boundaries", async t => {
  const f = await archive(t), small = "small original result", proof = await f.capture(small);
  const messages = conversation(proof); messages[3].content = [{ type: "text", text: small }];
  const later = [...messages, assistant("Third done"), { role: "user", content: "Fourth" }];
  assert.equal(compactOldToolResults(later, () => 1, { ownerSessionId: "native-prefix" })[3], messages[3]);
  const error = structuredClone(later); error[3].isError = true; error[3].content[0].text = "failure details ".repeat(3000);
  assert.equal(compactOldToolResults(error, () => 1, { ownerSessionId: "native-prefix" })[3], error[3]);
  const foreign = conversation(proof); foreign[3].content[0].text = "foreign proof cannot enable first-exposure truncation ".repeat(1000);
  assert.equal(compactOldToolResults(foreign, () => 1, { ownerSessionId: "foreign-owner" })[3], foreign[3]);
  const failed = await f.capture("error detail", { result: { content: [{ type: "text", text: "error detail" }], isError: true } });
  assert.equal(failed.recoverable, true); assert.equal(Object.hasOwn(failed, "projectionPolicy"), false);
  const commandFailure = await f.capture("nonzero command", { toolName: "mh_run_command", result: { content: [{ type: "text", text: "nonzero" }], details: { exitCode: 1 } } });
  assert.equal(Object.hasOwn(commandFailure, "projectionPolicy"), false);
  const image = await f.capture("unused", { result: { content: [{ type: "image", data: "synthetic", mimeType: "image/png" }] } });
  assert.equal(image.recoverable, false); assert.equal(Object.hasOwn(image, "projectionPolicy"), false);
  const nontext = structuredClone(later); nontext[3].content = [{ type: "image", data: "synthetic", mimeType: "image/png" }];
  nontext[3].details.toolEvidence = image;
  assert.equal(compactOldToolResults(nontext, () => 1, { ownerSessionId: "native-prefix" })[3], nontext[3], "an image cannot be replaced by a text-only cache placeholder");
});

test("the frozen 16K boundary preserves complete small blocks and never creates split Unicode in a large preview", async t => {
  const f = await archive(t);
  for (const size of [POLICY.maxChars - 1, POLICY.maxChars, POLICY.maxChars + 1]) {
    const text = "😀".repeat(Math.floor(size / 2)) + (size % 2 ? "Z" : ""), proof = await f.capture(text);
    const messages = conversation(proof); messages[3].content = [{ type: "text", text }];
    const projected = compactOldToolResults(messages, () => { throw Error("NO_DYNAMIC_ESTIMATE"); }, { ownerSessionId: "native-prefix" });
    if (size <= POLICY.maxChars) assert.equal(projected[3], messages[3]);
    else {
      const value = projected[3].content[0].text;
      assert.ok(value.length <= POLICY.maxChars); assert.match(value, new RegExp(proof.reference));
      assert.equal(Buffer.from(value, "utf8").toString("utf8"), value, "projection clipping cannot leave an unmatched surrogate");
    }
  }
  const manyParts = conversation();
  const content = [{ type: "text", text: "A".repeat(8000) }, { type: "text", text: "B".repeat(8383) }];
  const proof = await f.capture("unused", { result: { content } });
  manyParts[3].content = content; manyParts[3].details.toolEvidence = proof;
  assert.equal(compactOldToolResults(manyParts, () => 1, { ownerSessionId: "native-prefix" })[3], manyParts[3]);
});

test("a large immutable retrieval page retains its nonzero source offset and a fixed bounded preview", async t => {
  const f = await archive(t), original = "SYNTHETIC_PAGE_DATA_".repeat(5000), proof = await f.capture(original);
  const page = await f.store.read({ reference: proof.reference, offset: 20000, limit: 16384 });
  assert.ok(page.content[0].text.length > POLICY.maxChars, "the page header is included in projection budgeting");
  const result = { role: "toolResult", toolName: "mh_read_tool_result", toolCallId: "retrieve-page", content: page.content, details: page.details, isError: false };
  const messages = [{ role: "user", content: "Read retained page" },
    { ...assistant("", "toolUse"), content: [{ type: "toolCall", id: "retrieve-page", name: "mh_read_tool_result", arguments: { reference: proof.reference, offset: 20000, limit: 16384 } }] }, result];
  const before = structuredClone(result), first = compactOldToolResults(messages, () => 500, { ownerSessionId: "native-prefix" })[2];
  const after = [...messages, assistant("page inspected"), { role: "user", content: "Later turn" }];
  const second = compactOldToolResults(after, () => 98765, { ownerSessionId: "native-prefix" })[2];
  assert.ok(first.content[0].text.length <= POLICY.maxChars); assert.match(first.content[0].text, /offset:20000,limit:8192/);
  assert.equal(first.toolCallId, "retrieve-page"); assert.deepEqual(first, second); assert.deepEqual(result, before);
});

test("a frozen projection policy survives reconstruction while old immutable records remain legacy", async t => {
  const f = await archive(t), proof = await f.capture("long evidence ".repeat(2000));
  const rebuilt = createToolEvidenceStore(f.options), page = await rebuilt.read({ reference: proof.reference, limit: 512 });
  assert.deepEqual(page.details.toolEvidence.projectionPolicy, POLICY);
  const legacy = createToolEvidenceStore(f.options), old = await legacy.capture({ toolCallId: "old-call", toolName: "mh_read_file", result: { content: [{ type: "text", text: "old saved evidence" }] } });
  assert.equal(Object.hasOwn(old, "projectionPolicy"), false);
  const readOld = await f.store.read({ reference: old.reference }); assert.equal(Object.hasOwn(readOld.details.toolEvidence, "projectionPolicy"), false);
  assert.equal(Object.isFrozen(proof.projectionPolicy), true);
  for (const projectionPolicy of [{ ...POLICY, maxChars: 999999 }, { ...POLICY, version: 2 }, { ...POLICY, path: "extra" }, []]) {
    assert.throws(() => createToolEvidenceStore({ ...f.options, projectionPolicy }), { code: "PI_EVIDENCE_INPUT_INVALID" });
  }
});

test("projection-policy tampering cannot change the meaning of an existing immutable reference", async t => {
  const f = await archive(t), proof = await f.capture("immutable source ".repeat(2000));
  const file = path.join(f.root, "tool-evidence", crypto.createHash("sha256").update("native-prefix").digest("hex"), `${proof.reference}.json`);
  const original = JSON.parse(await fs.readFile(file, "utf8"));
  assert.deepEqual(original.projectionPolicy, POLICY);
  for (const mutate of [record => { delete record.projectionPolicy; }, record => { record.projectionPolicy.maxChars++; }, record => { record.version = 1; delete record.projectionPolicy; }]) {
    const changed = structuredClone(original); mutate(changed); await fs.writeFile(file, JSON.stringify(changed));
    await assert.rejects(f.store.read({ reference: proof.reference }), { code: "PI_EVIDENCE_UNAVAILABLE" });
  }
});

