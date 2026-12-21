"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");
const { createNativeHistory } = require("../lib/native-history");

const line = row => JSON.stringify(row) + "\n";
const meta = (cwd, id = "codex-main", source = "cli") => line({ type: "session_meta", payload: { id, cwd, source } });
const event = message => line({ type: "event_msg", payload: { type: "user_message", message } });
const agyMessage = text => line({ type: "USER_INPUT", source: "USER_EXPLICIT", content: text });
const claudeRow = (cwd, uuid, parentUuid, extra = {}) => line({
  cwd, sessionId: "claude-main", uuid, parentUuid, type: "assistant",
  message: { role: "assistant", content: "sample" }, ...extra,
});
async function fixture(t, options = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mh-fast-lookup-"));
  const roots = Object.fromEntries(["codex", "antigravity", "grok", "claude"].map(engine => [engine, [path.join(home, engine)]]));
  const project = path.join(home, "workspace"), codex = roots.codex[0], agy = roots.antigravity[0];
  const rollout = path.join(codex, "sample.jsonl");
  const log = path.join(agy, "brain", "agy-main", ".system_generated", "logs", "transcript_full.jsonl");
  const catalogCacheFile = path.join(home, "catalog.json");
  const readers = [];
  function open(overrides = {}) {
    const reader = createNativeHistory({ roots, cacheMs: 0, ...options, ...overrides });
    readers.push(reader);
    return reader;
  }
  t.after(async () => {
    await Promise.all(readers.map(r => r.close()));
    assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()));
    assert.match(path.basename(home), /^mh-fast-lookup-/);
    await fs.rm(home, { recursive: true, force: true });
  });
  for (const dir of [project, ...Object.values(roots).flat(), path.dirname(log)]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(rollout, meta(project) + event("first"));
  await fs.writeFile(log, agyMessage("initial"));
  return { roots, open, project, rollout, log, agy, codex, catalogCacheFile };
}

function trackScans(t) {
  const calls = [], opendir = fs.opendir;
  t.mock.method(fs, "opendir", async (...args) => { calls.push(args[0]); return opendir(...args); });
  return calls;
}
async function ids(reader) {
  const { items } = await reader.list();
  return Object.fromEntries(items.map(row => [row.engine, row.id]));
}

test("an expired directory index is sufficient for targeted Codex and Antigravity lookups", async t => {
  const f = await fixture(t), reader = f.open(), id = await ids(reader);
  const scans = trackScans(t);
  const old = await reader.describe(id.codex);
  await fs.appendFile(f.rollout, event("new"));
  assert.notEqual((await reader.describe(id.codex)).sourceRevision, old.sourceRevision);
  const agy = await reader.describe(id.antigravity);
  assert.equal(agy.root, undefined);
  assert.equal(agy.fileIdentity, undefined);
  assert.equal(agy.storageRoot, undefined);
  assert.equal(await reader.resolveStorageRoot(id.antigravity), f.agy);
  assert.equal(await reader.resolveStorageRootByNative("antigravity", "agy-main"), f.agy);
  assert.deepEqual(scans, []);
});

test("cold bindings use only the known engine and share concurrent Codex discovery", async t => {
  const f = await fixture(t), id = await ids(f.open()), fresh = f.open();
  const scans = trackScans(t);
  const agy = await fresh.describeForRuntime(id.antigravity, { engine: "antigravity", nativeId: "agy-main" });
  assert.equal(agy.storageRoot, f.agy);
  assert.deepEqual(scans, []);
  const read = () => fresh.describeForRuntime(id.codex, { engine: "codex", nativeId: "codex-main" });
  const [a, b] = await Promise.all([read(), read()]);
  assert.equal(a.fileIdentity, b.fileIdentity);
  assert.equal((await fresh.describe(id.codex)).sourceRevision, a.source.sourceRevision);
  assert.deepEqual(scans, [f.codex]);
});

test("Claude cold requests share one engine scan, reuse the index and supply the prior mainline uuid", async t => {
  const f = await fixture(t), root = f.roots.claude[0], dir = path.join(root, "project");
  const file = path.join(dir, "claude-main.jsonl"), expected = { engine: "claude", nativeId: "claude-main", project: f.project };
  await fs.mkdir(dir);
  const row = (id, parent, extra) => claudeRow(f.project, id, parent, extra);
  await fs.writeFile(file, row("u", null, { type: "user" }) + row("old", "u", { message: { role: "assistant", content: "X".repeat(170000) } })
    + row("main", "u") + row("side", "main", { isSidechain: true }) + row("team", "main", { teamName: "test" })
    + row("meta", "main", { isMeta: true }) + line({ type: "custom-title", customTitle: "Hello" }));
  const id = (await ids(f.open())).claude;
  const fresh = f.open(), scans = trackScans(t);
  const [before, copy] = await Promise.all([fresh.describeForRuntime(id, expected), fresh.describeForRuntime(id, expected)]);
  assert.equal(before.fileIdentity, copy.fileIdentity);
  assert.match(before.fileIdentity, /^[a-f0-9]{64}$/);
  assert.deepEqual(scans, [root, dir]);
  scans.length = 0;
  const added = row("next", "main", { type: "user" }) + row("answer", "next");
  await fs.appendFile(file, added);
  let proof;
  const after = await fresh.verifyRuntimeAppend(before, (tail, previousUuid) => {
    proof = { text: tail.toString(), previousUuid };
    return true;
  });
  assert.deepEqual(proof, { text: added, previousUuid: "main" });
  await fs.appendFile(file, row("another", "answer"));
  await fresh.verifyRuntimeAppend(after, (tail, previousUuid) => previousUuid === "answer");
  assert.notEqual((await fresh.describe(id)).sourceRevision, before.source.sourceRevision);
  assert.deepEqual(scans, []);
});

test("Claude rejects changed owners, workspaces, sidechains, team sessions and modified old prefixes", async t => {
  const f = await fixture(t), reader = f.open(), file = path.join(f.roots.claude[0], "main.jsonl");
  const row = (id, extra) => claudeRow(f.project, id, null, extra);
  const start = row("a");
  await fs.writeFile(file, start);
  const id = (await ids(reader)).claude;
  const before = await reader.describeForRuntime(id);
  for (const extra of [{ isSidechain: true }, { teamName: "team" }, { sessionId: "elsewhere" }, { cwd: f.agy }]) {
    await fs.writeFile(file, row("changed", extra) + start);
    await assert.rejects(reader.describeForRuntime(id), error => [404, 409].includes(error.statusCode));
  }
  await fs.writeFile(file, row("b") + row("new"));
  await assert.rejects(reader.verifyRuntimeAppend(before, () => true), { statusCode: 409 });
});

test("Claude proof refuses untraceable, foreign or truncated prior mainline tails", async t => {
  const f = await fixture(t), reader = f.open(), file = path.join(f.roots.claude[0], "main.jsonl");
  const start = claudeRow(f.project, "head", null);
  await fs.writeFile(file, start);
  const id = (await ids(reader)).claude;
  for (const suffix of [
    claudeRow(f.project, "unknown", "head", { sessionId: "foreign" }),
    claudeRow(f.project, "moved", "head", { cwd: f.agy }),
    claudeRow(f.project, "unterminated", "head").trimEnd(),
    line({ type: "custom-title", customTitle: "x".repeat(140000) }),
    '{"type":"assistant"',
  ]) {
    await fs.writeFile(file, start + suffix);
    const before = await reader.describeForRuntime(id);
    await fs.appendFile(file, claudeRow(f.project, "new", "head"));
    await assert.rejects(reader.verifyRuntimeAppend(before, () => true), { statusCode: 409 });
  }
});

test("disk index is only a location hint and needs no global refresh for a runtime lookup", async t => {
  const f = await fixture(t), settings = { cacheMs: 30000, catalogCacheFile: f.catalogCacheFile };
  const initial = f.open(settings), id = await ids(initial);
  await initial.close();
  const fresh = f.open(settings), scans = trackScans(t);
  const [a, b] = await Promise.all([fresh.describe(id.codex), fresh.resolveStorageRoot(id.antigravity)]);
  assert.equal(a.nativeId, "codex-main");
  assert.equal(b, f.agy);
  assert.deepEqual(scans, []);
  const saved = JSON.parse(await fs.readFile(f.catalogCacheFile, "utf8"));
  const entry = saved.entries.find(r => r.item.id === id.codex);
  const foreign = path.join(f.project, "foreign.jsonl");
  await fs.writeFile(foreign, meta(f.project));
  entry.source.root = f.project;
  entry.source.file = foreign;
  await fs.writeFile(f.catalogCacheFile, JSON.stringify(saved));
  await assert.rejects(f.open(settings).describe(id.codex), { code: "native_history_source_changed" });
});

test("two consecutive JSONL appends retain identity, update revisions and expose only the exact suffix", async t => {
  const f = await fixture(t), reader = f.open(), id = await ids(reader);
  for (const [engine, file, row] of [["codex", f.rollout, event], ["antigravity", f.log, agyMessage]]) {
    let before = await reader.describeForRuntime(id[engine]);
    if (engine === "antigravity") assert.equal(before.source.project, null);
    assert.match(before.fileIdentity, /^[a-f0-9]{64}$/);
    await assert.rejects(reader.verifyRuntimeAppend(before), { statusCode: 409 });
    for (const text of ["first 🦊", "第二轮"]) {
      const tail = row(text);
      await fs.appendFile(file, tail);
      await assert.rejects(reader.verifyRuntimeAppend({ ...before }), { statusCode: 409 });
      await assert.rejects(reader.verifyRuntimeAppend(before, () => false), { statusCode: 409 });
      await assert.rejects(reader.verifyRuntimeAppend(before, () => 1), { statusCode: 409 });
      let bytes;
      const next = await reader.verifyRuntimeAppend(before, data => { bytes = data; return true; });
      assert.deepEqual(bytes, Buffer.from(tail));
      assert.equal(next.size, before.size + bytes.length);
      assert.equal(next.fileIdentity, before.fileIdentity);
      assert.notEqual(next.source.sourceRevision, before.source.sourceRevision);
      assert.equal((await reader.describe(id[engine])).sourceRevision, next.source.sourceRevision);
      before = next;
    }
  }
});

test("appended records must start at a real line boundary in both JSONL formats", async t => {
  const f = await fixture(t), reader = f.open(), id = await ids(reader);
  for (const [engine, file, row] of [["codex", f.rollout, event], ["antigravity", f.log, agyMessage]]) {
    const base = (await fs.readFile(file, "utf8")).trimEnd();
    await fs.writeFile(file, base);
    const before = await reader.describeForRuntime(id[engine]);
    await fs.appendFile(file, row("joined"));
    await assert.rejects(reader.verifyRuntimeAppend(before, () => true), { statusCode: 409 });
    await fs.writeFile(file, base + "\r\n" + row("separate"));
    await reader.verifyRuntimeAppend(before, () => true);
  }
});

test("prefix edits and file replacement cannot pass as an append even when the ID and cwd match", async t => {
  const f = await fixture(t), reader = f.open(), id = (await ids(reader)).codex;
  const body = meta(f.project) + event("hello".repeat(50000));
  await fs.writeFile(f.rollout, body);
  const before = await reader.describeForRuntime(id);
  let count = 0;
  const verify = () => reader.verifyRuntimeAppend(before, () => { count++; return true; });
  await fs.writeFile(f.rollout, body.slice(0, 180000) + "X" + body.slice(180001) + event("tail"));
  await assert.rejects(verify(), { statusCode: 409 });
  await fs.rename(f.rollout, f.rollout + ".bak");
  await fs.writeFile(f.rollout, body + event("identical prefix"));
  await assert.rejects(verify(), { statusCode: 409 });
  assert.equal(count, 0);
  assert.notEqual((await reader.describeForRuntime(id)).fileIdentity, before.fileIdentity);
});

test("a changed owner, cwd or hidden Codex source cannot reuse a cached binding", async t => {
  const f = await fixture(t), reader = f.open(), id = (await ids(reader)).codex;
  await assert.rejects(reader.describeForRuntime(id, { nativeId: "another" }), { statusCode: 409 });
  await assert.rejects(reader.describeForRuntime(id, { project: f.agy }), { statusCode: 409 });
  for (const bad of [meta(f.agy), meta(f.project, "changed"), meta(f.project, "codex-main", { subagent: {} })]) {
    await fs.writeFile(f.rollout, bad);
    await assert.rejects(reader.describe(id), err => [404, 409].includes(err.statusCode));
  }
});

test("a concurrent catalog refresh may retry once for an unchanged source", async t => {
  const f = await fixture(t), reader = f.open(), id = (await ids(reader)).codex;
  const original = fs.open;
  let refreshing = false;
  t.mock.method(fs, "open", async (file, ...args) => {
    if (!refreshing && file === f.rollout) {
      refreshing = true;
      await reader.list({ refresh: true });
    }
    return original(file, ...args);
  });
  assert.equal((await reader.describe(id)).nativeId, "codex-main");
  assert.equal(refreshing, true);
});

test("long rollouts are hashed in cached chunks while public preview and appended tail remain bounded", async t => {
  const f = await fixture(t), reader = f.open(), bytes = 8 * 1024 * 1024;
  await fs.appendFile(f.rollout, event("x".repeat(bytes)));
  const id = (await ids(reader)).codex;
  assert.equal((await reader.read(id)).truncated, true);
  const original = fs.open;
  let total = 0, largest = 0;
  t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await original(file, ...args);
    if (file === f.rollout) {
      const read = handle.read.bind(handle);
      handle.read = async (...params) => {
        const result = await read(...params);
        total += result.bytesRead;
        largest = Math.max(largest, result.bytesRead);
        return result;
      };
    }
    return handle;
  });
  const before = await reader.describeForRuntime(id);
  assert.ok(before.size > bytes);
  assert.match(before.fileIdentity, /^[a-f0-9]{64}$/);
  assert.ok(total > bytes && largest <= 128 * 1024);
  total = 0;
  const cached = await reader.describeForRuntime(id);
  assert.equal(cached.fileIdentity, before.fileIdentity);
  assert.ok(total <= 64 * 1024);
  await fs.appendFile(f.rollout, event("verified"));
  const after = await reader.verifyRuntimeAppend(cached, data => data.toString() === event("verified"));
  assert.equal(after.fileIdentity, before.fileIdentity);
  await fs.appendFile(f.rollout, Buffer.alloc(bytes + 1));
  total = 0;
  let verified = false;
  await assert.rejects(reader.verifyRuntimeAppend(after, () => { verified = true; return true; }), { statusCode: 409 });
  assert.equal(verified, false);
  assert.ok(total <= 64 * 1024);
});

test("an Antigravity workspace or child change is checked even if the transcript itself is untouched", async t => {
  const f = await fixture(t), reader = f.open();
  const db = new DatabaseSync(path.join(f.agy, "conversation_summaries.db"));
  try {
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)");
    const ws = p => JSON.stringify([pathToFileURL(p).href]);
    db.prepare("INSERT INTO conversation_summaries VALUES ('agy-main', 'title', '', '', ?, '', 0)").run(ws(f.project));
    const id = (await ids(reader)).antigravity;
    assert.equal(await reader.resolveStorageRoot(id), f.agy);
    db.prepare("UPDATE conversation_summaries SET workspace_uris=?").run(ws(f.codex));
    await assert.rejects(reader.resolveStorageRoot(id), { statusCode: 409 });
    db.prepare("UPDATE conversation_summaries SET workspace_uris=?, nesting_depth=1").run(ws(f.project));
    await assert.rejects(reader.describe(id), { statusCode: 404 });
  } finally { db.close(); }
});

test("symlink substitution and out-of-budget digests fail closed", async t => {
  const f = await fixture(t, { maxHistoryBytes: 1024 }), reader = f.open(), id = (await ids(reader)).codex;
  const before = await reader.describeForRuntime(id);
  await fs.appendFile(f.rollout, event("x".repeat(1100)));
  const oversized = await reader.describeForRuntime(id);
  assert.equal(oversized.fileIdentity, null);
  await assert.rejects(reader.verifyRuntimeAppend(before), { statusCode: 409 });
  await assert.rejects(reader.verifyRuntimeAppend(oversized), { statusCode: 409 });
  const foreign = path.join(f.project, "other.jsonl");
  await fs.rename(f.rollout, foreign);
  try { await fs.symlink(foreign, f.rollout); }
  catch (e) { if (["EPERM", "EACCES"].includes(e.code)) return t.skip("file symlinks not supported"); throw e; }
  await assert.rejects(reader.describe(id), { code: "native_history_link_unsafe" });
});
