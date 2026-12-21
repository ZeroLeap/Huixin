"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const http = require("node:http");
const { createAppServer } = require("../lib/http");
const { createManagedBrowserManager } = require("../lib/managed-browser");
const { ManagedBrowserProxy } = require("../lib/managed-browser-mcp");

const token = () => randomBytes(32).toString("hex");
const url = "https://fixture.invalid/start";
const navigate = (manager, address = url) => manager.action("a", { op: "navigate", args: { url: address } });

// A synthetic Electron host. Hold an AI wait indefinitely so that stop must go
// around the page queue. No real profiles, websites, or desktop instance.
function fixture(t) {
  const session = { id: "a", engine: "codex", project: "fixture-project" };
  const manager = createManagedBrowserManager({ getSession: id => id === "a" ? session : null });
  const key = token(), commands = [];
  const post = body => manager.desktop.request(key, body);
  let done = false, seq = 0, held;
  const waiting = new Promise(resolve => { held = resolve; });
  let page = { status: "idle", tabs: [], activeTabId: null };
  const host = (async () => {
    while (!done) {
      const packet = await post({ op: "poll" });
      for (const cmd of packet.commands) {
        commands.push(cmd);
        if (cmd.op === "wait") { held(cmd); continue; }
        if (cmd.op === "navigate") {
          const tab = { id: "tab1", url: cmd.args.url, title: "Fixture" };
          page = { status: "ready", tabs: [tab], activeTabId: tab.id, url: tab.url,
            title: tab.title, documentId: "doc-" + seq };
        }
        const state = { ...page, seq: ++seq, sessionId: cmd.sessionId, generation: cmd.generation,
          privateMode: cmd.privateMode };
        const result = ["navigate", "snapshot"].includes(cmd.op)
          ? { title: page.title, url: page.url, text: "fixture", elements: [] } : { ok: true };
        await post({ op: "result", id: cmd.id, result, state });
      }
    }
  })();
  async function detach() {
    if (done) return;
    done = true;
    await post({ op: "detach" });
    await host;
  }
  t.after(async () => {
    try { await detach(); } finally { await manager.close(); }
  });
  return { manager, session, post, key, commands, waiting, detach };
}

test("desktop navigation projects the same tab into the panel, rejects competing hosts and revokes old state", { timeout: 5000 }, async t => {
  const { manager, commands, key, post } = fixture(t);
  await manager.action("a", { op: "enable" });
  const { state } = await navigate(manager);
  const cmd = commands.find(c => c.op === "navigate");
  assert.equal(cmd.actor, "user");
  assert.equal(cmd.privateMode, false);
  assert.match(cmd.profile, /^[a-zA-Z0-9_-]{1,128}$/);
  assert.equal(state.nativeView, true);
  assert.equal(state.activeTabId, "tab1");
  assert.equal(state.tabs[0].url, url);
  assert.equal(state.generation, cmd.generation);
  assert.equal(JSON.stringify(state).includes(key), false);
  await assert.rejects(manager.desktop.request(token(), { op: "poll" }), e => e.statusCode === 409);
  await manager.closeSession("a");
  const reopened = await navigate(manager, url + "/new");
  assert.notEqual(reopened.state.generation, cmd.generation);
  assert.equal(commands.filter(c => c.op === "navigate").at(-1).profile, cmd.profile);
  const late = { op: "state", sessionId: "a", generation: cmd.generation,
    state: { seq: 1000, title: "stale", url } };
  await assert.rejects(post(late), e => [409, 410].includes(e.statusCode));
  assert.equal(manager.state("a").url, url + "/new");
});

test("conversations and team members share one global persistent profile by default, and isolate only when explicitly requested", { timeout: 5000 }, async t => {
  const { manager, session, commands } = fixture(t);
  session.groupLane = { memberId: "member1" };
  const first = await navigate(manager);
  session.groupLane.memberId = "member2";
  const second = await navigate(manager);
  assert.notEqual(first.state.generation, second.state.generation);
  let navigations = commands.filter(c => c.op === "navigate");
  assert.equal(navigations[0].profile, "mh-shared");
  assert.equal(navigations[1].profile, "mh-shared");
  assert.equal(second.state.isolatedProfile, false);

  // Explicit isolated profile separates member login partitions.
  await assert.rejects(manager.action("a", { op: "enable", args: { isolatedProfile: true } }), e => e.statusCode === 409);
  await manager.closeSession("a");
  session.groupLane.memberId = "member1";
  await manager.action("a", { op: "enable", args: { isolatedProfile: true } });
  const iso1 = await navigate(manager);
  assert.equal(iso1.state.isolatedProfile, true);
  await manager.closeSession("a");
  session.groupLane.memberId = "member2";
  await manager.action("a", { op: "enable", args: { isolatedProfile: true } });
  await navigate(manager);
  navigations = commands.filter(c => c.op === "navigate");
  assert.notEqual(navigations[2].profile, "mh-shared");
  assert.notEqual(navigations[2].profile, navigations[3].profile);

  const enablePrivate = () => manager.action("a", { op: "enable", args: { privateMode: true } });
  await assert.rejects(enablePrivate(), e => e.statusCode === 409);
  await assert.rejects(manager.action("a", { op: "enable", args: { privateMode: true, isolatedProfile: true } }), e => e.statusCode === 400);
  await manager.closeSession("a");
  await enablePrivate();
  const { state } = await navigate(manager);
  assert.equal(state.privateMode, true);
  assert.equal(state.isolatedProfile, false);
  assert.equal(commands.filter(c => c.op === "navigate").at(-1).privateMode, true);
});

test("selecting another recipient leaves the legacy team owner's desktop page intact while sharing global cookies by default", async t => {
  const { manager, session, commands } = fixture(t);
  Object.assign(session, { spaceId: "team", memberId: "a", groupParentMemberId: "a" });
  const first = await navigate(manager);
  session.memberId = "b";
  const same = await navigate(manager);
  assert.equal(first.state.generation, same.state.generation);
  session.groupParentMemberId = "b";
  const changed = await navigate(manager);
  assert.notEqual(changed.state.generation, same.state.generation);
  const profiles = commands.filter(c => c.op === "navigate").map(c => c.profile);
  assert.deepEqual(profiles, ["mh-shared", "mh-shared", "mh-shared"]);
});

test("out-of-order desktop events cannot resurrect a stale document or its selectors", { timeout: 5000 }, async t => {
  const { manager, post, commands } = fixture(t);
  const { state } = await navigate(manager);
  const notify = data => post({ op: "state", sessionId: "a", generation: state.generation, state: data });
  await notify({ seq: 10, documentId: "new-doc", url: url + "/next" });
  await notify({ seq: 9, documentId: state.documentId, url });
  assert.equal(manager.state("a").documentId, "new-doc");
  assert.equal(manager.state("a").url, url + "/next");
  assert.equal(manager.state("a").snapshot, null);
  await assert.rejects(manager.action("a", {
    op: "click", args: { selector: "#save" }, expectedGeneration: state.generation, expectedDocument: state.documentId
  }), e => e.statusCode === 409);
  assert.equal(commands.some(cmd => cmd.op === "click"), false);
});

test("only the user can clear a login profile and clearing revokes the MCP capability", { timeout: 5000 }, async t => {
  const { manager, commands } = fixture(t);
  await manager.prepare("a", "codex", { mcpServerNames: ["mh_browser"] });
  const env = manager.integration("a", "codex").codex.env;
  const proxy = new ManagedBrowserProxy({ url: env.MH_BROWSER_BRIDGE_URL, token: env.MH_BROWSER_BRIDGE_TOKEN });
  const { state } = await navigate(manager);
  await assert.rejects(proxy.call("clearProfile"), /仅供右栏/);
  assert.equal(commands.some(cmd => cmd.op === "clearProfile"), false);
  const cleared = await manager.action("a", { op: "clearProfile", expectedGeneration: state.generation });
  assert.equal(cleared.state.status, "closed");
  assert.equal(cleared.state.enabled, false);
  assert.equal(commands.at(-1).op, "clearProfile");
  assert.equal(commands.at(-1).actor, "user");
  await assert.rejects(proxy.snapshot(), /失效/);
});

test("stopAI bypasses a pending action, revokes queued AI access and leaves the user's page usable", { timeout: 5000 }, async t => {
  const { manager, commands, waiting, post } = fixture(t);
  await manager.prepare("a", "codex", { mcpServerNames: ["mh_browser"] });
  const env = manager.integration("a", "codex").codex.env;
  const proxy = new ManagedBrowserProxy({ url: env.MH_BROWSER_BRIDGE_URL, token: env.MH_BROWSER_BRIDGE_TOKEN });
  await navigate(manager);
  const active = assert.rejects(proxy.call("wait", { selector: "#pending" }));
  const pending = await waiting;
  assert.equal(pending.actor, "ai");
  assert.equal(manager.state("a").aiActive, true);
  const queued = assert.rejects(manager.action("a", { op: "click", args: { selector: "#send" } }, manager.entries.get("a")));
  await manager.action("a", { op: "stopAI" });
  await Promise.all([active, queued]);
  assert.equal(manager.state("a").aiStopped, true);
  assert.equal(manager.state("a").aiActive, false);
  await assert.rejects(proxy.call("resumeAI"));
  await assert.rejects(proxy.screenshot());
  await assert.rejects(proxy.navigate(url + "/blocked"));
  assert.deepEqual(commands.filter(c => c.actor === "ai").map(c => c.op), ["wait"]);
  await navigate(manager, url + "/manual");
  await assert.rejects(post({ op: "result", id: pending.id, state: { url, seq: 1000 }, result: {} }),
    e => [409, 410].includes(e.statusCode));
  assert.equal(manager.state("a").url, url + "/manual");
  await manager.action("a", { op: "resumeAI" });
  assert.equal(manager.state("a").aiStopped, false);
  assert.equal((await proxy.snapshot()).url, url + "/manual");
});

test("MCP does not send selectors to a replacement document or reuse a snapshot after Stop and Resume", async t => {
  const { manager, commands } = fixture(t);
  await manager.prepare("a", "codex", { mcpServerNames: ["mh_browser"] });
  const env = manager.integration("a", "codex").codex.env;
  const proxy = new ManagedBrowserProxy({ url: env.MH_BROWSER_BRIDGE_URL, token: env.MH_BROWSER_BRIDGE_TOKEN });
  await proxy.navigate(url);
  await navigate(manager, url + "/other");
  await assert.rejects(proxy.click("#send"), /文档/);
  await proxy.snapshot();
  await manager.action("a", { op: "stopAI" });
  await manager.action("a", { op: "resumeAI" });
  await assert.rejects(proxy.click("#send"), /快照/);
  assert.equal(commands.some(c => c.op === "click"), false);
  await proxy.snapshot();
  await proxy.click("#send");
  assert.equal(commands.filter(c => c.op === "click").length, 1);
});

test("desktop disconnect settles pending actions and invalidates the current tool binding", { timeout: 5000 }, async t => {
  const { manager, waiting, detach } = fixture(t);
  await manager.prepare("a", "codex", { mcpServerNames: ["mh_browser"] });
  await navigate(manager);
  const work = assert.rejects(manager.action("a", { op: "wait", args: { selector: "#pending" } }, manager.entries.get("a")));
  await waiting;
  await detach();
  await work;
  assert.equal(manager.state("a").status, "disconnected");
  assert.equal(manager.integration("a", "codex"), null);
  assert.deepEqual(await manager.prepare("a", "codex", { mcpServerNames: [] }), { mcpServerNames: [] });
  await assert.rejects(manager.prepare("a", "codex", { mcpServerNames: ["mh_browser"] }), /已断开/);
});

test("only the local desktop transport may reach the host endpoint, even on the app origin", async t => {
  const manager = createManagedBrowserManager({ getSession: () => null });
  const server = createAppServer({ port: 0, relay: { _backendServices: true, managedBrowser: manager } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await manager.close();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = "http://127.0.0.1:" + server.address().port, key = token();
  const post = headers => new Promise((resolve, reject) => {
    const req = http.request(origin + "/api/desktop/browser-bridge", {
      method: "POST", headers: { "content-type": "application/json", "x-mh-browser-host": key, ...headers },
      signal: AbortSignal.timeout(5000)
    }, res => { res.resume(); res.once("end", () => resolve(res.statusCode)); });
    req.once("error", reject);
    req.end(JSON.stringify({ op: "detach" }));
  });
  const pending = manager.desktop.request(key, { op: "poll" });
  assert.equal(await post({ origin }), 403);
  assert.equal(await post({ "sec-fetch-site": "same-origin" }), 403);
  assert.equal(await post({}), 200);
  assert.deepEqual((await pending).commands, []);
});
