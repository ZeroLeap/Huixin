"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { tmpDir, waitUntil } = require("./helpers");
const { createSessionPush } = require("../lib/session-push");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");

function buildLargeItems(count, tick = 0) {
  const outBlock = Array.from(
    { length: 55 },
    (_, l) => `  const line_${l} = { key: "val_${l}", note: "输出内容_${l}" };`
  ).join("\n");
  const liveOutBlock = Array.from(
    { length: 20 },
    (_, l) => `  const live_${l} = "step_${l}";`
  ).join("\n");
  const diffBlock = Array.from(
    { length: 65 },
    (_, l) => `${l % 2 === 0 ? "-" : "+"}  const edited_${l} = "segment_${l}";`
  ).join("\n");
  return Array.from({ length: count }, (_, i) => {
    const live = i === count - 1;
    if (!live && i % 5 === 0) {
      return {
        id: `edit_${i}`,
        type: "fileChange",
        kind: "edit",
        title: `Update src/module_${i}.js`,
        summary: `Update src/module_${i}.js`,
        status: "completed",
        output: "",
        files: [{ path: `src/module_${i}.js`, kind: "update", diff: `${diffBlock}\n// rev-${i}` }],
      };
    }
    return {
      id: `cmd_${i}`,
      type: "commandExecution",
      kind: "commandExecution",
      name: "shell",
      title: `Run check #${i}`,
      summary: `Run check #${i}`,
      status: live ? "running" : "completed",
      output: live ? `${liveOutBlock}\n#tick_${tick}` : `${outBlock}\n#done_${i}`,
      detail: `node --check "module_${i}.js"`,
      exitCode: live ? null : 0,
      durationMs: live ? null : 115,
    };
  });
}

function buildLargeTools(count, tick = 0) {
  return Array.from({ length: count }, (_, i) => {
    const live = i === count - 1;
    return {
      id: i % 5 === 0 && !live ? `edit_${i}` : `cmd_${i}`,
      kind: i % 5 === 0 && !live ? "edit" : "commandExecution",
      summary: `Tool #${i}`,
      detail: live ? `running tick ${tick}` : `finished #${i}`,
      status: live ? "running" : "completed",
    };
  });
}

function applyArrayPatch(prevArr, patch) {
  const out = Array.isArray(prevArr) ? prevArr.slice(0, patch.len) : new Array(patch.len);
  if (out.length < patch.len) out.length = patch.len;
  if (patch.set && typeof patch.set === "object") {
    for (const k of Object.keys(patch.set)) out[Number(k)] = patch.set[k];
  }
  return out;
}

function applyMessageDelta(prev, d) {
  assert.ok(prev && d && d.id === prev.id, "delta must target an existing message");
  const next = Object.assign({}, prev);
  if (d.fields && typeof d.fields === "object") Object.assign(next, d.fields);
  if (Array.isArray(d.unset)) d.unset.forEach((k) => { delete next[k]; });
  if (typeof d.textAppend === "string") next.text = (typeof next.text === "string" ? next.text : "") + d.textAppend;
  if (d.toolsPatch) next.tools = applyArrayPatch(prev.tools, d.toolsPatch);
  if (d.executionPatch) {
    const ep = d.executionPatch;
    const nextExec = Object.assign({}, prev.execution && typeof prev.execution === "object" ? prev.execution : {});
    if (ep.fields && typeof ep.fields === "object") Object.assign(nextExec, ep.fields);
    if (Array.isArray(ep.unset)) ep.unset.forEach((k) => { delete nextExec[k]; });
    if (ep.itemsPatch) nextExec.items = applyArrayPatch(prev.execution && prev.execution.items, ep.itemsPatch);
    if (ep.thoughtsPatch) nextExec.thoughts = applyArrayPatch(prev.execution && prev.execution.thoughts, ep.thoughtsPatch);
    if (typeof ep.turnDiffAppend === "string") {
      nextExec.turnDiff = (typeof nextExec.turnDiff === "string" ? nextExec.turnDiff : "") + ep.turnDiffAppend;
    }
    next.execution = nextExec;
  }
  return next;
}

function applyClientFrame(current, rawFrame) {
  const event = /^event: (.+)$/m.exec(rawFrame)[1];
  const data = JSON.parse(/^data: (.+)$/m.exec(rawFrame)[1]);
  if (event === "session") return { event, data, bytes: Buffer.byteLength(rawFrame, "utf8"), state: JSON.parse(JSON.stringify(data.session)) };
  assert.equal(event, "session-patch");
  assert.equal(data.baseRev, current.rev);
  if (Number.isInteger(data.messageIndex)) {
    assert.equal(data.messageCount, current.messages.length);
    assert.equal(data.messages.length, 0);
    assert.equal(data.deltas.length, 1);
    const messages = current.messages.slice();
    messages[data.messageIndex] = applyMessageDelta(messages[data.messageIndex], data.deltas[0]);
    return { event, data, bytes: Buffer.byteLength(rawFrame, "utf8"), state: { ...data.session, messages } };
  }
  const byId = new Map(current.messages.map((m) => [m.id, m]));
  for (const m of data.messages || []) byId.set(m.id, JSON.parse(JSON.stringify(m)));
  for (const d of data.deltas || []) byId.set(d.id, applyMessageDelta(byId.get(d.id), d));
  return {
    event,
    data,
    bytes: Buffer.byteLength(rawFrame, "utf8"),
    state: { ...data.session, messages: data.messageIds.map((id) => byId.get(id)) },
  };
}

test("850KB+ streaming agent message followed by 5+ and 35+ queued/handoff rows emits <5KB session-patch deltas and catches in-place item edits", () => {
  const agentReply = {
    id: "m_agent_live",
    role: "agent",
    status: "streaming",
    text: "Initial analysis:\n",
    tools: buildLargeTools(220, 0),
    execution: {
      thoughts: ["Analyzing workspace architecture"],
      plan: null,
      items: buildLargeItems(220, 0),
      turnDiff: "--- a/a.js\n+++ b/a.js\n",
      counts: { tools: 176, reads: 0, files: 44 },
    },
  };
  const fullAgentBytes = Buffer.byteLength(JSON.stringify(agentReply), "utf8");
  assert.ok(fullAgentBytes > 800 * 1024, `expected >800KB streaming message, got ${fullAgentBytes}`);

  const session = {
    id: "s_large",
    rev: 1,
    busy: true,
    updatedAt: "2026-12-18T12:00:00.000Z",
    messages: [{ id: "m_u0", role: "user", text: "Run full refactor" }, agentReply],
  };

  const push = createSessionPush({ lookup: (id) => (id === session.id ? session : null), mirror() {} });
  let indexedClient = JSON.parse(JSON.stringify(session));
  let unindexedClient = JSON.parse(JSON.stringify(session));
  const indexedFrames = [];
  const unindexedFrames = [];

  const offIndexed = push.subscribe(session.id, {
    writableLength: 0,
    write(raw) {
      const res = applyClientFrame(indexedClient, raw);
      indexedClient = res.state;
      indexedFrames.push(res);
      return true;
    },
  }, { patch: true, delta: true, indexed: true });

  const offUnindexed = push.subscribe(session.id, {
    writableLength: 0,
    write(raw) {
      const res = applyClientFrame(unindexedClient, raw);
      unindexedClient = res.state;
      unindexedFrames.push(res);
      return true;
    },
  }, { patch: true, delta: true, indexed: false });

  try {
    // Append 6 queued user / group_turn handoff rows after the streaming agent message
    for (let q = 1; q <= 6; q++) {
      const qMsg = {
        id: `m_queued_${q}`,
        role: "user",
        kind: q % 2 === 0 ? "group_turn" : undefined,
        text: `Queued follow-up #${q}`,
      };
      session.messages.push(qMsg);
      session.rev++;
      push.emitSession(session, { changedMessageIds: [qMsg.id] });
    }

    indexedFrames.length = 0;
    unindexedFrames.length = 0;

    // 1. Text-only streaming tick must emit tiny delta (<5KB), NOT 850KB replacement
    agentReply.text += "Step 220 streaming progress chunk.\n";
    session.rev++;
    push.emitSessionSoon(session, agentReply.id, { now: true, textOnly: true });

    assert.equal(indexedFrames.length, 1);
    assert.ok(indexedFrames[0].bytes < 5 * 1024, `expected <5KB text delta, got ${indexedFrames[0].bytes}`);
    assert.equal(indexedFrames[0].data.messages.length, 0);
    assert.equal(indexedFrames[0].data.messageIndex, 1);
    assert.equal(unindexedFrames[0].data.messages.length, 0);
    assert.ok(unindexedFrames[0].bytes < 5 * 1024);

    // 2. Fresh-object execution rebuild (as relay._fillExecution produces) only sends changed item #219
    indexedFrames.length = 0;
    agentReply.execution = {
      ...agentReply.execution,
      items: buildLargeItems(220, 1),
      turnDiff: agentReply.execution.turnDiff + "@@ -1 +1 @@\n",
    };
    agentReply.tools = buildLargeTools(220, 1);
    session.rev++;
    push.emitSessionSoon(session, agentReply.id, { now: true, textOnly: false });

    assert.equal(indexedFrames.length, 1);
    assert.ok(indexedFrames[0].bytes < 5 * 1024, `expected <5KB tool delta, got ${indexedFrames[0].bytes}`);
    assert.deepEqual(Object.keys(indexedFrames[0].data.deltas[0].executionPatch.itemsPatch.set), ["219"]);
    assert.deepEqual(Object.keys(indexedFrames[0].data.deltas[0].toolsPatch.set), ["219"]);
    assert.equal(indexedFrames[0].data.deltas[0].executionPatch.turnDiffAppend, "@@ -1 +1 @@\n");

    // 3. Append 30 MORE queued messages (36 total after agentReply) to verify reuse retention beyond 32-message tail
    for (let q = 7; q <= 36; q++) {
      const qMsg = { id: `m_queued_${q}`, role: "user", text: `Queued #${q}` };
      session.messages.push(qMsg);
      session.rev++;
      push.emitSession(session, { changedMessageIds: [qMsg.id] });
    }
    indexedFrames.length = 0;
    agentReply.text += "Still delta-patched with 36 trailing messages!\n";
    session.rev++;
    push.emitSessionSoon(session, agentReply.id, { now: true, textOnly: true });
    assert.equal(indexedFrames[0].data.messages.length, 0);
    assert.ok(indexedFrames[0].bytes < 5 * 1024);

    // 4. In-place mutation of an already-completed historical item is still detected accurately
    indexedFrames.length = 0;
    agentReply.execution.items[1].output = "mutated-in-place";
    agentReply.tools[1].status = "failed";
    session.rev++;
    push.emitSessionSoon(session, agentReply.id, { now: true, textOnly: false });
    assert.deepEqual(Object.keys(indexedFrames[0].data.deltas[0].executionPatch.itemsPatch.set), ["1"]);
    assert.deepEqual(Object.keys(indexedFrames[0].data.deltas[0].toolsPatch.set), ["1"]);

    assert.deepEqual(indexedClient, JSON.parse(JSON.stringify(session)));
    assert.deepEqual(unindexedClient, JSON.parse(JSON.stringify(session)));
  } finally {
    offIndexed();
    offUnindexed();
    push._closeSessionPush();
  }
});

test("220-item group-lane tool ticks mirror rapidly with independent cloned items and adaptive push cost includes mirror work", async (t) => {
  const dataDir = tmpDir("large-lane-perf");
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true }],
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  t.after(async () => {
    await relay.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const project = path.join(dataDir, "proj");
  const parent = relay.createSession({ project, engine: "codex" });
  const lane = relay.createSession({ project, engine: "codex" });
  parent.groupLanes = { arch: lane.id };
  lane.parentSessionId = parent.id;
  lane.groupLane = { parentSessionId: parent.id, memberId: "arch" };

  const laneReply = {
    id: "m_lane_live",
    role: "agent",
    memberId: "arch",
    status: "streaming",
    text: "Working across 220 tool calls...\n",
    tools: buildLargeTools(220, 0),
    execution: {
      thoughts: ["Step 1", "Step 2"],
      plan: null,
      items: buildLargeItems(220, 0),
      turnDiff: "",
      counts: { tools: 176, reads: 0, files: 44 },
    },
  };
  lane.messages.push({ id: "m_lu0", role: "user", text: "Go" }, laneReply);
  lane.busy = true;
  relay.touchSession(lane);
  relay.emitSession(lane);

  // Add 5 group_turn handoff rows after the mirrored agent message in parent
  for (let h = 1; h <= 5; h++) {
    parent.messages.push({ id: `m_handoff_${h}`, role: "user", kind: "group_turn", text: `@reviewer handoff ${h}` });
    relay.touchSession(parent);
    relay.emitSession(parent, { changedMessageIds: [`m_handoff_${h}`] });
  }

  let parentClient = JSON.parse(JSON.stringify(parent));
  const parentFrames = [];
  const offParent = relay.subscribe(parent.id, {
    writableLength: 0,
    write(raw) {
      const event = /^event: (.+)$/m.exec(raw)?.[1];
      if (event === "session" || event === "session-patch") {
        const res = applyClientFrame(parentClient, raw);
        parentClient = res.state;
        parentFrames.push(res);
      }
      return true;
    },
  }, { patch: true, delta: true, childPatch: true, indexed: true });
  t.after(() => offParent());

  const mirroredReply = parent.messages.find((m) => m.laneMessageId === laneReply.id);
  assert.ok(mirroredReply, "parent holds mirrored agent reply");
  const firstClonedItem0 = mirroredReply.execution.items[0];
  const firstClonedItem1 = mirroredReply.execution.items[1];
  assert.notEqual(firstClonedItem0, laneReply.execution.items[0], "mirrored item must not share source reference");
  assert.notEqual(firstClonedItem0.files[0], laneReply.execution.items[0].files[0], "nested file object must not share source reference");

  // Run 25 non-textOnly tool output ticks (rebuilding fresh execution items each tick like _fillExecution)
  const started = performance.now();
  for (let tick = 1; tick <= 25; tick++) {
    laneReply.execution = {
      ...laneReply.execution,
      items: buildLargeItems(220, tick),
    };
    laneReply.tools = buildLargeTools(220, tick);
    relay.touchSession(lane);
    relay.emitSessionSoon(lane, laneReply.id, { now: true, textOnly: false });
  }
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 350, `expected 25 large group-lane mirror+delta ticks <350ms, took ${elapsedMs.toFixed(1)}ms`);

  // Completed items on mirrored message reused their independent clone references without sharing with source
  assert.equal(mirroredReply.execution.items[0], firstClonedItem0);
  assert.equal(mirroredReply.execution.items[1], firstClonedItem1);
  assert.notEqual(mirroredReply.execution.items[219], laneReply.execution.items[219]);
  assert.equal(mirroredReply.execution.items[219].output.endsWith("#tick_25"), true);

  // Parent coalesces the 25 burst mirror updates and emits compact <5KB delta frames despite 5 trailing handoff rows
  await waitUntil(() => parentFrames.length >= 1 && parentClient.rev === parent.rev, 1000);
  assert.ok(parentFrames.length >= 1 && parentFrames.length <= 25);
  for (const frame of parentFrames) {
    assert.ok(frame.bytes < 5 * 1024, `expected parent delta frame <5KB, got ${frame.bytes}`);
    assert.equal(frame.data.messages.length, 0);
  }

  // Verify isolation: mutating mirrored item in place does NOT mutate lane source, and next mirror repairs mirrored
  mirroredReply.execution.items[1].output = "tampered-on-parent";
  assert.notEqual(laneReply.execution.items[1].output, "tampered-on-parent");
  laneReply.execution = { ...laneReply.execution, items: buildLargeItems(220, 26) };
  relay.touchSession(lane);
  relay.emitSessionSoon(lane, laneReply.id, { now: true, textOnly: false });
  assert.equal(mirroredReply.execution.items[1].output, laneReply.execution.items[1].output);
  assert.notEqual(mirroredReply.execution.items[1], laneReply.execution.items[1]);
  await waitUntil(() => parentClient.rev === parent.rev, 1000);
  assert.deepEqual(parentClient, JSON.parse(JSON.stringify(parent)));

  // Verify session-push adaptive coalescing accounts for mirror() cost
  const laneMock = { id: "lane_cost", rev: 1, groupLane: { parentSessionId: "p_cost" }, messages: [{ id: "m1", role: "agent", status: "streaming", text: "a" }] };
  let mirrorBurnMs = 20;
  const costPush = createSessionPush({
    lookup: (id) => (id === laneMock.id ? laneMock : null),
    mirror() {
      const until = performance.now() + mirrorBurnMs;
      while (performance.now() < until) { /* burn synthetic mirror time */ }
    },
  });
  try {
    laneMock.rev++;
    costPush.emitSessionSoon(laneMock, "m1", { now: true, textOnly: true });
    let flushed = false;
    const offCost = costPush.subscribe(laneMock.id, {
      writableLength: 0,
      write() { flushed = true; return true; },
    }, { patch: true });
    laneMock.rev++;
    costPush.emitSessionSoon(laneMock, "m1", { textOnly: true });
    // After 50ms, adaptive gap (~80ms >= 20ms * 4) must still be coalescing (not flushed at 40ms floor)
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(flushed, false, "adaptive coalescing gap must include group-lane mirror cost (>50ms when mirror costs 20ms)");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(flushed, true, "coalesced frame flushes after adaptive window");
    offCost();
  } finally {
    costPush._closeSessionPush();
  }
});

test("GET /api/tasks?knownVersion=<v>&delta=1 returns unchanged, <5KB incremental deltas on 300+ tasks, and full fallback when needed", async (t) => {
  const dataDir = tmpDir("large-tasks-http");
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    nativeHistory: { home: path.join(dataDir, "empty-home"), env: {}, roots: {} },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), scanHarnessesAsync: async () => [], async close() {} },
  });
  const server = createAppServer({ relay, publicDir: dataDir, port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const bigGroupContext = "G".repeat(22 * 1024);
  for (let i = 0; i < 320; i++) {
    const id = `t_${String(i).padStart(4, "0")}`;
    const isLast = i === 319;
    relay.store.state.tasks[id] = {
      id,
      sessionId: `s_${i % 12}`,
      status: isLast ? "running" : "completed",
      createdAt: `2026-12-18T08:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      startedAt: "2026-12-18T08:00:01.000Z",
      finishedAt: isLast ? null : "2026-12-18T08:02:00.000Z",
      engine: "codex",
      model: "gpt-5.4",
      memberId: "m_arch",
      memberSnapshot: { id: "m_arch", name: "Architect", engine: "codex", model: "gpt-5.4" },
      groupTurn: { kind: "broadcast", roundId: `r_${i}`, triggerUserMessageId: `u_${i}` },
      executionEnded: !isLast,
      deliveryState: isLast ? "accepted" : "completed",
      turnId: `turn_${i}`,
      nativeId: `nat_${i}`,
      responseMessageId: `msg_${i}`,
      artifactIds: isLast ? [] : [`art_${i}`],
      input: {
        text: isLast ? "Active incremental check" : `Historical prompt #${i} ` + "P".repeat(1024),
        ...(isLast ? {} : { groupContext: bigGroupContext }),
        engine: "codex",
        model: "gpt-5.4",
        memberId: "m_arch",
        executionMode: "project",
        skillNames: ["canvas"],
        attachments: [],
        references: [],
      },
    };
  }

  const getJson = (urlPath) => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, bytes: Buffer.byteLength(body, "utf8"), data: JSON.parse(body) }));
    }).on("error", reject);
  });

  // 1. Initial full fetch (>7MB across 320 tasks)
  const full1 = await getJson("/api/tasks");
  assert.equal(full1.status, 200);
  assert.equal(full1.data.tasks.length, 320);
  assert.ok(full1.bytes > 7 * 1024 * 1024, `expected >7MB initial full payload, got ${full1.bytes}`);
  const v1 = full1.data.version;
  assert.ok(typeof v1 === "string" && v1.startsWith("tv1:320:"));

  // Verify warm relay.listTasks() memoization speed and deep clone safety
  const warmStart = performance.now();
  const warmList = relay.listTasks();
  const warmMs = performance.now() - warmStart;
  assert.ok(warmMs < 25, `expected warm relay.listTasks() on 320x22KB tasks <25ms, took ${warmMs.toFixed(2)}ms`);
  warmList.tasks[0].input.skillNames.push("mutated");
  warmList.tasks[0].artifactIds.push("mutated_art");
  const warmList2 = relay.listTasks();
  assert.deepEqual(warmList2.tasks[0].input.skillNames, ["canvas"], "cached publicTask projection must not leak caller mutations");
  assert.deepEqual(warmList2.tasks[0].artifactIds, ["art_0"]);

  // 2. Clean conditional delta poll -> unchanged (<120 bytes)
  const clean = await getJson(`/api/tasks?knownVersion=${encodeURIComponent(v1)}&delta=1`);
  assert.equal(clean.status, 200);
  assert.deepEqual(clean.data, { unchanged: true, version: v1 });
  assert.ok(clean.bytes < 120);

  // 3. Mutate 1 task, remove 1 task, add 1 new task -> compact delta (<5KB vs >7MB!)
  relay.store.state.tasks.t_0319.status = "completed";
  relay.store.state.tasks.t_0319.executionEnded = true;
  relay.store.state.tasks.t_0319.deliveryState = "completed";
  relay.store.state.tasks.t_0319.finishedAt = "2026-12-18T09:00:00.000Z";
  delete relay.store.state.tasks.t_0010;
  relay.store.state.tasks.t_0320 = {
    id: "t_0320",
    sessionId: "s_1",
    status: "queued",
    createdAt: "2026-12-18T09:01:00.000Z",
    engine: "codex",
    model: "gpt-5.4",
    input: { text: "Newly queued follow-up", engine: "codex", model: "gpt-5.4", executionMode: "project" },
  };

  const deltaStart = performance.now();
  const deltaRes = await getJson(`/api/tasks?knownVersion=${encodeURIComponent(v1)}&delta=1`);
  const deltaElapsed = performance.now() - deltaStart;
  assert.equal(deltaRes.status, 200);
  assert.equal(deltaRes.data.delta, true);
  assert.equal(deltaRes.data.baseVersion, v1);
  assert.notEqual(deltaRes.data.version, v1);
  assert.ok(deltaRes.bytes < 5 * 1024, `expected <5KB delta response, got ${deltaRes.bytes} bytes`);
  assert.ok(deltaElapsed < 40, `expected delta HTTP roundtrip <40ms, took ${deltaElapsed.toFixed(1)}ms`);
  assert.deepEqual(deltaRes.data.removedIds, ["t_0010"]);
  assert.deepEqual(deltaRes.data.upserts.map((x) => x.id), ["t_0319", "t_0320"]);

  // Reconstruct client task list from delta and verify bit-exact match with full GET /api/tasks
  const full2 = await getJson("/api/tasks");
  const removedSet = new Set(deltaRes.data.removedIds);
  const byId = new Map(full1.data.tasks.filter((x) => !removedSet.has(x.id)).map((x) => [x.id, x]));
  for (const u of deltaRes.data.upserts) byId.set(u.id, u);
  const merged = [...byId.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  assert.deepEqual(merged, full2.data.tasks);

  // 4. Omitting delta=1 still returns full { tasks, version }
  const noDeltaParam = await getJson(`/api/tasks?knownVersion=${encodeURIComponent(v1)}`);
  assert.equal(noDeltaParam.data.delta, undefined);
  assert.equal(noDeltaParam.data.tasks.length, 320);
  assert.equal(noDeltaParam.data.version, deltaRes.data.version);

  // 5. Unknown knownVersion with delta=1 falls back cleanly to full { tasks, version }
  const unknownBase = await getJson(`/api/tasks?knownVersion=${encodeURIComponent("tv1:320:unknown:base")}&delta=1`);
  assert.equal(unknownBase.data.delta, undefined);
  assert.equal(unknownBase.data.tasks.length, 320);
  assert.equal(unknownBase.data.version, deltaRes.data.version);
});
