"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { attachBackendServices } = require("../lib/backend-services");

function account(id, fields = {}) {
  return { id, email: id + "@example.invalid", isActive: true, cliReady: true, ...fields };
}

function quota(remaining, fields = {}) {
  return {
    engine: "antigravity", source: "cli", available: true,
    windows: [{ id: "weekly", remainingPercent: remaining }], ...fields,
  };
}

function fixture(t, active, sample) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-quota-binding-"));
  const state = { active, changing: false, calls: [] };
  const relay = {
    store: { dataDir, state: { sessions: {} }, save() {} },
    _quotaDeps: { readAuth: () => null },
    antigravityAccounts: {
      getActiveAccount: () => state.active,
      isCliChanging: () => state.changing,
    },
    registry: {
      accountQuota(engine) {
        state.calls.push(engine);
        return engine === "antigravity" ? sample() : { engine, available: true, windows: [] };
      },
    },
  };
  t.after(async () => {
    await relay.closeServices?.();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  attachBackendServices(relay, { artifactTimer: false, projectMenu: { timer: false }, harnessScanner: { subscribe() {} } });
  state.relay = relay;
  state.read = async (params) => (await relay.getAccountQuota({ engine: "antigravity", ...params })).account;
  return state;
}

test("manual plan beats CLI, specific Ultra beats generic Ultra, and /usage drops stale plans", async (t) => {
  const f = fixture(t, account("a", { tier: "ultra-20x" }), () => quota(64, {
    email: " A@EXAMPLE.INVALID ", plan: "ultra", planLabel: "Google AI Ultra",
  }));
  const first = await f.read();
  assert.equal(first.plan, "ultra-20x");
  assert.equal(first.planLabel, "Google AI Ultra 20x");
  assert.equal(first.accountId, "a");
  assert.equal(first.email, "a@example.invalid");
  assert.equal(f.relay.getUsage().accounts[0].plan, "ultra-20x");
  Object.assign(f.active, { tier: "pro", tierLabel: "Google AI Pro", tierSource: "manual" });
  assert.deepEqual(f.relay.getUsage().accounts, []);
  const changed = await f.read();
  assert.equal(changed.plan, "pro");
  assert.equal(changed.planLabel, "Google AI Pro");
  assert.equal(changed.windows[0].remainingPercent, 64);
  assert.deepEqual(f.calls, ["antigravity", "antigravity"]);
});

test("a different or conflicting CLI identity never borrows the manager account or exposes a CLI email", async (t) => {
  let raw = quota(33, { email: "other@example.invalid" });
  const f = fixture(t, account("a", { tier: "pro", tierSource: "manual", quota: quota(88) }), () => raw);
  for (const sample of [raw, quota(33, { emailConflict: true })]) {
    raw = sample;
    const result = await f.read({ refresh: "1" });
    assert.equal(result.windows[0].remainingPercent, 33);
    assert.equal(result.accountId, undefined);
    assert.equal(result.email, undefined);
    assert.equal(result.emailConflict, undefined);
    assert.ok(!result.plan);
  }
  f.active = null;
  raw = quota(18, { email: "other@example.invalid", plan: "team" });
  assert.equal((await f.read()).plan, "team");
  assert.doesNotMatch(JSON.stringify(f.relay.getUsage().accounts), /@example/);
});

test("an anonymous CLI result cannot inherit an OAuth-only identity or overwrite its quotas", async (t) => {
  let cli = quota(15, { plan: "pro" });
  const f = fixture(t, account("a", {
    cliReady: false, tier: "ultra", quota: quota(80, { source: "oauth", plan: "ultra-5x" }),
  }), () => cli);
  const oauth = await f.read();
  assert.equal(oauth.accountId, "a");
  assert.equal(oauth.source, "oauth");
  assert.equal(oauth.windows[0].remainingPercent, 80);
  assert.equal(oauth.plan, "ultra-5x");
  cli = null;
  f.active = account("b", { cliReady: false, tier: "team" });
  const tierOnly = await f.read();
  assert.equal(tierOnly.accountId, "b");
  assert.equal(tierOnly.available, false);
  assert.deepEqual(tierOnly.windows, []);
  assert.equal(tierOnly.planLabel, "Team");
  f.active = null;
  assert.equal(await f.read(), null);
  assert.deepEqual(f.relay.getUsage().accounts, []);
});

test("a late per-engine response discarded across a switch cannot poison a newer aggregate", async (t) => {
  const old = Promise.withResolvers();
  const started = Promise.withResolvers();
  let call = 0;
  const f = fixture(t, account("a", { tier: "pro" }), () => {
    if (++call === 1) { started.resolve(); return old.promise; }
    return quota(78, { plan: "ultra-20x" });
  });
  const pending = f.read();
  await started.promise;
  f.active = account("b", { tier: "ultra" });
  f.relay.invalidateAntigravityQuota();
  const current = await f.relay.getAccountQuota();
  old.resolve(quota(3, { email: "a@example.invalid", plan: "pro" }));
  const [late, fresh] = await Promise.all([pending, f.read()]);
  for (const result of [late, fresh, current.accounts.find(a => a.engine === "antigravity")]) {
    assert.equal(result.accountId, "b");
    assert.equal(result.plan, "ultra-20x");
    assert.equal(result.windows[0].remainingPercent, 78);
  }
  assert.equal(call, 2);
});

test("a superseded aggregate cannot restore old data or clear a newer in-flight request", async (t) => {
  const old = Promise.withResolvers(), next = Promise.withResolvers();
  const oldStarted = Promise.withResolvers(), nextStarted = Promise.withResolvers();
  let call = 0;
  const f = fixture(t, account("a"), () => {
    if (++call === 1) { oldStarted.resolve(); return old.promise; }
    nextStarted.resolve();
    return next.promise;
  });
  const pending = f.relay.getAccountQuota();
  await oldStarted.promise;
  f.active = account("b", { tierSource: "manual", tier: "free" });
  f.relay.invalidateAntigravityQuota();
  const newer = f.relay.getAccountQuota();
  await nextStarted.promise;
  old.resolve(quota(4, { plan: "pro" }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.relay.getUsage().accounts.some(a => a.engine === "antigravity"), false);
  const coalesced = f.relay.getAccountQuota();
  next.resolve(quota(97));
  for (const data of await Promise.all([pending, newer, coalesced, f.relay.getAccountQuota()])) {
    const current = data.accounts.find(a => a.engine === "antigravity");
    assert.equal(current.accountId, "b");
    assert.equal(current.plan, "free");
    assert.equal(current.windows[0].remainingPercent, 97);
  }
  assert.equal(call, 2);
  assert.equal(f.calls.filter(id => id === "codex").length, 1);
});

test("CLI switching suspends sampling and hides previous cached data until the switch ends", async (t) => {
  const f = fixture(t, account("a"), () => quota(67));
  await f.relay.getAccountQuota();
  f.changing = true;
  assert.equal(await f.read({ refresh: "1" }), null);
  assert.equal((await f.relay.getAccountQuota()).accounts.some(a => a.engine === "antigravity"), false);
  assert.equal(f.calls.filter(id => id === "antigravity").length, 1);
  f.changing = false;
  f.active = account("b");
  assert.equal((await f.read()).accountId, "b");
  assert.equal(f.calls.filter(id => id === "antigravity").length, 2);
});

test("explicit refresh supersedes a slow sample, coalesces refreshes and rejects stale aggregate writes", async (t) => {
  const stale = Promise.withResolvers(), started = Promise.withResolvers();
  let call = 0;
  const f = fixture(t, account("a"), () => {
    if (++call === 1) { started.resolve(); return stale.promise; }
    return quota(45);
  });
  const pending = f.relay.getAccountQuota();
  await started.promise;
  const [refreshed, coalesced] = await Promise.all([f.read({ refresh: "1" }), f.read({ refresh: "1" })]);
  stale.resolve(quota(92));
  const late = await pending;
  assert.equal(call, 2);
  for (const result of [refreshed, coalesced, late.accounts.find(a => a.engine === "antigravity")]) {
    assert.equal(result.windows[0].remainingPercent, 45);
  }
});

test("a global refresh still samples Antigravity if an older aggregate only awaits another engine", async (t) => {
  const slower = Promise.withResolvers();
  let remaining = 57;
  const f = fixture(t, account("a"), () => quota(remaining));
  const query = f.relay.registry.accountQuota;
  f.relay.registry.accountQuota = id => id === "codex" ? slower.promise : query(id);
  const pending = f.relay.getAccountQuota();
  await f.read();
  remaining = 22;
  const refresh = f.relay.getAccountQuota({ refresh: "1" });
  slower.resolve({ engine: "codex", available: true, windows: [] });
  for (const result of await Promise.all([pending, refresh])) {
    const agy = result.accounts.find(a => a.engine === "antigravity");
    assert.equal(agy.windows[0].remainingPercent, 22);
  }
  assert.equal(f.calls.length, 2);
});

test("explicit mismatches hidden by CLI serialization are checked before the public copy", async (t) => {
  const { normalizeAntigravityQuota } = require("../lib/account-quota");
  const raw = normalizeAntigravityQuota({ command: {
    data: { account: { email: "different@example.invalid" }, plan: "plus" },
  } });
  const f = fixture(t, account("a", { tierSource: "manual", tier: "free" }), () => raw);
  const result = await f.read();
  assert.equal(result.accountId, undefined);
  assert.equal(result.plan, "plus");
  assert.doesNotMatch(JSON.stringify(result), /example\.invalid/);
});

test("an exceptional CLI read keeps the account plan and trusted OAuth windows without echoing errors", async (t) => {
  const f = fixture(t, account("a", { tier: "team", quota: quota(61, { source: "oauth" }) }), () => {
    throw new Error("SYNTHETIC_PRIVATE_DETAIL");
  });
  const result = await f.read();
  assert.equal(result.plan, "team");
  assert.equal(result.source, "oauth");
  assert.equal(result.windows[0].remainingPercent, 61);
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PRIVATE_DETAIL/);
});

test("a cached read joins a newer explicit refresh for the same account", async (t) => {
  const next = Promise.withResolvers();
  let call = 0;
  const f = fixture(t, account("a"), () => ++call === 1 ? quota(74) : next.promise);
  await f.read();
  const refresh = f.read({ refresh: "1" });
  const coalesced = f.read();
  await new Promise(resolve => setImmediate(resolve));
  next.resolve(quota(26));
  for (const result of await Promise.all([coalesced, refresh])) {
    assert.equal(result.windows[0].remainingPercent, 26);
  }
  assert.equal(call, 2);
});

test("an inactive record and a mismatched stored snapshot cannot be bound to a CLI account", async (t) => {
  const f = fixture(t, account("a", { isActive: false, tier: "pro" }), () => null);
  assert.equal(await f.read(), null);
  f.active = account("b", {
    tier: "free", quota: quota(97, { email: "a@example.invalid", source: "oauth" }),
  });
  const unavailable = await f.read();
  assert.equal(unavailable.plan, "free");
  assert.equal(unavailable.available, false);
  assert.deepEqual(unavailable.windows, []);
});
