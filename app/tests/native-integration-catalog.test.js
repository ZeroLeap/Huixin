"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { attachNativeCatalogOverlay } = require("../lib/native-integration-catalog");
const { collectCodexIntegrations } = require("../lib/skills-mcp");

function fixture(engine = "codex", prepareStatic) {
  const adapter = {};
  const sessions = Object.fromEntries(["one","two"].map(id => [id,{ id,engine,nativeId:"thread-"+id,project:"project" }]));
  const runtimes = new Map(Object.values(sessions).map(session => [session.id,{ engine,nativeId:session.nativeId,generation:1,adapter }]));
  const catalog = { mcp:{state:"loaded",servers:[{ name:"design",toolEvidence:"reported",tools:["read","update"] }]}, skills:{items:[]} };
  const calls = { native:0, resolve:[] };
  const relay = {
    store:{state:{connections:{}}}, getSession:id => sessions[id], getJob:() => null, runtimes,
    _protocol:engine => engine === "codex" ? "codex" : "acp",
    getCapabilityCatalog:() => ({ revision:"static",mcp:[{name:"design",displayName:"design"}],skills:[] }),
    prepareCapabilityCatalog:prepareStatic || (async () => ({ revision:"static",mcp:[{name:"design",displayName:"design"}],skills:[] })),
    sessionIntegrations:async () => { calls.native++; return catalog; },
    resolveIntegrations:selection => { calls.resolve.push(selection); return {codexConfig:{},skillContext:""}; },
  };
  attachNativeCatalogOverlay(relay);
  return { relay, calls, catalog, runtimes, adapter, scope:{sessionId:"one",engine} };
}

test("ACP overlay isolates member handles and invalidates stale GETs and revoked tools", async t => {
  let now = Date.now();
  t.mock.method(Date,"now",() => now);
  const { relay, calls, catalog, adapter, scope } = fixture("grok");
  catalog.skills = { state:"not_exposed", items:[] };
  const prepared = await relay.prepareCapabilityCatalog(scope);
  const row = prepared.mcp.at(-1);
  assert.equal(prepared.nativeExpiresAt,now + 15000);
  assert.equal(relay.getCapabilityCatalog(scope).nativeExpiresAt,prepared.nativeExpiresAt);
  assert.equal(row.source,"grok-session");
  assert.equal(calls.native,1);
  const selection = { mcpServerNames:[row.toolChoices[0].name] };
  assert.throws(() => relay.resolveIntegrations(selection,{ ...scope,sessionId:"two" }),/原会话/);
  const chosen = relay.resolveIntegrations(selection,scope);
  now += 15001;
  assert.ok(!relay.getCapabilityCatalog(scope).mcp.some(item => item.runtimeSource));
  assert.equal(relay.getCapabilityCatalog(scope).nativeExpiresAt,undefined);
  await relay.prepareCapabilityCatalog(scope);
  assert.equal(calls.native,2);
  adapter.mcpCatalogRevision = 1;
  assert.ok(!relay.getCapabilityCatalog(scope).mcp.some(item => item.runtimeSource));
  catalog.mcp.servers[0].tools = [];
  await assert.rejects(chosen.assertNativeCatalogBinding(adapter,"thread-one"), /移除/);
  catalog.mcp = { state:"not_exposed", servers:[] };
  adapter.mcpCatalogRevision++;
  assert.equal((await relay.prepareCapabilityCatalog(scope)).nativeStatus,"not_exposed");
});

test("prepare omits a runtime snapshot invalidated while the project scan is pending", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { relay, scope, adapter } = fixture("grok", () => pending);
  const preparing = relay.prepareCapabilityCatalog(scope);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(relay.getCapabilityCatalog(scope).mcp.some(item => item.runtimeSource));
  adapter.mcpCatalogRevision = 1;
  release({revision:"just-scanned",skills:[],mcp:[]});
  const result = await preparing;
  assert.equal(result.nativeStatus,"unconfirmed");
  assert.deepEqual(result.mcp,[]);
  assert.equal(result.nativeExpiresAt,undefined);
});

test("server configuration and live tool lists remain independent and bound to the target session", async () => {
  const {relay,calls,scope} = fixture();
  assert.equal(relay.getCapabilityCatalog(scope).mcp[0].toolEvidence,"unconfirmed");
  await relay.prepareCapabilityCatalog({engine:"codex"});
  await relay.prepareCapabilityCatalog({...scope,engine:"grok"});
  assert.equal(calls.native,0);
  const row = (await relay.prepareCapabilityCatalog(scope)).mcp.find(item => item.runtimeSource);
  assert.deepEqual(row.tools,["read","update"]);
  assert.equal(relay.getCapabilityCatalog({sessionId:"two",engine:"codex"}).mcp.length,1);
  const selection = {mcpServerNames:[row.toolChoices[0].name]};
  for (const target of [{...scope,sessionId:"two"},{engine:"codex"},{...scope,engine:"grok"}]) {
    assert.throws(() => relay.resolveIntegrations(selection,target), /原会话/);
  }
  const resolved = relay.resolveIntegrations(selection,scope);
  assert.deepEqual(calls.resolve.at(-1).mcpServerNames,[]);
  assert.deepEqual(resolved.codexConfig,{});
  assert.match(resolved.skillContext,/design \/ read/);
});

test("selection is rechecked against current adapter and advertised tools before a model turn", async () => {
  const {relay,scope,adapter,catalog,runtimes} = fixture();
  const native = (await relay.prepareCapabilityCatalog(scope)).mcp.at(-1);
  const resolved = relay.resolveIntegrations({mcpServerNames:[native.toolChoices[1].name]},scope);
  await resolved.assertNativeCatalogBinding(adapter,"thread-one");
  catalog.mcp.servers[0].tools = ["read"];
  await assert.rejects(resolved.assertNativeCatalogBinding(adapter,"thread-one"),/移除/);
  runtimes.get("one").adapter = {};
  await assert.rejects(resolved.assertNativeCatalogBinding(adapter,"thread-one"),/更换/);
  assert.equal(relay.getCapabilityCatalog(scope).mcp.length,1);
});

test("an empty list, a missing list, a truncated list and a failed status carry distinct evidence", async () => {
  const result = await collectCodexIntegrations({mcpServerStatusList:async () => ({data:[
    {name:"empty",tools:{}}, {name:"unknown"}, {name:"partial",tools:Array.from({length:101},(_,i) => "t"+i)},
    {name:"failed",runtimeStatus:"failed",tools:["stale"]},
  ]})}, {threadId:"fixture",cwd:"fixture"});
  assert.deepEqual(result.mcp.servers.map(row => row.toolEvidence),["reported","unconfirmed","partial","unconfirmed"]);
});

test("only a ready runtime or a legacy tool list can confirm a Codex MCP selection", async () => {
  const {relay,scope,adapter,catalog} = fixture();
  const server = {name:"design",tools:{read:{name:"read"}}};
  const native = {mcpServerStatusList:async () => ({data:[server]})};
  async function refreshCatalog() {
    catalog.mcp = (await collectCodexIntegrations(native,{threadId:"thread-one"})).mcp;
    return catalog.mcp.servers[0].toolEvidence;
  }
  assert.equal(await refreshCatalog(),"reported", "older implementations omit runtimeStatus");
  for (const ready of ["ready","connected"]) {
    server.runtimeStatus = ready;
    assert.equal(await refreshCatalog(),"reported");
  }
  const row = (await relay.prepareCapabilityCatalog(scope)).mcp.at(-1);
  assert.equal(row.available,true);
  const selected = relay.resolveIntegrations({mcpServerNames:[row.name,row.toolChoices[0].name]},scope);
  for (const status of [null,"notStarted","starting","authenticationRequired","failed","cancelled","disabled","futureState"]) {
    server.runtimeStatus = status;
    assert.equal(await refreshCatalog(),"unconfirmed", String(status));
    await assert.rejects(selected.assertNativeCatalogBinding(adapter,"thread-one"), /移除/);
    const current = relay.getCapabilityCatalog(scope).mcp.at(-1);
    assert.equal(current.available,false);
    assert.deepEqual(current.toolChoices,[]);
    assert.throws(() => relay.resolveIntegrations({mcpServerNames:[row.toolChoices[0].name]},scope), /原会话/);
  }
  server.runtimeStatus = "connected";
  await refreshCatalog();
  await selected.assertNativeCatalogBinding(adapter,"thread-one");
});

test("a path reported for the exact Codex cwd becomes a private same-thread Skill input", async () => {
  const path = require("node:path");
  const project = path.resolve("native-skill-fixture");
  const file = path.join(project,"from-plugin","SKILL.md");
  const { relay, scope, catalog, adapter } = fixture();
  const native = { skillsList:async () => ({data:[
    {cwd:project,skills:[{name:"from-plugin",path:file,enabled:true}]},
    {cwd:path.dirname(project),skills:[{name:"foreign",path:file,enabled:true}]},
  ]}) };
  catalog.skills = (await collectCodexIntegrations(native,{cwd:project,threadId:"thread-one"})).skills;
  assert.ok(!JSON.stringify(catalog).includes("SKILL.md"));
  const view = await relay.prepareCapabilityCatalog(scope);
  assert.ok(!JSON.stringify(view).includes("SKILL.md"));
  const chosen = view.skills.find(row => row.displayName === "from-plugin");
  assert.equal(chosen.available,true);
  assert.equal(view.skills.find(row => row.displayName === "foreign").available,false);
  const selected = {skillNames:[chosen.name]};
  assert.throws(() => relay.resolveIntegrations(selected,{...scope,sessionId:"two"}),/原会话/);
  assert.throws(() => relay.resolveIntegrations({mcpServerNames:[chosen.name]},scope),/原会话/);
  const result = relay.resolveIntegrations(selected,scope);
  assert.deepEqual(result.codexInput,[{type:"skill",name:"from-plugin",path:file}]);
  await result.assertNativeCatalogBinding(adapter,"thread-one");
  catalog.skills.items[0].enabled = false;
  await assert.rejects(result.assertNativeCatalogBinding(adapter,"thread-one"),/移除/);
});

test("normal Relay send uses an unpackaged native Skill and reported tool on the same running thread", async t => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const {createRelay} = require("../lib/relay");
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"mh-native-catalog-"));
  const project = path.join(root,"work");
  fs.mkdirSync(project);
  const calls = [];
  const skillPath = path.join(root,"native-only","SKILL.md");
  const relay = createRelay({
    dataDir:path.join(root,"data"),libraryHome:root,libraryEnv:{},integrationEnv:{},skillRoots:[],mcpSources:[],
    resolveEngines:() => [],artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},
    nativeHistory:{home:root,roots:{codex:[],grok:[],claude:[],kimi:[],pi:[]}},
    harnessScanner:{peek:() => [],status:() => ({}),subscribe:() => () => {},scanHarnessesAsync:async () => [],close:async () => {}},
    git:{run:async () => ({ok:false})},
    createCodex() { return {
      async start() {},async initialize() {},async threadStart() {return {thread:{id:"private-source"}};},
      async threadResume({threadId}) {return {thread:{id:threadId}};},
      async mcpServerStatusList() {return {data:[{name:"design",tools:{read:{name:"read"}}}]};},
      async skillsList() {return {data:[{cwd:project,skills:[{name:"private-plugin",path:skillPath,enabled:true}]}]};},
      async runTurn(input) {
        calls.push(input);
        return {status:"completed",text:"fixture",turnId:"fixture-"+calls.length,executionEnded:true};
      },
      async close() {return {exited:true,processExitConfirmed:true,cleanupVerified:true};},
    }; },
  });
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
    assert.match(path.basename(root),/^mh-native-catalog-/);
    fs.rmSync(root,{recursive:true,force:true});
  });
  relay.patchSettings({autoCollectArtifacts:false});
  const session = relay.createSession({project,engine:"codex"});
  const scope = {engine:"codex",sessionId:session.id};
  await relay.send(session.id,"Open synthetic thread");
  assert.equal(calls.length,1,session.messages.at(-1)?.error);
  const catalog = await relay.prepareCapabilityCatalog(scope);
  const native = catalog.skills.find(row => row.displayName === "private-plugin");
  assert.ok(native?.available);
  const tool = catalog.mcp.find(row => row.displayName === "design" && row.sessionOnly).toolChoices[0];
  await relay.send(session.id,"Use selected capabilities",{skillNames:[native.name],mcpServerNames:[tool.name]});
  assert.equal(calls.length,2,session.messages.at(-1)?.error || session.messages.at(-1)?.text);
  assert.equal(calls[1].threadId,"private-source");
  assert.deepEqual(calls[1].input.find(input => input.type === "skill"),{type:"skill",name:"private-plugin",path:skillPath});
  assert.match(calls[1].text,/design \/ read/);
  const original = relay.runtimes.get(session.id);
  original.integrationFingerprint = "different-host-tool-configuration";
  await relay.send(session.id,"Cannot move a private tool",{mcpServerNames:[tool.name]});
  assert.equal(calls.length,2);
  assert.match(session.messages.at(-1).error || session.messages.at(-1).text,/所选会话能力需要保留原连接/);
  assert.equal(relay.runtimes.get(session.id)?.adapter,original.adapter);
});
