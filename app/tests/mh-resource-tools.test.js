"use strict";

const test = require("node:test"), assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { createSessionResourceTools, resourceCatalogHint } = require("../lib/mh-resource-tools");
const { createResourceTools } = require("../../probes/adapters/pi-resource-tools");
const { ContextEvidenceProxy, runContextEvidenceStdio } = require("../lib/context-evidence-mcp");
const { createContextEvidenceHost } = require("../lib/context-evidence-host");

function fixture(t) {
  const session = { id: "s", executionMode: "project", project: "/synthetic-a", messages: [{ id: "reply", role: "agent" }] };
  const job = { protocol: "pi-sdk", engine: "pi", agentMsgId: "reply", executionMode: "project", adapter: {}, nativeId: "test", turnId: "t", pendingApprovals: new Map() };
  const data = [{ kind: "prompts", name: "编写说明", content: "Use fixtures.", revision: "v1", path: "/hidden/storage" }];
  const relay = { saveSoon() {}, getJob: () => job, getSession: () => session, runtimes: new Map([["s", { project: session.project, adapter: job.adapter }]]),
    listProjects: () => ({ projects: [{ id: "a", path: session.project }, { id: "b", path: "/synthetic-b" }] }),
    getCapabilityCatalog: () => ({ status: "ready", skills: [{ name: "opaque-id", displayName: "review", available: true }] }),
    loadImportedSkill: () => ({ found: true, skillContext: "Instruction" }),
    listMhResources: query => { assert.deepEqual(query, { projectId: "a", scope: "project" }); return { items: data }; },
    readMhResource: query => { assert.equal(query.projectId, "a"); return { item: data[0] }; },
    writeMhResource: query => {
      assert.equal(query.scope, "project"); assert.equal(query.projectId, "a"); assert.equal(query.expectedRevision, null);
      if (data.some(item => item.name === query.name)) throw Object.assign(Error("already exists"), { statusCode: 409 });
      const item = { ...query, revision: "v2" }; data.push(item); return { item };
    } };
  const host = createContextEvidenceHost({ getSession: () => session, readEvidence() {}, resourceToolsForSession: owner => createSessionResourceTools(relay, owner) });
  t.after(() => host.close());
  const handle = host.forSession("s");
  job.contextEvidenceHandle = handle; job.contextEvidenceConfigured = true;
  return { handle, relay, session, job, data, call: handle.resourceTools.call };
}
const create = { scope: "project", kind: "agents", name: "前端验收员", content: "# 验收\n运行界面测试" };

test("Pi shares the host list, paged resource content and bound skill token; paths and MCP configuration remain private", async t => {
  const f = fixture(t), tools = Object.fromEntries(createResourceTools(f.handle.resourceTools).map(tool => [tool.name, tool]));
  const page = (await tools.mh_list_resources.execute("list", { scope: "project" })).details;
  assert.deepEqual(page.items, [{ kind: "prompts", name: "编写说明" }]);
  const read = (await tools.mh_read_resource.execute("read", { ...page.items[0], scope: "project", offset: 4 })).details;
  assert.equal(read.content, "fixtures."); assert.ok(!Object.hasOwn(read, "path"));
  assert.equal((await f.call("mh_read_catalog_skill", { id: "opaque-id" })).content, "Instruction");
  await f.call("mh_read_catalog_skill", { id: "opaque-id" });
  assert.deepEqual(f.session.messages[0].usedSkillNames, ["opaque-id"]);
  assert.match(resourceCatalogHint(f.relay, f.session, f.job), /opaque-id/);
  f.job.contextEvidenceConfigured = false; assert.equal(resourceCatalogHint(f.relay, f.session, f.job), "");
  for (const args of [{ scope: "project", projectId: "b" }, { scope: "project", path: "/other" }]) await assert.rejects(f.call("mh_list_resources", args), { statusCode: 400 });
  await assert.rejects(f.call("mh_read_resource", { scope: "user", kind: "mcp", name: "private-config" }), { statusCode: 400 });
  await assert.rejects(f.call("mh_read_catalog_skill", { id: "/outside" }), { statusCode: 404 });
});

test("a cold catalogue prepares only on model discovery and pages beyond the suggested resources", async t => {
  const f = fixture(t);
  const skills = Array.from({ length: 48 }, (_, n) => ({ name: "skill-" + n, available: n > 0, reason: n === 0 ? "缺少依赖" : null }));
  let preparations = 0;
  f.relay.getCapabilityCatalog = () => ({ status: "cold", skills: [] });
  f.relay.prepareCapabilityCatalog = async scope => {
    assert.deepEqual(scope, { engine: "pi", sessionId: "s", project: "/synthetic-a" }); preparations++;
    return { status: "ready", revision: "r", skills };
  };
  assert.equal(resourceCatalogHint(f.relay, f.session, f.job), ""); assert.equal(preparations, 0);
  const first = await f.call("mh_list_catalog", { type: "skills" });
  assert.equal(first.nextOffset, 32); assert.equal(first.items[0].available, false); assert.equal(first.items[0].reason, "缺少依赖");
  const next = await f.call("mh_list_catalog", { type: "skills", offset: first.nextOffset });
  assert.equal(next.items[0].id, "skill-32"); assert.equal(next.nextOffset, null);
});

test("project writes require exactly one approval, preserve collisions and cannot change the global library", async t => {
  const f = fixture(t); let approved = false, count = 0;
  f.relay._waitApproval = (_id, _engine, req) => {
    count++; assert.deepEqual(req.decisions, ["allow_once", "reject"]); assert.match(req.params.reason, /运行界面测试/);
    return approved ? "allow_once" : "reject";
  };
  await assert.rejects(f.call("mh_create_resource", create), { statusCode: 403 }); assert.equal(f.data.length, 1);
  approved = true; assert.equal((await f.call("mh_create_resource", create)).created, true);
  await assert.rejects(f.call("mh_create_resource", create), { statusCode: 409 });
  await assert.rejects(f.call("mh_create_resource", { ...create, scope: "user" }), { statusCode: 403 });
  f.session.executionMode = "read-only"; await assert.rejects(f.call("mh_create_resource", create), { statusCode: 403 });
  assert.equal(count, 3); assert.equal(f.data.length, 2);
});

test("relationship changes during approval and released runtimes cannot modify the library", async t => {
  const f = fixture(t);
  f.relay._waitApproval = () => { f.session.permissionRevision = 1; return "accept"; };
  await assert.rejects(f.call("mh_create_resource", create), { statusCode: 409 });
  f.relay.runtimes.clear();
  await assert.rejects(f.call("mh_create_resource", create), { statusCode: 409 }); assert.equal(f.data.length, 1);
});

test("full access can create a requested global resource using its existing permission grant", async t => {
  const f = fixture(t);
  f.job.executionMode = f.session.executionMode = "full";
  f.relay.writeMhResource = args => {
    assert.equal(args.scope, "user"); assert.equal(args.projectId, undefined); assert.equal(args.expectedRevision, null);
    return { item: { ...args, revision: "created" } };
  };
  f.relay._waitApproval = () => assert.fail("redundant full-access approval");
  assert.equal((await f.call("mh_create_resource", { ...create, scope: "user" })).revision, "created");
});

test("MCP transport advertises and executes the bound library tools and revokes the capability on close", async t => {
  const f = fixture(t), desc = (await f.handle.integration()).codex;
  const proxy = new ContextEvidenceProxy({ url: desc.env.MH_CONTEXT_EVIDENCE_BRIDGE_URL, token: desc.env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN });
  const input = new PassThrough(), output = new PassThrough(); let received = "";
  output.on("data", chunk => { received += chunk; });
  const server = runContextEvidenceStdio({ input, output, client: proxy });
  async function rpc(id, method, params) {
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); await server.drained();
    return JSON.parse(received.trim().split("\n").at(-1)).result;
  }
  await rpc(1, "initialize", {}); assert.ok((await rpc(2, "tools/list", {})).tools.some(item => item.name === "mh_create_resource"));
  const result = await rpc(3, "tools/call", { name: "mh_list_resources", arguments: { scope: "project" } });
  assert.equal(result.isError, false); assert.equal(result.structuredContent.items[0].name, "编写说明");
  await server.close(); await f.handle.close();
  assert.throws(() => f.call("mh_list_resources", { scope: "project" }), { statusCode: 410 });
});
