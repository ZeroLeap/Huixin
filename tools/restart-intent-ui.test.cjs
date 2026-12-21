"use strict";
// Renderer-only probes. The health, task and restart routes below are synthetic.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const source = name => fs.readFileSync(path.join(__dirname, "../v05/js", name), "utf8");
const noop = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));
const key = "mh_restart_resume";
const queued = {id: "q", status: "queued", sessionId: "s"};
const paused = {...queued, status: "paused", pausedReason: "restart"};
const accepted = {ok: true, restarting: true, previousBootId: "old", resumableTaskIds: ["q"]};
const legacyError = {status: 400, body: {error: "invalid_restart_body"}};

function renderer(post, storage = new Map()) {
  const events = new Map(), actions = {}, posts = [];
  const MH = {
    api: {async post(route, body) {
      posts.push([route, {...body}]);
      return post(route, body);
    }},
    on(event, fn) {
      if (!events.has(event)) events.set(event, new Set());
      events.get(event).add(fn);
      return () => events.get(event).delete(fn);
    },
    emit(event) {for (const fn of events.get(event) || []) fn();},
    state: {theme: "system"}, applyTheme: noop, applySidebar: noop,
    tabs: {mount: noop, render: noop, load: noop}, renderRail: noop, renderChromeRight: noop, route: noop,
  };
  const env = {
    window: {MH}, console,
    document: {addEventListener: noop, getElementById: id => id === "app" ? {classList: {add: noop}} : null},
    localStorage: {getItem: () => null},
    sessionStorage: {getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k)},
    setTimeout: (fn, delay) => {if (delay === 250) queueMicrotask(fn);}, clearTimeout: noop,
    fetch: async route => ({ok: route === "/api/health", json: async () => ({ok: true, bootId: "new"})}),
  };
  vm.runInNewContext(source("model.js"), env);
  const M = MH.model;
  M.tasks = [queued];
  M.kick = noop;
  const shell = source("shell.js");
  vm.runInNewContext(shell.slice(shell.indexOf("  A['app-restart-update'] ="), shell.indexOf("  /* ---------- 任务（会话）菜单")), {MH, M, A: actions});
  function boot(tasks) {
    M.boot = async () => {M.tasks = tasks; M.ready = true; M.healthStatus = "loading";};
    M.startBackgroundAfterBoot = noop;
    M.hydrateSession = async () => ({messages: []});
    vm.runInNewContext(source("app.js"), env);
  }
  function health(bootId) {
    M.appUpdate = {bootId};
    M.healthStatus = "ready";
    MH.emit("health");
  }
  return {M, MH, posts, storage, boot, health, restart: actions["app-restart-update"]};
}

test("queued-only restart opts in and a server-managed receipt suppresses every renderer replay", async () => {
  const f = renderer(() => ({...accepted, recoveryManaged: true}));
  f.storage.set(key, "stale");
  f.restart();
  await tick();
  assert.deepEqual(f.posts, [["/api/app/restart", {force: false, resumeAfterRestart: true}]]);
  assert.equal(f.storage.has(key), false);
  const fresh = renderer(noop, f.storage);
  fresh.boot([paused]);
  await tick();
  fresh.health("new");
  await tick();
  assert.deepEqual(fresh.posts, []);
});

for (const checked of [false, true]) test("forced restart preserves checkbox " + checked, async () => {
  const f = renderer((route, body) => {
    if (!body.force) throw {status: 409, body: {error: "tasks_running", tasks: [{taskId: "active"}]}};
    return {...accepted, recoveryManaged: true};
  });
  let modal, confirm;
  f.MH.modal = opts => {modal = opts;};
  f.restart();
  await tick();
  assert.match(modal.body, /checked data-restart-resume/);
  modal.onMount({addEventListener: noop, querySelector: sel => sel === "[data-restart-resume]"
    ? {checked} : {addEventListener: (event, fn) => {confirm = fn;}}}, noop);
  confirm();
  await tick();
  assert.deepEqual(f.posts[1], ["/api/app/restart", {force: true, resumeAfterRestart: checked}]);
  assert.equal(f.storage.has(key), false);
});

test("only an explicit old-schema rejection permits the force-only retry", async () => {
  for (const error of [Error("offline"), {status: 400, body: {error: "syntax_check_failed"}},
    {status: 503, body: legacyError.body}, {status: 400, body: {...legacyError.body, accepted: true}}]) {
    const f = renderer(() => {throw error;});
    await assert.rejects(f.M.restartApp(), e => e === error);
    assert.equal(f.posts.length, 1);
  }
  for (const result of [accepted, {...accepted, resumableTaskIds: []}]) {
    const f = renderer((route, body) => {
      if ("resumeAfterRestart" in body) throw legacyError;
      return result;
    });
    await f.M.restartApp();
    assert.deepEqual(f.posts.map(p => p[1]), [{force: false, resumeAfterRestart: true}, {force: false}]);
    assert.equal(f.storage.has(key), result.resumableTaskIds.length > 0);
  }
  const declined = renderer((route, body) => {
    if ("resumeAfterRestart" in body) throw legacyError;
    return accepted;
  });
  declined.storage.set(key, "stale");
  await declined.M.restartApp({force: true, resumeAfterRestart: false});
  assert.equal(declined.storage.has(key), false);
});

test("a pending legacy receipt waits for the next boot, never consuming an unchanged or replaced receipt", async () => {
  for (const mode of ["same", "replaced", "expired"]) {
    const f = renderer(noop);
    f.storage.set(key, JSON.stringify({taskIds: ["q"], previousBootId: "old", at: Date.now() - (mode === "expired" ? 121000 : 0)}));
    f.boot([paused]);
    await tick();
    if (mode === "replaced") f.storage.set(key, "other");
    f.health(mode === "same" ? "old" : "new");
    await tick();
    assert.deepEqual(f.posts, []);
    assert.equal(f.storage.has(key), mode !== "expired");
  }
});

test("legacy receipt resumes exact confirmed attempts once and never replays unsafe or stopped work", async () => {
  const f = renderer(noop);
  const cut = {id: "verified", sessionId: "s", status: "interrupted", executionEnded: true};
  const tasks = [paused, cut, {...cut, id: "unknown"}, {...paused, id: "tail"},
    {...cut, id: "cancel", sessionId: "stopped", failureKind: "cancelled"},
    {...paused, id: "done", status: "completed"}, {...paused, id: "blocked", pausedReason: "binding-changed"},
    {...paused, id: "continued", resumedBy: "child"}, {...paused, id: "flow", workflowId: "wf"}];
  f.storage.set(key, JSON.stringify({taskIds: [...tasks.map(t => t.id), "q", "missing"], previousBootId: "old", at: Date.now()}));
  f.boot(tasks);
  f.M.hydrateSession = async () => ({messages: [{role: "agent", taskId: cut.id, status: "interrupted",
    executionEnded: true, executionEndConfirmation: {by: "runtime_closed"}}]});
  await tick();
  assert.deepEqual(f.posts, []);
  f.health("new");
  await tick();
  assert.deepEqual(f.posts, [
    ["/api/tasks/q/resume", {clientRequestId: "mh-resume:q"}],
    ["/api/tasks/verified/resume", {clientRequestId: "mh-resume:verified"}],
  ]);
  assert.equal(f.storage.has(key), false);
});

test("an unverified legacy session stays paused without blocking other sessions", async () => {
  const f = renderer(noop);
  f.storage.set(key, JSON.stringify({taskIds: ["q", "other"], previousBootId: "old", at: Date.now()}));
  f.boot([paused, {...paused, id: "other", sessionId: "different"}]);
  f.M.hydrateSession = async id => ({unverifiedRestartRecovery: id === "s" ? {messageId: "unknown"} : null});
  await tick();
  f.health("new");
  await tick();
  assert.deepEqual(f.posts, [["/api/tasks/other/resume", {clientRequestId: "mh-resume:other"}]]);
});

test("pendingUserMessages excludes paused tasks superseded by resumedBy while keeping unresumed paused tasks", async () => {
  const modelSource = fs.readFileSync(path.join(__dirname, "../v05/js/model.js"), "utf8");
  const session = {
    id: "s1",
    engine: "codex",
    messages: [
      { id: "u1", role: "user", text: "FOLLOWUP_AFTER_RESTART", taskId: "child_1" },
      { id: "a1", role: "agent", status: "completed", text: "done", taskId: "child_1" },
    ],
  };
  const tasks = {
    old_resumed: { id: "old_resumed", sessionId: "s1", status: "paused", pausedReason: "shutdown", resumedBy: "child_1", input: { text: "FOLLOWUP_AFTER_RESTART" }, createdAt: "2026-12-16T01:00:00Z" },
    child_1: { id: "child_1", sessionId: "s1", status: "completed", input: { text: "FOLLOWUP_AFTER_RESTART" }, createdAt: "2026-12-16T01:01:00Z" },
    still_paused: { id: "still_paused", sessionId: "s1", status: "paused", pausedReason: "shutdown", input: { text: "STILL_WAITING_PAUSED" }, createdAt: "2026-12-16T01:02:00Z" },
  };
  const noop = () => {};
  const MH = {
    on: () => noop, emit: noop,
    api: {
      async get(route) {
        if (route.startsWith("/api/state")) return { sessions: [session], tasks };
        if (route === "/api/health") return { noModelCalls: true };
        if (route === "/api/prompts") return { prompts: [] };
        return {};
      },
    },
  };
  vm.runInNewContext(modelSource, {
    window: { MH }, console, document: { hidden: false, addEventListener: noop },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    requestAnimationFrame: noop, setTimeout: () => 1, clearTimeout: noop, setInterval: noop, clearInterval: noop,
  });
  const M = MH.model;
  for (const name of ["refreshSchedules", "refreshConnections", "refreshHarnesses", "refreshCliVersions",
    "refreshSessions", "refreshWorkflows", "loadNativeSessions", "loadAllGit"]) M[name] = async () => {};
  await M.boot({ deferBackground: true });
  const pending = JSON.parse(JSON.stringify(M.pendingUserMessages(M.session("s1"))));
  assert.deepEqual(pending.map((m) => m.taskId), ["still_paused"], "resumed paused task must not render a phantom duplicate bubble");
  assert.equal(pending[0].text, "STILL_WAITING_PAUSED");
});
