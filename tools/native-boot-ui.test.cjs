"use strict";
// Actual frontend boot code with synthetic promises/DOM and inert timers only.
// No HTTP server, fetch, auth, native reader, CLI or browser body persistence.
const {test} = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const root = path.resolve(__dirname, "..");
const source = name => fs.readFileSync(path.join(root, "v05/js", name), "utf8");
const noop = () => {};
const flush = async () => {for (let i = 0; i < 24; i++) await Promise.resolve();};
function deferred() {let resolve, reject; const promise = new Promise((a, b) => {resolve = a; reject = b;}); return {promise, resolve, reject};}
function state(extra = {}) {return {settings: {theme: "system"}, sessions: {}, projects: {}, tasks: {}, workflows: {}, prompts: {fallback: {id: "fallback", name: "State fallback"}}, ...extra};}
function fixture(options = {}) {
  const calls = [], order = [], events = [], listeners = new Map(), frames = [], timers = [], intervals = [], nodes = new Map();
  const health = [], states = [], prompts = [deferred(), deferred()];
  const counts = {health: 0, state: 0, prompts: 0};
  const next = (list, key) => { const idx = counts[key]++; while (list.length <= idx) list.push(deferred()); return list[idx].promise; };
  function element(id) {
    const el = {id, innerHTML: "", listeners: {}, classes: new Set(), classList: {add(name) {el.classes.add(name); order.push(id + ":" + name);}},
      addEventListener(name, fn) {el.listeners[name] = fn;}, setAttribute: noop, prepend(child) {nodes.set(child.id, child);}, remove() {nodes.delete(id);}};
    return el;
  }
  for (const id of ["boot", "boot-retry", "stage", "app", "tabs"]) nodes.set(id, element(id));
  const MH = {state: {theme: "system", tabs: options.tabs || [], activeTab: options.activeTab || null},
    api: {get(route) {calls.push(route); order.push("GET " + route);
      if (route === "/api/health") return next(health, "health");
      if (route.startsWith("/api/state")) return next(states, "state");
      if (route === "/api/prompts") return prompts[counts.prompts++].promise;
      if (route === "/synthetic-active-read") return Promise.resolve({});
      throw Error("Unexpected request: " + route);
    }, qs: values => "?" + new URLSearchParams(values).toString()},
    emit(name, value) {events.push(name); for (const fn of listeners.get(name) || []) fn(value);},
    on(name, fn) {if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); return noop;},
    esc: value => String(value).replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])), icon: () => "",
    save: () => order.push("save-preferences"), applyTheme: noop, applySidebar: noop, renderRail: noop, renderChromeRight: () => order.push("chrome"),
    tabs: {mount: noop, render: noop, load: () => order.push("tabs-load")},
    route() {order.push("route"); if (options.activeRead) MH.api.get("/synthetic-active-read");}};
  if (options.parser !== false) MH.parseHash = hash => {const parts = String(hash || "").replace(/^#\/?/, "").split("/").filter(Boolean).map(value => {try {return decodeURIComponent(value);} catch (_) {return value;}}); return {name: parts[0] || "home", params: {id: parts[1]}};};
  const env = {window: {MH}, location: {hash: options.hash || ""}, document: {hidden: false, readyState: "complete", addEventListener: noop, getElementById: id => nodes.get(id) || null, createElement: () => element("")},
    localStorage: {getItem: () => null, setItem() {throw Error("No browser body persistence");}}, console, URLSearchParams,
    requestAnimationFrame: callback => {frames.push(callback); return frames.length;},
    setTimeout: (callback, delay) => {timers.push({callback, delay}); return timers.length;}, clearTimeout: noop,
    setInterval: (callback, delay) => {intervals.push({callback, delay}); return intervals.length;}, clearInterval: noop};
  vm.runInNewContext(source("model.js"), env, {filename: "v05/js/model.js"});
  const M = MH.model;
  for (const name of ["loadNativeSessions", "refreshConnections", "refreshHarnesses", "refreshCliVersions", "refreshSchedules"]) M[name] = () => {order.push("background:" + name); return Promise.resolve({});};
  M.loadAllGit = () => order.push("background:loadAllGit");
  function loadApp() {vm.runInNewContext(source("app.js"), env, {filename: "v05/js/app.js"});}
  function paintFrames() {for (const callback of frames.splice(0)) callback();}
  return {MH, M, env, nodes, calls, order, events, health, states, prompts, counts, frames, timers, intervals, loadApp, paintFrames};
}
test("first route and ready state do not wait for health or optional prompts", async () => {
  const f = fixture({hash: "#/task/active", activeRead: true}); f.loadApp();
  assert.deepEqual(f.calls, ["/api/health", "/api/state?sessionSummary=1&previewSessionId=active"]);
  assert.equal(f.M.ready, false); f.states[0].resolve(state()); await flush();
  assert.equal(f.M.ready, true); assert.equal(f.nodes.get("app").classes.has("is-ready"), true);
  assert.equal(f.M.healthStatus, "loading"); assert.equal(f.M.promptsStatus, "loading"); assert.equal(f.M.prompts[0].id, "fallback");
  assert.ok(f.order.includes("route")); assert.equal(f.order.some(value => value.startsWith("background:")), false);
  assert.ok(f.calls.includes("/synthetic-active-read"));
  f.paintFrames(); await flush();
  assert.ok(f.order.indexOf("GET /synthetic-active-read") < f.order.indexOf("background:loadNativeSessions"));
  assert.equal(f.order.filter(value => value === "background:loadNativeSessions").length, 1); assert.equal(f.intervals.length, 1);
  f.M.startBackgroundAfterBoot(); f.paintFrames(); assert.equal(f.intervals.length, 1);
});
test("health failure is supplementary and never makes a successful state look offline", async () => {
  const f = fixture(); f.loadApp(); f.health[0].reject(Error("synthetic health failure")); await flush();
  assert.equal(f.M.healthStatus, "error"); assert.equal(f.M.ready, false); assert.equal(f.M.online, true);
  f.states[0].resolve(state()); await flush();
  assert.equal(f.M.ready, true); assert.equal(f.M.online, true); assert.equal(f.M.healthError, "synthetic health failure"); assert.equal(f.events.includes("offline"), false);
});
test("late confirmed health updates the mode and chrome without another route", async () => {
  const f = fixture(); f.loadApp(); f.states[0].resolve(state()); await flush();
  const renders = f.order.filter(value => value === "chrome").length;
  f.health[0].resolve({noModelCalls: true}); await flush();
  assert.equal(f.M.noModelCalls, true); assert.equal(f.M.healthStatus, "ready"); assert.equal(f.M.healthError, null);
  assert.equal(f.order.filter(value => value === "route").length, 1); assert.equal(f.order.filter(value => value === "chrome").length, renders + 1);
});
test("prompt failure retains state fallbacks and records the optional refresh error", async () => {
  const f = fixture(); f.loadApp(); f.states[0].resolve(state()); await flush();
  f.prompts[0].reject(Error("synthetic prompts failure")); await flush();
  assert.equal(f.M.ready, true); assert.equal(f.M.online, true); assert.equal(f.M.prompts[0].id, "fallback");
  assert.equal(f.M.promptsStatus, "error"); assert.equal(f.M.promptsError, "synthetic prompts failure");
});
test("a late boot prompt response cannot replace a newer saved or refreshed prompt list", async () => {
  const f = fixture(); f.loadApp(); f.states[0].resolve(state()); await flush();
  const refreshed = f.M.refreshPrompts(); f.prompts[1].resolve({prompts: [{id: "newer"}]}); await refreshed;
  f.prompts[0].resolve({prompts: [{id: "old-boot-list"}]}); await flush();
  assert.equal(f.M.prompts[0].id, "newer"); assert.equal(f.M.promptsStatus, "ready");
});
async function failAllBootAttempts(f, message) {
  for (let attempt = 0; attempt < 8; attempt++) {
    f.states[attempt].reject(Object.assign(Error(message), {status: 0}));
    await flush();
    if (attempt < 7 && f.timers.length) f.timers.shift().callback();
    await flush();
  }
}
test("critical state failure remains visible and cannot be replaced by late health success", async () => {
  const f = fixture(); f.loadApp(); await failAllBootAttempts(f, "synthetic state unavailable");
  assert.equal(f.M.ready, false); assert.equal(f.M.online, false); assert.equal(f.M.stateError, "synthetic state unavailable");
  assert.ok(f.nodes.get("boot").innerHTML.includes("synthetic state unavailable")); assert.equal(f.order.includes("route"), false);
  assert.equal(f.calls.includes("/api/prompts"), false); f.paintFrames(); assert.equal(f.order.some(value => value.startsWith("background:")), false);
  f.health[0].resolve({noModelCalls: false}); await flush(); assert.equal(f.M.ready, false); assert.equal(f.M.online, false);
});
test("retry ignores old health completion and starts optional work once after the successful route", async () => {
  const f = fixture(); f.loadApp(); await failAllBootAttempts(f, "first state failed");
  const retryIdx = f.counts.state;
  f.nodes.get("boot-retry").listeners.click(); f.states[retryIdx].resolve(state()); await flush();
  f.health[retryIdx].resolve({noModelCalls: true}); await flush(); f.health[0].resolve({noModelCalls: false}); await flush();
  assert.equal(f.M.ready, true); assert.equal(f.M.noModelCalls, true); assert.equal(f.order.filter(value => value === "route").length, 1);
  f.paintFrames(); await flush(); assert.equal(f.intervals.length, 1); assert.equal(f.order.filter(value => value === "background:refreshConnections").length, 1);
});
const tab = {id: "saved-tab", hash: "#/task/saved%20id"};
for (const [label, options, wanted] of [
  ["explicit task", {hash: "#/task/new%2Fid", tabs: [tab], activeTab: tab.id}, "new/id"],
  ["explicit home", {hash: "#/home", tabs: [tab], activeTab: tab.id}, null],
  ["explicit utility", {hash: "#/settings/agents", tabs: [tab], activeTab: tab.id}, null],
  ["saved active tab only when hash absent", {tabs: [tab], activeTab: tab.id}, "saved id"],
  ["missing saved active identity", {tabs: [tab], activeTab: "missing"}, null],
  ["missing task ID", {hash: "#/task/", tabs: [tab], activeTab: tab.id}, null],
  ["bounded task ID", {hash: "#/task/" + "x".repeat(257)}, null],
  ["control character task ID", {hash: "#/task/a%00b"}, null],
  ["parser fallback", {hash: "#/task/exact%2Bid", parser: false}, "exact+id"],
  ["malformed fallback encoding", {hash: "#/task/bad%", parser: false, tabs: [tab], activeTab: tab.id}, null],
]) test("initial preview selects " + label + " without a latest-session fallback", () => {
  const f = fixture(options); f.loadApp();
  assert.equal(f.calls.find(value => value.startsWith("/api/state")), "/api/state?sessionSummary=1" + (wanted ? "&previewSessionId=" + encodeURIComponent(wanted) : ""));
});
test("model boot encodes one bounded opaque preview ID and ignores invalid options", async () => {
  const f = fixture(); const pending = f.M.boot({previewSessionId: "opaque /+%id", deferBackground: true});
  assert.equal(f.calls[1], "/api/state?sessionSummary=1&previewSessionId=opaque%20%2F%2B%25id"); f.states[0].resolve(state()); await pending;
  const g = fixture(); const next = g.M.boot({previewSessionId: "x\nprivate", deferBackground: true}); assert.equal(g.calls[1], "/api/state?sessionSummary=1"); g.states[0].resolve(state()); await next;
});
test("background scheduling uses an inert task fallback when animation frames are unavailable", async () => {
  const f = fixture(); delete f.env.requestAnimationFrame; const pending = f.M.boot({deferBackground: true}); f.states[0].resolve(state()); await pending;
  f.M.startBackgroundAfterBoot(); assert.equal(f.order.some(value => value.startsWith("background:")), false);
  const queued = f.timers.find(timer => timer.delay === 0); assert.ok(queued); queued.callback(); await flush();
  assert.equal(f.order.filter(value => value === "background:loadNativeSessions").length, 1);
});
