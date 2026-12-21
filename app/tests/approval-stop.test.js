"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("path");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("APPROVAL_FIXTURE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("APPROVAL_FIXTURE_NO_EXTERNAL_FETCH"); };
const { tmpDir, waitUntil, lastJson, parseWritten, replyMethod, cleanupFakeSend } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { createMemoryVault } = require("../lib/model-sources");

function isolatedRelay(t, prefix, factories) {
  const dataDir = tmpDir(prefix), home = path.join(dataDir, "empty-home");
  const rows = [{ id: "codex", found: true, versionText: "synthetic" }, { id: "grok", found: true, versionText: "synthetic" }];
  const scanner = { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
    status: () => ({ scanning: false }), readLocalAuthAsync: async () => ({ status: "unknown" }), async close() {} };
  let credentialReads = 0;
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error("APPROVAL_FIXTURE_NO_CREDENTIAL_READ"); };
  const relay = createRelay({ dataDir, resolveEngines: () => rows, harnessScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, libraryHome: home,
    skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) }, ...factories });
  t.after(async () => {
    await relay.close();
    assert.equal(credentialReads, 0);
    const target = path.resolve(dataDir), relative = path.relative(path.resolve(os.tmpdir()), target);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.ok(path.basename(target).startsWith("agent-relay-app-" + prefix + "-"));
    fs.rmSync(target, { recursive: true, force: true });
  });
  return relay;
}

function attachFakeCodex(holder) {
  return (opts) => {
    const adapter = new CodexAppServerAdapter({
      fake: true,
      cwd: opts.cwd,
      command: "codex",
      onEvent: opts.onEvent,
      onApproval: opts.onApproval,
    });
    holder.adapter = adapter;
    return adapter;
  };
}

async function handshakeTurn(holder, answered) {
  await waitUntil(() => holder.adapter && holder.adapter.client, 2000);
  const adapter = holder.adapter;
  await replyMethod(adapter, "initialize", { userAgent: "test" }, answered);
  await replyMethod(adapter, "thread/start", { thread: { id: "thr_1" } }, answered);
  await replyMethod(adapter, "turn/start", { turn: { id: "u1", status: "inProgress" } }, answered);
}

function ingestApproval(adapter, id, extra) {
  adapter.client.ingestLine(JSON.stringify({
    id,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thr_1",
      turnId: "u1",
      itemId: "c1",
      command: "ls",
      ...(extra || {}),
    },
  }));
}

function completeTurn(adapter, status) {
  adapter.client.ingestLine(JSON.stringify({
    method: "turn/completed",
    params: { threadId: "thr_1", turn: { id: "u1", status } },
  }));
}

test("approval allow and reject bind to the original request and ignore a second click", async (t) => {
  const holder = {};
  const answered = new Set();
  const relay = isolatedRelay(t, "appr", {
    createCodex: attachFakeCodex(holder),
  });
  const session = relay.createSession({ project: path.join(relay.store.dataDir, "proj"), engine: "codex" });
  const sendP = relay.send(session.id, "read file");
  try {
    await handshakeTurn(holder, answered);
    ingestApproval(holder.adapter, 70);
    await waitUntil(() => {
      const last = relay.getSession(session.id).messages[1];
      return last && last.approvals && last.approvals[0] && last.approvals[0].status === "pending";
    });
    const pending = relay.getSession(session.id).messages[1].approvals[0];
    assert.equal(pending.requestId, 70);
    assert.match(pending.command, /ls/);
    const card = relay.respondApproval(session.id, pending.id, "allow_once");
    assert.equal(card.status, "accepted");
    assert.throws(() => relay.respondApproval(session.id, pending.id, "reject"), /已处理/);
    await waitUntil(() => parseWritten(holder.adapter).some((x) => x.msg.id === 70 && x.msg.result && x.msg.result.decision === "accept"));
    completeTurn(holder.adapter, "completed");
    await sendP;
  } finally {
    await cleanupFakeSend(holder, sendP);
  }

  const holder2 = {};
  const answered2 = new Set();
  const relay2 = isolatedRelay(t, "appr2", {
    createCodex: attachFakeCodex(holder2),
  });
  const s2 = relay2.createSession({ project: path.join(relay2.store.dataDir, "p"), engine: "codex" });
  const send2 = relay2.send(s2.id, "no");
  try {
    await handshakeTurn(holder2, answered2);
    ingestApproval(holder2.adapter, 71);
    await waitUntil(() => (relay2.getSession(s2.id).messages[1].approvals || [])[0]);
    const p2 = relay2.getSession(s2.id).messages[1].approvals[0];
    relay2.respondApproval(s2.id, p2.id, "reject");
    await waitUntil(() => parseWritten(holder2.adapter).some((x) => x.msg.id === 71 && x.msg.result && x.msg.result.decision === "decline"));
    completeTurn(holder2.adapter, "completed");
    await send2;
  } finally {
    await cleanupFakeSend(holder2, send2);
  }
});

test("stop settles pending approval before interrupt", async (t) => {
  const holder = {};
  const answered = new Set();
  const relay = isolatedRelay(t, "stop", {
    createCodex: attachFakeCodex(holder),
  });
  const session = relay.createSession({ project: path.join(relay.store.dataDir, "proj"), engine: "codex" });
  const sendP = relay.send(session.id, "hi");
  try {
    await handshakeTurn(holder, answered);
    ingestApproval(holder.adapter, 70);
    await waitUntil(() => (relay.getSession(session.id).messages[1].approvals || [])[0]);
    const stopP = relay.stop(session.id);
    await replyMethod(holder.adapter, "turn/interrupt", {}, answered);
    await stopP;
    const lines = parseWritten(holder.adapter).map((x) => x.msg);
    const declineIdx = lines.findIndex((m) => m.id === 70 && m.result && m.result.decision === "decline");
    const interruptIdx = lines.findIndex((m) => m.method === "turn/interrupt");
    assert.ok(declineIdx >= 0, "expected decline of the original approval request");
    assert.ok(interruptIdx > declineIdx, "interrupt must come after approval is released");
    ingestApproval(holder.adapter, 71);
    await waitUntil(() => parseWritten(holder.adapter).some((x) => x.msg.id === 71 && x.msg.result && x.msg.result.decision === "decline"));
    assert.equal((relay.getSession(session.id).messages[1].approvals || []).filter((a) => a.status === "pending").length, 0);
    completeTurn(holder.adapter, "interrupted");
    await sendP;
    const last = relay.getSession(session.id).messages[1];
    assert.equal(last.approvals[0].status, "declined");
    assert.equal(last.status, "interrupted");
    assert.equal(relay.getSession(session.id).stopState, null);
  } finally {
    await cleanupFakeSend(holder, sendP);
  }
});

test("adapter UI callback accepts without expectedApproval; without callback still declines", async () => {
  const cwd = tmpDir("cb");
  const adapter = new CodexAppServerAdapter({
    fake: true,
    cwd,
    command: "codex",
    onApproval: async () => "accept",
  });
  await adapter.start();
  adapter.client.ingestLine(JSON.stringify({
    id: 70,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "t1", turnId: "u1", itemId: "x", command: "ls" },
  }));
  await waitUntil(() => adapter.client.written.some((line) => {
    const msg = JSON.parse(line);
    return msg.id === 70 && msg.result;
  }));
  const accepted = adapter.client.written.map((l) => JSON.parse(l)).find((m) => m.id === 70);
  assert.equal(accepted.result.decision, "accept");
  await adapter.close();

  const plain = new CodexAppServerAdapter({ fake: true, cwd, command: "codex" });
  await plain.start();
  plain.client.ingestLine(JSON.stringify({
    id: 71,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "t1", turnId: "u1", itemId: "x", command: "ls" },
  }));
  await waitUntil(() => plain.client.written.some((line) => {
    const msg = JSON.parse(line);
    return msg.id === 71 && msg.result;
  }));
  const declined = plain.client.written.map((l) => JSON.parse(l)).find((m) => m.id === 71);
  assert.equal(declined.result.decision, "decline");
  await plain.close();
});

test("Grok UI permission selects allow_once and does not upgrade to allow_always", async () => {
  const cwd = tmpDir("gperm");
  const adapter = new GrokAcpAdapter({
    fake: true,
    cwd,
    projectRoot: cwd,
    command: "grok",
    onPermission: async ({ options }) => {
      const once = options.find((o) => o.kind === "allow_once");
      return { outcome: { outcome: "selected", optionId: once.optionId } };
    },
  });
  await adapter.start();
  adapter.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "session/request_permission",
    params: {
      sessionId: "s1",
      options: [
        { optionId: "always", kind: "allow_always" },
        { optionId: "once", kind: "allow_once" },
        { optionId: "rej", kind: "reject_once" },
      ],
    },
  }));
  await waitUntil(() => adapter.client.written.some((line) => JSON.parse(line).id === 3));
  const msg = lastJson(adapter);
  assert.equal(msg.result.outcome.outcome, "selected");
  assert.equal(msg.result.outcome.optionId, "once");
  await adapter.close();
});

test("Grok without allow_once cannot upgrade a one-shot request to native always permission", async (t) => {
  const adapter = {
    decision: null,
    onPermission: null,
    async start() {},
    async initialize() {},
    pickAuthMethod() { return null; },
    async close() {},
    async sessionNew() { return { sessionId: "sess_1" }; },
    async sessionPrompt() {
      this.decision = await this.onPermission({
        id: 4,
        params: {
          sessionId: "sess_1",
          options: [
            { optionId: "always", kind: "allow_always" },
            { optionId: "rej", kind: "reject_once" },
          ],
        },
        options: [
          { optionId: "always", kind: "allow_always" },
          { optionId: "rej", kind: "reject_once" },
        ],
      });
      return { stopReason: "end_turn", text: "x" };
    },
    sessionCancel() {},
  };
  const relay = isolatedRelay(t, "g-once", {
    createGrok: (opts) => {
      adapter.onEvent = opts.onEvent;
      adapter.onPermission = opts.onPermission;
      return adapter;
    },
  });
  const session = relay.createSession({ project: path.join(relay.store.dataDir, "p"), engine: "grok" });
  const sendP = relay.send(session.id, "read");
  await waitUntil(() => (relay.getSession(session.id).messages[1].approvals || [])[0]);
  const pending = relay.getSession(session.id).messages[1].approvals[0];
  assert.equal(pending.canAllow, false);
  assert.equal(pending.note, "选项及授权范围由原生智能体提供；取消不会授予权限");
  assert.deepEqual(pending.nativeOptions.map(option => ({ optionId: option.optionId, kind: option.kind })), [
    { optionId: "always", kind: "allow_always" }, { optionId: "rej", kind: "reject_once" },
  ]);
  assert.throws(() => relay.respondApproval(session.id, pending.id, "allow_once"), /只能拒绝/);
  assert.equal(adapter.decision, null);
  assert.equal(pending.status, "pending");
  assert.equal(relay.getJob(session.id).pendingApprovals.has(pending.id), true);
  relay.respondApproval(session.id, pending.id, "reject");
  await sendP;
  assert.equal(adapter.decision.outcome.outcome, "selected");
  assert.equal(adapter.decision.outcome.optionId, "rej");
  assert.throws(() => relay.respondApproval(session.id, pending.id, { optionId: "always" }), error => error.statusCode === 409);
});

test("Grok terminal request is unsupported, not an approval", async () => {
  const cwd = tmpDir("term");
  const adapter = new GrokAcpAdapter({ fake: true, cwd, projectRoot: cwd, command: "grok" });
  await adapter.start();
  adapter.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0",
    id: 8,
    method: "terminal/create",
    params: {},
  }));
  await waitUntil(() => adapter.client.written.some((line) => JSON.parse(line).id === 8));
  const msg = lastJson(adapter);
  assert.equal(msg.error.code, -32601);
  assert.match(msg.error.message, /terminal/);
  await adapter.close();
});
