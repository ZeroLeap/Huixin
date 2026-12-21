"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createAntigravityAccounts } = require("../lib/antigravity-accounts");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { createRelay } = require("../lib/relay");

const primary = "gemini:antigravity-unified";
const legacy = "gemini:antigravity";
const alice = "alice@example.test";
const bob = "bob@example.test";
const secretMarker = "private-test-output-334455";
// Only a byte-for-byte match authenticates. A forged JSON email cannot pass.
const blobs = new Map([alice, bob].map((email, i) => [
  email, Buffer.from([0xff, 0, 6, 7, i, 0x81, 0x80, 8]).toString("base64"),
]));
function entry(email, target = primary) {
  return { target, userName: "slot-" + target, persist: 2, blobBase64: blobs.get(email) };
}

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-cli-binding-"));
  const accountsDir = path.join(dataDir, "accounts");
  const slots = new Map();
  const calls = [];
  const writes = [];
  const cli = {
    async login() {
      slots.set(primary, entry(bob));
      return { stdout: secretMarker, stderr: "" };
    },
    status() {
      const current = slots.get(primary) || slots.get(legacy);
      const email = [...blobs].find(([, data]) => data === current?.blobBase64)?.[0];
      return { stdout: email ? "Signed in as " + email + " (Google OAuth)." : "Not signed in.", stderr: "" };
    },
  };
  const keyring = {
    async readGenericCredential(target) {
      const hit = slots.get(target);
      return { ok: true, found: !!hit, target, ...hit };
    },
    async writeGenericCredential({ targetName, userName, persist, blobBase64 }) {
      writes.push(targetName);
      slots.set(targetName, { target: targetName, userName, persist, blobBase64 });
      return { ok: true, target: targetName };
    },
    async deleteGenericCredential(target) {
      writes.push(target);
      return { ok: true, target, deleted: slots.delete(target) };
    },
  };
  const vault = createMemoryVault();
  const accounts = createAntigravityAccounts({
    dataDir: accountsDir, keyring, vault,
    oauthClientSecret: "test-oauth-client-secret",
    openBrowser: () => false,
    httpRequest: async ({ url }) => {
      if (cli.http) return cli.http(url);
      if (url.includes("oauth2.googleapis.com/token")) return { status: 200, data: { access_token: secretMarker } };
      if (url.includes("userinfo")) return { status: 200, data: { email: bob } };
      return { status: 200, data: {} };
    },
    async runAgy(args, timeoutMs, signal) {
      calls.push(args);
      switch (args.join(" ")) {
        case "login": return cli.login(signal);
        case "login --status": return cli.status();
        case "usage --json": return { stdout: JSON.stringify(await cli.usage?.() || { groups: [] }), stderr: "" };
        default: throw new Error("unexpected command");
      }
    },
  });
  const relay = createRelay({
    dataDir, modelSourceVault: createMemoryVault(), antigravityAccounts: accounts,
    noModelCalls: true, resolveEngines: async () => [],
    harnessScanner: {
      subscribe: () => () => {}, status: () => ({}), peek: () => [],
      scan: async () => [], scanHarnessesAsync: async () => [], close: async () => {},
    },
  });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "../../v05"), port: 0, noModelCalls: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    await server.closeRemoteControl?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await relay.close({ discardWrites: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  function checkPublic(text) {
    for (const marker of [secretMarker, ...blobs.values(), "blobBase64"]) {
      assert.ok(!text.includes(marker), "private CLI data in response or plain metadata");
    }
  }
  async function api(route = "", body, origin = base, signal = AbortSignal.timeout(5000)) {
    const res = await fetch(base + "/api/antigravity/accounts" + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal,
    });
    const text = await res.text();
    checkPublic(text);
    const meta = path.join(accountsDir, "accounts.json");
    if (fs.existsSync(meta)) checkPublic(fs.readFileSync(meta, "utf8"));
    // The outer host check rejects invalid origins before the JSON router.
    return { status: res.status, data: res.status === 403 ? text : JSON.parse(text) };
  }
  async function importBob() {
    relay.patchSettings({ antigravityOAuthExperimentalEnabled: true });
    const result = await api("/import", { data: [{ email: bob, refresh_token: secretMarker }], verify: false });
    assert.equal(result.status, 200);
    return result.data.accounts.find(a => a.email === bob);
  }
  async function capture(email, target = primary) {
    slots.set(target, entry(email, target));
    const result = await api("/capture-current", {});
    assert.equal(result.status, 200);
    assert.equal(result.data.account.email, email);
    return result.data.account;
  }
  return { api, importBob, capture, slots, writes, calls, cli, relay, keyring, accounts, vault };
}

test("OAuth-only switch preserves the CLI; native login binds the existing account and enables opaque snapshot switches", async t => {
  const { api, importBob, capture, slots, writes, calls } = await fixture(t);
  const first = await capture(alice);
  const second = await importBob();
  assert.equal(first.cliReady, true);
  assert.equal(second.cliReady, false);
  const refused = await api("/" + second.id + "/switch", {});
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "CLI_BINDING_REQUIRED");
  assert.deepEqual(writes, []);
  assert.deepEqual(slots.get(primary), entry(alice));

  calls.length = 0;
  const bound = await api("/cli-login", { accountId: second.id, label: "备用" });
  assert.equal(bound.status, 200);
  assert.equal(bound.data.account.id, second.id);
  assert.equal(bound.data.account.cliReady, true);
  assert.equal(bound.data.account.hasRefreshToken, true);
  assert.equal(bound.data.activeAccountId, second.id);
  assert.equal(bound.data.accounts.length, 2);
  const login = calls.findIndex(args => args.length === 1 && args[0] === "login");
  assert.ok(login >= 0 && calls.slice(login + 1).some(args => args.join(" ") === "login --status"));
  for (const target of [first, second]) {
    const result = await api("/" + target.id + "/switch", {});
    assert.equal(result.status, 200);
    assert.equal(result.data.activeAccountId, target.id);
    assert.equal(result.data.verifiedEmail, target.email);
    assert.deepEqual(slots.get(primary), entry(target.email));
  }
});

test("CLI login is local same-origin only, respects running jobs and can add a new account", async t => {
  const { api, relay, calls } = await fixture(t);
  assert.equal((await api("/cli-login", {}, "https://other.example")).status, 403);
  assert.equal((await api("/cli-login", { args: ["--status"] })).status, 400);
  assert.equal((await api("/cli-login", { accountId: "missing" })).status, 404);
  relay.jobs.set("busy", { engine: "antigravity" });
  try {
    const busy = await api("/cli-login", {});
    assert.equal(busy.status, 409);
    assert.equal(busy.data.code, "ANTIGRAVITY_SWITCH_BUSY");
  } finally {
    relay.jobs.delete("busy");
  }
  assert.deepEqual(calls, []);
  const result = await api("/cli-login", {});
  assert.equal(result.status, 200);
  assert.equal(result.data.account.email, bob);
  assert.equal(result.data.account.cliReady, true);
  assert.equal(result.data.account.id, result.data.activeAccountId);
});

test("CLI binding reuses an already authenticated matching identity without opening a login", async t => {
  const { api, calls, importBob, slots } = await fixture(t);
  const target = await importBob();
  slots.set(primary, entry(bob));
  const result = await api("/cli-login", { accountId: target.id });
  assert.equal(result.status, 200);
  assert.equal(result.data.account.id, target.id);
  assert.equal(result.data.account.cliReady, true);
  assert.ok(calls.some(args => args.join(" ") === "login --status"));
  assert.ok(!calls.some(args => args.length === 1 && args[0] === "login"));
});

for (const hasOAuth of [false, true]) {
  test("CLI login cannot " + (hasOAuth ? "replace" : "create") + " an OAuth refresh token", async t => {
    const { api, cli, importBob, slots, accounts } = await fixture(t);
    const target = hasOAuth ? await importBob() : null;
    const cliToken = ["1/", "/", "native-credential-test-only"].join("");
    const blobBase64 = Buffer.from(JSON.stringify({ refresh_token: cliToken, email: bob })).toString("base64");
    cli.login = async () => {
      slots.set(primary, { ...entry(bob), blobBase64 });
      return { stdout: "", stderr: "" };
    };
    cli.status = () => slots.get(primary)?.blobBase64 === blobBase64
      ? { stdout: "Signed in as " + bob, stderr: "" }
      : { stdout: "Not signed in.", stderr: "" };
    const result = await api("/cli-login", target ? { accountId: target.id } : {});
    assert.equal(result.status, 200);
    assert.equal(result.data.account.email, bob);
    assert.equal(result.data.account.hasRefreshToken, hasOAuth);
    assert.ok(!JSON.stringify(result.data).includes(cliToken));
    const exported = await accounts.exportAccounts({}, { oauthExperimentalEnabled: true });
    assert.deepEqual(exported.accounts.map(a => [a.email, a.refresh_token]), hasOAuth ? [[bob, secretMarker]] : []);
  });
}

test("mismatched CLI login restores the old slot and removes the newly created slot", async t => {
  const { api, cli, importBob, capture, slots } = await fixture(t);
  const before = await capture(alice, legacy);
  const target = await importBob();
  cli.login = async () => {
    slots.set(primary, entry(alice));
    slots.set(legacy, entry(bob, legacy));
    return { stdout: "", stderr: "" };
  };
  const mismatch = await api("/cli-login", { accountId: target.id });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.data.code, "CLI_ACCOUNT_MISMATCH");
  assert.deepEqual(slots, new Map([[legacy, entry(alice, legacy)]]));
  const list = (await api()).data;
  assert.equal(list.activeAccountId, before.id);
  assert.equal(list.accounts.find(a => a.id === target.id).cliReady, false);
});

test("expired CLI snapshots fail closed, roll back and no longer report ready", async t => {
  const { api, cli, capture, slots } = await fixture(t);
  const target = await capture(bob);
  const before = await capture(alice);
  const status = cli.status;
  cli.status = () => slots.get(primary)?.blobBase64 === blobs.get(bob)
    ? { stdout: "Saved credentials are expired or revoked for " + bob, stderr: "" }
    : status();
  const result = await api("/" + target.id + "/switch", {});
  assert.ok(result.status >= 400);
  assert.equal(result.data.code, "CLI_BINDING_REQUIRED");
  assert.deepEqual(slots.get(primary), entry(alice));
  const list = (await api()).data;
  assert.equal(list.activeAccountId, before.id);
  assert.equal(list.accounts.find(a => a.id === target.id).cliReady, false);
});

test("CLI command timeout after a partial write restores the old identity and hides CLI output", async t => {
  const { api, cli, capture, importBob, slots, calls } = await fixture(t);
  const before = await capture(alice);
  const target = await importBob();
  cli.login = async () => {
    slots.set(primary, entry(bob));
    throw Object.assign(new Error(secretMarker), { code: "ETIMEDOUT", killed: true, stderr: secretMarker });
  };
  const failed = await api("/cli-login", { accountId: target.id });
  assert.ok(calls.some(args => args.length === 1 && args[0] === "login"));
  assert.equal(failed.status, 504);
  assert.equal(failed.data.code, "CLI_LOGIN_TIMEOUT");
  assert.deepEqual(slots.get(primary), entry(alice));
  assert.equal((await api()).data.activeAccountId, before.id);
});

test("disconnecting a CLI login request cancels the subprocess and restores credentials", async t => {
  const { api, cli, capture, importBob, slots, keyring } = await fixture(t);
  const before = await capture(alice);
  const target = await importBob();
  const started = Promise.withResolvers();
  const restored = Promise.withResolvers();
  const write = keyring.writeGenericCredential;
  keyring.writeGenericCredential = async slot => {
    const result = await write(slot);
    if (slot.blobBase64 === blobs.get(alice)) restored.resolve();
    return result;
  };
  cli.login = async signal => {
    slots.set(primary, entry(bob));
    started.resolve(signal);
    await Promise.race([new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })), timeout]);
    throw new Error(secretMarker);
  };
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(5000);
  const timeout = new Promise((_, reject) => deadline.addEventListener("abort", () => reject(deadline.reason)));
  const request = api("/cli-login", { accountId: target.id }, undefined, controller.signal);
  const signal = await Promise.race([started.promise, timeout, request.then(() => assert.fail("login did not start"))]);
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
  await Promise.race([restored.promise, timeout]);
  assert.ok(signal.aborted);
  assert.deepEqual(slots.get(primary), entry(alice));
  assert.equal((await api()).data.activeAccountId, before.id);
});

test("CLI restoration failure reports CLI_ROLLBACK_FAILED instead of claiming rollback", async t => {
  const { api, capture, keyring, importBob, cli, slots } = await fixture(t);
  await capture(alice);
  const target = await importBob();
  cli.login = async () => {
    slots.set(primary, entry(bob));
    throw new Error(secretMarker);
  };
  keyring.writeGenericCredential = async () => ({ ok: false, code: "CRED_WRITE_FAILED" });
  const failed = await api("/cli-login", { accountId: target.id });
  assert.ok(failed.status >= 500);
  assert.equal(failed.data.code, "CLI_ROLLBACK_FAILED");
  assert.equal((await api()).data.activeAccountId, null);
});

test("an unreadable keyring slot cannot be mistaken for an empty slot", async t => {
  const { api, keyring, slots, calls, writes } = await fixture(t);
  slots.set(legacy, entry(alice, legacy));
  const read = keyring.readGenericCredential;
  keyring.readGenericCredential = async target => target === legacy
    ? { ok: false, found: false, code: "CRED_READ_FAILED" }
    : read(target);
  const result = await api("/cli-login", {});
  assert.equal(result.status, 502);
  assert.equal(result.data.code, "KEYRING_READ_FAILED");
  assert.ok(!calls.some(args => args.length === 1 && args[0] === "login"));
  assert.deepEqual(writes, []);
  assert.deepEqual(slots, new Map([[legacy, entry(alice, legacy)]]));
});

test("negative or nonzero login status with an email never authenticates or echoes sensitive output", async t => {
  const { api, cli } = await fixture(t);
  for (const status of [
    () => ({ stdout: "Not signed in as " + bob, stderr: "" }),
    () => ({ stdout: "Saved credentials are expired or revoked for " + bob, stderr: "" }),
    () => ({ stdout: "Signed in as " + alice, stderr: "Signed in as " + bob }),
    () => {
      const stderr = "Signed in as " + bob + " " + secretMarker;
      throw Object.assign(new Error(stderr), { stderr, code: 1 });
    },
  ]) {
    cli.status = status;
    const result = await api("?detect=1");
    assert.equal(result.status, 200);
    assert.equal(result.data.activeCli.signedIn, false);
    assert.equal(result.data.activeCli.email, null);
  }
  cli.status = () => ({ stdout: "Signed in as expired@example.invalid (Google OAuth).", stderr: "" });
  const result = await api("?detect=1");
  assert.equal(result.data.activeCli.signedIn, true);
  assert.equal(result.data.activeCli.email, "expired@example.invalid");
});

test("a late status check cannot reactivate the previous account after CLI login", async t => {
  const { api, cli, capture, importBob } = await fixture(t);
  await capture(alice);
  const second = await importBob();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = cli.status;
  cli.status = async () => {
    const oldResult = original();
    cli.status = original;
    started.resolve();
    await release.promise;
    return oldResult;
  };
  const detect = api("?detect=1");
  try {
    await Promise.race([started.promise, detect.then(() => assert.fail("status check did not start"))]);
    const login = await api("/cli-login", { accountId: second.id });
    assert.equal(login.status, 200);
    assert.equal(login.data.activeAccountId, second.id);
  } finally {
    release.resolve();
  }
  const late = await detect;
  assert.equal(late.data.activeAccountId, second.id);
  assert.equal((await api()).data.activeAccountId, second.id);
});

test("a legacy profile can be switched back after native login creates a unified profile", async t => {
  const { api, capture, importBob, slots } = await fixture(t);
  const first = await capture(alice, legacy);
  const second = await importBob();
  assert.equal((await api("/cli-login", { accountId: second.id })).status, 200);
  assert.equal((await api("/" + first.id + "/switch", {})).data.verifiedEmail, alice);
  assert.equal(slots.get(primary).blobBase64, blobs.get(alice));
  assert.equal((await api("/" + second.id + "/switch", {})).data.verifiedEmail, bob);
  assert.equal(slots.get(primary).blobBase64, blobs.get(bob));
});

test("manual capture releases stale idle runtimes and refuses to bypass unconfirmed cleanup", async t => {
  const { api, relay, slots } = await fixture(t);
  slots.set(primary, entry(alice));
  let closed = 0;
  relay.runtimes.set("test-old-id", { engine: "antigravity", adapter: {
    async close() { return { cleanupVerified: ++closed > 1 }; },
  } });
  relay.jobs.set("other", { engine: "antigravity" });
  assert.equal((await api("/capture-current", {})).status, 409);
  assert.equal(closed, 0);
  relay.jobs.delete("other");
  assert.equal((await api("/capture-current", {})).status, 409);
  assert.equal((await api()).data.activeAccountId, null);
  assert.equal((await api("/capture-current", {})).data.account.email, alice);
  assert.equal(closed, 2);
  assert.equal(relay.runtimes.size, 0);
});

test("CLI usage enriches the native account on login and conflicting identity is rolled back", async t => {
  const { api, cli, slots, capture, importBob } = await fixture(t);
  const first = await capture(alice);
  const target = await importBob();
  cli.usage = () => ({ account: { email: alice }, plan: "pro" });
  const conflict = await api("/cli-login", { accountId: target.id });
  assert.equal(conflict.data.code, "CLI_ACCOUNT_MISMATCH");
  assert.equal((await api()).data.activeAccountId, first.id);
  assert.equal(slots.get(primary).blobBase64, blobs.get(alice));
  const picture = "https://lh3.googleusercontent.com/a/test";
  cli.usage = () => ({
    command: { data: {
      account: { email: bob, picture }, subscriptionTier: "ULTRA_20X",
      groups: [{ name: "Test", buckets: [{ window: "weekly", remaining_fraction: 0.6 }] }],
    } },
  });
  const signed = await api("/cli-login", { accountId: target.id });
  assert.equal(signed.data.account.picture, picture);
  assert.equal(signed.data.account.tier, "ultra-20x");
  assert.equal(signed.data.account.quota.windows[0].remainingPercent, 60);
  const reused = await api("/cli-login", {});
  assert.match(reused.data.message, /未新增账号/);
  assert.equal(reused.data.accounts.length, 2);
});

test("CLI avatar can arrive without quota windows but needs a matching identity and successful response", async t => {
  const { api, cli } = await fixture(t);
  const picture = "https://lh3.googleusercontent.com/a/avatar-only";
  cli.usage = () => ({ account_info: { photo_url: picture } });
  const first = await api("/cli-login", {});
  assert.equal(first.status, 200);
  assert.equal(first.data.account.picture, null);
  const accountId = first.data.account.id;
  cli.usage = () => ({ status: "error", account_info: { email: bob, photo_url: picture } });
  assert.equal((await api("/cli-login", { accountId })).data.account.picture, null);
  cli.usage = () => ({ command: { data: { account_info: { email: bob, photo_url: picture } } } });
  const signed = await api("/cli-login", { accountId });
  assert.equal(signed.data.account.picture, picture);
  assert.equal(signed.data.account.tier, null);
  assert.equal((await api()).data.accounts[0].picture, picture);
});

test("late OAuth refresh merges with a freshly verified CLI snapshot", async t => {
  const { api, cli, importBob, capture, slots } = await fixture(t);
  const original = await capture(alice);
  const target = await importBob();
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  cli.http = async url => {
    if (url.includes("/token")) {
      started.resolve();
      await resume.promise;
      return { status: 200, data: { access_token: secretMarker } };
    }
    if (url.includes("/userinfo")) return { status: 200, data: { email: bob, picture: "https://untrusted.example/test" } };
    if (url.includes("fetchAvailableModels")) return { status: 200, data: { plan: "team" } };
    return { status: 200, data: {} };
  };
  const refresh = api("/" + target.id + "/refresh", {});
  await Promise.race([started.promise, refresh.then(() => assert.fail("refresh did not start"))]);
  try { assert.equal((await api("/cli-login", { accountId: target.id })).status, 200); }
  finally { resume.resolve(); }
  const refreshed = await refresh;
  assert.equal(refreshed.data.account.tier, "team");
  assert.equal(refreshed.data.account.picture, null);
  // Simulate an external CLI switch. No switch-away backup can mask a lost snapshot.
  slots.set(primary, entry(alice));
  assert.equal((await api("?detect=1")).data.activeAccountId, original.id);
  assert.equal((await api("/" + target.id + "/switch", {})).data.verifiedEmail, bob);
});

test("vault failure while saving a new login restores the prior profile and metadata", async t => {
  const { api, vault, capture, slots, importBob } = await fixture(t);
  const original = await capture(alice);
  const target = await importBob();
  const set = vault.set;
  vault.set = async (id, value) => {
    if (id === target.id) throw new Error("protected_store_unavailable");
    return set(id, value);
  };
  const res = await api("/cli-login", { accountId: target.id });
  assert.ok(res.status >= 500);
  assert.deepEqual(slots.get(primary), entry(alice));
  const list = (await api()).data;
  assert.equal(list.activeAccountId, original.id);
  assert.equal(list.accounts.find(a => a.id === target.id).cliReady, false);
});

test("concurrent account changes cannot overtake an interactive CLI login", async t => {
  const { api, cli, capture, importBob, relay } = await fixture(t);
  const first = await capture(alice);
  const second = await importBob();
  const start = Promise.withResolvers();
  const release = Promise.withResolvers();
  const login = cli.login;
  cli.login = async () => {
    start.resolve();
    await release.promise;
    return login();
  };
  const pending = api("/cli-login", { accountId: second.id });
  try {
    await Promise.race([start.promise, pending.then(() => assert.fail("CLI login did not start"))]);
    assert.equal(relay.canRunTask({ engine: "antigravity", executionMode: "full" }, "other"), false);
    assert.equal(relay.canRunTask({ engine: "codex", executionMode: "full" }, "other"), true);
    for (const route of ["/cli-login", "/" + first.id + "/switch", "/capture-current"]) {
      const conflicting = await api(route, {});
      assert.equal(conflicting.status, 409);
    }
  } finally {
    release.resolve();
    assert.equal((await pending).status, 200);
    assert.equal(relay.canRunTask({ engine: "antigravity", executionMode: "full" }, "other"), true);
  }
  assert.equal((await api()).data.activeAccountId, second.id);
});
