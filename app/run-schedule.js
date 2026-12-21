"use strict";

/*
 * 彗心无头定时任务单次执行入口（由 Windows 任务计划程序静默唤醒，关闭应用后也能按时干活）：
 *   node app/run-schedule.js --schedule-id=<id> --data-dir=<dir> [--pi-runtime=<path>]
 *
 * 执行策略：
 * 1. 先探测同一 dataDir 是否已有存活的本机彗心服务（runtime-server.json / standalone-instance.json）；
 *    若服务已在运行，直接 POST /api/schedules/:id/run { trigger: "schedule" }，界面实时可见且零状态冲突。
 * 2. 若本机彗心服务未运行（软件已关闭或刚开机），进程内无头启动 createRelay({ dataDir })，
 *    自动以无人值守自主执行模式（full）派发并等待任务/团队工作流结束、落盘后干净退出。
 */

const fs = require("fs");
const http = require("http");
const path = require("path");
const { createRelay } = require("./lib/relay");

const MAX_WAIT_MS = 45 * 60_000;
const TERMINAL_RUN = new Set(["completed", "failed", "cancelled", "interrupted", "skipped"]);

function parseArgs(argv) {
  const out = { scheduleId: "", dataDir: "", piRuntimePath: null, timeoutMs: MAX_WAIT_MS };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--schedule-id") out.scheduleId = String(argv[++i] || "").trim();
    else if (a.startsWith("--schedule-id=")) out.scheduleId = a.slice("--schedule-id=".length).trim();
    else if (a === "--data-dir") out.dataDir = path.resolve(String(argv[++i] || ""));
    else if (a.startsWith("--data-dir=")) out.dataDir = path.resolve(a.slice("--data-dir=".length));
    else if (a === "--pi-runtime") out.piRuntimePath = path.resolve(String(argv[++i] || ""));
    else if (a.startsWith("--pi-runtime=")) out.piRuntimePath = path.resolve(a.slice("--pi-runtime=".length));
    else if (a.startsWith("--timeout-ms=")) {
      const n = Number(a.slice("--timeout-ms=".length));
      if (Number.isFinite(n) && n > 1000) out.timeoutMs = n;
    }
  }
  return out;
}

function appendLog(dataDir, line) {
  try {
    const dir = path.join(dataDir, "logs");
    fs.mkdirSync(dir, { recursive: true });
    const fp = path.join(dir, "schedule-runner.log");
    const stamp = new Date().toISOString();
    fs.appendFileSync(fp, `[${stamp}] ${line}\n`, "utf8");
  } catch (_) {}
}

function httpJson(port, method, urlPath, body, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = { Host: `127.0.0.1:${port}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = http.request({ hostname: "127.0.0.1", port, path: urlPath, method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("timeout", () => req.destroy(new Error("HTTP_TIMEOUT")));
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

function candidatePorts(dataDir) {
  const ports = [];
  const tryFile = (fp) => {
    try {
      const obj = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (obj && Number.isInteger(obj.port) && obj.port > 0 && !ports.includes(obj.port)) {
        if (!obj.dataDir || path.resolve(obj.dataDir).toLowerCase() === path.resolve(dataDir).toLowerCase()) {
          ports.push(obj.port);
        }
      }
    } catch (_) {}
  };
  tryFile(path.join(dataDir, "runtime-server.json"));
  tryFile(path.join(path.dirname(dataDir), "standalone-instance.json"));
  return ports;
}

async function tryTriggerLiveServer(dataDir, scheduleId) {
  for (const port of candidatePorts(dataDir)) {
    try {
      const probe = await httpJson(port, "GET", `/api/schedules/${encodeURIComponent(scheduleId)}`);
      if (probe.status === 200 && probe.json && probe.json.id === scheduleId) {
        const res = await httpJson(port, "POST", `/api/schedules/${encodeURIComponent(scheduleId)}/run`, { trigger: "schedule" }, 10_000);
        if (res.status >= 200 && res.status < 300) {
          return { delegated: true, port, run: res.json && res.json.run };
        }
      }
    } catch (_) {}
  }
  return { delegated: false };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runHeadless(args, deps = {}) {
  const { scheduleId, dataDir, piRuntimePath, timeoutMs } = args;
  if (!scheduleId || !dataDir) throw new Error("缺少 --schedule-id 或 --data-dir 参数");

  const buildRelay = deps.createRelay || createRelay;
  const lockWaitMs = Number.isFinite(deps.lockWaitMs) ? deps.lockWaitMs : 10 * 60_000;
  const lockRetryMs = Number.isFinite(deps.lockRetryMs) ? deps.lockRetryMs : 2500;
  const deadline = Date.now() + lockWaitMs;

  let relay = null;
  while (!relay) {
    const delegated = deps.skipLiveProbe ? { delegated: false } : await tryTriggerLiveServer(dataDir, scheduleId);
    if (delegated.delegated) {
      appendLog(dataDir, `delegated schedule=${scheduleId} -> live server :${delegated.port} status=${delegated.run && delegated.run.status}`);
      return delegated;
    }
    try {
      relay = buildRelay({
        dataDir,
        usePersonalResourceDefaults: true,
        noModelCalls: false,
        piRuntimePath: piRuntimePath || path.resolve(__dirname, "..", "runtime", "pi", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
        schedules: { timer: false, osSync: false },
      });
    } catch (err) {
      const busyLock = err && (err.code === "STORE_ALREADY_OWNED" || err.code === "STORE_OWNER_UNCONFIRMED");
      if (!busyLock || Date.now() >= deadline) throw err;
      appendLog(dataDir, `dataDir locked (${err.code}) for schedule=${scheduleId}, waiting to retry...`);
      await sleep(lockRetryMs + Math.floor(Math.random() * 600));
    }
  }

  try {
    let rec;
    try { rec = relay.getSchedule(scheduleId); } catch (_) {
      appendLog(dataDir, `schedule=${scheduleId} not found, exit`);
      return { missing: true };
    }
    if (!rec.enabled) {
      appendLog(dataDir, `schedule=${scheduleId} disabled, skip`);
      return { skipped: true, reason: "disabled" };
    }
    const result = relay.runSchedule(scheduleId, { trigger: "schedule" });
    const run = result && result.run;
    appendLog(dataDir, `headless start schedule=${scheduleId} run=${run && run.id} status=${run && run.status}`);
    if (!run || TERMINAL_RUN.has(run.status)) {
      return { headless: true, run };
    }

    const finalRun = await new Promise((resolve) => {
      let done = false;
      let poll = null;
      let timer = null;
      const unsubs = [];
      const finish = (latest) => {
        if (done) return;
        done = true;
        if (poll) clearInterval(poll);
        if (timer) clearTimeout(timer);
        for (const u of unsubs) { try { u(); } catch (_) {} }
        resolve(latest);
      };
      const check = () => {
        try {
          if (relay._schedules && typeof relay._schedules.reconcileAll === "function") relay._schedules.reconcileAll();
          const cur = relay.getSchedule(scheduleId);
          const found = (cur.runs || []).find((r) => r.id === run.id) || cur.lastRun;
          if (!found || TERMINAL_RUN.has(found.status)) finish(found || run);
        } catch (_) {
          finish(run);
        }
      };
      if (typeof relay.subscribeTaskSettled === "function") unsubs.push(relay.subscribeTaskSettled(check));
      if (typeof relay.subscribeWorkflows === "function") unsubs.push(relay.subscribeWorkflows(check));
      poll = setInterval(check, 2000);
      timer = setTimeout(() => {
        appendLog(dataDir, `headless timeout schedule=${scheduleId} run=${run.id}`);
        check();
        finish(run);
      }, timeoutMs || MAX_WAIT_MS);
      check();
    });

    if (typeof relay.saveNow === "function") relay.saveNow();
    appendLog(dataDir, `headless done schedule=${scheduleId} run=${finalRun && finalRun.id} status=${finalRun && finalRun.status} error=${finalRun && finalRun.error || ""}`);
    return { headless: true, run: finalRun };
  } finally {
    try { await relay.close(); } catch (_) {}
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  runHeadless(args)
    .then(() => process.exit(0))
    .catch((err) => {
      if (args.dataDir) appendLog(args.dataDir, `fatal schedule=${args.scheduleId} err=${err && err.stack || err}`);
      process.stderr.write(String(err && err.message || err) + "\n");
      process.exit(1);
    });
}

module.exports = { parseArgs, tryTriggerLiveServer, runHeadless };
