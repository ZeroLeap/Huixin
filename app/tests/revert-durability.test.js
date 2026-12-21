"use strict";
// Synthetic temporary files and explicit disk/save fault injection only.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createArtifactService } = require("../lib/artifacts");
const { touchSession } = require("../lib/store");
const { execFileSync } = require("node:child_process");
const { createRevertJournal } = require("../lib/revert-journal");

function host(dataDir, state) {
  const emitted = [];
  const relay = { store: { dataDir, state }, jobs: new Map(), now: () => "2026-11-15T03:00:00.000Z",
    getJob(id) { return this.jobs.get(id); }, saveSoon() {},
    saveNow() { fs.writeFileSync(path.join(dataDir, "synthetic-state.json"), JSON.stringify(state)); },
    touchSession(session, options) { touchSession(session, options); },
    emitSession() { emitted.push("session"); }, emitSessionEvent() { emitted.push("revert"); }, emitTask() { emitted.push("task"); } };
  relay.store.save = () => relay.saveNow();
  const service = createArtifactService(relay, { timer: false });
  return { relay, service, emitted };
}
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-revert-durability-"));
  const project = path.join(root, "project"), dataDir = path.join(root, "data"); fs.mkdirSync(project); fs.mkdirSync(dataDir);
  const state = { sessions: { owner: { id: "owner", project, executionMode: "project", messages: [], rev: 7, updatedAt: "2026-11-14T00:00:00.000Z", lastActivityAt: "2026-11-14T00:00:00.000Z" } }, tasks: { task: { id: "task", sessionId: "owner", status: "completed" } }, artifacts: {}, settings: {} };
  const instances = [];
  const current = host(dataDir, state); instances.push(current);
  t.after(async () => { for (const item of instances) await item.service.close(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-revert-durability-/); fs.rmSync(root, { recursive: true, force: true }); });
  const session = state.sessions.owner, task = state.tasks.task;
  fs.writeFileSync(path.join(project, "file.txt"), "before");
  const before = await current.service.beforeTurn(session, {}, { taskId: task.id, executionMode: "project" });
  fs.writeFileSync(path.join(project, "file.txt"), "after");
  await current.service.afterTurn(session, {}, { taskId: task.id, executionMode: "project" }, before);
  current.relay.saveNow();
  const reopen = () => { const next = host(dataDir, JSON.parse(fs.readFileSync(path.join(dataDir, "synthetic-state.json"), "utf8"))); instances.push(next); return next; };
  return { ...current, state, session, task, project, dataDir, reopen, file: path.join(project, "file.txt") };
}

test("restart-style unknown executions without jobs protect both owner and same-project writers", async t => {
  const f = await fixture(t);
  for (const owner of [true, false]) {
    if (owner) f.session.stopState = "unconfirmed";
    else { delete f.session.stopState; f.state.sessions.writer = { id: "writer", project: f.project, executionMode: "project", stopState: "unconfirmed", busy: false, messages: [{ role: "agent", executionEnded: null, nativeRun: { project: f.project, executionMode: "project" } }] }; }
    assert.equal(f.relay.jobs.size, 0);
    assert.equal(f.service.previewRevert("task").canRevert, false);
    assert.throws(() => f.service.revert("task"), error => error.statusCode === 409);
    assert.equal(fs.readFileSync(f.file, "utf8"), "after");
  }
});

test("same-project unknown uses frozen write scope while unrelated and positively read-only work remain usable", async t => {
  const f = await fixture(t);
  f.state.sessions.writer = { id: "writer", project: path.join(f.project, "different"), executionMode: "read-only", stopState: "unconfirmed", messages: [{ role: "agent", executionEnded: null, nativeRun: { project: f.project, executionMode: "project" } }] };
  assert.equal(f.service.previewRevert("task").canRevert, false);
  f.state.sessions.writer.messages[0].nativeRun.executionMode = "read-only";
  assert.equal(f.service.previewRevert("task").canRevert, true);
  f.state.sessions.writer.executionMode = "project"; f.state.sessions.writer.messages[0].nativeRun.project = path.join(f.project, "different");
  assert.equal(f.service.previewRevert("task").canRevert, true);
});

test("failed durable metadata save compensates bytes and memory but retains a durable recovery until explicit verified save", async t => {
  const f = await fixture(t), original = JSON.stringify(f.session), normalSave = f.relay.saveNow;
  let saves = 0;
  f.relay.saveNow = () => { saves++; assert.equal(fs.readFileSync(f.file, "utf8"), "before", "injection is after file commit"); throw Object.assign(Error("synthetic no space"), { code: "ENOSPC" }); };
  assert.throws(() => f.service.revert("task"), error => error.statusCode === 500);
  assert.equal(saves, 1, "no implicit retry of a failed store");
  assert.equal(fs.readFileSync(f.file, "utf8"), "after"); assert.equal(JSON.stringify(f.session), original); assert.equal(f.task.revertedAt, undefined); assert.deepEqual(f.emitted, []);
  const recovery = f.relay.getRevertRecoveries().recoveries[0]; assert.ok(recovery.recoveryId); assert.ok(recovery.revision);
  assert.equal(fs.readdirSync(f.project).some(name => /^\.relay-revert-backup-/.test(name)), true, "the pre-revert backup survives failed persistence");
  assert.throws(() => f.relay.assertRevertProjectAvailable(f.project), error => error.statusCode === 409);
  const restarted = f.reopen(), again = restarted.relay.getRevertRecoveries().recoveries[0]; assert.equal(again.recoveryId, recovery.recoveryId);
  assert.throws(() => restarted.relay.resolveTaskRevertRecovery("task", { recoveryId: again.recoveryId, revision: again.revision, action: "rollback" }), error => error.statusCode === 400);
  const result = restarted.relay.resolveTaskRevertRecovery("task", { recoveryId: again.recoveryId, revision: again.revision, action: "rollback", confirmedByUser: true });
  assert.equal(result.resolved, true); assert.equal(restarted.relay.getRevertRecoveries().recoveries.length, 0); assert.equal(fs.readFileSync(f.file, "utf8"), "after");
  f.relay.saveNow = normalSave;
});

function crashAfterFileCommit(f) {
  const script = `const fs=require('node:fs'),path=require('node:path');
    const {createArtifactService}=require(${JSON.stringify(path.resolve(__dirname, "../lib/artifacts.js"))});
    const {touchSession}=require(${JSON.stringify(path.resolve(__dirname, "../lib/store.js"))});
    const dataDir=process.argv[1],project=process.argv[2],state=JSON.parse(fs.readFileSync(path.join(dataDir,'synthetic-state.json'),'utf8'));
    const relay={store:{dataDir,state},jobs:new Map(),now:()=> '2026-11-15T03:00:00.000Z',saveSoon(){},saveNow(){fs.writeFileSync(path.join(dataDir,'synthetic-state.json'),JSON.stringify(state));},touchSession};
    relay.store.save=()=>relay.saveNow(); const service=createArtifactService(relay,{timer:false});
    const rename=fs.renameSync; fs.renameSync=function(from,to){const out=rename.apply(this,arguments);
      if(path.resolve(to)===path.join(project,'file.txt')&&path.basename(from).startsWith('.relay-revert-restore-')){
        const records=fs.readdirSync(path.join(dataDir,'revert-journal')).filter(name=>name.endsWith('.json'));
        if(records.length!==1)process.exit(93);process.exit(42); } return out;};
    service.revert('task');process.exit(94);`;
  assert.throws(() => execFileSync(process.execPath, ["-e", script, f.dataDir, f.project], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 }), error => error.status === 42);
}

test("an actual abrupt self-owned Node exit leaves a pre-effects journal and supports explicit rollback", async t => {
  const f = await fixture(t); crashAfterFileCommit(f);
  assert.equal(fs.readFileSync(f.file, "utf8"), "before");
  const restarted = f.reopen(), recovery = restarted.relay.getRevertRecoveries().recoveries[0];
  assert.equal(recovery.phase, "prepared"); assert.equal(recovery.files[0].state, "reverted");
  assert.equal(restarted.relay.store.state.tasks.task.revertedAt, undefined);
  assert.throws(() => restarted.relay.assertRevertProjectAvailable(f.project), error => error.statusCode === 409);
  restarted.relay.resolveTaskRevertRecovery("task", { recoveryId: recovery.recoveryId, revision: recovery.revision, action: "rollback", confirmedByUser: true });
  assert.equal(fs.readFileSync(f.file, "utf8"), "after"); assert.equal(restarted.relay.getRevertRecoveries().recoveries.length, 0);
});

test("commit recovery retries only metadata and restores all in-memory success markers when its save fails", async t => {
  const f = await fixture(t); crashAfterFileCommit(f);
  const restarted = f.reopen(), recovery = restarted.relay.getRevertRecoveries().recoveries[0], state = restarted.relay.store.state;
  const messages = JSON.stringify(state.sessions.owner.messages), save = restarted.relay.saveNow;
  restarted.relay.saveNow = () => { throw Object.assign(Error("synthetic commit recovery save failure"), { code: "ENOSPC" }); };
  const body = { recoveryId: recovery.recoveryId, revision: recovery.revision, action: "commit", confirmedByUser: true };
  assert.throws(() => restarted.relay.resolveTaskRevertRecovery("task", body), error => error.statusCode === 500);
  assert.equal(JSON.stringify(state.sessions.owner.messages), messages); assert.equal(state.tasks.task.revertedAt, undefined);
  assert.equal(fs.readFileSync(f.file, "utf8"), "before");
  restarted.relay.saveNow = save;
  restarted.relay.resolveTaskRevertRecovery("task", body);
  assert.equal(state.sessions.owner.messages.filter(message => message.kind === "revert").length, 1);
  assert.ok(state.tasks.task.revertedAt); assert.equal(fs.readFileSync(f.file, "utf8"), "before");
});

test("failed-store health never heals implicitly; user-confirmed resolution invokes retrySave exactly once", async t => {
  const f = await fixture(t), save = f.relay.saveNow; let failed = false, retries = 0;
  f.relay.store.persistenceHealth = () => ({ status: failed ? "failed" : "healthy", writable: !failed });
  f.relay.store.assertWritable = () => { if (failed) throw Object.assign(Error("synthetic failed store"), { code: "STORE_DURABILITY_FAILED" }); };
  f.relay.store.retrySave = () => { retries++; save(); failed = false; };
  f.relay.saveNow = () => { failed = true; throw Object.assign(Error("synthetic ENOSPC"), { code: "ENOSPC" }); };
  assert.throws(() => f.service.revert("task")); assert.equal(retries, 0); assert.equal(failed, true);
  const r = f.relay.getRevertRecoveries().recoveries[0];
  f.relay.resolveTaskRevertRecovery("task", { recoveryId: r.recoveryId, revision: r.revision, action: "rollback", confirmedByUser: true });
  assert.equal(retries, 1); assert.equal(failed, false); assert.equal(fs.readFileSync(f.file, "utf8"), "after");
});

test("persisted rollback with locked cleanup can reopen and finish its same action without becoming stuck", async t => {
  const f = await fixture(t), save = f.relay.saveNow;
  f.relay.saveNow = () => { throw Object.assign(Error("synthetic ENOSPC"), { code: "ENOSPC" }); }; assert.throws(() => f.service.revert("task"));
  f.relay.saveNow = save; const r = f.relay.getRevertRecoveries().recoveries[0], unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", function (file) { if (path.basename(file).startsWith(".relay-revert-backup-")) throw Object.assign(Error("synthetic locked backup"), { code: "EACCES" }); return unlink.apply(this, arguments); });
  const result = f.relay.resolveTaskRevertRecovery("task", { recoveryId: r.recoveryId, revision: r.revision, action: "rollback", confirmedByUser: true });
  assert.equal(result.resolved, true); assert.ok(result.warning); t.mock.restoreAll();
  const restarted = f.reopen(), pending = restarted.relay.getRevertRecoveries().recoveries[0];
  fs.writeFileSync(f.file, "later legitimate user change");
  const cleaned = restarted.relay.resolveTaskRevertRecovery("task", { recoveryId: pending.recoveryId, revision: pending.revision, action: "rollback", confirmedByUser: true });
  assert.equal(cleaned.cleanupOnly, true); assert.equal(cleaned.filesChangedSinceResolution, true);
  assert.equal(restarted.relay.getRevertRecoveries().recoveries.length, 0); assert.equal(fs.readFileSync(f.file, "utf8"), "later legitimate user change");
});

test("recovery refuses stale identities and external modifications while retaining all backup evidence", async t => {
  const f = await fixture(t); f.relay.saveNow = () => { fs.writeFileSync(f.file, "external synthetic edit"); throw Object.assign(Error("synthetic ENOSPC"), { code: "ENOSPC" }); };
  assert.throws(() => f.service.revert("task"));
  const r = f.relay.getRevertRecoveries().recoveries[0]; assert.equal(r.files[0].state, "conflict");
  for (const revision of ["0".repeat(64), r.revision]) assert.throws(() => f.relay.resolveTaskRevertRecovery("task", { recoveryId: r.recoveryId, revision, action: "rollback", confirmedByUser: true }), error => error.statusCode === 409);
  assert.equal(fs.readFileSync(f.file, "utf8"), "external synthetic edit"); assert.equal(f.relay.getRevertRecoveries().recoveries.length, 1);
});

test("journal capacity is rejected before another transaction can change user files", async t => {
  const f = await fixture(t), save = f.relay.saveNow;
  f.relay.saveNow = () => { throw Object.assign(Error("synthetic ENOSPC"), { code: "ENOSPC" }); }; assert.throws(() => f.service.revert("task")); f.relay.saveNow = save;
  const journals = createRevertJournal(f.dataDir), original = journals.list()[0]; journals.remove(original.record.recoveryId, original.revision);
  for (let i = 0; i < 32; i++) journals.write({ ...original.record, recoveryId: journals.newId(), project: path.join(f.project, "other-" + i) });
  assert.throws(() => f.service.revert("task"));
  assert.equal(fs.readFileSync(f.file, "utf8"), "after"); assert.equal(journals.list().length, 32); assert.equal(f.task.revertedAt, undefined);
});

test("journal finalization failure after a durable state commit never rolls back successful file effects", async t => {
  const f = await fixture(t), rename = fs.renameSync; let journalWrites = 0;
  t.mock.method(fs, "renameSync", function (from, to) {
    if (typeof to === "string" && to.includes("revert-journal") && to.endsWith(".json") && ++journalWrites === 2) throw Object.assign(Error("synthetic terminal journal ENOSPC"), { code: "ENOSPC" });
    return rename.apply(this, arguments);
  });
  const result = f.service.revert("task"); assert.ok(result.warning); assert.ok(result.revertedAt);
  assert.equal(fs.readFileSync(f.file, "utf8"), "before");
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, "synthetic-state.json"), "utf8")).tasks.task.revertedAt, result.revertedAt);
  assert.equal(fs.readdirSync(f.project).some(name => name.startsWith(".relay-revert-backup-")), true);
  t.mock.restoreAll();
  const r = f.relay.getRevertRecoveries().recoveries[0], revision = f.session.rev;
  f.relay.resolveTaskRevertRecovery("task", { recoveryId: r.recoveryId, revision: r.revision, action: "commit", confirmedByUser: true });
  assert.equal(f.session.rev, revision); assert.equal(f.session.messages.filter(message => message.kind === "revert").length, 1);
});

test("already durable cleanup tolerates a later legitimate file that exceeds preview/hash budget", async t => {
  const f = await fixture(t), save = f.relay.saveNow;
  f.relay.saveNow = () => { throw Object.assign(Error("synthetic no space"), { code: "ENOSPC" }); }; assert.throws(() => f.service.revert("task")); f.relay.saveNow = save;
  const r = f.relay.getRevertRecoveries().recoveries[0], unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", function (file) { if (path.basename(file).startsWith(".relay-revert-backup-")) throw Object.assign(Error("synthetic locked backup"), { code: "EACCES" }); return unlink.apply(this, arguments); });
  f.relay.resolveTaskRevertRecovery("task", { recoveryId: r.recoveryId, revision: r.revision, action: "rollback", confirmedByUser: true }); t.mock.restoreAll();
  fs.writeFileSync(f.file, Buffer.alloc(4 * 1024 * 1024 + 1, 1));
  const pending = f.relay.getRevertRecoveries().recoveries[0];
  const result = f.relay.resolveTaskRevertRecovery("task", { recoveryId: pending.recoveryId, revision: pending.revision, action: "rollback", confirmedByUser: true });
  assert.equal(result.cleanupOnly, true); assert.equal(result.filesChangedSinceResolution, true); assert.equal(fs.statSync(f.file).size, 4 * 1024 * 1024 + 1);
});

test("corrupt journal metadata fails closed without accepting an injected success message", async t => {
  const f = await fixture(t); f.relay.saveNow = () => { throw Object.assign(Error("synthetic ENOSPC"), { code: "ENOSPC" }); }; assert.throws(() => f.service.revert("task"));
  const record = createRevertJournal(f.dataDir).list()[0], file = path.join(f.dataDir, "revert-journal", record.record.recoveryId + ".json");
  const corrupt = structuredClone(record.record); corrupt.message.text = "SYNTHETIC_INJECTED_SUCCESS"; fs.writeFileSync(file, JSON.stringify(corrupt));
  assert.throws(() => f.relay.getRevertRecoveries(), error => error.code === "REVERT_JOURNAL_UNAVAILABLE");
  assert.throws(() => f.relay.assertRevertProjectAvailable(f.project), error => error.code === "REVERT_JOURNAL_UNAVAILABLE");
  assert.equal(f.session.messages.some(message => message.text === "SYNTHETIC_INJECTED_SUCCESS"), false); assert.equal(fs.readFileSync(f.file, "utf8"), "after");
});

test("journal hardlinks are rejected and never used as recovery authority", async t => {
  const f = await fixture(t); f.relay.saveNow = () => { throw Object.assign(Error("synthetic ENOSPC"), { code: "ENOSPC" }); }; assert.throws(() => f.service.revert("task"));
  const record = createRevertJournal(f.dataDir).list()[0], file = path.join(f.dataDir, "revert-journal", record.record.recoveryId + ".json");
  fs.linkSync(file, path.join(f.project, "synthetic-journal-link.json"));
  assert.throws(() => f.relay.getRevertRecoveries(), error => error.code === "REVERT_JOURNAL_UNAVAILABLE");
  assert.equal(fs.readFileSync(f.file, "utf8"), "after"); assert.equal(f.task.revertedAt, undefined);
});

test("normal durable revert retains its committed journal when backup cleanup is locked", async t => {
  const f = await fixture(t), unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", function (file) { if (path.basename(file).startsWith(".relay-revert-backup-")) throw Object.assign(Error("synthetic locked cleanup"), { code: "EACCES" }); return unlink.apply(this, arguments); });
  const result = f.service.revert("task"); assert.ok(result.warning); assert.ok(f.task.revertedAt); assert.equal(fs.readFileSync(f.file, "utf8"), "before"); t.mock.restoreAll();
  const r = f.relay.getRevertRecoveries().recoveries[0]; assert.equal(r.phase, "committed"); assert.deepEqual(r.availableActions, ["commit"]);
  const cleaned = f.relay.resolveTaskRevertRecovery("task", { recoveryId: r.recoveryId, revision: r.revision, action: "commit", confirmedByUser: true });
  assert.equal(cleaned.cleanupOnly, true); assert.equal(f.relay.getRevertRecoveries().recoveries.length, 0);
});

test("explicit committed cleanup after session removal still checks project, owner, action, revision and backup bytes", async t => {
  const f = await fixture(t), unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", function (file) {
    if (path.basename(file).startsWith(".relay-revert-backup-")) throw Error("synthetic locked backup");
    return unlink.apply(this, arguments);
  });
  assert.ok(f.service.revert("task").warning);
  t.mock.restoreAll();
  const journal = createRevertJournal(f.dataDir);
  const { record, revision } = journal.list()[0];
  const backup = path.join(f.project, record.entries[0].backup.rel);
  const body = { recoveryId: record.recoveryId, revision, action: "commit", confirmedByUser: true };
  delete f.state.tasks.task;
  delete f.state.sessions.owner;
  f.relay.saveNow();
  const { relay } = f.reopen();
  relay.saveNow = () => assert.fail("cleanup must not re-create task metadata");
  const clean = (taskId = "task", overrides = {}) => relay.resolveTaskRevertRecovery(taskId, { ...body, ...overrides });
  assert.throws(() => clean("another"), { statusCode: 409 });
  assert.throws(() => clean("task", { revision: "0".repeat(64) }), { statusCode: 409 });
  assert.throws(() => clean("task", { action: "rollback" }), { statusCode: 409 });
  relay.store.state.tasks.task = { id: "task", sessionId: "other" };
  assert.throws(() => clean(), { statusCode: 409 });
  delete relay.store.state.tasks.task;
  relay.store.state.sessions.owner = { id: "owner", project: path.join(f.project, "other") };
  assert.throws(() => clean(), { statusCode: 409 });
  delete relay.store.state.sessions.owner;
  relay.jobs.set("other", { sessionId: "other", project: f.project, executionMode: "project" });
  assert.throws(() => clean(), { statusCode: 409 });
  relay.jobs.clear();
  assert.equal(fs.readFileSync(backup, "utf8"), "after");
  fs.writeFileSync(backup, "changed backup");
  assert.ok(clean().warning);
  assert.equal(fs.readFileSync(backup, "utf8"), "changed backup");
  assert.equal(journal.list().length, 1);
  fs.writeFileSync(backup, "after");
  fs.writeFileSync(f.file, "later project edit");
  assert.equal(clean().cleanupOnly, true);
  assert.equal(fs.readFileSync(f.file, "utf8"), "later project edit");
  assert.equal(fs.existsSync(backup), false);
  assert.deepEqual(journal.list(), []);
});

test("orphaned unresolved and untagged recovery records never authorize file changes", async t => {
  const f = await fixture(t);
  f.relay.saveNow = () => { throw Error("synthetic save failure"); };
  assert.throws(() => f.service.revert("task"));
  const journal = createRevertJournal(f.dataDir);
  const pending = journal.list()[0];
  const legacy = journal.write({ ...pending.record, recoveryId: "rv_" + "0".repeat(32), phase: "committed", resolvedAction: "rollback" });
  delete f.state.tasks.task;
  delete f.state.sessions.owner;
  for (const { record, revision } of [pending, legacy]) {
    assert.throws(() => f.relay.resolveTaskRevertRecovery("task", { recoveryId: record.recoveryId, revision, action: "rollback", confirmedByUser: true }));
  }
  assert.equal(journal.list().length, 2);
  assert.equal(fs.readFileSync(f.file, "utf8"), "after");
  assert.equal(fs.existsSync(path.join(f.project, pending.record.entries[0].backup.rel)), true);
});

test("an ambiguous save which wrote metadata then failed can be reconciled without repeating file effects", async t => {
  const f = await fixture(t), persist = f.relay.saveNow;
  f.relay.saveNow = () => { persist(); throw Object.assign(Error("synthetic failure after durable write"), { code: "EIO" }); };
  assert.throws(() => f.service.revert("task")); assert.equal(fs.readFileSync(f.file, "utf8"), "after");
  const restarted = f.reopen(), r = restarted.relay.getRevertRecoveries().recoveries[0];
  assert.equal(restarted.relay.store.state.tasks.task.revertedAt != null, true, "this injected store actually wrote the commit before throwing");
  restarted.relay.resolveTaskRevertRecovery("task", { recoveryId: r.recoveryId, revision: r.revision, action: "rollback", confirmedByUser: true });
  const disk = JSON.parse(fs.readFileSync(path.join(f.dataDir, "synthetic-state.json"), "utf8"));
  assert.equal(disk.tasks.task.revertedAt, undefined); assert.equal(disk.sessions.owner.messages.filter(message => message.kind === "revert").length, 0);
  assert.equal(fs.readFileSync(f.file, "utf8"), "after");
});

test("journal persistence failure precedes file effects and a normal save is a successful control", async t => {
  const f = await fixture(t), native = fs.openSync;
  t.mock.method(fs, "openSync", function (target, ...args) {
    if (typeof target === "string" && target.includes("revert-journal")) throw Object.assign(Error("synthetic journal ENOSPC"), { code: "ENOSPC" });
    return native.call(this, target, ...args);
  });
  assert.throws(() => f.service.revert("task")); assert.equal(fs.readFileSync(f.file, "utf8"), "after"); assert.equal(f.task.revertedAt, undefined);
  t.mock.restoreAll();
  const result = f.service.revert("task"); assert.ok(result.revertedAt); assert.equal(fs.readFileSync(f.file, "utf8"), "before");
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, "synthetic-state.json"), "utf8")).tasks.task.revertedAt, result.revertedAt);
});
