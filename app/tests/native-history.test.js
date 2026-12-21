"use strict";
// Synthetic local session files only: no native CLI, credentials or network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { createNativeHistory } = require("../lib/native-history");

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-native-history-"));
  t.after(async () => { assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-native-history-/); await fs.rm(dir, { recursive: true, force: true }); });
  const roots = Object.fromEntries(["codex", "grok", "claude", "kimi"].map(e => [e, [path.join(dir, e)]]));
  const project = path.join(dir, "synthetic-project"); await fs.mkdir(project);
  const write = async (engine, relative, content) => { const file = path.join(roots[engine][0], relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, typeof content === "string" ? content : content.map(r => JSON.stringify(r)).join("\n") + "\n"); return file; };
  const reader = createNativeHistory({ roots, cacheMs: 0, ...options });
  return { dir, roots, project, write, reader };
}
function codex(id, project, title = "Synthetic question") {
  return [{ type: "session_meta", timestamp: "2026-10-25T10:00:00.000Z", payload: { id, cwd: project, timestamp: "2026-10-25T10:00:00.000Z" } },
    { type: "response_item", timestamp: "2026-10-25T10:01:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: title }] } },
    { type: "event_msg", payload: { type: "user_message", message: title } },
    { type: "response_item", timestamp: "2026-10-25T10:02:00.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic answer" }] } }];
}

test("native Codex history appears directly from disk with original identity, cwd and no duplicated event mirror", async t => {
  const f = await fixture(t); await f.write("codex", "2026/10/25/rollout-synthetic.jsonl", codex("native-a", f.project));
  const list = await f.reader.list({}); assert.equal(list.items.length, 1);
  const item = list.items[0]; assert.equal(item.engine, "codex"); assert.equal(item.nativeId, "native-a"); assert.equal(item.project, f.project); assert.equal(item.title, "Synthetic question"); assert.match(item.id, /^nh_[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(list).includes("rollout-synthetic"), false);
  const full = await f.reader.read(item.id); assert.deepEqual(full.messages.map(m => [m.role, m.text]), [["user", "Synthetic question"], ["agent", "Synthetic answer"]]);
  assert.equal(full.canResume, true); assert.equal(full.truncated, false);
});

test("opaque identity is stable across reader restart; no arbitrary client path or unindexed id", async t => {
  const f = await fixture(t); await f.write("codex", "2026/10/25/rollout-a.jsonl", codex("same-id", f.project));
  const first = (await f.reader.list()).items[0], secondReader = createNativeHistory({ roots: f.roots, cacheMs: 0 });
  assert.equal((await secondReader.list()).items[0].id, first.id);
  await assert.rejects(secondReader.read("../../outside"), e => e.statusCode === 400);
  await assert.rejects(secondReader.read("nh_" + "0".repeat(64)), e => e.statusCode === 404);
});

test("missing and unsupported engines are explicit and corrupt files do not hide good sessions", async t => {
  const f = await fixture(t); await f.write("codex", "2026/10/25/rollout-a.jsonl", codex("good", f.project)); await f.write("codex", "2026/10/25/bad.jsonl", "{bad}\n");
  const out = await f.reader.list(); assert.equal(out.items.length, 1); assert.equal(out.statuses.find(s => s.engine === "codex").status, "partial");
  assert.equal(out.statuses.find(s => s.engine === "grok").status, "missing");
  const unsupported = await f.reader.list({ engine: "qwen" }); assert.equal(unsupported.items.length, 0); assert.equal(unsupported.statuses[0].status, "unsupported");
});

test("symlink session files and symlink roots cannot escape fixed history roots", async t => {
  const f = await fixture(t); const outside = path.join(f.dir, "outside.jsonl"); await fs.writeFile(outside, codex("outside", f.project).map(JSON.stringify).join("\n"));
  await fs.mkdir(f.roots.codex[0], { recursive: true });
  try { await fs.symlink(outside, path.join(f.roots.codex[0], "linked.jsonl")); } catch (e) { if (["EPERM", "EACCES"].includes(e.code)) { t.skip("OS does not permit synthetic file symlink"); return; } throw e; }
  assert.equal((await f.reader.list({ engine: "codex" })).items.length, 0);
  const rootLink = path.join(f.dir, "root-link"); await fs.symlink(f.roots.codex[0], rootLink, process.platform === "win32" ? "junction" : "dir");
  const out = await createNativeHistory({ roots: { codex: [rootLink] } }).list({ engine: "codex" }); assert.equal(out.items.length, 0); assert.equal(out.statuses[0].status, "error");
});

test("source identity substitution after listing is rejected and no source data is modified", async t => {
  const f = await fixture(t, { cacheMs: 30000 }); const file = await f.write("codex", "rollout-a.jsonl", codex("before", f.project));
  const listed = (await f.reader.list()).items[0]; const substituted = codex("after", f.project); await fs.writeFile(file, substituted.map(JSON.stringify).join("\n") + "\n");
  const before = await fs.readFile(file, "utf8"); await assert.rejects(f.reader.read(listed.id), e => e.statusCode === 409 || e.statusCode === 404); assert.equal(await fs.readFile(file, "utf8"), before);
});

test("pagination is bounded, filter scoped, deterministic, and refuses malformed cursors", async t => {
  const f = await fixture(t); for (let i = 0; i < 3; i++) await f.write("codex", `rollout-${i}.jsonl`, codex("id-" + i, f.project));
  const a = await f.reader.list({ limit: 2, engine: "codex" }); assert.equal(a.items.length, 2); assert.ok(a.nextCursor);
  const b = await f.reader.list({ limit: 2, engine: "codex", cursor: a.nextCursor }); assert.equal(b.items.length, 1); assert.equal(b.nextCursor, null);
  assert.equal(new Set([...a.items, ...b.items].map(x => x.id)).size, 3);
  await assert.rejects(f.reader.list({ cursor: "../../bad" }), e => e.statusCode === 400);
});

test("large or interrupted history exposes partial coverage, preserves known messages, and never outputs tool payloads", async t => {
  const f = await fixture(t, { maxHistoryBytes: 4096 }); const rows = codex("large", f.project); rows.push({ type: "response_item", payload: { type: "function_call_output", output: "tool-output-must-not-leak" } });
  await f.write("codex", "rollout-large.jsonl", rows.map(JSON.stringify).join("\n") + "\n" + "x".repeat(6000));
  const item = (await f.reader.list()).items[0]; const out = await f.reader.read(item.id); assert.equal(out.truncated, true); assert.equal(out.coverage.history, "partial"); assert.equal(JSON.stringify(out).includes("tool-output-must-not-leak"), false);
});

test("Codex canonical user events exclude injected AGENTS/environment response inputs and assistant event mirrors", async t => {
  const f = await fixture(t); const rows = codex("canonical", f.project, "Actual task");
  rows.splice(1, 0, { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for synthetic workspace" }] } });
  rows.push({ type: "event_msg", payload: { type: "agent_message", message: "Synthetic answer" } });
  await f.write("codex", "rollout-canonical.jsonl", rows); const item = (await f.reader.list()).items[0];
  assert.equal(item.title, "Actual task"); const full = await f.reader.read(item.id); assert.equal(full.messages.length, 2); assert.equal(JSON.stringify(full).includes("AGENTS.md"), false);
});

test("source cwd mutation cannot silently retarget an indexed conversation; missing cwd is read-only", async t => {
  const f = await fixture(t, { cacheMs: 30000 }); const file = await f.write("codex", "rollout-project.jsonl", codex("cwd-bound", f.project));
  const item = (await f.reader.list()).items[0], elsewhere = path.join(f.dir, "other-project"); await fs.mkdir(elsewhere);
  await fs.writeFile(file, codex("cwd-bound", elsewhere).map(JSON.stringify).join("\n"));
  await assert.rejects(f.reader.read(item.id), e => e.statusCode === 409 && e.code === "native_history_project_changed");
  await fs.writeFile(file, codex("cwd-bound", path.join(f.dir, "missing-project")).map(JSON.stringify).join("\n"));
  const refreshed = await f.reader.list({ refresh: true }); assert.equal(refreshed.items[0].canResume, false);
  const full = await f.reader.read(item.id); assert.equal(full.canResume, false); assert.equal(full.messages.length, 2);
});

test("Codex rollback never redisplays abandoned messages as active history", async t => {
  const f = await fixture(t); const rows = codex("rollback", f.project, "Abandoned question");
  rows.push({ type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }, { type: "event_msg", payload: { type: "user_message", message: "Current branch" } });
  await f.write("codex", "rollout-rollback.jsonl", rows); const out = await f.reader.read((await f.reader.list()).items[0].id);
  assert.deepEqual(out.messages.map(m => m.text), ["Current branch"]); assert.equal(out.coverage.history, "partial");
});

test("cached discovery is shared, explicit refresh observes new files without launching any engine", async t => {
  const f = await fixture(t, { cacheMs: 30000 }); await f.write("codex", "rollout-one.jsonl", codex("one", f.project));
  const [a, b] = await Promise.all([f.reader.list(), f.reader.list()]); assert.deepEqual(a, b);
  await f.write("codex", "rollout-two.jsonl", codex("two", f.project)); assert.equal((await f.reader.list()).items.length, 1);
  assert.equal((await f.reader.list({ refresh: "1" })).items.length, 2);
});

test("Claude selects the last main parentUuid chain without abandoned, meta, sidechain or tool content", async t => {
  const f = await fixture(t); const common = { sessionId: "claude-native", cwd: f.project, timestamp: "2026-10-25T11:00:00.000Z" };
  const rows = [
    { ...common, type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: "Original question" } },
    { ...common, type: "assistant", uuid: "a-old", parentUuid: "u", message: { role: "assistant", model: "claude-source-model", content: [{ type: "text", text: "Abandoned answer" }] } },
    { ...common, type: "assistant", uuid: "a-new", parentUuid: "u", message: { role: "assistant", model: "claude-source-model", content: [{ type: "text", text: "Current answer" }, { type: "tool_use", input: { secret: "tool-payload" } }] } },
    { ...common, type: "user", uuid: "side", parentUuid: "a-new", isSidechain: true, message: { role: "user", content: "Sidechain hidden" } },
    { type: "custom-title", customTitle: "Named conversation" },
  ];
  await f.write("claude", "encoded-project/claude-native.jsonl", rows); const item = (await f.reader.list({ engine: "claude" })).items[0];
  assert.equal(item.title, "Named conversation"); assert.equal(item.project, f.project);
  const out = await f.reader.read(item.id); assert.deepEqual(out.messages.map(m => m.text), ["Original question", "Current answer"]); assert.equal(JSON.stringify(out).includes("tool-payload"), false);
});

test("legacy Kimi context is viewable while hashed working directory remains unknown and cannot resume", async t => {
  const f = await fixture(t); await f.write("kimi", "workdir-md5/native-kimi/context.jsonl", [{ role: "_system_prompt", content: "Internal prompt" }, { role: "user", content: [{ type: "text", text: "Kimi question" }] }, { role: "assistant", content: "Kimi answer" }, { role: "tool", content: "Hidden tool output" }]);
  const item = (await f.reader.list({ engine: "kimi" })).items[0]; assert.equal(item.project, null); assert.equal(item.canResume, false);
  const out = await f.reader.read(item.id); assert.deepEqual(out.messages.map(m => m.text), ["Kimi question", "Kimi answer"]); assert.equal(out.coverage.history, "partial");
});

test("Grok summary metadata and ACP chunks are read without credential/config files; rewind preview stays on safe branch", async t => {
  const f = await fixture(t), bucket = encodeURIComponent(f.project), prefix = bucket + "/native-grok/";
  await f.write("grok", prefix + "summary.json", JSON.stringify({ info: { id: "native-grok", cwd: f.project }, generated_title: "Grok existing session", current_model_id: "grok-source-model", created_at: "2026-10-25T09:00:00Z", updated_at: "2026-10-25T10:00:00Z" }));
  const update = (sessionUpdate, content) => ({ sessionId: "native-grok", update: { sessionUpdate, content: { type: "text", text: content } } });
  await f.write("grok", prefix + "updates.jsonl", [update("user_message_chunk", "Abandoned user"), update("agent_message_chunk", "Abandoned answer"), { sessionId: "native-grok", update: { sessionUpdate: "rewind_marker", target_prompt_index: 0 } }, update("user_message_chunk", "New "), update("user_message_chunk", "question"), update("agent_message_chunk", "Safe "), update("agent_message_chunk", "answer"), { sessionId: "other-native", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Wrong session" } } }]);
  const item = (await f.reader.list({ engine: "grok" })).items[0]; assert.equal(item.project, f.project); assert.equal(item.title, "Grok existing session");
  const out = await f.reader.read(item.id); assert.deepEqual(out.messages.map(m => m.text), ["New question", "Safe answer"]); assert.equal(out.coverage.history, "partial"); assert.equal(out.model, "grok-source-model");
  assert.equal(out.catalogUpdatedAt, item.updatedAt, 'opening must retain the catalog clock, not replace it with updates.jsonl mtime');
});

test("bounded history still changes opaque revision when an unread tail is appended", async t => {
  const f = await fixture(t, { maxHistoryBytes: 4096, cacheMs: 30000 });
  const file = await f.write("codex", "rollout-tail.jsonl", codex("tail", f.project).map(JSON.stringify).join("\n") + "\n" + "x".repeat(6000));
  const item = (await f.reader.list()).items[0], before = await f.reader.read(item.id);
  await fs.appendFile(file, "y".repeat(100));
  const after = await f.reader.read(item.id); assert.equal(before.truncated, true); assert.equal(after.truncated, true);
  assert.deepEqual(before.messages, after.messages); assert.notEqual(before.sourceRevision, after.sourceRevision); assert.match(after.sourceRevision, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(after).includes(file), false);
});

test("Grok source revision includes summary changes independently of update stream", async t => {
  const f = await fixture(t, { cacheMs: 30000 }), prefix = "long-bucket/native-grok/";
  const summary = { info: { id: "native-grok", cwd: f.project }, generated_title: "Before", current_model_id: "model-a" };
  const file = await f.write("grok", prefix + "summary.json", JSON.stringify(summary));
  await f.write("grok", prefix + "updates.jsonl", [{ sessionId: "native-grok", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Grok" } } }]);
  const item = (await f.reader.list({ engine: "grok" })).items[0], before = await f.reader.read(item.id);
  await fs.writeFile(file, JSON.stringify({ ...summary, generated_title: "After title" }));
  const after = await f.reader.read(item.id); assert.notEqual(before.sourceRevision, after.sourceRevision); assert.equal(after.project, f.project);
});

test("Grok metadata changing between summary and update reads cannot bind an inconsistent cwd snapshot", async t => {
  const f = await fixture(t, { cacheMs: 30000 }), prefix = "encoded-project/race-grok/";
  const summary = { info: { id: "race-grok", cwd: f.project }, generated_title: "Stable title", current_model_id: "source-model" };
  const summaryFile = await f.write("grok", prefix + "summary.json", JSON.stringify(summary));
  const updatesFile = await f.write("grok", prefix + "updates.jsonl", [{ sessionId: "race-grok", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Question" } } }]);
  const item = (await f.reader.list({ engine: "grok" })).items[0];
  const originalOpen = fs.open; let changed = false;
  fs.open = async function(file, ...args) {
    if (file === updatesFile && !changed) {
      changed = true;
      const replacement = summaryFile + ".synthetic-replacement";
      await fs.writeFile(replacement, JSON.stringify({ ...summary, info: { ...summary.info, cwd: path.join(f.dir, "different-project") } }));
      await fs.rename(replacement, summaryFile);
    }
    return originalOpen.call(this, file, ...args);
  };
  try { await assert.rejects(f.reader.read(item.id), e => e.statusCode === 409 && e.code === "native_history_source_changed"); assert.equal(changed, true); }
  finally { fs.open = originalOpen; }
});

test("Codex canonical agent events work without response items and do not duplicate mirrored commentary/final output", async t => {
  const f = await fixture(t), rows = codex("canonical-agent", f.project, "Task");
  rows.push({ type: "event_msg", payload: { type: "agent_message", message: "Progress", phase: "commentary" } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Progress mirror" }] } },
    { type: "event_msg", payload: { type: "agent_message", message: "Final answer", phase: "final_answer" } });
  await f.write("codex", "rollout-canonical-agent.jsonl", rows); const item = (await f.reader.list()).items[0];
  const out = await f.reader.read(item.id); assert.deepEqual(out.messages.map(m => [m.role, m.text, m.phase || null]), [["user", "Task", null], ["agent", "Progress", "commentary"], ["agent", "Final answer", "final_answer"]]);
  const eventOnly = rows.filter(r => r.type !== "response_item"); await f.write("codex", "rollout-canonical-agent.jsonl", eventOnly);
  assert.deepEqual((await f.reader.read(item.id)).messages.map(m => m.text), ["Task", "Progress", "Final answer"]);
});

test("folder groups cover the whole bounded snapshot, merge engines by cwd, and distinguish equal basenames", async t => {
  const f = await fixture(t), other = path.join(f.dir, "nested", path.basename(f.project)); await fs.mkdir(other, { recursive: true });
  for (let i = 0; i < 35; i++) await f.write("codex", `rollout-many-${i}.jsonl`, codex("many-" + i, f.project));
  const older = await f.write("codex", "rollout-older.jsonl", codex("older", other)); await fs.utimes(older, new Date("2025-01-01"), new Date("2025-01-01"));
  await f.write("grok", "bucket/grok-same/summary.json", JSON.stringify({ info: { id: "grok-same", cwd: f.project }, generated_title: "Other engine same folder" }));
  await f.write("kimi", "hashed/kimi-unassigned/context.jsonl", [{ role: "user", content: "Unassigned" }]);
  const out = await f.reader.list({ limit: 30 }); assert.equal(out.items.length, 30); assert.equal(out.groups.length, 3);
  const primary = out.groups.find(g => g.project === f.project), equalName = out.groups.find(g => g.project === other), unknown = out.groups.find(g => g.project === null);
  assert.equal(primary.count, 36); assert.equal(equalName.count, 1); assert.equal(primary.title, equalName.title); assert.notEqual(primary.key, equalName.key);
  assert.equal(unknown.key, "np_unassigned"); assert.equal(unknown.count, 1);
  assert.equal(out.items.some(i => i.projectKey === equalName.key), false); assert.ok(out.items.every(i => out.groups.some(g => g.key === i.projectKey)));
  const filtered = await f.reader.list({ engine: "grok", projectKey: primary.key }); assert.equal(filtered.groups.length, 1); assert.equal(filtered.groups[0].count, 1); assert.equal(filtered.items[0].engine, "grok");
});

test("folder pagination only uses server-indexed project keys and cursor binds both filter and snapshot", async t => {
  const f = await fixture(t, { cacheMs: 30000 }), other = path.join(f.dir, "other"); await fs.mkdir(other);
  for (let i = 0; i < 4; i++) await f.write("codex", `rollout-${i}.jsonl`, codex("page-" + i, f.project));
  await f.write("codex", "rollout-other.jsonl", codex("other-page", other));
  const groups = (await f.reader.list({ limit: 1 })).groups, primary = groups.find(g => g.project === f.project), second = groups.find(g => g.project === other);
  const a = await f.reader.list({ projectKey: primary.key, limit: 2 }); assert.equal(a.items.length, 2); assert.equal(a.groups.length, 2); assert.ok(a.nextCursor);
  const b = await f.reader.list({ projectKey: primary.key, limit: 2, cursor: a.nextCursor }); assert.equal(b.items.length, 2); assert.equal(b.nextCursor, null);
  assert.equal(new Set([...a.items, ...b.items].map(i => i.id)).size, 4);
  await assert.rejects(f.reader.list({ projectKey: second.key, cursor: a.nextCursor }), e => e.statusCode === 400);
  await assert.rejects(f.reader.list({ projectKey: f.project }), e => e.statusCode === 400);
  await assert.rejects(f.reader.list({ projectKey: "np_" + "0".repeat(64) }), e => e.statusCode === 404);
  await f.write("codex", "rollout-added.jsonl", codex("new-page", f.project)); await f.reader.list({ refresh: true });
  await assert.rejects(f.reader.list({ projectKey: primary.key, cursor: a.nextCursor }), e => e.statusCode === 409);
});

test("Codex session_index real title wins by append order even with older timestamp; empty/corrupt tail does not hide last usable name", async t => {
  const f = await fixture(t); f.roots.codex = [path.join(f.dir, "codex-home", "sessions")];
  await f.write("codex", "rollout-named.jsonl", codex("named", f.project, "First question fallback"));
  const indexFile = path.join(path.dirname(f.roots.codex[0]), "session_index.jsonl");
  await fs.writeFile(indexFile, [JSON.stringify({ id: "named", thread_name: "Old title", updated_at: "2026-10-26T12:00:00Z" }), JSON.stringify({ id: "named", thread_name: "Renamed title", updated_at: "2025-01-01T00:00:00Z" }), JSON.stringify({ id: "named", thread_name: "   ", updated_at: "unknown" }), "{truncated"].join("\n"));
  const reader = createNativeHistory({ roots: f.roots, cacheMs: 0 }), out = await reader.list();
  assert.equal(out.items[0].title, "Renamed title"); assert.equal((await reader.read(out.items[0].id)).title, "Renamed title");
  assert.equal(out.items[0].titleSource, "native-index");
  assert.equal(out.statuses.find(s => s.engine === "codex").titleIndex.status, "partial");
  assert.equal(JSON.stringify(out).includes("session_index.jsonl"), false);
});

test("Codex title index uses bounded tail and ignores unrelated files, while truncated response-input metadata cannot become the title", async t => {
  const f = await fixture(t); f.roots.codex = [path.join(f.dir, "codex-home", "sessions")];
  const rows = [codex("long", f.project)[0], { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md PRIVATE INTERNAL" }] } }, { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "x".repeat(80000) }] } }, { type: "event_msg", payload: { type: "user_message", message: "Actual late question" } }];
  await f.write("codex", "rollout-long.jsonl", rows); const home = path.dirname(f.roots.codex[0]);
  await fs.writeFile(path.join(home, "session_index.jsonl"), "x".repeat(6000) + "\n" + JSON.stringify({ id: "long", thread_name: "Actual saved native title", updated_at: "unknown" }) + "\n");
  await fs.writeFile(path.join(home, "auth.json"), "DO NOT READ AUTH"); await fs.writeFile(path.join(home, "config.toml"), "DO NOT READ CONFIG");
  const originalOpen = fs.open, opened = [];
  fs.open = async function(file, ...args) { opened.push(file); return originalOpen.call(this, file, ...args); };
  try {
    const reader = createNativeHistory({ roots: f.roots, cacheMs: 0, maxIndexBytes: 1024 }), out = await reader.list();
    assert.equal(out.items[0].title, "Actual saved native title"); assert.equal(out.statuses.find(s => s.engine === "codex").titleIndex.truncated, true);
    await fs.unlink(path.join(home, "session_index.jsonl"));
    const fallback = await reader.list({ refresh: true }); assert.equal(fallback.items[0].title.includes("AGENTS.md"), false); assert.equal(fallback.items[0].title.includes("PRIVATE"), false);
    assert.ok(opened.every(p => !["auth.json", "config.toml"].includes(path.basename(p))));
  } finally { fs.open = originalOpen; }
});

test("unsafe title index links are rejected explicitly without following them or hiding valid native history", async t => {
  const f = await fixture(t); f.roots.codex = [path.join(f.dir, "codex-home", "sessions")];
  await f.write("codex", "rollout-link-title.jsonl", codex("title-link", f.project, "Safe fallback"));
  const outside = path.join(f.dir, "external-index.jsonl"); await fs.writeFile(outside, JSON.stringify({ id: "title-link", thread_name: "Unsafe title" }) + "\n");
  try { await fs.symlink(outside, path.join(path.dirname(f.roots.codex[0]), "session_index.jsonl")); } catch (e) { if (["EPERM", "EACCES"].includes(e.code)) { t.skip("OS does not permit synthetic index symlink"); return; } throw e; }
  const out = await createNativeHistory({ roots: f.roots }).list(); assert.equal(out.items[0].title, "Safe fallback");
  assert.equal(out.statuses.find(s => s.engine === "codex").titleIndex.status, "error");
});

test("an unavailable original title is explicitly unnamed rather than a native ID or injected response context", async t => {
  const f = await fixture(t), nativeId = "opaque-original-id-must-not-be-title";
  await f.write("codex", "rollout-no-user-title.jsonl", [codex(nativeId, f.project)[0], { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md internal environment instructions" }] } }]);
  const item = (await f.reader.list({ engine: "codex" })).items[0]; assert.equal(item.title, "未命名对话"); assert.equal(item.titleSource, "unavailable"); assert.equal(item.title.includes(nativeId), false); assert.equal(item.title.includes("AGENTS"), false);
  assert.equal((await f.reader.read(item.id)).title, "未命名对话");
});

test("only explicit Codex subagent/internal sources are excluded; root CLI/VSCode/forks and unknown sources stay listed", async t => {
  const f = await fixture(t, { cacheMs: 30000 });
  const sources = [
    ["child", { subagent: { thread_spawn: { parent_thread_id: "root-parent", depth: 1 } } }],
    ["review", { subagent: "review" }], ["internal", { internal: "guardian" }],
    ["cli", "cli"], ["vscode", "vscode"], ["fork", "cli"], ["future", { future_source: "unknown" }],
  ];
  for (const [id, source] of sources) { const rows = codex(id, f.project, "Visible task " + id); rows[0].payload.source = source; if (id === "fork") rows[0].payload.forked_from_id = "other-root"; await f.write("codex", `rollout-${id}.jsonl`, rows); }
  const out = await f.reader.list({ engine: "codex" }); assert.deepEqual(out.items.map(i => i.nativeId).sort(), ["cli", "fork", "future", "vscode"]);
  assert.equal(out.groups[0].count, 4); const status = out.statuses[0]; assert.equal(status.excluded, 3); assert.equal(status.skipped, 0); assert.equal(status.status, "ready");
  const existing = out.items.find(i => i.nativeId === "cli"), rows = codex("cli", f.project); rows[0].payload.source = { internal: "memory_consolidation" };
  await f.write("codex", "rollout-cli.jsonl", rows); await assert.rejects(f.reader.read(existing.id), e => e.statusCode === 404);
});

test("a bounded title-index tail beginning exactly at a complete newest line does not discard that title", async t => {
  const f = await fixture(t); f.roots.codex = [path.join(f.dir, "codex-home", "sessions")];
  await f.write("codex", "rollout-boundary.jsonl", codex("boundary", f.project, "Fallback question"));
  const row = { id: "boundary", thread_name: "", updated_at: "unknown" };
  row.thread_name = "T".repeat(1023 - Buffer.byteLength(JSON.stringify(row)));
  const encoded = JSON.stringify(row) + "\n"; assert.equal(Buffer.byteLength(encoded), 1024);
  await fs.writeFile(path.join(path.dirname(f.roots.codex[0]), "session_index.jsonl"), "{}\n" + encoded);
  const out = await createNativeHistory({ roots: f.roots, maxIndexBytes: 1024 }).list();
  assert.equal(out.items[0].title, "T".repeat(120)); assert.equal(out.items[0].titleSource, "native-index");
});
