"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const macKeychain = require("../lib/macos-keychain");
const { createModelSources, createProtectedVault } = require("../lib/model-sources");
const { createAntigravityAccounts } = require("../lib/antigravity-accounts");
const { createVoiceAsr } = require("../lib/voice-asr");
const {
  SCUTIL_BIN,
  parseScutilProxyOutput,
  readMacSystemProxyAsync,
  readMacSystemProxySync,
  withSystemProxyEnvAsync,
  withSystemProxyEnvSync,
  describeSystemProxyAsync,
  resetSystemProxyCache,
} = require("../lib/system-proxy");
const { hostRuntime, buildDarwinLaunchPath, discoverLatestNvmBin } = require("../../desktop/packaged-entry.cjs");
const { catalogEntry } = require("../lib/harnesses");
const { npmInstallPrefix, planCliUpdate, latestSpec, updateSupport } = require("../lib/cli-updates");
const { signWindowsBinary } = require("../../tools/build-installer.cjs");

function tempDir(t, prefix = "huixin-parity-") {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), parent);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// Simulates macOS /usr/bin/security generic-password commands in memory (no shell).
function createMockSecurityRunner() {
  const store = new Map();
  const calls = [];
  const execFile = (bin, args, _opts, cb) => {
    calls.push({ bin, args: [...args] });
    assert.equal(bin, macKeychain.SECURITY_BIN);
    const cmd = args[0];
    const flag = (name) => {
      const idx = args.indexOf(name);
      return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
    };
    const service = flag("-s");
    const account = flag("-a");
    if (cmd === "add-generic-password") {
      const w = flag("-w");
      const x = flag("-X");
      const raw = x != null ? Buffer.from(x, "hex") : Buffer.from(w ?? "", "utf8");
      store.set(`${service}\0${account}`, raw);
      return cb(null, "", "");
    }
    const matchKey = () => {
      if (account != null) {
        const exact = `${service}\0${account}`;
        return store.has(exact) ? exact : null;
      }
      for (const key of store.keys()) {
        if (key.startsWith(`${service}\0`)) return key;
      }
      return null;
    };
    if (cmd === "find-generic-password") {
      const key = matchKey();
      if (!key) {
        const err = Object.assign(new Error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain."), { code: 44 });
        return cb(err, "", "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n");
      }
      const buf = store.get(key);
      // Mirror real /usr/bin/security: printable ASCII comes back verbatim, non-ASCII/newlines come back as lowercase hex.
      let printable = true;
      for (const b of buf) {
        if (b < 0x20 || b >= 0x7f) { printable = false; break; }
      }
      const out = printable ? buf.toString("utf8") : buf.toString("hex");
      return cb(null, out + "\n", "");
    }
    if (cmd === "delete-generic-password") {
      const key = matchKey();
      if (!key) {
        const err = Object.assign(new Error("errSecItemNotFound"), { code: 44 });
        return cb(err, "", "The specified item could not be found in the keychain.\n");
      }
      store.delete(key);
      return cb(null, "", "");
    }
    cb(new Error("unexpected security subcommand: " + cmd), "", "");
  };
  return { execFile, store, calls };
}

function createKeychainAdapter(mockRunner) {
  const opts = { platform: "darwin", execFile: mockRunner.execFile };
  return {
    setGenericPassword: (params) => macKeychain.setGenericPassword(params, opts),
    getGenericPassword: (params) => macKeychain.getGenericPassword(params, opts),
    deleteGenericPassword: (params) => macKeychain.deleteGenericPassword(params, opts),
    readGenericCredential: (target) => macKeychain.readGenericCredential(target, opts),
    writeGenericCredential: (params) => macKeychain.writeGenericCredential(params, opts),
    deleteGenericCredential: (target) => macKeychain.deleteGenericCredential(target, opts),
  };
}

test("macos-keychain CRUD handles ASCII, UTF-8/multiline hex blobs, literal hex strings, and errSecItemNotFound", async () => {
  const mock = createMockSecurityRunner();
  const opts = { platform: "darwin", execFile: mock.execFile };

  // Non-darwin fails closed without spawning anything.
  assert.deepEqual(
    await macKeychain.getGenericPassword({ service: "svc", account: "acct" }, { platform: "win32", execFile: mock.execFile }),
    { ok: false, found: false, code: "PLATFORM_UNSUPPORTED" },
  );
  assert.equal(mock.calls.length, 0);

  // Missing entry returns ok:true, found:false.
  const missing = await macKeychain.getGenericPassword({ service: "com.huixin.test", account: "k1" }, opts);
  assert.deepEqual(missing, { ok: true, found: false, service: "com.huixin.test", account: "k1" });

  // Printable ASCII secret roundtrip using -w.
  const asciiSecret = "sk-ant-test-key_1234567890";
  assert.equal((await macKeychain.setGenericPassword({ service: "com.huixin.test", account: "k1", password: asciiSecret }, opts)).ok, true);
  assert.ok(mock.calls.at(-1).args.includes("-w"));
  const readAscii = await macKeychain.getGenericPassword({ service: "com.huixin.test", account: "k1" }, opts);
  assert.equal(readAscii.ok, true);
  assert.equal(readAscii.found, true);
  assert.equal(readAscii.password, asciiSecret);

  // Non-ASCII UTF-8 & multiline blob uses -X hex and decodes cleanly back to exact UTF-8.
  const utf8Secret = "彗心密钥\n第二行-🔑";
  assert.equal((await macKeychain.setGenericPassword({ service: "com.huixin.test", account: "k2", password: utf8Secret }, opts)).ok, true);
  assert.ok(mock.calls.at(-1).args.includes("-X"));
  const readUtf8 = await macKeychain.getGenericPassword({ service: "com.huixin.test", account: "k2" }, opts);
  assert.equal(readUtf8.found, true);
  assert.equal(readUtf8.password, utf8Secret);

  // Explicit 0x hex prefix & literal ASCII hex strings do not collide.
  assert.equal(macKeychain.decodeSecurityPasswordOutput("0x" + Buffer.from("中文密钥", "utf8").toString("hex") + "\n"), "中文密钥");
  assert.equal(macKeychain.decodeSecurityPasswordOutput("deadbeef\n"), "deadbeef");
  assert.equal(macKeychain.decodeSecurityPasswordOutput("61626364\n"), "61626364");

  // Delete removes existing item and returns deleted:false on second delete (errSecItemNotFound).
  const del1 = await macKeychain.deleteGenericPassword({ service: "com.huixin.test", account: "k1" }, opts);
  assert.deepEqual(del1, { ok: true, deleted: true, service: "com.huixin.test", account: "k1" });
  const del2 = await macKeychain.deleteGenericPassword({ service: "com.huixin.test", account: "k1" }, opts);
  assert.deepEqual(del2, { ok: true, deleted: false, service: "com.huixin.test", account: "k1" });
});

test("createProtectedVault on darwin persists AES-256-GCM secrets across restarts via macOS Keychain", async (t) => {
  const dataDir = tempDir(t, "huixin-darwin-vault-");
  const mock = createMockSecurityRunner();
  const keychain = createKeychainAdapter(mock);

  const sourcePayload = {
    name: "Mac Provider",
    kind: "openai-compatible",
    executionTopology: "direct",
    baseUrl: "https://api.example.invalid/v1",
    api: "openai-completions",
    models: [{ id: "gpt-test", name: "GPT Test" }],
  };

  const first = createModelSources({ dataDir, platform: "darwin", keychain });
  const secretA = "synthetic_darwin_key_" + crypto.randomBytes(18).toString("hex");
  const secretB = "synthetic_darwin_second_" + crypto.randomBytes(18).toString("hex");
  const [savedA, savedB] = await Promise.all([
    first.upsert({ ...sourcePayload, name: "Provider A", credential: secretA }),
    first.upsert({ ...sourcePayload, name: "Provider B", credential: secretB }),
  ]);
  assert.equal(savedA.credentialStorage, "protected");
  assert.equal(savedB.credentialStorage, "protected");
  // Exactly one master key should have been generated in Keychain despite concurrent writes.
  assert.equal(mock.store.size, 1);

  const vaultFileA = path.join(dataDir, "credentials", savedA.id + ".vault");
  const diskA = fs.readFileSync(vaultFileA, "utf8");
  assert.equal(diskA.includes(secretA), false);
  assert.equal(diskA.includes(Buffer.from(secretA).toString("base64")), false);
  assert.equal(JSON.parse(diskA).protection, "macos-keychain-aes-256-gcm");
  await first.close();

  // Simulate full app restart with fresh manager reading from disk + same Keychain.
  const restarted = createModelSources({ dataDir, platform: "darwin", keychain });
  assert.equal((await restarted.resolve(savedA.id)).apiKey, secretA);
  assert.equal((await restarted.resolve(savedB.id)).apiKey, secretB);

  // Transplanting ciphertext from source A to source B must fail AAD authentication.
  fs.copyFileSync(vaultFileA, path.join(dataDir, "credentials", savedB.id + ".vault"));
  await assert.rejects(restarted.resolve(savedB.id), (err) => {
    assert.equal(err.message, "protected_store_unavailable");
    assert.equal(err.statusCode, 503);
    assert.deepEqual(err.credentialFailure, { operation: "unprotect", reason: "transform_failed" });
    return true;
  });
  await restarted.close();
});

test("antigravity-accounts and voice-asr persist protected credentials on darwin", async (t) => {
  const agDir = tempDir(t, "huixin-darwin-ag-");
  const mock = createMockSecurityRunner();
  const keychain = createKeychainAdapter(mock);

  // Antigravity accounts vault on darwin uses protected storage instead of ephemeral memory vault.
  const accounts = createAntigravityAccounts({ dataDir: agDir, platform: "darwin", keychain, oauthExperimentalEnabled: true });
  const listed = await accounts.listAccounts({ detectCli: false });
  assert.equal(listed.storage, "protected");
  const rt = ["1/", "/", "0darwinTestRefreshToken_abcdefghijklmnop"].join("");
  const imported = await accounts.importAccounts({ items: [{ email: "mac@example.com", refreshToken: rt }] });
  assert.equal(imported.imported, 1);
  const accId = imported.accounts[0].id;
  const agVaultFile = path.join(agDir, "credentials", accId + ".vault");
  assert.equal(fs.existsSync(agVaultFile), true);
  assert.equal(fs.readFileSync(agVaultFile, "utf8").includes(rt), false);
  // Restart Antigravity accounts manager and verify refresh token decrypts cleanly via macOS Keychain.
  const restartedAccounts = createAntigravityAccounts({ dataDir: agDir, platform: "darwin", keychain, oauthExperimentalEnabled: true });
  const exported = await restartedAccounts.exportAccounts();
  assert.equal(exported.accounts.length, 1);
  assert.equal(exported.accounts[0].refresh_token, rt);

  // Voice ASR cloud API key persists on darwin through macos-keychain drop-in adapter.
  const voiceDir = tempDir(t, "huixin-darwin-voice-");
  const localStub = {
    status: () => ({ installed: false, running: false, installJob: null }),
    async stop() {},
    async close() {},
  };
  const captured = [];
  const providerStub = {
    async test(params) { captured.push(params); return { ok: true, latencyMs: 5 }; },
    async transcribe(params) { captured.push(params); return { ok: true, text: "ok" }; },
  };
  const apiKey = "sk-voice-darwin-" + crypto.randomBytes(10).toString("hex");
  const voice1 = createVoiceAsr({ dataDir: voiceDir, platform: "darwin", keyring: keychain, local: localStub, provider: providerStub });
  const snap = await voice1.saveConfig({
    provider: "openai-compat",
    openai: { preset: "custom", baseUrl: "https://asr.example.invalid/v1", model: "whisper-1", apiKey },
  });
  assert.equal(snap.config.openai.hasApiKey, true);
  await voice1.close();

  // Restart voice service and verify key loads from macOS Keychain.
  const voice2 = createVoiceAsr({ dataDir: voiceDir, platform: "darwin", keyring: keychain, local: localStub, provider: providerStub });
  const res = await voice2.test();
  assert.equal(res.ok, true);
  assert.equal(captured.at(-1).apiKey, apiKey);
  await voice2.close();
});

test("parseScutilProxyOutput and macOS system proxy readers handle HTTP, HTTPS, SOCKS, IPv6, ExceptionsList, and disabled state", async () => {
  resetSystemProxyCache();
  const sample = [
    "<dictionary> {",
    "  ExceptionsList : <array> {",
    "    0 : 127.0.0.1",
    "    1 : localhost",
    "    2 : *.local",
    "    3 : 169.254/16",
    "    4 : 192.168.*",
    "    5 : 10/8",
    "  }",
    "  FTPPassive : 1",
    "  HTTPEnable : 1",
    "  HTTPPort : 7890",
    "  HTTPProxy : 127.0.0.1",
    "  HTTPSEnable : 1",
    "  HTTPSPort : 7891",
    "  HTTPSProxy : 127.0.0.1",
    "  SOCKSEnable : 1",
    "  SOCKSPort : 7892",
    "  SOCKSProxy : 127.0.0.1",
    "}",
  ].join("\n");

  const parsed = parseScutilProxyOutput(sample);
  assert.deepEqual(parsed, {
    httpProxy: "http://127.0.0.1:7890",
    httpsProxy: "http://127.0.0.1:7891",
    allProxy: null,
    noProxy: "localhost,127.0.0.1,::1,.local,169.254.0.0/16,192.168.0.0/16,10.0.0.0/8",
  });

  const socksOnly = parseScutilProxyOutput([
    "<dictionary> {",
    "  HTTPEnable : 0",
    "  HTTPSEnable : 0",
    "  SOCKSEnable : 1",
    "  SOCKSProxy : ::1",
    "  SOCKSPort : 1080",
    "}",
  ].join("\n"));
  assert.deepEqual(socksOnly, {
    httpProxy: null,
    httpsProxy: null,
    allProxy: "socks5://[::1]:1080",
    noProxy: "localhost,127.0.0.1,::1",
  });

  assert.equal(parseScutilProxyOutput("<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  SOCKSEnable : 0\n}\n"), null);

  let asyncCalls = 0;
  const fakeExecFile = (bin, args, _opts, cb) => {
    asyncCalls += 1;
    assert.equal(bin, SCUTIL_BIN);
    assert.deepEqual(args, ["--proxy"]);
    cb(null, sample);
  };
  const asyncProxy = await readMacSystemProxyAsync({ platform: "darwin", execFile: fakeExecFile, force: true });
  assert.equal(asyncCalls, 1);
  assert.equal(asyncProxy.httpProxy, "http://127.0.0.1:7890");

  const mergedAsync = await withSystemProxyEnvAsync({ PATH: "/usr/bin" }, { platform: "darwin", execFile: fakeExecFile });
  assert.equal(mergedAsync.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(mergedAsync.HTTPS_PROXY, "http://127.0.0.1:7891");
  assert.ok(mergedAsync.NO_PROXY.includes("169.254.0.0/16"));

  const described = await describeSystemProxyAsync({}, { platform: "darwin", execFile: fakeExecFile, force: true });
  assert.equal(described.enabled, true);
  assert.equal(described.source, "macos");
  assert.equal(described.httpProxy, "http://127.0.0.1:7890");
  assert.equal(described.httpsProxy, "http://127.0.0.1:7891");

  const syncEnv = withSystemProxyEnvSync({}, {
    platform: "darwin",
    force: true,
    execFileSync: (bin, args) => {
      assert.equal(bin, SCUTIL_BIN);
      assert.deepEqual(args, ["--proxy"]);
      return sample;
    },
  });
  assert.equal(syncEnv.HTTPS_PROXY, "http://127.0.0.1:7891");
  assert.equal(readMacSystemProxySync({ platform: "win32" }), null);
  resetSystemProxyCache();
});

test("packaged-entry builds enriched deduplicated macOS GUI PATH including latest nvm node version", () => {
  const appRoot = "/Applications/Huixin.app/Contents/Resources/app";
  const fakeReaddir = (dir) => {
    if (dir === "/Users/alice/.nvm/versions/node") {
      return ["v18.20.4", "v22.14.0", "v20.11.1", "invalid-dir"];
    }
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  const fakeStat = (dir) => {
    if (dir === "/Users/alice/.nvm/versions/node/v22.14.0/bin") return { isDirectory: () => true };
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };

  assert.equal(
    discoverLatestNvmBin("/Users/alice", { readdirSync: fakeReaddir, statSync: fakeStat }),
    "/Users/alice/.nvm/versions/node/v22.14.0/bin",
  );
  // Missing nvm directory never throws.
  assert.equal(
    discoverLatestNvmBin("/Users/missing", { readdirSync: fakeReaddir, statSync: fakeStat }),
    null,
  );

  const builtPath = buildDarwinLaunchPath(
    appRoot,
    { PATH: "/custom/bin:/usr/bin:.:/custom/bin::", HOME: "/Users/alice" },
    { readdirSync: fakeReaddir, statSync: fakeStat },
  );
  const dirs = builtPath.split(":");
  assert.deepEqual(dirs.slice(0, 2), ["/custom/bin", "/usr/bin"]);
  assert.equal(new Set(dirs).size, dirs.length);
  assert.ok(dirs.every((d) => d.startsWith("/") && !d.includes(":")));
  for (const expected of [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/Users/alice/.local/bin",
    "/Users/alice/.npm-global/bin",
    "/Users/alice/.volta/bin",
    "/Users/alice/.fnm/current/bin",
    "/Users/alice/.nvm/versions/node/v22.14.0/bin",
    "/Users/alice/.bun/bin",
    "/Users/alice/.cargo/bin",
    "/Users/alice/Library/pnpm",
    appRoot + "/runtime",
  ]) {
    assert.ok(dirs.includes(expected), "missing expected darwin PATH entry: " + expected);
  }

  const runtime = hostRuntime(appRoot, "darwin", { PATH: "/usr/bin", HOME: "/Users/alice", NODE_OPTIONS: "--inspect" }, {
    readdirSync: fakeReaddir,
    statSync: fakeStat,
  });
  assert.equal(runtime.execPath, appRoot + "/runtime/node");
  assert.equal(runtime.env.NODE_OPTIONS, undefined);
  assert.ok(runtime.env.PATH.includes("/Users/alice/.nvm/versions/node/v22.14.0/bin"));
});

test("cli-updates supports macOS POSIX npm installs, blocks PowerShell ps1 fallback on darwin, and resolves darwin antigravity manifests", () => {
  const codex = catalogEntry("codex");
  const claude = catalogEntry("claude");
  const agy = catalogEntry("antigravity");

  // Symlinked Homebrew npm global install
  const brewOpts = {
    platform: "darwin",
    realpathSync: (p) => p === "/opt/homebrew/bin/codex"
      ? "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js"
      : p,
    existsSync: () => false,
  };
  assert.equal(npmInstallPrefix(codex, { found: true, command: "/opt/homebrew/bin/codex" }, brewOpts), "/opt/homebrew");
  const brewPlan = planCliUpdate(codex, { found: true, command: "/opt/homebrew/bin/codex" }, brewOpts);
  assert.equal(brewPlan.command, "npm");
  assert.equal(brewPlan.prefix, "/opt/homebrew");
  assert.deepEqual(brewPlan.args, ["install", "-g", "@openai/codex@latest", "--prefix=/opt/homebrew", "--registry=https://registry.npmjs.org"]);
  assert.equal(updateSupport(codex, { found: true, command: "/opt/homebrew/bin/codex", versionText: "0.20.0" }, brewOpts).supported, true);

  // Non-symlink wrapper under ~/.npm-global/bin with matching lib/node_modules/<pkg>/package.json
  const nvmOpts = {
    platform: "darwin",
    realpathSync: (p) => p,
    existsSync: (p) => p === "/Users/alice/.nvm/versions/node/v22.14.0/lib/node_modules/@openai/codex/package.json",
  };
  assert.equal(
    npmInstallPrefix(codex, { found: true, command: "/Users/alice/.nvm/versions/node/v22.14.0/bin/codex" }, nvmOpts),
    "/Users/alice/.nvm/versions/node/v22.14.0",
  );

  // Unverified / native Homebrew Cellar binary is safely refused.
  const nativeCellarOpts = {
    platform: "darwin",
    realpathSync: () => "/opt/homebrew/Cellar/codex/1.0.0/bin/codex",
    existsSync: () => false,
  };
  assert.equal(npmInstallPrefix(codex, { found: true, command: "/opt/homebrew/bin/codex" }, nativeCellarOpts), null);
  assert.equal(planCliUpdate(codex, { found: true, command: "/opt/homebrew/bin/codex" }, nativeCellarOpts).statusCode, 400);

  // Self-updating CLIs (claude, antigravity) use native `update` on darwin.
  assert.deepEqual(planCliUpdate(claude, { found: true, command: "/Users/alice/.local/bin/claude" }, { platform: "darwin" }), {
    command: "/Users/alice/.local/bin/claude",
    args: ["update"],
  });

  // A ps1-only CLI must never plan powershell.exe on darwin.
  const ps1Only = { id: "ps1-tool", bins: ["tool"], install: { kind: "ps1", url: "https://example.invalid/install.ps1" } };
  const ps1MacPlan = planCliUpdate(ps1Only, { found: true, command: "/usr/local/bin/tool" }, { platform: "darwin" });
  assert.equal(ps1MacPlan.statusCode, 400);
  assert.equal(ps1MacPlan.command, undefined);

  // Antigravity latest manifest resolves darwin_arm64 / darwin_amd64 on macOS.
  assert.match(
    latestSpec(agy, { found: true, versionText: "1.0.0" }, { platform: "darwin", arch: "arm64" }).url,
    /\/manifests\/darwin_arm64\.json$/,
  );
  assert.match(
    latestSpec(agy, { found: true, versionText: "1.0.0" }, { platform: "darwin", arch: "x64" }).url,
    /\/manifests\/darwin_amd64\.json$/,
  );
});

test("Windows installer supports safe in-place upgrade, scheduled-task cleanup on uninstall, and optional Authenticode signing", () => {
  const nsi = fs.readFileSync(path.resolve(__dirname, "../../tools/huixin-installer.nsi"), "utf8");
  assert.match(nsi, /Var IS_UPGRADE/);
  assert.match(nsi, /!include "install-preflight\.nsh"/);
  assert.match(nsi, /SetOverwrite on/);
  assert.match(nsi, /Function un\.CleanupScheduledTasks/);
  assert.match(nsi, /\\Huixin-Schedules/);
  assert.match(nsi, /Call un\.CleanupScheduledTasks/);
  assert.doesNotMatch(nsi, /RMDir\s+\/r\b|taskkill|HKLM/i);

  // Optional Windows signing helper is a safe no-op when unconfigured, and invokes signtool when configured.
  const signedCalls = [];
  assert.equal(signWindowsBinary("C:\\tmp\\Huixin-Setup.exe", {}, () => signedCalls.push("unexpected")), false);
  assert.equal(signedCalls.length, 0);
  assert.equal(
    signWindowsBinary(
      "C:\\tmp\\Huixin-Setup.exe",
      { HUIXIN_WIN_SIGN_CERT: "C:\\certs\\huixin.pfx", HUIXIN_WIN_SIGN_TOOL: "signtool.exe" },
      (tool, args) => signedCalls.push({ tool, args }),
    ),
    true,
  );
  assert.equal(signedCalls.length, 1);
  assert.equal(signedCalls[0].tool, "signtool.exe");
  assert.ok(signedCalls[0].args.includes("SHA256"));
  assert.ok(signedCalls[0].args.includes("C:\\tmp\\Huixin-Setup.exe"));
});
