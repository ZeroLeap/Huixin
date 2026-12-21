"use strict";

// Synthetic-only acceptance: no app/server prewarm, CLI, credentials or model calls.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { loadState, fileOf } = require("../lib/store");
const { waitUntil } = require("./helpers");
const evidence = [];
process.once("exit", () => fs.writeFileSync(path.resolve(__dirname, "../../..", "verification-http.json"), JSON.stringify({
  note: "Synthetic HTTP acceptance; no CLI, prewarm, credentials or model inference. Tests assert engine factory calls remain zero.",
  recordedAt: new Date().toISOString(), exchanges: evidence,
}, null, 2)));

const scanner = () => ({ peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} });
function request(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ hostname: "127.0.0.1", port, path: route, method,
      headers: payload ? { "content-type": "application/json", "content-length": payload.length } : {} }, res => {
      const chunks = []; res.on("data", c => chunks.push(c)); res.on("error", reject);
      res.on("end", () => { const text = Buffer.concat(chunks).toString(); let json; try { json = JSON.parse(text); } catch (_) {}
        evidence.push({ method, route, request: body, status: res.statusCode, response: json });
        resolve({ status: res.statusCode, json, text }); });
    });
    req.on("error", reject); req.setTimeout(4000, () => req.destroy(new Error("synthetic HTTP timeout"))); req.end(payload);
  });
}
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-spaces-acceptance-"));
  const project = path.join(root, "project"), child = path.join(project, "child"), outside = path.join(root, "project-other");
  for (const dir of [project, child, outside]) fs.mkdirSync(dir, { recursive: true });
  const relays = [], servers = []; let engineCalls = 0;
  const sources = new Map([["source-a", { id: "source-a", revision: 1, api: "openai-completions", models: [{ id: "pi-a", contextWindow: 32768 }] }],
    ["source-b", { id: "source-b", revision: 1, api: "openai-completions", models: [{ id: "pi-a", contextWindow: 32768 }] }]]);
  const start = async () => {
    const relay = createRelay({ dataDir: path.join(root, "data"), noModelCalls: options.noModelCalls !== false,
      resolveEngines: () => [], harnessScanner: scanner(), integrationEnv: {}, skillRoots: [], mcpSources: [],
      nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], dsh: [] }, home: path.join(root, "empty-home") },
      modelSources: { get: id => sources.get(id) || null, listMetadata: () => [...sources.values()], list: async () => [] },
      artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
      createCodex() { engineCalls++; throw Error("NO_REAL_ENGINES"); }, createGrok() { engineCalls++; throw Error("NO_REAL_ENGINES"); },
      createPi() { engineCalls++; throw Error("NO_REAL_ENGINES"); },
    });
    relay.store.state.connections.claude = { id: "claude", name: "Synthetic Claude", protocol: "acp", enabled: true, command: "never-execute" };
    relay.store.state.connections.dsh = { id: "dsh", name: "Synthetic DSH", protocol: "acp", enabled: true, command: "never-execute" };
    relay.store.state.settings.autoCollectArtifacts = false;
    relays.push(relay);
    const server = createAppServer({ relay, publicDir: project, port: 0 });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
    assert.notEqual(server.address().port, 8787);
    return { relay, port: server.address().port, server };
  };
  t.after(async () => {
    for (const server of servers) { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); }
    for (const relay of relays) { relay.jobs.clear(); await relay.close(); }
    assert.equal(engineCalls, 0, "synthetic suite never starts an engine");
    const target = fs.realpathSync(root), base = fs.realpathSync(os.tmpdir());
    assert.equal(path.dirname(target), base); assert.match(path.basename(target), /^mh-spaces-acceptance-/);
    fs.rmSync(target, { recursive: true, force: true });
  });
  return { ...(await start()), root, project, child, outside, start, sources };
}
const spaceBody = h => ({ name: "测试团队", folders: [h.project] });
const member = (extra = {}) => ({ id: "m_lead01", name: "统筹", role: "统筹", engine: "codex", model: null, effort: null,
  executionMode: "read-only", brief: "先拆任务再动手", botId: null, color: "#5e5ce6", shape: "circle", ...extra });
async function createSpace(h, extra = {}) {
  const res = await request(h.port, "POST", "/api/spaces", { ...spaceBody(h), ...extra });
  assert.equal(res.status, 201, res.text); return res.json.space;
}
const bad = (fn, pattern) => assert.throws(fn, e => e.statusCode === 400 && (!pattern || pattern.test(e.message)));
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };

test("spaces HTTP CRUD, capability, CAS, sorting, settings isolation and restart persist", async t => {
  const h = await fixture(t);
  const initial = await request(h.port, "GET", "/api/spaces"); assert.equal(initial.status, 200); assert.deepEqual(initial.json, { spaces: [] });
  const caps = (await request(h.port, "GET", "/api/capabilities")).json;
  assert.deepEqual(caps.spaces, { supported: true, version: 1, enforced: ["folders", "allowedModels"] });
  const first = await createSpace(h, { folders: [h.project, h.project + path.sep], color: "#ABCDEF" });
  assert.match(first.id, /^sp_/); assert.equal(first.revision, 1); assert.equal(first.color, "#abcdef");
  assert.equal(first.mode, "relay"); assert.equal(first.primaryFolder, h.project); assert.deepEqual(first.folders, [h.project]);
  const second = await createSpace(h, { name: "第二组" }); assert.equal(second.color, "#5e5ce6");
  let res = await request(h.port, "PATCH", `/api/spaces/${first.id}`, { color: "#ff9500", expectedRevision: 1 });
  assert.equal(res.status, 200, res.text); assert.equal(res.json.space.revision, 2);
  res = await request(h.port, "PATCH", `/api/spaces/${first.id}`, { name: "不该保存", expectedRevision: 1 });
  assert.equal(res.status, 409); assert.equal(res.json.error, "space_revision_changed");
  assert.equal((await request(h.port, "GET", "/api/spaces")).json.spaces.find(x => x.id === first.id).name, "测试团队");
  assert.equal((await request(h.port, "POST", "/api/spaces/reorder", { ids: [first.id] })).status, 400);
  res = await request(h.port, "POST", "/api/spaces/reorder", { ids: [second.id, first.id] }); assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.spaces.map(x => x.id), [second.id, first.id]);
  res = await request(h.port, "PATCH", "/api/settings", { theme: "dark", spaces: [] }); assert.equal(res.status, 200); assert.equal(h.relay.store.state.settings.spaces, undefined);
  const before = (await request(h.port, "GET", "/api/spaces")).json;
  h.relay.saveNow(); await h.relay.close();
  const restarted = await h.start(); assert.deepEqual((await request(restarted.port, "GET", "/api/spaces")).json, before);
});

test("space HTTP field validation rejects malformed records with localized field errors", async t => {
  const h = await fixture(t);
  const cases = [
    [{ name: "" }, /name/], [{ name: "字".repeat(25) }, /name/], [{ color: "red" }, /color/],
    [{ folders: [] }, /folders/], [{ folders: Array(17).fill(h.project) }, /folders/], [{ folders: ["relative"] }, /folders/],
    [{ folders: [path.join(h.root, "missing")] }, /folders/], [{ primaryFolder: h.outside }, /primaryFolder/],
    [{ allowedModels: [{ engine: "unknown", model: null }] }, /allowedModels/],
    [{ allowedModels: [{ engine: "pi", model: null }] }, /allowedModels/],
    [{ allowedModels: [{ engine: "pi", model: "pi-a" }] }, /allowedModels/],
    [{ allowedModels: [{ engine: "pi", model: "pi-a", sourceConnectionId: "source-a", sourceConnectionRevision: 2 }] }, /allowedModels/],
    [{ allowedModels: [{ engine: "codex", model: null, sourceConnectionId: "source-a" }] }, /allowedModels/],
    [{ allowedModels: [{ engine: "dsh", model: null }] }, /allowedModels/],
    [{ members: Array.from({ length: 13 }, (_, i) => member({ id: `m_member${i}` })) }, /members/],
    [{ members: [member({ executionMode: "native" })] }, /members/], [{ members: [member({ engine: "dsh" })] }, /members/],
    [{ allowedModels: [{ engine: "codex", model: "m-a" }], members: [member({ model: "m-b" })] }, /members/],
    [{ members: [member({ botId: "bot_unknown" })] }, /members/], [{ members: [member({ shape: "star" })] }, /members/],
    [{ members: [member({ color: "red" })] }, /members/], [{ mode: "lead" }, /leadMemberId/],
    [{ members: [member()], leadMemberId: "m_absent" }, /leadMemberId/], [{ relayTeamId: "missing-team" }, /relayTeamId/],
  ];
  for (const [patch, field] of cases) {
    const res = await request(h.port, "POST", "/api/spaces", { ...spaceBody(h), ...patch });
    assert.equal(res.status, 400, JSON.stringify({ patch, response: res })); assert.match(res.json.error, field);
    assert.match(res.json.error, /[\u4e00-\u9fff]/);
  }
  for (const body of [null, [], "text", 1]) assert.equal((await request(h.port, "POST", "/api/spaces", body)).status, 400);
});

test("member identifiers, literal secret-like role text and Pi allowlist bindings survive persistence", async t => {
  const h = await fixture(t);
  const sp = await createSpace(h, { mode: "lead", leadMemberId: "m_lead01", members: [member(), member({ id: "bad" }), member(), member({ id: "m_other01", brief: "SECRET_KEY api_key 普通说明" })],
    allowedModels: [{ engine: "codex", model: null }, { engine: "codex", model: null }, { engine: "pi", model: "pi-a", sourceConnectionId: "source-a", sourceConnectionRevision: 1 }] });
  assert.equal(sp.members[0].id, "m_lead01"); assert.equal(sp.leadMemberId, "m_lead01");
  assert.equal(new Set(sp.members.map(m => m.id)).size, 4); sp.members.forEach(m => assert.match(m.id, /^m_[a-z0-9]{6,24}$/));
  assert.equal(sp.allowedModels.length, 2); assert.equal(sp.members[3].brief, "SECRET_KEY api_key 普通说明");
  const res = await request(h.port, "PATCH", `/api/spaces/${sp.id}`, { members: sp.members.slice(1) }); assert.equal(res.status, 400);
  h.relay.saveNow(); const loaded = loadState(path.join(h.root, "data")); assert.deepEqual(loaded.spaces[sp.id].members, sp.members);
});

test("session ownership HTTP lists, detail, SSE, project boundary, patch and delete detach", async t => {
  const h = await fixture(t), sp = await createSpace(h, { members: [member()] });
  let res = await request(h.port, "POST", "/api/sessions", { engine: "codex", project: h.child, spaceId: sp.id, memberId: "m_lead01" });
  assert.equal(res.status, 201, res.text); const session = res.json; assert.equal(session.spaceId, sp.id); assert.equal(session.memberId, "m_lead01");
  const inheritedProject = await request(h.port, "POST", "/api/sessions", { engine: "codex", spaceId: sp.id });
  assert.equal(inheritedProject.status, 201, inheritedProject.text); assert.equal(inheritedProject.json.project, h.project);
  const listed = (await request(h.port, "GET", "/api/sessions")).json;
  assert.equal((Array.isArray(listed) ? listed : listed.sessions).find(x => x.id === session.id).spaceId, sp.id);
  assert.equal((await request(h.port, "GET", `/api/sessions/${session.id}`)).json.memberId, "m_lead01");
  const event = await new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${h.port}/api/sessions/${session.id}/events`, res => {
      let text = ""; res.on("data", chunk => { text += chunk; if (text.includes("\n\n")) { resolve(text); req.destroy(); } });
    }); req.on("error", e => { if (e.code !== "ECONNRESET") reject(e); }); req.setTimeout(3000, () => req.destroy(Error("SSE timeout")));
  }); assert.match(event, /event: session/); assert.ok(event.includes(`"spaceId":"${sp.id}"`)); assert.match(event, /"memberId":"m_lead01"/);
  evidence.push({ method: "GET", route: `/api/sessions/${session.id}/events`, firstEvent: event });
  for (const patch of [{ project: h.outside }, { memberId: "m_nobody1" }, { executionMode: "native" }, { engine: "dsh" }]) {
    const invalid = await request(h.port, "POST", "/api/sessions", { engine: "codex", project: h.project, spaceId: sp.id, ...patch }); assert.equal(invalid.status, 400, invalid.text);
  }
  assert.equal((await request(h.port, "POST", "/api/sessions", { engine: "codex", project: h.project, memberId: "m_lead01" })).status, 400);
  h.relay.getSession(session.id).groupParentMemberId = "m_lead01";
  assert.equal((await request(h.port, "PATCH", `/api/sessions/${session.id}`, { spaceId: null })).status, 200);
  assert.equal(h.relay.getSession(session.id).groupParentMemberId, undefined);
  assert.equal(h.relay.getSession(session.id).memberId, null);
  assert.equal((await request(h.port, "PATCH", `/api/sessions/${session.id}`, { spaceId: sp.id, memberId: "m_lead01" })).status, 200);
  assert.equal((await request(h.port, "PATCH", `/api/sessions/${session.id}`, { executionMode: "full" })).status, 200);
  h.relay.getSession(session.id).groupParentMemberId = "m_lead01";
  res = await request(h.port, "DELETE", `/api/spaces/${sp.id}`); assert.equal(res.status, 200, res.text); assert.equal(res.json.detachedSessions, 2);
  assert.equal(h.relay.getSession(session.id).groupParentMemberId, undefined);
  for (const id of [session.id, inheritedProject.json.id]) { assert.equal(h.relay.getSession(id).spaceId, null); assert.equal(h.relay.getSession(id).memberId, null); }
});

test("legacy migration defaults ownership and skips corrupt space records without losing sessions", async t => {
  const h = await fixture(t), sp = await createSpace(h);
  const own = h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id });
  const legacy = h.relay.createSession({ project: h.project, engine: "codex" }); h.relay.saveNow();
  const stateFile = fileOf(path.join(h.root, "data")), raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  delete raw.sessions[legacy.id].spaceId; delete raw.sessions[legacy.id].memberId;
  raw.sessions[own.id].spaceId = "sp_missing"; raw.sessions[own.id].memberId = "m_lead01"; raw.spaces.sp_broken = { id: "sp_broken", name: "bad", folders: [] };
  fs.writeFileSync(stateFile, JSON.stringify(raw)); const loaded = loadState(path.join(h.root, "data"));
  assert.ok(loaded.spaces[sp.id]); assert.equal(loaded.spaces.sp_broken, undefined);
  assert.equal(loaded.sessions[legacy.id].spaceId, null); assert.equal(loaded.sessions[legacy.id].memberId, null);
  assert.equal(loaded.sessions[own.id].spaceId, null); assert.equal(loaded.sessions[own.id].memberId, null);
});

test("final model/default/mode and source allowlists gate scheduler and direct send before engines", async t => {
  const h = await fixture(t, { noModelCalls: false }), sp = await createSpace(h, { allowedModels: [{ engine: "codex", model: "m-a" }] });
  const session = h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id }); session.busy = true;
  const enqueue = extra => h.relay.enqueueTask({ sessionId: session.id, text: "synthetic", ...extra });
  const accepted = enqueue({ model: "m-a" }); assert.equal(accepted.input.model, "m-a");
  const def = enqueue({ model: null }); assert.equal(def.input.modelSource, "engine-default");
  bad(() => enqueue({ model: "m-b" }), /该模型不在团队空间允许的范围内/);
  bad(() => enqueue({ engine: "claude", model: null }), /该模型不在团队空间允许的范围内/);
  bad(() => enqueue({ engine: "dsh" }), /该引擎没有执行限制保障/);
  const fullTask = enqueue({ model: "m-a", executionMode: "full" });
  assert.equal(fullTask.input.executionMode, "full");
  await h.relay.cancelTask(fullTask.id);
  h.relay.store.state.settings.agentDefaults.codex = { model: "outside" };
  bad(() => enqueue({}), /该模型不在团队空间允许的范围内/);
  h.relay.store.state.settings.agentDefaults = { codex: { executionMode: "full" } };
  // Existing session retains its bound executionMode (project) over later agentDefaults changes.
  const keptSessionMode = enqueue({ model: "m-a" });
  assert.equal(keptSessionMode.input.executionMode, "project");
  await h.relay.cancelTask(keptSessionMode.id);
  // A fresh session created under agentDefaults.codex.executionMode=full inherits full.
  const freshFullSession = h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id }); freshFullSession.busy = true;
  const agentDefaultFull = h.relay.enqueueTask({ sessionId: freshFullSession.id, text: "synthetic", model: "m-a" });
  assert.equal(agentDefaultFull.input.executionMode, "full");
  await h.relay.cancelTask(agentDefaultFull.id);
  freshFullSession.busy = false;
  h.relay.store.state.settings.agentDefaults = {};
  bad(() => h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id, executionMode: "native" }), /executionMode 必须是 read-only、project 或 full/);
  await h.relay.cancelTask(accepted.id); await h.relay.cancelTask(def.id);
  session.busy = false; h.relay.store.state.settings.executionMode = "read-only";
  await assert.rejects(h.relay.send(session.id, "synthetic", { model: "m-b" }), /该模型不在团队空间允许的范围内/);
  await assert.rejects(h.relay.send(session.id, "synthetic", { engine: "dsh" }), /该引擎没有执行限制保障/);
  await assert.rejects(h.relay.send(session.id, "synthetic", { model: "m-a", executionMode: "native" }), /native 原生策略仅适用于 DSH/);
  const pi = await createSpace(h, { allowedModels: [{ engine: "pi", model: "pi-a", sourceConnectionId: "source-a", sourceConnectionRevision: 1 }] });
  const ps = h.relay.createSession({ engine: "pi", project: h.project, spaceId: pi.id, model: "pi-a", sourceConnectionId: "source-a", sourceConnectionRevision: 1 }); ps.busy = true;
  bad(() => h.relay.enqueueTask({ sessionId: ps.id, text: "synthetic", engine: "pi", model: "pi-a", sourceConnectionId: "source-b", sourceConnectionRevision: 1 }), /该模型不在团队空间允许的范围内/);
});

test("queue dispatch revalidates changed folders or models without invoking send", async t => {
  for (const kind of ["folders", "models"]) {
    const h = await fixture(t, { noModelCalls: false }), sp = await createSpace(h, { allowedModels: [{ engine: "codex", model: "m-a" }] });
    const session = h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id }); session.busy = true;
    let sendCalls = 0; h.relay.send = async () => { sendCalls++; throw Error("SHOULD_NOT_SEND"); };
    const task = h.relay.enqueueTask({ sessionId: session.id, text: "synthetic", model: "m-a" });
    await flush(); assert.equal(h.relay.getTask(task.id).status, "queued");
    const patch = kind === "folders" ? { folders: [h.outside], primaryFolder: h.outside } : { allowedModels: [{ engine: "codex", model: "m-b" }] };
    assert.equal((await request(h.port, "PATCH", `/api/spaces/${sp.id}`, patch)).status, 200);
    session.busy = false; h.relay.emitSession(session);
    await waitUntil(() => h.relay.getTask(task.id).status === "failed", 3000);
    assert.equal(sendCalls, 0); assert.match(h.relay.getTask(task.id).error, kind === "folders" ? /该文件夹不在团队空间的工作范围内/ : /该模型不在团队空间允许的范围内/);
  }
});

test("lead selection freezes member settings and prepends brief once while workflows inherit ownership", async t => {
  const h = await fixture(t, { noModelCalls: false }), sp = await createSpace(h, { mode: "lead", members: [member({ model: "m-a" })], leadMemberId: "m_lead01", allowedModels: [{ engine: "codex", model: "m-a" }] });
  const session = h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id });
  const calls = []; h.relay.send = async (id, text, extra) => { calls.push({ id, text, extra }); const live = h.relay.getSession(id);
    live.messages.push({ id: `m-${extra.taskId}`, role: "agent", taskId: extra.taskId, status: "completed", text: "synthetic completed" }); return live; };
  const task = h.relay.enqueueTask({ sessionId: session.id, text: "具体任务", engine: "claude", model: "ignored" });
  assert.equal(task.memberId || task.input.memberId, "m_lead01"); assert.equal(task.input.engine, "codex"); assert.equal(task.input.model, "m-a");
  assert.equal(task.input.text, "先拆任务再动手\n\n具体任务"); await waitUntil(() => h.relay.getTask(task.id).status === "completed");
  assert.equal(calls[0].text, "先拆任务再动手\n\n具体任务");
  const before = Object.keys(h.relay.store.state.workflows).length;
  bad(() => h.relay.createWorkflow({ sessionId: session.id, steps: [{ engine: "codex", text: "first", model: "m-a" }, { engine: "codex", text: "second", model: "m-b" }] }), /[第步].*2|2.*步/);
  assert.equal(Object.keys(h.relay.store.state.workflows).length, before);
  // Use relay mode for an ordinary explicit workflow: lead behavior must not override step engines/models.
  assert.equal((await request(h.port, "PATCH", `/api/spaces/${sp.id}`, { mode: "relay" })).status, 200);
  h.relay.store.state.settings.teams = [{ id: "restricted-team", name: "template", steps: [{ engine: "codex", model: "m-b", instruction: "inspect" }] }];
  bad(() => h.relay.createWorkflow({ sessionId: session.id, teamId: "restricted-team", goal: "synthetic" }), /该模型不在团队空间允许的范围内/);
  const wf = h.relay.createWorkflow({ sessionId: session.id, autoStart: true, steps: [
    { engine: "codex", text: "first", model: "m-a", group: "parallel", executionMode: "read-only" },
    { engine: "codex", text: "second", model: "m-a", group: "parallel", executionMode: "read-only" },
  ] });
  await waitUntil(() => h.relay.getWorkflow(wf.id).status === "completed", 3000);
  for (const step of h.relay.getWorkflow(wf.id).steps) assert.equal(h.relay.getSession(step.sessionId).spaceId, sp.id);
});

test("usage space/session filters intersect, bySpace preserves unknown tokens, no-model routes stay disabled", async t => {
  const h = await fixture(t), a = await createSpace(h, { name: "A" }), b = await createSpace(h, { name: "B" });
  const personal = h.relay.createSession({ project: h.project, engine: "codex" });
  const sa = h.relay.createSession({ project: h.project, engine: "codex", spaceId: a.id });
  const sb = h.relay.createSession({ project: h.project, engine: "codex", spaceId: b.id });
  const child = h.relay.createSession({ project: h.project, engine: "codex", spaceId: a.id, parentSessionId: sa.id });
  const add = (s, n, usage) => s.messages.push({ id: `synthetic-${n}`, role: "agent", engine: "codex", status: "completed", text: "synthetic", createdAt: "2026-10-31T00:00:00Z", ...(usage ? { usage } : {}) });
  add(personal, 1, { inputTokens: 10, outputTokens: 2, totalTokens: 12 }); add(sa, 2, { inputTokens: 20, outputTokens: 3, totalTokens: 23 });
  add(sb, 3, { inputTokens: 30, outputTokens: 4, totalTokens: 34 }); add(child, 4, null);
  const get = async q => { const res = await request(h.port, "GET", `/api/usage${q}`); assert.equal(res.status, 200, res.text); return res.json; };
  const all = await get(""); assert.equal(all.bySpace.length, 3); assert.equal(all.totals.totalTokens, 69); assert.equal(all.totals.unknownTurns, 1);
  const ua = await get(`?spaceId=${a.id}`); assert.equal(ua.totals.totalTokens, 23); assert.equal(ua.totals.unknownTurns, 1);
  const up = await get("?spaceId=personal"); assert.equal(up.totals.totalTokens, 12);
  assert.equal((await get(`?spaceId=${b.id}&sessionId=${sa.id}`)).totals.totalTokens, null);
  assert.equal((await get(`?spaceId=${a.id}&sessionId=${sa.id}`)).totals.unknownTurns, 1);
  assert.equal((await request(h.port, "GET", "/api/usage?spaceId=sp_missing")).status, 400);
  const empty = await createSpace(h, { name: "empty" }); const ue = await get(`?spaceId=${empty.id}`); assert.equal(ue.totals.recordedTurns, 0); assert.equal(ue.totals.totalTokens, null);
  assert.equal((await request(h.port, "POST", `/api/sessions/${sa.id}/tasks`, { text: "synthetic", model: "outside" })).status, 403);
});

test("personal sessions retain full and native dsh modes", async t => {
  const h = await fixture(t);
  const full = h.relay.createSession({ project: h.project, engine: "codex", executionMode: "full" }); assert.equal(full.executionMode, "full"); assert.equal(full.spaceId, null);
  const dsh = h.relay.createSession({ project: h.project, engine: "dsh", executionMode: "native" }); assert.equal(dsh.executionMode, "native"); assert.equal(dsh.spaceId, null);
});

test("message HTTP sync and async routes reject invalid member overrides instead of dropping them", async t => {
  const h = await fixture(t, { noModelCalls: false }), sp = await createSpace(h, { members: [member()] });
  const session = h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id });
  for (const extra of [{}, { async: true }]) {
    const res = await request(h.port, "POST", `/api/sessions/${session.id}/messages`, { text: "synthetic", memberId: "m_nobody1", ...extra });
    assert.equal(res.status, 400, res.text); assert.match(res.json.error, /该成员不属于这个团队空间/);
  }
  assert.equal(Object.keys(h.relay.store.state.tasks).length, 0);
});

test("empty allowlist accepts known restricted engine; busy ownership edits and stale Pi versions reject", async t => {
  const h = await fixture(t, { noModelCalls: false }), sp = await createSpace(h), other = await createSpace(h, { name: "other" });
  const session = h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id }); session.busy = true;
  const task = h.relay.enqueueTask({ sessionId: session.id, text: "synthetic", engine: "claude", model: "anything" }); assert.equal(task.input.engine, "claude");
  assert.throws(() => h.relay.patchSession(session.id, { spaceId: other.id }), e => e.statusCode === 409);
  assert.equal(session.spaceId, sp.id); await h.relay.cancelTask(task.id);
  const pi = await createSpace(h, { allowedModels: [{ engine: "pi", model: "pi-a", sourceConnectionId: "source-a", sourceConnectionRevision: 1 }] });
  const ps = h.relay.createSession({ engine: "pi", project: h.project, spaceId: pi.id, model: "pi-a", sourceConnectionId: "source-a", sourceConnectionRevision: 1 }); ps.busy = true;
  const stale = () => h.relay.enqueueTask({ sessionId: ps.id, text: "synthetic", engine: "pi", model: "pi-a", sourceConnectionId: "source-a", sourceConnectionRevision: 2 });
  assert.throws(stale, e => e.statusCode === 400 && /该模型不在团队空间允许的范围内/.test(e.message));
});

test("workflow final defaults and edited or inserted steps cannot bypass space models", async t => {
  const h = await fixture(t), sp = await createSpace(h, { allowedModels: [{ engine: "codex", model: "m-a" }] });
  const session = h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id });
  h.relay.store.state.settings.agentDefaults.codex = { model: "m-b" };
  bad(() => h.relay.createWorkflow({ sessionId: session.id, steps: [{ engine: "codex", text: "synthetic" }] }), /该模型不在团队空间允许的范围内/);
  assert.equal(Object.keys(h.relay.store.state.workflows).length, 0);
  h.relay.store.state.settings.agentDefaults = {};
  const wf = h.relay.createWorkflow({ sessionId: session.id, steps: [{ engine: "codex", model: "m-a", text: "synthetic" }] });
  bad(() => h.relay.patchWorkflowStep(wf.id, 0, { model: "m-b" }), /该模型不在团队空间允许的范围内/);
  bad(() => h.relay.insertWorkflowStep(wf.id, { step: { engine: "codex", model: "m-b", text: "synthetic" } }), /该模型不在团队空间允许的范围内/);
  assert.equal(h.relay.getWorkflow(wf.id).steps.length, 1); assert.equal(h.relay.getWorkflow(wf.id).steps[0].model, "m-a");
});

test("queued removed member fails before send; busy personal move preserves its existing binding", async t => {
  const h = await fixture(t, { noModelCalls: false }), sp = await createSpace(h, { members: [member()] });
  const session = h.relay.createSession({ project: h.project, engine: "codex", spaceId: sp.id, memberId: "m_lead01" }); session.busy = true;
  let sends = 0; h.relay.send = async () => { sends++; throw Error("SHOULD_NOT_SEND"); };
  const task = h.relay.enqueueTask({ sessionId: session.id, text: "synthetic" }); await flush();
  assert.equal((await request(h.port, "PATCH", `/api/spaces/${sp.id}`, { members: [] })).status, 200);
  session.busy = false; h.relay.emitSession(session);
  await waitUntil(() => h.relay.getTask(task.id).status === "failed"); assert.equal(sends, 0); assert.match(h.relay.getTask(task.id).error, /该成员不属于这个团队空间/);
  const personal = h.relay.createSession({ project: h.project, engine: "codex", executionMode: "full" }); personal.busy = true;
  assert.throws(() => h.relay.patchSession(personal.id, { spaceId: sp.id, executionMode: "read-only" }), e => e.statusCode === 409);
  assert.equal(personal.spaceId, null); assert.equal(personal.executionMode, "full");
});

test("filesystem junction escape is rejected despite lexical cwd inside an allowed folder", async t => {
  const h = await fixture(t), sp = await createSpace(h), link = path.join(h.project, "escape");
  // Windows junctions need no developer-mode symlink privilege; both targets are synthetic temp dirs.
  fs.symlinkSync(h.outside, link, process.platform === "win32" ? "junction" : "dir");
  bad(() => h.relay.createSession({ engine: "codex", project: link, spaceId: sp.id }), /该文件夹不在团队空间的工作范围内/);
});

test("workflow resume rejects an existing child after its parent moved out of the space", async t => {
  const h = await fixture(t, { noModelCalls: false }), sp = await createSpace(h);
  const parent = h.relay.createSession({ engine: "codex", project: h.project, spaceId: sp.id });
  const child = h.relay.createSession({ engine: "codex", project: h.project, spaceId: sp.id, parentSessionId: parent.id });
  const wf = h.relay.createWorkflow({ sessionId: parent.id, steps: [
    { engine: "codex", text: "one", group: "p", executionMode: "read-only" },
    { engine: "codex", text: "two", group: "p", executionMode: "read-only" },
  ] });
  const stored = h.relay.store.state.workflows[wf.id]; stored.status = "paused"; stored.steps[0].sessionId = child.id; stored.steps[0].status = "failed";
  h.relay.patchSession(parent.id, { spaceId: null });
  bad(() => h.relay.resumeWorkflow(wf.id), /工作流子会话的团队空间已变化/);
  assert.equal(Object.keys(h.relay.store.state.tasks).length, 0);
});

test("lead structured command freezes brief separately without corrupting its user text or idempotency", async t => {
  const h = await fixture(t, { noModelCalls: false }), sp = await createSpace(h, { mode: "lead", members: [member()], leadMemberId: "m_lead01" });
  const session = h.relay.createSession({ engine: "codex", project: h.project, spaceId: sp.id }); session.busy = true;
  const body = { sessionId: session.id, text: "/team-new 合成任务", command: { type: "team-proposal", goal: "合成任务" }, clientRequestId: "structured-lead" };
  const task = h.relay.enqueueTask(body); assert.equal(task.input.text, body.text); assert.deepEqual(task.input.command, body.command);
  assert.equal(task.input.spaceBrief, "先拆任务再动手"); assert.equal(task.memberId || task.input.memberId, "m_lead01");
  assert.equal(h.relay.enqueueTask(body).id, task.id); assert.equal(Object.keys(h.relay.store.state.tasks).length, 1);
  const calls = []; h.relay.send = async (id, text, extra) => { calls.push({ text, extra }); const live = h.relay.getSession(id);
    live.messages.push({ id: `m-${extra.taskId}`, role: "agent", taskId: extra.taskId, status: "completed", text: "synthetic" }); return live; };
  session.busy = false; h.relay.emitSession(session); await waitUntil(() => h.relay.getTask(task.id).status === "completed");
  assert.equal(calls.length, 1); assert.equal(calls[0].text, body.text); assert.equal(calls[0].extra.spaceBrief, "先拆任务再动手");
});

test("selecting a Pi member clears native account binding and freezes its exact source", async t => {
  const h = await fixture(t, { noModelCalls: false }), sp = await createSpace(h, { members: [member({ engine: "pi", model: "pi-a", sourceConnectionId: "source-a", sourceConnectionRevision: 1 })],
    allowedModels: [{ engine: "pi", model: "pi-a", sourceConnectionId: "source-a", sourceConnectionRevision: 1 }] });
  const session = h.relay.createSession({ engine: "codex", project: h.project, spaceId: sp.id }); session.busy = true;
  const task = h.relay.enqueueTask({ sessionId: session.id, text: "synthetic", memberId: "m_lead01", accountConnectionId: "local-native" });
  assert.equal(task.input.engine, "pi"); assert.equal(task.input.accountConnectionId, null); assert.equal(task.input.sourceConnectionId, "source-a"); assert.equal(task.input.sourceConnectionRevision, 1);
});
