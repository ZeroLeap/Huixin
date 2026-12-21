"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");
const { createNativeHistory } = require("../lib/native-history");

async function mkTempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("Antigravity discovery reads SQLite summaries, excludes subagents, unwraps USER_REQUEST and pages PLANNER_RESPONSE", async t => {
  const dir = await mkTempDir(t, "mh-agy-history-");
  const root = path.join(dir, "antigravity"), project = path.join(dir, "my-app");
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(root, { recursive: true });

  const dbPath = path.join(root, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    last_modified_time TEXT NOT NULL DEFAULT '',
    workspace_uris TEXT NOT NULL DEFAULT '',
    parent_conversation_id TEXT NOT NULL DEFAULT '',
    nesting_depth INTEGER NOT NULL DEFAULT 0
  )`);
  const wsJson = JSON.stringify([pathToFileURL(project).href]);
  const ins = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)");
  ins.run("conv-main", "Fix sidebar query", "preview", "2026-11-19 10:00:00.1234567+00:00", wsJson, "", 0);
  ins.run("conv-no-traj", "No trajectory yet", "preview2", "2026-11-19 09:00:00+00:00", wsJson, "", 0);
  ins.run("conv-sub", "Subagent task", "sub", "2026-11-19 10:05:00+00:00", wsJson, "conv-main", 1);
  db.close();

  const mainLogs = path.join(root, "brain", "conv-main", ".system_generated", "logs");
  const noTrajLogs = path.join(root, "brain", "conv-no-traj", ".system_generated", "logs");
  const subLogs = path.join(root, "brain", "conv-sub", ".system_generated", "logs");
  await fs.mkdir(mainLogs, { recursive: true });
  await fs.mkdir(noTrajLogs, { recursive: true });
  await fs.mkdir(subLogs, { recursive: true });
  await fs.mkdir(path.join(root, "conversations"), { recursive: true });
  await fs.writeFile(path.join(root, "conversations", "conv-main.db"), "synthetic-sqlite-marker");
  const mainTranscript = [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-19T10:00:00Z", content: "<USER_REQUEST>\nWhy is sidebar slow?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-19T10:00:02Z", content: "", tool_calls: [{ name: "read_file" }] },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-19T10:00:03Z", content: "TOOL_OUTPUT_MUST_NOT_SHOW" },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-19T10:00:05Z", content: "Because of DSH codec loop and Grok depth 4." },
  ];
  await fs.writeFile(path.join(mainLogs, "transcript_full.jsonl"), mainTranscript.map(JSON.stringify).join("\n") + "\n");
  await fs.writeFile(path.join(noTrajLogs, "transcript_full.jsonl"), JSON.stringify(mainTranscript[0]) + "\n");
  await fs.writeFile(path.join(subLogs, "transcript_full.jsonl"), JSON.stringify(mainTranscript[0]) + "\n");

  const reader = createNativeHistory({ roots: { antigravity: [root] }, cacheMs: 0 });
  t.after(() => reader.close());
  const out = await reader.list({ engine: "antigravity" });
  assert.equal(out.items.length, 2);
  assert.equal(out.statuses[0].status, "ready");
  assert.equal(out.statuses[0].excluded, 1);
  const item = out.items.find(x => x.nativeId === "conv-main");
  const noTraj = out.items.find(x => x.nativeId === "conv-no-traj");
  assert.ok(item && noTraj);
  assert.equal(item.engine, "antigravity");
  assert.equal(item.nativeId, "conv-main");
  assert.equal(item.title, "Fix sidebar query");
  assert.equal(item.project.toLowerCase(), project.toLowerCase());
  assert.equal(item.canResume, true);
  assert.equal(item.reason, null);
  assert.equal(noTraj.canResume, false);
  assert.equal(noTraj.reason, "antigravity_trajectory_missing");
  assert.equal(out.groups[0].engines[0].engine, "antigravity");
  assert.equal(out.groups[0].engines[0].count, 2);

  const described = await reader.describe(item.id);
  assert.equal(described.canResume, true);
  assert.equal(described.root, undefined, "public DTO must never expose host storage root");
  assert.equal(await reader.resolveStorageRoot(item.id), root);
  assert.equal((await reader.describe(noTraj.id)).canResume, false);

  const page = await reader.readPage(item.id, { limit: 10 });
  assert.deepEqual(page.messages.map(m => [m.role, m.text]), [
    ["user", "Why is sidebar slow?"],
    ["agent", "Because of DSH codec loop and Grok depth 4."],
  ]);
  assert.equal(JSON.stringify(page).includes("TOOL_OUTPUT_MUST_NOT_SHOW"), false);
});

test("Cursor discovery maps workspaceStorage slugs to real paths, skips subagents/empty logs, and pages user/assistant turns", async t => {
  const dir = await mkTempDir(t, "mh-cursor-history-");
  const cursorRoot = path.join(dir, "cursor-projects");
  const wsRoot = path.join(dir, "workspaceStorage");
  const realProject = path.join(dir, "项目-Demo");
  await fs.mkdir(realProject, { recursive: true });
  const slug = realProject.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

  const wsEntry = path.join(wsRoot, "hash123");
  await fs.mkdir(wsEntry, { recursive: true });
  await fs.writeFile(path.join(wsEntry, "workspace.json"), JSON.stringify({ folder: pathToFileURL(realProject).href }));

  const transcripts = path.join(cursorRoot, slug, "agent-transcripts");
  await fs.mkdir(path.join(transcripts, "cur-1", "subagents"), { recursive: true });
  await fs.mkdir(path.join(transcripts, "cur-empty"), { recursive: true });
  await fs.writeFile(path.join(transcripts, "cur-1", "cur-1.jsonl"), [
    { role: "user", message: { content: [{ type: "text", text: "<user_query>\nBuild agent grouping\n</user_query>" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "Grouping implemented cleanly." }] } },
  ].map(JSON.stringify).join("\n") + "\n");
  await fs.writeFile(path.join(transcripts, "cur-1", "subagents", "sub.jsonl"), JSON.stringify({ role: "user", message: { content: "subagent" } }) + "\n");
  await fs.writeFile(path.join(transcripts, "cur-empty", "cur-empty.jsonl"), JSON.stringify({ type: "turn_ended", status: "error" }) + "\n");

  const reader = createNativeHistory({ roots: { cursor: [cursorRoot] }, cursorWorkspaceRoots: [wsRoot], cacheMs: 0 });
  t.after(() => reader.close());
  const out = await reader.list({ engine: "cursor" });
  assert.equal(out.items.length, 1);
  assert.equal(out.statuses[0].status, "ready");
  assert.equal(out.statuses[0].excluded, 1);
  const item = out.items[0];
  assert.equal(item.engine, "cursor");
  assert.equal(item.nativeId, "cur-1");
  assert.equal(item.title, "Build agent grouping");
  assert.equal(item.project.toLowerCase(), realProject.toLowerCase());
  assert.equal(item.canResume, false);

  const page = await reader.readPage(item.id, { limit: 10 });
  assert.deepEqual(page.messages.map(m => [m.role, m.text]), [
    ["user", "Build agent grouping"],
    ["agent", "Grouping implemented cleanly."],
  ]);
});

test("Grok depth-2 cap ignores deep attachment subdirs and Claude prefix truncation avoids false corrupt status", async t => {
  const dir = await mkTempDir(t, "mh-perf-bounds-");
  const grokRoot = path.join(dir, "grok"), claudeRoot = path.join(dir, "claude"), project = path.join(dir, "proj");
  await fs.mkdir(project, { recursive: true });

  // Grok: summary.json at depth 2, plus deep noise at depth 3/4 that must not inflate scan
  const grokSession = path.join(grokRoot, "bucket", "g1");
  await fs.mkdir(path.join(grokSession, "attachments", "deep"), { recursive: true });
  await fs.writeFile(path.join(grokSession, "summary.json"), JSON.stringify({ info: { id: "g1", cwd: project }, generated_title: "Grok ok" }));
  await fs.writeFile(path.join(grokSession, "attachments", "deep", "summary.json"), "{invalid");

  // Claude: valid header + user message followed by >64KB line so 64KB prefix cuts mid-line
  const claudeDir = path.join(claudeRoot, "proj-bucket");
  await fs.mkdir(claudeDir, { recursive: true });
  const bigRows = [
    { type: "user", uuid: "u1", parentUuid: null, sessionId: "c1", cwd: project, timestamp: "2026-11-19T00:00:00Z", message: { role: "user", content: "Claude hello" } },
    { type: "assistant", uuid: "a1", parentUuid: "u1", sessionId: "c1", cwd: project, timestamp: "2026-11-19T00:00:01Z", message: { role: "assistant", content: "A".repeat(80000) } },
  ];
  await fs.writeFile(path.join(claudeDir, "c1.jsonl"), bigRows.map(JSON.stringify).join("\n") + "\n");

  const reader = createNativeHistory({ roots: { grok: [grokRoot], claude: [claudeRoot] }, cacheMs: 0 });
  t.after(() => reader.close());
  const out = await reader.list();
  assert.equal(out.items.length, 2);
  assert.equal(out.statuses.find(s => s.engine === "grok").status, "ready");
  assert.equal(out.statuses.find(s => s.engine === "claude").status, "ready");
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].engines.length, 2);
});

test("Disk catalog cache hydrates immediately across restarts without persisting transcript bodies", async t => {
  const dir = await mkTempDir(t, "mh-disk-cache-");
  const codexRoot = path.join(dir, "codex", "sessions"), project = path.join(dir, "proj");
  const cacheFile = path.join(dir, "native-catalog-cache.json");
  await fs.mkdir(codexRoot, { recursive: true });
  await fs.mkdir(project, { recursive: true });
  const rows = [
    { type: "session_meta", payload: { id: "cx-1", cwd: project, timestamp: "2026-11-19T00:00:00Z" } },
    { type: "event_msg", timestamp: "2026-11-19T00:00:01Z", payload: { type: "user_message", message: "Cache test title" } },
    { type: "event_msg", timestamp: "2026-11-19T00:00:02Z", payload: { type: "agent_message", message: "PRIVATE_AGENT_BODY_SENTINEL", phase: "final_answer" } },
  ];
  await fs.writeFile(path.join(codexRoot, "rollout-cx-1.jsonl"), rows.map(JSON.stringify).join("\n") + "\n");

  const r1 = createNativeHistory({ roots: { codex: [codexRoot] }, cacheMs: 60000, catalogCacheFile: cacheFile });
  const first = await r1.list();
  assert.equal(first.items.length, 1);
  await r1.close();

  const rawCache = await fs.readFile(cacheFile, "utf8");
  assert.equal(rawCache.includes("PRIVATE_AGENT_BODY_SENTINEL"), false, "disk cache must never persist message bodies");

  const r2 = createNativeHistory({ roots: { codex: [codexRoot] }, cacheMs: 60000, catalogCacheFile: cacheFile });
  const hydrated = await r2.list();
  assert.equal(hydrated.items.length, 1);
  assert.equal(hydrated.items[0].title, "Cache test title");
  await r2.close();
});
