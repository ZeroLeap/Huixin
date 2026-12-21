"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");

test("Grok reads confirmed MCP names from the bound session without starting a turn", async () => {
  const adapter = new GrokAcpAdapter({});
  adapter.sessionId = "synthetic-thread";
  const query = () => adapter.readSessionMcpCatalog(adapter.sessionId, "grok");
  let calls = 0, resolved = true;
  const descriptor = { name:"notes", env:[{name:"TOKEN",value:"private_fixture"}], session:{
    enabled:true, status:"ready", tools:[{name:"read",enabled:true}, {name:"off",enabled:false}]
  }};
  const servers = [descriptor];
  adapter.client = { request:async (method, params) => {
    calls++;
    assert.equal(method, "_x.ai/mcp/list");
    assert.deepEqual(params, {sessionId:adapter.sessionId,cache:true});
    return { servers, sessionMcpResolved:resolved };
  }};
  const exposed = await query();
  assert.deepEqual(exposed, { state:"loaded", servers:[{name:"notes", status:"ready", tools:["read"], toolEvidence:"reported"}] });
  for (const extra of [{enabled:false}, {status:"initializing"}, {setupRequired:true}, {authRequired:true}, {blockedReason:"private_fixture"}]) {
    const saved = descriptor.session;
    descriptor.session = {...saved,...extra};
    assert.deepEqual((await query()).servers[0].tools,[]);
    descriptor.session = saved;
  }
  servers.push({...descriptor,url:"https://fixture.invalid/second"});
  assert.deepEqual((await query()).servers, [{name:"notes",status:"ready",tools:[],toolEvidence:"unconfirmed"}]);
  resolved = false;
  assert.deepEqual(await query(), {state:"unconfirmed",servers:[]});
  const before = calls;
  assert.equal((await adapter.readSessionMcpCatalog("other","grok")).state,"not_started");
  for (const engine of ["claude","antigravity","custom"]) assert.equal((await adapter.readSessionMcpCatalog(adapter.sessionId,engine)).state,"not_exposed");
  assert.equal(calls,before);
  adapter.client.request = async () => { throw Object.assign(new Error("private_fixture"),{rpcError:{code:-32601}}); };
  assert.deepEqual(await query(),{state:"not_exposed",servers:[]});
});

test("Grok MCP notifications invalidate current metadata and never publish configuration", () => {
  const emitted = [];
  const adapter = new GrokAcpAdapter({ onEvent:event => emitted.push(event) });
  adapter.sessionId = "target";
  for (const method of ["_x.ai/mcp/servers_updated","_x.ai/mcp/tools_changed","_x.ai/mcp/server_status"]) {
    adapter._record({type:"notification",method,params:{sessionId:"other",config:"private_fixture"}});
    adapter._record({type:"notification",method,params:{sessionId:"target",config:"private_fixture"}});
  }
  assert.equal(adapter.mcpCatalogRevision,3);
  assert.equal(emitted.length,3);
  assert.doesNotMatch(JSON.stringify([...emitted,...adapter.events]),/private_fixture|other/);
});

test("only the explicitly advertised Claude bridge reads native status", async () => {
  const adapter = new GrokAcpAdapter({authPreference:"generic"});
  adapter.sessionId = "synthetic-claude";
  adapter.initializeResult = { agentInfo:{name:"claude-native-bridge"} };
  let calls = 0;
  adapter.client = {request:async (method, params) => {
    assert.equal(method,"_mh/session/mcp_status");
    assert.deepEqual(params,{sessionId:"synthetic-claude"});
    calls++;
    return {servers:[
      {name:"connected",status:"connected",tools:[{name:"read"}]},
      {name:"pending",status:"pending",tools:[{name:"stale"}]},
    ]};
  }};
  const query = () => adapter.readSessionMcpCatalog(adapter.sessionId,"claude");
  assert.equal((await query()).state,"not_exposed");
  assert.equal(calls,0);
  adapter.initializeResult.agentCapabilities = {_meta:{mh:{sessionMcpStatus:true}}};
  assert.deepEqual((await query()).servers.map(s=>s.tools),[["read"],[]]);
  assert.equal(calls,1);
});
