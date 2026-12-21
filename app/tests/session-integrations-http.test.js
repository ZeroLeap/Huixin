"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { tmpDir } = require("./helpers");

function staticScanner() {
  return {
    scanHarnessesAsync: async () => [],
    peek: () => [],
    status: () => ({ scannedAt: "2026-10-21T00:00:00.000Z", scanning: false }),
    subscribe: () => () => {},
    async close() {},
  };
}

function request(port, method, route, body) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const headers = { Host: `127.0.0.1:${port}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = http.request({ hostname: "127.0.0.1", port, method, path: route, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error(`HTTP test timed out: ${method} ${route}`)));
    req.end(payload || undefined);
  });
}

async function setup(t) {
  const dataDir = tmpDir("integrations-http");
  const project = path.join(dataDir, "project");
  fs.mkdirSync(project);
  const calls = [];
  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "fake" },
      { id: "grok", name: "Grok", found: true, versionText: "fake" },
    ],
    createCodex: () => { throw new Error("目录查询不能启动 Codex"); },
    createGrok: () => { throw new Error("目录查询不能启动 Grok"); },
    harnessScanner: staticScanner(),
    schedules: { timer: false },
  });
  const session = relay.createSession({ project, engine: "codex", title: "目录合约" });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { relay, session, project, calls, port: server.address().port };
}

function catalogAdapter(handlers, calls) {
  return {
    async mcpServerStatusList(params) {
      calls.push(["mcp", params]);
      return handlers.mcp(params);
    },
    async skillsList(params) {
      calls.push(["skills", params]);
      return handlers.skills(params);
    },
    async runTurn() { throw new Error("目录查询不能发模型回合"); },
    async sessionPrompt() { throw new Error("目录查询不能发模型回合"); },
  };
}

function putJob(relay, session, adapter, extra = {}) {
  const job = {
    sessionId: session.id,
    adapter,
    engine: extra.engine || "codex",
    protocol: extra.protocol || "codex",
    project: session.project,
    startedAt: extra.startedAt || "2026-10-21T00:00:00.000Z",
    nativeId: Object.prototype.hasOwnProperty.call(extra, "nativeId") ? extra.nativeId : "thread-1",
    pendingApprovals: new Map(),
    pendingUserInputs: new Map(),
    pendingInteractionRequests: new Map(),
  };
  relay.jobs.set(session.id, job);
  return job;
}

test("POST /api/mcp persists a manual server and GET reads it back without runtime success", async (t) => {
  const { port } = await setup(t);
  const saved = await request(port, "POST", "/api/mcp", {
    name: "local_tools", transport: "stdio", command: "node", args: ["tool.js"], envRefs: { TOKEN: "LOCAL_TOKEN" },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.runtime, undefined);
  assert.ok(saved.json.servers.some((server) => server.name === "local_tools" && server.envRefs.TOKEN === "LOCAL_TOKEN"));
  const listed = await request(port, "GET", "/api/mcp");
  assert.equal(listed.status, 200);
  assert.ok(listed.json.servers.some((server) => server.name === "local_tools"));
});

test("POST /api/mcp rejects unknown fields, reserved name and credential-shaped args", async (t) => {
  const { port } = await setup(t);
  const unknown = await request(port, "POST", "/api/mcp", { name: "local_tools", transport: "stdio", command: "node", token: "raw" });
  assert.equal(unknown.status, 400);
  const reserved = await request(port, "POST", "/api/mcp", { name: "mh_browser", transport: "stdio", command: "node" });
  assert.equal(reserved.status, 400);
  const secret = await request(port, "POST", "/api/mcp", {
    name: "local_tools", transport: "stdio", command: "node", args: ["--token", "sk-abcdefghij12345678"],
  });
  assert.equal(secret.status, 400);
  const listed = await request(port, "GET", "/api/mcp");
  assert.equal(listed.json.servers.some((server) => server.name === "local_tools"), false);
});

test("GET session integrations reports not_started and 404 without launching a runtime", async (t) => {
  const { port, session, calls } = await setup(t);
  const idle = await request(port, "GET", `/api/sessions/${session.id}/integrations`);
  assert.equal(idle.status, 200);
  assert.equal(idle.json.runtime.state, "not_started");
  assert.equal(idle.json.mcp.state, "not_started");
  assert.deepEqual(idle.json.mcp.servers, []);
  assert.equal(calls.length, 0);
  const missing = await request(port, "GET", "/api/sessions/missing/integrations");
  assert.equal(missing.status, 404);
});

test("GET session integrations returns 409 before the native adapter exists", async (t) => {
  const { relay, session, port } = await setup(t);
  putJob(relay, session, null);
  const pending = await request(port, "GET", `/api/sessions/${session.id}/integrations`);
  assert.equal(pending.status, 409);
});

test("Codex catalog follows pagination, strips auth material and does not call a model turn", async (t) => {
  const { relay, session, project, calls, port } = await setup(t);
  const adapter = catalogAdapter({
    mcp(params) {
      assert.equal(params.threadId, "thread-1");
      assert.equal(params.detail, "toolsAndAuthOnly");
      if (!params.cursor) {
        return {
          data: [{
            name: "local",
            runtimeStatus: "ready",
            tools: [{ name: "echo" }],
            authStatus: { access_token: "sk-abcdefghij12345678" },
            env: { TOKEN: "raw-secret" },
            url: "https://user:password@example.test/mcp?token=raw",
          }],
          nextCursor: "page-2",
        };
      }
      assert.equal(params.cursor, "page-2");
      return { data: [{ serverName: "remote", tools: { ping: { name: "ping", inputSchema: { type: "object" }, description: "do not expose this description" } }, toolsError: "token=sk-abcdefghij12345678" }], nextCursor: null };
    },
    skills(params) {
      assert.deepEqual(params.cwds, [project]);
      assert.equal(params.forceReload, false);
      return { data: [{ cwd: project, skills: [{ name: "review", path: project, enabled: true, scope: "project" }], errors: [] }] };
    },
  }, calls);
  putJob(relay, session, adapter);
  const result = await request(port, "GET", `/api/sessions/${session.id}/integrations`);
  assert.equal(result.status, 200);
  assert.equal(result.json.runtime.state, "loaded");
  assert.equal(result.json.runtime.generation, "2026-10-21T00:00:00.000Z");
  assert.deepEqual(result.json.mcp.servers.map((server) => server.name), ["local", "remote"]);
  assert.deepEqual(result.json.mcp.servers[0].tools, ["echo"]);
  assert.deepEqual(result.json.mcp.servers[1].tools, ["ping"]);
  assert.equal(JSON.stringify(result.json).includes("do not expose this description"), false);
  assert.equal(result.json.mcp.servers[1].toolsError.includes("sk-abcdefghij12345678"), false);
  assert.equal(result.json.skills.items[0].name, "review");
  assert.equal(result.json.skills.items[0].path, undefined);
  assert.equal(result.text.includes("sk-abcdefghij12345678"), false);
  assert.equal(result.text.includes("raw-secret"), false);
  assert.equal(result.text.includes("password"), false);
  assert.deepEqual(calls.map((call) => call[0]), ["mcp", "mcp", "skills"]);
});

test("skill directory errors are not reported as an empty successful catalog", async (t) => {
  const { relay, session, calls, port } = await setup(t);
  putJob(relay, session, catalogAdapter({
    mcp: () => ({ data: [], nextCursor: null }),
    skills: () => ({ data: [{ cwd: session.project, skills: [], errors: ["unreadable skill"] }] }),
  }, calls));
  const result = await request(port, "GET", `/api/sessions/${session.id}/integrations`);
  assert.equal(result.status, 200);
  assert.equal(result.json.skills.state, "error");
  assert.equal(result.json.runtime.state, "error");
  assert.match(result.json.message, /不能当作空目录/);
});

test("a tool failure stays an error and a replaced runtime returns 409", async (t) => {
  const { relay, session, calls, port } = await setup(t);
  putJob(relay, session, catalogAdapter({
    mcp: () => { throw new Error("mcp rpc failed"); },
    skills: () => ({ data: [{ skills: [{ name: "review", enabled: false }] }] }),
  }, calls));
  const failed = await request(port, "GET", `/api/sessions/${session.id}/integrations`);
  assert.equal(failed.status, 200);
  assert.equal(failed.json.mcp.state, "error");
  assert.equal(failed.json.skills.state, "loaded");
  assert.equal(failed.json.runtime.state, "error");
  assert.deepEqual(failed.json.mcp.servers, []);

  calls.length = 0;
  putJob(relay, session, catalogAdapter({
    mcp: () => { relay.jobs.delete(session.id); return { data: [], nextCursor: null }; },
    skills: () => ({ data: [] }),
  }, calls));
  const replaced = await request(port, "GET", `/api/sessions/${session.id}/integrations`);
  assert.equal(replaced.status, 409);
  assert.equal(calls.some((call) => call[0] === "skills"), false);
});

test("unsupported Codex catalog methods return 501 and one unsupported section stays partial", async (t) => {
  const { relay, session, calls, port } = await setup(t);
  const unsupported = () => {
    const err = new Error("当前 Codex 版本不支持目录查询");
    err.status = 501;
    err.code = -32601;
    throw err;
  };
  putJob(relay, session, catalogAdapter({ mcp: unsupported, skills: unsupported }, calls));
  const both = await request(port, "GET", `/api/sessions/${session.id}/integrations`);
  assert.equal(both.status, 501);

  calls.length = 0;
  putJob(relay, session, catalogAdapter({
    mcp: unsupported,
    skills: () => ({ data: [{ skills: [{ name: "review", enabled: true }] }] }),
  }, calls));
  const partial = await request(port, "GET", `/api/sessions/${session.id}/integrations`);
  assert.equal(partial.status, 200);
  assert.equal(partial.json.mcp.state, "unsupported");
  assert.equal(partial.json.skills.state, "loaded");
  assert.equal(partial.json.runtime.state, "unsupported");
});

test("ACP without its session MCP extension reports not_exposed without probing Codex methods", async (t) => {
  const { relay, session, port } = await setup(t);
  const calls = [];
  putJob(relay, session, catalogAdapter({
    mcp: () => { throw new Error("不应查询"); },
    skills: () => { throw new Error("不应查询"); },
  }, calls), { engine: "grok", protocol: "acp", nativeId: "grok-session" });
  const result = await request(port, "GET", `/api/sessions/${session.id}/integrations`);
  assert.equal(result.status, 200);
  assert.equal(result.json.runtime.state, "not_exposed");
  assert.equal(result.json.runtime.engine, "grok");
  assert.deepEqual(result.json.mcp.servers, []);
  assert.equal(calls.length, 0);
});

test("the Grok integrations route projects session metadata and discards an in-flight result after rebinding", async t => {
  const { relay, session, port } = await setup(t);
  const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
  const adapter = new GrokAcpAdapter({});
  adapter.sessionId = "fixture-grok-session";
  let queries = 0, onRequest;
  const report = { sessionMcpResolved:true, servers:[{ name:"fixture",env:[{name:"KEY",value:"private_fixture"}],
    session:{enabled:true,status:"ready",tools:[{name:"inspect",enabled:true}]} }] };
  adapter.client = {request:async (method,params) => {
    queries++;
    assert.equal(method,"_x.ai/mcp/list");
    assert.deepEqual(params,{sessionId:adapter.sessionId,cache:true});
    return onRequest ? onRequest() : report;
  }};
  const job = putJob(relay,session,adapter,{engine:"grok",protocol:"acp",nativeId:adapter.sessionId});
  const route = `/api/sessions/${session.id}/integrations`;
  const result = await request(port,"GET",route);
  assert.equal(result.status,200);
  assert.equal(result.json.runtime.state,"partial");
  assert.equal(result.json.skills.state,"not_exposed");
  assert.deepEqual(result.json.mcp.servers[0].tools,["inspect"]);
  assert.doesNotMatch(result.text,/private_fixture/);
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  onRequest = () => new Promise(resolve => { release = resolve; started(); });
  const reading = request(port,"GET",route);
  await ready;
  job.adapter = {};
  release(report);
  const replaced = await reading;
  assert.equal(replaced.status,409);
  assert.doesNotMatch(replaced.text,/private_fixture|inspect/);
  assert.equal(queries,2);
});

test("a releasing transport cannot report MCP readiness before or during a catalog read", async t => {
  const { relay, session, port } = await setup(t);
  let queries = 0, finish, started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const adapter = {readSessionMcpCatalog() {
    queries++;
    started();
    return new Promise(resolve => { finish = resolve; });
  }};
  const runtime = { adapter, engine:"grok", nativeId:"release-fixture", generation:7, lastUsedAt:Date.now() };
  relay.runtimes.set(session.id,runtime);
  const route = `/api/sessions/${session.id}/integrations`;
  const reading = request(port,"GET",route);
  await startedPromise;
  runtime.releasing = true;
  finish({state:"loaded",servers:[{name:"obsolete",tools:["read"]}]});
  assert.equal((await reading).status,409);
  // A draining runtime may still be referenced by the active job.
  putJob(relay,session,adapter,{engine:"grok",protocol:"acp",nativeId:runtime.nativeId});
  const rejected = await request(port,"GET",route);
  assert.equal(rejected.status,409);
  assert.doesNotMatch(rejected.text,/obsolete/);
  assert.equal(queries,1);
});
