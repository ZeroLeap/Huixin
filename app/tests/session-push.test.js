"use strict";

// Streaming push: coalescing, session patches and the save path. Synthetic
// engines only; no model calls, no fixed ports.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpDir, waitUntil } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createStore } = require("../lib/store");

function heldEngine() {
  const engine = {
    kind: "grok", onEvent: null, release: null, started: null,
    async start() {}, async initialize() {}, async close() {},
    pickAuthMethod() { return null; },
    async sessionNew() { return { sessionId: "native_1" }; },
    async sessionLoad() {},
    sessionPrompt() {
      return new Promise((resolve) => {
        engine.release = () => resolve({ stopReason: "end_turn" });
        engine.started();
      });
    },
  };
  engine.ready = new Promise((resolve) => { engine.started = resolve; });
  return engine;
}

function chunk(engine, text) {
  engine.onEvent({ type: "notification", method: "session/update", params: {
    sessionId: "native_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  } });
}

function subscriber(relay, sessionId, options) {
  const frames = [];
  const res = { writableLength: 0, write(raw) {
    const event = /^event: (.+)$/m.exec(raw)[1];
    frames.push({ event, data: JSON.parse(/^data: (.+)$/m.exec(raw)[1]) });
    return true;
  } };
  const off = relay.subscribe(sessionId, res, options);
  return { frames, res, off };
}

// What a patch/delta-aware client does (mirrors v05/js/model.js applySessionPatch):
// keep the last whole session and apply patches/deltas only when baseRev matches.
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
    if (typeof ep.turnDiffAppend === "string") nextExec.turnDiff = (typeof nextExec.turnDiff === "string" ? nextExec.turnDiff : "") + ep.turnDiffAppend;
    next.execution = nextExec;
  }
  return next;
}
function replay(frames, first) {
  let current = first;
  for (const { event, data } of frames) {
    if (event === "session") { current = data.session; continue; }
    assert.equal(event, "session-patch");
    assert.equal(data.baseRev, current.rev, "a patch must start from the revision the subscriber already has");
    const byId = new Map(current.messages.map((m) => [m.id, m]));
    for (const message of data.messages) byId.set(message.id, message);
    if (Array.isArray(data.deltas)) {
      for (const delta of data.deltas) {
        const updated = applyMessageDelta(byId.get(delta.id), delta);
        byId.set(updated.id, updated);
      }
    }
    current = { ...data.session, messages: data.messageIds.map((id) => byId.get(id)) };
    assert.equal(current.messages.every(Boolean), true);
  }
  return current;
}

async function start(t, { configure, effort } = {}) {
  const dataDir = tmpDir("push");
  const engine = heldEngine();
  if (configure) configure(engine);
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [{ id: "grok", name: "Grok", found: true }],
    createGrok: (opts) => { engine.onEvent = opts.onEvent; return engine; },
    artifactTimer: false, schedules: { timer: false }, skillRoots: [], mcpSources: [],
  });
  t.after(async () => { if (engine.release) engine.release(); await relay.close().catch(() => {}); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "grok" });
  const sending = relay.send(session.id, "synthetic question", { effort });
  await engine.ready;
  return { relay, engine, session, sending, dataDir };
}

test("ACP sends immediately when its exact session already reports the requested effort; a changed effort is applied", async t => {
  const calls = [];
  const f = await start(t, { effort: "high", configure(engine) {
    engine.sessionNew = async () => {
      engine.sessionId = "native_1";
      engine.currentEffort = "high";
      return { sessionId: engine.sessionId };
    };
    engine.setEffort = async ({ effort }) => { calls.push(effort); engine.currentEffort = effort; };
  } });
  assert.deepEqual(calls, []);
  f.engine.release();
  await f.sending;
  f.engine.ready = new Promise(resolve => { f.engine.started = resolve; });
  const next = f.relay.send(f.session.id, "synthetic follow-up", { effort: "low" });
  await f.engine.ready;
  assert.deepEqual(calls, ["low"]);
  f.engine.release();
  await next;
});

test("first visible text immediately reaches the lane and group while subsequent chunks stay coalesced", async (t) => {
  const { relay, engine, session: lane, sending } = await start(t);
  const parent = relay.createSession({ project: lane.project, engine: "grok" });
  parent.groupLanes = { member: lane.id };
  lane.parentSessionId = parent.id;
  lane.groupLane = { parentSessionId: parent.id, memberId: "member" };
  const direct = subscriber(relay, lane.id, { patch: true });
  const group = subscriber(relay, parent.id, { patch: true, childPatch: true });
  t.after(() => { direct.off(); group.off(); });
  relay.emitSession(lane);
  const response = lane.messages.at(-1);
  const mirrored = parent.messages.at(-1);
  chunk(engine, " ");
  assert.equal(response.firstTextAt, undefined);
  direct.frames.length = 0;
  group.frames.length = 0;
  chunk(engine, "first");
  const stamp = response.firstTextAt;
  assert.ok(Number.isFinite(Date.parse(stamp)));
  assert.equal(mirrored.firstTextAt, stamp);
  const containsFirst = frame => frame.event === "session-patch" && frame.data.messages.some(m => m.text.trim() === "first");
  assert.ok(direct.frames.some(containsFirst));
  assert.ok(group.frames.some(containsFirst));
  const count = direct.frames.length;
  chunk(engine, " second");
  assert.equal(response.firstTextAt, stamp);
  assert.equal(direct.frames.length, count);
  engine.release();
  await sending;
});

test("a final-only adapter supplies the first body receipt without dating an empty turn", async t => {
  for (const body of ["final-only response", ""]) {
    const f = await start(t, { configure(engine) {
      engine.sessionPrompt = () => new Promise(resolve => {
        engine.release = () => resolve({ stopReason: "end_turn", text: body });
        engine.started();
      });
    } });
    const response = f.session.messages.at(-1);
    assert.equal(response.firstTextAt, undefined);
    f.engine.release();
    await f.sending;
    if (body) assert.ok(Number.isFinite(Date.parse(response.firstTextAt)));
    else assert.equal(response.firstTextAt, undefined);
  }
});

test("streaming progress reaches a patch subscriber as patches that rebuild the exact session", async (t) => {
  const f = await start(t);
  const first = JSON.parse(JSON.stringify(f.relay.getSession(f.session.id)));
  const patchSub = subscriber(f.relay, f.session.id, { patch: true });
  const plainSub = subscriber(f.relay, f.session.id);

  for (let i = 0; i < 40; i++) {
    chunk(f.engine, `w${i} `);
    if (i % 10 === 9) await new Promise((resolve) => setTimeout(resolve, 60));
  }
  const expected = Array.from({ length: 40 }, (_, i) => `w${i} `).join("");
  const agentText = (session) => session.messages.at(-1).text;
  await waitUntil(() => patchSub.frames.length > 0 && agentText(replay(patchSub.frames, first)) === expected, 2000);

  assert.equal(patchSub.frames.some((frame) => frame.event === "session-patch"), true);
  assert.equal(patchSub.frames.length < 40, true, "40 chunks must not produce 40 pushes");
  // A patch carries the changed message only, never the user's message again.
  for (const frame of patchSub.frames.filter((item) => item.event === "session-patch")) {
    assert.deepEqual(frame.data.messages.map((m) => m.role), ["agent"]);
    assert.equal(Object.hasOwn(frame.data.session, "messages"), false);
  }
  // A subscriber that did not ask for patches still gets whole sessions only.
  assert.equal(plainSub.frames.every((frame) => frame.event === "session"), true);
  assert.equal(agentText(plainSub.frames.at(-1).data.session), expected);

  const live = JSON.parse(JSON.stringify(f.relay.getSession(f.session.id)));
  assert.deepEqual(replay(patchSub.frames, first), live);

  f.engine.release();
  await f.sending;
  const done = JSON.parse(JSON.stringify(f.relay.getSession(f.session.id)));
  assert.deepEqual(replay(patchSub.frames, first), done);
  assert.equal(patchSub.frames.at(-1).event, "session-patch", "an in-sync patch subscriber receives turn end as a compact session-patch");
  assert.equal(plainSub.frames.at(-1).event, "session", "a plain subscriber still receives a whole session at turn end");
  assert.equal(done.busy, false);
});

test("parent subscription receives a child baseline, compact deltas and a fresh baseline after a gap", async t => {
  const { relay, engine, session, sending } = await start(t);
  const parent = relay.createSession({ project: session.project, engine: session.engine });
  session.parentSessionId = parent.id;
  const oldMessage = { id: "old", role: "user", text: "x".repeat(256 * 1024) };
  session.messages.unshift(oldMessage);
  const optIn = { patch: true, childPatch: true };
  const parentSub = subscriber(relay, parent.id, optIn);
  const legacy = subscriber(relay, parent.id, { patch: true });
  relay.emitSession(session);
  assert.equal(parentSub.frames.at(-1).event, "child-session");
  const fresh = subscriber(relay, parent.id, optIn);
  chunk(engine, "one");
  await waitUntil(() => parentSub.frames.length >= 2 && fresh.frames.length, 2000);
  const delta = parentSub.frames.at(-1);
  assert.equal(delta.event, "child-session-patch");
  assert.equal(delta.data.baseRev, parentSub.frames[0].data.session.rev);
  assert.equal(delta.data.messages.length, 1);
  assert.ok(JSON.stringify(delta.data).length < oldMessage.text.length / 4);
  assert.equal(fresh.frames[0].event, "child-session");
  assert.equal(legacy.frames.at(-1).event, "child-session");
  parentSub.res.writableLength = 512 * 1024;
  const before = legacy.frames.length;
  chunk(engine, "two");
  await waitUntil(() => legacy.frames.length > before, 2000);
  parentSub.res.writableLength = 0;
  chunk(engine, "three");
  await waitUntil(() => parentSub.frames.length >= 3, 2000);
  assert.equal(parentSub.frames.at(-1).event, "child-session");
  assert.equal(parentSub.frames.at(-1).data.session.messages.at(-1).text, "onetwothree");
  engine.release();
  await sending;
});

test("a change made outside the streaming path forces a whole session instead of a patch", async (t) => {
  const f = await start(t);
  const first = JSON.parse(JSON.stringify(f.relay.getSession(f.session.id)));
  const sub = subscriber(f.relay, f.session.id, { patch: true });

  chunk(f.engine, "one ");
  await waitUntil(() => sub.frames.length === 1, 1000);
  await new Promise((resolve) => setTimeout(resolve, 60));
  // Someone edits the session without announcing it through emitSession.
  const live = f.relay.store.state.sessions[f.session.id];
  live.messages[0].text = "edited elsewhere";
  f.relay.touchSession(live);
  const before = sub.frames.length;
  chunk(f.engine, "two ");
  await waitUntil(() => sub.frames.length > before, 1000);

  assert.equal(sub.frames.at(-1).event, "session");
  assert.equal(replay(sub.frames, first).messages[0].text, "edited elsewhere");
  assert.deepEqual(replay(sub.frames, first), JSON.parse(JSON.stringify(f.relay.getSession(f.session.id))));
});

test("a subscriber that joins mid-stream or falls behind gets a whole session before any patch", async (t) => {
  const f = await start(t);
  const early = subscriber(f.relay, f.session.id, { patch: true });
  chunk(f.engine, "a ");
  await waitUntil(() => early.frames.length === 1, 1000);

  // Joins between two flushes: its first event must not be a patch against a
  // revision it never saw.
  chunk(f.engine, "b ");
  const lateFirst = JSON.parse(JSON.stringify(f.relay.getSession(f.session.id)));
  const late = subscriber(f.relay, f.session.id, { patch: true });
  chunk(f.engine, "c ");
  await waitUntil(() => late.frames.length > 0, 1000);
  assert.equal(replay(late.frames, lateFirst).messages.at(-1).text, "a b c ");

  // A subscriber with a large unsent backlog is skipped, then resynchronised
  // with a whole session once it drains.
  const slowFirst = JSON.parse(JSON.stringify(f.relay.getSession(f.session.id)));
  const slow = subscriber(f.relay, f.session.id, { patch: true });
  slow.res.writableLength = 10 * 1024 * 1024;
  await new Promise((resolve) => setTimeout(resolve, 60));
  chunk(f.engine, "d ");
  await waitUntil(() => early.frames.at(-1).data.rev === f.relay.getSession(f.session.id).rev
    || early.frames.at(-1).data.session?.rev === f.relay.getSession(f.session.id).rev, 1000);
  assert.equal(slow.frames.length, 0);
  slow.res.writableLength = 0;
  await waitUntil(() => slow.frames.length > 0, 2000);
  assert.equal(slow.frames[0].event, "session");
  assert.equal(replay(slow.frames, slowFirst).messages.at(-1).text, "a b c d ");
});

test("saves rotate the previous file into last-good without indentation and stay loadable", () => {
  const dataDir = tmpDir("push-save");
  let store;
  try {
    store = createStore(dataDir);
    store.state.settings.theme = "dark";
    store.save();
    store.state.settings.theme = "light";
    store.save();
    const main = fs.readFileSync(path.join(dataDir, "state.json"), "utf8");
    const bak = fs.readFileSync(path.join(dataDir, "state.json.last-good"), "utf8");
    assert.equal(JSON.parse(main).settings.theme, "light");
    assert.equal(JSON.parse(bak).settings.theme, "dark");
    assert.equal(main.trim().includes("\n"), false);
    assert.equal(fs.existsSync(path.join(dataDir, "state.json.tmp")), false);

    // A file damaged behind this process's back is caught at the next start
    // and never rotated over a good last-good.
    store.close();
    fs.writeFileSync(path.join(dataDir, "state.json"), "{ truncated", "utf8");
    store = createStore(dataDir);
    assert.equal(store.state.settings.theme, "dark");
    store.state.settings.theme = "light";
    store.save();
    const legacy = JSON.stringify(store.state, null, 2);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")).settings.theme, "light");
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "state.json.last-good"), "utf8")).settings.theme, "dark");

    // The window between the two renames: state.json is missing, last-good
    // holds the previous complete state, and loading recovers it.
    store.close();
    fs.rmSync(path.join(dataDir, "state.json"));
    store = createStore(dataDir);
    assert.equal(store.state.settings.theme, "dark");

    // State files written by earlier versions (indented) still load.
    store.close();
    fs.writeFileSync(path.join(dataDir, "state.json"), legacy + "\n", "utf8");
    store = createStore(dataDir);
    assert.equal(store.state.settings.theme, "light");
  } finally {
    store?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("deferred save waits 200 ms after a fast save and ten times the last save's duration, at most 5 s", async (t) => {
  const dataDir = tmpDir("save-delay");
  const relay = createRelay({ dataDir, createGrok: () => heldEngine(), schedules: { timer: false } });
  t.after(async () => { t.mock.timers.reset(); await relay.close().catch(() => {}); fs.rmSync(dataDir, { recursive: true, force: true }); });
  let elapsed = 0, controlCost = 0;
  t.mock.method(performance, "now", () => elapsed);
  const save = relay.store.save.bind(relay.store);
  const controls = t.mock.method(relay.store, "save", () => {
    const result = save();
    elapsed += controlCost;
    return result;
  });
  const stages = t.mock.method(relay.store, "saveDeferred");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const firesBetween = async (after, by) => {
    const before = stages.mock.callCount();
    const theme = before % 2 ? "light" : "dark";
    relay.store.state.settings.theme = theme;
    relay.saveSoon(); relay.saveSoon();
    t.mock.timers.tick(after);
    assert.equal(stages.mock.callCount(), before, `no save within ${after} ms`);
    t.mock.timers.tick(by - after);
    assert.equal(stages.mock.callCount(), before + 1, `exactly one save by ${by} ms`);
    await relay.store.flushDeferred();
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")).settings.theme, theme);
  };
  relay.saveNow();
  await firesBetween(199, 200);
  controlCost = 45; relay.saveNow();
  controlCost = 0;
  await firesBetween(449, 450);
  await firesBetween(199, 200);
  controlCost = 510; relay.saveNow();
  controlCost = 0;
  await firesBetween(4999, 5000);
  // saveNow cancels a pending deferred save instead of saving twice.
  relay.saveSoon();
  const before = controls.mock.callCount(), stagesBefore = stages.mock.callCount();
  relay.saveNow();
  t.mock.timers.tick(10000);
  assert.equal(controls.mock.callCount(), before + 1);
  assert.equal(stages.mock.callCount(), stagesBefore);
});

test("HTTP SSE events skips full multi-MB session serialization when knownRev matches and falls back when stale", async (t) => {
  const http = require("http");
  const { createAppServer } = require("../lib/http");
  const dataDir = tmpDir("sse-known-rev");
  const project = tmpDir("sse-known-rev-proj");
  const relay = createRelay({ dataDir, noModelCalls: true, schedules: { timer: false } });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  });

  const session = relay.createSession({ project, engine: "codex" });
  session.messages.push({ id: "m_big", role: "agent", engine: "codex", status: "completed", text: "X".repeat(64 * 1024), createdAt: new Date().toISOString() });
  relay.touchSession(session);
  const rev = session.rev;

  const readFirstSseEvent = (urlPath) => new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: urlPath }, (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c.toString("utf8");
        const sep = buf.indexOf("\n\n");
        if (sep >= 0) {
          req.destroy();
          const frame = buf.slice(0, sep);
          const ev = /^event:\s*(.+)$/m.exec(frame)?.[1]?.trim();
          const dataLine = /^data:\s*(.+)$/m.exec(frame)?.[1]?.trim();
          resolve({ event: ev, rawLength: frame.length, data: dataLine ? JSON.parse(dataLine) : null });
        }
      });
    });
    req.on("error", (err) => { if (err.code !== "ECONNRESET") reject(err); });
  });

  const unchanged = await readFirstSseEvent(`/api/sessions/${encodeURIComponent(session.id)}/events?patch=1&childPatch=1&knownRev=${rev}`);
  assert.equal(unchanged.event, "session-unchanged");
  assert.equal(unchanged.data.id, session.id);
  assert.equal(unchanged.data.rev, rev);
  assert.ok(unchanged.rawLength < 256, "session-unchanged frame must stay tiny instead of serializing multi-KB/MB history");

  const stale = await readFirstSseEvent(`/api/sessions/${encodeURIComponent(session.id)}/events?patch=1&childPatch=1&knownRev=${rev - 1}`);
  assert.equal(stale.event, "session");
  assert.equal(stale.data.session.rev, rev);
  assert.ok(stale.rawLength > 60 * 1024);
});

test("emitSession streams turn-start, metadata, and turn-end as compact patches and falls back to full on rev mismatch or structural removal", async (t) => {
  const dataDir = tmpDir("emit-patch");
  const engine = heldEngine();
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [{ id: "grok", name: "Grok", found: true }],
    createGrok: (opts) => { engine.onEvent = opts.onEvent; return engine; },
    artifactTimer: false, schedules: { timer: false }, skillRoots: [], mcpSources: [],
  });
  t.after(async () => { if (engine.release) engine.release(); await relay.close().catch(() => {}); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const session = relay.createSession({ project: path.join(dataDir, "proj"), engine: "grok" });
  const bigHistory = "h".repeat(128 * 1024);
  session.messages.push(
    { id: "hist_u1", role: "user", text: "prior question", createdAt: new Date(2026, 0, 1).toISOString() },
    { id: "hist_a1", role: "agent", engine: "grok", status: "completed", text: bigHistory, createdAt: new Date(2026, 0, 1, 0, 1).toISOString() },
  );
  // Normalize via getSession just like GET /api/sessions/:id/events does before subscribing.
  const first = JSON.parse(JSON.stringify(relay.getSession(session.id)));
  const fullSnapshotBytes = Buffer.byteLength(JSON.stringify(first));

  let deltaBytes = 0;
  const deltaFrames = [];
  const deltaRes = { writableLength: 0, write(raw) {
    deltaBytes += Buffer.byteLength(raw);
    const event = /^event: (.+)$/m.exec(raw)[1];
    deltaFrames.push({ event, data: JSON.parse(/^data: (.+)$/m.exec(raw)[1]) });
    return true;
  } };
  const offDelta = relay.subscribe(session.id, deltaRes, { patch: true, delta: true });
  const patchSub = subscriber(relay, session.id, { patch: true });
  const plainSub = subscriber(relay, session.id);
  t.after(() => { offDelta(); patchSub.off(); plainSub.off(); });

  const sending = relay.send(session.id, "short prompt");
  await engine.ready;
  chunk(engine, "alpha ");
  chunk(engine, "beta");
  engine.release();
  await sending;

  const done = JSON.parse(JSON.stringify(relay.getSession(session.id)));
  assert.equal(deltaFrames.every((f) => f.event === "session-patch"), true, "in-sync delta subscriber must receive zero full snapshots across a clean turn");
  assert.equal(patchSub.frames.every((f) => f.event === "session-patch"), true, "in-sync patch subscriber must receive zero full snapshots across a clean turn");
  assert.equal(plainSub.frames.every((f) => f.event === "session"), true, "plain subscriber must receive only full sessions");
  assert.ok(deltaBytes < fullSnapshotBytes / 4, `expected compact delta stream (${deltaBytes}B) to be << single full snapshot (${fullSnapshotBytes}B)`);
  assert.deepEqual(replay(deltaFrames, first), done);
  assert.deepEqual(replay(patchSub.frames, first), done);

  // 1) Rev mismatch (unaccounted touchSession outside emitSession) forces full snapshot fallback.
  const live = relay.store.state.sessions[session.id];
  const beforeMismatch = deltaFrames.length;
  live.messages[0].text = "untracked mutation";
  relay.touchSession(live);
  relay.touchSession(live);
  relay.emitSession(live, { changedMessageIds: [] });
  assert.equal(deltaFrames.length, beforeMismatch + 1);
  assert.equal(deltaFrames.at(-1).event, "session");
  assert.equal(patchSub.frames.at(-1).event, "session");
  assert.deepEqual(replay(deltaFrames, first), JSON.parse(JSON.stringify(relay.getSession(session.id))));

  // 2) Structural message removal / truncation forces full snapshot fallback even when rev is contiguous.
  live.messages.pop();
  relay.touchSession(live);
  relay.emitSession(live, { changedMessageIds: [] });
  assert.equal(deltaFrames.at(-1).event, "session");
  assert.equal(patchSub.frames.at(-1).event, "session");
  assert.deepEqual(replay(deltaFrames, first), JSON.parse(JSON.stringify(relay.getSession(session.id))));

  // 3) Unannotated emitSession (e.g. revert/external caller) always sends a full snapshot.
  live.title = "reverted title";
  relay.touchSession(live);
  relay.emitSession(live);
  assert.equal(deltaFrames.at(-1).event, "session");
  assert.deepEqual(replay(deltaFrames, first), JSON.parse(JSON.stringify(relay.getSession(session.id))));

  // 4) A behind listener falls back to a full snapshot while an in-sync listener receives a compact patch.
  const behindSub = subscriber(relay, session.id, { patch: true, delta: true });
  t.after(() => behindSub.off());
  // Simulate behindSub lagging behind by one revision: backlog it during a coalesced push, then drain.
  behindSub.res.writableLength = 10 * 1024 * 1024;
  live.title = "rev-step-1";
  relay.touchSession(live);
  relay.emitSessionSoon(live, live.messages[0].id, { now: true });
  assert.equal(behindSub.frames.length, 0);
  behindSub.res.writableLength = 0;
  live.title = "rev-step-2";
  relay.touchSession(live);
  relay.emitSession(live, { changedMessageIds: [] });
  assert.equal(deltaFrames.at(-1).event, "session-patch", "in-sync listener stays on compact session-patch");
  assert.equal(behindSub.frames.at(-1).event, "session", "behind listener catches up via full snapshot");
  assert.equal(behindSub.frames.at(-1).data.session.title, "rev-step-2");
});
