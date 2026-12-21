"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dns = require("node:dns/promises");
const https = require("node:https");
const { Readable } = require("node:stream");
const { EventEmitter } = require("node:events");
const { attachSkillsMcp, publicMcp } = require("../lib/skills-mcp");
const { resolveMcp } = require("../lib/integration-runtime");
const { createAppServer } = require("../lib/http");

const remote = { name: "cloud", transport: "http", url: "https://fixture.invalid/mcp", headerRefs: { Authorization: "GITHUB_PAT_READONLY" } };
const credential = "fixture-value-82";
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "huixin-managed-"));
  t.after(() => {
    assert.equal(path.dirname(dataDir), path.resolve(os.tmpdir()));
    assert.match(path.basename(dataDir), /^huixin-managed-/);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const restart = () => {
    const relay = { _backendServices: {} };
    attachSkillsMcp(relay, { dataDir, skillRoots: [], mcpSources: [], integrationEnv: { GITHUB_PAT_READONLY: "Bearer " + credential, ONE: "1" } });
    return relay;
  };
  const relay = restart();
  return { dataDir, restart, relay, row: () => relay.listLibrary().mcp.groups.find(g => g.manual),
    file: path.join(dataDir, "mcp-imported.json") };
}
const proof = row => ({ revision: row.revision, confirm: true });
const failure = statusCode => e => e.statusCode === statusCode && !String(e.stack).includes(credential);

test("local API binds install, edit, probe and unregister to same origin and the displayed configuration", async t => {
  const f = fixture(t);
  const server = createAppServer({ relay: f.relay, port: 0, publicDir: f.dataDir });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const call = async (route, method, body, headers = { Origin: origin }) => {
    const res = await fetch(origin + route, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } });
    const text = await res.text();
    assert.ok(!text.includes(credential));
    return { status: res.status, data: res.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : null };
  };
  const install = "/api/plugins/install";
  assert.equal((await call(install, "POST", remote, {})).status, 403);
  assert.equal((await call(install, "POST", remote)).status, 201);
  assert.equal((await call(install, "POST", remote)).status, 409);
  const row = f.row(), base = "/api/plugins/" + row.id, probe = "/api/mcp/" + row.id + "/probe";
  assert.equal(row.headerRefs.Authorization, "GITHUB_PAT_READONLY");
  assert.equal(f.restart().syncLibrary({}).mcp.groups.find(g => g.manual).revision, row.revision);
  assert.equal((await call(probe, "POST", proof(row), { Origin: "http://localhost:12345" })).status, 403);
  assert.equal((await call(probe, "POST", { revision: row.revision })).status, 400);
  assert.equal((await call(probe, "POST", { ...proof(row), url: "https://other.invalid/" })).status, 400);
  assert.equal((await call(probe + "?id=x", "POST", proof(row))).status, 400);
  assert.equal((await call(probe, "GET")).status, 405);
  const args = ['const r=require("node:readline").createInterface({input:process.stdin});',
    'let ready=false;r.on("line",l=>{let {id,method}=JSON.parse(l);',
    'if(method==="notifications/initialized"){ready=true;return;}',
    'let result=method==="initialize"?{protocolVersion:"2025-06-18",capabilities:{tools:{}},serverInfo:{name:"demo",version:"1"}}:',
    'ready&&method==="tools/list"?{tools:[{name:"v1_status",inputSchema:{type:"object"}}]}:null;',
    'console.log(JSON.stringify({jsonrpc:"2.0",id,result}));});'].join("");
  const config = { name: remote.name, transport: "stdio", command: process.execPath, args: ["-e", args], envRefs: { FLAG: "ONE" } };
  assert.equal((await call(base, "PATCH", { revision: row.revision, config })).status, 200);
  assert.equal((await call(base, "PATCH", { revision: row.revision, config: remote })).status, 409);
  assert.equal((await call(probe, "POST", proof(row))).status, 409);
  const current = f.row();
  const result = await call(probe, "POST", proof(current));
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.deepEqual(result.data.tools, ["v1_status"]);
  assert.equal(result.data.revision, current.revision);
  assert.equal((await call(base, "DELETE", { revision: row.revision })).status, 409);
  assert.equal((await call(base, "DELETE", { revision: current.revision })).status, 200);
  assert.equal((await call(probe, "POST", proof(current))).status, 404);
  assert.equal(f.row(), undefined);
  assert.equal((await call(install, "POST", remote)).status, 201);
  assert.notEqual(f.row().id, row.id);
});

test("public view, registration, legacy rewrites and references reject malformed or credential-shaped input", t => {
  const f = fixture(t);
  for (const extra of [
    { name: ["huixin_browser"] }, { name: "mh_web" }, { name: "mh_context_evidence" },
    { url: "http://fixture.invalid" }, { url: "https://fixture.invalid/?token=raw" }, { url: ["https://fixture.invalid"] },
    { headerRefs: { Host: "OTHER" } }, { headerRefs: { Authorization: "A", authorization: "B" } },
    { headerRefs: { Authorization: "github_pat_1234567890" } }, { env: { KEY: credential } }, { headers: { x: credential } }
  ]) assert.throws(() => f.relay.installPlugin({ ...remote, ...extra }), failure(400));
  assert.throws(() => resolveMcp({ ...remote, runtimeVersion: 1, url: "http://fixture.invalid" }, {}), /HTTPS/);
  for (const server of [{ command: { key: credential } }, { env: { TOKEN: credential } }, { headers: { key: credential } },
    { args: ["--token " + credential] }, { args: ["--header Authorization: Bearer " + credential] }, { args: [{ key: credential }] }]) {
    const safe = publicMcp(server);
    assert.equal(safe.runtimeBlocked, true);
    assert.ok(!JSON.stringify(safe).includes(credential));
  }
  const legacy = { source: "mh", name: "legacy", transport: "stdio", command: "node", args: ["--token " + credential] };
  fs.writeFileSync(f.file, JSON.stringify({ servers: [legacy] }));
  assert.equal(f.row().runtimeBlocked, true);
  f.relay.patchLibraryEntry("mcp", f.row().id, { enabled: false });
  assert.ok(!fs.readFileSync(f.file, "utf8").includes(credential));
  fs.writeFileSync(f.file, JSON.stringify({ servers: [{ ...legacy, id: "a" }, { ...legacy, id: "b" }] }));
  assert.throws(() => f.relay.uninstallPlugin("a", { revision: f.row().revision }), failure(409));
  assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).servers.length, 2);
  fs.writeFileSync(f.file, '{"servers":{}}');
  assert.throws(() => f.relay.installPlugin(remote), failure(409));
  assert.equal(fs.readFileSync(f.file, "utf8"), '{"servers":{}}');
});

test("batch is all-or-nothing including stale IDs, blocked members and disk failure", t => {
  const { relay, dataDir } = fixture(t);
  const file = path.join(dataDir, "skills-imported.json");
  fs.writeFileSync(file, JSON.stringify({ skills: ["a", "b", "c"].map(name => ({ name, id: name, available: name !== "c", enabled: false })) }));
  const patch = (ids, enabled = true) => relay.patchSkillBatch({ ids, enabled });
  const before = fs.readFileSync(file);
  assert.throws(() => patch(["a", "b", "unknown"]), failure(404));
  assert.throws(() => patch(["a", "a"]), failure(400));
  assert.throws(() => patch(["a", "c"]), failure(409));
  assert.throws(() => patch(["a"], "true"), failure(400));
  const mock = t.mock.method(fs, "renameSync", () => { throw new Error("fixture rename failed"); });
  assert.throws(() => patch(["a", "b"]), /rename failed/);
  mock.mock.restore();
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(dataDir), ["skills-imported.json"]);
  assert.deepEqual(patch(["a", "b"]).skills.groups.map(s => s.enabled), [true, true, false]);
  assert.deepEqual(patch(["a", "b", "c"], false).skills.groups.map(s => s.enabled), [false, false, false]);
});

function mockRemote(t, reply) {
  const calls = [];
  t.mock.method(dns, "lookup", async () => [{ address: "8.8.8.8", family: 4 }]);
  t.mock.method(https, "request", (url, options, cb) => {
    assert.equal(url.href, remote.url);
    const req = new EventEmitter();
    req.end = buf => {
      const message = JSON.parse(buf);
      calls.push({ options, message });
      const { status = 200, headers, body } = reply(message, calls.length);
      const res = Readable.from((Array.isArray(body) ? body : [body || ""]).map(v => Buffer.from(v)));
      Object.assign(res, { statusCode: status, headers: { "content-type": "application/json", ...headers }, complete: true });
      cb(res);
    };
    return req;
  });
  return calls;
}
const init = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: credential, version: "1" } };
const rpc = (id, result) => JSON.stringify({ jsonrpc: "2.0", id, result });
const tool = name => ({ name, description: credential, inputSchema: { type: "object" } });

test("Streamable HTTP pins DNS, carries negotiation and lists bounded pages over JSON and SSE, never calls tools", async t => {
  const f = fixture(t);
  const calls = mockRemote(t, ({ id }, n) => {
    if (n === 1) return { headers: { "mcp-session-id": "session42" }, body: rpc(id, init) };
    if (n === 2) return { status: 202 };
    if (n === 3) return { body: rpc(id, { tools: [tool("first")], nextCursor: "next" }) };
    return { headers: { "content-type": "text/event-stream; charset=utf-8" }, body: [
      ': pulse\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\n',
      "data: " + rpc(id, { tools: [tool("last")] }) + "\r\n\r", "\n"] };
  });
  f.relay.installPlugin(remote);
  assert.equal(calls.length, 0);
  const row = f.row();
  const response = await f.relay.probeMcp(row.id, proof(row));
  assert.deepEqual(response.tools, ["first", "last"]);
  assert.deepEqual(calls.map(c => c.message.method), ["initialize", "notifications/initialized", "tools/list", "tools/list"]);
  for (const { options } of calls.slice(1)) {
    assert.equal(options.headers["MCP-Session-Id"], "session42");
    assert.equal(options.headers["MCP-Protocol-Version"], init.protocolVersion);
    assert.equal(options.headers.Authorization, "Bearer " + credential);
    assert.equal(options.agent, false);
    options.lookup("fixture.invalid", {}, (_, ip) => assert.equal(ip, "8.8.8.8"));
  }
  assert.equal(calls[3].message.params.cursor, "next");
  assert.ok(!(JSON.stringify(response) + fs.readFileSync(f.file, "utf8")).includes(credential));
});

test("malformed, credential echo, redirect, repeated cursor and budget failures expose no response text", async t => {
  const f = fixture(t);
  f.relay.installPlugin(remote);
  const row = f.row();
  let payload;
  mockRemote(t, ({ method, id }) => method === "initialize" ? { body: rpc(id, init) } :
    method === "notifications/initialized" ? { status: 202 } : payload(id));
  for (const bad of [
    () => ({ status: 302, headers: { location: "https://other.invalid/" } }),
    () => ({ status: 401, body: credential }),
    () => ({ body: credential }),
    () => ({ body: rpc(0, { tools: [] }) }),
    () => ({ body: JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -1, message: credential } }) }),
    id => ({ body: rpc(id, { tools: [tool(credential)] }) }),
    id => ({ body: rpc(id, { tools: [], nextCursor: "repeat" }) }),
    id => ({ body: rpc(id, { tools: [tool("same"), tool("same")] }) }),
    () => ({ body: "a".repeat(2 * 1024 * 1024) })
  ]) {
    payload = bad;
    await assert.rejects(f.relay.probeMcp(row.id, proof(row)), failure(502));
  }
});

test("probe rejects untrusted registration, non-public DNS, stale versions and overlapping jobs, cancels on disable", async t => {
  const f = fixture(t);
  const builtIn = f.relay.listLibrary().mcp.groups[0];
  await assert.rejects(f.relay.probeMcp(builtIn.id, { revision: "not-manual", confirm: true }), failure(409));
  const request = t.mock.method(https, "request", () => { throw new Error("unexpected network"); });
  f.relay.installPlugin(remote);
  const row = f.row();
  const dnsMock = t.mock.method(dns, "lookup", async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]);
  const probe = () => f.relay.probeMcp(row.id, proof(row));
  await assert.rejects(probe(), failure(400));
  dnsMock.mock.mockImplementation(() => new Promise(() => {}));
  const pending = probe();
  await assert.rejects(probe(), failure(429));
  f.relay.patchLibraryEntry("mcp", row.id, { enabled: false });
  await assert.rejects(pending, failure(504));
  await assert.rejects(probe(), failure(409));
  await assert.rejects(f.relay.probeMcp(row.id, proof(f.row())), failure(409));
  assert.equal(request.mock.callCount(), 0);
});

test("legacy SSE, package runners and non-public endpoints give a clear failure without execution", async t => {
  const f = fixture(t);
  for (const config of [
    { transport: "stdio", command: "npx", args: ["-y", "fixture"] },
    { transport: "sse", url: "https://fixture.invalid/stream" },
    { transport: "http", url: "http://127.0.0.1:12345/" },
    { transport: "http", url: "https://[::1]/" }
  ]) {
    f.relay.upsertMcp({ name: "fixture", ...config });
    const row = f.row();
    await assert.rejects(f.relay.probeMcp(row.id, proof(row)), failure(400));
  }
});
