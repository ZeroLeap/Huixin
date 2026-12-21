"use strict";

// Synthetic process fixtures exercise lifecycle races without checking OS process trees.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createTerminalManager } = require("../lib/terminal");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");

function fixture(options = {}) {
  const proc = new EventEmitter();
  proc.pid = options.noPid ? undefined : 12345;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  let killCalls = 0;
  proc.kill = () => { killCalls++; if (options.onKill) options.onKill(proc); return true; };
  let treeReleased = options.treeReleased !== false;
  const tree = { snapshot: async () => ({}), cleanup: async () => ({ supported: true,
    observedReleased: treeReleased, ...(options.unobserved ? { terminalUnobservedExit: true, coverageIncomplete: true } : {}),
    remaining: treeReleased || options.unobserved ? [] : [{ pid: 12345, creationMs: 1 }] }) };
  const manager = createTerminalManager({ projectRoot: __dirname, spawn: () => proc,
    processRegistry: { track: () => tree }, closeTimeoutMs: 10 });
  const created = manager.create({ command: "fixture-only", cwd: __dirname });
  return { proc, manager, created, killCalls: () => killCalls,
    setTreeReleased: value => { treeReleased = value; },
    exit: () => { proc.exitCode = 0; proc.emit("exit", 0, null); } };
}

test("fixture: release timeout keeps handle and retry removes it only after confirmed exit", async () => {
  const f = fixture({ treeReleased: false });
  await assert.rejects(f.manager.release(f.created), err => err.cleanupCode === "TERMINAL_EXIT_UNCONFIRMED"
    && err.cleanup.rootProcessExitConfirmed === false);
  assert.equal(f.manager.has(f.created.terminalId), true);
  f.exit(); f.setTreeReleased(true);
  await f.manager.release(f.created);
  assert.equal(f.manager.size(), 0);
});

test("fixture: root exit does not hide a remaining descendant", async () => {
  const f = fixture({ treeReleased: false });
  f.exit();
  await assert.rejects(f.manager.release(f.created), err => err.cleanup.rootProcessExitConfirmed === true
    && err.cleanup.processTree.remaining.length === 1);
  assert.equal(f.manager.size(), 1);
  f.setTreeReleased(true); await f.manager.release(f.created);
});

test("fixture: exited unobserved root releases dead handle but retains unknown coverage across closes", async () => {
  const f = fixture({ treeReleased: false, unobserved: true });
  f.exit();
  await f.manager.release(f.created);
  assert.equal(f.manager.size(), 0);
  for (let i = 0; i < 2; i++) {
    const result = await f.manager.closeAll();
    assert.equal(result.rootProcessExitConfirmed, true);
    assert.equal(result.observedTargetsReleased, true);
    assert.equal(result.processExitConfirmed, false);
    assert.equal(result.cleanupVerified, false);
    assert.equal(result.coverageIncomplete, true);
    assert.equal(result.descendants, "unknown");
  }
});

test("fixture: closeAll prevents create and retains timed out records for retry", async () => {
  const f = fixture({ treeReleased: false });
  const closing = f.manager.closeAll(10);
  assert.throws(() => f.manager.create({ command: "fixture-only", cwd: __dirname }), /closing/);
  const result = await closing;
  assert.equal(result.processExitConfirmed, false);
  assert.deepEqual(result.remaining, [f.created.terminalId]);
  f.exit(); f.setTreeReleased(true);
  assert.equal((await f.manager.closeAll()).processExitConfirmed, true);
});

test("fixture: kill waits for confirmation but never releases the output handle", async () => {
  const f = fixture({ treeReleased: false });
  await assert.rejects(f.manager.kill(f.created), /unconfirmed/);
  assert.equal(f.manager.size(), 1);
  f.exit(); f.setTreeReleased(true);
  await f.manager.kill(f.created);
  assert.equal(f.manager.size(), 1);
  assert.equal(f.manager.output(f.created).exitStatus.exitCode, 0);
  await f.manager.release(f.created);
});

test("fixture: runtime error with PID never masquerades as child exit", async () => {
  const f = fixture({ treeReleased: false });
  f.proc.emit("error", new Error("fixture kill failure"));
  assert.equal(f.manager.output(f.created).exitStatus, null);
  await assert.rejects(f.manager.release(f.created), /unconfirmed/);
  f.exit(); f.setTreeReleased(true); await f.manager.release(f.created);
});

test("fixture: spawn error without PID has no child to reap and settles waiters", async () => {
  const f = fixture({ noPid: true, treeReleased: false });
  const waiting = f.manager.waitForExit(f.created);
  f.proc.emit("error", new Error("fixture ENOENT"));
  assert.equal((await waiting).exitCode, 1);
  await f.manager.release(f.created);
  assert.equal(f.manager.size(), 0);
  assert.equal(f.killCalls(), 0);
});

test("fixture: concurrent release waits for real exit and shares cleanup", async () => {
  const f = fixture({ onKill: proc => setImmediate(() => proc.emit("exit", null, "SIGTERM")) });
  await Promise.all([f.manager.release(f.created), f.manager.release(f.created)]);
  assert.equal(f.killCalls(), 1);
  assert.equal(f.manager.size(), 0);
});

test("fixture: Grok close keeps failed terminals and retries even after CLI exits", async () => {
  const adapter = new GrokAcpAdapter({ cwd: __dirname });
  let attempts = 0;
  const manager = { closeAll: async () => ({ processExitConfirmed: ++attempts > 1, observedTargetsReleased: attempts > 1,
    remaining: attempts === 1 ? ["fixture-terminal"] : [] }) };
  adapter.terminals = manager;
  adapter.client = { close: async () => ({ closeRequested: true, exited: true, processExitConfirmed: true }) };
  const failed = await adapter.close();
  assert.equal(failed.processExitConfirmed, false);
  assert.equal(failed.exited, false);
  assert.equal(adapter.terminals, manager);
  assert.equal((await adapter.close()).processExitConfirmed, true);
  assert.equal(adapter.terminals, null);
});

test("fixture: Grok retains terminal unknown warning after releasing dead manager", async () => {
  const adapter = new GrokAcpAdapter({ cwd: __dirname });
  adapter.terminals = { closeAll: async () => ({ rootProcessExitConfirmed: true, observedTargetsReleased: true,
    processExitConfirmed: false, cleanupVerified: false, coverageIncomplete: true, descendants: "unknown", remaining: [] }) };
  adapter.client = { close: async () => ({ exited: true, processExitConfirmed: true }) };
  for (let i = 0; i < 2; i++) {
    const result = await adapter.close();
    assert.equal(result.exited, true);
    assert.equal(result.processExitConfirmed, false);
    assert.equal(result.cleanupVerified, false);
    assert.equal(result.terminalCleanup.descendants, "unknown");
    assert.equal(adapter.terminals, null);
  }
});

test("fixture: Grok close records exceptions without dropping terminal retry handle", async () => {
  const adapter = new GrokAcpAdapter({ cwd: __dirname });
  const manager = { closeAll: async () => { throw new Error("fixture cleanup error"); } };
  adapter.terminals = manager;
  adapter.client = { close: async () => ({ exited: true, processExitConfirmed: true }) };
  const result = await adapter.close();
  assert.equal(result.terminalCleanup.error, "terminal_cleanup_failed");
  assert.equal(result.processExitConfirmed, false);
  assert.equal(adapter.terminals, manager);
});
