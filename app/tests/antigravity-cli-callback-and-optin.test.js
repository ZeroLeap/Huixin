"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createAntigravityAccounts,
  parseAgyLoginStatus,
  runAgyProcess,
  buildOpenBrowserInvocation,
  OAUTH_EXPERIMENTAL_DISABLED_CODE,
  OAUTH_CLIENT_SECRET_MISSING_CODE,
} = require("../lib/antigravity-accounts");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { createStore } = require("../lib/store");

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const fakeRt = (suffix) => ["1/", "/", suffix].join("");

test("runAgyProcess settles on child exit even when a detached grandchild inherits stdout/stderr handles", async () => {
  const script = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit', detached: true, windowsHide: true });",
    "g.unref();",
    "process.stdout.write('Signed in as ok@example.test\\n');",
    "process.exit(0);",
  ].join(" ");
  const t0 = Date.now();
  const res = await runAgyProcess({
    cmd: process.execPath,
    args: ["-e", script],
    timeoutMs: 5000,
    exitDrainMs: 120,
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /Signed in as ok@example\.test/);
  assert.ok(elapsed < 2000, `expected exit+drain settlement well under 4000ms grandchild lifetime, got ${elapsed}ms`);
});

test("runAgyProcess handles timeout and abort signal cleanly without hanging", async () => {
  await assert.rejects(
    runAgyProcess({
      cmd: process.execPath,
      args: ["-e", "setTimeout(() => {}, 10000)"],
      timeoutMs: 150,
      exitDrainMs: 50,
    }),
    (err) => err.code === "ETIMEDOUT" && err.killed === true
  );

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 120);
  await assert.rejects(
    runAgyProcess({
      cmd: process.execPath,
      args: ["-e", "setTimeout(() => {}, 10000)"],
      timeoutMs: 5000,
      signal: ac.signal,
      exitDrainMs: 50,
    }),
    (err) => err.killed === true
  );
});

test("buildOpenBrowserInvocation uses rundll32 on Windows without cmd.exe & truncation and rejects unsafe URLs", () => {
  const oauthUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A4321%2Foauth-callback&response_type=code&state=s123";
  const win = buildOpenBrowserInvocation(oauthUrl, "win32");
  assert.equal(win.command, "rundll32.exe");
  assert.deepEqual(win.args, ["url.dll,FileProtocolHandler", oauthUrl]);
  assert.ok(win.args[1].includes("&redirect_uri=") && win.args[1].includes("&state=s123"));

  assert.deepEqual(buildOpenBrowserInvocation(oauthUrl, "darwin"), { command: "open", args: [oauthUrl] });
  assert.deepEqual(buildOpenBrowserInvocation(oauthUrl, "linux"), { command: "xdg-open", args: [oauthUrl] });

  assert.equal(buildOpenBrowserInvocation("file:///C:/Windows/win.ini", "win32"), null);
  assert.equal(buildOpenBrowserInvocation("javascript:alert(1)", "win32"), null);
  assert.equal(buildOpenBrowserInvocation("https://example.com/a\"b", "win32"), null);
  assert.equal(buildOpenBrowserInvocation("https://example.com/a\nb", "win32"), null);
});

test("parseAgyLoginStatus accepts colon format while still rejecting negative lines", () => {
  assert.deepEqual(parseAgyLoginStatus("Signed in as: Colon.User@Example.Test"), {
    signedIn: true,
    email: "colon.user@example.test",
    detail: "CLI 已登录",
  });
  assert.equal(parseAgyLoginStatus("Not signed in as: colon@example.test").signedIn, false);
  assert.equal(parseAgyLoginStatus("Saved credentials are expired for colon@example.test").signedIn, false);
});

test("startOAuthFlow listens on both IPv4 127.0.0.1 and IPv6 ::1 loopback so localhost callbacks succeed on either stack", async (t) => {
  const dataDir = tmpDir("mh-agy-dualstack-");
  const accounts = createAntigravityAccounts({
    dataDir,
    vault: createMemoryVault(),
    oauthExperimentalEnabled: true,
    oauthClientSecret: "test-oauth-client-secret",
    openBrowser: () => false,
    httpRequest: async ({ url, body }) => {
      if (url.includes("oauth2.googleapis.com/token")) {
        const p = new URLSearchParams(String(body || ""));
        const code = p.get("code");
        return {
          status: 200,
          data: {
            access_token: "acc-" + code,
            refresh_token: fakeRt("04_dualstack_" + code + "_1234567890"),
            expires_in: 3600,
            token_type: "Bearer",
          },
        };
      }
      if (url.includes("userinfo")) {
        return { status: 200, data: { email: "dual@example.test", name: "Dual Stack" } };
      }
      return { status: 200, data: {} };
    },
  });
  t.after(async () => {
    await accounts.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. Test IPv4 127.0.0.1 callback directly
  const f4 = await accounts.startOAuthFlow({ openBrowser: false, label: "IPv4" });
  const u4 = new URL(f4.redirectUri);
  const state4 = new URL(f4.authUrl).searchParams.get("state");
  const r4 = await fetch(`http://127.0.0.1:${u4.port}/oauth-callback?state=${encodeURIComponent(state4)}&code=ipv4`);
  assert.equal(r4.status, 200);
  let st4;
  for (let i = 0; i < 30; i++) {
    st4 = accounts.getOAuthFlow(f4.flowId);
    if (st4.status === "completed") break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(st4.status, "completed");
  assert.equal(st4.account.email, "dual@example.test");

  // 2. Test IPv6 [::1] callback directly when dualStack is bound
  const f6 = await accounts.startOAuthFlow({ openBrowser: false, label: "IPv6" });
  if (f6.dualStack) {
    const u6 = new URL(f6.redirectUri);
    const state6 = new URL(f6.authUrl).searchParams.get("state");
    const r6 = await fetch(`http://[::1]:${u6.port}/oauth-callback?state=${encodeURIComponent(state6)}&code=ipv6`);
    assert.equal(r6.status, 200);
    let st6;
    for (let i = 0; i < 30; i++) {
      st6 = accounts.getOAuthFlow(f6.flowId);
      if (st6.status === "completed") break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(st6.status, "completed");
    assert.equal(st6.account.email, "dual@example.test");
  } else {
    accounts.cancelOAuthFlow(f6.flowId);
  }
});

test("cliLogin selects unified slot when agy login updates both unified and legacy keyring slots", async (t) => {
  const dataDir = tmpDir("mh-agy-bothslots-");
  const primary = "gemini:antigravity-unified";
  const legacy = "gemini:antigravity";
  const slots = new Map([
    [primary, { target: primary, userName: "u", persist: 2, blobBase64: Buffer.from("old-u").toString("base64") }],
    [legacy, { target: legacy, userName: "l", persist: 2, blobBase64: Buffer.from("old-l").toString("base64") }],
  ]);
  let signed = "old@example.test";
  const keyring = {
    async readGenericCredential(target) {
      const hit = slots.get(target);
      return { ok: true, found: !!hit, target, ...hit };
    },
    async writeGenericCredential({ targetName, userName, persist, blobBase64 }) {
      slots.set(targetName, { target: targetName, userName, persist, blobBase64 });
      return { ok: true, target: targetName };
    },
    async deleteGenericCredential(target) {
      return { ok: true, target, deleted: slots.delete(target) };
    },
  };
  const accounts = createAntigravityAccounts({
    dataDir,
    vault: createMemoryVault(),
    keyring,
    runAgy: async (args) => {
      const cmd = args.join(" ");
      if (cmd === "login") {
        signed = "new@example.test";
        slots.set(primary, { target: primary, userName: "u", persist: 2, blobBase64: Buffer.from("new-u").toString("base64") });
        slots.set(legacy, { target: legacy, userName: "l", persist: 2, blobBase64: Buffer.from("new-l").toString("base64") });
        return { stdout: "", stderr: "" };
      }
      if (cmd === "login --status") return { stdout: `Signed in as: ${signed}`, stderr: "" };
      if (cmd === "usage --json") return { stdout: JSON.stringify({ groups: [] }), stderr: "" };
      throw new Error("unexpected " + cmd);
    },
  });
  t.after(async () => {
    await accounts.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const res = await accounts.cliLogin({});
  assert.equal(res.ok, true);
  assert.equal(res.account.email, "new@example.test");
  assert.equal(res.account.cliReady, true);
});

test("commercial opt-in safety switch defaults OFF, enforces 403 on OAuth/RT endpoints, preserves official CLI, persists toggle, and cancels pending OAuth on disable", async (t) => {
  const dataDir = tmpDir("mh-agy-optin-");
  const primary = "gemini:antigravity-unified";
  const blobs = new Map([
    ["cli1@example.test", Buffer.from([1, 2, 3, 4, 1]).toString("base64")],
    ["cli2@example.test", Buffer.from([1, 2, 3, 4, 2]).toString("base64")],
  ]);
  const slots = new Map([
    [primary, { target: primary, userName: "antigravity-unified", persist: 2, blobBase64: blobs.get("cli1@example.test") }],
  ]);
  let nextLogin = "cli2@example.test";
  let oauthHttpCalls = 0;

  const keyring = {
    async readGenericCredential(target) {
      const hit = slots.get(target);
      return { ok: true, found: !!hit, target, ...hit };
    },
    async writeGenericCredential({ targetName, userName, persist, blobBase64 }) {
      slots.set(targetName, { target: targetName, userName, persist, blobBase64 });
      return { ok: true, target: targetName };
    },
    async deleteGenericCredential(target) {
      return { ok: true, target, deleted: slots.delete(target) };
    },
  };

  const accounts = createAntigravityAccounts({
    dataDir: path.join(dataDir, "antigravity-accounts"),
    vault: createMemoryVault(),
    keyring,
    oauthClientSecret: "test-oauth-client-secret",
    openBrowser: () => false,
    httpRequest: async ({ url }) => {
      oauthHttpCalls += 1;
      if (url.includes("oauth2.googleapis.com/token")) {
        return { status: 200, data: { access_token: "acc-1", refresh_token: fakeRt("04_optin_rt_1234567890"), expires_in: 3600 } };
      }
      if (url.includes("userinfo")) return { status: 200, data: { email: "oauth@example.test" } };
      return { status: 200, data: {} };
    },
    runAgy: async (args) => {
      const cmd = args.join(" ");
      if (cmd === "login") {
        slots.set(primary, { target: primary, userName: "antigravity-unified", persist: 2, blobBase64: blobs.get(nextLogin) });
        return { stdout: "", stderr: "" };
      }
      if (cmd === "login --status") {
        const cur = slots.get(primary);
        const em = [...blobs].find(([, b]) => b === cur?.blobBase64)?.[0];
        return { stdout: em ? `Signed in as ${em} (Google OAuth).` : "Not signed in.", stderr: "" };
      }
      if (cmd === "usage --json") {
        return {
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [{ name: "Gemini Models", buckets: [{ id: "g-7d", window: "weekly", remaining_fraction: 0.77 }] }],
              },
            },
          }),
          stderr: "",
        };
      }
      throw new Error("unexpected " + cmd);
    },
  });

  const relay = createRelay({
    dataDir,
    modelSourceVault: createMemoryVault(),
    antigravityAccounts: accounts,
    noModelCalls: true,
    resolveEngines: async () => [],
    harnessScanner: {
      subscribe: () => () => {}, status: () => ({}), peek: () => [],
      scan: async () => [], scanHarnessesAsync: async () => [], close: async () => {},
    },
  });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "../../v05"), port: 0, noModelCalls: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await server.closeRemoteControl?.();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await relay.close({ discardWrites: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const api = async (method, route, body, origin = base) => {
    const res = await fetch(base + route, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(origin ? { Origin: origin } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data = text;
    try { data = text ? JSON.parse(text) : null; } catch (_) {}
    return { status: res.status, data };
  };

  // 1. Default state is OFF
  const settings0 = await api("GET", "/api/settings");
  assert.equal(settings0.status, 200);
  assert.equal(settings0.data.antigravityOAuthExperimentalEnabled, false);

  const list0 = await api("GET", "/api/antigravity/accounts?detect=1");
  assert.equal(list0.status, 200);
  assert.equal(list0.data.oauthExperimentalEnabled, false);

  // 2. All OAuth & RT endpoints return structured 403 while OFF
  for (const [route, payload] of [
    ["/api/antigravity/accounts/oauth/start", { openBrowser: false }],
    ["/api/antigravity/accounts/oauth/flow_fake/complete", { codeOrUrl: "code123" }],
    ["/api/antigravity/accounts/import", { data: [{ email: "x@example.test", refresh_token: fakeRt("04_xxxxxxxxxxxxxxxxxxxx") }] }],
    ["/api/antigravity/accounts/export", { format: "rt" }],
  ]) {
    const blocked = await api("POST", route, payload);
    assert.equal(blocked.status, 403, `${route} must reject with 403 when disabled`);
    assert.equal(blocked.data.code, OAUTH_EXPERIMENTAL_DISABLED_CODE);
    assert.match(blocked.data.error, /默认关闭/);
    assert.match(blocked.data.error, /403/);
  }
  assert.equal(oauthHttpCalls, 0, "no OAuth/v1internal HTTP calls when disabled");

  // 3. Official CLI capture, cli-login, switch, and CLI usage refresh ALL remain fully functional while OFF
  const cap1 = await api("POST", "/api/antigravity/accounts/capture-current", {});
  assert.equal(cap1.status, 200);
  assert.equal(cap1.data.account.email, "cli1@example.test");
  assert.equal(cap1.data.account.cliReady, true);
  assert.equal(cap1.data.account.quota.windows[0].remainingPercent, 77);

  nextLogin = "cli2@example.test";
  const login2 = await api("POST", "/api/antigravity/accounts/cli-login", {});
  assert.equal(login2.status, 200);
  assert.equal(login2.data.account.email, "cli2@example.test");
  assert.equal(login2.data.activeAccountId, login2.data.account.id);

  const sw1 = await api("POST", `/api/antigravity/accounts/${cap1.data.account.id}/switch`, {});
  assert.equal(sw1.status, 200);
  assert.equal(sw1.data.verifiedEmail, "cli1@example.test");

  const ref1 = await api("POST", `/api/antigravity/accounts/${cap1.data.account.id}/refresh`, {});
  assert.equal(ref1.status, 200);
  assert.equal(ref1.data.account.quota.windows[0].remainingPercent, 77);
  assert.equal(oauthHttpCalls, 0, "CLI refresh must not hit Google OAuth/v1internal when opt-in switch is OFF");

  // 4. Cross-origin & invalid-type PATCH /api/settings rejected
  const cross = await api("PATCH", "/api/settings", { antigravityOAuthExperimentalEnabled: true }, "http://evil.example");
  assert.equal(cross.status, 403);
  const badType = await api("PATCH", "/api/settings", { antigravityOAuthExperimentalEnabled: "yes" });
  assert.equal(badType.status, 400);
  assert.equal((await api("GET", "/api/settings")).data.antigravityOAuthExperimentalEnabled, false);

  // 5. Same-origin opt-in enables OAuth/RT and persists to store on disk
  const onRes = await api("PATCH", "/api/settings", { antigravityOAuthExperimentalEnabled: true });
  assert.equal(onRes.status, 200);
  assert.equal(onRes.data.antigravityOAuthExperimentalEnabled, true);
  relay.saveNow();

  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(onDisk.settings.antigravityOAuthExperimentalEnabled, true);

  const listOn = await api("GET", "/api/antigravity/accounts");
  assert.equal(listOn.data.oauthExperimentalEnabled, true);

  const impOk = await api("POST", "/api/antigravity/accounts/import", {
    data: [{ email: "rt@example.test", refresh_token: fakeRt("04_optin_rt_1234567890") }],
    verify: false,
  });
  assert.equal(impOk.status, 200);
  assert.equal(impOk.data.imported, 1);

  const expOk = await api("POST", "/api/antigravity/accounts/export", { format: "rt" });
  assert.equal(expOk.status, 200);
  assert.equal(expOk.data.count, 1);

  // Start a pending OAuth flow, then turn the opt-in switch OFF -> flow must be cancelled immediately!
  const oaStart = await api("POST", "/api/antigravity/accounts/oauth/start", { openBrowser: false });
  assert.equal(oaStart.status, 200);
  assert.equal(oaStart.data.status, "pending");

  const offRes = await api("PATCH", "/api/settings", { antigravityOAuthExperimentalEnabled: false });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.data.antigravityOAuthExperimentalEnabled, false);

  const flowAfterOff = await api("GET", `/api/antigravity/accounts/oauth/${oaStart.data.flowId}`);
  assert.equal(flowAfterOff.status, 200);
  assert.equal(flowAfterOff.data.status, "cancelled");

  const reBlocked = await api("POST", "/api/antigravity/accounts/oauth/start", { openBrowser: false });
  assert.equal(reBlocked.status, 403);
  assert.equal(reBlocked.data.code, OAUTH_EXPERIMENTAL_DISABLED_CODE);

  // 6. Re-enable, flush, close server/relay, and confirm persistence across a real store reload
  const onAgain = await api("PATCH", "/api/settings", { antigravityOAuthExperimentalEnabled: true });
  assert.equal(onAgain.status, 200);
  relay.saveNow();
  await server.closeRemoteControl?.();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await relay.close();
  const reloadedStore = createStore(dataDir);
  try {
    assert.equal(reloadedStore.state.settings.antigravityOAuthExperimentalEnabled, true);
  } finally {
    reloadedStore.close?.();
  }
});

test("runAgyProcess clears timeoutTimer on exit (no race during drain) and preserves split multi-byte UTF-8 chunks", async () => {
  // Child emits a 3-byte Chinese UTF-8 character split across two writes, spawns a detached
  // grandchild holding stdio open, and exits at ~60ms (total boot+exit ~150-250ms on Windows).
  // timeoutMs (700ms) < exit + exitDrainMs (~1050ms): if timeoutTimer were NOT cleared on exit,
  // timeoutTimer would fire during the drain window and wrongly fail with ETIMEDOUT.
  const script = [
    "const { spawn } = require('node:child_process');",
    "const buf = Buffer.from('已登录账号', 'utf8');",
    "process.stdout.write(buf.subarray(0, 2));",
    "setTimeout(() => {",
    "  process.stdout.write(buf.subarray(2));",
    "  const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], { stdio: 'inherit', detached: true, windowsHide: true });",
    "  g.unref();",
    "  process.exit(0);",
    "}, 60);",
  ].join(" ");
  const res = await runAgyProcess({
    cmd: process.execPath,
    args: ["-e", script],
    timeoutMs: 700,
    exitDrainMs: 900,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, "已登录账号");
});

test("startOAuthFlow retries on IPv6 EADDRINUSE and falls back to 127.0.0.1 redirectUri when IPv6 ::1 bind fails", async (t) => {
  const http = require("node:http");
  const origListen = http.Server.prototype.listen;
  let v6Attempts = 0;
  let mode = "eaddrnotavail";
  t.mock.method(http.Server.prototype, "listen", function (...args) {
    const first = args[0];
    if (first && typeof first === "object" && first.host === "::1") {
      v6Attempts += 1;
      if (mode === "eaddrnotavail") {
        queueMicrotask(() => this.emit("error", Object.assign(new Error("EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" })));
        return this;
      }
      if (mode === "eaddrinuse-once" && v6Attempts === 1) {
        queueMicrotask(() => this.emit("error", Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" })));
        return this;
      }
    }
    return origListen.apply(this, args);
  });
  const dataDir = tmpDir("mh-agy-v4fallback-");
  const accounts = createAntigravityAccounts({
    dataDir,
    vault: createMemoryVault(),
    oauthExperimentalEnabled: true,
    oauthClientSecret: "test-oauth-client-secret",
    openBrowser: () => false,
  });
  t.after(async () => {
    await accounts.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. EADDRNOTAVAIL -> no pointless retry, explicit 127.0.0.1 redirectUri
  const flow1 = await accounts.startOAuthFlow({ openBrowser: false });
  assert.equal(v6Attempts, 1);
  assert.equal(flow1.dualStack, false);
  assert.match(flow1.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/oauth-callback$/);
  assert.equal(new URL(flow1.authUrl).searchParams.get("redirect_uri"), flow1.redirectUri);
  accounts.cancelOAuthFlow(flow1.flowId);

  // 2. Transient EADDRINUSE on ::1 -> retries fresh ephemeral port and binds dual-stack localhost
  v6Attempts = 0;
  mode = "eaddrinuse-once";
  const flow2 = await accounts.startOAuthFlow({ openBrowser: false });
  assert.ok(v6Attempts >= 2, `expected IPv6 retry after EADDRINUSE, got ${v6Attempts}`);
  if (flow2.dualStack) {
    assert.match(flow2.redirectUri, /^http:\/\/localhost:\d+\/oauth-callback$/);
  } else {
    assert.match(flow2.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/oauth-callback$/);
  }
  accounts.cancelOAuthFlow(flow2.flowId);
});

test("dual-slot keyring selects unified slot on captureCurrentCliAccount and alreadyActive cliLogin for OAuth-only accounts", async (t) => {
  const dataDir = tmpDir("mh-agy-dualslot-capture-");
  const primary = "gemini:antigravity-unified";
  const legacy = "gemini:antigravity";
  const unifiedBlob = Buffer.from("unified-active-blob").toString("base64");
  const legacyBlob = Buffer.from("legacy-stale-blob").toString("base64");
  const slots = new Map([
    [primary, { target: primary, userName: "antigravity-unified", persist: 2, blobBase64: unifiedBlob }],
    [legacy, { target: legacy, userName: "antigravity", persist: 2, blobBase64: legacyBlob }],
  ]);
  let signed = "first@example.test";
  const keyring = {
    async readGenericCredential(target) {
      const hit = slots.get(target);
      return { ok: true, found: !!hit, target, ...hit };
    },
    async writeGenericCredential({ targetName, userName, persist, blobBase64 }) {
      slots.set(targetName, { target: targetName, userName, persist, blobBase64 });
      return { ok: true, target: targetName };
    },
    async deleteGenericCredential(target) {
      return { ok: true, target, deleted: slots.delete(target) };
    },
  };
  const accounts = createAntigravityAccounts({
    dataDir,
    vault: createMemoryVault(),
    keyring,
    oauthExperimentalEnabled: true,
    runAgy: async (args) => {
      const cmd = args.join(" ");
      if (cmd === "login --status") return { stdout: `Signed in as ${signed} (Google OAuth).`, stderr: "" };
      if (cmd === "usage --json") return { stdout: JSON.stringify({ groups: [] }), stderr: "" };
      throw new Error("unexpected " + cmd);
    },
  });
  t.after(async () => {
    await accounts.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1. captureCurrentCliAccount with both slots present for a brand-new account succeeds via unified slot
  const cap = await accounts.captureCurrentCliAccount({});
  assert.equal(cap.ok, true);
  assert.equal(cap.account.email, "first@example.test");
  assert.equal(cap.account.cliReady, true);

  // 2. alreadyActive cliLogin for an imported OAuth-only account with both slots present succeeds via unified slot
  const imp = await accounts.importAccounts({
    data: [{ email: "oauth2@example.test", refresh_token: fakeRt("04_already_active_12345678") }],
    verify: false,
  });
  const oauthAcc = imp.accounts.find(a => a.email === "oauth2@example.test");
  assert.equal(oauthAcc.cliReady, false);
  signed = "oauth2@example.test";
  const bound = await accounts.cliLogin({ accountId: oauthAcc.id });
  assert.equal(bound.ok, true);
  assert.equal(bound.account.id, oauthAcc.id);
  assert.equal(bound.account.cliReady, true);
});

test("experimental OAuth rejects with clear guidance when ANTIGRAVITY_OAUTH_CLIENT_SECRET is not configured", async (t) => {
  const prevEnv = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
  delete process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
  const dataDir = tmpDir("mh-agy-nosecret-");
  const accounts = createAntigravityAccounts({
    dataDir,
    vault: createMemoryVault(),
    oauthExperimentalEnabled: true,
    openBrowser: () => false,
  });
  t.after(async () => {
    if (prevEnv !== undefined) process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = prevEnv;
    await accounts.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await assert.rejects(
    accounts.startOAuthFlow({ openBrowser: false }),
    (err) => err.statusCode === 400
      && err.code === OAUTH_CLIENT_SECRET_MISSING_CODE
      && err.message.includes("ANTIGRAVITY_OAUTH_CLIENT_SECRET"),
  );
});
