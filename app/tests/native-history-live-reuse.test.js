"use strict";

// Exercise relay.send all the way through real, temporary JSONL transcripts.
// No transport, server, shell, CLI discovery or model credentials are needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
for (const api of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  cp[api] = () => { throw Error("NO_NATIVE_PROCESS"); };
}
globalThis.fetch = () => { throw Error("NO_NETWORK"); };

async function fixture(t, engine) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-live-native-"));
  const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = process.env.USERPROFILE = root;
  process.env.CODEX_HOME = path.join(root, ".codex");
  let relay;
  t.after(async () => {
    try { await relay?.close(); }
    finally {
      for (const [key, original] of Object.entries(savedHome)) {
        if (original == null) delete process.env[key]; else process.env[key] = original;
      }
      const real = fs.realpathSync(root);
      assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()));
      assert.match(path.basename(real), /^mh-live-native-/);
      fs.rmSync(real, { recursive: true, force: true });
    }
  });
  const { createRelay } = require("../lib/relay");
  const { createMemoryVault } = require("../lib/model-sources");
  const project = path.join(root, "project"), sourceRoot = path.join(root, "synthetic-" + engine);
  const codex = engine === "codex", claude = engine === "claude";
  const nativeId = claude ? randomUUID() : "exact-" + engine;
  const executionMode = codex ? "project" : "full";
  const file = codex ? path.join(sourceRoot, "rollout-synthetic.jsonl")
    : claude ? path.join(sourceRoot, "encoded-project", nativeId + ".jsonl")
    : path.join(sourceRoot, "brain", nativeId, ".system_generated", "logs", "transcript_full.jsonl");
  fs.mkdirSync(project);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const timestamp = "2026-12-08T10:00:00.000Z";
  let step = 0;
  let claudeParent = null;
  function claudeRow(role, text) {
    const type = role === "user" ? "user" : "assistant";
    const uuid = randomUUID(), parentUuid = claudeParent;
    claudeParent = uuid;
    return {
      type, uuid, parentUuid, timestamp, cwd: project, sessionId: nativeId, isSidechain: false,
      message: type === "user" ? { role: type, content: text }
        : { role: type, model: "claude-test", content: [{ type: "text", text }] },
    };
  }
  const row = (role, text) => claude ? claudeRow(role, text) : codex ? {
    timestamp, type: "event_msg", payload: { type: role + "_message", message: text },
  } : {
    step_index: step++, status: "DONE", created_at: timestamp,
    ...(role === "user" ? { type: "USER_INPUT", source: "USER_EXPLICIT",
      content: "<USER_REQUEST>\n" + text + "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>extra</ADDITIONAL_METADATA>" }
      : { type: "PLANNER_RESPONSE", source: "MODEL", content: text }),
  };
  const append = (...rows) => fs.appendFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  if (codex) append({ type: "session_meta", payload: { timestamp, id: nativeId, cwd: project } });
  append(row("user", "first question"), row("agent", "SECRET_DISK_ONLY"));

  const calls = { starts: 0, closes: 0, resumed: [], used: [], writes: 0 };
  function adapter() {
    return {
      client: { closed: false }, antigravityTransport: "native-acp",
      async start() { calls.starts++; },
      async initialize() { return { agentCapabilities: { loadSession: true } }; },
      async close() { this.client.closed = true; calls.closes++; return { exited: true, processExitConfirmed: true }; },
      async threadStart() { throw Error("NO_NEW_THREAD"); },
      async sessionNew() { throw Error("NO_NEW_SESSION"); },
      async threadResume({ threadId }) {
        this.currentThreadId = this._threadModelId = threadId;
        calls.resumed.push(threadId);
        return { thread: { id: threadId } };
      },
      async sessionLoad({ sessionId }) {
        this.sessionId = sessionId;
        calls.resumed.push(sessionId);
        return { sessionId };
      },
      async runTurn(req) {
        const parts = req.input.filter(p => p.type === "text").map(p => p.text);
        if (parts.length > 1 && parts[0] === req.text && parts[1].includes("TEXT_ATTACHMENT_BODY")) {
          calls.receivedAttachment = true;
        }
        return respond(req.threadId, parts.join(""));
      },
      async sessionPrompt(req) {
        return respond(req.sessionId, req.prompt.filter(p => p.type === "text").map(p => p.text).join("\n"));
      },
    };
  }
  function writeTurn(turnId, text, reply) {
    if (codex) {
      const message = (role, text) => ({ timestamp, type: "response_item", payload: {
        type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }],
      } });
      append(
        { timestamp, type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
        message("user", text), row("user", text), row("agent", reply), message("assistant", reply),
        { timestamp, type: "event_msg", payload: { type: "task_complete", turn_id: turnId } },
      );
      if (calls.afterComplete) append({ timestamp, ...calls.afterComplete });
    } else if (claude) {
      const user = row("user", text), answer = row("agent", reply);
      calls.changeClaudeRows?.(user, answer);
      append(user, answer);
    } else if (calls.segmented) {
      append(row("user", text), row("agent", reply.slice(0, 1)), row("agent", reply.slice(1)));
    } else append(row("user", text), row("agent", reply));
  }
  function respond(id, text) {
    calls.used.push(id);
    const turnId = "turn-" + calls.used.length, reply = "回答 — " + turnId;
    calls.duringTurn?.();
    const write = () => writeTurn(turnId, text, calls.foreignReply || reply);
    if (calls.defer) calls.flush = write;
    else write();
    return codex ? { turnId, status: "completed", completed: { id: turnId, status: "completed" }, executionEnded: true, text: reply }
      : { stopReason: "end_turn", executionEnded: true, text: reply };
  }
  const vault = createMemoryVault();
  vault.get = async () => { throw Error("NO_CREDENTIALS"); };
  relay = createRelay({
    dataDir: path.join(root, "data"), libraryHome: root, integrationEnv: {}, skillRoots: [], mcpSources: [],
    nativeHistory: { home: root, roots: { [engine]: [sourceRoot] } }, modelSourceVault: vault,
    resolveEngines: () => [], resolveProxyFingerprint: () => "fixture-proxy",
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], status: () => ({ scanning: false }),
      subscribe: () => () => {}, async close() {} },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    createCodex: adapter, createGrok: adapter,
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  if (claude) {
    relay.store.state.connections.claude = {
      id: engine, protocol: "acp", command: path.join(root, "fake-claude.exe"), args: [], enabled: true,
    };
  } else if (!codex) {
    relay.store.state.connections.antigravity = {
      id: engine, protocol: "acp", command: path.join(root, "fake-agy.exe"), args: ["acp"], enabled: true,
    };
    // The CLI may not have an IDE trajectory DB. Only MH's own linked
    // conversation is writable in this case, never arbitrary external history.
    const owned = relay.createSession({ engine, nativeId, project, executionMode });
    owned.messages.push({ id: "m-initial", role: "agent", engine, status: "completed", text: "ok", createdAt: timestamp });
  }
  const { items } = await relay.nativeHistory.list({ engine });
  const source = items.find(item => item.nativeId === nativeId);
  assert.ok(source, "synthetic source must be discoverable");
  const { session } = await relay.referenceNativeSession(source.id);
  assert.equal(relay.nativeHistoryBinding(session, engine).canResume, true);
  const save = relay.saveNow, refresh = relay.refreshNativeHistoryReference;
  let refreshing = false;
  relay.saveNow = (...args) => { if (refreshing) calls.writes++; return save(...args); };
  relay.refreshNativeHistoryReference = async (...args) => {
    refreshing = true;
    try { return await refresh(...args); } finally { refreshing = false; }
  };
  async function send({ attachText = false } = {}) {
    const options = { engine, executionMode };
    if (attachText) {
      const file = relay.addAttachment(session.id, {
        name: "note.txt", mime: "text/plain", data: Buffer.from("TEXT_ATTACHMENT_BODY").toString("base64"),
      });
      options.attachments = [file.id];
    }
    await relay.send(session.id, "下一轮 🚀 " + (calls.used.length + 1), options);
    const reply = session.messages.at(-1);
    assert.equal(reply.status, "completed", reply.error);
    assert.equal(reply.text, "回答 — turn-" + calls.used.length);
  }
  const outside = () => append(row("user", "another unrelated request"));
  return { relay, calls, file, session, send, outside, nativeId, sourceRoot };
}

test("unexpected append verifier errors are reported without raw history and never strand a completed job", async t => {
  const { relay, session, send, calls } = await fixture(t, "codex");
  const verify = relay.nativeHistory.verifyRuntimeAppend;
  relay.nativeHistory.verifyRuntimeAppend = async () => { throw Error("SECRET_DISK_ONLY"); };
  await send();
  assert.equal(session.busy, false);
  assert.equal(relay.jobs.size, 0);
  const warnings = relay.runtimeStatus().warnings;
  assert.ok(warnings.some(w => w.sessionId === session.id && w.code === "NATIVE_HISTORY_APPEND_UNVERIFIED"));
  assert.ok(!JSON.stringify(warnings).includes("SECRET_DISK_ONLY"));
  relay.nativeHistory.verifyRuntimeAppend = verify;
  await send();
  assert.equal(calls.starts, 2);
});

for (const engine of ["codex", "antigravity", "claude"]) {
  test(engine + " keeps one exact native runtime over three attributed JSONL appends", async t => {
    const { calls, session, send, nativeId, sourceRoot } = await fixture(t, engine);
    await send(); await send(); await send();
    assert.deepEqual(calls.used, [nativeId, nativeId, nativeId]);
    assert.equal(calls.starts, 1);
    assert.equal(calls.closes, 0);
    assert.deepEqual(calls.resumed, [nativeId]);
    assert.equal(calls.writes, 0, "read-side revision refresh must not fsync the full MH state");
    assert.ok(!JSON.stringify(session).includes(JSON.stringify(sourceRoot).slice(1, -1)));
    assert.ok(!JSON.stringify(session).includes("SECRET_DISK_ONLY"));
  });

  for (const mixed of [false, true]) {
    test(engine + (mixed ? " reloads a late flush mixed with an external request"
      : " reuses an exact JSONL append flushed only after relay.send resolves"), async t => {
      const { calls, file, send, outside, nativeId } = await fixture(t, engine);
      const before = fs.statSync(file).size;
      calls.defer = true;
      await send();
      assert.equal(fs.statSync(file).size, before);
      calls.defer = false;
      if (mixed) outside();
      calls.flush();
      assert.ok(fs.statSync(file).size > before);
      await send();
      assert.deepEqual(calls.used, [nativeId, nativeId]);
      assert.deepEqual(calls.resumed, mixed ? [nativeId, nativeId] : [nativeId]);
      assert.equal(calls.starts, mixed ? 2 : 1);
      assert.equal(calls.closes, mixed ? 1 : 0);
    });
  }

  for (const change of ["append between turns", "mixed append", "mismatched reply", "prefix rewrite", "file replacement"]) {
    test(engine + " reloads native history after " + change, async t => {
      const { calls, file, send, outside, nativeId } = await fixture(t, engine);
      if (change === "mixed append") calls.duringTurn = outside;
      if (change === "mismatched reply") calls.foreignReply = "not returned by this adapter";
      if (change === "prefix rewrite") calls.duringTurn = () => {
        const original = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, original.replace("SECRET_DISK_ONLY", "EDITED_DISK_ONLY"));
      };
      if (change === "file replacement") calls.duringTurn = () => {
        fs.renameSync(file, file + ".previous");
        fs.copyFileSync(file + ".previous", file);
      };
      await send();
      delete calls.duringTurn;
      delete calls.foreignReply;
      if (change === "append between turns") outside();
      await send();
      assert.deepEqual(calls.used, [nativeId, nativeId]);
      assert.deepEqual(calls.resumed, [nativeId, nativeId]);
      assert.equal(calls.closes, 1);
      assert.equal(calls.writes, 0, "external revision metadata must not force an intermediate fsync");
    });
  }
}

for (const change of ["user on an earlier branch", "assistant bypassing its user", "wrong sessionId", "wrong cwd"]) {
  test("claude reloads despite matching prompt and reply when it sees " + change, async t => {
    const { calls, file, send, nativeId } = await fixture(t, "claude");
    const [firstUser, lastAnswer] = fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    calls.changeClaudeRows = (user, answer) => {
      assert.equal(user.parentUuid, lastAnswer.uuid);
      assert.equal(answer.parentUuid, user.uuid);
      if (change === "user on an earlier branch") user.parentUuid = firstUser.uuid;
      if (change === "assistant bypassing its user") answer.parentUuid = lastAnswer.uuid;
      if (change === "wrong sessionId") answer.sessionId = randomUUID();
      if (change === "wrong cwd") answer.cwd = path.dirname(user.cwd);
    };
    await send();
    delete calls.changeClaudeRows;
    await send();
    assert.deepEqual(calls.used, [nativeId, nativeId]);
    assert.deepEqual(calls.resumed, [nativeId, nativeId]);
    assert.equal(calls.closes, 1);
  });
}

test("codex attributes the actual combined req.input text including an attachment", async t => {
  const { calls, send, nativeId } = await fixture(t, "codex");
  await send({ attachText: true });
  assert.equal(calls.receivedAttachment, true);
  await send();
  assert.deepEqual(calls.resumed, [nativeId]);
  assert.equal(calls.starts, 1);
});

test("antigravity attributes a reply split over consecutive PLANNER_RESPONSE rows", async t => {
  const { calls, send, nativeId } = await fixture(t, "antigravity");
  calls.segmented = true;
  await send(); await send();
  assert.deepEqual(calls.resumed, [nativeId]);
  assert.equal(calls.starts, 1);
});

for (const [name, event] of [
  ["another unfinished turn", { type: "event_msg", payload: { type: "task_started", turn_id: "other-turn" } }],
  ["a turn start without id", { type: "event_msg", payload: { type: "task_started" } }],
  ["an unrelated tool call", { type: "response_item", payload: { type: "function_call", name: "other", call_id: "external" } }],
]) {
  test("codex rejects " + name + " after task_complete", async t => {
    const { calls, send, nativeId } = await fixture(t, "codex");
    calls.afterComplete = event;
    await send();
    delete calls.afterComplete;
    await send();
    assert.deepEqual(calls.resumed, [nativeId, nativeId]);
    assert.equal(calls.closes, 1);
  });
}
