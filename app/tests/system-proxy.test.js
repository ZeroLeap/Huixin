"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  parseWindowsProxyOutput,
  parseWindowsProxyOverride,
  mergeSystemProxyEnv,
  proxyEnvFingerprint,
  resolveSystemProxyFingerprintAsync,
  redactProxyUrl,
  describeSystemProxyAsync,
  readWindowsSystemProxyAsync,
  readWindowsSystemProxySync,
  withSystemProxyEnvAsync,
  withSystemProxyEnvSync,
  resetWindowsSystemProxyCache,
} = require("../lib/system-proxy");
const { classifyError } = require("../lib/errors");

test("parseWindowsProxyOutput parses single host:port Windows proxy and overrides", () => {
  const sample = [
    "",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
    "    ProxyEnable    REG_DWORD    0x1",
    "    ProxyServer    REG_SZ    127.0.0.1:7890",
    "    ProxyOverride    REG_SZ    *zhihu.com;localhost;*.local;127.*;10.*;172.16.*;192.168.*;<local>",
  ].join("\r\n");

  const parsed = parseWindowsProxyOutput(sample);
  assert.deepEqual(parsed, {
    httpProxy: "http://127.0.0.1:7890",
    httpsProxy: "http://127.0.0.1:7890",
    allProxy: null,
    noProxy: "localhost,127.0.0.1,::1,.zhihu.com,.local,127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
  });
});

test("parseWindowsProxyOutput supports per-protocol mappings and disabled proxy", () => {
  const perProto = [
    "ProxyEnable    REG_DWORD    0x1",
    "ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080",
  ].join("\r\n");
  const parsed = parseWindowsProxyOutput(perProto);
  assert.equal(parsed.httpProxy, "http://127.0.0.1:8080");
  assert.equal(parsed.httpsProxy, "http://127.0.0.1:8443");
  assert.equal(parsed.allProxy, null);
  assert.equal(parsed.noProxy, "localhost,127.0.0.1,::1");

  const socksOnly = [
    "ProxyEnable    REG_DWORD    0x1",
    "ProxyServer    REG_SZ    socks=127.0.0.1:7891",
  ].join("\r\n");
  const parsedSocks = parseWindowsProxyOutput(socksOnly);
  assert.equal(parsedSocks.httpProxy, null);
  assert.equal(parsedSocks.httpsProxy, null);
  assert.equal(parsedSocks.allProxy, "socks5://127.0.0.1:7891");

  const disabled = [
    "ProxyEnable    REG_DWORD    0x0",
    "ProxyServer    REG_SZ    127.0.0.1:7890",
  ].join("\r\n");
  assert.equal(parseWindowsProxyOutput(disabled), null);
});

test("parseWindowsProxyOverride always preserves loopback bypass and converts Windows wildcards", () => {
  const noProxy = parseWindowsProxyOverride("100ime-iat-api.xfyun.cn;*jd.com;127.*;<local>");
  const items = noProxy.split(",");
  assert.ok(items.includes("localhost"));
  assert.ok(items.includes("127.0.0.1"));
  assert.ok(items.includes("::1"));
  assert.ok(items.includes("100ime-iat-api.xfyun.cn"));
  assert.ok(items.includes(".jd.com"));
  assert.ok(items.includes("127.0.0.0/8"));
  assert.ok(!items.includes("<local>"));
});

test("mergeSystemProxyEnv respects explicit proxy vars and disable flag", () => {
  const proxyInfo = {
    httpProxy: "http://127.0.0.1:7890",
    httpsProxy: "http://127.0.0.1:7890",
    allProxy: null,
    noProxy: "localhost,127.0.0.1,::1,.local",
  };

  const merged = mergeSystemProxyEnv({ PATH: "C:\\Windows", no_proxy: "internal.corp" }, proxyInfo);
  assert.equal(merged.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(merged.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(merged.NO_PROXY, undefined);
  assert.equal(merged.no_proxy, "internal.corp,localhost,127.0.0.1,::1,.local");

  const explicit = mergeSystemProxyEnv({ https_proxy: "http://127.0.0.1:9999" }, proxyInfo);
  assert.equal(explicit.https_proxy, "http://127.0.0.1:9999");
  assert.equal(explicit.HTTP_PROXY, undefined);
  assert.equal(explicit.HTTPS_PROXY, undefined);

  const disabled = mergeSystemProxyEnv({ MH_DISABLE_SYSTEM_PROXY: "1" }, proxyInfo);
  assert.equal(disabled.HTTP_PROXY, undefined);
  assert.equal(disabled.HTTPS_PROXY, undefined);
});

test("both proxy opt-outs bypass registry, merge, and diagnostics, including mixed-case and conflicting values", async () => {
  let calls = 0;
  const opts = {
    platform: "win32",
    force: true,
    execFile: (_, __, ___, cb) => { calls++; cb(null, ""); },
    execFileSync: () => { calls++; return ""; },
  };
  for (const env of [
    { HUIXIN_DISABLE_SYSTEM_PROXY: "1" },
    { huixin_disable_system_proxy: " 1 ", MH_DISABLE_SYSTEM_PROXY: "0" },
    { HUIXIN_DISABLE_SYSTEM_PROXY: "0", mh_disable_system_proxy: "1" },
    { MH_DISABLE_SYSTEM_PROXY: "1" },
  ]) {
    assert.deepEqual(mergeSystemProxyEnv(env, { httpProxy: "http://localhost:7800" }), env);
    assert.deepEqual(withSystemProxyEnvSync(env, opts), env);
    assert.deepEqual(await withSystemProxyEnvAsync(env, opts), env);
    assert.equal(await resolveSystemProxyFingerprintAsync(env, opts), "disabled");
    assert.equal((await describeSystemProxyAsync(env, opts)).disabledByEnv, true);
  }
  assert.equal(calls, 0);
  assert.equal(proxyEnvFingerprint({ HUIXIN_DISABLE_SYSTEM_PROXY: "0" }), "direct");
});

test("readWindowsSystemProxyAsync caches results and deduplicates concurrent reads", async () => {
  resetWindowsSystemProxyCache();
  let calls = 0;
  let now = 1000;
  const fakeExecFile = (_cmd, _args, _opts, cb) => {
    calls += 1;
    setTimeout(() => cb(null, "ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:7890\r\n"), 5);
  };
  const [a, b] = await Promise.all([
    readWindowsSystemProxyAsync({ platform: "win32", execFile: fakeExecFile, now: () => now, ttlMs: 5000 }),
    readWindowsSystemProxyAsync({ platform: "win32", execFile: fakeExecFile, now: () => now, ttlMs: 5000 }),
  ]);
  assert.equal(calls, 1);
  assert.equal(a.httpsProxy, "http://127.0.0.1:7890");
  assert.equal(b.httpsProxy, "http://127.0.0.1:7890");

  now += 2000;
  const cached = await withSystemProxyEnvAsync({}, { platform: "win32", execFile: fakeExecFile, now: () => now, ttlMs: 5000 });
  assert.equal(calls, 1);
  assert.equal(cached.HTTPS_PROXY, "http://127.0.0.1:7890");

  now += 6000;
  await readWindowsSystemProxyAsync({ platform: "win32", execFile: fakeExecFile, now: () => now, ttlMs: 5000 });
  assert.equal(calls, 2);
  resetWindowsSystemProxyCache();
});

test("classifyError classifies Authentication required and sign-in failures as AUTH", () => {
  for (const msg of [
    "Authentication required",
    "UNAUTHENTICATED: session expired",
    "Error: Please sign in to view available models.",
    "User is not logged in",
  ]) {
    const info = classifyError(new Error(msg));
    assert.equal(info.code, "AUTH", `expected AUTH for: ${msg}`);
  }
});

test("readWindowsSystemProxyAsync retries transient reg.exe error and keeps lastGood without poisoning cache", async () => {
  resetWindowsSystemProxyCache();
  let now = 1000;
  let calls = 0;
  let mode = "ok";
  const fakeExecFile = (_cmd, _args, _opts, cb) => {
    calls += 1;
    if (mode === "ok") {
      return cb(null, "ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:7890\r\n");
    }
    if (mode === "flaky") {
      if (calls % 2 === 0) return cb(new Error("ETIMEDOUT"));
      return cb(null, "ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:7890\r\n");
    }
    if (mode === "fail") {
      return cb(new Error("ETIMEDOUT"));
    }
    if (mode === "disabled") {
      return cb(null, "ProxyEnable REG_DWORD 0x0\r\nProxyServer REG_SZ 127.0.0.1:7890\r\n");
    }
  };

  // Initial successful read populates cache and lastGood
  const first = await readWindowsSystemProxyAsync({ platform: "win32", execFile: fakeExecFile, now: () => now, ttlMs: 5000 });
  assert.equal(first.httpsProxy, "http://127.0.0.1:7890");
  assert.equal(calls, 1);

  // After TTL expires, transient error retries once and recovers
  now += 6000;
  mode = "flaky";
  const recovered = await readWindowsSystemProxyAsync({ platform: "win32", execFile: fakeExecFile, now: () => now, ttlMs: 5000 });
  assert.equal(recovered.httpsProxy, "http://127.0.0.1:7890");
  assert.equal(calls, 3);

  // Persistent reg.exe timeout falls back to lastGood and does NOT cache null
  now += 6000;
  mode = "fail";
  const fallback = await readWindowsSystemProxyAsync({ platform: "win32", execFile: fakeExecFile, now: () => now, ttlMs: 5000 });
  assert.equal(fallback.httpsProxy, "http://127.0.0.1:7890");
  assert.equal(calls, 5);

  // Sync query failure also preserves lastGood
  const syncFallback = readWindowsSystemProxySync({
    platform: "win32",
    execFileSync: () => { throw new Error("ETIMEDOUT"); },
    now: () => now,
    ttlMs: 5000,
  });
  assert.equal(syncFallback.httpsProxy, "http://127.0.0.1:7890");

  // Genuine ProxyEnable=0x0 clears lastGood immediately
  mode = "disabled";
  const disabled = await readWindowsSystemProxyAsync({ platform: "win32", execFile: fakeExecFile, now: () => now, ttlMs: 5000 });
  assert.equal(disabled, null);
  now += 6000;
  mode = "fail";
  const afterDisabledFail = await readWindowsSystemProxyAsync({ platform: "win32", execFile: fakeExecFile, now: () => now, ttlMs: 5000 });
  assert.equal(afterDisabledFail, null);
  resetWindowsSystemProxyCache();
});

test("proxyEnvFingerprint and resolveSystemProxyFingerprintAsync distinguish direct vs proxied env", async () => {
  resetWindowsSystemProxyCache();
  assert.equal(proxyEnvFingerprint({}), "direct");
  assert.equal(proxyEnvFingerprint({ MH_DISABLE_SYSTEM_PROXY: "1", HTTPS_PROXY: "http://127.0.0.1:7890" }), "disabled");
  const fpA = proxyEnvFingerprint({ HTTP_PROXY: "http://127.0.0.1:7890", HTTPS_PROXY: "http://127.0.0.1:7890" });
  const fpB = proxyEnvFingerprint({ HTTP_PROXY: "http://127.0.0.1:7891", HTTPS_PROXY: "http://127.0.0.1:7891" });
  assert.notEqual(fpA, "direct");
  assert.notEqual(fpA, fpB);

  const fpDirect = await resolveSystemProxyFingerprintAsync({}, {
    platform: "win32",
    execFile: (_c, _a, _o, cb) => cb(null, "ProxyEnable REG_DWORD 0x0\r\n"),
    force: true,
  });
  assert.equal(fpDirect, "direct");
  const fpProxied = await resolveSystemProxyFingerprintAsync({}, {
    platform: "win32",
    execFile: (_c, _a, _o, cb) => cb(null, "ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:7890\r\n"),
    force: true,
  });
  assert.notEqual(fpProxied, "direct");
  resetWindowsSystemProxyCache();
});

test("classifyError gives proxy/retry guidance when session/resume times out", () => {
  const info = classifyError(new Error("无法接续原生会话 4bed2fcf：session/resume timed out after 90000ms"));
  assert.equal(info.code, "RESUME_FAILED");
  assert.match(info.action, /代理|续办/);
});

test("redactProxyUrl strips credentials, path, and query strings from proxy URLs", () => {
  assert.equal(redactProxyUrl("http://alice:super-secret@127.0.0.1:7890/api?token=xyz#frag"), "http://127.0.0.1:7890");
  assert.equal(redactProxyUrl("socks5://user:pass@proxy.local:1080"), "socks5://proxy.local:1080");
  assert.equal(redactProxyUrl("127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(redactProxyUrl("bad\nurl"), null);
  assert.equal(redactProxyUrl(""), null);
});

test("describeSystemProxyAsync reports redacted proxy status for disabled, env, windows, and direct modes", async () => {
  resetWindowsSystemProxyCache();
  const disabled = await describeSystemProxyAsync({
    MH_DISABLE_SYSTEM_PROXY: "1",
    HTTPS_PROXY: "http://secret:pw@127.0.0.1:7890",
  });
  assert.deepEqual(disabled, {
    enabled: false,
    source: "disabled",
    disabledByEnv: true,
    httpProxy: null,
    httpsProxy: null,
    allProxy: null,
    noProxyCount: 0,
  });

  const fromEnv = await describeSystemProxyAsync({
    HTTP_PROXY: "http://alice:secret@127.0.0.1:7890",
    HTTPS_PROXY: "http://bob:topsecret@127.0.0.1:7891/path?k=v",
    NO_PROXY: "localhost,127.0.0.1,.internal",
  });
  assert.deepEqual(fromEnv, {
    enabled: true,
    source: "env",
    disabledByEnv: false,
    httpProxy: "http://127.0.0.1:7890",
    httpsProxy: "http://127.0.0.1:7891",
    allProxy: null,
    noProxyCount: 3,
  });
  assert.equal(JSON.stringify(fromEnv).includes("secret"), false);

  const fromWin = await describeSystemProxyAsync({}, {
    platform: "win32",
    force: true,
    execFile: (_c, _a, _o, cb) => cb(null, [
      "ProxyEnable REG_DWORD 0x1",
      "ProxyServer REG_SZ 127.0.0.1:7890",
      "ProxyOverride REG_SZ localhost;*.local;<local>",
    ].join("\r\n")),
  });
  assert.deepEqual(fromWin, {
    enabled: true,
    source: "windows",
    disabledByEnv: false,
    httpProxy: "http://127.0.0.1:7890",
    httpsProxy: "http://127.0.0.1:7890",
    allProxy: null,
    noProxyCount: 4,
  });

  const direct = await describeSystemProxyAsync({}, {
    platform: "win32",
    force: true,
    execFile: (_c, _a, _o, cb) => cb(null, "ProxyEnable REG_DWORD 0x0\r\n"),
  });
  assert.deepEqual(direct, {
    enabled: false,
    source: "direct",
    disabledByEnv: false,
    httpProxy: null,
    httpsProxy: null,
    allProxy: null,
    noProxyCount: 0,
  });
  resetWindowsSystemProxyCache();
});
