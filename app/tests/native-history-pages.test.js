"use strict";
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { createNativeHistory } = require("../lib/native-history");
async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-native-pages-")), project = path.join(dir, "project"), indexDir = path.join(dir, "offset-indexes");
  await fs.mkdir(project); await fs.mkdir(indexDir);
  const roots = Object.fromEntries(["codex", "grok", "claude", "kimi", "pi", "kimi2"].map(e => [e, [path.join(dir, e)]]));
  const history = createNativeHistory({ roots, pageIndexDir: indexDir, cacheMs: 0, ...options });
  t.after(async () => { await history.close?.(); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-native-pages-/); await fs.rm(dir, { recursive: true, force: true }); });
  const write = async (engine, name, rows) => { const file = path.join(roots[engine][0], name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, rows.map(JSON.stringify).join("\n") + "\n"); return file; };
  return { dir, project, indexDir, roots, history, write };
}
const meta = (id, cwd) => ({ type: "session_meta", payload: { id, cwd, timestamp: "2026-10-26T00:00:00Z" } });
const event = (type, message, rest = {}) => ({ type: "event_msg", timestamp: "2026-10-26T00:00:00Z", payload: { type, message, ...rest } });
async function all(history, id, limit = 11) {
  const pieces = new Map(); let cursor = null, pages = 0;
  do {
    const page = await history.readPage(id, { cursor, limit }); pages++;
    for (const m of page.messages) { const list = pieces.get(m.id) || []; list.push(m); pieces.set(m.id, list); }
    cursor = page.nextCursor; assert.ok(pages < 3000, "pagination must terminate");
  } while (cursor);
  const messages = [...pieces.values()].map(chunks => { chunks.sort((a, b) => a.segment.start - b.segment.start); let end = 0, value = ""; for (const m of chunks) { assert.equal(m.segment.start, end); value += m.text; end = m.segment.end; } assert.equal(end, chunks[0].segment.total); return { ...chunks[0], text: value }; });
  messages.sort((a, b) => a.ordinal - b.ordinal); return { messages, pages };
}

test("source-backed pages expose all 620 canonical messages beyond old preview caps without copying body into indexes", async t => {
  const f = await fixture(t), rows = [meta("long-thread", f.project)], expected = [];
  for (let i = 0; i < 310; i++) for (const [kind, role] of [["user_message", "user"], ["agent_message", "agent"]]) { const value = role + i + " " + "x".repeat(4200); rows.push(event(kind, value)); expected.push([role, value]); }
  await f.write("codex", "rollout-long.jsonl", rows); const item = (await f.history.list({ engine: "codex" })).items[0];
  const description = await f.history.describe(item.id); assert.equal(description.messages, undefined); assert.match(description.sourceRevision, /^[a-f0-9]{64}$/);
  const { messages, pages } = await all(f.history, item.id); assert.ok(pages > 1); assert.deepEqual(messages.map(m => [m.role, m.text]), expected);
  for (const folder of await fs.readdir(f.indexDir)) for (const name of await fs.readdir(path.join(f.indexDir, folder))) {
    const bytes = await fs.readFile(path.join(f.indexDir, folder, name)); assert.equal(bytes.includes(Buffer.from("x".repeat(64))), false, "index must contain offsets, not native transcript copies");
  }
  await f.history.close(); assert.deepEqual(await fs.readdir(f.indexDir), []);
});

test("a long individual native message is losslessly segmented and every UTF16 interval is reachable", async t => {
  const f = await fixture(t, { pageTextChars: 32768 }), value = "Synthetic " + "🙂正文".repeat(120000);
  await f.write("codex", "rollout-single.jsonl", [meta("long-message", f.project), event("user_message", "Question"), event("agent_message", value)]);
  const item = (await f.history.list()).items[0], { messages, pages } = await all(f.history, item.id, 2);
  assert.ok(pages > 2); assert.deepEqual(messages.map(m => m.text), ["Question", value]);
});

test("page cursor is bound to source identity and revision; append changes source without metadata-only description reading the body", async t => {
  const f = await fixture(t), file = await f.write("codex", "rollout-revision.jsonl", [meta("source-a", f.project), event("user_message", "A"), event("agent_message", "B")]);
  await f.write("codex", "rollout-other.jsonl", [meta("source-b", f.project), event("user_message", "C")]);
  const entries = (await f.history.list()).items, item = entries.find(r => r.nativeId === "source-a"), other = entries.find(r => r.nativeId === "source-b");
  const first = await f.history.readPage(item.id, { limit: 1 }); assert.ok(first.nextCursor);
  await assert.rejects(f.history.readPage(other.id, { cursor: first.nextCursor }), e => e.statusCode === 400);
  await fs.appendFile(file, JSON.stringify(event("user_message", "After append")) + "\n");
  await assert.rejects(f.history.readPage(item.id, { cursor: first.nextCursor }), e => e.statusCode === 409);
  const after = await f.history.describe(item.id); assert.notEqual(after.sourceRevision, first.sourceRevision);
  await assert.rejects(f.history.readPage("../../file"), e => e.statusCode === 400);
});

test("Codex rollback removes exactly the last explicit native turn, preserving older complete turns", async t => {
  const f = await fixture(t), rows = [meta("rollback", f.project)];
  for (let i = 0; i < 3; i++) rows.push(event("turn_started", undefined, { turn_id: "turn-" + i }), event("user_message", "User " + i), event("agent_message", "Answer " + i), event("turn_complete", undefined, { turn_id: "turn-" + i }));
  rows.push(event("thread_rolled_back", undefined, { num_turns: 1 }), event("turn_started", undefined, { turn_id: "new" }), event("user_message", "Replacement"), event("agent_message", "Current"));
  await f.write("codex", "rollout-rollback.jsonl", rows); const id = (await f.history.list()).items[0].id;
  assert.deepEqual((await all(f.history, id)).messages.map(m => m.text), ["User 0", "Answer 0", "User 1", "Answer 1", "Replacement", "Current"]);
});

test("Grok native envelopes and marked prompts rewind exactly at the selected prompt boundary", async t => {
  const f = await fixture(t), root = "bucket/grok-real/";
  await fs.mkdir(path.join(f.roots.grok[0], root), { recursive: true });
  await fs.writeFile(path.join(f.roots.grok[0], root, "summary.json"), JSON.stringify({ info: { id: "grok-real", cwd: f.project }, generated_title: "Native Grok", current_model_id: "observed" }));
  const update = (kind, text, promptIndex) => ({ method: "session/update", params: { sessionId: "grok-real", update: { sessionUpdate: kind, content: { type: "text", text }, ...(promptIndex !== undefined ? { _meta: { promptIndex } } : {}) } } });
  const rows = [update("user_message_chunk", "First", 0), update("agent_message_chunk", "Answer 0"), update("user_message_chunk", "Abandoned", 1), update("agent_message_chunk", "Abandoned answer"),
    { method: "_x.ai/session/update", params: { sessionId: "grok-real", update: { sessionUpdate: "rewind_marker", target_prompt_index: 1 } } }, update("user_message_chunk", "Replacement", 1), update("agent_message_chunk", "Current")];
  await f.write("grok", root + "updates.jsonl", rows); const item = (await f.history.list({ engine: "grok" })).items[0];
  assert.deepEqual((await all(f.history, item.id)).messages.map(m => m.text), ["First", "Answer 0", "Replacement", "Current"]);
});

test("Pi native catalog, metadata-only description and latest parent branch all connect to production paging", async t => {
  const f = await fixture(t), rows = [
    { type: "session", version: 3, id: "pi-native", timestamp: "2026-10-26T00:00:00Z", cwd: f.project },
    { type: "message", id: "u0", parentId: null, message: { role: "user", content: "Original question" } },
    { type: "message", id: "old", parentId: "u0", message: { role: "assistant", content: "Abandoned answer" } },
    { type: "message", id: "u1", parentId: "u0", message: { role: "user", content: "Changed question" } },
    { type: "message", id: "new", parentId: "u1", message: { role: "assistant", content: "Current answer" } },
    { type: "session_info", id: "info", parentId: "new", name: "Actual Pi title" },
  ];
  await f.write("pi", "native.jsonl", rows); const item = (await f.history.list({ engine: "pi" })).items[0];
  assert.equal(item.title, "Actual Pi title"); assert.equal(item.nativeFormat, "pi"); assert.equal(item.canResume, false);
  const descriptor = await f.history.describeNative("pi", "pi-native"); assert.equal(descriptor.messages, undefined); assert.equal(descriptor.id, item.id);
  assert.deepEqual((await all(f.history, item.id)).messages.map(m => m.text), ["Original question", "Changed question", "Current answer"]);
});

test("Kimi2 native state/wire connects catalog and paging without conflating a legacy session with the same UUID", async t => {
  const f = await fixture(t), session = path.join(f.roots.kimi2[0], "workspace", "shared-id"); await fs.mkdir(path.join(session, "agents", "main"), { recursive: true });
  const metadata = { cwd: f.project, title: "Actual Kimi2 title", createdAt: 1792972800000 };
  const stateFile = path.join(session, "state.json"); await fs.writeFile(stateFile, JSON.stringify(metadata));
  await f.write("kimi2", "workspace/shared-id/agents/main/wire.jsonl", [{ type: "metadata", protocol_version: "1.5" }, { type: "context.append_message", message: { role: "user", content: "Kimi2 user" } },
    { type: "context.append_loop_event", event: { type: "step.begin", uuid: "step" } }, { type: "context.append_loop_event", event: { type: "content.part", stepUuid: "step", part: { type: "text", text: "Kimi2 answer" } } }, { type: "context.append_loop_event", event: { type: "step.end", uuid: "step" } }]);
  await f.write("kimi", "legacy-hash/shared-id/context.jsonl", [{ role: "user", content: "Legacy user" }]);
  const items = (await f.history.list({ engine: "kimi" })).items; assert.equal(items.length, 2); assert.notEqual(items[0].id, items[1].id);
  await assert.rejects(f.history.describeNative("kimi", "shared-id"), e => e.statusCode === 409);
  const item = items.find(row => row.nativeFormat === "kimi2"); assert.equal(item.title, "Actual Kimi2 title"); assert.equal(item.canResume, false);
  const before = await f.history.describe(item.id); assert.equal(before.messages, undefined);
  assert.deepEqual((await all(f.history, item.id)).messages.map(m => m.text), ["Kimi2 user", "Kimi2 answer"]);
  await fs.writeFile(stateFile, JSON.stringify({ ...metadata, title: "Renamed source title" }));
  assert.notEqual((await f.history.describe(item.id)).sourceRevision, before.sourceRevision);
});

test("closing waits for an active page, rejects new reads and removes indexes only after its lease is released", async t => {
  const f = await fixture(t), file = await f.write("codex", "rollout-close.jsonl", [meta("close-active", f.project), event("user_message", "User"), event("agent_message", "Answer")]);
  const id = (await f.history.list()).items[0].id; await f.history.readPage(id);
  let enter, release; const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const originalOpen = fs.open; let count = 0;
  fs.open = async function(name, ...args) { if (name === file && ++count === 2) { enter(); await gate; } return originalOpen.call(this, name, ...args); };
  try {
    const active = f.history.readPage(id); await entered; let closed = false;
    const closing = f.history.close().then(() => { closed = true; }); await Promise.resolve(); assert.equal(closed, false);
    await assert.rejects(f.history.readPage(id), e => e.statusCode === 503);
    release(); assert.equal((await active).messages.length, 2); await closing; assert.equal(closed, true); assert.deepEqual(await fs.readdir(f.indexDir), []);
  } finally { release(); fs.open = originalOpen; }
});

test("failed offset-index removal is reported and retains its exact cleanup handle for a later close retry", async t => {
  const f = await fixture(t); await f.write("codex", "rollout-cleanup.jsonl", [meta("cleanup", f.project), event("user_message", "User")]);
  await f.history.readPage((await f.history.list()).items[0].id);
  const originalRemove = fs.rm; let rejected = false;
  fs.rm = async function(file, options) { if (path.dirname(file) === f.indexDir && !rejected) { rejected = true; throw Object.assign(new Error("Synthetic exact-owned index removal failure"), { code: "EPERM" }); } return originalRemove.call(this, file, options); };
  try {
    await assert.rejects(f.history.close(), e => e.statusCode === 503 && e.code === "native_history_index_cleanup_failed");
    assert.equal(rejected, true); assert.equal((await fs.readdir(f.indexDir)).length, 1);
    await assert.rejects(f.history.readPage((await f.history.list()).items[0].id), e => e.statusCode === 503);
    await f.history.close(); assert.deepEqual(await fs.readdir(f.indexDir), []);
  } finally { fs.rm = originalRemove; }
});

test("an invalid cursor position releases its index lease before a source revision rebuild", async t => {
  const f = await fixture(t), file = await f.write("codex", "rollout-position.jsonl", [meta("position", f.project), event("user_message", "User"), event("agent_message", "Answer")]);
  const id = (await f.history.list()).items[0].id, first = await f.history.readPage(id, { limit: 1 });
  const decoded = JSON.parse(Buffer.from(first.nextCursor.slice(3), "base64url").toString("utf8")); decoded.r = 999999;
  const invalid = "np_" + Buffer.from(JSON.stringify(decoded)).toString("base64url");
  await assert.rejects(f.history.readPage(id, { cursor: invalid }), e => e.statusCode === 400);
  await fs.appendFile(file, JSON.stringify(event("user_message", "After invalid cursor")) + "\n");
  let timer;
  try { const next = await Promise.race([f.history.readPage(id), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("index lease was not released")), 2000); })]); assert.ok(next.messages.some(m => m.text === "After invalid cursor")); }
  finally { clearTimeout(timer); }
});

test("Codex durable task_started/task_complete tags keep steering inputs inside one native turn when rolling back", async t => {
  const f = await fixture(t), rows = [meta("durable-tags", f.project),
    event("task_started", undefined, { turn_id: "first" }), event("user_message", "First user"), event("agent_message", "First answer"), event("task_complete", undefined, { turn_id: "first" }),
    event("task_started", undefined, { turn_id: "second" }), event("user_message", "Second user"), event("user_message", "Steering in same turn"), event("agent_message", "Abandoned answer"), event("task_complete", undefined, { turn_id: "second" }),
    event("thread_rolled_back", undefined, { num_turns: 1 })];
  await f.write("codex", "rollout-durable.jsonl", rows); const id = (await f.history.list()).items[0].id;
  assert.deepEqual((await all(f.history, id)).messages.map(m => m.text), ["First user", "First answer"]);
});
