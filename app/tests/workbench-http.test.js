"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { serveWorkbenchRoute } = require("../lib/workbench-http");

// Only the SSH wire handshake is simulated. No shell, key or server is opened.
function simulatedSsh(processes) {
  return (_binary, args) => {
    const files = args.includes("-s");
    if (files) assert.equal(args.at(-1), "sftp");
    else assert.match(args.at(-1), /MH_SSH_READY/);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      killed: false, closed: false, exitCode: null, signalCode: null,
    });
    processes.push(child);
    child.kill = signal => {
      child.killed = true;
      setTimeout(() => {
        child.signalCode = signal;
        child.closed = true;
        child.stdout.end();
        child.stderr.end();
        child.emit("close", null, signal);
      }, 25);
      return true;
    };
    if (files) child.stdin.once("data", () => setImmediate(() => {
      child.stdout.end();
      child.stderr.end("synthetic-private-text\r\nsubsystem request failed on channel 0\r\n");
      child.closed = true;
      child.exitCode = 255;
      child.emit("close", 255);
    }));
    else setImmediate(() => child.stdout.write("MH_SSH_READY\n"));
    return child;
  };
}

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mh-workbench-http-"));
  const dataDir = path.join(home, "data"), project = path.join(home, "project");
  await fs.mkdir(project);
  const processes = [];
  let server, relay, port;
  const start = async () => {
    relay = createRelay({
      dataDir, libraryHome: home, noModelCalls: true, resolveEngines: () => [],
      artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
      integrationEnv: {}, skillRoots: [], mcpSources: [],
      nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
      harnessScanner: { peek: () => [], status: () => ({}), subscribe: () => () => {}, async close() {} },
      sshOptions: { sshDir: path.join(home, ".ssh"), spawnProcess: simulatedSsh(processes), timeoutMs: 2000 },
    });
    server = createAppServer({ relay, publicDir: project, port: 0, noModelCalls: true });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    port = server.address().port;
  };
  const stop = async () => {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    if (relay) await relay.close();
    relay = null;
  };
  t.after(async () => {
    try { await stop(); }
    finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  await start();
  const request = (method, route, data, overrideHeaders = {}) => new Promise((resolve, reject) => {
    const body = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
    const headers = { origin: "http://127.0.0.1:" + port, ...overrideHeaders };
    if (headers.origin == null) delete headers.origin;
    if (body) Object.assign(headers, { "content-type": "application/json", "content-length": body.length });
    const req = http.request({ hostname: "127.0.0.1", port, path: route, method, headers }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          const json = res.headers["content-type"]?.includes("application/json") ? JSON.parse(text) : null;
          resolve({ status: res.statusCode, headers: res.headers, json, text });
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
  return { project, processes, start, stop, request, get port() { return port; }, get relay() { return relay; } };
}

function expect(response, status) {
  assert.equal(response.status, status, response.text);
  return response.json;
}

test("same-origin workbench persists prompt, vault and panel revisions through restart", async t => {
  const f = await fixture(t);
  const { request } = f;
  const style = { name: "voice.md", scope: "global", content: "Prefer short sentences.", expectedRevision: null };
  const { item } = expect(await request("POST", "/api/system-prompts", style), 200);
  assert.equal(item.content, style.content);
  const catalog = expect(await request("GET", "/api/system-prompts"), 200);
  assert.ok(catalog.items.some(row => row.name === style.name));
  assert.ok(catalog.mapping.some(row => row.engine === "pi"));
  expect(await request("POST", "/api/system-prompts", style), 409);
  const p = "/api/memory/vaults/note";
  const note = { path: "Overview.md", vaultId: "local", content: "Overview", expectedRevision: null };
  const { note: created } = expect(await request("POST", p, note), 200);
  const competing = await Promise.all(["version A", "version B"].map(content =>
    request("POST", p, { ...note, content, expectedRevision: created.revision })));
  assert.deepEqual(competing.map(r => r.status).sort(), [200, 409]);
  const winner = competing.find(r => r.status === 200).json.note;
  const sid = expect(await request("POST", "/api/sessions", { project: f.project, engine: "codex" }), 201).id;
  const pages = "/api/sessions/" + sid + "/panel/pages";
  const page = expect(await request("POST", pages, { template: "weekly" }), 201);
  const other = expect(await request("POST", "/api/sessions", { project: f.project, engine: "codex" }), 201).id;
  expect(await request("GET", "/api/sessions/" + other + "/panel/pages/" + page.id), 404);
  const saved = expect(await request("PUT", pages + "/" + page.id, { expectedRevision: page.revision, content: "Reviewed" }), 200);
  expect(await request("PUT", pages + "/" + page.id, { expectedRevision: page.revision, content: "Outdated" }), 409);
  await f.stop();
  await f.start();
  assert.deepEqual(expect(await request("GET", "/api/system-prompts?name=voice.md"), 200).item, item);
  assert.deepEqual(expect(await request("GET", p + "?path=Overview.md&vaultId=local"), 200).note, winner);
  assert.deepEqual(expect(await request("GET", pages + "/" + page.id), 200), saved);
  assert.ok(expect(await request("GET", pages), 200).pages.some(p => p.id === page.id));
});

test("memory review API approves one version and rejects stale edits", async t => {
  const f = await fixture(t);
  const path = "/api/memory/facts";
  await f.relay.agentMemory.observeTurn({ id: "example", project: f.project },
    { role: "user", id: "source", text: "以后请用中文回复。", createdAt: "2026-11-21T12:00:00Z" },
    { role: "agent", engine: "codex", status: "completed", deliveryState: "completed" });
  const candidate = expect(await f.request("GET", path), 200).layers.L1[0];
  const target = { id: candidate.id, expectedRevision: candidate.revision };
  expect(await f.request("POST", path + "/approve", target), 200);
  expect(await f.request("POST", path + "/edit", { ...target, value: "English" }), 409);
  assert.equal(expect(await f.request("GET", path), 200).layers.L3[0].value, "中文");
});

test("management requests remove only the selected version or vault registration", async t => {
  const f = await fixture(t);
  const profiles = "/api/system-prompts";
  const { item } = expect(await f.request("POST", profiles, { name: "style.md", scope: "off", content: "fixture", expectedRevision: null }), 200);
  expect(await f.request("DELETE", profiles, { name: item.name, expectedRevision: "0".repeat(64) }), 409);
  expect(await f.request("DELETE", profiles, { name: item.name, expectedRevision: item.revision }), 200);
  expect(await f.request("GET", profiles + "?name=style.md"), 404);
  const facts = "/api/memory/facts";
  const manual = expect(await f.request("POST", facts + "/create", { scope: "global", key: "称呼", value: "小林" }), 200);
  const record = expect(await f.request("GET", facts), 200).layers.L1.find(row => row.id === manual.id);
  assert.equal(record.pending.source.kind, "manual");
  const vaults = "/api/memory/vaults";
  const { vault } = expect(await f.request("POST", vaults, { mode: "mount", path: f.project }), 200);
  expect(await f.request("POST", vaults + "/remove", { vaultId: vault.id }), 200);
  assert.ok(expect(await f.request("GET", vaults + "/archived"), 200).vaults.some(row => row.id === vault.id));
  expect(await f.request("POST", vaults + "/restore", { vaultId: vault.id }), 200);
  const { id } = expect(await f.request("POST", "/api/sessions", { engine: "codex", project: f.project }), 201);
  const pages = "/api/sessions/" + id + "/panel/pages";
  const page = expect(await f.request("POST", pages, {}), 201);
  expect(await f.request("DELETE", pages + "/" + page.id, { expectedRevision: 0 }), 409);
  expect(await f.request("DELETE", pages + "/" + page.id, { expectedRevision: page.revision }), 200);
  expect(await f.request("GET", pages + "/" + page.id), 404);
});

test("only registered group-member descendants reach the group subscriber", async t => {
  const f = await fixture(t);
  const create = data => f.relay.createSession({ project: f.project, engine: "codex", ...data });
  const group = create({}), lane = create({ parentSessionId: group.id });
  group.groupLanes = { member1: lane.id };
  lane.groupLane = { parentSessionId: group.id, memberId: "member1" };
  const frames = [];
  const off = f.relay.subscribe(group.id, { write(frame) { frames.push(frame); } });
  try {
    const child = create({ parentSessionId: lane.id });
    f.relay.emitSession(child);
    assert.equal(frames.length, 1);
    assert.equal(JSON.parse(frames[0].split("data: ")[1]).session.id, child.id);
    const side = create({ parentSessionId: lane.id, panelSideChatOf: lane.id });
    f.relay.emitSession(side);
    const unrelated = create({});
    unrelated.groupLane = lane.groupLane;
    f.relay.emitSession(create({ parentSessionId: unrelated.id }));
    assert.equal(frames.length, 1);
    assert.throws(() => create({ parentSessionId: lane.id, panelSideChatOf: group.id }), { statusCode: 400 });
  } finally { off(); }
});

test("a full-size Markdown note survives JSON escaping at the HTTP boundary", async t => {
  const f = await fixture(t);
  const content = "\t".repeat(1024 * 1024);
  const note = { vaultId: "local", path: "full.md", expectedRevision: null, content };
  const written = await f.request("POST", "/api/memory/vaults/note", note);
  assert.equal(written.status, 200);
  assert.equal(written.json.note.content.length, content.length);
});

test("SSH files endpoint exposes only the public subsystem diagnosis and allows a fresh retry", async t => {
  const f = await fixture(t);
  const { id } = expect(await f.request("POST", "/api/ssh/connect", { host: "synthetic.invalid" }), 200);
  const files = "/api/ssh/files/list";
  expect(await f.request("POST", files, { sessionId: id }, { origin: null }), 403);
  assert.equal(f.processes.length, 1);
  for (let i = 0; i < 2; i++) {
    const response = await f.request("POST", files, { sessionId: id });
    assert.deepEqual(expect(response, 502), { error: "sftp_subsystem_rejected" });
  }
  assert.equal(f.processes.length, 3);
});

test("a persistence fault still allows an existing SSH process to disconnect", async t => {
  const f = await fixture(t);
  const connection = expect(await f.request("POST", "/api/ssh/connect", { host: "synthetic.invalid" }), 200);
  f.relay.assertPersistenceWritable = () => { throw Object.assign(new Error("fixture is read-only"), { statusCode: 503 }); };
  expect(await f.request("POST", "/api/system-prompts", {}), 503);
  expect(await f.request("POST", "/api/ssh/hosts/save", { alias: "offline", host: "synthetic.invalid" }), 503);
  expect(await f.request("POST", "/api/ssh/hosts/remove", { id: "offline" }), 503);
  expect(await f.request("POST", "/api/ssh/disconnect", { sessionId: connection.id }), 200);
  assert.equal(f.processes[0].closed, true);
});

test("SSH connections are explicit, bindings are session scoped and shutdown waits for the child", async t => {
  const f = await fixture(t);
  const discovery = expect(await f.request("GET", "/api/ssh/discovery"), 200);
  assert.deepEqual(discovery.sessions, []);
  assert.equal(f.processes.length, 0);
  const connection = expect(await f.request("POST", "/api/ssh/connect", { host: "synthetic.invalid" }), 200);
  assert.equal(connection.status, "connected");
  assert.equal(f.processes.length, 1);
  const sessions = [];
  for (let i = 0; i < 2; i++) {
    sessions.push(expect(await f.request("POST", "/api/sessions", { project: f.project, engine: "codex" }), 201).id);
  }
  const [a,b] = sessions.map(id => "/api/sessions/" + id + "/ssh");
  const bound = expect(await f.request("POST", a + "/bind", { expectedBindingId: null, connectionId: connection.id }), 200);
  assert.equal(bound.binding.host, "synthetic.invalid");
  assert.equal(expect(await f.request("GET", b), 200).binding, null);
  expect(await f.request("POST", b + "/unbind", { bindingId: bound.binding.id }), 409);
  assert.deepEqual(expect(await f.request("GET", a), 200).binding, bound.binding);
  expect(await f.request("POST", "/api/ssh/tunnels/open", { sessionId: connection.id, direction: "reverse", listenPort: 9000, targetPort: f.port }), 403);
  assert.equal(f.processes.length, 1);
  await f.stop();
  assert.equal(f.processes[0].closed, true);
});

test("workbench rejects wrong origin, port, site or peer before dispatch", async t => {
  const { request, port } = await fixture(t);
  const path = "/api/system-prompts";
  const foreign = "127.0.0.1:" + (port === 4000 ? 4001 : 4000);
  for (const headers of [{ origin: "http://" + foreign }, { host: foreign, origin: "http://" + foreign }, { "sec-fetch-site": "cross-site" }]) {
    expect(await request("GET", path, undefined, headers), 403);
    expect(await request("POST", path, {}, headers), 403);
  }
  expect(await request("POST", path, {}, { origin: null }), 403);
  const read = await request("GET", path, undefined, { origin: null });
  expect(read, 200);
  assert.equal(read.headers["cache-control"], "no-store");
  assert.equal(read.headers["cross-origin-resource-policy"], "same-origin");
  expect(await request("GET", "/api/sessions/unknown/panel/pages"), 404);
  // The listener itself binds only loopback. Exercise its peer check directly
  // with a documentation address, without opening an external socket.
  await assert.rejects(serveWorkbenchRoute({
    method: "GET", headers: { host: "127.0.0.1:" + port }, socket: { remoteAddress: "192.0.2.1" },
  }, {}, new URL("http://127.0.0.1:" + port + path), {}, {
    port, hostParts: () => ({ port }), isLocalHostname: require("../lib/http").isLocalHostname,
  }), { statusCode: 403 });
});
