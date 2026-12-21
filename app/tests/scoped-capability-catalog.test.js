"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { attachSkillsMcp } = require("../lib/skills-mcp");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"mh-scoped-catalog-"));
  t.after(() => fs.rmSync(home,{force:true,recursive:true}));
  const a = path.join(home,"first"), b = path.join(home,"other");
  const write = (file,text) => { fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,text); };
  const skill = (root,name,body) => write(path.join(root,name,"SKILL.md"),"---\nname: "+name+"\ndescription: Fixture\n---\n"+body);
  const dataDir = path.join(home,"state"), opts = { libraryHome:home, dataDir, integrationEnv:{} };
  const create = (options = {}) => {
    const relay = { listProjects:() => ({projects:[{cwd:a},{cwd:b}]}), store:{state:{connections:{}}} };
    attachSkillsMcp(relay,{ ...opts, ...options });
    return relay;
  };
  return { home,a,b,write,skill,dataDir,create };
}

test("Antigravity discovers builtin and direct plugin skill bundles without treating a nested example as installed",async t => {
  const f = fixture(t);
  const plugins = path.join(f.home,".gemini","config","plugins");
  f.skill(path.join(f.home,".gemini","antigravity-cli","builtin","skills"),"builtin-notes","builtin receipt");
  f.skill(path.join(plugins,"studio","skills"),"studio-notes","plugin receipt");
  f.skill(path.join(plugins,"studio","examples","skills"),"example-only","ignore");
  const outside = path.join(f.home,"outside");
  f.skill(outside,"linked-only","ignore");
  fs.mkdirSync(path.join(plugins,"linked"),{recursive:true});
  fs.symlinkSync(outside,path.join(plugins,"linked","skills"),process.platform === "win32" ? "junction" : "dir");
  const relay = f.create(), scope = {engine:"antigravity",project:f.a};
  const view = await relay.prepareCapabilityCatalog(scope);
  for (const [name,source,body] of [["builtin-notes","antigravity-builtin","builtin receipt"],["studio-notes","antigravity-plugin","plugin receipt"]]) {
    const entry = view.skills.find(row => row.displayName === name);
    assert.ok(entry?.available, name);
    assert.equal(entry.source,source);
    assert.ok(relay.loadImportedSkill(entry.name,scope).skillContext.includes(body));
  }
  assert.equal(view.skills.some(row => row.displayName === "example-only"),false);
  assert.equal(view.skills.some(row => row.displayName === "linked-only"),false);
});

test("installed Antigravity packages isolate same-named imports and keep package files through cleanup",t => {
  const f = fixture(t), relay = f.create();
  const plugins = path.join(f.home,".gemini","config","plugins");
  const alpha = path.join(plugins,"alpha","skills"), beta = path.join(plugins,"beta","skills");
  const builtin = path.join(f.home,".gemini","antigravity-cli","builtin","skills");
  for (const [root,body] of [[alpha,"first"],[beta,"second"],[builtin,"second"]]) f.skill(root,"compiler",body);
  const choices = relay.scanSkills().skills.filter(row => row.name === "compiler");
  assert.equal(new Set(choices.map(row => row.id)).size,3);
  const selected = choices.find(row => row.path === path.join(beta,"compiler"));
  assert.equal(relay.importSkill({id:selected.id}).skills[0].path,selected.path);
  assert.deepEqual(relay.pruneSkill({name:"compiler"}).removed,[]);
  for (const choice of choices) {
    assert.throws(() => relay.deleteSkill({path:choice.path}),{statusCode:400});
    assert.ok(fs.existsSync(path.join(choice.path,"SKILL.md")));
  }
});

test("a foreign skill budget overrun preserves the complete engine scope, including after restart",async t => {
  const f = fixture(t);
  f.skill(path.join(f.home,".gemini","config","skills"),"native-one","native");
  f.skill(path.join(f.a,".mh","skills"),"workspace-one","workspace");
  const foreign = path.join(f.home,".codex","plugins","cache","registry","studio","1","skills");
  for (const name of ["foreign-a","foreign-b","foreign-c"]) f.skill(foreign,name,name);
  const options = {libraryLimits:{files:3}};
  const relay = f.create(options), scope = {engine:"antigravity",project:f.a};
  const ready = await relay.prepareCapabilityCatalog(scope);
  assert.equal(ready.partial,true);
  assert.equal(ready.engineScopedPartial,false);
  assert.ok(ready.skills.some(row => row.displayName === "native-one" && row.available));
  assert.ok(ready.skills.some(row => row.displayName === "workspace-one" && row.available));
  assert.equal(ready.skills.filter(row => row.source === "codex-plugin" && row.available).length,1);
  const stale = f.create(options).getCapabilityCatalog(scope);
  assert.equal(stale.partial,true);
  assert.equal(stale.engineScopedPartial,false);
  assert.equal((await relay.prepareCapabilityCatalog({...scope,engine:"codex"})).engineScopedPartial,true);
});

test("warm scoped catalog discovers MH and Antigravity, bridges exact skill and rechecks files",async t => {
  const f = fixture(t), relay = f.create();
  f.skill(path.join(f.home,".gemini","config","skills"),"from-agy","first");
  f.skill(path.join(f.a,".mh","skills"),"private-a","A");
  f.skill(path.join(f.b,".mh","skills"),"private-b","B");
  const scope = {engine:"antigravity",project:f.a};
  assert.equal(relay.getCapabilityCatalog(scope).status,"cold");
  const [first,again] = await Promise.all([relay.prepareCapabilityCatalog(scope),relay.prepareCapabilityCatalog(scope)]);
  assert.equal(first.revision,again.revision);
  const selected = first.skills.find(row => row.displayName==="from-agy");
  const privateA = first.skills.find(row => row.displayName==="private-a");
  assert.ok(selected.available && privateA.available);
  assert.ok(!first.skills.some(row => row.displayName==="private-b"));
  const target = {engine:"codex",project:f.a};
  await relay.prepareCapabilityCatalog(target);
  assert.equal(relay.resolveIntegrations({skillNames:[selected.name]},target).codexInput[0].name,"from-agy");
  assert.ok(relay.loadImportedSkill(selected.name,target).skillContext.includes("first"));
  const remote = {engine:"codex",project:f.b};
  await relay.prepareCapabilityCatalog(remote);
  assert.throws(() => relay.resolveIntegrations({skillNames:[privateA.name]},remote),/此项目/);
  f.skill(path.join(f.home,".gemini","config","skills"),"from-agy","second");
  assert.throws(() => relay.resolveIntegrations({skillNames:[selected.name]},target),/变化/);
  const reopened = f.create();
  assert.equal(reopened.getCapabilityCatalog(scope).status,"stale");
  assert.throws(() => reopened.resolveIntegrations({skillNames:[selected.name]},scope),/刷新/);
  const copy = fs.readFileSync(path.join(f.dataDir,"capability-catalog-summaries.json"),"utf8");
  assert.ok(!copy.includes("SKILL.md") && !copy.includes(f.home) && !copy.includes('"command":'));
  await assert.rejects(reopened.prepareCapabilityCatalog({...target,project:path.dirname(f.home)}),/已登记/);
});

test("authenticated, reserved and changed native configs cannot run under an automatically discovered token",async t => {
  const f = fixture(t), relay = f.create(), cfg = path.join(f.a,".agents","mcp_config.json");
  const configs = { echo:{command:process.execPath,args:["--version"]}, private:{command:process.execPath,env:{EXAMPLE:"synthetic-only"}}, mh_browser:{command:process.execPath} };
  f.write(cfg,JSON.stringify({mcpServers:configs}));
  const scope = {project:f.a,engine:"codex"};
  const view = await relay.prepareCapabilityCatalog(scope);
  const get = name => view.mcp.find(row => row.displayName===name && row.source==="antigravity-project");
  assert.ok(get("echo").available);
  for (const name of ["private","mh_browser"]) {
    assert.equal(get(name).available,false);
    assert.throws(() => relay.resolveIntegrations({mcpServerNames:[get(name).name]},scope));
  }
  const input = {mcpServerNames:[get("echo").name]};
  assert.ok(relay.resolveIntegrations(input,scope).codexConfig["mcp_servers.echo"]);
  const pi = await relay.prepareCapabilityCatalog({...scope,engine:"pi"});
  assert.equal(pi.mcp.find(row => row.name===get("echo").name).available,false);
  f.write(cfg,JSON.stringify({mcpServers:{echo:{command:process.execPath,args:["--help"]}}}));
  assert.throws(() => relay.resolveIntegrations(input,scope),/配置已改变/);
  assert.ok(!JSON.stringify(view).includes("synthetic-only"));
});

test("hard-linked skill files cannot be discovered as available",async t => {
  const f=fixture(t), relay=f.create(), skillDir=path.join(f.a,".mh","skills","linked"), external=path.join(f.home,"outside.md");
  f.write(external,"---\nname: linked\ndescription: forbidden marker\n---");
  fs.mkdirSync(skillDir,{recursive:true});
  fs.linkSync(external,path.join(skillDir,"SKILL.md"));
  const view=await relay.prepareCapabilityCatalog({engine:"codex",project:f.a});
  assert.equal(view.skills.find(row => row.displayName==="linked")?.available,false);
  assert.ok(!JSON.stringify(view).includes("forbidden marker"));
});

test("catalog snapshots skip unchanged rescans and persist changes and daily renewals", async t => {
  const f = fixture(t), relay = f.create(), scope = {engine:"codex", project:f.a};
  const snapshot = path.join(f.dataDir,"capability-catalog-summaries.json");
  let now = Date.now();
  t.mock.method(Date,"now",() => now);
  const read = () => fs.readFileSync(snapshot,"utf8");
  f.skill(path.join(f.a,".mh","skills"),"one","original");
  const first = await relay.prepareCapabilityCatalog(scope);
  const saved = read();
  now += 61000;
  assert.equal((await relay.prepareCapabilityCatalog(scope)).revision,first.revision);
  assert.equal(read(),saved);
  fs.unlinkSync(snapshot);
  now += 61000;
  assert.equal((await relay.prepareCapabilityCatalog(scope)).revision,first.revision);
  const restored = read();
  assert.notEqual(restored,saved);
  now += 86400000;
  assert.equal((await relay.prepareCapabilityCatalog(scope)).revision,first.revision);
  const renewed = read();
  assert.notEqual(renewed,restored);
  now += 61000;
  f.skill(path.join(f.a,".mh","skills"),"one","changed");
  const changed = await relay.prepareCapabilityCatalog(scope);
  assert.notEqual(changed.revision,first.revision);
  const reopened = f.create().getCapabilityCatalog(scope);
  assert.deepEqual(reopened,{...changed,status:"stale"});
  const data = JSON.parse(read());
  const key = Object.keys(data.entries)[0];
  data.entries[key] = {...data.entries[key],skillRows:undefined,mcpRows:undefined,skills:changed.skills,mcp:changed.mcp};
  f.write(snapshot,JSON.stringify(data));
  assert.deepEqual(f.create().getCapabilityCatalog(scope),reopened);
});

test("same-path fallback preserves the first eligible registration and its disabled state", async t => {
  const f = fixture(t), relay = {};
  const root = path.join(f.a,".mh","skills"), location = path.join(root,"bundle");
  f.skill(root,"bundle","changed since registration");
  const oldRows = [
    {name:"changed-enabled",path:location,fingerprint:"old",enabled:true},
    {name:"disabled-first",path:location + path.sep,fingerprint:"old",enabled:false},
    {name:"legacy-second",path:location,enabled:true}
  ];
  const catalog = require("../lib/capability-catalog").attachCapabilityCatalog(relay,
    {libraryHome:f.home,skillRoots:[{source:"mh",label:"MH",dir:root}],mcpSources:[]},
    {projects:() => [{cwd:f.a}],skills:() => oldRows,servers:() => []});
  const scope = {engine:"codex",project:f.a};
  const view = await relay.prepareCapabilityCatalog(scope);
  const discovered = [...catalog.forScope(scope).cached.skills.values()].find(row => row.discovered);
  assert.equal(view.skills.length,oldRows.length);
  assert.equal(discovered.aliasOf,"disabled-first");
  assert.equal(discovered.enabled,false);
});

test("an oversized row leaves a bounded restart snapshot including subsequent skills", async t => {
  const f = fixture(t), opts = {libraryHome:f.home,dataDir:f.dataDir,skillRoots:[],mcpSources:[]};
  const scope = {engine:"codex"};
  const access = {projects:() => [], servers:() => [], skills:() => [
    {name:"oversized",sourceLabel:"片".repeat(1500000)}, {name:"ordinary"}
  ]};
  const attach = require("../lib/capability-catalog").attachCapabilityCatalog;
  const first = {}, second = {};
  attach(first,opts,access);
  assert.equal((await first.prepareCapabilityCatalog(scope)).skills.length,2);
  attach(second,opts,access);
  const stale = second.getCapabilityCatalog(scope);
  assert.equal(stale.status,"stale");
  assert.equal(stale.partial,true);
  assert.deepEqual(stale.skills.map(row => row.name),["ordinary"]);
});

test("an unsuccessful snapshot replacement is retried on the next prepare", async t => {
  const f = fixture(t), relay = f.create(), scope = {engine:"codex",project:f.a};
  let now = Date.now();
  t.mock.method(Date,"now",() => now);
  const original = await relay.prepareCapabilityCatalog(scope);
  now += 61000;
  f.skill(path.join(f.a,".mh","skills"),"one","new");
  const rename = t.mock.method(fs,"renameSync",() => { throw new Error("fixture write error"); });
  await assert.rejects(relay.prepareCapabilityCatalog(scope),/fixture write error/);
  rename.mock.restore();
  assert.equal(f.create().getCapabilityCatalog(scope).revision,original.revision);
  const recovered = await relay.prepareCapabilityCatalog(scope);
  assert.notEqual(recovered.revision,original.revision);
  assert.equal(f.create().getCapabilityCatalog(scope).revision,recovered.revision);
});

test("a large new scope evicts only the oldest summaries needed for the byte limit", async t => {
  const f = fixture(t), snapshot = path.join(f.dataDir,"capability-catalog-summaries.json");
  const entries = {};
  const legacyRow = {name:"old",sourceLabel:"示".repeat(150000)};
  for (let i=0;i<8;i++) entries["older-"+i] = {skills:[legacyRow],mcp:[],revision:"old-"+i,time:Date.now()};
  f.write(snapshot,JSON.stringify({version:1,entries}));
  const opts = {libraryHome:f.home,dataDir:f.dataDir,skillRoots:[],mcpSources:[]};
  const access = {projects:() => [], servers:() => [], skills:() => [{name:"new",sourceLabel:"新".repeat(750000)}]};
  const relay = {}, scope = {engine:"codex"};
  require("../lib/capability-catalog").attachCapabilityCatalog(relay,opts,access);
  const prepared = await relay.prepareCapabilityCatalog(scope);
  const encoded = fs.readFileSync(snapshot);
  assert.ok(encoded.length <= 4 * 1024 * 1024);
  const saved = JSON.parse(encoded).entries;
  assert.equal(saved["older-3"],undefined);
  assert.ok(saved["older-4"]);
  assert.equal(Object.values(saved).at(-1).revision,prepared.revision);
});

test("a connection or permission change cannot reuse the previous session directory",async t => {
  const f = fixture(t), relay = f.create();
  const session = {id:"s",project:f.a,engine:"grok",executionMode:"read-only",permissionRevision:0};
  relay.getSession = () => session;
  relay._protocol = () => "acp";
  relay._engineAllowed = name => name === "grok";
  relay.store.state.connections.grok = {identityRevision:1};
  f.write(path.join(f.a,".agents","mcp_config.json"),JSON.stringify({mcpServers:{net:{serverUrl:"https://example.invalid"}}}));
  const scope = {sessionId:"s",engine:"grok",project:f.a};
  const first = await relay.prepareCapabilityCatalog(scope), net = first.mcp.find(row => row.displayName==="net");
  assert.equal(net.available,true);
  relay.runtimes = new Map([["s",{engine:"grok",adapter:{initializeResult:{agentCapabilities:{mcpCapabilities:{http:false}}}}}]]);
  assert.equal(relay.getCapabilityCatalog(scope).mcp.find(row => row.name===net.name).available,false);
  assert.throws(() => relay.resolveIntegrations({mcpServerNames:[net.name]},scope),/未声明/);
  relay.store.state.connections.grok.identityRevision++;
  assert.equal(relay.getCapabilityCatalog(scope).status,"cold");
  relay.store.state.connections.grok.identityRevision--;
  session.permissionRevision++;
  assert.equal(relay.getCapabilityCatalog(scope).status,"cold");
  assert.throws(() => relay.getCapabilityCatalog({...scope,project:f.b}),/不一致/);
  await assert.rejects(relay.prepareCapabilityCatalog({...scope,engine:"absent"}),/智能体/);
});

test("MH references invoke only the registered server and fail closed when edited or removed",async t => {
  const f = fixture(t), relay = f.create(), file = path.join(f.a,".mh","mcp","docs.json");
  relay.upsertMcp({name:"manual",transport:"http",url:"https://example.invalid"});
  f.write(file,JSON.stringify({server:"manual"}));
  const scope = {project:f.a,engine:"codex"};
  const first = await relay.prepareCapabilityCatalog(scope);
  const alias = first.mcp.find(row => row.displayName==="docs");
  assert.ok(alias.available);
  assert.ok(relay.resolveIntegrations({mcpServerNames:[alias.name]},scope).codexConfig["mcp_servers.manual"]);
  f.write(file,JSON.stringify({server:"different"}));
  assert.throws(() => relay.resolveIntegrations({mcpServerNames:[alias.name]},scope),/引用已改变/);
  fs.unlinkSync(file);
  assert.throws(() => relay.resolveIntegrations({mcpServerNames:[alias.name]},scope),/引用已改变/);
});
