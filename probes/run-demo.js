"use strict";

const fs = require("fs");
const path = require("path");
const { resolveCodex, resolveGrok } = require("./lib/resolve-cli");
const { CodexAppServerAdapter } = require("./adapters/codex-app-server");
const { GrokAcpAdapter } = require("./adapters/grok-acp");
const { CODEX_THREAD_START_PARAMS } = require("./lib/approval");
const { requireSuccessfulTurn } = require("./lib/turn-outcome");
const { writeJson } = require("./lib/files");
const { runMain } = require("./lib/exit");
const { redactString } = require("./lib/redact");

const HELP = `彗心（Huixin）demo (read-only chat / Codex→Grok handoff)

  node probes/run-demo.js --help
  node probes/run-demo.js send --engine codex|grok --project <dir> --text <msg> --state <file> --authorize-model-calls
  node probes/run-demo.js resume --state <file> --text <msg> --authorize-model-calls
  node probes/run-demo.js handoff --project <dir> --text <msg> --state <file> --authorize-model-calls

--help does not start a CLI or call a model.
Real calls require --authorize-model-calls. Resume uses the native ID in --state, never "latest".
Handoff runs Codex then Grok; if Codex fails, Grok is not started.
`;

function parseArgs(argv) {
  const out = { cmd: null, engine: null, project: null, text: null, state: null, authorize: false, help: false };
  const rest = argv.slice();
  if (rest.includes("--help") || rest.includes("-h") || rest[0] === "help") out.help = true;
  if (rest.includes("--authorize-model-calls")) out.authorize = true;
  if (rest[0] && !rest[0].startsWith("-")) out.cmd = rest.shift();
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--engine") out.engine = rest[++i];
    else if (a.startsWith("--engine=")) out.engine = a.slice("--engine=".length);
    else if (a === "--project") out.project = rest[++i];
    else if (a.startsWith("--project=")) out.project = a.slice("--project=".length);
    else if (a === "--text") out.text = rest[++i];
    else if (a.startsWith("--text=")) out.text = a.slice("--text=".length);
    else if (a === "--state") out.state = rest[++i];
    else if (a.startsWith("--state=")) out.state = a.slice("--state=".length);
  }
  return out;
}

function loadState(file) {
  if (!file || !fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function saveState(file, data) {
  if (!file) throw new Error("--state is required");
  writeJson(file, {
    engine: data.engine,
    project: data.project,
    nativeId: data.nativeId,
    updatedAt: new Date().toISOString(),
  });
}

function buildHandoffText(userText, aText) {
  return [
    "The previous agent (Codex) already answered. Use its output; do not ask the user to paste it.",
    "User request:",
    userText,
    "",
    "Codex output:",
    aText || "(empty)",
  ].join("\n");
}

function nativeIdFromCodex(result) {
  if (!result) return null;
  if (result.thread && result.thread.id) return result.thread.id;
  if (result.threadId) return result.threadId;
  if (result.id) return result.id;
  return null;
}

function nativeErrorText(turn) {
  if (!turn) return null;
  const completedErr = turn.completed && turn.completed.error;
  const raw =
    (completedErr && typeof completedErr === "object" && completedErr.message) ||
    (typeof completedErr === "string" && completedErr) ||
    turn.waitError ||
    (turn.error && typeof turn.error === "object" && turn.error.message) ||
    (typeof turn.error === "string" && turn.error) ||
    null;
  if (raw == null || raw === "") return null;
  return redactString(String(raw));
}

function printTurn(label, info) {
  process.stdout.write(`=== ${label} ===\n`);
  process.stdout.write(`engine: ${info.engine}\n`);
  process.stdout.write(`nativeId: ${info.nativeId || "(none)"}\n`);
  process.stdout.write(`status: ${info.status || "(unconfirmed)"}\n`);
  if (info.error) process.stdout.write(`error: ${info.error}\n`);
  process.stdout.write("---\n");
  process.stdout.write(`${info.text || ""}\n`);
}

async function runCodex(project, text, nativeId) {
  const cli = resolveCodex();
  if (!cli.found) throw new Error("codex CLI not found");
  const adapter = new CodexAppServerAdapter({
    command: cli.spawnCommand,
    cwd: project,
    args: ["app-server", "--listen", "stdio://", "-c", "skip_git_repo_check=true"],
  });
  try {
    await adapter.start();
    await adapter.initialize();
    let id = nativeId;
    if (id) {
      await adapter.threadResume({ threadId: id, sandbox: "read-only" });
    } else {
      const started = await adapter.threadStart({
        cwd: project,
        ...CODEX_THREAD_START_PARAMS,
        sandbox: "read-only",
      });
      id = nativeIdFromCodex(started);
      if (!id) throw new Error("Codex thread/start returned no id");
    }
    const turn = await adapter.runTurn({ threadId: id, text });
    const term = requireSuccessfulTurn(turn);
    return {
      engine: "codex",
      nativeId: id,
      text: turn.text,
      status: turn.status || (turn.completed && turn.completed.status) || null,
      error: nativeErrorText(turn),
      ok: term.ok,
      term,
    };
  } finally {
    await adapter.close();
  }
}

async function runGrok(project, text, nativeId) {
  const cli = resolveGrok();
  if (!cli.found) throw new Error("grok CLI not found");
  const adapter = new GrokAcpAdapter({
    command: cli.spawnCommand,
    cwd: project,
    projectRoot: project,
    fsWriteMode: "deny",
  });
  try {
    await adapter.start();
    await adapter.initialize();
    if (adapter.pickAuthMethod()) await adapter.authenticate();
    let id = nativeId;
    if (id) {
      await adapter.sessionLoad({ sessionId: id, cwd: project });
    } else {
      const created = await adapter.sessionNew({ cwd: project, yoloMode: false });
      id = created && created.sessionId;
      if (!id) throw new Error("Grok session/new returned no sessionId");
    }
    const turn = await adapter.sessionPrompt({ sessionId: id, text });
    const term = requireSuccessfulTurn(turn);
    return {
      engine: "grok",
      nativeId: id,
      text: turn.text,
      status: turn.stopReason || null,
      error: nativeErrorText(turn),
      ok: term.ok,
      term,
    };
  } finally {
    await adapter.close();
  }
}

async function sendOne(engine, project, text, nativeId) {
  if (engine === "codex") return runCodex(project, text, nativeId);
  if (engine === "grok") return runGrok(project, text, nativeId);
  throw new Error(`unknown engine: ${engine}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (!args.cmd) {
    process.stdout.write(HELP);
    return 1;
  }
  if (!args.authorize) {
    process.stderr.write("Refusing model calls without --authorize-model-calls\n");
    return 3;
  }
  if (!args.text) {
    process.stderr.write("--text is required\n");
    return 1;
  }
  if (!args.state) {
    process.stderr.write("--state is required (explicit native id store; no latest)\n");
    return 1;
  }

  if (args.cmd === "send") {
    if (!args.engine || !args.project) {
      process.stderr.write("send requires --engine and --project\n");
      return 1;
    }
    const project = path.resolve(args.project);
    const result = await sendOne(args.engine, project, args.text, null);
    printTurn(args.engine, result);
    saveState(args.state, { engine: result.engine, project, nativeId: result.nativeId });
    return result.ok ? 0 : 2;
  }

  if (args.cmd === "resume") {
    const state = loadState(args.state);
    if (!state || !state.engine || !state.project || !state.nativeId) {
      process.stderr.write("state file must contain engine, project, nativeId\n");
      return 1;
    }
    const result = await sendOne(state.engine, path.resolve(state.project), args.text, state.nativeId);
    printTurn(state.engine, result);
    saveState(args.state, { engine: result.engine, project: state.project, nativeId: result.nativeId });
    return result.ok ? 0 : 2;
  }

  if (args.cmd === "handoff") {
    if (!args.project) {
      process.stderr.write("handoff requires --project\n");
      return 1;
    }
    const project = path.resolve(args.project);
    const seq = await runHandoffSequence({
      userText: args.text,
      sendA: async (userText) => {
        const a = await sendOne("codex", project, userText, null);
        printTurn("codex", a);
        saveState(args.state, { engine: "codex", project, nativeId: a.nativeId });
        return a;
      },
      sendB: async (text) => {
        const b = await sendOne("grok", project, text, null);
        printTurn("grok", b);
        saveState(args.state, { engine: "grok", project, nativeId: b.nativeId });
        return b;
      },
    });
    if (seq.stopped) {
      process.stderr.write("Codex step failed; not starting Grok\n");
      return 2;
    }
    return seq.b && seq.b.ok ? 0 : 2;
  }

  process.stderr.write(`unknown command: ${args.cmd}\n`);
  return 1;
}

module.exports = {
  HELP,
  parseArgs,
  loadState,
  saveState,
  buildHandoffText,
  runHandoffSequence,
  printTurn,
  nativeErrorText,
};

async function runHandoffSequence({ sendA, sendB, userText }) {
  const a = await sendA(userText);
  if (!a || !a.ok) return { a, b: null, stopped: true };
  const b = await sendB(buildHandoffText(userText, a.text));
  return { a, b, stopped: false };
}

if (require.main === module) {
  runMain(main);
}
