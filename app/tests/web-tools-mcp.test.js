"use strict";
// Private localhost bridge + synthetic host only. No native agent, provider or credentials.
const test = require("node:test"), assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { spawn } = require("node:child_process");
const { createWebToolsMcpHost, WebToolsProxy, runWebToolsStdio } = require("../lib/web-tools-mcp");
const { redact } = require("../../probes/lib/redact");
function fixture(t) {
  const current = new Map(), calls = [];
  const host = createWebToolsMcpHost({
    getContext(id, generation) { const value = current.get(id); return value?.generation === generation ? value : null; },
    getHost(id) { return { capabilities: () => ({ search: { status: "supported" }, fetch: { status: "supported" } }),
      async search(context, args, signal) { calls.push({ context, args, signal }); return { version: 1, callId: context.toolCallId, ownerSessionId: id, kind: "search", status: "completed", query: args.query, results: [] }; },
      async fetch(context, args, signal) { calls.push({ context, args, signal }); return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(Object.assign(Error("cancelled"), { code: "ABORT_ERR" })), { once: true });
      }); } }; },
  });
  t.after(() => host.close());
  function runtime(id, generation) { const handle = host.forRuntime(id, { engine: "codex", generation });
    current.set(id, { sessionId: id, nativeSessionId: "native-" + id, turnId: "turn-" + id, taskId: "task-" + id, generation }); return handle; }
  return { host, current, calls, runtime };
}
async function proxy(handle) { const d = await handle.integration(); return new WebToolsProxy({ url: d.codex.env.MH_WEB_BRIDGE_URL, token: d.codex.env.MH_WEB_BRIDGE_TOKEN }); }
test("bridge schemas expose query-only tools and bind actual owner/turn in the host", async t => {
  const f = fixture(t), a = f.runtime("a", "generation-a"), b = f.runtime("b", "generation-b");
  const da = await a.integration(), db = await b.integration();
  const token = da.codex.env.MH_WEB_BRIDGE_TOKEN;
  assert.notEqual(token, db.codex.env.MH_WEB_BRIDGE_TOKEN);
  assert.equal(JSON.stringify(da.codex.args).includes(token), false);
  assert.equal(JSON.stringify(redact(da)).includes(token), false);
  assert.deepEqual(a.connectionStatus(), { attached: false });
  const p = await proxy(a); await p.attach(); t.after(() => p.detach());
  assert.deepEqual(a.connectionStatus(), { attached: true });
  const tools = await p.tools(); assert.deepEqual(tools.map(x => x.name), ["mh_web_search", "mh_web_fetch"]);
  assert.equal(Object.hasOwn(tools[0].inputSchema.properties, "sessionId"), false);
  const result = await p.execute("search", { query: "public synthetic fact" });
  assert.equal(result.ownerSessionId, "a"); assert.equal(f.calls[0].context.turnId, "turn-a");
  assert.equal(f.calls[0].context.nativeSessionId, "native-a");
  await assert.rejects(p.execute("search", { query: "x", sessionId: "b" }));
  assert.equal(f.calls.length, 1);
});
test("old generation and late old close cannot act on or revoke a replacement runtime", async t => {
  const f = fixture(t), old = f.runtime("a", "old"), p = await proxy(old); await p.attach();
  const next = f.runtime("a", "new"), q = await proxy(next); await q.attach(); t.after(() => q.detach());
  await old.close(); await assert.rejects(p.execute("search", { query: "old" }));
  assert.equal((await q.execute("search", { query: "new" })).ownerSessionId, "a");
  assert.equal(f.calls.length, 1);
  f.current.set("a", { ...f.current.get("a"), turnId: "next-turn" });
  await q.execute("search", { query: "next turn" }); assert.equal(f.calls[1].context.turnId, "next-turn");
});
test("cancel, EOF and session revoke abort actual host work; old tool cannot recreate scope", async t => {
  const f = fixture(t), handle = f.runtime("a", "g"), p = await proxy(handle); await p.attach();
  const controller = new AbortController(), work = p.execute("fetch", { url: "https://public.example/page" }, controller.signal);
  while (!f.calls.length) await new Promise(resolve => setImmediate(resolve));
  controller.abort(); await assert.rejects(work); assert.equal(f.calls[0].signal.aborted, true);
  const another = p.execute("fetch", { url: "https://public.example/again" });
  while (f.calls.length < 2) await new Promise(resolve => setImmediate(resolve));
  await handle.close(); await assert.rejects(another); assert.equal(f.calls[1].signal.aborted, true);
  await assert.rejects(p.execute("search", { query: "reopen" }));
});
test("real stdio schema/call lifecycle uses the private bridge and EOF detaches", async t => {
  const f = fixture(t), handle = f.runtime("a", "g"), p = await proxy(handle);
  const input = new PassThrough(), output = new PassThrough(); let wire = "";
  output.on("data", chunk => { wire += chunk; });
  const server = runWebToolsStdio({ input, output, client: p }); t.after(() => server.close());
  const send = async (id, method, params = {}) => { input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); await server.drained(); };
  await send(1, "initialize", { protocolVersion: "2025-06-18" }); await send(2, "tools/list");
  await send(3, "tools/call", { name: "mh_web_search", arguments: { query: "synthetic" } });
  const rows = wire.trim().split("\n").map(JSON.parse);
  assert.equal(rows[1].result.tools.length, 2); assert.equal(rows[2].result.structuredContent.ownerSessionId, "a");
  assert.equal(rows[2].result.isError, false); input.end(); await server.close();
  assert.deepEqual(handle.connectionStatus(), { attached: false });
});
test("owned Node subprocess speaks actual MCP stdio and EOF revokes its attachment", { timeout: 10000 }, async t => {
  const f = fixture(t), handle = f.runtime("child", "g"), descriptor = (await handle.integration()).codex;
  const child = spawn(descriptor.command, descriptor.args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...descriptor.env, ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) } });
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code, signal) => resolve({ code, signal })); });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
  let pending = "", stderr = ""; const responses = new Map(); child.stderr.setEncoding("utf8"); child.stderr.on("data", data => { stderr += data; });
  child.stdout.setEncoding("utf8"); child.stdout.on("data", data => { pending += data; for (;;) { const i = pending.indexOf("\n"); if (i < 0) break; const row = JSON.parse(pending.slice(0, i)); pending = pending.slice(i + 1); responses.set(row.id, row); } });
  async function rpc(id, method, params) { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const deadline = Date.now() + 3000; while (!responses.has(id)) { if (Date.now() > deadline) throw Error("OWNED_MCP_TIMEOUT"); await new Promise(resolve => setTimeout(resolve, 5)); } return responses.get(id); }
  assert.ok((await rpc(1, "initialize", { protocolVersion: "2025-06-18" })).result);
  assert.equal((await rpc(2, "tools/list", {})).result.tools.length, 2);
  assert.equal((await rpc(3, "tools/call", { name: "mh_web_search", arguments: { query: "synthetic child" } })).result.structuredContent.ownerSessionId, "child");
  child.stdin.end(); assert.deepEqual(await exited, { code: 0, signal: null }); assert.equal(stderr, ""); assert.equal(handle.connectionStatus().attached, false);
});
