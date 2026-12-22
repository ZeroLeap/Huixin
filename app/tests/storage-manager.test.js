"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { resolveDataRoot, maybeSyncPendingRelocation } = require("../../desktop/packaged-entry.cjs");
const {
  storageConfigPath,
  readStorageConfig,
  writeStorageConfigAtomic,
  validateTargetDataRoot,
  inspectStorageUsage,
  cleanupStorage,
  relocateDataRoot,
  syncPendingRelocation,
} = require("../lib/storage-manager");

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

function createFixtureTree(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "huixin-storage-mgr-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgRoot = path.join(root, "pkg");
  const appRoot = path.join(pkgRoot, "resources", "app");
  const localAppData = path.join(root, "LocalAppData");
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  return { root, pkgRoot, appRoot, localAppData };
}

test("storage-config.json precedence and packaged-entry resolveDataRoot security boundaries", (t) => {
  const { root, pkgRoot, appRoot, localAppData } = createFixtureTree(t);
  const cfgPath = storageConfigPath(localAppData);
  const customFromConfig = path.join(root, "CustomDriveData");
  const customFromEnv = path.join(root, "EnvDriveData");
  const customFromArg = path.join(root, "ArgDriveData");

  // 4. Default when no arg/env/config
  const def = resolveDataRoot([], appRoot, localAppData, {});
  assert.equal(def, fs.realpathSync.native(path.join(localAppData, "Huixin", "standalone")));

  // 3. storage-config.json overrides default
  writeStorageConfigAtomic(cfgPath, customFromConfig);
  const loaded = readStorageConfig(cfgPath);
  assert.equal(loaded.dataRoot, path.resolve(customFromConfig));
  assert.equal(resolveDataRoot([], appRoot, localAppData, {}), fs.realpathSync.native(customFromConfig));

  // 2. HUIXIN_DATA_ROOT overrides storage-config.json
  assert.equal(
    resolveDataRoot([], appRoot, localAppData, { HUIXIN_DATA_ROOT: customFromEnv }),
    fs.realpathSync.native(customFromEnv)
  );

  // 1. --data-root overrides both env and storage-config.json
  assert.equal(
    resolveDataRoot([`--data-root=${customFromArg}`], appRoot, localAppData, { HUIXIN_DATA_ROOT: customFromEnv }),
    fs.realpathSync.native(customFromArg)
  );

  // Corrupt or unsafe storage-config.json (e.g. pointing inside appRoot) falls back gracefully to default
  fs.writeFileSync(cfgPath, "{not valid json", "utf8");
  assert.equal(readStorageConfig(cfgPath), null);
  assert.equal(resolveDataRoot([], appRoot, localAppData, {}), fs.realpathSync.native(path.join(localAppData, "Huixin", "standalone")));

  fs.writeFileSync(cfgPath, JSON.stringify({ version: 1, dataRoot: path.join(pkgRoot, "inside-pkg") }), "utf8");
  assert.equal(resolveDataRoot([], appRoot, localAppData, {}), fs.realpathSync.native(path.join(localAppData, "Huixin", "standalone")));

  // Symlinked storage-config.json is rejected
  const realTargetCfg = path.join(root, "evil-cfg.json");
  fs.writeFileSync(realTargetCfg, JSON.stringify({ version: 1, dataRoot: customFromConfig }), "utf8");
  fs.unlinkSync(cfgPath);
  try {
    fs.symlinkSync(realTargetCfg, cfgPath, "file");
    assert.equal(readStorageConfig(cfgPath), null);
    assert.equal(resolveDataRoot([], appRoot, localAppData, {}), fs.realpathSync.native(path.join(localAppData, "Huixin", "standalone")));
  } catch (err) {
    if (err.code !== "EPERM") throw err;
  }
});

test("validateTargetDataRoot rejects roots, relative paths, control chars, symlinks, inside-appRoot, and overlapping current dir", (t) => {
  const { root, pkgRoot, appRoot } = createFixtureTree(t);
  const currentParent = path.join(root, "current-parent");
  const currentDataRoot = path.join(currentParent, "profile");
  fs.mkdirSync(path.join(currentDataRoot, "data"), { recursive: true });

  const fsRoot = path.parse(root).root;
  assert.throws(() => validateTargetDataRoot(fsRoot, { appRoot, currentDataRoot }), /FILESYSTEM_ROOT_FORBIDDEN|根目录/);
  assert.throws(() => validateTargetDataRoot("relative/folder", { appRoot, currentDataRoot }), /绝对路径/);
  assert.throws(() => validateTargetDataRoot(`${root}\0bad`, { appRoot, currentDataRoot }), /非法字符/);
  assert.throws(() => validateTargetDataRoot(path.join(pkgRoot, "nested"), { appRoot, currentDataRoot }), /程序安装目录/);
  assert.throws(() => validateTargetDataRoot(path.join(appRoot, "sub"), { appRoot, currentDataRoot }), /程序安装目录/);
  assert.throws(() => validateTargetDataRoot(currentDataRoot, { appRoot, currentDataRoot }), /不能与当前数据目录/);
  assert.throws(() => validateTargetDataRoot(path.join(currentDataRoot, "child"), { appRoot, currentDataRoot }), /不能与当前数据目录/);
  assert.throws(() => validateTargetDataRoot(currentParent, { appRoot, currentDataRoot }), /不能与当前数据目录/);

  const filePath = path.join(root, "regular-file");
  fs.writeFileSync(filePath, "x");
  assert.throws(() => validateTargetDataRoot(filePath, { appRoot, currentDataRoot }), /不是文件夹/);

  const realDir = path.join(root, "real-dir");
  const linkDir = path.join(root, "link-dir");
  fs.mkdirSync(realDir);
  let linkCreated = false;
  try {
    fs.symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    linkCreated = true;
  } catch (err) {
    if (err.code !== "EPERM") throw err;
  }
  if (linkCreated) {
    assert.throws(() => validateTargetDataRoot(linkDir, { appRoot, currentDataRoot }), /符号链接/);
    assert.throws(() => validateTargetDataRoot(path.join(linkDir, "sub"), { appRoot, currentDataRoot }), /符号链接/);
  }

  const valid = validateTargetDataRoot(path.join(root, "GoodDriveData"), { appRoot, currentDataRoot });
  assert.equal(valid.valid, true);
  assert.equal(valid.normalized, path.join(root, "GoodDriveData"));
});

test("inspectStorageUsage categorizes dataDir accurately and cleanupStorage prunes only safe targets", async (t) => {
  const { root, localAppData } = createFixtureTree(t);
  const dataRoot = path.join(localAppData, "Huixin", "standalone");
  const dataDir = path.join(dataRoot, "data");
  const nowMs = Date.parse("2026-12-21T12:00:00.000Z");

  const writeSized = (rel, size, mtimeMs = nowMs) => {
    const full = path.join(dataDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.alloc(size, 0x61));
    const dt = new Date(mtimeMs);
    fs.utimesSync(full, dt, dt);
    return full;
  };

  const oldMtime = nowMs - 45 * 24 * 60 * 60 * 1000;
  const freshMtime = nowMs - 5 * 24 * 60 * 60 * 1000;
  const oldArtifact = writeSized("artifacts/old-run/diff.patch", 2048, oldMtime);
  const freshArtifact = writeSized("artifacts/fresh-run/diff.patch", 1024, freshMtime);
  const uploadedFile = writeSized("files/photo.png", 4096);
  const voiceFile = writeSized("voice/model.onnx", 8192);
  const stateFile = writeSized("state.json", 512);
  const sessionFile = writeSized("sessions/s1.json", 1024);
  const piSessionFile = writeSized("pi-sessions/p1.jsonl", 1024);
  const memoryFile = writeSized("agent-memory.json", 256);
  const cacheFile = writeSized("cache/web/page.bin", 3072);
  const trashFile = writeSized("session-trash/deleted-1/meta.json", 1536);
  const otherFile = writeSized("model-sources/vault.bin", 600);

  const info = await inspectStorageUsage({
    dataDir,
    dataRoot,
    configPath: storageConfigPath(localAppData),
    defaultDataRoot: dataRoot,
  });

  assert.equal(info.ok, true);
  assert.equal(info.isCustom, false);
  assert.equal(info.canRelocate, true);
  const byId = Object.fromEntries(info.categories.map((c) => [c.id, c]));
  assert.equal(byId.artifacts.bytes, 3072);
  assert.equal(byId.artifacts.cleanable, true);
  assert.equal(byId.files.bytes, 4096);
  assert.equal(byId.files.cleanable, false);
  assert.equal(byId.voice.bytes, 8192);
  assert.equal(byId.sessions.bytes, 512 + 1024 + 1024 + 256);
  assert.equal(byId.cache.bytes, 3072);
  assert.equal(byId.cache.cleanable, true);
  assert.equal(byId.trash.bytes, 1536);
  assert.equal(byId.trash.cleanable, true);
  assert.equal(byId.other.bytes, 600);
  assert.equal(info.totalBytes, 3072 + 4096 + 8192 + 2816 + 3072 + 1536 + 600);

  // Reject invalid cleanup targets
  await assert.rejects(
    () => cleanupStorage({ dataDir, targets: ["sessions"], now: () => nowMs }),
    (err) => err.statusCode === 400
  );

  // Run safe cleanup for cache, trash, and >30d artifacts
  const cleaned = await cleanupStorage({
    dataDir,
    dataRoot,
    configPath: storageConfigPath(localAppData),
    defaultDataRoot: dataRoot,
    targets: ["cache", "trash", "artifacts_old"],
    artifactsMaxAgeDays: 30,
    now: () => nowMs,
  });
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.removedFiles, 3);
  assert.equal(cleaned.freedBytes, 3072 + 1536 + 2048);

  // Old artifact, cache file, trash file removed; empty cache dir recreated; empty old-run dir pruned
  assert.equal(fs.existsSync(oldArtifact), false);
  assert.equal(fs.existsSync(path.dirname(oldArtifact)), false);
  assert.equal(fs.existsSync(cacheFile), false);
  assert.equal(fs.existsSync(path.join(dataDir, "cache")), true);
  assert.equal(fs.existsSync(trashFile), false);

  // Protected data & recent artifacts remain 100% untouched
  for (const kept of [freshArtifact, uploadedFile, voiceFile, stateFile, sessionFile, piSessionFile, memoryFile, otherFile]) {
    assert.equal(fs.existsSync(kept), true, `Must never delete ${kept}`);
  }
});

test("relocateDataRoot copies persistent files, skips locks/tmps, rewrites internal refs, checks busy/space, and preserves old backup", async (t) => {
  const { root, appRoot, localAppData } = createFixtureTree(t);
  const oldRoot = path.join(localAppData, "Huixin", "standalone");
  const oldDataDir = path.join(oldRoot, "data");
  const targetRoot = path.join(root, "FastDrive", "HuixinData");
  const cfgPath = storageConfigPath(localAppData);

  fs.mkdirSync(path.join(oldDataDir, "pi-sessions"), { recursive: true });
  fs.mkdirSync(path.join(oldDataDir, "workspaces", "default"), { recursive: true });
  fs.mkdirSync(path.join(oldDataDir, "files"), { recursive: true });
  fs.mkdirSync(path.join(oldDataDir, "model-sources"), { recursive: true });

  const oldDefaultWs = path.join(oldDataDir, "workspaces", "default");
  fs.writeFileSync(path.join(oldDataDir, "state.json"), JSON.stringify({
    version: 1,
    settings: { defaultProject: oldDefaultWs },
    projects: { p1: { id: "p1", path: oldDefaultWs }, p2: { id: "p2", path: "D:\\UserRepo\\External" } },
    sessions: { s1: { id: "s1", project: oldDefaultWs } },
  }, null, 2));
  fs.writeFileSync(path.join(oldDataDir, "pi-sessions", "pi_1.index.json"), JSON.stringify({
    sessionFile: path.join(oldDataDir, "pi-sessions", "pi_1.jsonl"),
  }));
  fs.writeFileSync(path.join(oldDataDir, "native-catalog-cache.json"), JSON.stringify({
    root: path.join(oldDataDir, "pi-sessions"),
  }));
  fs.writeFileSync(path.join(oldDataDir, "mcp-imported.json"), JSON.stringify({
    dir: path.join(oldDataDir, "workspaces", "default"),
  }));
  fs.writeFileSync(path.join(oldDataDir, "skills-imported.json"), JSON.stringify({
    dir: path.join(oldDataDir, "workspaces", "default"),
  }));
  fs.writeFileSync(path.join(oldDataDir, "files", "img.bin"), Buffer.from("image-bytes"));
  fs.writeFileSync(path.join(oldDataDir, "model-sources", "vault.enc"), Buffer.from("encrypted-vault"));

  // Ephemeral / lock files that MUST be skipped during copy
  fs.writeFileSync(path.join(oldDataDir, ".mh-state-owner.lock"), "pid=1");
  fs.writeFileSync(path.join(oldDataDir, "extra.lock"), "lock");
  fs.writeFileSync(path.join(oldDataDir, "runtime-server.json"), "{}");
  fs.writeFileSync(path.join(oldDataDir, "standalone-instance.json"), "{}");
  fs.writeFileSync(path.join(oldDataDir, "state.json.tmp-1234"), "partial");

  // Busy task blocks relocation with 409
  await assert.rejects(
    () => relocateDataRoot({
      currentDataDir: oldDataDir,
      currentDataRoot: oldRoot,
      targetDataRoot: targetRoot,
      configPath: cfgPath,
      appRoot,
      isBusy: () => true,
    }),
    (err) => err.statusCode === 409 && /正在运行/.test(err.message)
  );
  assert.equal(fs.existsSync(cfgPath), false);

  // Insufficient disk space blocks relocation before copying
  await assert.rejects(
    () => relocateDataRoot({
      currentDataDir: oldDataDir,
      currentDataRoot: oldRoot,
      targetDataRoot: targetRoot,
      configPath: cfgPath,
      appRoot,
      statfsOverride: async () => 10,
    }),
    (err) => err.statusCode === 400 && err.code === "INSUFFICIENT_DISK_SPACE"
  );

  // Successful relocation
  const res = await relocateDataRoot({
    currentDataDir: oldDataDir,
    currentDataRoot: oldRoot,
    targetDataRoot: targetRoot,
    configPath: cfgPath,
    appRoot,
    isBusy: () => false,
  });
  assert.equal(res.ok, true);
  assert.equal(res.targetDataRoot, path.resolve(targetRoot));
  assert.equal(res.targetDataDir, path.join(path.resolve(targetRoot), "data"));
  assert.equal(res.requiresRestart, true);
  assert.equal(res.oldDataRoot, path.resolve(oldRoot));
  assert.equal(res.copiedFiles, 7);
  assert.ok(res.rewrittenRefs >= 7);

  // Skipped lock/tmp files must NOT exist in target
  for (const skipped of [".mh-state-owner.lock", "extra.lock", "runtime-server.json", "standalone-instance.json", "state.json.tmp-1234"]) {
    assert.equal(fs.existsSync(path.join(res.targetDataDir, skipped)), false, `Must skip ${skipped}`);
  }

  // Rewritten paths inside target copy, while external user repo path is preserved untouched
  const newDefaultWs = path.join(res.targetDataDir, "workspaces", "default");
  const newState = JSON.parse(fs.readFileSync(path.join(res.targetDataDir, "state.json"), "utf8"));
  assert.equal(newState.settings.defaultProject, newDefaultWs);
  assert.equal(newState.projects.p1.path, newDefaultWs);
  assert.equal(newState.projects.p2.path, "D:\\UserRepo\\External");
  assert.equal(newState.sessions.s1.project, newDefaultWs);

  const newPiIdx = JSON.parse(fs.readFileSync(path.join(res.targetDataDir, "pi-sessions", "pi_1.index.json"), "utf8"));
  assert.equal(newPiIdx.sessionFile, path.join(res.targetDataDir, "pi-sessions", "pi_1.jsonl"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(res.targetDataDir, "native-catalog-cache.json"), "utf8")).root, path.join(res.targetDataDir, "pi-sessions"));

  // storage-config.json written atomically and old directory left untouched as backup
  const savedCfg = readStorageConfig(cfgPath);
  assert.equal(savedCfg.dataRoot, res.targetDataRoot);
  assert.equal(fs.existsSync(path.join(oldDataDir, "state.json")), true);
  const oldStateStillIntact = JSON.parse(fs.readFileSync(path.join(oldDataDir, "state.json"), "utf8"));
  assert.equal(oldStateStillIntact.settings.defaultProject, oldDefaultWs);
});

test("HTTP /api/storage/info, /api/storage/cleanup and /api/storage/relocate work end-to-end with same-origin guards", async (t) => {
  const { root, appRoot, localAppData } = createFixtureTree(t);
  const dataRoot = path.join(localAppData, "Huixin", "standalone");
  const dataDir = path.join(dataRoot, "data");
  const publicDir = path.join(root, "public");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>storage</title>");
  fs.mkdirSync(path.join(dataDir, "cache"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "cache", "tmp.dat"), Buffer.alloc(1024, 0x42));

  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  const server = createAppServer({
    relay,
    publicDir,
    port: 0,
    noModelCalls: true,
    storageLocalAppData: localAppData,
    appRoot,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const own = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
  });

  // GET /api/storage/info
  const infoRes = await httpJson(port, "GET", "/api/storage/info");
  assert.equal(infoRes.status, 200);
  assert.equal(infoRes.json.ok, true);
  assert.equal(infoRes.json.currentDataDir, dataDir);
  assert.equal(infoRes.json.categories.length, 7);
  assert.equal(infoRes.json.categories.find((c) => c.id === "cache").bytes, 1024);

  // Cross-origin POST blocked with 403
  assert.equal(
    (await httpJson(port, "POST", "/api/storage/cleanup", { headers: { Origin: "http://127.0.0.1:9999" }, body: { targets: ["cache"] } })).status,
    403
  );
  assert.equal(
    (await httpJson(port, "POST", "/api/storage/relocate", { headers: { Origin: "http://127.0.0.1:9999" }, body: { targetDataRoot: path.join(root, "NewDisk") } })).status,
    403
  );

  // Invalid target rejected with 400
  assert.equal(
    (await httpJson(port, "POST", "/api/storage/cleanup", { headers: { Origin: own }, body: { targets: ["state"] } })).status,
    400
  );

  // POST /api/storage/cleanup frees cache
  const cleanRes = await httpJson(port, "POST", "/api/storage/cleanup", {
    headers: { Origin: own },
    body: { targets: ["cache"] },
  });
  assert.equal(cleanRes.status, 200);
  assert.equal(cleanRes.json.ok, true);
  assert.equal(cleanRes.json.freedBytes, 1024);
  assert.equal(cleanRes.json.info.categories.find((c) => c.id === "cache").bytes, 0);

  // POST /api/storage/relocate migrates cleanly and updates storage-config.json
  const targetDir = path.join(root, "MovedDrive", "HuixinData");
  const relRes = await httpJson(port, "POST", "/api/storage/relocate", {
    headers: { Origin: own },
    body: { targetDataRoot: targetDir },
  });
  assert.equal(relRes.status, 200);
  assert.equal(relRes.json.ok, true);
  assert.equal(relRes.json.targetDataRoot, targetDir);
  assert.equal(relRes.json.requiresRestart, true);
  assert.equal(readStorageConfig(storageConfigPath(localAppData)).dataRoot, targetDir);
});

test("relocateDataRoot + syncPendingRelocation prevents split-brain loss when chatting continues before restart", async (t) => {
  const { root, appRoot, localAppData } = createFixtureTree(t);
  const oldRoot = path.join(localAppData, "Huixin", "standalone");
  const oldDataDir = path.join(oldRoot, "data");
  const targetRoot = path.join(root, "MovedDrive", "HuixinData");
  const cfgPath = storageConfigPath(localAppData);

  const oldWs = path.join(oldDataDir, "workspaces", "default");
  fs.mkdirSync(oldWs, { recursive: true });
  fs.mkdirSync(path.join(oldDataDir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(oldDataDir, "files"), { recursive: true });

  const t0 = Date.parse("2026-12-21T11:12:46.000Z");
  const writeAt = (filePath, content, ms) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    const dt = new Date(ms);
    fs.utimesSync(filePath, dt, dt);
  };

  writeAt(path.join(oldDataDir, "state.json"), JSON.stringify({
    version: 1,
    settings: { defaultProject: oldWs },
    sessions: { s_before: { id: "s_before", title: "Before Migration", project: oldWs, messages: [] } },
  }), t0 - 5000);

  let flushed = false;
  const rel = await relocateDataRoot({
    currentDataDir: oldDataDir,
    currentDataRoot: oldRoot,
    targetDataRoot: targetRoot,
    configPath: cfgPath,
    appRoot,
    isBusy: () => false,
    flushBeforeCopy: async () => { flushed = true; },
    now: () => t0,
  });
  assert.equal(flushed, true);
  assert.equal(rel.ok, true);

  // storage-config.json records pendingSync; inspectStorageUsage on oldRoot reports pendingRelocation=true
  const cfgAfterMigrate = readStorageConfig(cfgPath);
  assert.equal(cfgAfterMigrate.dataRoot, path.resolve(targetRoot));
  assert.equal(cfgAfterMigrate.pendingSync?.fromDataRoot, path.resolve(oldRoot));
  assert.equal(cfgAfterMigrate.pendingSync?.migratedAt, new Date(t0).toISOString());

  const usageBeforeRestart = await inspectStorageUsage({
    dataDir: oldDataDir,
    dataRoot: oldRoot,
    configPath: cfgPath,
    defaultDataRoot: oldRoot,
  });
  assert.equal(usageBeforeRestart.pendingRelocation, true);

  // User keeps chatting in the old running backend for 90 minutes before accidental shutdown!
  const t1 = t0 + 90 * 60 * 1000;
  writeAt(path.join(oldDataDir, "state.json"), JSON.stringify({
    version: 1,
    settings: { defaultProject: oldWs },
    sessions: {
      s_before: { id: "s_before", title: "Before Migration", project: oldWs, messages: [] },
      s_after: {
        id: "s_after",
        title: "Chatted After Relocation Before Shutdown",
        project: oldWs,
        messages: [{ id: "m1", role: "user", text: "must not be lost on restart" }],
      },
    },
  }), t1);
  writeAt(path.join(oldDataDir, "sessions", "s_after.json"), JSON.stringify({
    format: "huixin-session-body", version: 1, id: "s_after", messages: [],
  }), t1);
  writeAt(path.join(oldDataDir, "files", "post-migrate.bin"), Buffer.from("new-attachment"), t1);

  // Next launch calls maybeSyncPendingRelocation / syncPendingRelocation before booting targetRoot
  const syncRes = maybeSyncPendingRelocation(targetRoot, path.resolve(__dirname, "..", ".."), localAppData);
  assert.equal(syncRes.synced, true);
  assert.equal(syncRes.cleared, true);
  assert.ok(syncRes.copiedFiles >= 3);

  // Verify the post-migration chat, cold session file, attachment, and rewritten workspace paths arrived in targetRoot
  const targetDataDir = path.join(targetRoot, "data");
  const targetState = JSON.parse(fs.readFileSync(path.join(targetDataDir, "state.json"), "utf8"));
  assert.equal(targetState.sessions.s_after.title, "Chatted After Relocation Before Shutdown");
  assert.equal(targetState.sessions.s_after.messages[0].text, "must not be lost on restart");
  assert.equal(targetState.sessions.s_after.project, path.join(targetDataDir, "workspaces", "default"));
  assert.equal(fs.existsSync(path.join(targetDataDir, "sessions", "s_after.json")), true);
  assert.equal(fs.readFileSync(path.join(targetDataDir, "files", "post-migrate.bin"), "utf8"), "new-attachment");

  // pendingSync is cleared so future boots are instant and never overwrite newer target writes
  const cfgAfterSync = readStorageConfig(cfgPath);
  assert.equal(cfgAfterSync.dataRoot, path.resolve(targetRoot));
  assert.equal(cfgAfterSync.pendingSync, undefined);
  assert.deepEqual(syncPendingRelocation({ configPath: cfgPath, targetDataRoot: targetRoot }), {
    synced: false,
    reason: "no_pending_sync",
  });
});
