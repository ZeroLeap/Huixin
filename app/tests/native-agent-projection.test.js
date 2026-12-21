"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { executionFromEvents, textFromEvents } = require("../lib/turn-view");

const scope = { threadId: "parent", turnId: "turn-parent" };
function event(item, extra = {}, method = "item/completed") {
  return { type: "notification", method, params: { ...scope, ...extra, item } };
}
function collab(extra = {}) {
  return {
    id: "spawn-1", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
    senderThreadId: "parent", receiverThreadIds: ["child-1"], prompt: "Review parser",
    model: null, reasoningEffort: null,
    agentsStates: { "child-1": { status: "running", message: null } }, ...extra,
  };
}
function project(events, engine = "codex", protocol) {
  return executionFromEvents(engine, events, scope, protocol);
}

test("Antigravity child records come from the scoped native tool result and keep worker and tool status separate", () => {
  const wrap = (update, sessionId = "parent") => ({
    type: "notification", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", ...update } },
  });
  const messages = [
    wrap({ toolCallId: "spawn", title: "Run invoke_subagent", status: "in_progress", rawInput: { Subagents: [{ Role: "unconfirmed" }] } }),
    wrap({ toolCallId: "spawn", status: "completed", rawOutput: { subagents: [{ interactionId: "worker", role: "review" }] } }),
    wrap({ toolCallId: "list", title: "Run manage_subagents", rawInput: { Action: "list" } }),
    wrap({ toolCallId: "list", status: "completed", content: [{type: "content", content: {type: "text",
      text: 'You have 2 active subagent(s):\n[{"conversation_id":"worker","status":"idle"},{"conversation_id":"parent","status":"running"}]' }}] }),
    wrap({ toolCallId: "again", title: "manage_subagents", rawOutput: { subagents: [{interaction_id: "worker", status: "STATUS_IN_PROGRESS"}] } }),
    wrap({ toolCallId: "peers", title: "manage_subagents", rawInput: {Action: "list_peers"}, rawOutput: [{conversationId: "peer"}] }),
    wrap({ toolCallId: "file", title: "read_file", rawOutput: [{interactionId: "stranger"}] }),
    wrap({ toolCallId: "bad", title: "manage_subagents", status: "failed", rawOutput: [{conversationId: "fake"}] }),
    wrap({ toolCallId: "other", title: "manage_subagents", rawOutput: [{conversationId: "other-worker"}] }, "foreign"),
    wrap({ toolCallId: "unbound", title: "manage_subagents", rawOutput: [{conversationId: "orphan"}] }, null),
  ];
  const get = (events, engine = "antigravity") => executionFromEvents(engine, events, {sessionId: "parent"}, "acp").items
    .map(i => i.collaboration).filter(Boolean);
  assert.deepEqual(get(messages.slice(0,1)), []);
  const [spawn, list, again, ...unexpected] = get(messages);
  assert.deepEqual(spawn.agentsStates.worker, {status: "unknown", title: "review"});
  assert.equal(spawn.source, "antigravity-native");
  assert.equal(list.threadId, "parent");
  assert.deepEqual(list.receiverThreadIds, ["worker"]);
  assert.equal(list.agentsStates.worker.status, "idle");
  assert.equal(again.agentsStates.worker.status, "running");
  assert.deepEqual(unexpected, []);
  assert.deepEqual(get(messages, "grok"), []);
});

test("Antigravity Run swarm lifecycle projects add, status, and kill while ignoring metadata, coordinator, failed, and foreign events", () => {
  const wrap = (update, sessionId = "parent", sessionUpdate = "tool_call_update") => ({
    type: "notification", method: "session/update", params: { sessionId, update: { sessionUpdate, ...update } },
  });
  const messages = [
    wrap({ toolCallId: "sw-title", title: "Run swarm", rawInput: { action: "title", title: "Audit" }, rawOutput: { status: "ok", title: "Audit" } }),
    wrap({ toolCallId: "sw-models", title: "Run swarm", rawInput: { action: "models" }, rawOutput: { models: ["gemini-4"] } }),
    wrap({ toolCallId: "sw-add", title: "Run swarm", status: "in_progress", rawInput: { action: "add", name: "ui-auditor", brief: "Audit UI" } }, "parent", "tool_call"),
    wrap({ toolCallId: "sw-add", status: "completed", rawOutput: { status: "added", name: "ui-auditor" } }),
    wrap({ toolCallId: "sw-batch", title: "swarm", status: "completed", rawInput: { action: "add" },
      rawOutput: JSON.stringify({ status: "added", workers: ["perf-auditor", { name: "verifier", state: "waiting" }, { name: "coordinator", role: "coordinator" }, "__proto__", "constructor", "prototype", "../escape"] }) }),
    wrap({ toolCallId: "sw-status", title: "Run swarm", status: "in_progress", rawInput: { action: "status" } }),
    wrap({ toolCallId: "sw-status", status: "completed", content: [{ type: "content", content: { type: "text", text: JSON.stringify({
      title: "Audit",
      members: [
        { name: "coordinator", role: "coordinator", state: "waiting", killed: false },
        { name: "ui-auditor", role: "worker", state: "working", killed: false },
        { name: "perf-auditor", role: "worker", state: "waiting", killed: false },
        { name: "verifier", role: "worker", state: "stopped", killed: false },
        { name: "ghost", role: "worker", state: "working", killed: true },
        { name: "constructor", role: "worker", state: "working", killed: false },
      ],
    }) } }] }),
    wrap({ toolCallId: "sw-kill", title: "Run swarm", status: "completed", rawInput: { action: "kill", name: "ui-auditor" },
      rawOutput: { status: "killed", name: "ui-auditor" } }),
    wrap({ toolCallId: "sw-kill-batch", title: "Run swarm", status: "completed", rawInput: { action: "kill" },
      rawOutput: { status: "killed", killed: ["perf-auditor", "coordinator", "prototype"] } }),
    wrap({ toolCallId: "sw-failed", title: "Run swarm", status: "failed", rawInput: { action: "add", name: "bad" }, rawOutput: { status: "added", name: "bad" } }),
    wrap({ toolCallId: "sw-foreign", title: "Run swarm", status: "completed", rawOutput: { status: "added", name: "foreign-worker" } }, "foreign"),
    wrap({ toolCallId: "sw-null", title: "Run swarm", status: "completed", rawOutput: { status: "added", name: "orphan-worker" } }, null),
  ];
  const get = (events, engine = "antigravity") => executionFromEvents(engine, events, { sessionId: "parent" }, "acp").items
    .map(i => i.collaboration).filter(Boolean);
  assert.deepEqual(get(messages.slice(0, 3)), []);
  const [added, batchAdd, status, killed, batchKill, ...unexpected] = get(messages);
  assert.equal(added.source, "antigravity-native");
  assert.equal(added.threadId, "parent");
  assert.equal(added.tool, "swarm");
  assert.equal(typeof added.observedOrder, "number");
  assert.deepEqual(added.receiverThreadIds, ["swarm:ui-auditor"]);
  assert.deepEqual(added.agentsStates, { "swarm:ui-auditor": { status: "running", title: "ui-auditor" } });

  assert.deepEqual(batchAdd.receiverThreadIds, ["swarm:perf-auditor", "swarm:verifier"]);
  assert.deepEqual(batchAdd.agentsStates, {
    "swarm:perf-auditor": { status: "running", title: "perf-auditor" },
    "swarm:verifier": { status: "idle", title: "verifier" },
  });

  assert.equal(status.tool, "swarm");
  assert.deepEqual(status.receiverThreadIds, ["swarm:ui-auditor", "swarm:perf-auditor", "swarm:verifier", "swarm:ghost"]);
  assert.deepEqual(status.agentsStates, {
    "swarm:ui-auditor": { status: "running", title: "ui-auditor" },
    "swarm:perf-auditor": { status: "idle", title: "perf-auditor" },
    "swarm:verifier": { status: "interrupted", title: "verifier" },
    "swarm:ghost": { status: "killed", title: "ghost" },
  });
  assert.equal(Object.prototype.hasOwnProperty.call(status.agentsStates, "swarm:coordinator"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(status.agentsStates, "swarm:constructor"), false);

  assert.deepEqual(killed.receiverThreadIds, ["swarm:ui-auditor"]);
  assert.deepEqual(killed.agentsStates, { "swarm:ui-auditor": { status: "killed", title: "ui-auditor" } });

  assert.deepEqual(batchKill.receiverThreadIds, ["swarm:perf-auditor"]);
  assert.deepEqual(batchKill.agentsStates, { "swarm:perf-auditor": { status: "killed", title: "perf-auditor" } });

  assert.deepEqual(unexpected, []);
  assert.deepEqual(get(messages, "grok"), []);
});

test("Antigravity Run swarm handles agy 1.5.23 timestamp-prefixed output, wrapped output, and omitted output fallback", () => {
  const wrap = (update, sessionId = "parent", sessionUpdate = "tool_call_update") => ({
    type: "notification", method: "session/update", params: { sessionId, update: { sessionUpdate, ...update } },
  });
  const messages = [
    // Timestamp-prefixed output string (real agy 1.5.23 format)
    wrap({ toolCallId: "ts-add", title: "Run swarm", status: "in_progress", rawInput: { action: "add", name: "alpha" } }, "parent", "tool_call"),
    wrap({ toolCallId: "ts-add", status: "completed", rawOutput: "Created At: 2026-12-03T17:40:59+08:00\nCompleted At: 2026-12-03T17:41:04+08:00\n" + JSON.stringify({ status: "added", name: "alpha" }) }),
    // Wrapped rawOutput object
    wrap({ toolCallId: "wrap-add", title: "Run swarm", status: "completed", rawInput: { action: "add", name: "beta" }, rawOutput: { output: JSON.stringify({ status: "added", name: "beta" }) } }),
    // Omitted rawOutput and content (real agy 1.5.23 ACP behavior): must NOT emit on in_progress, MUST emit on completed
    wrap({ toolCallId: "omit-add", title: "Run swarm", status: "in_progress", rawInput: { action: "add", name: "frontend-audit", brief: "Audit UI" } }, "parent", "tool_call"),
    wrap({ toolCallId: "omit-add", status: "completed" }),
    // Omitted output with sharded tasks
    wrap({ toolCallId: "omit-shard", title: "Run swarm", status: "in_progress", rawInput: { action: "add", name: "scout", tasks: ["a", "b"] } }, "parent", "tool_call"),
    wrap({ toolCallId: "omit-shard", status: "completed" }),
    // Omitted output with kill
    wrap({ toolCallId: "omit-kill", title: "Run swarm", status: "in_progress", rawInput: { action: "kill", name: "frontend-audit" } }, "parent", "tool_call"),
    wrap({ toolCallId: "omit-kill", status: "completed" }),
    // Failed with omitted output must NOT emit
    wrap({ toolCallId: "omit-fail", title: "Run swarm", status: "in_progress", rawInput: { action: "add", name: "ghost" } }, "parent", "tool_call"),
    wrap({ toolCallId: "omit-fail", status: "failed" }),
  ];
  const get = (events) => executionFromEvents("antigravity", events, { sessionId: "parent" }, "acp").items
    .map(i => i.collaboration).filter(Boolean);
  // in_progress alone should not emit
  assert.deepEqual(get([messages[3]]), []);
  const results = get(messages);
  assert.equal(results.length, 5);
  assert.deepEqual(results[0].agentsStates, { "swarm:alpha": { status: "running", title: "alpha" } });
  assert.deepEqual(results[1].agentsStates, { "swarm:beta": { status: "running", title: "beta" } });
  assert.deepEqual(results[2].agentsStates, { "swarm:frontend-audit": { status: "running", title: "frontend-audit" } });
  assert.deepEqual(results[3].agentsStates, {
    "swarm:scout-1": { status: "running", title: "scout-1" },
    "swarm:scout-2": { status: "running", title: "scout-2" },
  });
  assert.deepEqual(results[4].agentsStates, { "swarm:frontend-audit": { status: "killed", title: "frontend-audit" } });
});

test("Antigravity invoke_subagent parses both singular and plural confirmed receipts and falls back to rawInput Role/TypeName", () => {
  const wrap = (update, sessionId = "parent") => ({
    type: "notification", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", ...update } },
  });
  const singularReceipt = [
    "Created the following subagent:",
    '{"conversationId":"sub-css-1"}',
    "The subagent will send you a message when it has completed its task or require guidance. There is no need to poll for its response.",
  ].join("\n");
  const typedReceipt = [
    "Created the following subagent:",
    '{"conversation_id":"sub-type-1"}',
    "The subagent will send you a message when it has completed its task or require guidance. There is no need to poll for its response.",
  ].join("\r\n");
  const pluralReceipt = [
    "Created the following subagents:",
    '{\n  "conversationId": "sub-multi-1",\n  "role": "Researcher",\n  "state": "RUNNING"\n}',
    '{\n  "conversationId": "sub-multi-2"\n}',
    "The subagents will send you a message when they have completed their task or require guidance. There is no need to poll for their responses.",
  ].join("\n");
  const messages = [
    wrap({ toolCallId: "single", title: "Run invoke_subagent", status: "in_progress", rawInput: { Role: "CSS Engineer" } }),
    wrap({ toolCallId: "single", status: "completed", content: [{ type: "content", content: { type: "text", text: singularReceipt } }] }),
    wrap({ toolCallId: "typed", title: "invoke_subagent", status: "completed", rawInput: { TypeName: "QA Verifier" }, rawOutput: typedReceipt }),
    wrap({ toolCallId: "plural", title: "Run invoke_subagent", status: "completed", content: [{ type: "text", text: pluralReceipt }] }),
  ];
  const collabs = executionFromEvents("antigravity", messages, { sessionId: "parent" }, "acp").items
    .map(i => i.collaboration).filter(Boolean);
  assert.equal(collabs.length, 3);

  const [single, typed, plural] = collabs;
  assert.equal(single.source, "antigravity-native");
  assert.equal(single.threadId, "parent");
  assert.equal(single.tool, "invoke_subagent");
  assert.deepEqual(single.receiverThreadIds, ["sub-css-1"]);
  assert.deepEqual(single.agentsStates, { "sub-css-1": { status: "unknown", title: "CSS Engineer" } });

  assert.deepEqual(typed.receiverThreadIds, ["sub-type-1"]);
  assert.deepEqual(typed.agentsStates, { "sub-type-1": { status: "unknown", title: "QA Verifier" } });

  assert.equal(plural.source, "antigravity-native");
  assert.equal(plural.tool, "invoke_subagent");
  assert.deepEqual(plural.receiverThreadIds, ["sub-multi-1", "sub-multi-2"]);
  assert.deepEqual(plural.agentsStates, {
    "sub-multi-1": { status: "running", title: "Researcher" },
    "sub-multi-2": { status: "unknown" },
  });
});

test("native spawn keeps recipient identity and running state when tool itself completes", () => {
  const item = project([event(collab())]).items[0];
  assert.equal(item.status, "completed");
  assert.equal(item.collaboration.source, "codex-native");
  assert.equal(item.collaboration.threadId, "parent");
  assert.equal(item.collaboration.turnId, "turn-parent");
  assert.equal(item.collaboration.senderThreadId, "parent");
  assert.deepEqual(item.collaboration.receiverThreadIds, ["child-1"]);
  assert.deepEqual(item.collaboration.agentsStates["child-1"], { status: "running", message: null });
  assert.equal(item.collaboration.prompt, "Review parser");
  assert.equal(item.collaboration.sessionId, undefined);
});

test("native final snapshot replaces recipient states, including empty snapshots", () => {
  const events = [event(collab({ status: "inProgress" }), {}, "item/started")];
  events.push(event(collab({ agentsStates: { "child-1": { status: "completed", message: "No parser issue" } } })));
  let items = project(events).items;
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].collaboration.agentsStates["child-1"], { status: "completed", message: "No parser issue" });
  events.push(event(collab({ agentsStates: {}, receiverThreadIds: [] })));
  items = project(events).items;
  assert.deepEqual(items[0].collaboration.agentsStates, {});
  assert.deepEqual(items[0].collaboration.receiverThreadIds, []);
});

test("another native thread or turn does not pollute the parent timeline or assistant answer", () => {
  const events = [
    event(collab()),
    event(collab({ id: "other", senderThreadId: "child-1" }), { threadId: "child-1", turnId: "turn-child" }),
    event(collab({ id: "missing-envelope", senderThreadId: "child-1" }), { threadId: undefined }),
    event(collab({ id: "mismatch", senderThreadId: "child-1" })),
    event(collab({ id: "other-turn" }), { turnId: "turn-other" }),
    event({ id: "child-answer", type: "agentMessage", text: "Child-only result" }, { threadId: "child-1", turnId: "turn-child" }),
    event({ id: "parent-answer", type: "agentMessage", text: "Parent result" }),
  ];
  assert.deepEqual(project(events).items.map((item) => item.id), ["spawn-1"]);
  assert.equal(textFromEvents("codex", events, scope), "Parent result");
});

test("old native payloads keep optional fields absent without inventing agent results", () => {
  const old = { id: "old", type: "collabAgentToolCall", tool: "wait", status: "completed" };
  const item = project([event(old)]).items[0];
  assert.equal(item.collaboration.senderThreadId, null);
  assert.deepEqual(item.collaboration.receiverThreadIds, []);
  assert.deepEqual(item.collaboration.agentsStates, {});
  assert.equal(item.collaboration.model, null);
  assert.equal(item.collaboration.prompt, null);
  const events = [event(collab(), {}, "item/started"), event({ id: "spawn-1", type: "collabAgentToolCall", status: "completed" })];
  assert.equal(project(events).items[0].collaboration.agentsStates["child-1"].status, "running");
});

test("projection limits payloads, drops unknown fields, and preserves future status labels", () => {
  const recipients = Array.from({ length: 150 }, (_, i) => "agent-" + i);
  const states = Object.fromEntries(recipients.map((id) => [id, { status: "future-status", message: "x".repeat(9000), privateTransport: "DROP" }]));
  const raw = collab({ receiverThreadIds: recipients, agentsStates: states, prompt: "p".repeat(5000), privateTransport: "DROP" });
  const value = project([event(raw)]).items[0].collaboration;
  assert.equal(value.receiverThreadIds.length, 128);
  assert.equal(Object.keys(value.agentsStates).length, 128);
  assert.equal(value.receiversTruncated, true);
  assert.equal(value.statesTruncated, true);
  assert.equal(value.prompt.length, 4000);
  assert.equal(value.agentsStates["agent-0"].message.length, 8000);
  assert.equal(value.agentsStates["agent-0"].status, "future-status");
  assert.equal(JSON.stringify(value).includes("DROP"), false);
});

test("malformed native fields remain bounded and do not alter object prototypes", () => {
  const states = JSON.parse('{"__proto__":{"status":"running","message":"plain text","polluted":true},"bad":null}');
  const value = project([event(collab({ receiverThreadIds: [null, {}, "child-1", "child-1", "x".repeat(513)], agentsStates: states }))]).items[0].collaboration;
  assert.deepEqual(value.receiverThreadIds, ["child-1"]);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(value.agentsStates, "__proto__"), true);
  assert.equal(value.agentsStates.__proto__.status, "running");
  assert.equal(Object.prototype.hasOwnProperty.call(value.agentsStates, "bad"), false);
});

test("ACP and unknown native tools retain their original generic projection", () => {
  const acp = [{ type: "notification", method: "session/update", params: {
    sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "acp-1", kind: "collabAgentToolCall", title: "provider tool", status: "completed" },
  } }];
  const item = executionFromEvents("claude", acp, { sessionId: "s1" }, "acp").items[0];
  assert.equal(item.title, "provider tool");
  assert.equal(item.collaboration, undefined);
  const unknown = project([event({ id: "future", type: "futureTool", senderThreadId: "other", status: "completed" })]).items[0];
  assert.equal(unknown.type, "futureTool");
  assert.equal(unknown.collaboration, undefined);
});
