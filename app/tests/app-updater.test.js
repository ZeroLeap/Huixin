"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createAppUpdateTracker, waitForPidExit } = require("../lib/app-updater");

function makeTempWorkspace(t, autoClean = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-app-updater-"));
  for (const sub of ["app/lib", "probes/adapters", "v05/js", "v05/css", "desktop", "tools", "data"]) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  fs.writeFileSync(path.join(dir, "app/lib/sample.js"), "'use strict';\nmodule.exports = { v: 1 };\n");
  fs.writeFileSync(path.join(dir, "v05/index.html"), "<!doctype html><html></html>\n");
  fs.writeFileSync(path.join(dir, "v05/js/app.js"), "window.MH_V = 1;\n");
  fs.writeFileSync(path.join(dir, "desktop/main.cjs"), "'use strict';\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "synthetic", version: "1.0.0" }) + "\n");
  if (autoClean) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function httpJson(port, method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: route,
      method,
      headers: {
        Host: `127.0.0.1:${port}`,
        ...(payload != null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on("error", reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

test("app-updater tracks backend/frontend/desktop diffs, reverts cleanly, and pushes live fs.watch events", async (t) => {
  const ws = makeTempWorkspace(t);
  const events = [];
  const tracker = createAppUpdateTracker({ workspaceRoot: ws, debounceMs: 60, watch: true });
  t.after(() => tracker.close());

  assert.equal(tracker.status().available, false);
  assert.equal(tracker.status().changedCount, 0);

  const unsub = tracker.subscribe((snap) => events.push(snap));
  t.after(unsub);

  // Unrelated files outside watched app paths must not trigger updates.
  fs.writeFileSync(path.join(ws, "data/state.json"), JSON.stringify({ ignored: true }));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(tracker.checkNow().available, false);
  assert.equal(events.length, 0);

  // Editing a backend file triggers push notification.
  const sampleFile = path.join(ws, "app/lib/sample.js");
  const original = fs.readFileSync(sampleFile, "utf8");
  fs.writeFileSync(sampleFile, "'use strict';\nmodule.exports = { v: 2 };\n");

  const deadline = Date.now() + 2500;
  while (events.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  const snap = events.at(-1) || tracker.checkNow();
  assert.equal(snap.available, true);
  assert.equal(snap.backendChanged, true);
  assert.equal(snap.frontendChanged, false);
  assert.deepEqual(snap.changedFiles, ["app/lib/sample.js"]);

  // Editing a frontend file updates categories.
  fs.writeFileSync(path.join(ws, "v05/js/app.js"), "window.MH_V = 2;\n");
  const both = tracker.checkNow();
  assert.equal(both.backendChanged, true);
  assert.equal(both.frontendChanged, true);
  assert.equal(both.changedCount, 2);

  // Reverting files back to exact boot content clears available.
  fs.writeFileSync(sampleFile, original);
  fs.writeFileSync(path.join(ws, "v05/js/app.js"), "window.MH_V = 1;\n");
  const reverted = tracker.checkNow();
  assert.equal(reverted.available, false);
  assert.equal(reverted.changedCount, 0);
});

test("HTTP update routes enforce same-origin, syntax preflight, busy-task protection, and SSE push", async (t) => {
  const ws = makeTempWorkspace(t, false);
  const dataDir = path.join(ws, "relay-data");
  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    harnessOptions: { readLocalAuth: false },
    engineOptions: { resolverOptions: { readLoginStatus: false } },
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
  });
  let restartCalls = [];
  let fakeRunning = [];
  relay.runningTasks = () => fakeRunning;
  const tracker = createAppUpdateTracker({
    workspaceRoot: ws,
    debounceMs: 50,
    watch: true,
    onRestart: (opts) => restartCalls.push(opts),
  });
  const server = createAppServer({ relay, publicDir: path.join(ws, "v05"), port: 0, noModelCalls: true, appUpdater: tracker });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    tracker.close();
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    await relay.close({ discardWrites: true });
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // Health includes bootId and appUpdate.supported.
  const health = await httpJson(port, "GET", "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.bootId, tracker.bootId);
  assert.equal(health.json.appUpdate.supported, true);
  assert.equal(health.json.appUpdate.available, false);

  // Cross-origin POST /api/app/restart is rejected with 403.
  const badOrigin = await httpJson(port, "POST", "/api/app/restart", {}, { Origin: "http://evil.example" });
  assert.equal(badOrigin.status, 403);
  assert.equal(restartCalls.length, 0);

  // Invalid body fields rejected with 400.
  const badBody = await httpJson(port, "POST", "/api/app/restart", { unknown: 1 }, { Origin: origin });
  assert.equal(badBody.status, 400);

  // SSE /api/app/update-events streams initial snapshot then live push on edit.
  const sseChunks = [];
  const sseReq = http.get({ hostname: "127.0.0.1", port, path: "/api/app/update-events", headers: { Host: `127.0.0.1:${port}` } });
  const sseReady = new Promise((resolve, reject) => {
    sseReq.on("error", reject);
    sseReq.on("response", (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding("utf8");
      res.on("data", (chunk) => { sseChunks.push(chunk); });
      resolve(res);
    });
  });
  const sseRes = await sseReady;
  t.after(() => { sseRes.destroy(); sseReq.destroy(); });

  // Wait for initial event, then write broken JS syntax -> syntax preflight blocks restart!
  fs.writeFileSync(path.join(ws, "app/lib/sample.js"), "function broken( {\n");
  const badSyntax = await httpJson(port, "POST", "/api/app/restart", {}, { Origin: origin });
  assert.equal(badSyntax.status, 400);
  assert.equal(badSyntax.json.error, "syntax_check_failed");
  assert.equal(restartCalls.length, 0);

  // Fix syntax -> verify SSE received available:true push.
  fs.writeFileSync(path.join(ws, "app/lib/sample.js"), "'use strict';\nmodule.exports = { v: 3 };\n");
  const pushDeadline = Date.now() + 2500;
  while (!sseChunks.join("").includes('"available":true') && Date.now() < pushDeadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.match(sseChunks.join(""), /"available":true/);

  // Running tasks block non-force restart with 409 (returning task details), allow force:true with 202 + resumableTaskIds.
  relay.store.state.sessions.s_run = { id: "s_run", title: "删除这个", engine: "antigravity" };
  relay.store.state.tasks.t_queued = { id: "t_queued", sessionId: "s_run", status: "queued", createdAt: "2026-11-22T00:00:01Z" };
  fakeRunning = [{ taskId: "t_running", sessionId: "s_run", engine: "antigravity" }];
  const blocked = await httpJson(port, "POST", "/api/app/restart", { force: false }, { Origin: origin });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.error, "tasks_running");
  assert.equal(blocked.json.busyCount, 1);
  assert.equal(blocked.json.queuedCount, 1);
  assert.deepEqual(blocked.json.tasks, [{ taskId: "t_running", sessionId: "s_run", engine: "antigravity", title: "删除这个" }]);
  assert.equal(restartCalls.length, 0);

  const accepted = await httpJson(port, "POST", "/api/app/restart", { force: true }, { Origin: origin });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.json.restarting, true);
  assert.equal(accepted.json.previousBootId, tracker.bootId);
  assert.deepEqual(accepted.json.resumableTaskIds, ["t_running", "t_queued"]);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(restartCalls.length, 1);
  assert.equal(restartCalls[0].force, true);
});

test("real detached --wait-pid process handoff closes old server and opens fresh bootId on same ephemeral port", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-handoff-"));
  const hostScript = path.join(dir, "ephemeral-host.cjs");
  const appUpdaterPath = path.resolve(__dirname, "../lib/app-updater.js");
  // Reserve a free ephemeral port cleanly before handing off to child A -> child B.
  const port = await new Promise((resolve, reject) => {
    const probe = require("node:net").createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const p = probe.address().port;
      probe.close(() => resolve(p));
    });
  });
  assert.ok(![8787, 8809].includes(port));

  fs.writeFileSync(hostScript, `
    const http = require("node:http");
    const crypto = require("node:crypto");
    const { spawn } = require("node:child_process");
    const { waitForPidExit, cleanRestartEnv } = require(${JSON.stringify(appUpdaterPath)});
    const port = Number(process.argv[2]);
    const waitArg = process.argv.find(a => a.startsWith("--wait-pid="));
    const waitPid = waitArg ? Number(waitArg.slice(11)) : null;
    const bootId = crypto.randomUUID();
    (async () => {
      if (waitPid) {
        const gone = await waitForPidExit(waitPid, { timeoutMs: 10000, pollMs: 30 });
        if (!gone) process.exit(2);
      }
      const server = http.createServer((req, res) => {
        if (req.url === "/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, bootId, pid: process.pid }));
          return;
        }
        if (req.method === "POST" && req.url === "/restart") {
          res.once("finish", () => setImmediate(() => {
            const child = spawn(process.execPath, [__filename, String(port), "--wait-pid=" + process.pid], {
              detached: true, windowsHide: true, stdio: "ignore", env: cleanRestartEnv(process.env),
            });
            child.unref();
            server.closeAllConnections();
            server.close(() => process.exit(0));
          }));
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, previousBootId: bootId }));
          return;
        }
        if (req.method === "POST" && req.url === "/stop") {
          res.once("finish", () => setImmediate(() => { server.closeAllConnections(); server.close(() => process.exit(0)); }));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404); res.end();
      });
      for (let i = 0; i < 30; i++) {
        try {
          await new Promise((yes, no) => {
            server.once("error", no);
            server.once("listening", yes);
            server.listen(port, "127.0.0.1");
          });
          break;
        } catch (err) {
          if (err.code === "EADDRINUSE" && i < 29) { await new Promise(r => setTimeout(r, 80)); continue; }
          throw err;
        }
      }
    })();
  `);

  const childA = spawn(process.execPath, [hostScript, String(port)], { windowsHide: true, stdio: "ignore" });
  const spawnedPids = new Set([childA.pid]);
  t.after(async () => {
    try { await httpJson(port, "POST", "/stop"); } catch (_) {}
    for (const pid of spawnedPids) {
      try { process.kill(pid); } catch (_) {}
    }
    for (const pid of spawnedPids) {
      await waitForPidExit(pid, { timeoutMs: 3000, pollMs: 30 });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Wait for Process A to serve /health.
  let h1 = null;
  for (let i = 0; i < 40; i++) {
    try { h1 = await httpJson(port, "GET", "/health"); if (h1.status === 200) break; } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(h1 && h1.status === 200);
  const firstBootId = h1.json.bootId;
  const firstPid = h1.json.pid;

  // Trigger restart handoff A -> B!
  const restartRes = await httpJson(port, "POST", "/restart", {});
  assert.equal(restartRes.status, 202);
  assert.equal(restartRes.json.previousBootId, firstBootId);

  // Poll /health until Process B comes up with a NEW bootId and NEW pid!
  let h2 = null;
  for (let i = 0; i < 80; i++) {
    try {
      const probe = await httpJson(port, "GET", "/health");
      if (probe.status === 200 && probe.json.bootId !== firstBootId) { h2 = probe; break; }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(h2, "Process B should start cleanly on the same port after Process A exits");
  spawnedPids.add(h2.json.pid);
  assert.notEqual(h2.json.bootId, firstBootId);
  assert.notEqual(h2.json.pid, firstPid);
  assert.equal(await waitForPidExit(firstPid, { timeoutMs: 2000, pollMs: 30 }), true);
});

test("POST /api/app/relaunch-desktop enforces same-origin, empty body, syntax gate and schedules live desktop handoff", async (t) => {
  const ws = makeTempWorkspace(t, false);
  const dataDir = path.join(ws, "data");
  const relaunchCalls = [];
  const relay = createRelay({ dataDir, noModelCalls: true, resolveEngines: () => [] });
  const tracker = createAppUpdateTracker({
    workspaceRoot: ws,
    watch: false,
    onRestart: () => {},
    onRelaunchDesktop: (opts) => { relaunchCalls.push(opts); return { scheduled: true }; },
  });
  const server = createAppServer({ relay, publicDir: path.join(ws, "v05"), port: 0, noModelCalls: true, appUpdater: tracker });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    tracker.close();
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    await relay.close({ discardWrites: true });
    fs.rmSync(ws, { recursive: true, force: true });
  });

  const health = await httpJson(port, "GET", "/api/health");
  assert.equal(health.json.appUpdate.canRelaunchDesktop, true);

  assert.equal((await httpJson(port, "POST", "/api/app/relaunch-desktop", {}, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await httpJson(port, "POST", "/api/app/relaunch-desktop", { force: true }, { Origin: origin })).status, 400);

  fs.writeFileSync(path.join(ws, "desktop/main.cjs"), "function bad( {\n");
  const badSyntax = await httpJson(port, "POST", "/api/app/relaunch-desktop", {}, { Origin: origin });
  assert.equal(badSyntax.status, 400);
  assert.equal(badSyntax.json.error, "syntax_check_failed");
  assert.equal(relaunchCalls.length, 0);

  fs.writeFileSync(path.join(ws, "desktop/main.cjs"), "'use strict';\nmodule.exports = {};\n");
  const ok = await httpJson(port, "POST", "/api/app/relaunch-desktop", {}, { Origin: origin });
  assert.equal(ok.status, 202);
  assert.equal(ok.json.scheduled, true);
  assert.equal(relaunchCalls.length, 1);
});
