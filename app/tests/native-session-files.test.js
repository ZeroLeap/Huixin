"use strict";
// Real synthetic filesystem payloads only. No CLI, auth, network or app state.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { planNativeFiles, stageNativeFiles, restoreNativeFiles, purgeNativeFiles, reconcileNativeFiles } = require("../lib/native-session-files");
const workspace = path.resolve(__dirname, "../../../..");
const evidence = path.join(workspace, ".artifacts", "mh-session-deletion-20261026", "native-files");
const sourceId = "nh_" + "a".repeat(64), uuid = "12345678-abcd-4321-9876-123456789abc";
async function fixture(t, engine = "codex", options = {}) {
  await fs.mkdir(evidence, { recursive: true });
  const dir = await fs.mkdtemp(path.join(evidence, "fixture-")), root = path.join(dir, "native"), project = path.join(dir, "source-project");
  await fs.mkdir(root); await fs.mkdir(project); await fs.writeFile(path.join(project, "KEEP.txt"), "source sentinel");
  t.after(async () => {
    const resolved = path.resolve(dir), relative = path.relative(evidence, resolved);
    assert.equal(path.dirname(resolved), evidence); assert.match(path.basename(resolved), /^fixture-/);
    assert(!path.isAbsolute(relative) && !relative.startsWith(".."));
    assert.equal(await fs.realpath(resolved), resolved);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const write = async (relative, bytes = "synthetic history\n") => { const file = path.join(root, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes); return file; };
  let nativeId = "synthetic-session", file, metadataFile = null, format = null;
  if (engine === "claude") { nativeId = uuid; file = await write("project-key/" + uuid + ".jsonl"); await write("project-key/" + uuid + "/subagents/agent.jsonl"); await write("project-key/" + uuid + "/media/picture.bin", Buffer.from([0, 1, 2, 255])); }
  else if (engine === "grok") { file = await write(nativeId + "/updates.jsonl"); metadataFile = await write(nativeId + "/summary.json", "{}"); await write(nativeId + "/media/picture.bin", "owned image"); }
  else if (engine === "kimi" && options.kimi2) { format = "kimi2"; file = await write("scope/" + nativeId + "/agents/main/wire.jsonl"); metadataFile = await write("scope/" + nativeId + (options.fallback ? "/session-meta" : "") + "/state.json", "{}"); await write("scope/" + nativeId + "/media/picture.bin", "owned image"); }
  else if (engine === "kimi") { file = await write("scope/" + nativeId + "/context.jsonl"); await write("scope/" + nativeId + "/media/picture.bin", "owned image"); }
  else { format = engine === "pi" ? "pi" : null; file = await write("scope/session.jsonl"); }
  const other = await write("other-session/KEEP.jsonl", "other session");
  const descriptor = { id: sourceId, engine, nativeId, root, file, metadataFile, format, project, historyStat: await fs.lstat(file), metadataStat: metadataFile ? await fs.lstat(metadataFile) : null, sourceRevision: "synthetic-revision" };
  const plan = () => planNativeFiles(descriptor, { operationId: "synthetic-operation" });
  return { dir, root, project, descriptor, file, metadataFile, other, write, plan };
}
async function absent(file) { await assert.rejects(fs.lstat(file), { code: "ENOENT" }); }
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
async function bytesFor(plan, quarantine = false) {
  const result = {};
  for (const target of plan.targets) for (const entry of target.entries.filter(e => e.kind === "file")) result[target.original + "|" + entry.relative] = hash(await fs.readFile(path.join(quarantine ? target.quarantined : target.original, entry.relative)));
  return result;
}
async function kept(f) { assert.equal(await fs.readFile(path.join(f.project, "KEEP.txt"), "utf8"), "source sentinel"); assert.equal(await fs.readFile(f.other, "utf8"), "other session"); }

for (const [engine, options] of [["codex", {}], ["pi", {}], ["grok", {}], ["claude", {}], ["kimi", {}], ["kimi", { kimi2: true }], ["kimi", { kimi2: true, fallback: true }]]) {
  test(engine + " " + JSON.stringify(options) + " stage moves actual content, restores identical bytes, purge removes only owned payloads", async t => {
    const f = await fixture(t, engine, options), plan = await f.plan(), original = await bytesFor(plan);
    assert.equal(plan.status, "planned"); assert.equal(await fs.readFile(f.file, "utf8"), "synthetic history\n");
    const staged = await stageNativeFiles(plan);
    for (const target of staged.targets) { await absent(target.original); assert.equal(path.dirname(target.quarantined), path.join(f.root, ".mh-session-trash", "synthetic-operation", sourceId)); }
    assert.deepEqual(await bytesFor(staged, true), original); assert.equal(staged.status, "staged"); await kept(f);
    const restored = await restoreNativeFiles(JSON.parse(JSON.stringify(staged)));
    assert.equal(restored.status, "restored"); assert.deepEqual(await bytesFor(restored), original); await kept(f);
    const second = await stageNativeFiles(await planNativeFiles({ ...f.descriptor, historyStat: await fs.lstat(f.file), metadataStat: f.metadataFile ? await fs.lstat(f.metadataFile) : null }, { operationId: "second-operation" }));
    const purged = await purgeNativeFiles(second);
    assert.equal(purged.status, "purged"); assert.equal(purged.counts.removedFiles, purged.counts.files); assert.equal(purged.counts.removedBytes, purged.counts.bytes);
    for (const target of purged.targets) { await absent(target.original); await absent(target.quarantined); }
    assert.deepEqual(await purgeNativeFiles(purged), purged); await kept(f);
    if (engine === "codex" || engine === "pi") assert.equal(plan.coverage.sessionOwnedMedia, "unproven");
  });
}

test("traversal and noncontained trusted descriptors are rejected before mutation", async t => {
  const f = await fixture(t);
  await assert.rejects(planNativeFiles(f.descriptor, { operationId: "../escape" }), { code: "native_files_component_invalid" });
  await assert.rejects(planNativeFiles({ ...f.descriptor, file: path.join(f.dir, "outside.jsonl") }, { operationId: "okay" }), { code: "native_files_outside_root" });
  await assert.rejects(planNativeFiles({ ...f.descriptor, root: f.root + path.sep + ".." + path.sep + "native" }, { operationId: "okay" }), { code: "native_files_path_invalid" }); await kept(f);
});
test("cwd directory and its ancestors are protected even inside a session-owned directory", async t => {
  const f = await fixture(t, "grok"), project = path.dirname(f.file);
  await assert.rejects(planNativeFiles({ ...f.descriptor, project }, { operationId: "okay" }), { code: "native_files_project_protected" });
  await fs.mkdir(path.join(project, "nested-cwd"));
  await assert.rejects(planNativeFiles({ ...f.descriptor, project: path.join(project, "nested-cwd") }, { operationId: "okay" }), { code: "native_files_project_protected" });
  assert.equal(await fs.readFile(f.file, "utf8"), "synthetic history\n");
});
test("hardlinked source content is rejected", async t => {
  const f = await fixture(t); await fs.link(f.file, path.join(f.root, "alias.jsonl"));
  f.descriptor.historyStat = await fs.lstat(f.file);
  await assert.rejects(f.plan(), { code: "native_files_hardlink" });
});
test("symlinked session media and symlinked parent paths are rejected", async t => {
  const f = await fixture(t, "grok"), link = path.join(path.dirname(f.file), "linked-project");
  await fs.symlink(f.project, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.plan(), { code: "native_files_link_or_special" });
  await fs.unlink(link);
  const plan = await f.plan(); await fs.rename(path.dirname(f.file), path.join(f.root, "saved")); await fs.symlink(path.join(f.root, "saved"), path.dirname(f.file), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(stageNativeFiles(plan), { code: "native_files_link_or_special" }); await kept(f);
});
test("bounded directory walk rejects oversize payload and entry count", async t => {
  const f = await fixture(t, "grok");
  await assert.rejects(planNativeFiles(f.descriptor, { operationId: "tiny", limits: { maxBytes: 1 } }), { code: "native_files_byte_limit" });
  await assert.rejects(planNativeFiles(f.descriptor, { operationId: "tiny", limits: { maxEntries: 1 } }), { code: "native_files_entry_limit" });
  await assert.rejects(planNativeFiles(f.descriptor, { operationId: "tiny", limits: { maxDepth: 1 } }), { code: "native_files_entry_limit" }); await kept(f);
});
test("a changed source or new session media after planning stops staging", async t => {
  const f = await fixture(t, "grok"), plan = await f.plan(); await fs.appendFile(f.file, "late write");
  await assert.rejects(stageNativeFiles(plan), { code: "native_files_identity_changed" });
  f.descriptor.historyStat = await fs.lstat(f.file); const next = await f.plan(); await f.write("synthetic-session/new.bin", "new owned asset");
  await assert.rejects(stageNativeFiles(next), { code: "native_files_identity_changed" }); await kept(f);
});
test("restore conflicts preserve both the recovered payload and newly created source file", async t => {
  const f = await fixture(t), staged = await stageNativeFiles(await f.plan()); await fs.writeFile(f.file, "new session");
  await assert.rejects(restoreNativeFiles(staged), e => e.code === "native_files_restore_conflict" && e.manifest.status === "staged");
  assert.equal(await fs.readFile(f.file, "utf8"), "new session"); assert.equal(await fs.readFile(staged.targets[0].quarantined, "utf8"), "synthetic history\n");
});
test("staging rolls completed renames back if a later rename fails", async t => {
  const f = await fixture(t, "claude"), plan = await f.plan(), original = await bytesFor(plan), rename = fs.rename; let calls = 0;
  t.mock.method(fs, "rename", async (...args) => { if (++calls === 2) throw Object.assign(new Error("injected"), { code: "EIO" }); return rename(...args); });
  await assert.rejects(stageNativeFiles(plan), e => e.code === "EIO" && e.unresolved.length === 0 && e.manifest.status === "planned");
  assert.deepEqual(await bytesFor(plan), original); await kept(f);
});
test("restore rolls completed renames back if a later rename fails", async t => {
  const f = await fixture(t, "claude"), staged = await stageNativeFiles(await f.plan()), original = await bytesFor(staged, true), rename = fs.rename; let calls = 0;
  t.mock.method(fs, "rename", async (...args) => { if (++calls === 2) throw Object.assign(new Error("injected"), { code: "EIO" }); return rename(...args); });
  await assert.rejects(restoreNativeFiles(staged), e => e.code === "EIO" && e.unresolved.length === 0 && e.manifest.status === "staged");
  assert.deepEqual(await bytesFor(staged, true), original); for (const target of staged.targets) await absent(target.original); await kept(f);
});
test("rollback failures expose unresolved exact handles", async t => {
  const f = await fixture(t, "claude"), rename = fs.rename; let calls = 0;
  t.mock.method(fs, "rename", async (...args) => { if (++calls >= 2) throw Object.assign(new Error("injected"), { code: "EIO" }); return rename(...args); });
  await assert.rejects(stageNativeFiles(await f.plan()), e => e.manifest.status === "recovery-required" && e.unresolved.length === 1 && e.unresolved[0].original === f.file);
});
test("purge failures keep progress for a retry and reject replacement of already removed entries", async t => {
  const f = await fixture(t, "grok"), staged = await stageNativeFiles(await f.plan()), unlink = fs.unlink; let calls = 0, failed;
  const mock = t.mock.method(fs, "unlink", async (...args) => { if (++calls === 2) throw Object.assign(new Error("injected"), { code: "EIO" }); return unlink(...args); });
  try { await purgeNativeFiles(staged); assert.fail("expected failure"); } catch (e) { assert.equal(e.code, "EIO"); failed = e.manifest; assert.equal(failed.counts.removedFiles, 1); }
  mock.mock.restore();
  const target = failed.targets[0], removed = target.entries.find(e => e.removed), removedFile = path.join(target.quarantined, removed.relative);
  await fs.writeFile(removedFile, "replacement");
  await assert.rejects(purgeNativeFiles(failed), { code: "native_files_removed_target_replaced" }); assert.equal(await fs.readFile(removedFile, "utf8"), "replacement");
  await fs.unlink(removedFile); const purged = await purgeNativeFiles(failed); assert.equal(purged.status, "purged"); await kept(f);
});
test("purge never deletes changed quarantined content or newly added unmanifested media", async t => {
  const f = await fixture(t, "grok"), staged = await stageNativeFiles(await f.plan()), target = staged.targets[0];
  await fs.writeFile(path.join(target.quarantined, "unmanifested.bin"), "new");
  await assert.rejects(purgeNativeFiles(staged), { code: "native_files_directory_changed" });
  assert.equal(await fs.readFile(path.join(target.quarantined, "unmanifested.bin"), "utf8"), "new");
  await fs.unlink(path.join(target.quarantined, "unmanifested.bin")); await fs.appendFile(path.join(target.quarantined, "updates.jsonl"), "changed");
  await assert.rejects(purgeNativeFiles(staged), { code: "native_files_identity_changed" }); await kept(f);
});
test("manifest tampering cannot redirect purge outside saved quarantine", async t => {
  const f = await fixture(t), staged = await stageNativeFiles(await f.plan());
  const tampered = JSON.parse(JSON.stringify(staged)); tampered.targets[0].quarantined = f.other;
  await assert.rejects(purgeNativeFiles(tampered), { code: "native_files_manifest_invalid" });
  const traversal = JSON.parse(JSON.stringify(staged)); traversal.targets[0].entries[0].relative = "../other-session/KEEP.jsonl";
  await assert.rejects(purgeNativeFiles(traversal), { code: "native_files_manifest_invalid" }); await kept(f);
});
test("successful stage rollback returns an immediately reusable plan", async t => {
  const f = await fixture(t, "claude"), rename = fs.rename; let calls = 0, retry;
  const mock = t.mock.method(fs, "rename", async (...args) => { if (++calls === 2) throw Object.assign(new Error("injected"), { code: "EIO" }); return rename(...args); });
  try { await stageNativeFiles(await f.plan()); assert.fail("expected failure"); } catch (e) { retry = e.manifest; assert.equal(retry.status, "planned"); }
  mock.mock.restore(); const staged = await stageNativeFiles(retry); assert.equal(staged.status, "staged"); await kept(f);
});
test("purged idempotency refuses a replacement at an already removed target", async t => {
  const f = await fixture(t), purged = await purgeNativeFiles(await stageNativeFiles(await f.plan()));
  await fs.mkdir(path.dirname(purged.targets[0].quarantined), { recursive: true });
  await fs.writeFile(purged.targets[0].quarantined, "new content");
  await assert.rejects(purgeNativeFiles(purged), { code: "native_files_removed_target_replaced" });
  assert.equal(await fs.readFile(purged.targets[0].quarantined, "utf8"), "new content"); await kept(f);
});
test("source root and source ancestors replaced after planning are rejected", async t => {
  const f = await fixture(t), plan = await f.plan();
  await fs.rename(path.dirname(f.file), path.join(f.root, "saved-scope"));
  await fs.mkdir(path.dirname(f.file)); await fs.writeFile(f.file, "replacement");
  await assert.rejects(stageNativeFiles(plan), { code: "native_files_parent_changed" });
  assert.equal(await fs.readFile(f.file, "utf8"), "replacement"); await kept(f);
});
test("a cwd reached through a symlink is also protected", async t => {
  const f = await fixture(t, "grok"), alias = path.join(f.dir, "cwd-alias");
  await fs.symlink(path.dirname(f.file), alias, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(planNativeFiles({ ...f.descriptor, project: alias }, { operationId: "okay" }), { code: "native_files_project_protected" }); await kept(f);
});
test("unproven directory ownership stages exact history and metadata without taking other files", async t => {
  const f = await fixture(t, "grok"); f.descriptor.nativeId = "different-id";
  const plan = await f.plan(); assert.equal(plan.targets.length, 2); assert.equal(plan.coverage.sessionOwnedMedia, "unproven");
  const staged = await stageNativeFiles(plan); await absent(f.file); await absent(f.metadataFile);
  assert.equal(await fs.readFile(path.join(path.dirname(f.file), "media", "picture.bin"), "utf8"), "owned image");
  await purgeNativeFiles(staged); await kept(f);
});
test("recovery-required after failed stage rollback can be restored or purged on retry", async t => {
  for (const action of ["restore", "purge"]) {
    const f = await fixture(t, "claude"), rename = fs.rename; let calls = 0, recovery;
    const mock = t.mock.method(fs, "rename", async (...args) => { if (++calls >= 2) throw Object.assign(new Error("injected"), { code: "EIO" }); return rename(...args); });
    try { await stageNativeFiles(await f.plan()); assert.fail("expected failure"); } catch (e) { recovery = e.manifest; assert.equal(recovery.status, "recovery-required"); }
    mock.mock.restore();
    if (action === "restore") { const restored = await restoreNativeFiles(recovery); assert.equal(restored.status, "restored"); assert.equal(await fs.readFile(f.file, "utf8"), "synthetic history\n"); }
    else { const purged = await purgeNativeFiles(recovery); assert.equal(purged.status, "purged"); for (const target of purged.targets) { await absent(target.original); await absent(target.quarantined); } }
    await kept(f);
  }
});
test("recovery-required after failed restore rollback finishes safely on retry", async t => {
  const f = await fixture(t, "claude"), staged = await stageNativeFiles(await f.plan()), rename = fs.rename; let calls = 0, recovery;
  const mock = t.mock.method(fs, "rename", async (...args) => { if (++calls >= 2) throw Object.assign(new Error("injected"), { code: "EIO" }); return rename(...args); });
  try { await restoreNativeFiles(staged); assert.fail("expected failure"); } catch (e) { recovery = e.manifest; assert.equal(recovery.status, "recovery-required"); }
  mock.mock.restore(); const restored = await restoreNativeFiles(recovery); assert.equal(restored.status, "restored");
  for (const target of restored.targets) { assert(await fs.lstat(target.original)); await absent(target.quarantined); } await kept(f);
});
test("saved before-rename checkpoint reconciles a stage whose after-checkpoint was lost", async t => {
  const f = await fixture(t), journalFile = path.join(f.dir, "journal.json"); let before;
  await stageNativeFiles(await f.plan(), { checkpoint: async (manifest, event) => {
    if (event.operation === "stage" && event.phase === "before") { await fs.writeFile(journalFile, JSON.stringify(manifest)); before = manifest; }
  } });
  assert.equal(before.pending.kind, "rename"); await absent(f.file);
  const recovered = await reconcileNativeFiles(JSON.parse(await fs.readFile(journalFile, "utf8")));
  assert.equal(recovered.status, "staged"); assert.equal(recovered.pending, undefined);
  assert.equal((await restoreNativeFiles(recovered)).status, "restored"); await kept(f);
});
test("saved before-rename checkpoint reconciles a restore whose after-checkpoint was lost", async t => {
  const f = await fixture(t), staged = await stageNativeFiles(await f.plan()); let before;
  const rmdir = fs.rmdir, mock = t.mock.method(fs, "rmdir", async (file, ...args) => { if (file === staged.quarantine) throw Object.assign(new Error("stop before cleanup"), { code: "EACCES" }); return rmdir(file, ...args); });
  await assert.rejects(restoreNativeFiles(staged, { checkpoint: async (manifest, event) => { if (event.operation === "restore" && event.phase === "before") before = manifest; } }), { code: "EACCES" });
  mock.mock.restore();
  const recovered = await reconcileNativeFiles(before); assert.equal(recovered.status, "restored"); assert.equal(recovered.targets[0].location, "original"); await kept(f);
});
test("saved before-unlink checkpoint reconciles an exact physically removed file", async t => {
  const f = await fixture(t), staged = await stageNativeFiles(await f.plan()); let before;
  const rmdir = fs.rmdir, mock = t.mock.method(fs, "rmdir", async (file, ...args) => { if (file === staged.quarantine) throw Object.assign(new Error("stop before cleanup"), { code: "EACCES" }); return rmdir(file, ...args); });
  await assert.rejects(purgeNativeFiles(staged, { checkpoint: async (manifest, event) => { if (event.operation === "purge" && event.phase === "before") before = manifest; } }), { code: "EACCES" });
  mock.mock.restore();
  const recovered = await reconcileNativeFiles(before); assert.equal(recovered.status, "purged"); assert.equal(recovered.counts.removedFiles, 1);
  assert.equal((await purgeNativeFiles(recovered)).status, "purged"); await kept(f);
});
test("reconcile refuses ambiguous occurrences and same-path changed payloads", async t => {
  const f = await fixture(t); let before;
  const staged = await stageNativeFiles(await f.plan(), { checkpoint: async (manifest, event) => { if (event.phase === "before") before = manifest; } });
  await fs.writeFile(f.file, "active replacement");
  await assert.rejects(reconcileNativeFiles(before), e => e.code === "native_files_restore_conflict" && e.unresolved.length === 1);
  await fs.unlink(f.file); await fs.appendFile(staged.targets[0].quarantined, "changed body");
  await assert.rejects(reconcileNativeFiles(before), { code: "native_files_identity_changed" }); await kept(f);
});
test("checkpoint failure before mutation fails closed and retained handles remain recoverable", async t => {
  const f = await fixture(t); let recovery;
  try { await stageNativeFiles(await f.plan(), { checkpoint: async () => { throw new Error("disk full"); } }); assert.fail("expected failure"); }
  catch (e) { assert.equal(e.code, "native_files_checkpoint_failed"); recovery = e.manifest; assert.equal(e.unresolved.length, 1); }
  assert.equal(await fs.readFile(f.file, "utf8"), "synthetic history\n");
  const reconciled = await reconcileNativeFiles(recovery); assert.equal(reconciled.status, "planned"); assert.equal((await stageNativeFiles(reconciled)).status, "staged"); await kept(f);
});
for (const operation of ["stage", "restore", "purge"]) {
  test("actual child process exit between " + operation + " mutation and after-checkpoint recovers from durable intent", async t => {
    const f = await fixture(t, operation === "purge" ? "grok" : "claude");
    const manifest = operation === "stage" ? await f.plan() : await stageNativeFiles(await f.plan());
    const input = path.join(f.dir, "input.json"), journal = path.join(f.dir, "journal.json");
    await fs.writeFile(input, JSON.stringify(manifest));
    const script = String.raw`
      const fs = require("node:fs/promises");
      const api = require(process.argv[1]);
      const input = process.argv[2], journal = process.argv[3], operation = process.argv[4];
      const name = operation === "purge" ? "unlink" : "rename", original = fs[name];
      fs[name] = async (...args) => { await original(...args); process.exit(86); };
      (async () => {
        const manifest = JSON.parse(await fs.readFile(input, "utf8"));
        await api[operation + "NativeFiles"](manifest, { checkpoint: async snapshot => { await fs.writeFile(journal, JSON.stringify(snapshot)); } });
        process.exit(87);
      })().catch(error => { process.stderr.write(error.stack); process.exit(88); });
    `;
    const child = spawnSync(process.execPath, ["-e", script, require.resolve("../lib/native-session-files"), input, journal, operation], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 86, child.stderr); assert.equal(child.error, undefined);
    const saved = JSON.parse(await fs.readFile(journal, "utf8")); assert(saved.pending);
    const recovered = await reconcileNativeFiles(saved);
    if (operation === "purge") { assert.equal(recovered.counts.removedFiles, 1); assert.equal((await purgeNativeFiles(recovered)).status, "purged"); }
    else { assert.equal(recovered.status, "recovery-required"); assert.equal((await restoreNativeFiles(recovered)).status, "restored"); assert.equal(await fs.readFile(f.file, "utf8"), "synthetic history\n"); }
    await kept(f);
  });
}
test("purge recovery preserves a nested stage failure's latest manifest and retry handles", async t => {
  const f = await fixture(t, "claude"), rename = fs.rename; let calls = 0, recovery;
  let mock = t.mock.method(fs, "rename", async (...args) => { if (++calls >= 2) throw Object.assign(new Error("injected"), { code: "EIO" }); return rename(...args); });
  try { await stageNativeFiles(await f.plan()); assert.fail("expected failure"); } catch (e) { recovery = e.manifest; }
  mock.mock.restore(); calls = 0;
  mock = t.mock.method(fs, "rename", async (...args) => { if (++calls === 2) throw Object.assign(new Error("rollback failed"), { code: "EIO" }); return rename(...args); });
  try {
    await purgeNativeFiles(recovery, { checkpoint: async (_manifest, event) => { if (event.operation === "stage" && event.phase === "after") throw new Error("save failed"); } });
    assert.fail("expected failure");
  } catch (e) {
    assert.equal(e.code, "native_files_checkpoint_failed"); recovery = e.manifest; assert.equal(recovery.status, "purge-failed");
    assert(recovery.targets.every(target => target.location === "quarantine")); assert.equal(recovery.pending.kind, "rename"); assert.equal(e.unresolved.length, 2);
  }
  mock.mock.restore(); const purged = await purgeNativeFiles(recovery); assert.equal(purged.status, "purged"); await kept(f);
});
for (const operation of ["restore", "purge"]) {
  test("fresh process recovers earliest planned-only journal through " + operation, async t => {
    const f = await fixture(t), plan = await f.plan(), input = path.join(f.dir, "earliest-plan.json"), output = path.join(f.dir, "recovered.json");
    await fs.writeFile(input, JSON.stringify(plan));
    const script = String.raw`
      const fs = require("node:fs/promises"), api = require(process.argv[1]);
      (async () => {
        const saved = JSON.parse(await fs.readFile(process.argv[2], "utf8"));
        const result = await api[process.argv[4] + "NativeFiles"](saved, { checkpoint: async m => fs.writeFile(process.argv[3], JSON.stringify(m)) });
        await fs.writeFile(process.argv[3], JSON.stringify(result));
      })().catch(error => { process.stderr.write(error.stack); process.exit(88); });
    `;
    const child = spawnSync(process.execPath, ["-e", script, require.resolve("../lib/native-session-files"), input, output, operation], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 0, child.stderr); assert.equal(child.error, undefined);
    const result = JSON.parse(await fs.readFile(output, "utf8"));
    if (operation === "restore") { assert.equal(result.status, "restored"); assert.equal(await fs.readFile(f.file, "utf8"), "synthetic history\n"); await absent(plan.quarantine); }
    else { assert.equal(result.status, "purged"); await absent(f.file); for (const target of result.targets) await absent(target.quarantined); }
    await kept(f);
  });
}
for (const level of ["quarantine", "operation"]) {
  test("actual exit after exact " + level + " rmdir recovers cleanup journal without touching shared root", async t => {
    const f = await fixture(t), staged = await stageNativeFiles(await f.plan()), input = path.join(f.dir, "input.json"), journal = path.join(f.dir, "journal.json");
    await fs.writeFile(input, JSON.stringify(staged));
    const script = String.raw`
      const fs = require("node:fs/promises"), path = require("node:path"), api = require(process.argv[1]);
      (async () => {
        const m = JSON.parse(await fs.readFile(process.argv[2], "utf8")), stop = process.argv[4] === "quarantine" ? m.quarantine : path.dirname(m.quarantine), original = fs.rmdir;
        fs.rmdir = async (file, ...args) => { const result = await original(file, ...args); if (file === stop) process.exit(86); return result; };
        await api.purgeNativeFiles(m, { checkpoint: async snapshot => fs.writeFile(process.argv[3], JSON.stringify(snapshot)) });
        process.exit(87);
      })().catch(error => { process.stderr.write(error.stack); process.exit(88); });
    `;
    const child = spawnSync(process.execPath, ["-e", script, require.resolve("../lib/native-session-files"), input, journal, level], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 86, child.stderr);
    const saved = JSON.parse(await fs.readFile(journal, "utf8")); assert.equal(saved.pending.kind, "cleanup"); assert.equal(saved.pending.level, level);
    const reconciled = await reconcileNativeFiles(saved), result = await purgeNativeFiles(reconciled);
    assert.equal(result.status, "purged"); await absent(staged.quarantine); await absent(path.dirname(staged.quarantine));
    assert((await fs.lstat(path.join(f.root, ".mh-session-trash"))).isDirectory()); await kept(f);
  });
}
test("planned-only recovery refuses changed source identity before restore or purge", async t => {
  const f = await fixture(t), plan = await f.plan(); await fs.appendFile(f.file, "changed");
  await assert.rejects(restoreNativeFiles(plan), e => e.code === "native_files_identity_changed" && e.unresolved.length === 1);
  await assert.rejects(purgeNativeFiles(plan), e => e.code === "native_files_identity_changed" && e.unresolved.length === 1);
  assert.equal(await fs.readFile(f.file, "utf8"), "synthetic history\nchanged"); await kept(f);
});
for (const operation of ["restore", "purge"]) {
  test(operation + " removes its exact empty quarantine and empty operation directory", async t => {
    const f = await fixture(t), staged = await stageNativeFiles(await f.plan());
    const result = await (operation === "restore" ? restoreNativeFiles(staged) : purgeNativeFiles(staged));
    assert.equal(result.cleanup.quarantine, "removed"); assert.equal(result.cleanup.operation, "removed");
    await absent(staged.quarantine); await absent(path.dirname(staged.quarantine));
    assert((await fs.lstat(path.join(f.root, ".mh-session-trash"))).isDirectory()); await kept(f);
  });
  test(operation + " preserves other sessions inside a shared operation and shared trash root", async t => {
    const f = await fixture(t), staged = await stageNativeFiles(await f.plan()), other = path.join(path.dirname(staged.quarantine), "nh_" + "b".repeat(64));
    await fs.mkdir(other); await fs.writeFile(path.join(other, "KEEP.bin"), "other quarantined session");
    const result = await (operation === "restore" ? restoreNativeFiles(staged) : purgeNativeFiles(staged));
    assert.equal(result.cleanup.operation, "shared"); await absent(staged.quarantine);
    assert.equal(await fs.readFile(path.join(other, "KEEP.bin"), "utf8"), "other quarantined session"); await kept(f);
  });
  test(operation + " cleanup failure retains payload completion and supports an exact retry", async t => {
    const f = await fixture(t), staged = await stageNativeFiles(await f.plan()), rmdir = fs.rmdir; let recovery;
    const mock = t.mock.method(fs, "rmdir", async (file, ...args) => { if (file === staged.quarantine) throw Object.assign(new Error("injected cleanup failure"), { code: "EACCES" }); return rmdir(file, ...args); });
    try { await (operation === "restore" ? restoreNativeFiles(staged) : purgeNativeFiles(staged)); assert.fail("expected failure"); }
    catch (e) { assert.equal(e.code, "EACCES"); recovery = e.manifest; assert.equal(recovery.pending.kind, "cleanup"); }
    mock.mock.restore();
    if (operation === "restore") { assert.equal(await fs.readFile(f.file, "utf8"), "synthetic history\n"); assert.equal((await restoreNativeFiles(recovery)).status, "restored"); }
    else { await absent(f.file); assert.equal((await purgeNativeFiles(recovery)).status, "purged"); }
    await absent(staged.quarantine); await absent(path.dirname(staged.quarantine)); await kept(f);
  });
}
