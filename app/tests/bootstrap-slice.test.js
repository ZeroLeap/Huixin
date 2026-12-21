"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { coldSummaries } = require("../lib/session-summary");
const { createMemoryVault } = require("../lib/model-sources");
const { restoreColdSessions } = require("../lib/cold-sessions");
const { fileOf } = require("../lib/store");

async function fixture(t) {
  const dir = tmpDir("bootstrap-slice");
  const home = path.join(dir, "home");
  const vault = createMemoryVault();
  vault.get = () => { throw Error("unexpected credential request"); };
  const relay = createRelay({
    dataDir: dir, noModelCalls: true, integrationEnv: {}, resolveEngines: () => [],
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    libraryHome: home, skillRoots: [], mcpSources: [], modelSourceVault: vault, antigravityAccountVault: vault,
    nativeHistory: { home, roots: {
      codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [], antigravity: [],
    } },
  });
  const server = createAppServer({ relay, publicDir: dir, port: 0, noModelCalls: true });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const state = relay.store.state;
  const initial = { sessions: state.sessions, tasks: state.tasks, artifacts: state.artifacts, order: state.order };
  Object.assign(state, { sessions: {}, tasks: {}, artifacts: {}, order: [] });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    Object.assign(state, initial);
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = server.address().port;
  assert.notEqual(port, 8809);
  async function get(route, expected = 200) {
    const response = await fetch("http://127.0.0.1:" + port + "/api/" + route, {
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, expected, route);
    return response.json();
  }
  function session(id, props = {}) {
    state.order.push(id);
    return state.sessions[id] = { id, messages: [{ id: "m", role: "user", text: "message-" + id }], ...props };
  }
  function task(id, i, props = {}) {
    return state.tasks[id] = { id, sessionId: "parent", status: "completed",
      createdAt: new Date(1700000000000 + i * 1000).toISOString(), input: { text: id }, ...props };
  }
  return { relay, state, get, session, task, origin: "http://127.0.0.1:" + port };
}

test("a large live group opens on a bounded whole-message tail and still returns a complete matching snapshot", async t => {
  const { origin, session, get } = await fixture(t);
  const messages = Array.from({ length: 640 }, (_, i) => ({
    id: "row_" + i, role: "agent", text: "合成历史".repeat(627) + i, memberId: i % 2 ? "a" : "b",
    laneSessionId: i % 2 ? "laneA" : "laneB", status: i === 639 ? "streaming" : "completed",
  }));
  messages.at(-1).approvals = [{ id: "wait", status: "pending" }];
  const group = session("room", { busy: true, rev: 91, groupLanes: { a: "laneA", b: "laneB" }, messages });
  const url = origin + "/api/sessions/room";
  const times = [];
  let snapshot;
  for (let i = 0; i < 10; i++) {
    const begin = performance.now();
    snapshot = await get("sessions/room?tail=40");
    times.push(performance.now() - begin);
    assert.deepEqual(snapshot.historyWindow, { total: 640, start: 600, hasMore: true });
    assert.deepEqual(snapshot.messages, group.messages.slice(-40));
    assert.equal(snapshot.rev, 91);
    assert.deepEqual(snapshot.groupLanes, group.groupLanes);
  }
  const start = performance.now();
  const res = await fetch(url, { headers: { "Accept-Encoding": "gzip" } });
  const full = await res.json();
  const fullMs = performance.now() - start;
  assert.equal(res.headers.get("content-encoding"), "gzip");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("vary"), "Accept-Encoding");
  assert.equal(full.historyWindow, undefined);
  assert.deepEqual(full.messages, group.messages);
  assert.equal(group.messages.length, 640);
  assert.equal(group.historyWindow, undefined);
  const size = obj => Buffer.byteLength(JSON.stringify(obj));
  assert.ok(size(snapshot) < 400 * 1024);
  assert.ok(size(full) > 4.6 * 1024 * 1024);
  const preview = await fetch(origin + "/api/state?sessionSummary=1&previewSessionId=room", {
    headers: { "Accept-Encoding": "gzip" },
  });
  assert.equal(preview.headers.get("content-encoding"), "gzip");
  assert.ok(Number(preview.headers.get("content-length")) < size(snapshot));
  assert.deepEqual((await preview.json()).sessions.room.messages, group.messages);
  t.diagnostic(JSON.stringify({ fullBytes: size(full), tailBytes: size(snapshot), fullMs,
    tailMs: times.map(t => Number(t.toFixed(1))) }));
  const identity = await fetch(url + "?tail=200", { headers: { "Accept-Encoding": "gzip;q=0" } });
  assert.equal(identity.headers.get("content-encoding"), null);
  const bounded = await identity.json();
  assert.ok(bounded.historyWindow.start > 440);
  assert.deepEqual(bounded.messages, group.messages.slice(bounded.historyWindow.start));
  messages.push({ id: "long", role: "user", text: "A".repeat(430000) });
  group.rev++;
  const latest = await get("sessions/room?tail=40");
  assert.deepEqual(latest.messages, [messages.at(-1)]);
  assert.equal(latest.rev, 92);
  assert.equal(latest.historyWindow.start, 640);
});

test("tail requests overlapping a hot group save keep the matching revision and full history", async t => {
  const { relay, session, get } = await fixture(t);
  const messages = Array.from({ length: 640 }, (_, i) => ({
    id: "msg_" + i, role: "agent", text: "history-" + i + "-".repeat(7800), memberId: "a", status: "completed",
  }));
  messages.push({ id: "current", role: "agent", status: "streaming", text: "rev-1" });
  const group = session("large", { busy: true, rev: 1, groupLanes: { a: "lane" }, messages });
  relay.saveNow();
  const shard = () => JSON.parse(fs.readFileSync(fileOf(relay.store.dataDir), "utf8")).sessions.large._bodyV1;
  const initial = shard();
  assert.equal(initial.prefix, true);
  const times = [];
  for (let i = 2; i <= 6; i++) {
    const start = performance.now();
    const response = get("sessions/large?tail=40");
    await new Promise(resolve => setImmediate(resolve));
    group.rev = i;
    messages.at(-1).text = "rev-" + i;
    relay.saveNow();
    const view = await response;
    times.push(Math.round(performance.now() - start));
    assert.ok([i - 1, i].includes(view.rev));
    assert.equal(view.messages.at(-1).text, "rev-" + view.rev);
    assert.equal(view.historyWindow.total, 641);
    assert.equal(view.messages.length, 40);
    assert.equal(shard().sha256, initial.sha256);
  }
  assert.deepEqual((await get("sessions/large")).messages, messages);
  t.diagnostic(JSON.stringify({ tailWithSaveMs: times }));
});

test("tail validates bounds, keeps small and empty histories intact and respects cold session loading", async t => {
  const { session, get, state, relay } = await fixture(t);
  session("empty", { messages: [] });
  assert.deepEqual((await get("sessions/empty?tail=40")).historyWindow, { total: 0, start: 0, hasMore: false });
  for (const n of ["", "0", "-1", "01", "2.5", "40x", "201", "1&tail=2"]) {
    assert.equal((await get("sessions/empty?tail=" + n, 400)).error, "invalid_tail");
  }
  await get("sessions/missing?tail=2", 404);
  session("cold", { archived: true, rev: 2, messages: [{ id: "1", role: "user", text: "older" },
    { id: "2", role: "agent", text: "newest" }] });
  relay.saveNow();
  const root = relay.store.dataDir;
  const { sessions } = JSON.parse(fs.readFileSync(fileOf(root), "utf8"));
  assert.ok(sessions.cold._bodyV1);
  restoreColdSessions(sessions, root);
  state.sessions.cold = sessions.cold;
  const latest = await get("sessions/cold?tail=1");
  assert.deepEqual(latest.historyWindow, { total: 2, start: 1, hasMore: true });
  assert.equal(latest.messages[0].text, "newest");
  const both = await get("sessions/cold?tail=2");
  assert.deepEqual(both.historyWindow, { total: 2, start: 0, hasMore: false });
  assert.deepEqual(both.messages, (await get("sessions/cold")).messages);
});

test("bootstrap keeps active and unresolved work plus latest 50, never opens unrelated inputs or diff blobs", async t => {
  const { state, get, session, task } = await fixture(t);
  session("parent", { groupLanes: { agent: "child", stale: "other" } });
  session("child", { parentSessionId: "parent", groupLane: { parentSessionId: "parent", memberId: "agent" } });
  session("other");
  for (const status of ["queued", "starting", "running", "stopping", "paused", "interrupted"]) task(status, 0, { status });
  task("unconfirmed", 0, { status: "failed", nativeId: "thread", executionEnded: false });
  task("blocked", 0, { status: "failed", restartBlockedReason: "recheck" });
  task("already", 0, { status: "paused", resumedBy: "running" });
  for (let i = 749; i >= 0; --i) task("t" + i, i, { input: { text: "A".repeat(2600) } });
  const old = state.tasks.t0;
  const saved = old.input;
  Object.defineProperty(old, "input", { configurable: true, get() { throw Error("cold prompt projected"); } });
  for (let i = 0; i < 2954; ++i) {
    const id = "a" + i;
    state.artifacts[id] = { id, sessionId: "other", note: "B".repeat(840) };
  }
  state.artifacts.parent = { id: "parent", sessionId: "parent", diffBlob: "private-diff", diffSha256: "test" };
  state.artifacts.child = { id: "child", sessionId: "child", beforeBlob: "private-before" };
  const summary = await get("state?sessionSummary=1&previewSessionId=parent");
  assert.equal(summary.taskCount, 759);
  assert.equal(summary.tasksTruncated, true);
  assert.equal(Object.keys(summary.tasks).length, 58);
  for (const key of ["queued", "starting", "running", "stopping", "paused", "interrupted", "unconfirmed", "blocked", "t700", "t749"]) {
    assert.ok(summary.tasks[key], key);
  }
  assert.equal(summary.tasks.t699, undefined);
  assert.equal(summary.tasks.already, undefined);
  assert.equal(summary.tasks.unconfirmed.executionPhase, "unconfirmed");
  assert.equal(summary.artifactCount, 2956);
  assert.equal(summary.artifactsTruncated, true);
  assert.deepEqual(Object.keys(summary.artifacts), ["parent", "child"]);
  assert.equal(summary.artifacts.child.beforeBlob, true);
  assert.equal(summary.artifacts.parent.diffBlob, undefined);
  assert.equal(summary.sessions.parent.messages[0].text, "message-parent");
  assert.equal(summary.sessions.child._summary, true);
  for (const suffix of ["", "&previewSessionId=missing", "&previewSessionId=__proto__"]) {
    const empty = await get("state?sessionSummary=1" + suffix);
    assert.deepEqual(empty.artifacts, {});
    assert.ok(Object.values(empty.sessions).every(s => s._summary));
  }
  Object.defineProperty(old, "input", { value: saved, enumerable: true, configurable: true, writable: true });
  const full = await get("state");
  assert.equal(Object.keys(full.tasks).length, 759);
  assert.equal(Object.keys(full.artifacts).length, 2956);
  assert.equal(full.tasksTruncated, undefined);
  const bytes = obj => Buffer.byteLength(JSON.stringify(obj));
  t.diagnostic("Synthetic bootstrap bytes " + bytes(full) + " -> " + bytes(summary));
  assert.ok(bytes(summary) < bytes(full) / 10);
});

test("a corrupt preview keeps the directory usable while only that detail needs repair", async t => {
  const { relay, get, session, state } = await fixture(t);
  session("healthy");
  session("broken", { engine: "codex", title: "Saved header", archived: true, rev: 1 });
  relay.saveNow();
  const root = relay.store.dataDir;
  const { sessions } = JSON.parse(fs.readFileSync(fileOf(root), "utf8"));
  restoreColdSessions(sessions, root);
  state.sessions.broken = sessions.broken;
  const file = path.join(root, "sessions", "broken.json");
  const body = fs.readFileSync(file, "utf8");
  const altered = body.replace("message-broken", "message-tamper");
  assert.notEqual(altered, body);
  assert.equal(Buffer.byteLength(altered), Buffer.byteLength(body));
  fs.writeFileSync(file, altered);
  const url = "state?sessionSummary=1&previewSessionId=broken";
  const summary = await get(url);
  assert.deepEqual(summary.previewError, { sessionId: "broken", code: "SESSION_BODY_UNAVAILABLE" });
  assert.equal(summary.sessions.broken.title, "Saved header");
  assert.equal(summary.sessions.broken._summary, true);
  assert.equal(summary.sessions.broken._messageCount, 1);
  assert.equal(summary.sessions.healthy._summary, true);
  assert.equal((await get("sessions/healthy")).messages[0].text, "message-healthy");
  assert.equal((await get("sessions/broken", 503)).code, "SESSION_BODY_UNAVAILABLE");
  assert.ok(relay.store.sessionBodySize(sessions.broken) > 0);
  fs.writeFileSync(file, body);
  const restored = await get(url);
  assert.equal(restored.previewError, undefined);
  assert.equal(restored.sessions.broken.messages[0].text, "message-broken");
  assert.equal((await get("sessions/broken")).messages[0].text, "message-broken");

  // Only a shard availability error permits fallback to a directory row.
  coldSummaries.set(state.sessions.healthy, { count: 1 });
  Object.defineProperty(state.sessions.healthy, "messages", {
    get() { throw Object.assign(Error("unexpected preview error"), { code: "OTHER" }); },
  });
  assert.equal((await get("state?sessionSummary=1&previewSessionId=healthy", 500)).error, "unexpected preview error");
});

test("tasks filter before limit, retain stable order and never reuse a partial version for a full refresh", async t => {
  const { get, task, session, state } = await fixture(t);
  session("parent");
  const props = { workflowId: "w" };
  for (const [id, ts] of [["c", 3], ["a", 1], ["b", 2], ["d", 3]]) task(id, ts, props);
  task("e", 4, { ...props, status: "failed" });
  task("f", 5, { ...props, sessionId: "other" });
  task("g", 6);
  state.tasks.d.artifactIds = ["a0", "a1"];
  const q = "tasks?sessionId=parent&status=completed&workflowId=w";
  Object.defineProperty(state.tasks.a.input, "expensive", {
    enumerable: true, configurable: true, get() { throw Error("limited list projected historical inputs"); },
  });
  const first = await get(q + "&limit=2");
  delete state.tasks.a.input.expensive;
  assert.deepEqual(first.tasks.map(task => task.id), ["c", "d"]);
  assert.equal(first.total, 4);
  assert.equal(first.truncated, true);
  const token = "&knownVersion=" + encodeURIComponent(first.version);
  assert.deepEqual(await get(q + "&limit=2" + token), { unchanged: true, version: first.version });
  assert.deepEqual((await get(q + token)).tasks.map(t => t.id), ["a", "b", "c", "d"]);
  assert.deepEqual((await get(q + "&limit=1" + token)).tasks.map(t => t.id), ["d"]);
  state.tasks.d.restartBlockedReason = "check-binding";
  const changed = await get(q + "&limit=2" + token);
  assert.notEqual(changed.version, first.version);
  assert.equal(changed.tasks[1].restartBlockedReason, "check-binding");
  state.tasks.d.artifactIds[1] = "a2";
  const replaced = await get(q + "&limit=2&knownVersion=" + encodeURIComponent(changed.version));
  assert.notEqual(replaced.version, changed.version);
  assert.deepEqual(replaced.tasks[1].artifactIds, ["a0", "a2"]);
  assert.equal((await get("tasks?limit=500")).truncated, false);
  assert.equal((await get("tasks")).tasks.length, 7);
  const summary = await get("state?sessionSummary=1");
  assert.equal(summary.tasksTruncated, false);
  assert.equal(summary.artifactsTruncated, false);
  for (const value of ["", "0", "-2", "1.2", "501", "5x", "2&limit=1"]) {
    assert.equal((await get("tasks?limit=" + value, 400)).code, "INVALID_TASK_LIMIT");
  }
});

test("bare lists stay compatible when small and offer an explicit full fallback when hot or cold history is large", async t => {
  const { relay, get, session } = await fixture(t);
  const hot = session("hot");
  assert.equal((await get("sessions")).sessions[0].messages[0].text, "message-hot");
  hot.messages[0].text = "X".repeat(600000);
  const compact = await get("sessions");
  assert.equal(compact.summaryOnly, true);
  assert.equal(compact.sessions[0]._messageCount, 1);
  assert.deepEqual(compact.sessions[0].messages, []);
  assert.equal(compact.fullUrl, "/api/sessions?full=1");
  for (const route of ["sessions?full=1", "sessions?includeChildren=1"]) {
    assert.equal((await get(route)).sessions[0].messages[0].text.length, 600000);
  }
  hot.messages[0].text = "short";
  const cold = session("cold");
  coldSummaries.set(cold, { count: 42 });
  relay.store.sessionBodySize = s => s === cold ? 2048 : null;
  Object.defineProperty(cold, "messages", { get() { throw Error("cold history opened"); } });
  const directory = await get("sessions");
  assert.deepEqual(directory.sessions.map(s => [s.id, s._messageCount]), [["hot", 1], ["cold", 42]]);
  assert.equal((await get("sessions?summary=remote")).sessions[1]._summary, undefined);
});
