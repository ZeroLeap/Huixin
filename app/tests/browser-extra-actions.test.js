"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { callTool } = require("../lib/browser-mcp");
const { ManagedBrowserProxy, runManagedStdio } = require("../lib/managed-browser-mcp");
const { validateResourceArgs } = require("../../probes/adapters/pi-resource-tools");
const { browseForTurn, hasBrowserGrant } = require("../lib/on-demand-browser");

const url = "https://example.invalid/test";
const selector = "#source", targetSelector = "#target", tabId = "tab-a";
const operations = [
  ["scroll", { deltaX: 0, deltaY: -70 }], ["press", { key: "Enter" }], ["hover", { selector }],
  ["drag", { selector, targetSelector }], ["select", { selector, value: "2" }], ["wait", { selector, timeoutMs: 200 }],
  ["clickAt", { x: 0, y: 11 }], ["hoverAt", { x: 4, y: 0 }], ["dragAt", { x: 1, y: 2, targetX: 50, targetY: 40 }],
  ["tabs", {}], ["newTab", { url }], ["switchTab", { tabId }], ["closeTab", { tabId }],
];
const toolName = op => "browser_" + op.replace(/Tab$/, "_tab").replace(/At$/, "_at");

test("managed MCP advertises tab controls only after desktop attachment and forwards all action arguments", async t => {
  const calls = [], input = new PassThrough(), output = new PassThrough();
  const browser = new ManagedBrowserProxy({
    url: "http://127.0.0.1:3456/bridge", token: "a".repeat(64),
    fetch: async (_url, opts) => {
      const { op, args } = JSON.parse(opts.body);
      if (!["attach", "heartbeat", "detach"].includes(op)) calls.push([op, args]);
      return { ok: true, json: async () => ({ result: op === "attach" ? { nativeView: true } : { op } }) };
    },
  });
  assert.equal((await callTool(browser, "browser_tabs")).isError, true);
  let wire = "";
  output.on("data", chunk => { wire += chunk; });
  const server = runManagedStdio({ browser, input, output });
  t.after(() => server.close());
  const send = (id, method, params = {}) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  send(1, "initialize"); send(2, "tools/list");
  operations.forEach(([op, args], index) => send(index + 3, "tools/call", { name: toolName(op), arguments: args }));
  await server.drained();
  const replies = wire.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(replies[1].result.tools.length, 19);
  const names = replies[1].result.tools.map(item => item.name);
  for (const [op] of operations) assert.ok(names.includes(toolName(op)));
  assert.deepEqual(replies.slice(2).map(reply => reply.result.structuredContent.op), operations.map(([op]) => op));
  assert.deepEqual(calls, operations);
});

test("resource tools and managed MCP reject bad selectors, credentials, excessive inputs and private controls", async () => {
  for (const [op, args] of operations) assert.deepEqual(validateResourceArgs("mh_browse", { op, ...args }), { op, ...args });
  for (const [op, args] of [
    ["newTab", { url: "https://user:pass@example.invalid/" }], ["newTab", { url: "file:///invalid" }],
    ["wait", { selector, timeoutMs: 10001 }], ["wait", { selector, timeoutMs: 0.1 }],
    ["scroll", { deltaY: Infinity }], ["scroll", { deltaX: -10001 }], ["scroll", {}],
    ["drag", { selector }], ["select", { selector, value: "v".repeat(2001) }], ["hover", { selector: " " }],
    ["clickAt", { x: -1, y: 5 }], ["hoverAt", { x: 4.5, y: 0 }], ["dragAt", { x: 0, y: 0, targetX: 4 }],
    ["press", { key: "Ctrl+W" }], ["closeTab", {}], ["switchTab", { tabId, sessionId: "other" }],
    ["enable", {}], ["resumeAI", {}], ["clearProfile", {}], ["__proto__", {}],
  ]) {
    assert.throws(() => validateResourceArgs("mh_browse", { op, ...args }), { statusCode: 400 });
    let called = false;
    const browser = { nativeView: true, [op]() { called = true; return {}; } };
    assert.equal((await callTool(browser, toolName(op), args)).isError, true);
    assert.equal(called, false);
  }
  assert.throws(() => validateResourceArgs("mh_browse", { op: "type", selector, text: "a".repeat(8193) }), { statusCode: 400 });
});

function fixture() {
  const job = { engine: "codex" }, session = { engine: job.engine, id: "session" };
  const state = { enabled: true, engine: job.engine, generation: "generation", documentId: "doc",
    activeTabId: tabId, tabs: [{ id: tabId, title: "Demo", url, privateData: "private" }],
    snapshot: { url, title: "Demo", text: "demo" }, capabilities: {} };
  let approvals = 0, dispatched = 0;
  const relay = {
    async _waitApproval() { approvals++; return "accept"; },
    managedBrowser: {
      state: () => state, ensure: async () => state,
      async action(id, body, entry, check) {
        assert.equal(id, session.id);
        assert.equal(entry, state);
        check();
        dispatched++;
        return { state };
      },
    },
  };
  return { relay, state, approvals: () => approvals, dispatched: () => dispatched, hasGrant: () => hasBrowserGrant(job, session, state),
    run: (op, args = {}) => browseForTurn(relay, session, job, { op, ...args }, null, () => ({ job })) };
}

test("mh_browse projects bounded desktop tab metadata and never applies page actions to a different active tab", async () => {
  const f = fixture();
  const result = await f.run("snapshot");
  assert.deepEqual(result.tabs, [{ id: tabId, title: "Demo", url }]);
  assert.equal(result.activeTabId, tabId);
  await f.run("scroll", { deltaY: 5 });
  f.state.activeTabId = "other";
  for (const [op, args] of operations.slice(0, -4)) await assert.rejects(f.run(op, args), { statusCode: 409 });
  assert.equal(f.dispatched(), 2);
  f.state.tabs = Array.from({ length: 100 }, (_, i) => ({ id: "tab-" + i, title: "x", url: url + "长".repeat(3000) }));
  f.state.snapshot.text = "\u0001".repeat(24000);
  const page = await f.run("tabs");
  assert.ok(Buffer.byteLength(JSON.stringify({ result: page })) < 65536);
  assert.equal(page.tabsTruncated, true);
  assert.equal(f.approvals(), 1);
});

test("Stop prevents a prompt, cancels a queued action, and prevents re-prompting while stopped", async () => {
  const f = fixture();
  f.state.aiStopped = true;
  await assert.rejects(f.run("navigate", { url }), { statusCode: 403 });
  assert.equal(f.approvals(), 0);
  f.state.aiStopped = false;
  await f.run("snapshot");
  assert.equal(f.hasGrant(), true);
  const action = f.relay.managedBrowser.action;
  f.relay.managedBrowser.action = (...args) => { f.state.aiStopped = true; return action(...args); };
  await assert.rejects(f.run("press", { key: "Enter" }), { statusCode: 403 });
  await assert.rejects(f.run("snapshot"), { statusCode: 403 });
  assert.equal(f.hasGrant(), false);
  assert.equal(f.approvals(), 1);
  assert.equal(f.dispatched(), 1);
});

test("single-page fallback never requests authorization or opens a browser for unavailable tab controls", async () => {
  const f = fixture();
  f.state.nativeView = false;
  for (const [op, args] of operations.slice(-4)) assert.equal((await f.run(op, args)).supported, false);
  assert.equal(f.approvals(), 0);
  assert.equal(f.dispatched(), 0);
});

test("managed browser viewport action forwards proportional desktop width/height and rejects out-of-range dimensions", async t => {
  const { createManagedBrowserManager } = require("../lib/managed-browser");
  const session = { id: "vp-s", engine: "codex", project: __dirname };
  const calls = [];
  const snapshot = { url, title: "Demo", text: "demo", elements: [] };
  const manager = createManagedBrowserManager({
    getSession: id => id === session.id && session,
    createBrowser: () => ({
      async navigate() { return snapshot; },
      async snapshot() { return snapshot; },
      async viewport(mode, width, height) { calls.push({ mode, width, height }); return { mode, width, height }; },
      async close() {},
    }),
  });
  t.after(() => manager.close());
  await manager.action(session.id, { op: "navigate", args: { url } });
  await manager.action(session.id, { op: "viewport", args: { mode: "desktop", width: 540, height: 820 } });
  assert.deepEqual(calls, [{ mode: "desktop", width: 540, height: 820 }]);
  await assert.rejects(manager.action(session.id, { op: "viewport", args: { mode: "desktop", width: 100, height: 820 } }), { statusCode: 400 });
  await assert.rejects(manager.action(session.id, { op: "viewport", args: { mode: "desktop", width: 540 } }), { statusCode: 400 });
});

test("managed browser propagates headless onAction pointer coordinates into aiAction for live virtual cursor", async t => {
  const { createManagedBrowserManager } = require("../lib/managed-browser");
  const session = { id: "cur-s", engine: "codex", project: __dirname };
  const snapshot = { url, title: "Demo", text: "demo", elements: [] };
  let emit;
  const manager = createManagedBrowserManager({
    getSession: id => id === session.id && session,
    createBrowser: (opts) => {
      emit = opts.onAction;
      return {
        async navigate() { return snapshot; },
        async snapshot() { return snapshot; },
        async clickAt() { emit({ op: "clickAt", x: 64.5, y: 31.2, at: 12345 }); return { clicked: true }; },
        async close() {},
      };
    },
  });
  t.after(() => manager.close());
  const entry = await manager.ensure(session.id, session.engine);
  await manager.action(session.id, { op: "navigate", args: { url } }, entry);
  await manager.action(session.id, { op: "clickAt", args: { x: 420, y: 180 } }, entry);
  const st = manager.state(session.id);
  assert.equal(st.aiActive, true);
  assert.equal(st.aiAction.op, "clickAt");
  assert.equal(st.aiAction.x, 64.5);
  assert.equal(st.aiAction.y, 31.2);
});

test("Stop followed by Resume while awaiting approval never revives the pending navigation", async () => {
  const f = fixture();
  f.relay._waitApproval = async () => {
    f.state.aiStopped = true;
    f.state.aiEpoch = 1;
    f.state.aiStopped = false;
    return "accept";
  };
  await assert.rejects(f.run("navigate", { url }), { statusCode: 403 });
  assert.equal(f.hasGrant(), false);
  assert.equal(f.dispatched(), 0);
});

test("Resume needs a fresh page snapshot but keeps the existing turn approval", async () => {
  const f = fixture();
  await f.run("snapshot");
  f.state.aiStopped = true;
  f.state.aiEpoch = 1;
  await assert.rejects(f.run("snapshot"), { statusCode: 403 });
  f.state.aiStopped = false;
  await assert.rejects(f.run("click", { selector }), { statusCode: 409 });
  assert.equal(f.dispatched(), 1);
  await f.run("snapshot");
  await f.run("click", { selector });
  assert.equal(f.dispatched(), 3);
  assert.equal(f.approvals(), 1);
});
