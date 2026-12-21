"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { createToolEvidenceStore, createEvidenceTool } = require("../lib/pi-tool-evidence");
const { compactOldToolResults } = require("../lib/pi-context-transform");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-tool-evidence-"));
  t.after(async () => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-tool-evidence-/); await fs.rm(root, { recursive: true, force: true }); });
  const store = createToolEvidenceStore({ sessionRoot: root, ownerSessionId: "native-A", mhSessionId: "mh-A" });
  return { root, store };
}
const capture = (store, text, more = {}) => store.capture({ taskId: "task-A", turnId: "turn-A", toolCallId: "call-A", toolName: "mh_read_file",
  result: { content: [{ type: "text", text }], details: { totalLines: 1 } }, ...more });

test("immutable evidence retains the original result, enforces owner, and survives store reconstruction", async t => {
  const f = await fixture(t), original = "ORIGINAL_ALPHA\n" + "old evidence\n".repeat(400);
  const proof = await capture(f.store, original);
  assert.equal(proof.recoverable, true); assert.equal(proof.ownerSessionId, "native-A"); assert.equal(proof.taskId, "task-A");
  assert.match(proof.contentHash, /^[a-f0-9]{64}$/);
  const same = await capture(f.store, original); assert.equal(same.reference, proof.reference);
  const changed = await capture(f.store, "CURRENT_BETA"); assert.notEqual(changed.reference, proof.reference);
  const rebuilt = createToolEvidenceStore({ sessionRoot: f.root, ownerSessionId: "native-A", mhSessionId: "mh-A" });
  const old = await rebuilt.read({ reference: proof.reference, limit: 512 });
  assert.match(old.content[0].text, /ORIGINAL_ALPHA/); assert.equal(old.details.toolEvidence.contentHash, proof.contentHash);
  assert.equal(old.details.nextOffset > 0, true); assert.equal(Buffer.byteLength(old.content[0].text) < 1800, true);
  const foreign = createToolEvidenceStore({ sessionRoot: f.root, ownerSessionId: "native-B", mhSessionId: "mh-B" });
  await assert.rejects(foreign.read({ reference: proof.reference }), { code: "PI_EVIDENCE_UNAVAILABLE" });
});

test("retrieval accepts no path/owner overrides and rejects malformed or unbounded pages", async t => {
  const { store } = await fixture(t), proof = await capture(store, "hello"), tool = createEvidenceTool(store);
  for (const params of [{ reference: proof.reference, path: "mutable.txt" }, { reference: proof.reference, ownerSessionId: "native-B" },
    { reference: proof.reference, offset: -1 }, { reference: proof.reference, offset: NaN }, { reference: proof.reference, offset: 999 },
    { reference: proof.reference, limit: 0 }, { reference: proof.reference, limit: 2000000 }]) {
    await assert.rejects(tool.execute("lookup", params), { code: "PI_EVIDENCE_INPUT_INVALID" });
  }
});

test("missing or tampered evidence never silently rereads a mutable project path", async t => {
  const { root, store } = await fixture(t), proof = await capture(store, "original snapshot");
  const ownerDir = path.join(root, "tool-evidence", require("node:crypto").createHash("sha256").update("native-A").digest("hex"));
  const evidenceFile = path.join(ownerDir, `${proof.reference}.json`);
  const record = JSON.parse(await fs.readFile(evidenceFile, "utf8")); record.payload.content[0].text = "changed evidence";
  await fs.writeFile(evidenceFile, JSON.stringify(record));
  await assert.rejects(store.read({ reference: proof.reference }), { code: "PI_EVIDENCE_UNAVAILABLE" });
  await fs.unlink(evidenceFile);
  await assert.rejects(store.read({ reference: proof.reference }), { code: "PI_EVIDENCE_UNAVAILABLE" });
});

test("unsupported or oversized capture returns an explicit unrecoverable marker without changing the tool result", async t => {
  const { store } = await fixture(t);
  const image = { content: [{ type: "image", data: "synthetic", mimeType: "image/png" }], details: {} };
  const before = structuredClone(image), descriptor = await store.capture({ toolName: "mh_read_file", toolCallId: "image", turnId: "turn", result: image });
  assert.equal(descriptor.recoverable, false); assert.equal(descriptor.reason, "unsupported_content"); assert.deepEqual(image, before);
  assert.equal((await capture(store, "x".repeat(300000))).recoverable, false);
});

test("request compaction uses immutable references, preserves recent input, and labels legacy loss honestly", async t => {
  const { store } = await fixture(t), original = "ORIGINAL_ALPHA " + "original data ".repeat(400), proof = await capture(store, original);
  const old = { role: "toolResult", toolName: "mh_read_file", toolCallId: "call-A", content: [{ type: "text", text: original }], details: { toolEvidence: proof } };
  const messages = [{ role: "user" }, { role: "assistant", content: [{ type: "toolCall", id: "call-A", arguments: { path: "mutable.txt" } }] }, old,
    { role: "user" }, { role: "assistant" }, { role: "user" }, { role: "assistant" }, { role: "user" }];
  const before = structuredClone(messages), compact = compactOldToolResults(messages, () => 900, { ownerSessionId: "native-A" });
  assert.deepEqual(messages, before); assert.match(compact[2].content[0].text, new RegExp(proof.reference));
  assert.match(compact[2].content[0].text, /mh_read_tool_result/); assert.equal(compact[2].content[0].text.includes("mh_read_file 重新读取"), false);
  assert.equal(compact[2].content[0].text.includes("ORIGINAL_ALPHA"), false); assert.equal(compact[2].content[0].text.length < original.length, true);
  const legacy = structuredClone(messages); delete legacy[2].details.toolEvidence;
  assert.match(compactOldToolResults(legacy, () => 900, { ownerSessionId: "native-A" })[2].content[0].text, /不可恢复|未保留/);
  const page = await store.read({ reference: proof.reference }); assert.match(page.content[0].text, /ORIGINAL_ALPHA/);
});
