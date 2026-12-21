"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createNativeHistory } = require("../lib/native-history");

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-native-status-"));
  const roots = Object.fromEntries(["codex", "grok", "cursor", "antigravity"].map(engine =>
    [engine, [path.join(dir, engine, "sessions")]]));
  const reader = createNativeHistory({ roots, cacheMs: 0, ...options });
  t.after(async () => {
    await reader.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^mh-native-status-/);
    await fs.rm(dir, { recursive: true, force: true });
  });
  async function write(engine, relative, text) {
    const file = path.join(roots[engine][0], relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  const codex = id => write("codex", id + ".jsonl", JSON.stringify({ type: "session_meta", payload: { id, cwd: dir } }) + "\n");
  return { reader, write, roots, codex, dir };
}

test("native list keeps missing roots, failed roots and skipped files distinct from scan limits", async t => {
  const { reader, roots, codex, write } = await fixture(t);
  await codex("good");
  await write("codex", "damaged.jsonl", "{bad json}\n");
  await fs.mkdir(path.dirname(roots.cursor[0]), { recursive: true });
  await fs.writeFile(roots.cursor[0], "not a directory");
  const result = await reader.list();
  const status = Object.fromEntries(result.statuses.map(s => [s.engine, s]));
  assert.equal(result.truncated, false);
  assert.equal(status.grok.status, "missing");
  assert.equal(status.cursor.status, "error");
  assert.equal(status.cursor.reason, "native_history_root_unavailable");
  assert.equal(status.codex.status, "partial");
  assert.equal(status.codex.skipped, 1);
  assert.equal(status.codex.truncated, false);
  assert.equal(status.codex.reason, "native_history_entries_skipped");
  assert.deepEqual(result.items.map(row => row.nativeId), ["good"]);
});

test("a damaged optional title index does not count as a missing conversation", async t => {
  const { reader, write, codex } = await fixture(t);
  await codex("visible");
  await write("codex", "../session_index.jsonl", "bad title row\n");
  const { statuses: [status], items } = await reader.list({ engine: "codex" });
  assert.equal(items[0].nativeId, "visible");
  assert.equal(status.titleIndex.status, "partial");
  assert.equal(status.titleIndex.skipped, 1);
  assert.equal(status.skipped, 0);
  assert.equal(status.status, "ready");
});

test("a real scan limit is visible globally and only on the affected engine", async t => {
  const { reader, codex } = await fixture(t, { maxFiles: 1, cacheMs: 30000 });
  await codex("a");
  await codex("b");
  const all = await reader.catalogSnapshot();
  const codexStatus = all.statuses.find(s => s.engine === "codex");
  assert.equal(all.truncated, true);
  assert.equal(codexStatus.reason, "native_history_scan_limit");
  assert.equal(codexStatus.truncated, true);
  assert.equal((await reader.list({ engine: "codex" })).truncated, true);
  assert.equal((await reader.list({ engine: "grok" })).truncated, false);
});

test("old disk catalogs still start warm, separating incomplete titles from real engine limits", async t => {
  const { roots, dir, codex } = await fixture(t);
  const options = { roots, cacheMs: 30000, catalogCacheFile: path.join(dir, "catalog.json") };
  await codex("old");
  const writer = createNativeHistory(options);
  try { await writer.list(); } finally { await writer.close(); }
  const saved = JSON.parse(await fs.readFile(options.catalogCacheFile, "utf8"));
  for (const s of saved.statuses) delete s.truncated;
  Object.assign(saved.statuses.find(s => s.engine === "codex"), {
    status: "partial", skipped: 1, reason: "native_history_title_index_partial",
    titleIndex: { status: "partial", skipped: 1, truncated: false }
  });
  Object.assign(saved.statuses.find(s => s.engine === "cursor"), { status: "partial", reason: "native_history_scan_limit" });
  saved.truncated = true;
  await fs.writeFile(options.catalogCacheFile, JSON.stringify(saved));
  await codex("new");
  const fresh = createNativeHistory(options);
  try {
    const first = await fresh.list();
    assert.deepEqual(first.items.map(row => row.nativeId), ["old"]);
    assert.equal(first.statuses.find(row => row.engine === "cursor").truncated, true);
    const status = first.statuses.find(row => row.engine === "codex");
    assert.equal(status.status, "ready");
    assert.equal(status.skipped, 0);
    assert.equal(status.titleIndex.skipped, 1);
  } finally { await fresh.close(); }
});

test("irrelevant files after the last eligible Cursor and Antigravity records do not trigger a scan limit", async t => {
  const { reader, write } = await fixture(t, { maxFiles: 1 });
  await write("cursor", "project/agent-transcripts/one.jsonl", JSON.stringify({ role: "user", content: "hello" }));
  await write("cursor", "project/agent-transcripts/z.tmp", "");
  await write("antigravity", "brain/one/.system_generated/logs/transcript.jsonl", JSON.stringify({ type: "USER_INPUT", content: "hello" }));
  await write("antigravity", "brain/z.tmp", "");
  // Filesystem enumeration order varies. Put the irrelevant file last on every OS.
  t.mock.method(fs, "opendir", async dir =>
    (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)));
  const result = await reader.list();
  assert.deepEqual(result.items.map(row => row.engine).sort(), ["antigravity", "cursor"]);
  assert.equal(result.truncated, false);
  await write("cursor", "project/agent-transcripts/two.jsonl", JSON.stringify({ role: "user", content: "more" }));
  await write("antigravity", "brain/two/.system_generated/logs/transcript.jsonl", JSON.stringify({ type: "USER_INPUT", content: "more" }));
  const limited = await reader.list({ refresh: true });
  assert.deepEqual(limited.statuses.filter(s => s.truncated).map(s => s.engine).sort(), ["antigravity", "cursor"]);
});
