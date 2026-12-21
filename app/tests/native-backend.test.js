"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { tmpDir, waitUntil, lastJson, parseWritten, replyMethod } = require("./helpers");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { createEngineRegistry } = require("../lib/engines");
const { createTerminalManager } = require("../lib/terminal");

function lastParams(adapter, method) {
  const rows = parseWritten(adapter).map((x) => x.msg).filter((m) => m.method === method);
  return rows[rows.length - 1];
}

function grokNativeModels(currentId, currentEffort) {
  return {
    currentModelId: currentId,
    availableModels: [
      {
        modelId: "grok-4.6",
        name: "Grok 4.6",
        _meta: {
          supportsReasoningEffort: true,
          reasoningEffort: currentId === "grok-4.6" ? currentEffort : "high",
          reasoningEfforts: [
            { id: "xhigh", value: "xhigh", label: "Extra High Effort", default: false },
            { id: "high", value: "high", label: "High Effort", default: true },
            { id: "medium", value: "medium", label: "Medium Effort", default: false },
            { id: "low", value: "low", label: "Low Effort", default: false },
          ],
        },
      },
      {
        modelId: "grok-4.5",
        name: "Grok 4.5",
        _meta: {
          supportsReasoningEffort: true,
          reasoningEffort: currentId === "grok-4.5" ? currentEffort : "high",
          reasoningEfforts: [
            { id: "high", value: "high", label: "High Effort", default: true },
            { id: "medium", value: "medium", label: "Medium Effort", default: false },
            { id: "low", value: "low", label: "Low Effort", default: false },
          ],
        },
      },
    ],
  };
}

async function initFakeCodex(cwd, extra) {
  const adapter = new CodexAppServerAdapter({ fake: true, cwd, command: "codex", ...(extra || {}) });
  await adapter.start();
  const answered = new Set();
  const p = adapter.initialize();
  await replyMethod(adapter, "initialize", { userAgent: "test", platformOs: "windows" }, answered);
  await p;
  return { adapter, answered };
}

async function initFakeGrok(cwd, extra, agentCapabilities = {}) {
  const adapter = new GrokAcpAdapter({ fake: true, cwd, projectRoot: cwd, command: "grok", ...(extra || {}) });
  await adapter.start();
  const answered = new Set();
  const p = adapter.initialize();
  await replyMethod(adapter, "initialize", { protocolVersion: 1, authMethods: [], agentCapabilities }, answered);
  await p;
  return { adapter, answered };
}

function registryWithFakes(holder, extra) {
  return createEngineRegistry({
    getConnections: (extra && extra.getConnections) || (() => ({})),
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "codex-cli 0.153.0" },
      { id: "grok", name: "Grok", found: true, versionText: "grok 1.0.0" },
    ],
    createCodex: (opts) => {
      const adapter = new CodexAppServerAdapter({
        fake: true,
        cwd: opts.cwd,
        command: "codex",
        executionMode: opts.executionMode,
        model: opts.model,
        effort: opts.effort,
        onEvent: opts.onEvent,
        onApproval: opts.onApproval,
      });
      holder.codex = adapter;
      return adapter;
    },
    createGrok: (opts) => {
      const adapter = new GrokAcpAdapter({
        fake: true,
        cwd: opts.cwd,
        projectRoot: opts.cwd,
        command: "grok",
        executionMode: opts.executionMode,
        model: opts.model,
        effort: opts.effort,
        onEvent: opts.onEvent,
        onPermission: opts.onPermission,
      });
      holder.grok = adapter;
      return adapter;
    },
  });
}

test("Codex picker excludes hidden rows and an invalid page cannot replace its last catalog", async () => {
  const shown = { model: "fixture-visible", isDefault: true };
  const hidden = { id: "fixture-hidden", hidden: true };
  const adapter = new CodexAppServerAdapter({ fake: true });
  const pages = [];
  adapter.client = { request: async () => pages.shift() };
  pages.push({ data: [shown, hidden] });
  assert.deepEqual((await adapter.listModels()).data, [shown]);
  pages.push({ data: [shown, hidden] });
  assert.deepEqual((await adapter.listModels({ includeHidden: true })).data, [shown, hidden]);
  for (const invalid of [{}, { data: [null] }, { data: [], nextCursor: false }]) {
    pages.push({ data: [shown], nextCursor: "page-two" }, invalid);
    await assert.rejects(adapter.listModels(), { code: "MODEL_LIST_INVALID" });
    assert.deepEqual(adapter.modelCatalog, [shown, hidden]);
  }
  pages.push({ data: [] });
  assert.deepEqual(await adapter.listModels(), { data: [], complete: true, nextCursor: null });
});

test("Codex listModels paginates model/list and runTurn passes model/effort", async () => {
  const cwd = tmpDir("codex-models");
  const { adapter, answered } = await initFakeCodex(cwd);
  const listP = adapter.listModels({ limit: 100, includeHidden: false });
  const page1 = await replyMethod(adapter, "model/list", {
    data: [{
      id: "gpt-5",
      model: "gpt-5",
      displayName: "GPT-5",
      description: "",
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }, { reasoningEffort: "high", description: "" }],
    }],
    nextCursor: "c2",
  }, answered);
  assert.equal(page1.params.limit, 100);
  assert.equal(page1.params.includeHidden, false);
  assert.equal(page1.params.cursor, undefined);
  const page2 = await replyMethod(adapter, "model/list", {
    data: [{
      id: "gpt-4.1",
      model: "gpt-4.1",
      displayName: "GPT-4.1",
      description: "",
      hidden: false,
      isDefault: false,
      defaultReasoningEffort: "low",
      supportedReasoningEfforts: [],
    }],
    nextCursor: null,
  }, answered);
  assert.equal(page2.params.cursor, "c2");
  const catalog = await listP;
  assert.equal(catalog.complete, true);
  assert.equal(catalog.data.length, 2);
  assert.equal(catalog.data[0].model, "gpt-5");

  const started = adapter.threadStart({ cwd, sandbox: "read-only", approvalPolicy: "untrusted" });
  await replyMethod(adapter, "thread/start", {
    thread: { id: "t1" },
    model: "gpt-5",
    reasoningEffort: "medium",
  }, answered);
  await started;
  assert.equal(adapter.currentModel, "gpt-5");
  assert.equal(adapter.currentEffort, "medium");

  const turnP = adapter.runTurn({ threadId: "t1", text: "hi", model: "gpt-4.1", effort: "low" });
  const turnReq = lastParams(adapter, "turn/start");
  assert.equal(turnReq.params.model, "gpt-4.1");
  assert.equal(turnReq.params.effort, "low");
  adapter.client.ingestLine(JSON.stringify({ id: turnReq.id, result: { turn: { id: "u1", status: "inProgress" } } }));
  adapter.client.ingestLine(JSON.stringify({
    method: "turn/completed",
    params: { threadId: "t1", turn: { id: "u1", status: "completed" } },
  }));
  const turn = await turnP;
  assert.equal(turn.status, "completed");

  const plainP = adapter.runTurn({ threadId: "t1", text: "again" });
  const plainReq = lastParams(adapter, "turn/start");
  assert.equal(Object.prototype.hasOwnProperty.call(plainReq.params, "model"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plainReq.params, "effort"), false);
  adapter.client.ingestLine(JSON.stringify({ id: plainReq.id, result: { turn: { id: "u2", status: "inProgress" } } }));
  adapter.client.ingestLine(JSON.stringify({
    method: "turn/completed",
    params: { threadId: "t1", turn: { id: "u2", status: "completed" } },
  }));
  await plainP;
  await adapter.close();
});

test("Codex currentModel follows thread/settings/updated", async () => {
  const cwd = tmpDir("codex-settings");
  const { adapter } = await initFakeCodex(cwd);
  adapter.client.ingestLine(JSON.stringify({
    method: "thread/settings/updated",
    params: { threadId: "t1", threadSettings: { model: "gpt-5.1", effort: "high" } },
  }));
  await waitUntil(() => adapter.currentModel === "gpt-5.1");
  assert.equal(adapter.currentEffort, "high");
  await adapter.close();
});

test("Codex preferred model is applied on runTurn when not passed", async () => {
  const cwd = tmpDir("codex-pref");
  const { adapter, answered } = await initFakeCodex(cwd, { model: "gpt-5", effort: "high" });
  const started = adapter.threadStart({ cwd });
  const startReq = await replyMethod(adapter, "thread/start", { thread: { id: "t1" }, model: "gpt-5" }, answered);
  assert.equal(startReq.params.model, "gpt-5");
  await started;
  const turnP = adapter.runTurn({ threadId: "t1", text: "hi" });
  const turnReq = lastParams(adapter, "turn/start");
  assert.equal(turnReq.params.model, "gpt-5");
  assert.equal(turnReq.params.effort, "high");
  adapter.client.ingestLine(JSON.stringify({ id: turnReq.id, result: { turn: { id: "u1", status: "inProgress" } } }));
  adapter.client.ingestLine(JSON.stringify({
    method: "turn/completed",
    params: { threadId: "t1", turn: { id: "u1", status: "completed" } },
  }));
  await turnP;
  await adapter.close();
});

test("Grok default fsWriteMode stays allow-in-project and terminal stays refused", async () => {
  const cwd = tmpDir("grok-default");
  const adapter = new GrokAcpAdapter({ fake: true, cwd, projectRoot: cwd, command: "grok" });
  assert.equal(adapter.fsWriteMode, "allow-in-project");
  assert.equal(adapter.terminalEnabled, false);
  await adapter.start();
  const initP = adapter.initialize();
  const initReq = lastJson(adapter);
  assert.equal(initReq.params.clientCapabilities.fs.writeTextFile, true);
  assert.equal(initReq.params.clientCapabilities.terminal, undefined);
  adapter.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", id: initReq.id, result: { protocolVersion: 1, authMethods: [] } }));
  await initP;

  adapter.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0",
    id: 8,
    method: "terminal/create",
    params: { command: process.execPath },
  }));
  await waitUntil(() => adapter.client.written.some((line) => JSON.parse(line).id === 8));
  const refused = lastJson(adapter);
  assert.equal(refused.error.code, -32601);
  assert.match(refused.error.message, /terminal/);

  const file = path.join(cwd, "w.txt");
  adapter.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    method: "fs/write_text_file",
    params: { path: file, content: "ok" },
  }));
  await waitUntil(() => adapter.client.written.some((line) => JSON.parse(line).id === 9));
  assert.equal(fs.readFileSync(file, "utf8"), "ok");
  await adapter.close();
});

test("Grok read-only mode denies writes; project mode advertises terminal", async () => {
  const cwd = tmpDir("grok-modes");
  const ro = new GrokAcpAdapter({ fake: true, cwd, projectRoot: cwd, command: "grok", executionMode: "read-only" });
  assert.equal(ro.fsWriteMode, "deny");
  assert.equal(ro.terminalEnabled, false);
  await ro.start();
  const roInit = ro.initialize();
  const roReq = lastJson(ro);
  assert.equal(roReq.params.clientCapabilities.fs.writeTextFile, false);
  ro.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", id: roReq.id, result: { protocolVersion: 1, authMethods: [] } }));
  await roInit;
  ro.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0",
    id: 4,
    method: "fs/write_text_file",
    params: { path: path.join(cwd, "no.txt"), content: "x" },
  }));
  await waitUntil(() => ro.client.written.some((line) => JSON.parse(line).id === 4));
  assert.equal(lastJson(ro).error.code, -32603);
  await ro.close();

  const proj = new GrokAcpAdapter({ fake: true, cwd, projectRoot: cwd, command: "grok", executionMode: "project" });
  assert.equal(proj.fsWriteMode, "allow-in-project");
  assert.equal(proj.terminalEnabled, true);
  await proj.start();
  const pInit = proj.initialize();
  const pReq = lastJson(proj);
  assert.equal(pReq.params.clientCapabilities.terminal, true);
  assert.equal(pReq.params.clientCapabilities.fs.writeTextFile, true);
  proj.client.ingestLine(JSON.stringify({ jsonrpc: "2.0", id: pReq.id, result: { protocolVersion: 1, authMethods: [] } }));
  await pInit;
  await proj.close();
});

test("Grok setEffort uses session/set_model _meta and load readback", async () => {
  const cwd = tmpDir("grok-effort");
  const { adapter, answered } = await initFakeGrok(cwd, undefined, { loadSession: true });
  const createdP = adapter.sessionNew({ cwd, yoloMode: false });
  await replyMethod(adapter, "session/new", {
    sessionId: "s1",
    models: grokNativeModels("grok-4.6", "xhigh"),
    _meta: { "x.ai/sessionConfig": { options: [{ id: "grok-4.6", category: "model" }, { id: "xhigh", category: "mode" }] } },
  }, answered);
  await createdP;
  assert.equal(adapter.currentModel, "grok-4.6");
  assert.equal(adapter.currentEffort, "xhigh");

  const effortP = adapter.setEffort({ sessionId: "s1", effort: "xhigh" });
  const effortReq = await replyMethod(adapter, "session/set_model", { _meta: { model: { Ok: "grok-4.6" } } }, answered);
  assert.equal(effortReq.params.sessionId, "s1");
  assert.equal(effortReq.params.modelId, "grok-4.6");
  assert.equal(effortReq.params._meta.reasoningEffort, "xhigh");
  const loadReq = await replyMethod(adapter, "session/load", { models: grokNativeModels("grok-4.6", "xhigh") }, answered);
  assert.equal(loadReq.params.sessionId, "s1");
  const effort = await effortP;
  assert.equal(effort.ok, true);
  assert.equal(adapter.currentModel, "grok-4.6");
  assert.equal(adapter.currentEffort, "xhigh");
  assert.equal(parseWritten(adapter).some((x) => x.msg.method === "session/set_config_option"), false);

  const modelP = adapter.setModel({ sessionId: "s1", model: "grok-4.5" });
  const modelReq = await replyMethod(adapter, "session/set_model", { _meta: { model: { Ok: "grok-4.5" } } }, answered);
  assert.equal(modelReq.params.modelId, "grok-4.5");
  assert.equal(modelReq.params._meta, undefined);
  await replyMethod(adapter, "session/load", { models: grokNativeModels("grok-4.5", "high") }, answered);
  await modelP;
  assert.equal(adapter.currentModel, "grok-4.5");
  assert.equal(adapter.currentEffort, "high");
  await adapter.close();
});

test("Grok setEffort can use standard configOptions when models omit reasoningEfforts", async () => {
  const cwd = tmpDir("grok-config-effort");
  const { adapter, answered } = await initFakeGrok(cwd);
  const createdP = adapter.sessionNew({ cwd, yoloMode: false });
  await replyMethod(adapter, "session/new", {
    sessionId: "s1",
    models: {
      currentModelId: "alpha",
      availableModels: [
        { modelId: "alpha", name: "Alpha" },
        { modelId: "beta", name: "Beta" },
      ],
    },
    configOptions: [
      { id: "model", category: "model", currentValue: "alpha" },
      { id: "reasoning_effort", category: "effort", currentValue: "low" },
    ],
  }, answered);
  await createdP;
  assert.equal(adapter.currentModel, "alpha");
  assert.equal(adapter.currentEffort, "low");
  const effortP = adapter.setEffort({ sessionId: "s1", effort: "high" });
  const effortReq = await replyMethod(adapter, "session/set_config_option", {
    configOptions: [
      { id: "model", category: "model", currentValue: "alpha" },
      { id: "reasoning_effort", category: "effort", currentValue: "high" },
    ],
  }, answered);
  assert.equal(effortReq.params.configId, "reasoning_effort");
  assert.equal(effortReq.params.value, "high");
  await effortP;
  assert.equal(adapter.currentEffort, "high");
  await adapter.close();
});

test("Grok setModel/setEffort error when session did not advertise switching", async () => {
  const cwd = tmpDir("grok-noswitch");
  const { adapter, answered } = await initFakeGrok(cwd);
  const createdP = adapter.sessionNew({ cwd, yoloMode: false });
  await replyMethod(adapter, "session/new", { sessionId: "s1" }, answered);
  await createdP;
  assert.equal(adapter.currentModel, null);
  await assert.rejects(() => adapter.setModel({ sessionId: "s1", model: "grok-4.5" }), /不支持选择模型/);
  await assert.rejects(() => adapter.setEffort({ sessionId: "s1", effort: "high" }), /不支持选择思考强度/);
  const methods = parseWritten(adapter).map((x) => x.msg.method);
  assert.equal(methods.includes("session/set_model"), false);
  assert.equal(methods.includes("session/set_config_option"), false);
  await adapter.close();
});

test("ACP terminal create/output/wait/kill/release stays in project cwd", async () => {
  const cwd = tmpDir("term-mgr");
  const outside = tmpDir("term-out");
  const manager = createTerminalManager({ projectRoot: cwd });
  assert.throws(
    () => manager.create({ command: process.execPath, args: ["-e", "0"], cwd: outside }),
    /cwd outside project/
  );

  try {
    const created = manager.create({
      command: process.execPath,
      args: ["-e", "process.stdout.write('hello-term')"],
      cwd,
    });
    assert.ok(created.terminalId);
    const waited = await manager.waitForExit({ terminalId: created.terminalId });
    assert.equal(waited.exitCode, 0);
    const out = manager.output({ terminalId: created.terminalId });
    assert.match(out.output, /hello-term/);
    await manager.release({ terminalId: created.terminalId });
    assert.equal(manager.has(created.terminalId), false);

    const live = manager.create({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 60000)"],
      cwd,
    });
    await manager.kill({ terminalId: live.terminalId });
    const killed = await Promise.race([
      manager.waitForExit({ terminalId: live.terminalId }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("kill wait timeout")), 5000)),
    ]);
    assert.ok(killed.exitCode != null || killed.signal != null);
  } finally {
    await manager.closeAll();
  }
});

test("terminal release settles a pending waitForExit", async () => {
  const cwd = tmpDir("term-release-wait");
  const manager = createTerminalManager({ projectRoot: cwd });
  try {
    const created = manager.create({
      command: process.execPath,
      args: ["-e", "process.stdout.write('READY\\n'); setInterval(() => {}, 1000)"],
      cwd,
    });
    await waitUntil(() => manager.output({ terminalId: created.terminalId }).output.includes("READY"), 5000);
    const waiting = manager.waitForExit({ terminalId: created.terminalId });
    await manager.release({ terminalId: created.terminalId });
    const status = await Promise.race([
      waiting,
      new Promise((_, reject) => setTimeout(() => reject(new Error("release did not settle waitForExit")), 5000)),
    ]);
    assert.ok(status.exitCode != null || status.signal != null);
    assert.equal(manager.has(created.terminalId), false);
  } finally {
    await manager.closeAll();
  }
});

test("Grok project adapter serves real ACP terminal methods", async () => {
  const cwd = tmpDir("term-acp");
  const adapter = new GrokAcpAdapter({
    fake: true,
    cwd,
    projectRoot: cwd,
    command: "grok",
    executionMode: "project",
  });
  await adapter.start();
  try {
  adapter.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0",
    id: 8,
    method: "terminal/create",
    params: {
      command: process.execPath,
      args: ["-e", "process.stdout.write('via-acp')"],
      cwd,
    },
  }));
  await waitUntil(() => adapter.client.written.some((line) => JSON.parse(line).id === 8), 5000);
  const created = lastJson(adapter);
  const terminalId = created.result && created.result.terminalId;
  assert.ok(terminalId);

  adapter.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    method: "terminal/wait_for_exit",
    params: { terminalId },
  }));
  await waitUntil(() => adapter.client.written.some((line) => {
    const msg = JSON.parse(line);
    return msg.id === 9 && msg.result;
  }), 5000);
  assert.equal(lastJson(adapter).result.exitCode, 0);

  adapter.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0",
    id: 10,
    method: "terminal/output",
    params: { terminalId },
  }));
  await waitUntil(() => adapter.client.written.some((line) => JSON.parse(line).id === 10));
  assert.match(lastJson(adapter).result.output, /via-acp/);

  adapter.client.ingestLine(JSON.stringify({
    jsonrpc: "2.0",
    id: 11,
    method: "terminal/release",
    params: { terminalId },
  }));
  // Release now waits for process identity inventory/exit confirmation rather
  // than returning immediately after a termination request.
  await waitUntil(() => adapter.client.written.some((line) => JSON.parse(line).id === 11), 15000);
  assert.deepEqual(lastJson(adapter).result, {});
  } finally {
    await adapter.close();
  }
});

test("registry list/protocol/create keep builtins and custom ACP args", () => {
  const cwd = tmpDir("reg-create");
  let grokFactory = 0;
  let lastGrokOpts = null;
  let lastCodexOpts = null;
  const registry = createEngineRegistry({
    getConnections: () => ({
      other: { id: "other", name: "Other ACP", protocol: "acp", command: "my-acp", args: ["stdio"], enabled: true },
      extraCodex: { id: "extraCodex", name: "Other Codex", protocol: "codex", command: "my-codex", args: ["app-server"], enabled: true },
    }),
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "0.1" },
      { id: "grok", name: "Grok", found: true, versionText: "1.0" },
    ],
    createCodex: (opts) => {
      lastCodexOpts = opts;
      return { kind: "injected-codex" };
    },
    createGrok: (opts) => {
      grokFactory += 1;
      lastGrokOpts = opts;
      return { kind: "injected-grok" };
    },
  });
  const listed = registry.list();
  assert.equal(listed[0].id, "codex");
  assert.equal(listed[1].id, "grok");
  assert.equal(registry.protocol("codex"), "codex");
  assert.equal(registry.protocol("grok"), "acp");
  assert.equal(registry.protocol("other"), "acp");
  assert.equal(registry.protocol("extraCodex"), "codex");
  assert.equal(listed.some((r) => r.id === "other" && r.found === true), true);

  assert.equal(registry.create("codex", { cwd }).kind, "injected-codex");
  assert.equal(registry.create("grok", { cwd }).kind, "injected-grok");
  const custom = registry.create("other", { cwd, executionMode: "project" });
  assert.equal(custom.kind, "injected-grok");
  assert.equal(grokFactory, 2);
  assert.equal(lastGrokOpts.engineId, "other");
  assert.equal(lastGrokOpts.connection.command, "my-acp");
  assert.deepEqual(lastGrokOpts.connection.args, ["stdio"]);
  const extraCodex = registry.create("extraCodex", { cwd });
  assert.equal(extraCodex.kind, "injected-codex");
  assert.equal(lastCodexOpts.engineId, "extraCodex");

  const noFactory = createEngineRegistry({
    getConnections: () => ({
      other: { id: "other", name: "Other ACP", protocol: "acp", command: "my-acp", args: ["stdio"], enabled: true },
    }),
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "0.1" },
      { id: "grok", name: "Grok", found: true, versionText: "1.0" },
    ],
  });
  const spawned = noFactory.create("other", { cwd, executionMode: "project" });
  assert.ok(spawned instanceof GrokAcpAdapter);
  assert.deepEqual(spawned.argv(), ["stdio"]);
  assert.equal(spawned.authPreference, "generic");
  assert.equal(spawned.terminalEnabled, true);
  assert.notEqual(spawned.command, "grok");

  const builtinGrok = new GrokAcpAdapter({ fake: true, cwd, command: "grok" });
  assert.deepEqual(builtinGrok.argv(), ["--permission-mode", "default", "--no-auto-update", "agent", "--no-leader", "stdio"]);

  const createdGrok = registryWithFakes({}).create("grok", { cwd });
  assert.equal(createdGrok.executionMode, "read-only");
  assert.equal(createdGrok.fsWriteMode, "deny");
  assert.equal(createdGrok.terminalEnabled, false);
});

test("registry inspect and models always close temp adapters and do not invent Grok models", async () => {
  const cwd = tmpDir("reg-inspect");
  const holder = {};
  let closed = 0;
  const registry = createEngineRegistry({
    harnessScanner: { peek: () => [], readLocalAuthAsync: async () => ({ status: "unknown" }) },
    getConnections: () => ({}),
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "codex-cli 0.153.0" },
      { id: "grok", name: "Grok", found: true, versionText: "grok 1.0.0" },
    ],
    createCodex: (opts) => {
      const adapter = new CodexAppServerAdapter({
        fake: true,
        cwd: opts.cwd,
        command: "codex",
        executionMode: opts.executionMode,
        onEvent: opts.onEvent,
        onApproval: opts.onApproval,
      });
      const orig = adapter.close.bind(adapter);
      adapter.close = async () => {
        closed += 1;
        return orig();
      };
      holder.codex = adapter;
      return adapter;
    },
    createGrok: (opts) => {
      const adapter = new GrokAcpAdapter({
        fake: true,
        cwd: opts.cwd,
        projectRoot: opts.cwd,
        command: "grok",
        executionMode: opts.executionMode,
        onEvent: opts.onEvent,
        onPermission: opts.onPermission,
      });
      holder.grok = adapter;
      return adapter;
    },
  });

  const inspectP = registry.inspect("codex", { project: cwd });
  await waitUntil(() => holder.codex && holder.codex.client);
  await replyMethod(holder.codex, "initialize", { userAgent: "test", platformOs: "windows" }, new Set());
  const info = await inspectP;
  assert.equal(info.protocol, "codex");
  assert.equal(info.connected, true);
  assert.equal(info.error, null);
  assert.equal(closed, 1);

  closed = 0;
  const previousCodex = holder.codex;
  const modelsP = registry.models("codex", { project: cwd });
  await waitUntil(() => holder.codex && holder.codex !== previousCodex && holder.codex.client);
  const answered = new Set();
  await replyMethod(holder.codex, "initialize", { userAgent: "test" }, answered);
  await replyMethod(holder.codex, "model/list", {
    data: [{
      id: "gpt-5",
      model: "gpt-5",
      displayName: "GPT-5",
      description: "",
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }],
    }],
    nextCursor: null,
  }, answered);
  const models = await modelsP;
  assert.equal(models.engineId, "codex");
  assert.equal(models.currentModel, null, "model/list does not prove a current session model");
  assert.equal(models.currentEffort, null, "directory defaults are not a selected session effort");
  assert.equal(parseWritten(holder.codex).some(row => row.msg.method === "thread/start" || row.msg.method === "turn/start"), false);
  assert.equal(models.catalogOnly, true); assert.equal(models.authValidated, false);
  assert.equal(models.models[0].id, "gpt-5");
  assert.equal(models.models[0].name, "GPT-5");
  assert.equal(models.models[0].defaultEffort, "medium");
  assert.deepEqual(models.models[0].supportedEfforts, [{ id: "medium", name: "Medium" }]);
  assert.deepEqual(models.models[0].efforts, ["medium"]);
  assert.equal(models.capabilities.protocol, "codex");
  assert.equal(closed, 1);

  const grokModelsP = registry.models("grok", { project: cwd });
  await waitUntil(() => holder.grok && holder.grok.client);
  const gAnswered = new Set();
  await replyMethod(holder.grok, "initialize", { protocolVersion: 1, authMethods: [] }, gAnswered);
  await replyMethod(holder.grok, "session/new", { sessionId: "s1" }, gAnswered);
  const grokModels = await grokModelsP;
  assert.equal(grokModels.engineId, "grok");
  assert.equal(grokModels.currentModel, null);
  assert.deepEqual(grokModels.models, []);
  assert.equal(grokModels.advertised, false);
  assert.equal(JSON.stringify(grokModels).includes("grok-4.5"), false);
});

test("registry models expose Grok value/label efforts and currentEffort from native models", async () => {
  const cwd = tmpDir("reg-grok-models");
  const holder = {};
  const registry = createEngineRegistry({
    getConnections: () => ({}),
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "x" },
      { id: "grok", name: "Grok", found: true, versionText: "y" },
    ],
    createGrok: (opts) => {
      const adapter = new GrokAcpAdapter({
        fake: true,
        cwd: opts.cwd,
        projectRoot: opts.cwd,
        command: "grok",
        executionMode: opts.executionMode,
        onEvent: opts.onEvent,
        onPermission: opts.onPermission,
      });
      holder.grok = adapter;
      return adapter;
    },
  });
  const modelsP = registry.models("grok", { project: cwd });
  await waitUntil(() => holder.grok && holder.grok.client);
  const answered = new Set();
  await replyMethod(holder.grok, "initialize", { protocolVersion: 1, authMethods: [] }, answered);
  await replyMethod(holder.grok, "session/new", {
    sessionId: "s1",
    models: grokNativeModels("grok-4.6", "xhigh"),
  }, answered);
  const result = await modelsP;
  assert.equal(result.engineId, "grok");
  assert.equal(result.currentModel, "grok-4.6");
  assert.equal(result.currentEffort, "xhigh");
  const current = result.models.find((m) => m.id === "grok-4.6");
  assert.equal(current.name, "Grok 4.6");
  assert.equal(current.defaultEffort, "high");
  assert.deepEqual(current.supportedEfforts.map((e) => e.id), ["xhigh", "high", "medium", "low"]);
  assert.equal(current.supportedEfforts[0].name, "xhigh");
  assert.ok(result.capabilities);
  assert.equal(result.capabilities.fsWrite, false);
  assert.equal(result.capabilities.terminal, false);
});

test("registry inspect still closes when initialize fails", async () => {
  const cwd = tmpDir("reg-fail");
  const holder = {};
  let closed = 0;
  const registry = createEngineRegistry({
    getConnections: () => ({}),
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true, versionText: "x" }],
    createCodex: (opts) => {
      const adapter = new CodexAppServerAdapter({ fake: true, cwd: opts.cwd, command: "codex" });
      const orig = adapter.close.bind(adapter);
      adapter.close = async () => {
        closed += 1;
        return orig();
      };
      holder.adapter = adapter;
      return adapter;
    },
  });
  const inspectP = registry.inspect("codex", { project: cwd });
  await waitUntil(() => holder.adapter && holder.adapter.client);
  await waitUntil(() => parseWritten(holder.adapter).some((x) => x.msg.method === "initialize"));
  const req = parseWritten(holder.adapter).map((x) => x.msg).find((m) => m.method === "initialize");
  holder.adapter.client.ingestLine(JSON.stringify({ id: req.id, error: { code: -32000, message: "nope" } }));
  const info = await inspectP;
  assert.equal(info.connected, false);
  assert.equal(info.error.code, "INSPECT_FAILED");
  assert.equal(closed, 1);
});
