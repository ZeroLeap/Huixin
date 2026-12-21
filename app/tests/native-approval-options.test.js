"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { nativePermissionOptions } = require("../../probes/lib/approval");

function fixture(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-native-options-"));
  const relay = createRelay({ dataDir: dir, resolveEngines: () => [], schedules: { timer: false },
    harnessScanner: { scanHarnessesAsync: async () => [], peek: () => [], status: () => ({}), subscribe: () => () => {}, async close() {} } });
  const session = relay.createSession({ engine: "grok", project: dir });
  const adapter = {};
  const message = { id: "test-agent-message", role: "agent", engine: "grok", status: "streaming" };
  session.messages.push(message);
  const job = { sessionId: session.id, engine: "grok", protocol: "acp", nativeId: "native-session", adapter, agentMsgId: message.id, pendingApprovals: new Map() };
  relay.jobs.set(session.id, job);
  const result = relay._waitApproval(session.id, "grok", { id: 123, params: { sessionId: "native-session", options, toolCall: { title: "test operation" } } }, adapter);
  const card = message.approvals[0];
  t.after(async () => {
    for (const pending of job.pendingApprovals.values()) pending.resolve({ outcome: { outcome: "cancelled" } });
    relay.jobs.delete(session.id);
    await relay.close();
    const relative = path.relative(os.tmpdir(), dir);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { relay, session, job, card, result, respond: (decision) => relay.respondApproval(session.id, card.id, decision) };
}
const options = [
  { optionId: "allow-a", kind: "allow_once", name: "仅允许读取" },
  { optionId: "allow-b", kind: "allow_once", name: "允许本次完整操作" },
  { optionId: "remember", kind: "allow_always", name: "始终允许此工具" },
  { optionId: "deny", kind: "reject_once", name: "拒绝本次" },
];

test("same-kind options retain names and select the exact native ID once", async (t) => {
  const f = fixture(t, options);
  assert.deepEqual(f.card.nativeOptions, options);
  assert.equal(f.card.protocol, "acp");
  assert.throws(() => f.respond({ optionId: "invented" }), /不属于/);
  assert.throws(() => f.respond({ optionId: "allow-a", decision: "reject" }), /无效/);
  assert.equal(f.card.status, "pending");
  f.respond({ optionId: "allow-b" });
  assert.deepEqual(await f.result, { outcome: { outcome: "selected", optionId: "allow-b" } });
  assert.equal(f.card.selectedOptionName, "允许本次完整操作");
  assert.throws(() => f.respond({ optionId: "allow-a" }), /已处理/);
});
test("always scope belongs to the native engine; cancellation grants no option", async (t) => {
  const f = fixture(t, options);
  f.respond({ optionId: "remember" });
  assert.equal(f.card.scope, "native");
  await f.result;
  const cancelled = fixture(t, options);
  cancelled.respond("cancel");
  assert.deepEqual(await cancelled.result, { outcome: { outcome: "cancelled" } });
  assert.equal(cancelled.card.decisionReason, "cancel");
});
test("duplicate IDs and unknown kinds cannot be selected; stopped requests reject", async (t) => {
  const malformed = [...options, { optionId: "allow-a", kind: "reject_once", name: "duplicate" }, { optionId: "unknown", kind: "future_allow" }];
  assert.deepEqual(nativePermissionOptions(malformed).map((o) => o.optionId), ["allow-b", "remember", "deny"]);
  const f = fixture(t, malformed);
  assert.throws(() => f.respond({ optionId: "allow-a" }), /不属于/);
  assert.throws(() => f.respond({ optionId: "unknown" }), /不属于/);
  f.job.stopRequested = true;
  assert.throws(() => f.respond({ optionId: "allow-b" }), /停止/);
});
test("legacy decisions remain compatible and native rejection remains explicit", async (t) => {
  const f = fixture(t, options);
  f.respond("allow_once");
  assert.deepEqual(await f.result, { outcome: { outcome: "selected", optionId: "allow-a" } });
  const denied = fixture(t, options);
  denied.respond({ optionId: "deny" });
  assert.equal(denied.card.status, "declined");
  assert.deepEqual(await denied.result, { outcome: { outcome: "selected", optionId: "deny" } });
});
