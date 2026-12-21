"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

const { DshAcpAdapter } = require("../adapters/dsh-acp");
const { CodexAppServerAdapter } = require("../adapters/codex-app-server");
const { JsonRpcStdioClient } = require("../lib/jsonrpc-stdio");
const { PiSdkAdapter } = require("../adapters/pi-sdk");
const { resolvePiContext } = require("../../app/lib/pi-context-policy");

const flush = () => new Promise(resolve => setImmediate(resolve));

test("Audit #2: DSH process exit after session/new confirms process exit on consecutive close() calls without reporting exited=false", async (t) => {
  const adapter = new DshAcpAdapter({ fake: true, cwd: process.cwd() });
  await adapter.start();
  adapter.initializeResult = {
    protocolVersion: 1,
    authMethods: [],
    agentCapabilities: { sessionCapabilities: { resume: {}, list: {}, close: {} } },
  };
  t.after(() => { adapter.activeSessions.clear(); return adapter.close(); });

  const pendingNew = adapter.sessionNew({ cwd: process.cwd() });
  await flush();
  const reqNew = JSON.parse(adapter.client.written.at(-1));
  adapter.client.ingestLine(JSON.stringify({ id: reqNew.id, result: { sessionId: "dsh-sess-1", configOptions: [] } }));
  await pendingNew;
  assert.equal(adapter.activeSessions.has("dsh-sess-1"), true);

  // Simulate root process exit + closed transport
  adapter.client.closed = true;
  adapter.client.exitCode = null;
  adapter.client.exitSignal = "SIGTERM";

  const close1 = await adapter.close();
  assert.equal(close1.exited, true);
  assert.equal(close1.processExitConfirmed, true);
  assert.equal(close1.nativeSessionsClosed, false, "RPC session/close did not succeed over dead pipe");
  assert.equal(close1.nativeSessionEndedByProcessExit, true, "session ended via verified process exit");
  assert.equal(close1.cleanupVerified, true);

  const close2 = await adapter.close();
  assert.equal(close2.exited, true);
  assert.equal(close2.processExitConfirmed, true);
  assert.equal(close2.nativeSessionEndedByProcessExit, true);

  // Audit #2 (Windows terminalUnobservedExit): root exited before first inventory sample
  // with remaining=[] -> sets nativeSessionEndedByProcessExit=true (allowing explicit user
  // confirmExecutionEnded) while keeping cleanupVerified=false honestly; live remaining
  // descendants MUST still keep nativeSessionEndedByProcessExit=false.
  const adapterUnobs = new DshAcpAdapter({ fake: true, cwd: process.cwd() });
  await adapterUnobs.start();
  adapterUnobs.activeSessions.add("dsh-unobs-1");
  adapterUnobs.client.closed = true;
  adapterUnobs.client.exitCode = 0;
  adapterUnobs.client.close = async () => ({
    closeRequested: true,
    exited: true,
    rootProcessExitConfirmed: true,
    processExitConfirmed: false,
    cleanupVerified: false,
    processTree: {
      supported: true,
      observedReleased: false,
      terminalUnobservedExit: true,
      coverageIncomplete: true,
      remaining: [],
      error: null,
    },
  });
  const unobsClose = await adapterUnobs.close();
  assert.equal(unobsClose.nativeSessionEndedByProcessExit, true);
  assert.equal(unobsClose.cleanupVerified, false, "unobserved process tree must not claim cleanupVerified=true");

  const adapterLiveChild = new DshAcpAdapter({ fake: true, cwd: process.cwd() });
  await adapterLiveChild.start();
  adapterLiveChild.activeSessions.add("dsh-child-1");
  adapterLiveChild.client.closed = true;
  adapterLiveChild.client.exitCode = 0;
  adapterLiveChild.client.close = async () => ({
    closeRequested: true,
    exited: true,
    rootProcessExitConfirmed: true,
    processExitConfirmed: false,
    cleanupVerified: false,
    processTree: {
      supported: true,
      observedReleased: false,
      terminalUnobservedExit: false,
      coverageIncomplete: false,
      remaining: [{ pid: 99999, creationMs: 1 }],
      error: null,
    },
  });
  const liveChildClose = await adapterLiveChild.close();
  assert.equal(liveChildClose.nativeSessionEndedByProcessExit, false, "live descendant must still block release");
});

test("Audit #9 & #10: PiSdkAdapter.switchModel enforces bounded pre-compaction, supports cancellation, and preserves model A when SDK rejects setModel(B)", async () => {
  const source = {
    id: "src-pi",
    revision: 1,
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    models: [
      { id: "model-a", name: "Model A", input: ["text", "image"], reasoning: { mode: "disabled" } },
      { id: "model-b", name: "Model B", input: ["text"], contextWindow: 8192, reasoning: { mode: "disabled" } },
    ],
  };
  const snapA = resolvePiContext(source.models[0], source.api, {}, source);
  const snapB = resolvePiContext(source.models[1], source.api, {}, source);

  const adapter = Object.create(PiSdkAdapter.prototype);
  adapter.closed = false;
  adapter.promptInFlight = false;
  adapter.compactionPromise = null;
  adapter.activeToolCommands = new Set();
  adapter.pendingApprovals = new Map();
  adapter.turnAbort = null;
  adapter.source = source;
  adapter.provider = "custom";
  adapter.options = { piContextPolicy: {} };
  adapter.sessionId = "pi-native-1";
  adapter.currentModel = "model-a";
  adapter.currentEffort = "off";
  const sdkModelA = { id: "model-a", input: ["text", "image"] };
  const sdkModelB = { id: "model-b", input: ["text"] };
  adapter.model = sdkModelA;
  adapter.reasoning = { mode: "disabled", levels: [], defaultEffort: "off", effortSupportKnown: false };
  adapter.boundSessionSnapshot = snapA;
  adapter.capabilities = { image: true, images: true, imageInputStatus: "declared" };
  adapter.modelRuntime = {
    getModel: (_prov, id) => (id === "model-a" ? sdkModelA : id === "model-b" ? sdkModelB : null),
  };
  adapter._setContextSnapshot = (s) => { adapter._activeSnap = s; };
  adapter._captureCompactionSnapshot = () => ({ snapshotId: "snap_1", entryCount: 4, customInstructions: "Keep facts." });
  adapter._finalizeCompactionSnapshot = () => {};
  adapter._emit = () => {};
  adapter._emitContext = () => {};
  adapter._safe = (s) => s;
  adapter._applyEffort = async (e) => { adapter.currentEffort = e; };
  adapter._saveIndex = async () => {};

  let sdkActiveModel = sdkModelA;
  adapter.session = {
    getContextUsage: () => ({ tokens: 100 }),
    setModel: async () => {
      throw new Error("SDK refused model-b");
    },
  };

  // #10: SDK rejects setModel(B) AFTER mutating in-memory session.model to B (partial append failure)
  // -> adapter rolls back / marks configurationInvalidated=true and keeps currentModel=model-a!
  adapter.configurationInvalidated = false;
  adapter.session = {
    model: sdkModelA,
    getContextUsage: () => ({ tokens: 100 }),
    setModel: async (m) => {
      sdkActiveModel = m;
      adapter.session.model = m;
      if (m === sdkModelB) throw new Error("SDK append model change failed after memory mutation");
    },
  };
  await assert.rejects(
    adapter.switchModel({ sessionId: "pi-native-1", model: "model-b", piContextSnapshot: snapB }),
    /SDK append model change failed/,
  );
  assert.equal(adapter.currentModel, "model-a");
  assert.equal(adapter.model, sdkModelA);
  assert.equal(sdkActiveModel, sdkModelA, "best-effort rollback restored SDK model A");
  assert.equal(adapter.configurationInvalidated, true, "tainted runtime marked invalidated for eviction");
  assert.equal(adapter.capabilities.image, true);

  // #16 Extra: Pi compaction active -> turnSteer explicitly rejects with fallback='queue' BEFORE calling SDK steer
  let sdkSteerCalls = 0;
  adapter.configurationInvalidated = false;
  adapter.promptInFlight = true;
  adapter.turnId = "pi-turn-1";
  adapter.compactionPromise = new Promise(() => {});
  adapter.session.steer = async () => { sdkSteerCalls += 1; };
  await assert.rejects(
    adapter.turnSteer({ sessionId: "pi-native-1", turnId: "pi-turn-1", text: "steer during compact" }),
    (err) => {
      assert.equal(err.code, "COMMAND_STEER_UNSUPPORTED");
      assert.equal(err.fallback, "queue", "wrapper must preserve fallback='queue'");
      assert.equal(err.steerRejected, true);
      assert.equal(err.delivered, false);
      return true;
    },
  );
  assert.equal(sdkSteerCalls, 0, "SDK steer must never be called during compaction");
  adapter.compactionPromise = null;
  adapter.promptInFlight = false;

  // #9: Hung pre-compaction hits bounded preCompactTimeoutMs and marks configurationInvalidated
  adapter.session = {
    getContextUsage: () => ({ tokens: 20000 }),
    compact: () => new Promise(() => {}),
    abortCompaction: () => { adapter._compactAborted = true; },
    setModel: async (m) => { sdkActiveModel = m; },
  };
  await assert.rejects(
    adapter.switchModel({ sessionId: "pi-native-1", model: "model-b", piContextSnapshot: snapB, preCompactTimeoutMs: 30 }),
    { code: "PI_MODEL_SWITCH_PRECOMPACT_TIMEOUT" },
  );
  assert.equal(adapter._compactAborted, true);
  assert.equal(adapter.configurationInvalidated, true);
  assert.equal(adapter.currentModel, "model-a");
});

test("Audit #18: CodexAppServerAdapter settles turn/completed on business notification rather than diagnostic rpc_in, preserving error.message and errorInfo", async (t) => {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.kill = () => { proc.exitCode = 0; proc.emit("exit", 0, null); };

  const adapter = new CodexAppServerAdapter({ cwd: process.cwd() });
  const client = new JsonRpcStdioClient({
    name: "codex-test",
    onEvent: (ev) => adapter._record(ev),
    onNotification: (method, params) => adapter._onNotification?.(method, params),
    onServerRequest: (method, params, id) => adapter._onServerRequest(method, params, id),
  });
  client.proc = proc;
  adapter.client = client;
  t.after(() => {
    proc.exitCode = 0;
    client.closed = true;
    return adapter.close();
  });

  // Intercept turn/start and feed response + turn/completed directly through real JsonRpcStdioClient._onLine
  // (which emits stripped rpc_in BEFORE full notification)
  proc.stdin.on("data", (chunk) => {
    const lines = String(chunk).split("\n").filter(Boolean);
    for (const line of lines) {
      const req = JSON.parse(line);
      if (req.method === "turn/start") {
        client._onLine(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { turn: { id: "turn_err_1", status: "inProgress" } },
        }));
        setImmediate(() => {
          client._onLine(JSON.stringify({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: {
              threadId: "thr_err_1",
              turn: {
                id: "turn_err_1",
                status: "failed",
                error: {
                  message: "Model quota exhausted on upstream endpoint",
                  errorInfo: { category: "rate_limit", httpStatus: 429, retryable: true },
                },
              },
            },
          }));
        });
      }
    }
  });

  const turn = await adapter.runTurn({
    attemptId: "att_1",
    threadId: "thr_err_1",
    text: "hello",
    timeoutMs: 2000,
  });

  assert.equal(turn.status, "failed");
  assert.equal(turn.failed, true);
  assert.match(turn.error || "", /Model quota exhausted/);
  assert.match(turn.completed?.error?.message || "", /Model quota exhausted/);
  assert.equal(turn.errorInfo?.category, "rate_limit");
  assert.equal(turn.errorInfo?.httpStatus, 429);
  assert.equal(turn.errorInfo?.executionEnded, true);
});

test("Audit #19: CodexAppServerAdapter processes 6,000 streaming deltas in O(N) incremental time without quadratic slice scanning", async () => {
  const adapter = new CodexAppServerAdapter({ fake: true, cwd: process.cwd() });
  const scope = { threadId: "thr_fast", turnId: "turn_fast" };
  const waiter = adapter.waitForTurnCompleted(15000, 0, scope);

  const startMs = performance.now();
  for (let i = 0; i < 6000; i += 1) {
    adapter._record({
      type: "notification",
      method: "item/agentMessage/delta",
      params: { threadId: "thr_fast", turnId: "turn_fast", itemId: "item_1", delta: "x" },
    });
  }
  adapter._record({
    type: "notification",
    method: "turn/completed",
    params: { threadId: "thr_fast", turn: { id: "turn_fast", status: "completed" } },
  });
  const completed = await waiter;
  const elapsedMs = performance.now() - startMs;

  assert.equal(completed.status, "completed");
  assert.ok(elapsedMs < 400, `expected O(N) incremental delta processing < 400ms, got ${elapsedMs.toFixed(1)}ms`);

  // Bounded warm-adapter event retention across turns: events array trims without breaking cursors
  adapter._trimEvents(200);
  assert.ok(adapter.events.length <= 200, `expected bounded retained events <= 200, got ${adapter.events.length}`);
  assert.ok(adapter.eventOffset > 0);
  const nextScope = { threadId: "thr_fast", turnId: "turn_2" };
  const nextCursor = adapter._eventCursor();
  const waiter2 = adapter.waitForTurnCompleted(5000, nextCursor, nextScope);
  adapter._record({ type: "notification", method: "turn/completed", params: { threadId: "thr_fast", turn: { id: "turn_2", status: "completed" } } });
  const completed2 = await waiter2;
  assert.equal(completed2.status, "completed");
});

test("Audit #19 (Round 2): Codex same-batch turn/start response + final answer + turn/completed + 4 vs 1,100 trailing notifications returns identical final text without trimming mid-turn", async (t) => {
  for (const trailingCount of [4, 1100]) {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.kill = () => { proc.exitCode = 0; proc.emit("exit", 0, null); };

    const adapter = new CodexAppServerAdapter({ cwd: process.cwd(), maxRetainedEvents: 500 });
    const client = new JsonRpcStdioClient({
      name: `codex-batch-${trailingCount}`,
      onEvent: (ev) => adapter._record(ev),
      onNotification: (method, params) => adapter._onNotification?.(method, params),
      onServerRequest: (method, params, id) => adapter._onServerRequest(method, params, id),
    });
    client.proc = proc;
    adapter.client = client;
    t.after(() => {
      proc.exitCode = 0;
      client.closed = true;
      return adapter.close();
    });

    const threadId = `thr_batch_${trailingCount}`;
    const turnId = `turn_batch_${trailingCount}`;
    proc.stdin.on("data", (chunk) => {
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        const req = JSON.parse(line);
        if (req.method === "turn/start") {
          // Deliver start response, turn/started, final answer, turn/completed,
          // and N trailing unrelated notifications in ONE synchronous chunk!
          const lines = [
            JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { turn: { id: turnId, status: "inProgress" } } }),
            JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } }),
            JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: { id: "item_final", type: "agentMessage", phase: "final_answer", text: "EXACT_SAME_BATCH_ANSWER" } } }),
            JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } }),
          ];
          for (let i = 0; i < trailingCount; i += 1) {
            lines.push(JSON.stringify({ jsonrpc: "2.0", method: "codex/noise", params: { seq: i } }));
          }
          for (const raw of lines) client._onLine(raw);
        }
      }
    });

    const result = await adapter.runTurn({
      attemptId: `att_${trailingCount}`,
      threadId,
      text: "hello",
      timeoutMs: 2000,
    });
    assert.equal(result.status, "completed", `batch ${trailingCount} must complete`);
    assert.equal(result.failed, false);
    assert.equal(result.text, "EXACT_SAME_BATCH_ANSWER", `batch ${trailingCount} must preserve exact final answer`);
    assert.ok(adapter.events.length <= adapter.maxRetainedEvents, `batch ${trailingCount} must still trim when idle`);
  }
});

test("Audit #10 (Round 2): Partial/short write during Pi _saveIndex leaves live .index.json intact so a clean adapter can reload and continue the same session ID", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-pi-index-atomic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionRoot = path.join(dir, "sessions");
  fs.mkdirSync(sessionRoot, { recursive: true });
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const sessionFile = path.join(sessionRoot, `${sessionId}.jsonl`);
  fs.writeFileSync(sessionFile, "", "utf8");

  const source = {
    id: "src-atomic",
    revision: 1,
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    models: [
      { id: "model-a", name: "Model A", contextWindow: 128000, maxTokens: 4096, input: ["text", "image"] },
      { id: "model-b", name: "Model B", contextWindow: 128000, maxTokens: 4096, input: ["text", "image"] },
    ],
  };
  const snapA = resolvePiContext(source.models[0], source.api, null, source);
  const snapB = resolvePiContext(source.models[1], source.api, null, source);
  const adapter = new PiSdkAdapter({
    cwd: dir,
    projectRoot: dir,
    sessionRoot,
    source,
    model: "model-a",
    executionMode: "project",
    piContextSnapshot: snapA,
  });
  const sdkModelA = { id: "model-a", contextWindow: 128000, maxTokens: 4096, input: ["text", "image"] };
  const sdkModelB = { id: "model-b", contextWindow: 128000, maxTokens: 4096, input: ["text", "image"] };
  let activeModel = sdkModelA;
  adapter.source = source;
  adapter.sessionId = sessionId;
  adapter.sessionFile = sessionFile;
  adapter.currentModel = "model-a";
  adapter.actualEffort = "off";
  adapter.model = sdkModelA;
  adapter.modelRuntime = { getModel: (_p, id) => (id === "model-b" ? sdkModelB : sdkModelA) };
  adapter.session = {
    thinkingLevel: "off",
    getContextUsage: () => ({ tokens: 100 }),
    setModel: async (m) => { activeModel = m; },
    setThinkingLevel: async (lvl) => { adapter.session.thinkingLevel = lvl; },
  };
  await adapter._saveIndex();

  const indexPath = path.join(sessionRoot, `${sessionId}.index.json`);
  const originalContent = fs.readFileSync(indexPath, "utf8");
  assert.equal(JSON.parse(originalContent).model, "model-a");

  // Inject a 9-byte truncated write followed by ENOSPC during switchModel -> _saveIndex!
  const realWriteFile = fsp.writeFile;
  fsp.writeFile = async (target, data, opts) => {
    if (String(target).includes(`${sessionId}.index`)) {
      await realWriteFile(target, String(data).slice(0, 9), opts);
      throw Object.assign(new Error("ENOSPC: short write"), { code: "ENOSPC" });
    }
    return realWriteFile(target, data, opts);
  };
  try {
    await assert.rejects(
      adapter.switchModel({ sessionId, model: "model-b", piContextSnapshot: snapB }),
      /ENOSPC/,
    );
  } finally {
    fsp.writeFile = realWriteFile;
  }

  // Live .index.json MUST remain intact & valid JSON with original model-a (no temp files leaked)
  const afterContent = fs.readFileSync(indexPath, "utf8");
  assert.equal(afterContent, originalContent, "live .index.json must never be partially overwritten");
  assert.equal(JSON.parse(afterContent).model, "model-a");
  assert.equal(fs.readdirSync(sessionRoot).filter(f => f.endsWith(".tmp")).length, 0);
  assert.equal(adapter.currentModel, "model-a");
  assert.equal(activeModel, sdkModelA);

  // Fresh clean adapter can parse the intact index and continue with the exact same session ID!
  const freshAdapter = new PiSdkAdapter({
    cwd: dir,
    projectRoot: dir,
    sessionRoot,
    source,
    model: "model-a",
    executionMode: "project",
    piContextSnapshot: snapA,
  });
  freshAdapter.source = source;
  freshAdapter.model = sdkModelA;
  freshAdapter.reasoning = { levels: [], defaultEffort: "off", effortSupportKnown: false };
  freshAdapter.modelRuntime = { getModel: () => sdkModelA };
  let openedFile = null;
  let promptedText = null;
  freshAdapter.sdk = {
    SessionManager: {
      open: (file) => {
        openedFile = file;
        return { getSessionId: () => sessionId, getCwd: () => dir, getSessionFile: () => file };
      },
    },
  };
  freshAdapter._bind = async (manager, effort) => {
    freshAdapter.sessionId = manager.getSessionId();
    freshAdapter.sessionFile = manager.getSessionFile();
    freshAdapter.actualEffort = effort;
    freshAdapter.session = {
      thinkingLevel: effort,
      setThinkingLevel: async (lvl) => { freshAdapter.session.thinkingLevel = lvl; },
      prompt: async (text) => { promptedText = text; },
      subscribe: (cb) => {
        freshAdapter._emit = cb;
        return () => {};
      },
      state: { messages: [] },
      dispose: async () => {},
    };
    return { sessionId: freshAdapter.sessionId };
  };
  const loaded = await freshAdapter.sessionLoad({ sessionId });
  assert.equal(loaded.sessionId, sessionId);
  assert.equal(openedFile, sessionFile);
  // Prove the reloaded session can continue chatting on the exact same sessionId!
  freshAdapter.session.prompt = async (text) => {
    promptedText = text;
    const msg = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "RESUMED_OK" }] };
    freshAdapter._sdkEvent({ type: "message_start", message: msg });
    freshAdapter._sdkEvent({ type: "message_update", message: msg, assistantMessageEvent: { type: "text_delta", delta: "RESUMED_OK" } });
    freshAdapter._sdkEvent({ type: "message_end", message: msg });
    freshAdapter._sdkEvent({ type: "agent_end", messages: [msg] });
  };
  const turnAfterRecovery = await freshAdapter.sessionPrompt({ sessionId, text: "CONTINUE_SAME_ID" });
  assert.equal(promptedText, "CONTINUE_SAME_ID");
  assert.equal(turnAfterRecovery.text, "RESUMED_OK");
});

test("Audit #19 (Round 4): Late-confirmed turn/start ACK + matching turn/completed + confirmExecutionEnded releases activeTurn and enforces maxRetainedEvents cap under 2,200 idle notifications, while foreign thread/turn cannot release protection", async (t) => {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.kill = () => { proc.exitCode = 0; proc.emit("exit", 0, null); };

  const adapter = new CodexAppServerAdapter({ cwd: process.cwd(), maxRetainedEvents: 2000 });
  const client = new JsonRpcStdioClient({
    name: "codex-late-confirm",
    onEvent: (ev) => adapter._record(ev),
    onNotification: (method, params) => adapter._onNotification?.(method, params),
    onServerRequest: (method, params, id) => adapter._onServerRequest(method, params, id),
  });
  client.proc = proc;
  adapter.client = client;
  t.after(() => {
    proc.exitCode = 0;
    client.closed = true;
    return adapter.close();
  });

  // Intercept turnStart so it times out cleanly while registering onLateResponse
  let capturedLate = null;
  adapter.turnStart = async (_params, _timeout, opts) => {
    capturedLate = opts?.onLateResponse || null;
    const err = new Error("synthetic turn/start timeout");
    err.code = "REQUEST_TIMEOUT";
    throw err;
  };

  const threadId = "thr_late_19";
  const attemptId = "att_late_19";
  await assert.rejects(
    adapter.runTurn({ attemptId, threadId, text: "hello late", timeoutMs: 2000 }),
    { code: "REQUEST_TIMEOUT" }
  );
  assert.equal(adapter.executionUnconfirmed, true);
  assert.equal(typeof capturedLate, "function");

  // Deliver late turn/start ACK -> activeTurn is set to turn_late
  capturedLate({ result: { turn: { id: "turn_late", status: "inProgress" } } });
  assert.equal(adapter.activeTurn?.id, "turn_late");

  // Foreign thread or foreign turn turn/completed MUST NOT release activeTurn or executionUnconfirmed
  client._onLine(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_foreign", turn: { id: "turn_late", status: "completed" } } }));
  client._onLine(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: "turn_other", status: "completed" } } }));
  assert.equal(adapter.executionUnconfirmed, true, "foreign terminal must not clear executionUnconfirmed");
  assert.equal(adapter.activeTurn?.id, "turn_late", "foreign terminal must not clear activeTurn");
  assert.equal(adapter.confirmExecutionEnded({ threadId, turnId: "turn_other", attemptId }), false);

  // Matching turn/completed arrives + confirmExecutionEnded confirms exact turn -> activeTurn released!
  client._onLine(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: "turn_late", status: "completed" } } }));
  assert.equal(adapter.executionUnconfirmed, false);
  assert.equal(adapter.activeTurn, null, "matching late terminal with no in-flight waiter must release activeTurn");
  assert.equal(adapter.confirmExecutionEnded({ threadId, turnId: "turn_other", attemptId }), false, "wrong turnId must still be rejected");
  assert.equal(adapter.confirmExecutionEnded({ threadId, turnId: "turn_late", attemptId }), true);

  // 2,200 idle unrelated notifications MUST NOT exceed maxRetainedEvents (2,000)
  for (let i = 0; i < 2200; i += 1) {
    client._onLine(JSON.stringify({ jsonrpc: "2.0", method: "codex/idle_noise", params: { seq: i } }));
  }
  assert.ok(adapter.events.length <= 2000, `idle warm adapter must stay <= 2000 events, got ${adapter.events.length}`);
});
