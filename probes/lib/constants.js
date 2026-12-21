"use strict";

const path = require("path");
const os = require("os");

const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const PROBES_ROOT = path.resolve(__dirname, "..");
const ARTIFACTS_ROOT = path.join(PROJECT_ROOT, ".artifacts", "phase-0");
const TEST_PROJECT = path.join(ARTIFACTS_ROOT, "test-project");
const PROTOCOL_DIR = path.join(ARTIFACTS_ROOT, "protocol");
const RUNS_DIR = path.join(ARTIFACTS_ROOT, "runs");
const BATCHES_DIR = path.join(ARTIFACTS_ROOT, "batches");

const DOCS_QUERY_DATE = "2026-09-09";

const OFFICIAL_SOURCES = {
  codexAppServer: "https://developers.openai.com/codex/app-server",
  codexAuth: "https://developers.openai.com/codex/auth",
  grokHeadless: "https://docs.x.ai/build/cli/headless-scripting",
  acpOverview: "https://agentclientprotocol.com/protocol/overview",
  acpSlash: "https://agentclientprotocol.com/protocol/v1/slash-commands",
};

const LOCAL_GROK_DOCS = {
  headless: path.join(os.homedir(), ".grok", "docs", "user-guide", "14-headless-mode.md"),
  agent: path.join(os.homedir(), ".grok", "docs", "user-guide", "15-agent-mode.md"),
  permissions: path.join(os.homedir(), ".grok", "docs", "user-guide", "22-permissions-and-safety.md"),
};

const KNOWN_CODEX_PATHS = [
  path.join(os.homedir(), "AppData", "Roaming", "npm", "codex.cmd"),
  path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules", "@openai", "codex", "bin", "codex.js"),
  path.join(
    os.homedir(),
    "AppData",
    "Roaming",
    "npm",
    "node_modules",
    "@openai",
    "codex",
    "node_modules",
    "@openai",
    "codex-win32-x64",
    "vendor",
    "x86_64-pc-windows-msvc",
    "bin",
    "codex.exe"
  ),
];

const KNOWN_GROK_PATHS = [
  path.join(os.homedir(), ".grok", "bin", "grok.exe"),
];

const CLIENT_INFO = {
  name: "agent-relay-phase0",
  title: "彗心（Huixin）",
  version: "0.1.0",
};

const LIVE_LIMITS = {
  maxModelTurnsPerEngine: 7,
  maxHandoffTurns: 2,
  maxTotalModelTurns: 16,
  handshakeTimeoutMs: 45_000,
  turnTimeoutMs: 180_000,
  interruptWaitMs: 45_000,
  resumeTimeoutMs: 180_000,
  processIdleTimeoutMs: 20_000,
  stopOnConsecutiveFailures: 3,
};

// Probe budgets bound experiments; ordinary user turns have no wall-clock cap.
// Handshake/start/interrupt RPCs retain their separate communication deadlines.
const RUNTIME_LIMITS = { turnTimeoutMs: 0 };

const STATUSES = ["PASS", "FAIL", "BLOCKED", "NOT_RUN", "UNSUPPORTED", "PENDING_VERIFY"];

module.exports = {
  PROJECT_ROOT,
  PROBES_ROOT,
  ARTIFACTS_ROOT,
  TEST_PROJECT,
  PROTOCOL_DIR,
  RUNS_DIR,
  BATCHES_DIR,
  DOCS_QUERY_DATE,
  OFFICIAL_SOURCES,
  LOCAL_GROK_DOCS,
  KNOWN_CODEX_PATHS,
  KNOWN_GROK_PATHS,
  CLIENT_INFO,
  LIVE_LIMITS,
  RUNTIME_LIMITS,
  STATUSES,
};
