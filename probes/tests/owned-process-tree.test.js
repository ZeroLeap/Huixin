"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { OwnedProcessRegistry } = require("../lib/owned-process-tree");
const { JsonRpcStdioClient } = require("../lib/jsonrpc-stdio");
const born = Date.now() - 100;
const row = (pid, ppid, creationMs = born) => ({ pid, ppid, creationMs, rssBytes: 10, cpuMs: 2, name: "node.exe" });

test("tracks ancestry, reclaims observed orphans and leaves unrelated processes alone", async () => {
  let rows = [row(100, 1), row(101, 100, born + 1), row(102, 101, born + 2), row(200, 1)];
  const killed = [];
  const registry = new OwnedProcessRegistry({ supported: true, sampleProcesses: async () => rows,
    killIdentity: async item => { killed.push(item.pid); rows = rows.filter(p => p.pid !== item.pid); return { status: "kill_requested" }; } });
  const proc = { pid: 100, exitCode: null, signalCode: null };
  const tree = registry.track(proc, { startedAt: born });
  const snapshot = await tree.snapshot();
  assert.deepEqual(snapshot.processes.map(p => p.pid), [100, 101, 102]);
  assert.equal(snapshot.rssBytes, 30);
  assert.equal(snapshot.cpuMs, 6);
  proc.exitCode = 0;
  rows = rows.filter(p => p.pid !== 100);
  const result = await tree.cleanup();
  assert.deepEqual(killed, [102, 101]);
  assert.equal(result.observedReleased, true);
  assert.deepEqual(rows.map(p => p.pid), [200]);
  assert.equal(await tree.cleanup(), result);
  assert.equal(registry.timer, null);
});

test("reused parent and child PIDs cannot transfer ownership", async () => {
  let rows = [row(100, 1), row(101, 100, born + 1)];
  const killed = [];
  const registry = new OwnedProcessRegistry({ supported: true, sampleProcesses: async () => rows,
    killIdentity: async item => { killed.push(item.pid); return { status: "kill_requested" }; } });
  const proc = { pid: 100, exitCode: null, signalCode: null };
  const tree = registry.track(proc, { startedAt: born });
  await tree.snapshot();
  proc.exitCode = 0;
  rows = [row(100, 1, born + 5), row(101, 100, born + 6), row(102, 101, born + 7)];
  assert.equal((await tree.cleanup()).observedReleased, true);
  assert.deepEqual(killed, []);
});

test("unobserved exited root does not adopt PID replacement", async () => {
  const registry = new OwnedProcessRegistry({ supported: true, sampleProcesses: async () => [row(100, 1)],
    killIdentity: async () => { throw new Error("must not kill"); } });
  const tree = registry.track({ pid: 100, exitCode: 0 }, { startedAt: born });
  const result = await tree.cleanup();
  assert.equal(result.rootObserved, false);
  assert.equal(result.observedReleased, false);
  assert.equal(result.terminalUnobservedExit, true);
  assert.equal(result.coverageIncomplete, true);
  assert.equal(registry.roots.size, 0);
  assert.equal(registry.timer, null);
  assert.equal(await tree.cleanup(), result);
});

test("inventory failures and kill failure cannot report success", async () => {
  let fail = false;
  const registry = new OwnedProcessRegistry({ supported: true, sampleProcesses: async () => { if (fail) throw new Error("unavailable"); return [row(100, 1)]; },
    killIdentity: async () => { throw new Error("denied"); } });
  const tree = registry.track({ pid: 100, exitCode: null }, { startedAt: born });
  await tree.snapshot();
  const result = await tree.cleanup();
  assert.equal(result.observedReleased, false);
  assert.equal(result.attempts[0].status, "kill_failed");
  const second = registry.track({ pid: 100, exitCode: null }, { startedAt: born });
  await second.snapshot();
  fail = true;
  assert.equal((await second.cleanup()).error, "process_inventory_unavailable");
});

test("all roots share one in-flight inventory", async () => {
  let count = 0;
  let finish;
  const registry = new OwnedProcessRegistry({ supported: true,
    sampleProcesses: () => { count++; return new Promise(resolve => { finish = resolve; }); } });
  const a = registry.track({ pid: 100, exitCode: null }, { startedAt: born });
  const b = registry.track({ pid: 200, exitCode: null }, { startedAt: born });
  const samples = Promise.all([a.snapshot(), b.snapshot()]);
  finish([row(100, 1), row(200, 1)]);
  const result = await samples;
  assert.equal(count, 1);
  assert.equal(result[1].processes[0].pid, 200);
  registry.sampleProcesses = async () => [];
  await Promise.all([a.cleanup(), b.cleanup()]);
});

test("unsupported platform is explicit, transport close is idempotent", async () => {
  const tree = new OwnedProcessRegistry({ supported: false }).track({ pid: 100 });
  assert.equal((await tree.cleanup()).observedReleased, false);
  const client = new JsonRpcStdioClient({ command: "fake", fake: true });
  client.start();
  const first = client.close();
  assert.equal(first, client.close());
  assert.equal((await first).processExitConfirmed, true);
});

test("failed cleanup retains ownership and retries; successful cleanup is memoized", async () => {
  let rows = [row(100, 1)];
  let attempts = 0;
  const registry = new OwnedProcessRegistry({ supported: true, sampleProcesses: async () => rows,
    killIdentity: async () => { attempts++; if (attempts === 1) throw new Error("temporary"); rows = []; return { status: "kill_requested" }; } });
  const tree = registry.track({ pid: 100, exitCode: null }, { startedAt: born });
  await tree.snapshot();
  const failed = await tree.cleanup();
  assert.equal(failed.observedReleased, false);
  assert.equal(registry.roots.size, 1);
  const retry = await tree.cleanup();
  assert.equal(retry.observedReleased, true);
  assert.equal(attempts, 2);
  assert.equal(registry.roots.size, 0);
  assert.equal(await tree.cleanup(), retry);
});

test("closing immediately during failed spawn never signals a missing PID", async () => {
  const client = new JsonRpcStdioClient({ command: require("node:path").join(__dirname, "missing-engine.exe"), env: {} });
  client.start();
  let signals = 0;
  client.proc.kill = () => { signals++; return false; };
  const result = await client.close();
  assert.equal(signals, 0);
  assert.equal(result.processExitConfirmed, true);
  assert.equal(result.exitCode, null);
  assert.equal(result.exitSignal, null);
});

test("transport exposes tree cleanup failure and permits a second close", async () => {
  let attempts = 0;
  const client = new JsonRpcStdioClient({ command: "fake", fake: true });
  client.start();
  client.ownedProcessTree = { snapshot: async () => ({}), cleanup: async () => ({ supported: true, observedReleased: ++attempts > 1 }) };
  const first = await client.close();
  assert.equal(first.rootProcessExitConfirmed, true);
  assert.equal(first.processExitConfirmed, false);
  assert.equal((await client.close()).processExitConfirmed, true);
  assert.equal(attempts, 2);
});

function trackedClient(registry) {
  const client = new JsonRpcStdioClient({ command: "fake", fake: true });
  client.start();
  const { proc } = client;
  proc.pid = 100;
  const kill = proc.kill;
  proc.kill = signal => { proc.signalCode = signal; kill(signal); };
  client.ownedProcessTree = registry.track(proc, { startedAt: born });
  return client;
}

for (const first of ["stale", "failed"]) {
  test(`pre-exit inventory recovers a ${first} shared sample before losing root identity`, async () => {
    const budgets = [], killed = [];
    let childAlive = true;
    const registry = new OwnedProcessRegistry({
      supported: true,
      sampleProcesses: async timeoutMs => {
        budgets.push(timeoutMs);
        if (budgets.length === 1) {
          if (first === "failed") throw new Error("temporary");
          return [];
        }
        const rows = childAlive ? [row(101, 100, born + 1)] : [];
        if (!client.proc.signalCode) rows.push(row(100, 1));
        return rows;
      },
      killIdentity: async item => {
        killed.push(item.pid);
        childAlive = false;
        return { status: "kill_requested" };
      },
    });
    const client = trackedClient(registry);
    const closing = client.close();
    assert.equal(client.close(), closing);
    const result = await closing;
    assert.equal(result.processExitConfirmed, true);
    assert.equal(result.processTree.rootObserved, true);
    assert.deepEqual(killed, [101]);
    assert.equal(budgets.length, 4); // shared sample, pre-kill retry, orphan check, release check
    assert.ok(budgets[1] > 0 && budgets[1] <= 2000);
    assert.equal(registry.roots.size, 0);
  });
}

test("two missed pre-exit inventories never certify a PID first seen after exit", async () => {
  let calls = 0;
  const killed = [];
  const registry = new OwnedProcessRegistry({
    supported: true,
    sampleProcesses: async () => ++calls < 3 ? [] : [row(100, 1), row(101, 100, born + 1)],
    killIdentity: async item => { killed.push(item.pid); },
  });
  const client = trackedClient(registry);
  const result = await client.close();
  assert.equal(calls, 3);
  assert.equal(result.rootProcessExitConfirmed, true);
  assert.equal(result.processExitConfirmed, false);
  assert.equal(result.processTree.coverageIncomplete, true);
  assert.equal((await client.close()).processExitConfirmed, false);
  assert.equal(calls, 3);
  assert.deepEqual(killed, []);
});

test("exit during inventory skips both the retry and the redundant termination signal", async () => {
  let calls = 0, signals = 0;
  const registry = new OwnedProcessRegistry({
    supported: true,
    sampleProcesses: async () => {
      calls++;
      await Promise.resolve();
      client.proc.exitCode = client.exitCode = 0;
      return [row(100, 1)];
    },
    killIdentity: async () => { throw new Error("must not kill"); },
  });
  const client = trackedClient(registry);
  client.proc.kill = () => { signals++; throw new Error("already exited"); };
  const result = await client.close();
  assert.equal(calls, 2);
  assert.equal(signals, 0);
  assert.equal(result.processTree.coverageIncomplete, true);
  assert.equal(result.processExitConfirmed, false);
});

test("inventory retry shares the original pre-exit deadline and never requests an unlimited timeout", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const elapsed of [9750, 10000]) {
    const budgets = [];
    const registry = new OwnedProcessRegistry({
      supported: true,
      sampleProcesses: async timeoutMs => {
        budgets.push(timeoutMs);
        await Promise.resolve();
        if (budgets.length === 1) {
          now += elapsed;
          throw new Error("process_inventory_unavailable");
        }
        return [];
      },
    });
    const client = trackedClient(registry);
    const result = await client.close();
    assert.deepEqual(budgets, elapsed < 10000 ? [10000, 250, 10000] : [10000, 10000]);
    assert.equal(result.processTree.coverageIncomplete, true);
    assert.equal(result.processExitConfirmed, false);
  }
});

test("cleanup batches same-depth kills via killIdentities and reclaims newly spawned descendants", async () => {
  let phase = 0;
  let rows = [row(100, 1), row(101, 100, born + 1), row(102, 100, born + 2)];
  const batches = [];
  const registry = new OwnedProcessRegistry({
    supported: true,
    settleDelaysMs: [1, 1],
    sampleProcesses: async () => rows,
    killIdentities: async group => {
      batches.push(group.map(g => g.pid));
      const killedPids = new Set(group.map(g => g.pid));
      if (phase === 0) {
        phase = 1;
        // 102 exits immediately; 101 finishes exiting one tick later after spawning 103.
        rows = [row(101, 100, born + 1), row(103, 101, born + 3)];
      } else {
        rows = rows.filter(p => !killedPids.has(p.pid) && p.pid !== 101);
      }
      return group.map(g => ({ pid: g.pid, creationMs: g.creationMs, status: "kill_requested" }));
    },
  });
  const proc = { pid: 100, exitCode: null, signalCode: null };
  const tree = registry.track(proc, { startedAt: born });
  await tree.snapshot();
  proc.exitCode = 0;
  rows = rows.filter(p => p.pid !== 100);
  const res = await tree.cleanup();
  assert.equal(res.observedReleased, true);
  assert.deepEqual(res.remaining, []);
  assert.deepEqual(batches, [[101, 102], [103]]);
});
