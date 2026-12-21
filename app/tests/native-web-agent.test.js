"use strict";
// All adapters and host requests are synthetic. Never invoke installed agents.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { WebToolsProxy } = require("../lib/web-tools-mcp");
const wait = async predicate => { const deadline = Date.now() + 3000; while (!predicate()) { if (Date.now() > deadline) throw Error("SYNTHETIC_WAIT_TIMEOUT"); await new Promise(resolve => setTimeout(resolve, 5)); } };
test("Codex sends documented thread web_search override; explicit disable wins without changing input", async () => {
  const adapter = new CodexAppServerAdapter({ command: "NEVER_SPAWN", nativeWebSearchMode: "live" }), requests = [];
  adapter.client = { request: async (method, params) => { requests.push({ method, params }); return { thread: { id: "native" } }; } };
  const input = { config: { "mcp_servers.other": { command: "synthetic" } } };
  await adapter.threadStart(input); await adapter.threadResume({ threadId: "native", config: { web_search: false } });
  assert.equal(requests[0].params.config.web_search, "live"); assert.equal(Object.hasOwn(input.config, "web_search"), false);
  assert.equal(requests[1].params.config.web_search, "disabled"); assert.equal(requests[0].params.config["mcp_servers.other"].command, "synthetic");
  adapter.setNativeWebSearchMode(false); await adapter.threadStart({}); assert.equal(requests[2].params.config.web_search, "disabled");
  assert.throws(() => adapter.setNativeWebSearchMode("invented"), /CODEX_WEB_SEARCH_MODE_INVALID/);
});
test("Grok stdio registration is gated by successful ACP-1 negotiation", () => {
  const adapter = new GrokAcpAdapter({ command: "NEVER_SPAWN" });
  assert.equal(adapter.supportsMcpStdio(), false); adapter.initializeResult = { protocolVersion: 1, agentCapabilities: {} };
  assert.equal(adapter.supportsMcpStdio(), true); adapter.initializeResult.protocolVersion = 99; assert.equal(adapter.supportsMcpStdio(), false);
});
function fixture(t, { bound = true, engine = "codex", negotiated = true, enabled = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-native-web-")), adapters = [], calls = [];
  const scanner = { peek: () => [], commandFor: () => null, scan: async () => { throw Error("NO_SCAN"); }, subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const relay = createRelay({ dataDir: path.join(root, "data"), engineScanner: scanner, harnessScanner: scanner, modelSourceVault: createMemoryVault(),
    resolveEngines: () => [], skillRoots: [], mcpSources: [], integrationEnv: {}, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, libraryHome: path.join(root, "home"),
    nativeHistory: { home: path.join(root, "home"), roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    webTools: { search: { enabled }, fetch: { enabled } },
    createCodex: create, createGrok: create });
  function create(options) {
    const adapter = { options, starts: [], closes: 0, turns: 0, proxy: null,
      async start() {}, async initialize() {}, supportsMcpStdio: () => negotiated,
      async threadStart(p) { this.starts.push(p); return { thread: { id: "native-" + adapters.length } }; },
      async threadResume(p) { this.starts.push(p); return { thread: { id: p.threadId } }; },
      async sessionNew(p) { this.starts.push(p); return { sessionId: "native-" + adapters.length }; },
      async close() { this.closes++; this.release?.(); await this.proxy?.detach(); },
      async turnInterrupt() { this.release?.(); },
      async sessionCancel() { this.release?.(); },
      async runTurn(p) {
        this.turns++; const turnId = "turn-" + this.turns;
        options.onEvent({ type: "notification", method: "turn/started", params: { threadId: p.threadId, turn: { id: turnId } } });
        if (this.play) await this.play(this, turnId);
        return { status: "completed", text: "synthetic reply", turnId, completed: { status: "completed" } };
      },
      async sessionPrompt() { if (this.play) await this.play(this); return { stopReason: "end_turn", text: "synthetic reply" }; },
    }; adapters.push(adapter); return adapter;
  }
  if (bound) relay.webToolsHost.forSession = id => ({ capabilities: () => ({ search: { status: "supported" }, fetch: { status: "supported" } }),
    async search(context, args, signal) { calls.push({ context, args, signal }); return { version: 1, callId: context.toolCallId, ownerSessionId: id, taskId: context.taskId || null,
      kind: "search", status: "completed", executionSource: "host", driverId: "searxng", query: args.query, retrievedAt: "2026-11-15T00:00:00Z", results: [], citations: [] }; },
    async fetch(context, args, signal) { calls.push({ context, args, signal }); return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(Object.assign(Error("cancelled"), { code: "ABORT_ERR" }));
      signal.addEventListener("abort", () => reject(Object.assign(Error("cancelled"), { code: "ABORT_ERR" })), { once: true });
    }); } });
  const session = relay.createSession({ project: root, engine, executionMode: "read-only" });
  t.after(async () => { await relay.close(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.match(path.basename(root), /^mh-native-web-/); fs.rmSync(root, { recursive: true, force: true }); });
  return { relay, session, adapters, calls, async send(text = "synthetic") { await relay.send(session.id, text); assert.notEqual(session.messages.at(-1)?.status, "failed", session.messages.at(-1)?.error); }, async connect(adapter) {
    const config = adapter.starts.at(-1), desc = engine === "codex" ? config.config?.["mcp_servers.mh_web"] : config.mcpServers?.find(x => x.name === "mh_web");
    assert.ok(desc); const env = Array.isArray(desc.env) ? Object.fromEntries(desc.env.map(x => [x.name, x.value])) : desc.env;
    adapter.proxy = new WebToolsProxy({ url: env.MH_WEB_BRIDGE_URL, token: env.MH_WEB_BRIDGE_TOKEN }); await adapter.proxy.attach(); return adapter.proxy;
  } };
}
test("relay injects native mode and scoped MCP, preserves runtime over turns, persists only safe facts", async t => {
  const f = fixture(t); const originalCreate = f.relay._createAdapter;
  f.relay._createAdapter = async (...args) => { const adapter = await originalCreate(...args); adapter.play = async a => { const p = a.proxy || await f.connect(a); await p.execute("search", { query: "synthetic latest" }); }; return adapter; };
  await f.send(); await f.send("second");
  assert.equal(f.adapters.length, 1); assert.equal(f.adapters[0].turns, 2); assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].context.sessionId, f.session.id); assert.equal(f.calls[0].context.turnId, "turn-1"); assert.equal(f.calls[1].context.turnId, "turn-2");
  assert.equal(f.adapters[0].starts[0].config.web_search, "live");
  const stored = JSON.stringify(f.relay.store.state), token = f.adapters[0].starts[0].config["mcp_servers.mh_web"].env.MH_WEB_BRIDGE_TOKEN;
  assert.equal(stored.includes(token), false); assert.deepEqual(f.session.mcpServerNames, []);
  assert.equal(f.session.messages.at(-1).execution.webResults[0].query, "synthetic latest");
  assert.equal(f.session.messages.at(-1).execution.webResults[0].correlation, "host_bridge");
  const proxy = f.adapters[0].proxy; await assert.rejects(proxy.execute("search", { query: "between turns" }), error => error.code === "WEB_ACTIVE_TURN_REQUIRED");
  const descriptor = f.adapters[0].starts[0].config["mcp_servers.mh_web"];
  const stale = new WebToolsProxy({ url: descriptor.env.MH_WEB_BRIDGE_URL, token: descriptor.env.MH_WEB_BRIDGE_TOKEN }); await stale.attach();
  await f.relay._closeRuntime(f.session.id); await assert.rejects(stale.execute("search", { query: "old" }), error => error.code === "WEB_BRIDGE_REVOKED");
});
test("unbound native source omits host MCP while native Codex search still receives explicit mode", async t => {
  const f = fixture(t, { bound: false }); await f.send();
  assert.equal(f.adapters[0].starts[0].config.web_search, "live"); assert.equal(f.adapters[0].starts[0].config["mcp_servers.mh_web"], undefined);
  assert.equal(f.relay.runtimes.get(f.session.id).webToolsHandle, null);
});
test("Grok ACP MCP is appended only after verified transport support, no other ACP assumption", async t => {
  const f = fixture(t, { engine: "grok" }); await f.send();
  assert.ok(f.adapters[0].starts[0].mcpServers.find(x => x.name === "mh_web"));
  const g = fixture(t, { engine: "grok", negotiated: false }); await g.send();
  assert.equal(g.adapters[0].starts[0].mcpServers.some(x => x.name === "mh_web"), false);
});
test("stop during native work cancels the actual bound host request", async t => {
  const f = fixture(t); const originalCreate = f.relay._createAdapter;
  f.relay._createAdapter = async (...args) => { const adapter = await originalCreate(...args); adapter.play = async a => {
    const p = await f.connect(a); a.work = p.execute("fetch", { url: "https://public.example/synthetic" }).catch(error => error.code);
    await new Promise(resolve => { a.release = resolve; }); await a.work;
  }; return adapter; };
  const sending = f.send(); await wait(() => f.calls.length === 1); await f.relay.stop(f.session.id); await sending;
  assert.equal(f.calls[0].signal.aborted, true); assert.equal(await f.adapters[0].work, "WEB_CANCELLED");
});
