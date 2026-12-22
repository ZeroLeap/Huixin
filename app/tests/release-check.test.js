"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { normalizeSettings } = require("../lib/store");
const {
  parseSemver,
  compareSemver,
  sanitizeReleaseUrl,
  pickPlatformAssets,
  extractSummaryLines,
  createReleaseChecker,
} = require("../lib/release-check");

function httpJson(port, method, route, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path: route,
      headers: {
        ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("compareSemver classifies major, minor, patch, equal, older and prerelease versions", () => {
  assert.deepEqual(compareSemver("0.5.2", "v0.6.0"), { valid: true, cmp: -1, hasUpdate: true, updateKind: "minor" });
  assert.deepEqual(compareSemver("v0.5.2", "1.0.0"), { valid: true, cmp: -1, hasUpdate: true, updateKind: "major" });
  assert.deepEqual(compareSemver("0.5.2", "v0.5.3"), { valid: true, cmp: -1, hasUpdate: true, updateKind: "patch" });
  assert.deepEqual(compareSemver("0.5.2", "v0.5.2"), { valid: true, cmp: 0, hasUpdate: false, updateKind: null });
  assert.deepEqual(compareSemver("0.6.0", "v0.5.9"), { valid: true, cmp: 1, hasUpdate: false, updateKind: null });
  assert.deepEqual(compareSemver("0.6.0-beta.1", "v0.6.0"), { valid: true, cmp: -1, hasUpdate: true, updateKind: "patch" });
  assert.equal(compareSemver("not-a-ver", "v0.6.0").valid, false);
  assert.equal(parseSemver("v1.2.3").version, "1.2.3");
});

test("sanitizeReleaseUrl and pickPlatformAssets match Win/macOS installers and reject untrusted hosts", () => {
  assert.equal(
    sanitizeReleaseUrl("https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-Setup-x64.exe"),
    "https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-Setup-x64.exe"
  );
  for (const bad of [
    "http://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/a.exe",
    "https://evil.example/ZeroLeap/Huixin/releases/download/v0.6.0/a.exe",
    "https://github.com/OtherOrg/Huixin/releases/download/v0.6.0/a.exe",
    "https://" + "u" + ":" + "p@github.com/ZeroLeap/Huixin/releases/download/v0.6.0/a.exe",
    "javascript:alert(1)",
  ]) {
    assert.equal(sanitizeReleaseUrl(bad), null, `Must reject ${bad}`);
  }

  const rawAssets = [
    { name: "Huixin-0.6.0-Setup-x64.exe", browser_download_url: "https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-Setup-x64.exe", size: 120000000 },
    { name: "Huixin-0.6.0-win-x64.zip", browser_download_url: "https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-win-x64.zip", size: 135000000 },
    { name: "Huixin-0.6.0-mac-arm64.dmg", browser_download_url: "https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-mac-arm64.dmg", size: 140000000 },
    { name: "Huixin-0.6.0-mac-arm64.zip", browser_download_url: "https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-mac-arm64.zip", size: 138000000 },
    { name: "Huixin-0.6.0-mac-x64.zip", browser_download_url: "https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-mac-x64.zip", size: 142000000 },
    { name: "Huixin-0.6.0-Setup-x64.exe", browser_download_url: "https://spoofed.invalid/ZeroLeap/Huixin/bad.exe", size: 999 },
  ];

  const win = pickPlatformAssets(rawAssets, { platform: "win32", arch: "x64" });
  assert.equal(win.recommendedAsset.name, "Huixin-0.6.0-Setup-x64.exe");
  assert.equal(win.alternateAsset.name, "Huixin-0.6.0-win-x64.zip");
  assert.equal(win.assets.length, 5, "spoofed host asset must be stripped");

  const macArm = pickPlatformAssets(rawAssets, { platform: "darwin", arch: "arm64" });
  assert.equal(macArm.recommendedAsset.name, "Huixin-0.6.0-mac-arm64.dmg");
  assert.equal(macArm.alternateAsset.name, "Huixin-0.6.0-mac-arm64.zip");

  const macX64 = pickPlatformAssets(rawAssets, { platform: "darwin", arch: "x64" });
  assert.equal(macX64.recommendedAsset.name, "Huixin-0.6.0-mac-x64.zip");
  assert.equal(macX64.alternateAsset, null);
});

test("extractSummaryLines strips markdown noise and caps at 6 crisp highlights", () => {
  const body = [
    "## What's New in v0.6.0",
    "- **新增** [GitHub Releases](https://github.com/ZeroLeap/Huixin) 自动更新提醒",
    "- 修复 `360` 杀软拦截 NSIS 安装器临时目录的问题",
    "- 新增 Windows 免安装绿色包 `Huixin-0.6.0-win-x64.zip`",
    "```sh",
    "npm run build:windows",
    "```",
    "- 优化跨会话 `@ref:` 胶囊样式",
    "- 提升启动速度与内存回收效率",
    "- 完善 macOS Keychain 持久化",
    "- 第七条应被截断不显示",
  ].join("\n");
  const lines = extractSummaryLines(body, 6);
  assert.equal(lines.length, 6);
  assert.equal(lines[0], "新增 GitHub Releases 自动更新提醒");
  assert.equal(lines.some((l) => l.includes("npm run build")), false);
  assert.equal(lines.some((l) => l.includes("第七条")), false);
});

test("createReleaseChecker supports 6h cache, single-flight, ETag 304, cooldown, draft skip and offline errors", async () => {
  let clock = Date.parse("2026-12-21T10:00:00.000Z");
  const calls = [];
  let responder = async (opts) => {
    calls.push(opts);
    return {
      status: 200,
      headers: { etag: 'W/"rel-060"' },
      data: {
        tag_name: "v0.6.0",
        name: "彗心 Huixin v0.6.0",
        draft: false,
        prerelease: false,
        published_at: "2026-12-21T09:30:00Z",
        html_url: "https://github.com/ZeroLeap/Huixin/releases/tag/v0.6.0",
        body: "- 新增远程版本提醒\n- 修复 360 安装器拦截",
        assets: [
          { name: "Huixin-0.6.0-Setup-x64.exe", browser_download_url: "https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-Setup-x64.exe", size: 1234 },
          { name: "Huixin-0.6.0-win-x64.zip", browser_download_url: "https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-win-x64.zip", size: 5678 },
        ],
      },
    };
  };

  const checker = createReleaseChecker({
    currentVersion: "0.5.2",
    platform: "win32",
    arch: "x64",
    now: () => clock,
    httpRequest: (opts) => responder(opts),
  });

  // Initial idle state
  const idle = checker.getState();
  assert.equal(idle.status, "idle");
  assert.equal(idle.hasUpdate, false);
  assert.equal(idle.currentVersion, "0.5.2");
  assert.equal(idle.latest, null);

  // Single-flight deduplication across concurrent calls
  const [r1, r2] = await Promise.all([checker.check(), checker.check()]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["User-Agent"], "Huixin/0.5.2");
  assert.equal(calls[0].headers.Accept, "application/vnd.github+json");
  assert.equal(r1.ok, true);
  assert.equal(r1.status, "update_available");
  assert.equal(r1.hasUpdate, true);
  assert.equal(r1.updateKind, "minor");
  assert.equal(r1.latest.tag, "v0.6.0");
  assert.equal(r1.latest.recommendedAsset.name, "Huixin-0.6.0-Setup-x64.exe");
  assert.equal(r1.latest.alternateAsset.name, "Huixin-0.6.0-win-x64.zip");
  assert.deepEqual(r1, r2);

  // Within 6h cache: non-forced check uses cache
  clock += 60 * 1000;
  await checker.check();
  assert.equal(calls.length, 1);

  // Within 10s force cooldown (reset clock back to 5s after attempt)
  clock = Date.parse("2026-12-21T10:00:05.000Z");
  await checker.check({ force: true });
  assert.equal(calls.length, 1);

  // After 6h TTL expires -> sends If-None-Match ETag and preserves payload on 304
  clock = Date.parse("2026-12-21T16:05:00.000Z");
  responder = async (opts) => {
    calls.push(opts);
    return { status: 304, headers: {}, data: null };
  };
  const r304 = await checker.check();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers["If-None-Match"], 'W/"rel-060"');
  assert.equal(r304.status, "update_available");
  assert.equal(r304.latest.tag, "v0.6.0");
  assert.equal(r304.checkedAt, "2026-12-21T16:05:00.000Z");

  // Force after cooldown skips cache and handles draft/prerelease as up_to_date
  clock += 15 * 1000;
  responder = async (opts) => {
    calls.push(opts);
    return { status: 200, headers: {}, data: { tag_name: "v0.7.0-rc.1", prerelease: true, draft: false } };
  };
  const rPre = await checker.check({ force: true });
  assert.equal(calls.length, 3);
  assert.equal(rPre.status, "up_to_date");
  assert.equal(rPre.hasUpdate, false);
  assert.equal(rPre.latest, null);

  // Network error returns structured error without throwing
  clock += 15 * 1000;
  responder = async () => { throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); };
  const rErr = await checker.check({ force: true });
  assert.equal(rErr.ok, false);
  assert.equal(rErr.status, "error");
  assert.equal(rErr.hasUpdate, false);
  assert.equal(rErr.latest, null);
  assert.match(rErr.error, /无法连接 GitHub/);
});

test("HTTP /api/release/latest, /api/release/check and /api/settings release preferences work end-to-end", async (t) => {
  const dataDir = tmpDir("release-check-http");
  const publicDir = path.join(dataDir, "public");
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>test</title>");

  let networkCalls = 0;
  let shouldFail = false;
  const checker = createReleaseChecker({
    currentVersion: "0.5.2",
    platform: "win32",
    arch: "x64",
    forceCooldownMs: 0,
    httpRequest: async () => {
      networkCalls += 1;
      if (shouldFail) throw new Error("network down");
      return {
        status: 200,
        headers: {},
        data: {
          tag_name: "v0.6.0",
          name: "v0.6.0",
          published_at: "2026-12-21T10:00:00Z",
          html_url: "https://github.com/ZeroLeap/Huixin/releases/tag/v0.6.0",
          body: "- 支持在线版本更新提示",
          assets: [
            { name: "Huixin-0.6.0-Setup-x64.exe", browser_download_url: "https://github.com/ZeroLeap/Huixin/releases/download/v0.6.0/Huixin-0.6.0-Setup-x64.exe", size: 999 },
          ],
        },
      };
    },
  });

  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  const server = createAppServer({ relay, publicDir, port: 0, noModelCalls: true, releaseChecker: checker });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const own = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // GET /api/release/latest without ?check=1 stays idle
  const rIdle = await httpJson(port, "GET", "/api/release/latest");
  assert.equal(rIdle.status, 200);
  assert.equal(rIdle.json.status, "idle");
  assert.equal(networkCalls, 0);

  // GET /api/release/latest?check=1 triggers initial check
  const rInit = await httpJson(port, "GET", "/api/release/latest?check=1");
  assert.equal(rInit.status, 200);
  assert.equal(rInit.json.status, "update_available");
  assert.equal(rInit.json.hasUpdate, true);
  assert.equal(rInit.json.latest.tag, "v0.6.0");
  assert.equal(networkCalls, 1);

  // Invalid query / method guards
  assert.equal((await httpJson(port, "GET", "/api/release/latest?unknown=1")).status, 400);
  assert.equal((await httpJson(port, "POST", "/api/release/latest", { headers: { Origin: own }, body: {} })).status, 405);
  assert.equal((await httpJson(port, "POST", "/api/release/check", { headers: { Origin: "http://127.0.0.1:9999" }, body: { force: true } })).status, 403);
  assert.equal((await httpJson(port, "POST", "/api/release/check", { headers: { Origin: own }, body: { force: "yes" } })).status, 400);

  // POST /api/release/check returns structured 200 error (never 500) when offline
  shouldFail = true;
  const rOffline = await httpJson(port, "POST", "/api/release/check", { headers: { Origin: own }, body: { force: true } });
  assert.equal(rOffline.status, 200);
  assert.equal(rOffline.json.ok, false);
  assert.equal(rOffline.json.status, "error");
  assert.equal(networkCalls, 2);

  // Settings defaults, validation, and persistence
  const initialSettings = (await httpJson(port, "GET", "/api/settings")).json;
  assert.equal(initialSettings.autoCheckReleaseUpdates, true);
  assert.equal(initialSettings.dismissedReleaseTag, "");

  assert.equal((await httpJson(port, "PATCH", "/api/settings", { headers: { Origin: own }, body: { autoCheckReleaseUpdates: "no" } })).status, 400);
  assert.equal((await httpJson(port, "PATCH", "/api/settings", { headers: { Origin: own }, body: { dismissedReleaseTag: "<script>" } })).status, 400);
  assert.equal((await httpJson(port, "PATCH", "/api/settings", { headers: { Origin: own }, body: { dismissedReleaseTag: "v1.0.0-" + "a".repeat(50) } })).status, 400);

  const patched = await httpJson(port, "PATCH", "/api/settings", {
    headers: { Origin: own },
    body: { autoCheckReleaseUpdates: false, dismissedReleaseTag: "v0.6.0" },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.autoCheckReleaseUpdates, false);
  assert.equal(patched.json.dismissedReleaseTag, "v0.6.0");

  // Store normalization sanitizes invalid persisted values safely
  assert.equal(normalizeSettings({ dismissedReleaseTag: "bad tag!" }).dismissedReleaseTag, "");
  assert.equal(normalizeSettings({ dismissedReleaseTag: "v0.6.0" }).dismissedReleaseTag, "v0.6.0");
  assert.equal(normalizeSettings({ autoCheckReleaseUpdates: false }).autoCheckReleaseUpdates, false);
});

test("NSIS installer removes hidden PowerShell AV trigger and versions are unified across packages", () => {
  const nsi = fs.readFileSync(path.resolve(__dirname, "../../tools/huixin-installer.nsi"), "utf8");
  assert.doesNotMatch(nsi, /powershell\.exe/i, "NSIS installer must not embed powershell.exe");
  assert.doesNotMatch(nsi, /nsExec/i, "NSIS installer must not extract nsExec plugin");
  assert.doesNotMatch(nsi, /-WindowStyle\s+Hidden/i);
  assert.match(nsi, /schtasks\.exe/);
  assert.match(nsi, /!define PUBLISHER "彗心（Huixin）项目组"/);

  const rootPkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));
  const deskPkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../desktop/package.json"), "utf8"));
  assert.match(rootPkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(deskPkg.version, rootPkg.version);
});
