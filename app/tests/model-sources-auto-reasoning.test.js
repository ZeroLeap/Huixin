"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises"),path=require("node:path"),os=require("node:os");
const {createModelSources,createMemoryVault}=require("../lib/model-sources");
const {freezeReasoning}=require("../lib/pi-model-reasoning");
const fixtureSource=()=>({name:"Synthetic automatic reasoning",kind:"cpa",executionTopology:"unknown",baseUrl:"http://127.0.0.1:1/v1",api:"openai-responses",models:[{id:"claude-opus-5-5"},{id:"unknown-fixture"},{id:"manual-fixture",reasoning:{mode:"manual",api:"openai-responses",levels:["low","high"],defaultEffort:"low",protocol:{}}},{id:"disabled-fixture",reasoning:{mode:"disabled"}},{id:"selected-fixture",reasoning:{mode:"auto",profileId:"openai:openai-responses:gpt-6.1-sol"}},{id:"gpt-6.1-sol"}]});
async function temp(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),"mh-auto-reasoning-"));t.after(async()=>{assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith("mh-auto-reasoning-"));await fs.rm(root,{recursive:true,force:true});});return root;}
async function legacy(root){
 const vault=createMemoryVault();let reads=0,sets=0;const originalSet=vault.set;
 vault.get=async()=>{reads++;throw Error("NO_CREDENTIAL_READ");};vault.set=async(...args)=>{sets++;return originalSet(...args);};
 const manager=createModelSources({dataDir:root,vault});const saved=await manager.upsert(fixtureSource());await manager.close();
 const file=path.join(root,"sources.json"),json=JSON.parse(await fs.readFile(file,"utf8"));
 delete json.sources[0].models[0].reasoningSnapshot;delete json.sources[0].models[1].reasoningSnapshot;
 // This already-recognized frozen capability must survive the automatic upgrade.
 json.sources[0].models[5].reasoningSnapshot=freezeReasoning(json.sources[0].models[5],json.sources[0].api,"https://api.openai.com");
 await fs.writeFile(file,JSON.stringify(json));
 const next=createModelSources({dataDir:root,vault});return{manager:next,vault,saved,file,counts:()=>({reads,sets})};
}
test("automatic metadata upgrade freezes only unresolved models once without Key access and preserves explicit choices",async t=>{
 const f=await legacy(await temp(t));t.after(()=>f.manager.close());
 const before=f.manager.get(f.saved.id),bytes=await fs.readFile(f.file,"utf8");
 await f.manager.list();await f.manager.getModels(f.saved.id);assert.equal(await fs.readFile(f.file,"utf8"),bytes,"GET metadata must not perform migration");
 const result=await f.manager.autoReasoning({id:f.saved.id,expectedRevision:before.revision});
 assert.equal(result.changed,true);assert.deepEqual(result.updatedModelIds,["claude-opus-5-5"]);assert.equal(result.source.revision,before.revision+1);
 assert.equal(result.source.models[0].reasoningSnapshot.capability.match,"inferred");assert.ok(result.source.models[0].reasoningSnapshot.capability.levels.length);
 for(const index of [1,2,3,4,5])assert.deepEqual(result.source.models[index],before.models[index]);
 assert.equal(result.source.api,before.api);assert.equal(result.source.baseUrl,before.baseUrl);assert.equal(result.source.executionTopology,"unknown");
 assert.equal(result.catalogOnly,true);assert.equal(result.authenticationValidated,false);assert.equal(result.inferenceValidated,false);assert.deepEqual(f.counts(),{reads:0,sets:0});
 const committed=await fs.readFile(f.file,"utf8"),again=await f.manager.autoReasoning({id:f.saved.id,expectedRevision:result.source.revision});
 assert.equal(again.changed,false);assert.deepEqual(again.updatedModelIds,[]);assert.equal(again.source.revision,result.source.revision);assert.equal(await fs.readFile(f.file,"utf8"),committed);
});
test("auto metadata rejects stale CAS, unsafe fields and busy writes without mutating sources",async t=>{
 const f=await legacy(await temp(t));t.after(()=>f.manager.close());const before=await fs.readFile(f.file,"utf8");
 await assert.rejects(f.manager.autoReasoning({id:f.saved.id,expectedRevision:f.saved.revision+1}),e=>e.statusCode===409&&e.message==="model_source_revision_changed");
 for(const body of [{id:f.saved.id},{id:f.saved.id,expectedRevision:0},{id:f.saved.id,expectedRevision:1,protocol:{}},{id:f.saved.id,expectedRevision:1,credential:"synthetic-forbidden"}])await assert.rejects(f.manager.autoReasoning(body));
 let checks=0;await assert.rejects(f.manager.autoReasoning({id:f.saved.id,expectedRevision:1},{assertWritable:()=>{checks++;throw Object.assign(Error("model_source_in_use"),{statusCode:409});}}),/model_source_in_use/);
 assert.equal(checks,1);assert.equal(await fs.readFile(f.file,"utf8"),before);assert.deepEqual(f.counts(),{reads:0,sets:0});
});
test("unknown models remain unchanged when no automatic profile exists",async t=>{
 const root=await temp(t),manager=createModelSources({dataDir:root,vault:createMemoryVault()});t.after(()=>manager.close());const source=await manager.upsert({...fixtureSource(),models:[{id:"unknown-no-profile-fixture"}]});
 const file=path.join(root,"sources.json"),before=await fs.readFile(file,"utf8");
 const result=await manager.autoReasoning({id:source.id,expectedRevision:source.revision});assert.equal(result.changed,false);assert.equal(result.source.revision,source.revision);assert.equal(await fs.readFile(file,"utf8"),before);
});
test("credential-presence failure occurs before commit and cannot create an unconfirmed new revision",async t=>{
 const f=await legacy(await temp(t));t.after(()=>f.manager.close());const before=await fs.readFile(f.file,"utf8"),revision=f.manager.get(f.saved.id).revision;
 f.vault.has=async()=>{throw Error("SYNTHETIC_PRESENCE_STORE_FAILURE");};
 await assert.rejects(f.manager.autoReasoning({id:f.saved.id,expectedRevision:revision}),e=>e.statusCode===503&&e.message==="credential_store_unavailable");
 assert.equal(await fs.readFile(f.file,"utf8"),before);assert.equal(f.manager.get(f.saved.id).revision,revision);assert.deepEqual(f.counts(),{reads:0,sets:0});
});
test("source mutation reserves identity and rechecks activity after asynchronous presence lookup",async t=>{
 const f=await legacy(await temp(t));t.after(()=>f.manager.close());const before=await fs.readFile(f.file,"utf8");let release,busy=false,checks=0;
 f.vault.has=()=>new Promise(resolve=>{release=()=>resolve(false);});
 const pending=f.manager.autoReasoning({id:f.saved.id,expectedRevision:f.saved.revision},{assertWritable:()=>{checks++;if(busy)throw Object.assign(Error("model_source_in_use"),{statusCode:409});}});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(typeof release,"function");assert.throws(()=>f.manager.get(f.saved.id),/model_source_mutating/);
 busy=true;release();await assert.rejects(pending,/model_source_in_use/);assert.equal(checks,2);assert.equal(await fs.readFile(f.file,"utf8"),before);assert.equal(f.manager.get(f.saved.id).revision,f.saved.revision);
});
test("failed metadata commit keeps the old source and a later explicit retry increments revision only once",async t=>{
 const f=await legacy(await temp(t));t.after(()=>f.manager.close());const before=await fs.readFile(f.file,"utf8"),syncFs=require("node:fs"),rename=syncFs.renameSync;
 syncFs.renameSync=function(from,to){if(path.resolve(to)===path.resolve(f.file))throw Error("SYNTHETIC_COMMIT_FAILURE");return rename.call(this,from,to);};
 try{await assert.rejects(f.manager.autoReasoning({id:f.saved.id,expectedRevision:f.saved.revision}),e=>e.statusCode===503&&e.message==="model_source_save_failed");}
 finally{syncFs.renameSync=rename;}
 assert.equal(await fs.readFile(f.file,"utf8"),before);assert.equal(f.manager.get(f.saved.id).revision,f.saved.revision);
 const retried=await f.manager.autoReasoning({id:f.saved.id,expectedRevision:f.saved.revision});assert.equal(retried.changed,true);assert.equal(retried.source.revision,f.saved.revision+1);assert.deepEqual(f.counts(),{reads:0,sets:0});
});
test("actual HTTP auto metadata endpoint rejects foreign writes, queued sources and stale revisions without provider or Key reads",async t=>{
 const root=await temp(t),dataDir=path.join(root,"data"),f=await legacy(path.join(dataDir,"model-sources"));await f.manager.close();
 const helper=require("./helpers/library-acceptance.cjs"),guard=helper.installGuard(),home=path.join(root,"home");await fs.mkdir(home,{recursive:true});
 const service=await helper.start({home,dataDir,skillRoots:[],mcpSources:[],secret:"SYNTHETIC_NOT_USED_AUTO_SECRET"});
 try{
  const body={id:f.saved.id,expectedRevision:f.saved.revision},before=await fs.readFile(f.file,"utf8");
  assert.equal((await service.call("/api/model-sources/reasoning/auto","POST",body,null)).status,403);
  assert.equal((await service.call("/api/model-sources/reasoning/auto","POST",body,"https://foreign.invalid")).status,403);
  for(const extra of [{protocol:{}},{models:[]},{credential:"forbidden"}])assert.equal((await service.call("/api/model-sources/reasoning/auto","POST",{...body,...extra})).status,400);
  const stale=await service.call("/api/model-sources/reasoning/auto","POST",{...body,expectedRevision:99});assert.equal(stale.status,409);assert.equal(stale.json.error,"model_source_revision_changed");
  service.relay.store.state.tasks.auto_wait={id:"auto_wait",status:"queued",sourceConnectionId:f.saved.id,sourceConnectionRevision:f.saved.revision};
  const busy=await service.call("/api/model-sources/reasoning/auto","POST",body);assert.equal(busy.status,409);assert.equal(busy.json.error,"model_source_in_use");
  assert.equal(service.relay.store.state.tasks.auto_wait.sourceConnectionRevision,f.saved.revision);delete service.relay.store.state.tasks.auto_wait;
  assert.equal(await fs.readFile(f.file,"utf8"),before);
  const result=await service.call("/api/model-sources/reasoning/auto","POST",body);assert.equal(result.status,200);assert.equal(result.json.changed,true);
  assert.equal(result.json.source.revision,f.saved.revision+1);assert.deepEqual(result.json.updatedModelIds,["claude-opus-5-5"]);assert.equal(result.json.inferenceValidated,false);
  const again=await service.call("/api/model-sources/reasoning/auto","POST",{id:f.saved.id,expectedRevision:result.json.source.revision});assert.equal(again.status,200);assert.equal(again.json.changed,false);
 }finally{delete service.relay.store.state.tasks.auto_wait;await service.close();assert.deepEqual(guard.counters.blocked,{});}
});
