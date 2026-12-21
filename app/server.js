"use strict";

const fs = require("fs");
const path = require("path");
const { PROJECT_ROOT } = require("../probes/lib/constants");
const { createRelay } = require("./lib/relay");
const { createAppServer } = require("./lib/http");

const DEFAULT_PORT = 8787;
const DEFAULT_DATA_DIR = path.join(PROJECT_ROOT, ".artifacts", "app-data");
const PUBLIC_DIR = path.resolve(__dirname, "..", "v05");

function writeRuntimeInfo(dataDir, port, noModelCalls) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "runtime-server.json"), JSON.stringify({
      pid: process.pid, port, dataDir: path.resolve(dataDir), noModelCalls: Boolean(noModelCalls), startedAt: new Date().toISOString(),
    }, null, 2), "utf8");
  } catch (_) {}
}
function clearRuntimeInfo(dataDir) {
  try {
    const fp = path.join(dataDir, "runtime-server.json");
    const cur = JSON.parse(fs.readFileSync(fp, "utf8"));
    if (cur && cur.pid === process.pid) fs.unlinkSync(fp);
  } catch (_) {}
}

const HELP = `彗心（Huixin）本机工作台（127.0.0.1）

  node app/server.js
  node app/server.js --port 8787 --data-dir <dir>
  node app/server.js --public-dir <dir>
  node app/server.js --pi-runtime <Pi SDK dist/index.js>
  node app/server.js --no-model-calls

--public-dir 指定前端目录（默认 v05），也可用环境变量 AGENT_RELAY_PUBLIC_DIR。
--pi-runtime 指定可选 Pi SDK 组件入口；默认使用前端同级 runtime/pi 组件。
--no-model-calls 禁用模型调用，启动时仍会探测本机引擎和登录状态。
`;

function parseArgs(argv) {
  const out = {
    port: DEFAULT_PORT,
    dataDir: DEFAULT_DATA_DIR,
    publicDir: process.env.AGENT_RELAY_PUBLIC_DIR ? path.resolve(process.env.AGENT_RELAY_PUBLIC_DIR) : PUBLIC_DIR,
    noModelCalls: false,
    piRuntimePath: null,
    help: false,
  };
  const rest = argv.slice();
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--no-model-calls") out.noModelCalls = true;
    else if (a === "--port") out.port = Number(rest[++i]);
    else if (a.startsWith("--port=")) out.port = Number(a.slice("--port=".length));
    else if (a === "--data-dir") out.dataDir = path.resolve(rest[++i]);
    else if (a.startsWith("--data-dir=")) out.dataDir = path.resolve(a.slice("--data-dir=".length));
    else if (a === "--public-dir") out.publicDir = path.resolve(rest[++i]);
    else if (a.startsWith("--public-dir=")) out.publicDir = path.resolve(a.slice("--public-dir=".length));
    else if (a === "--pi-runtime") out.piRuntimePath = path.resolve(rest[++i]);
    else if (a.startsWith("--pi-runtime=")) out.piRuntimePath = path.resolve(a.slice("--pi-runtime=".length));
  }
  if (!Number.isFinite(out.port) || out.port <= 0) out.port = DEFAULT_PORT;
  if (!out.piRuntimePath) out.piRuntimePath = path.resolve(out.publicDir, "../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
  return out;
}

async function startApplication(args, dependencies = {}) {
  const buildRelay = dependencies.createRelay || createRelay;
  const buildServer = dependencies.createAppServer || createAppServer;
  let relay, server;
  try {
    relay = buildRelay({ dataDir: args.dataDir, usePersonalResourceDefaults: true, noModelCalls: args.noModelCalls, piRuntimePath: args.piRuntimePath,
      deferPersistenceUntilReady: true });
    server = buildServer({ relay, publicDir: args.publicDir, port: args.port, noModelCalls: args.noModelCalls });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(args.port, "127.0.0.1", resolve); });
    // HTTP admission stays closed until this first durable snapshot succeeds.
    relay.activatePersistence();
    return { relay, server };
  } catch (error) {
    if (server) { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); }
    if (relay) {
      try { relay.store.discardPendingWrites(); await relay.close({ discardWrites: true }); }
      catch (cleanupError) { error.cleanupCode = cleanupError.code || "START_CLEANUP_FAILED"; }
    }
    throw error;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { process.stdout.write(HELP); return; }
  const { relay, server } = await startApplication(args);
  const boundPort = server.address().port;
  writeRuntimeInfo(args.dataDir, boundPort, args.noModelCalls);
  process.stdout.write(`彗心（Huixin）  http://127.0.0.1:${boundPort}/\n`);
  process.stdout.write(`数据目录     ${args.dataDir}\n`);
  if (args.publicDir !== PUBLIC_DIR) process.stdout.write(`前端目录     ${args.publicDir}\n`);
  if (args.noModelCalls) process.stdout.write("模型调用已关闭（--no-model-calls）\n");
  // Failed owners/listeners must never run the legacy discovery prewarm.
  if (typeof relay.prewarmHarnesses === "function") relay.prewarmHarnesses().catch(() => {});
  if (relay.registry && typeof relay.registry.prewarmEngines === "function") relay.registry.prewarmEngines().catch(() => {});
  let shuttingDown;
  const shutdown = () => {
    if (shuttingDown) return shuttingDown;
    shuttingDown = (async () => {
      let failed = false;
      const remoteClose = (async () => {
        try { await server.closeRemoteControl(); } catch (_) { failed = true; }
      })();
      try { await relay.close({ resumeAfterRestart: !args.noModelCalls }); } catch (_) { failed = true; }
      await remoteClose;
      clearRuntimeInfo(args.dataDir);
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(error => { if (error) failed = true; resolve(); }));
      if (failed) process.stderr.write("部分运行资源未确认释放，请检查运行状态和诊断记录。\n");
      process.exit(failed ? 1 : 0);
    })();
    return shuttingDown;
  };
  process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
  if (process.platform === "win32") {
    process.on("SIGHUP", shutdown); process.on("SIGBREAK", shutdown);
  }
}

module.exports = { parseArgs, startApplication, main, HELP, DEFAULT_PORT, DEFAULT_DATA_DIR, PUBLIC_DIR };

if (require.main === module) {
  main().catch(error => { process.stderr.write(`${error.code || "MH_START_FAILED"}\n`); process.exitCode = 1; });
}
