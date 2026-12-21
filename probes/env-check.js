"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  PROJECT_ROOT,
  ARTIFACTS_ROOT,
  PROTOCOL_DIR,
  DOCS_QUERY_DATE,
  OFFICIAL_SOURCES,
  LOCAL_GROK_DOCS,
} = require("./lib/constants");
const { ensureDir, writeJson } = require("./lib/files");
const { envPresence, redact } = require("./lib/redact");
const { resolveCodex, resolveGrok, resolveNode, authFileExists } = require("./lib/resolve-cli");
const { observeLocalModels } = require("./lib/config-observe");
const { runMain, exitCodeForStatus } = require("./lib/exit");
const { isGatePass } = require("./lib/status");
const { CodexAppServerAdapter } = require("./adapters/codex-app-server");
const { GrokAcpAdapter } = require("./adapters/grok-acp");

function gitState(dir) {
  if (!fs.existsSync(path.join(dir, ".git"))) {
    return { present: false, note: "NO_GIT; will not initialize" };
  }
  const status = spawnSync("git", ["-C", dir, "status", "--short", "--branch"], { encoding: "utf8" });
  const head = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
  return {
    present: true,
    status: (status.stdout || "").trim(),
    head: (head.stdout || "").trim(),
  };
}

function listProjectRoot(dir) {
  if (!fs.existsSync(dir)) return { exists: false, entries: [] };
  const entries = fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({
    name: e.name,
    type: e.isDirectory() ? "dir" : "file",
  }));
  return { exists: true, entries };
}

function generateCodexSchema(codexCommand) {
  ensureDir(PROTOCOL_DIR);
  const out = path.join(PROTOCOL_DIR, "codex-app-server-schema");
  ensureDir(out);
  const r = spawnSync(codexCommand, ["app-server", "generate-json-schema", "--out", out], {
    encoding: "utf8",
    timeout: 60000,
    windowsHide: true,
  });
  let files = [];
  try {
    files = fs.readdirSync(out).slice(0, 50);
  } catch (_) {}
  return {
    status: r.status,
    stdout: (r.stdout || "").slice(0, 2000),
    stderr: (r.stderr || "").slice(0, 2000),
    out,
    files,
  };
}

async function handshakeCodex(codexCommand) {
  const adapter = new CodexAppServerAdapter({
    command: codexCommand,
    cwd: PROJECT_ROOT,
    onEvent: () => {},
  });
  try {
    await adapter.start();
    const init = await adapter.initialize();
    return {
      status: "PASS",
      initializeKeys: init && typeof init === "object" ? Object.keys(init) : [],
      initialize: init,
    };
  } catch (err) {
    return { status: "FAIL", error: String(err), rpcError: err.rpcError || null };
  } finally {
    await adapter.close();
  }
}

async function handshakeGrok(grokCommand) {
  const adapter = new GrokAcpAdapter({
    command: grokCommand,
    cwd: PROJECT_ROOT,
    projectRoot: PROJECT_ROOT,
    permissionMode: "default",
    onEvent: () => {},
  });
  try {
    await adapter.start();
    const init = await adapter.initialize();
    let auth = null;
    let authError = null;
    try {
      auth = await adapter.authenticate();
    } catch (err) {
      authError = String(err);
    }
    return {
      status: authError ? "BLOCKED" : "PASS",
      initializeKeys: init && typeof init === "object" ? Object.keys(init) : [],
      protocolVersion: init && init.protocolVersion,
      agentCapabilities: init && (init.agentCapabilities || init.capabilities),
      authMethods: ((init && init.authMethods) || []).map((m) => m.id || m),
      authMethodUsed: auth && auth.methodId,
      authError,
    };
  } catch (err) {
    return { status: "FAIL", error: String(err), rpcError: err.rpcError || null };
  } finally {
    await adapter.close();
  }
}

async function main() {
  const handshake = process.argv.includes("--handshake");
  ensureDir(ARTIFACTS_ROOT);
  const node = resolveNode();
  const python = spawnSync("python", ["--version"], { encoding: "utf8" });
  const codex = resolveCodex();
  const grok = resolveGrok();
  const report = {
    generatedAt: new Date().toISOString(),
    docsQueryDate: DOCS_QUERY_DATE,
    officialSources: OFFICIAL_SOURCES,
    localGrokDocs: Object.fromEntries(
      Object.entries(LOCAL_GROK_DOCS).map(([k, p]) => [k, { path: p, exists: fs.existsSync(p) }])
    ),
    process: {
      cwd: process.cwd(),
      projectRoot: PROJECT_ROOT,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
    },
    project: {
      listing: listProjectRoot(PROJECT_ROOT),
      git: gitState(PROJECT_ROOT),
      uiReference: {
        inProject: fs.existsSync(path.join(PROJECT_ROOT, "ui-reference.png")),
        inDownloads: fs.existsSync(path.join(os.homedir(), "Downloads", "ui-reference.png")),
        note: "Phase 0 does not implement UI; screenshot was not found and was not viewed.",
      },
    },
    runtimes: {
      node,
      python: {
        found: python.status === 0,
        version: ((python.stdout || python.stderr || "")).trim(),
      },
      powershell: process.env.PSModulePath ? "present" : "unknown",
    },
    envPresence: envPresence(["XAI_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "GROK_CODE_XAI_API_KEY"]),
    authFilesExist: {
      grokAuthJson: authFileExists(path.join(".grok", "auth.json")),
      codexAuthJson: authFileExists(path.join(".codex", "auth.json")),
      note: "Existence and size only; contents not read.",
    },
    cli: { codex, grok },
    localConfigObserved: observeLocalModels(),
    schema: null,
    handshake: { ran: handshake, codex: { status: "NOT_RUN" }, grok: { status: "NOT_RUN" } },
    distinctions: {
      installed: {
        codex: Boolean(codex.found),
        grok: Boolean(grok.found),
      },
      authenticated: {
        codex: /logged in/i.test(((codex.loginStatus && (codex.loginStatus.stdout || codex.loginStatus.stderr)) || "")),
        grok: "unknown until ACP authenticate or live turn",
      },
      modelPermission: "NOT_RUN",
      realTask: "NOT_RUN",
    },
  };

  if (codex.found) {
    try {
      report.schema = generateCodexSchema(codex.spawnCommand);
    } catch (err) {
      report.schema = { status: "FAIL", error: String(err) };
    }
  }

  if (handshake) {
    if (codex.found) report.handshake.codex = await handshakeCodex(codex.spawnCommand);
    else report.handshake.codex = { status: "BLOCKED", error: "codex CLI not found" };
    if (grok.found) report.handshake.grok = await handshakeGrok(grok.spawnCommand);
    else report.handshake.grok = { status: "BLOCKED", error: "grok CLI not found" };
    if (report.handshake.grok.status === "PASS") {
      report.distinctions.authenticated.grok = true;
    } else if (report.handshake.grok.status === "BLOCKED") {
      report.distinctions.authenticated.grok = false;
    }
  }

  const outJson = path.join(ARTIFACTS_ROOT, "env-check.json");
  writeJson(outJson, redact(report));
  const outMd = path.join(ARTIFACTS_ROOT, "env-check.md");
  const md = [
    "# Phase 0 env-check",
    "",
    `- generatedAt: ${report.generatedAt}`,
    `- docsQueryDate: ${DOCS_QUERY_DATE}`,
    `- projectRoot: ${PROJECT_ROOT}`,
    `- git: ${report.project.git.present ? "yes" : "NO_GIT"}`,
    `- node: ${report.runtimes.node.version}`,
    `- python: ${report.runtimes.python.version}`,
    `- codex: ${report.cli.codex.versionText} found=${report.cli.codex.found}`,
    `- grok: ${report.cli.grok.versionText} found=${report.cli.grok.found}`,
    `- ui-reference.png: project=${report.project.uiReference.inProject} downloads=${report.project.uiReference.inDownloads}`,
    `- handshake ran: ${handshake}`,
    `- handshake.codex: ${report.handshake.codex.status}`,
    `- handshake.grok: ${report.handshake.grok.status}`,
    `- localConfigObserved.grok.status: ${report.localConfigObserved.grok.status}`,
    `- localConfigObserved.codex.status: ${report.localConfigObserved.codex.status}`,
    "",
    "Auth file contents were not read. Live model turns were not executed by this command.",
    "Handshake PASS is not model permission and not a real task.",
    "",
  ].join("\n");
  fs.writeFileSync(outMd, md, "utf8");
  process.stdout.write(`${outJson}\n${outMd}\n`);
  if (!handshake) return 0;
  const hs = [report.handshake.codex.status, report.handshake.grok.status];
  if (hs.every(isGatePass)) return 0;
  return exitCodeForStatus(hs.includes("FAIL") ? "FAIL" : hs.includes("BLOCKED") ? "BLOCKED" : "NOT_RUN");
}

runMain(main);
