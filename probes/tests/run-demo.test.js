"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { tmpDir } = require("./helpers");
const { parseArgs, HELP, loadState, saveState, buildHandoffText, runHandoffSequence, printTurn, nativeErrorText } = require("../run-demo");
const { requireSuccessfulTurn } = require("../lib/turn-outcome");
const { matchCodexApproval, indexFileChangeItem } = require("../lib/approval");

test("demo --help is local text and does not require authorize", () => {
  const args = parseArgs(["--help"]);
  assert.equal(args.help, true);
  assert.match(HELP, /authorize-model-calls/);
  assert.match(HELP, /never "latest"/);
});

test("resume state keeps the explicit native ID", () => {
  const file = path.join(tmpDir("state"), "s.json");
  saveState(file, { engine: "codex", project: "D:\\proj", nativeId: "thr_exact" });
  const state = loadState(file);
  assert.equal(state.engine, "codex");
  assert.equal(state.nativeId, "thr_exact");
  assert.equal(JSON.stringify(state).includes("latest"), false);
});

test("handoff stops after A fails and does not call B", async () => {
  let bCalls = 0;
  const seq = await runHandoffSequence({
    userText: "hello",
    sendA: async () => ({ ok: false, text: "partial", engine: "codex", nativeId: "t1" }),
    sendB: async () => {
      bCalls += 1;
      return { ok: true, text: "should not run" };
    },
  });
  assert.equal(seq.stopped, true);
  assert.equal(seq.b, null);
  assert.equal(bCalls, 0);
  const ok = await runHandoffSequence({
    userText: "hello",
    sendA: async () => ({ ok: true, text: "from A", engine: "codex", nativeId: "t1" }),
    sendB: async (text) => {
      assert.match(text, /from A/);
      assert.match(text, /hello/);
      return { ok: true, text: "from B" };
    },
  });
  assert.equal(ok.stopped, false);
  assert.equal(ok.b.text, "from B");
  assert.match(buildHandoffText("u", "a-out"), /a-out/);
});

test("empty completed/result is not a successful turn", () => {
  assert.equal(requireSuccessfulTurn({ completed: {}, text: "hi" }).ok, false);
  assert.equal(requireSuccessfulTurn({ result: {}, text: "hi" }).ok, false);
  assert.equal(requireSuccessfulTurn({ completed: { status: "completed" }, text: "hi" }).ok, true);
  assert.equal(requireSuccessfulTurn({ stopReason: "end_turn", text: "hi" }).ok, true);
});

test("failed native error is printed redacted and handoff does not start B", async () => {
  const secretTurn = {
    completed: {
      status: "failed",
      error: { message: "The 'gpt-6-astra' model requires a newer version of Codex. password=oops" },
    },
    status: "failed",
    text: "",
  };
  const error = nativeErrorText(secretTurn);
  assert.match(error, /gpt-6-astra/);
  assert.match(error, /newer version of Codex/);
  assert.equal(error.includes("oops"), false);
  assert.match(error, /password=\[REDACTED\]/);
  assert.equal(
    nativeErrorText({ waitError: "timed out waiting for turn/completed" }),
    "timed out waiting for turn/completed"
  );

  const chunks = [];
  const orig = process.stdout.write;
  process.stdout.write = (s) => {
    chunks.push(String(s));
    return true;
  };
  try {
    printTurn("codex", {
      engine: "codex",
      nativeId: "thr_1",
      status: "failed",
      text: "",
      error,
    });
  } finally {
    process.stdout.write = orig;
  }
  const out = chunks.join("");
  assert.match(out, /status: failed/);
  assert.match(out, /error: The 'gpt-6-astra' model requires a newer version of Codex/);
  assert.equal(out.includes("oops"), false);

  let bCalls = 0;
  const seq = await runHandoffSequence({
    userText: "hello",
    sendA: async () => ({
      ok: false,
      engine: "codex",
      nativeId: "thr_1",
      status: "failed",
      error,
      text: "",
    }),
    sendB: async () => {
      bCalls += 1;
      return { ok: true, text: "should not run" };
    },
  });
  assert.equal(seq.stopped, true);
  assert.equal(seq.b, null);
  assert.equal(bCalls, 0);
});

test("Grok prompt with result:{} is not success", async () => {
  const { GrokAcpAdapter } = require("../adapters/grok-acp");
  const adapter = new GrokAcpAdapter({ fake: true, cwd: tmpDir("g"), command: "grok" });
  await adapter.start();
  const initP = adapter.initialize();
  const initLine = JSON.parse(adapter.client.written[adapter.client.written.length - 1]);
  adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", id: initLine.id, result: { protocolVersion: 1, authMethods: [] } }));
  await initP;
  adapter.sessionId = "s1";
  const promptP = adapter.sessionPrompt({ sessionId: "s1", text: "hi" });
  const req = JSON.parse(adapter.client.written[adapter.client.written.length - 1]);
  adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }));
  const turn = await promptP;
  assert.equal(turn.failed, true);
  assert.equal(requireSuccessfulTurn(turn).ok, false);
  await adapter.close();
});
