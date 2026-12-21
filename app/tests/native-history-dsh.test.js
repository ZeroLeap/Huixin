"use strict";
// Synthetic canonical files only; installed DSH imports are pure codec/fold.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), path = require("node:path"), os = require("node:os"), zlib = require("node:zlib"), crypto = require("node:crypto");
const { createNativeHistory } = require("../lib/native-history");
const { encodeSegment, projectKey } = require("../lib/native-history-dsh");
const { planNativeFiles, stageNativeFiles, restoreNativeFiles, purgeNativeFiles } = require("../lib/native-session-files");
const stamp = Date.parse("2026-10-26T00:00:00Z");
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
function header(id, cwd, extra = {}) { return { type: "session", version: 4, id, createdAt: stamp, ...(cwd ? { cwd } : {}), isSeeded: false, delegationDepth: 0, ...extra }; }
function user(seq, text, extra = {}) { return { type: "user/message", seq, time: stamp + seq + 1, data: { id: "u" + seq, role: "user", source: { kind: "user" }, content: [{ type: "text", text }] }, surfaceOp: "append", ...extra }; }
function log(id, cwd, text = "QUESTION_MARKER", extra = {}) {
  return [header(id, cwd, extra), user(0, "ABANDONED_MARKER"), user(1, text, { surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] }),
    { type: "turn/start", seq: 2, time: stamp + 3, data: { turn: 1 } }, { type: "step/start", seq: 3, time: stamp + 4, data: { turn: 1, step: 1 } },
    { type: "assistant/message", seq: 4, time: stamp + 5, data: { turn: 1, step: 1, stream: [], message: { id: "a1", role: "assistant", source: { kind: "model", provider: "fixture", model: "fixture-model" }, content: [{ type: "text", text: "ANSWER_MARKER" }] } }, surfaceOp: "append" },
    { type: "step/end", seq: 5, time: stamp + 6, data: { turn: 1, step: 1 } }, { type: "turn/end", seq: 6, time: stamp + 7, data: { turn: 1 } },
    { type: "model/selection", seq: 7, time: stamp + 8, data: { provider: "fixture", model: "next-model", reasoningEffort: "high" } },
    { type: "session/title", seq: 8, time: stamp + 9, data: { title: "Synthetic DSH title", messageSeqs: [], source: { kind: "user" } } }];
}
async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-dsh-history-")), root = path.join(dir, "sessions"), project = path.join(dir, "source-project"), attachments = path.join(dir, "attachments", "v1", "KEEP.bin");
  await fs.mkdir(root); await fs.mkdir(project); await fs.writeFile(path.join(project, "KEEP.txt"), "source sentinel");
  await fs.mkdir(path.dirname(attachments), { recursive: true }); await fs.writeFile(attachments, "shared sentinel");
  t.after(async () => { assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-dsh-history-/); assert.equal(await fs.realpath(dir), dir); await fs.rm(dir, { recursive: true, force: true }); });
  const readers = [];
  const reader = (more = {}) => { const result = createNativeHistory({ roots: { dsh: [root] }, cacheMs: 0, ...options, ...more }); readers.push(result); return result; };
  t.after(async () => { for (const r of readers) await r.close(); });
  async function write(id = "fixture", rows = log(id, project), compression = "none", version = rows[0].version, cwd = rows[0].cwd) {
    const owner = path.join(root, cwd === undefined ? "_no-cwd" : projectKey(cwd), encodeSegment(id));
    const file = path.join(owner, `session${version ? ".v" + version : ""}.jsonl${compression === "zstd" ? ".zstd" : ""}`);
    await fs.mkdir(owner, { recursive: true });
    const lines = rows.map(row => Buffer.from(JSON.stringify(row) + "\n"));
    // DSH uses concatenated independent checksummed frames, header first.
    const bytes = compression === "zstd" ? Buffer.concat(lines.map(line => zlib.zstdCompressSync(line, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }))) : Buffer.concat(lines);
    await fs.writeFile(file, bytes); return { file, owner, bytes };
  }
  return { dir, root, project, attachments, reader, write };
}
async function listed(reader) { const out = await reader.list({ engine: "dsh" }); assert.equal(out.items.length, 1, JSON.stringify(out.statuses)); return out.items[0]; }
async function unchanged(f, file, bytes) { assert.equal(hash(await fs.readFile(file)), hash(bytes)); assert.equal(await fs.readFile(f.attachments, "utf8"), "shared sentinel"); assert.equal(await fs.readFile(path.join(f.project, "KEEP.txt"), "utf8"), "source sentinel"); }

for (const encoding of ["none", "zstd"]) test(`DSH v4 ${encoding}: installed strict codec/fold, metadata, zero-cache pages and original bytes`, { timeout: 15000 }, async t => {
  const f = await fixture(t), src = await f.write("fixture", undefined, encoding), r = f.reader();
  const item = await listed(r); assert.equal(item.nativeId, "fixture"); assert.equal(item.project, f.project); assert.equal(item.title, "Synthetic DSH title"); assert.equal(item.model, null); assert.equal(item.modelSelection, "next-model");
  assert.equal(item.updatedAt, new Date(stamp + 2).toISOString()); assert.equal(item.canResume, false); assert.equal(JSON.stringify(item).includes("MARKER"), false);
  const last = await r.readPage(item.id, { limit: 1 }); assert.deepEqual(last.messages.map(row => [row.role, row.text]), [["agent", "ANSWER_MARKER"]]);
  assert.equal(last.messages[0].model, "fixture-model"); const first = await r.readPage(item.id, { limit: 1, cursor: last.nextCursor }); assert.deepEqual(first.messages.map(row => row.text), ["QUESTION_MARKER"]); assert.equal(first.nextCursor, null);
  assert.equal(first.coverage.history, "complete"); assert.equal(JSON.stringify([first, last]).includes("ABANDONED"), false); await unchanged(f, src.file, src.bytes);
  assert.deepEqual((await fs.readdir(src.owner)).sort(), [path.basename(src.file)]); // no plaintext/index copy
});

test("DSH pagination splits long Unicode without loss and rejects invalid cursors/limits", async t => {
  const f = await fixture(t, { pageTextChars: 1024 }), text = "长😀段".repeat(1500); await f.write("unicode", [header("unicode", f.project), user(0, text)]); const r = f.reader(), item = await listed(r);
  let cursor, assembled = "", count = 0;
  do { const page = await r.readPage(item.id, { limit: 1, cursor }); assert(page.messages[0].text.length <= 1025); assert(!/^[\uDC00-\uDFFF]/.test(page.messages[0].text)); assert(!/[\uD800-\uDBFF]$/.test(page.messages[0].text)); assembled = page.messages[0].text + assembled; cursor = page.nextCursor; count++; } while (cursor);
  assert(count > 1); assert.equal(assembled, text);
  for (const limit of [0, 101, 1.5, "1e0", {}]) await assert.rejects(r.readPage(item.id, { limit }), { code: "native_history_page_limit_invalid" });
  for (const cursor of ["../bad", "nd_" + Buffer.from("{}").toString("base64url")]) await assert.rejects(r.readPage(item.id, { cursor }), { code: "native_history_page_cursor_invalid" });
});

test("DSH generation inventory changes invalidate a captured cursor and highest generation never falls back", async t => {
  const f = await fixture(t); await f.write(); const r = f.reader({ cacheMs: 30000 }), item = await listed(r), page = await r.readPage(item.id, { limit: 1 });
  await f.write("fixture", [header("fixture", f.project, { version: 3 })], "none", 3);
  await assert.rejects(r.readPage(item.id, { cursor: page.nextCursor }), { code: "native_history_page_cursor_stale" });
  const future = await f.write("fixture", [header("fixture", f.project, { version: 5 })], "none", 5);
  await assert.rejects(r.describe(item.id), { code: "dsh_history_format_unsupported", statusCode: 501 });
  const out = await r.list({ engine: "dsh", refresh: true }); assert.equal(out.items.length, 0); assert.equal(out.statuses[0].reason, "dsh_history_format_unsupported"); assert.equal(hash(await fs.readFile(future.file)), hash(future.bytes));
});

test("DSH old format is explicitly unsupported, not an empty successful history", async t => {
  const f = await fixture(t); await f.write("legacy", [header("legacy", f.project, { version: 3 })], "none", 3);
  const out = await f.reader().list({ engine: "dsh" }); assert.equal(out.items.length, 0); assert.equal(out.statuses[0].reason, "dsh_history_format_unsupported"); assert.equal(out.statuses[0].status, "partial");
});

test("DSH physical seq ranges fold correctly and seeded prefix stays within the child file", async t => {
  const f = await fixture(t), rows = [header("seeded", f.project, { isSeeded: true, parentSession: "parent-is-not-opened" }), user(0, "INHERITED_A"), user(1, "INHERITED_B"),
    { type: "session/end-seed", seq: 2, time: stamp + 3, data: { inherited: true } },
    user(3, "CURRENT_CHILD", { surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 }, sourceEventSeqs: [[0, 1]] })];
  await f.write("seeded", rows); const r = f.reader(), item = await listed(r), page = await r.readPage(item.id); assert.deepEqual(page.messages.map(row => row.text), ["CURRENT_CHILD"]);
  assert.equal((await fs.readdir(path.join(f.root, projectKey(f.project)))).length, 1);
});

test("DSH selected corrupt generation never falls back, and unknown physical encoding is unsupported", async t => {
  const f = await fixture(t); await f.write("corrupt", [header("corrupt", f.project, { version: 3 })], "none", 3); const current = await f.write("corrupt"); await fs.writeFile(current.file, "{broken}\n");
  let out = await f.reader().list({ engine: "dsh" }); assert.equal(out.items.length, 0); assert.match(out.statuses[0].reason, /corrupt|identity_invalid/);
  const unknown = await f.write("unknown"); await fs.rename(unknown.file, unknown.file + ".gz"); out = await f.reader().list({ engine: "dsh" }); assert.equal(out.items.length, 0); assert.equal(out.statuses[0].status, "partial");
  assert(["dsh_history_encoding_unsupported", "dsh_history_corrupt", "dsh_history_identity_invalid"].includes(out.statuses[0].reason));
});

test("DSH zstd checksums and a torn compressed frame fail explicitly", async t => {
  for (const kind of ["checksum", "torn"]) {
    const f = await fixture(t), src = await f.write("compressed", undefined, "zstd"), bytes = Buffer.from(src.bytes);
    if (kind === "checksum") bytes[bytes.length - 1] ^= 0xff;
    await fs.writeFile(src.file, kind === "torn" ? bytes.subarray(0, bytes.length - 3) : bytes);
    const out = await f.reader().list({ engine: "dsh" }); assert.equal(out.items.length, 0); assert.equal(out.statuses[0].reason, "dsh_history_corrupt");
  }
});

for (const kind of ["gap", "replace", "utf8", "torn", "header", "mixed-encoding", "source-limit", "decoded-limit", "row-limit", "codec"]) test("DSH refuses " + kind + " without changing original source", async t => {
  const f = await fixture(t), rows = log("bad", f.project), more = {};
  if (kind === "gap") rows[2].seq = 9;
  if (kind === "replace") rows[2].sourceEventSeqs = [9];
  if (kind === "header") delete rows[0].isSeeded;
  if (kind === "source-limit") { more.dshMaxSourceBytes = 1024; rows[2].data.content[0].text = "X".repeat(3000); }
  if (kind === "decoded-limit") { more.dshMaxDecodedBytes = 1024; rows[2].data.content[0].text = "X".repeat(6000); }
  if (kind === "row-limit") more.dshMaxRows = 2;
  if (kind === "codec") more.dshPackageRoot = path.join(f.dir, "no-codec");
  const src = await f.write("bad", rows, kind === "decoded-limit" ? "zstd" : "none");
  if (kind === "utf8") await fs.writeFile(src.file, Buffer.concat([Buffer.from([255]), src.bytes]));
  if (kind === "torn") await fs.writeFile(src.file, src.bytes.subarray(0, src.bytes.length - 1));
  if (kind === "mixed-encoding") await f.write("bad", rows, "zstd");
  const before = await fs.readFile(src.file), out = await f.reader(more).list({ engine: "dsh" }); assert.equal(out.items.length, 0); assert.equal(out.statuses[0].status, "partial");
  const reason = out.statuses[0].reason;
  assert.match(reason, /dsh_history_(corrupt|source_limit|decoded_limit|row_limit|codec_unavailable|encoding_mismatch)/); assert.equal(hash(await fs.readFile(src.file)), hash(before));
});

test("DSH owner mismatch and cross-project duplicate, including corrupt duplicate, are rejected", async t => {
  const f = await fixture(t), a = await f.write("duplicate"), other = path.join(f.dir, "other-project"); await fs.mkdir(other);
  const b = await f.write("duplicate", log("duplicate", other)); await fs.writeFile(b.file, "corrupt\n");
  let out = await f.reader().list({ engine: "dsh" }); assert.equal(out.items.length, 0); assert.equal(out.statuses[0].reason, "native_history_identity_ambiguous");
  await fs.writeFile(a.file, log("wrong-id", f.project).map(JSON.stringify).join("\n") + "\n");
  out = await f.reader().list({ engine: "dsh" }); assert.equal(out.items.length, 0);
});

test("DSH subagent/delegation are excluded; no-cwd history remains view only", async t => {
  const f = await fixture(t); await f.write("child", log("child", f.project, "hidden", { parentSession: "parent", origin: "subagent", delegationDepth: 1 }));
  await f.write("no-cwd", [header("no-cwd", null), user(0, "no cwd")]); const r = f.reader(), item = await listed(r); assert.equal(item.nativeId, "no-cwd"); assert.equal(item.project, null); assert.equal(item.canResume, false);
  assert.equal((await r.list({ engine: "dsh" })).statuses[0].excluded, 1); assert.equal((await r.readPage(item.id)).messages[0].text, "no cwd");
});

for (const encoding of ["none", "zstd"]) test(`DSH ${encoding} exact-owner stage/restore/purge removes all generations and keeps shared attachments/source`, async t => {
  const f = await fixture(t), old = await f.write("delete-me", [header("delete-me", f.project, { version: 3 })], encoding, 3), current = await f.write("delete-me", undefined, encoding);
  const r = f.reader(), item = await listed(r), descriptor = await r.resolveMutationSource(item.id); assert.equal(descriptor.generationInventory.length, 2); assert.equal(JSON.stringify(descriptor).includes("QUESTION_MARKER"), false);
  const planned = await planNativeFiles(descriptor, { operationId: "dsh-deletion" }); assert.equal(planned.targets.length, 1); assert.equal(planned.targets[0].original, current.owner); assert.equal(planned.counts.files, 2);
  const staged = await stageNativeFiles(planned); await assert.rejects(fs.lstat(current.owner), { code: "ENOENT" }); assert.equal((await r.list({ engine: "dsh", refresh: true })).items.length, 0);
  await restoreNativeFiles(staged); await unchanged(f, current.file, current.bytes); assert.equal(hash(await fs.readFile(old.file)), hash(old.bytes));
  const fresh = await r.resolveMutationSource(item.id), purged = await purgeNativeFiles(await planNativeFiles(fresh, { operationId: "dsh-purge" })); assert.equal(purged.status, "purged"); assert.equal(purged.counts.removedFiles, 2);
  assert.equal((await r.list({ engine: "dsh", refresh: true })).items.length, 0); await assert.rejects(fs.lstat(current.owner), { code: "ENOENT" });
  assert.equal(await fs.readFile(f.attachments, "utf8"), "shared sentinel"); assert.equal(await fs.readFile(path.join(f.project, "KEEP.txt"), "utf8"), "source sentinel");
});

test("DSH deletion rejects unknown owner entries, stale generation inventories and incorrect descriptors", async t => {
  const f = await fixture(t), src = await f.write(), r = f.reader(), item = await listed(r), d = await r.resolveMutationSource(item.id);
  await fs.writeFile(path.join(src.owner, "unknown.txt"), "UNPROVEN"); await assert.rejects(planNativeFiles(d, { operationId: "unknown" }), { code: "native_files_dsh_owner_unproven" });
  await fs.unlink(path.join(src.owner, "unknown.txt")); await f.write("fixture", [header("fixture", f.project, { version: 3 })], "none", 3);
  await assert.rejects(planNativeFiles(d, { operationId: "stale" }), { code: "native_files_source_changed" });
  const fresh = await r.resolveMutationSource(item.id);
  await assert.rejects(planNativeFiles({ ...fresh, sourceOwnedDirectory: path.dirname(src.owner) }, { operationId: "wrong" }), { code: "native_files_dsh_owner_invalid" });
  await unchanged(f, src.file, src.bytes);
});

test("DSH deletion binds the original cwd spelling and safe encoded native ID", async t => {
  const f = await fixture(t), cwd = f.project + path.sep, id = "native~中文"; const src = await f.write(id, log(id, cwd)), r = f.reader(), item = await listed(r);
  assert.equal(item.project, path.resolve(cwd)); const descriptor = await r.resolveMutationSource(item.id); assert.equal(descriptor.sourceOwnerCwd, cwd);
  const plan = await planNativeFiles(descriptor, { operationId: "spelling" }); assert.equal(plan.targets[0].original, src.owner);
  const purged = await purgeNativeFiles(plan); assert.equal(purged.status, "purged"); assert.equal(await fs.readFile(path.join(f.project, "KEEP.txt"), "utf8"), "source sentinel");
});

test("DSH deletion rejects unknown entries introduced between owner scan and actual rename inventory", async t => {
  const f = await fixture(t), src = await f.write(), r = f.reader(), item = await listed(r), descriptor = await r.resolveMutationSource(item.id), original = fs.opendir;
  let inserted = false;
  t.mock.method(fs, "opendir", async (file, ...args) => {
    if (file === src.owner && !inserted) { inserted = true; await fs.writeFile(path.join(src.owner, "LATE_UNPROVEN.txt"), "KEEP"); }
    return original.call(fs, file, ...args);
  });
  await assert.rejects(planNativeFiles(descriptor, { operationId: "race" }), { code: "native_files_source_changed" });
  assert.equal(inserted, true); assert.equal(await fs.readFile(path.join(src.owner, "LATE_UNPROVEN.txt"), "utf8"), "KEEP"); await unchanged(f, src.file, src.bytes);
});

test("DSH scan bounds are explicit and symlink session directories cannot be followed", async t => {
  const f = await fixture(t); await f.write("one"); await f.write("two"); const out = await f.reader({ maxFiles: 1 }).list({ engine: "dsh" }); assert.equal(out.items.length, 1); assert.equal(out.truncated, true); assert.equal(out.statuses[0].reason, "native_history_scan_limit");
  const group = path.join(f.root, projectKey(f.project)); await fs.symlink(path.join(group, "one"), path.join(group, "linked"), process.platform === "win32" ? "junction" : "dir");
  const linked = await f.reader().list({ engine: "dsh" }); assert.equal(linked.items.length, 2); assert.equal(linked.statuses[0].skipped, 1);
});

test("DSH real HTTP reference persists metadata only; pages stay transient and legacy import cannot copy source body", async t => {
  const f = await fixture(t), src = await f.write("http", undefined, "zstd"), dataDir = path.join(f.dir, "mh");
  const { createRelay } = require("../lib/relay"), { createAppServer } = require("../lib/http"), { createMemoryVault } = require("../lib/model-sources");
  let factories = 0, scans = 0, secrets = 0;
  const scanner = { peek: () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, close: async () => {}, scan: async () => { scans++; throw Error("NO_SCAN"); } };
  const vault = createMemoryVault(); vault.get = async () => { secrets++; throw Error("NO_VAULT"); };
  const relay = createRelay({ dataDir, nativeHistory: { roots: { dsh: [f.root] }, cacheMs: 0 }, noModelCalls: true,
    engineScanner: scanner, harnessScanner: scanner, skillRoots: [], mcpSources: [], modelSourceVault: vault, artifactTimer: false, schedules: { timer: false },
    createAcp: () => { factories++; throw Error("NO_ENGINE"); }, createCodex: () => { factories++; throw Error("NO_ENGINE"); } });
  const server = createAppServer({ relay, publicDir: path.join(f.dir, "public"), port: 0 }); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    async function request(route, method = "GET") { const response = await fetch(base + route, { method, headers: { Origin: base, "Content-Type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) }); return { status: response.status, body: await response.json() }; }
    const list = await request("/api/native-sessions?engine=dsh"); assert.equal(list.status, 200); assert.equal(list.body.items.length, 1); const item = list.body.items[0];
    const ref = await request(`/api/native-sessions/${item.id}/reference`, "POST"); assert.equal(ref.status, 201); assert.deepEqual(ref.body.session.messages, []); assert.equal(ref.body.session.nativeHistories.dsh.mode, "reference"); assert.equal(ref.body.session.nativeHistories.dsh.nativeFormat, "dsh-v4");
    assert.equal(ref.body.session.nativeHistories.dsh.canResume, false); assert.equal(ref.body.source.messages, undefined);
    const page = await request(`/api/native-sessions/${item.id}/messages?limit=2`); assert.equal(page.status, 200); assert.deepEqual(page.body.messages.map(row => row.text), ["QUESTION_MARKER", "ANSWER_MARKER"]);
    const before = await fs.readFile(path.join(dataDir, "state.json"), "utf8"); assert.equal(before.includes("MARKER"), false);
    const legacy = await request(`/api/native-sessions/${item.id}/import`, "POST"); assert.equal(legacy.status, 501); assert.match(JSON.stringify(legacy.body), /dsh_history_reference_required/);
    assert.equal(await fs.readFile(path.join(dataDir, "state.json"), "utf8"), before); await unchanged(f, src.file, src.bytes);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await relay.close();
  }
  assert.equal(factories, 0); assert.equal(scans, 0); assert.equal(secrets, 0);
});
