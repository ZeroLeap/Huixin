"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises"),path=require("node:path"),os=require("node:os"),crypto=require("node:crypto");
const {createModelSources,createMemoryVault,createProtectedVault,runDpapi,publicCredentialFailure}=require("../lib/model-sources");

async function temp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"mh-model-sources-"));
  t.after(async()=>{assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith("mh-model-sources-"));await fs.rm(dir,{recursive:true,force:true});});
  return dir;
}
const source = extra => ({name:"Local bridge",kind:"cpa",executionTopology:"unknown",baseUrl:"http://127.0.0.1:43210/v1",api:"openai-completions",models:[{id:"model-a",name:"Model A"}],...extra});

test("explicit IDs only update existing sources and deleted identities cannot be revived",async t=>{
  const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});
  const notFound=e=>e.statusCode===404&&e.message==="model_source_not_found";
  await assert.rejects(manager.upsert(source({id:"unknown_source",credential:"synthetic_unused"})),notFound);
  assert.equal(await vault.has("unknown_source"),false);
  assert.deepEqual(await manager.list(),[]);
  const first=await manager.upsert(source({credential:"synthetic_first"}));
  assert.match(first.id,/^source_[0-9a-f-]{36}$/);
  await manager.remove(first.id);
  await assert.rejects(manager.upsert(source({id:first.id,credential:"synthetic_replacement"})),notFound);
  assert.equal(await vault.has(first.id),false);
  const fresh=await manager.upsert(source({credential:"synthetic_fresh"}));
  assert.notEqual(fresh.id,first.id);
  assert.equal(fresh.revision,1);
  assert.throws(()=>manager.get(first.id),notFound);
  await assert.rejects(manager.resolve(first.id),notFound);
});

test("explicit source metadata never infers API or execution topology from a brand",async t=>{
  const dataDir=await temp(t),vault=createMemoryVault(),manager=createModelSources({dataDir,vault});
  const saved=await manager.upsert(source());
  assert.equal(saved.kind,"cpa");assert.equal(saved.executionTopology,"unknown");assert.equal(saved.hasCredential,false);assert.equal(saved.credentialStorage,"none");
  const other=await manager.upsert(source({kind:"magpie",executionTopology:"cli-backed",api:"anthropic-messages",baseUrl:"https://example.invalid/api"}));
  assert.equal(other.api,"anthropic-messages");assert.equal(other.executionTopology,"cli-backed");
  await assert.rejects(manager.upsert(source({api:undefined})),/unsupported_model_source_api/);
  await assert.rejects(manager.upsert(source({executionTopology:undefined})),/invalid_model_source_topology/);
});

test("public metadata and configured model catalog never read or return credentials",async t=>{
  const dataDir=await temp(t),vault=createMemoryVault();let reads=0;
  const realGet=vault.get;vault.get=async id=>{reads++;return realGet(id);};
  const manager=createModelSources({dataDir,vault}),secret="synthetic_"+crypto.randomBytes(20).toString("hex");
  const saved=await manager.upsert(source({credential:secret}));
  assert.equal(saved.hasCredential,true);assert.equal(saved.credentialStorage,"memory");
  const catalog=await manager.getModels();assert.equal(catalog[0].sourceId,saved.id);assert.equal(catalog[0].sourceRevision,1);
  assert.equal(reads,0);
  const publicData=JSON.stringify([saved,await manager.list(),manager.get(saved.id),catalog]);
  assert.ok(!publicData.includes(secret));assert.ok(!publicData.includes("apiKey"));assert.ok(!publicData.includes('"credential":'));
  const resolved=await manager.resolve(saved.id);assert.equal(resolved.apiKey,secret);assert.equal(reads,1);
  const metadata=await fs.readFile(path.join(dataDir,"sources.json"),"utf8");assert.ok(!metadata.includes(secret));assert.ok(!metadata.includes("apiKey"));
});

test("metadata and credential changes increment revision while identical metadata leaves it stable",async t=>{
  const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault()});
  const a=await manager.upsert(source({credential:"synthetic_a"}));assert.equal(a.revision,1);
  assert.equal((await manager.upsert(source({id:a.id}))).revision,1);
  assert.equal((await manager.upsert(source({id:a.id,name:"Renamed"}))).revision,2);
  assert.equal((await manager.upsert(source({id:a.id,name:"Renamed",credential:"synthetic_b"}))).revision,3);
  const cleared=await manager.upsert(source({id:a.id,name:"Renamed",credential:null}));assert.equal(cleared.revision,4);assert.equal(cleared.hasCredential,false);assert.equal((await manager.resolve(a.id)).apiKey,null);
});

test("changing credential destination or protocol requires explicit new credential or removal",async t=>{
  const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault()});
  const {id}=await manager.upsert(source({credential:"synthetic_destination_key"}));
  await assert.rejects(manager.upsert(source({id,baseUrl:"https://other.invalid/v1"})),e=>e.statusCode===409&&e.message==="credential_reentry_required");
  await assert.rejects(manager.upsert(source({id,api:"openai-responses"})),/credential_reentry_required/);
  assert.equal((await manager.resolve(id)).baseUrl,"http://127.0.0.1:43210/v1");
  const changed=await manager.upsert(source({id,baseUrl:"https://other.invalid/v1",credential:null}));assert.equal(changed.hasCredential,false);
});

test("insecure nonloopback URL, URL credentials and unsupported fields cannot enter source metadata",async t=>{
  const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault()});
  for(const url of ["http://example.com/v1","https://user:pass@example.com/v1","https://example.com/v1?key=synthetic","https://example.com/v1#fragment","file:///tmp/a"]){await assert.rejects(manager.upsert(source({baseUrl:url})),/invalid_model_source_url/);}
  for(const url of ["http://localhost:1234/v1","http://[::1]:1234/v1","https://example.invalid/v1"]){await manager.upsert(source({baseUrl:url}));}
  await assert.rejects(manager.upsert(source({env:{API_KEY:"no"}})),/invalid_model_source_fields/);
  await assert.rejects(manager.upsert(source({id:"../escape"})),/invalid_model_source_id/);
  await assert.rejects(manager.upsert(source({api:"openai-codex-responses"})),/unsupported_model_source_api/);
  await assert.rejects(manager.upsert(source({models:[{id:"a"},{id:"a"}]})),/duplicate_model_source_model/);
});

test("memory-only vault is explicitly ephemeral while nonsecret source preferences survive restart",async t=>{
  const dataDir=await temp(t);const first=createModelSources({dataDir,vault:createMemoryVault()});
  const {id}=await first.upsert(source({credential:"synthetic_ephemeral"}));
  const restored=createModelSources({dataDir,vault:createMemoryVault()});
  assert.equal((await restored.list())[0].hasCredential,false);assert.equal((await restored.resolve(id)).apiKey,null);assert.equal(restored.get(id).revision,1);
});

test("removing a source removes its credential, and vault failure cannot claim successful removal",async t=>{
  const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});
  const {id}=await manager.upsert(source({credential:"synthetic_delete"}));
  const original=vault.remove;vault.remove=async()=>{throw Object.assign(Error("credential_removal_failed"),{statusCode:503});};
  await assert.rejects(manager.remove(id),/credential_removal_failed/);assert.equal((await manager.resolve(id)).apiKey,"synthetic_delete");
  vault.remove=original;assert.deepEqual(await manager.remove(id),{removed:true});assert.equal(await vault.has(id),false);assert.equal((await manager.list()).length,0);
});

test("metadata write failure rolls credential changes back instead of pairing old metadata with a new key",async t=>{
  const dataDir=await temp(t),vault=createMemoryVault(),manager=createModelSources({dataDir,vault});
  const {id}=await manager.upsert(source({credential:"synthetic_old"}));
  await fs.mkdir(path.join(dataDir,"sources.json.tmp"));
  await assert.rejects(manager.upsert(source({id,credential:"synthetic_new",name:"New"})),/model_source_save_failed/);
  assert.equal((await manager.resolve(id)).apiKey,"synthetic_old");assert.equal(manager.get(id).revision,1);assert.equal(manager.get(id).name,"Local bridge");
});

test("failed source removal restores the retained source credential and permits an exact retry",async t=>{
  const dataDir=await temp(t),vault=createMemoryVault(),manager=createModelSources({dataDir,vault});
  const saved=await manager.upsert(source({credential:"synthetic_retained_key"}));
  const before=await fs.readFile(path.join(dataDir,"sources.json"),"utf8");
  const blocker=path.join(dataDir,"sources.json.tmp");await fs.mkdir(blocker);
  await assert.rejects(manager.remove(saved.id),e=>e.statusCode===503&&e.message==="model_source_remove_failed");
  assert.equal((await manager.resolve(saved.id)).apiKey,"synthetic_retained_key");
  assert.equal(manager.get(saved.id).revision,saved.revision);
  assert.equal(await fs.readFile(path.join(dataDir,"sources.json"),"utf8"),before);
  await fs.rmdir(blocker);
  assert.deepEqual(await manager.remove(saved.id),{removed:true});
  assert.equal(await vault.has(saved.id),false);assert.deepEqual(await manager.list(),[]);
});

test("partial credential deletion is restored and rollback failure is explicit",async t=>{
  const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});
  const {id}=await manager.upsert(source({credential:"synthetic_partial_key"}));
  const realRemove=vault.remove;
  vault.remove=async id=>{await realRemove(id);throw Error("synthetic_private_removal_error");};
  await assert.rejects(manager.remove(id),e=>e.message==="credential_store_unavailable");
  assert.equal((await manager.resolve(id)).apiKey,"synthetic_partial_key");
  vault.set=async()=>{throw Error("synthetic_private_restore_error");};
  await assert.rejects(manager.remove(id),e=>e.statusCode===503&&e.message==="model_source_rollback_failed");
  assert.equal(manager.get(id).revision,1);assert.equal(await vault.has(id),false);
});

test("protected-vault interface stores only protected bytes and reads through injected transform",async t=>{
  const dataDir=await temp(t),key=crypto.randomBytes(32),calls=[];
  const transform=async(operation,data)=>{
    calls.push(operation);
    if(operation==="protect"){const nonce=crypto.randomBytes(12),cipher=crypto.createCipheriv("aes-256-gcm",key,nonce);const encrypted=Buffer.concat([cipher.update(Buffer.from(data,"base64")),cipher.final()]);return Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString("base64");}
    const bytes=Buffer.from(data,"base64"),decipher=crypto.createDecipheriv("aes-256-gcm",key,bytes.subarray(0,12));decipher.setAuthTag(bytes.subarray(12,28));return Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString("base64");
  };
  const vault=createProtectedVault({directory:path.join(dataDir,"credentials"),transform});
  const manager=createModelSources({dataDir,vault}),secret="synthetic_protected_"+crypto.randomBytes(20).toString("hex");
  const saved=await manager.upsert(source({credential:secret})); const id=saved.id; assert.equal(saved.credentialStorage,"protected");
  const disk=await fs.readFile(path.join(dataDir,"credentials",id+".dpapi"),"utf8");assert.ok(!disk.includes(secret));assert.ok(!disk.includes(Buffer.from(secret).toString("base64")));
  assert.equal((await manager.resolve(id)).apiKey,secret);assert.deepEqual(calls,["protect","unprotect"]);
  await manager.remove(id);assert.equal((await fs.readdir(path.join(dataDir,"credentials"))).length,0);
});

test("credential store failures never expose a private error string",async t=>{
  const secret="synthetic_private_failure_text",vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});
  const {id}=await manager.upsert(source());
  vault.get=async()=>{throw Object.assign(Error(secret),{statusCode:503});};
  await assert.rejects(manager.resolve(id),err=>err.message==="credential_store_unavailable"&&!String(err).includes(secret));
});

test("upsert reserves a source before queued vault work and through final public projection",async t=>{
  const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});
  const {id}=await manager.upsert(source({credential:"synthetic_before"}));
  const realSet=vault.set,realHas=vault.has;
  let setEntered,releaseSet,projectionEntered,releaseProjection,blockProjection=false;
  const entered=new Promise(r=>{setEntered=r;}),projected=new Promise(r=>{projectionEntered=r;});
  vault.set=async(id,value)=>{setEntered();await new Promise(r=>{releaseSet=r;});await realSet(id,value);blockProjection=true;};
  vault.has=async id=>{if(blockProjection){projectionEntered();await new Promise(r=>{releaseProjection=r;});}return realHas(id);};
  const saving=manager.upsert(source({id,credential:"synthetic_after"}));
  const mutating=e=>e.statusCode===409&&e.message==="model_source_mutating";
  assert.throws(()=>manager.get(id),mutating);
  await assert.rejects(manager.resolve(id),mutating);
  await entered;assert.throws(()=>manager.get(id),mutating);releaseSet();
  await projected;assert.throws(()=>manager.get(id),mutating);await assert.rejects(manager.resolve(id),mutating);
  blockProjection=false;releaseProjection();await saving;
  assert.equal(manager.get(id).revision,2);assert.equal((await manager.resolve(id)).apiKey,"synthetic_after");
});

test("mutation reservation counts multiple queued edits and releases after failures",async t=>{
  const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});const {id}=await manager.upsert(source({credential:"synthetic_0"}));
  const realSet=vault.set;let entered,release,count=0;
  const secondEntered=new Promise(r=>{entered=r;});
  vault.set=async(id,value)=>{count++;if(count===2){entered();await new Promise(r=>{release=r;});}return realSet(id,value);};
  const first=manager.upsert(source({id,credential:"synthetic_1"}));
  const second=manager.upsert(source({id,credential:"synthetic_2"}));
  await first;assert.throws(()=>manager.get(id),/model_source_mutating/);
  await secondEntered;release();await second;assert.equal(manager.get(id).revision,3);
  vault.set=async()=>{throw Error("synthetic_failure");};
  await assert.rejects(manager.upsert(source({id,credential:"synthetic_3"})),/credential_store_unavailable/);
  assert.equal(manager.get(id).revision,3);
});

test("remove reserves immediately during slow credential deletion",async t=>{
  const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});const {id}=await manager.upsert(source({credential:"synthetic_delete"}));
  const realRemove=vault.remove;let entered,release;
  const pending=new Promise(r=>{entered=r;});
  vault.remove=async id=>{entered();await new Promise(r=>{release=r;});return realRemove(id);};
  const removal=manager.remove(id);assert.throws(()=>manager.get(id),/model_source_mutating/);await assert.rejects(manager.resolve(id),/model_source_mutating/);
  await pending;release();await removal;assert.throws(()=>manager.get(id),/model_source_not_found/);
});

test("close rejects new access and drains a slow mutation before clearing its memory vault",async t=>{
  const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});const {id}=await manager.upsert(source());
  const realSet=vault.set;let entered,release;
  const pending=new Promise(r=>{entered=r;});
  vault.set=async(id,value)=>{entered();await new Promise(r=>{release=r;});return realSet(id,value);};
  const saving=manager.upsert(source({id,credential:"synthetic_close"}));await pending;
  let closed=false;const closing=manager.close().then(()=>{closed=true;});
  assert.equal(closed,false);assert.throws(()=>manager.get(id),/model_sources_closed/);
  await assert.rejects(manager.resolve(id),/model_sources_closed/);await assert.rejects(manager.upsert(source()),/model_sources_closed/);await assert.rejects(manager.list(),/model_sources_closed/);
  release();await saving;await closing;await manager.close();assert.equal(await vault.has(id),false);
});

test("a resolve already reading credentials cannot return across a later mutation reservation",async t=>{
  const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});const {id}=await manager.upsert(source({credential:"synthetic_original"}));
  const realGet=vault.get;let entered,release,reads=0;
  const pending=new Promise(r=>{entered=r;});
  vault.get=async id=>{if(++reads===1){entered();await new Promise(r=>{release=r;});}return realGet(id);};
  const resolving=manager.resolve(id);const result=resolving.catch(err=>err);
  await pending;const saving=manager.upsert(source({id,credential:"synthetic_rotated"}));release();
  const error=await result;assert.equal(error.message,"model_source_mutating");assert.equal(error.statusCode,409);
  await saving;assert.equal((await manager.resolve(id)).apiKey,"synthetic_rotated");
});

test("Windows CurrentUser DPAPI round trip with generated synthetic credential",{skip:process.platform!=="win32"||process.env.MH_DPAPI_LIVE!=="1"},async t=>{
  const dataDir=await temp(t),manager=createModelSources({dataDir}),secret="synthetic_dpapi_"+crypto.randomBytes(32).toString("hex");
  const saved=await manager.upsert(source({credential:secret})); const id=saved.id;assert.equal(saved.credentialStorage,"protected");assert.equal((await manager.resolve(id)).apiKey,secret);
  const encrypted=await fs.readFile(path.join(dataDir,"credentials",id+".dpapi"),"utf8");assert.ok(!encrypted.includes(secret));assert.ok(!encrypted.includes(Buffer.from(secret).toString("base64")));
  const restarted=createModelSources({dataDir});assert.equal((await restarted.resolve(id)).apiKey,secret);await restarted.remove(id);assert.equal((await fs.readdir(path.join(dataDir,"credentials"))).length,0);
});

test("discovery requests the configured catalog with API-specific literal credentials and returns only model metadata",async t=>{
  const dataDir=await temp(t),requests=[];
  const manager=createModelSources({dataDir,vault:createMemoryVault(),fetchImpl:async(url,options)=>{
    requests.push({url,options});
    return Response.json({data:[{id:"a",display_name:"Model A",private:"discard"},{id:"a",name:"duplicate"},{id:"b",name:"Model B"},{id:"bad\ncontrol"},{id:42}]});
  }});
  for(const api of ["openai-completions","openai-responses","anthropic-messages"]){
    const result=await manager.discover({baseUrl:"http://127.0.0.1:43210/v1/",api,credential:"synthetic_catalog_key"});
    assert.deepEqual(result,{models:[{id:"a",name:"Model A"},{id:"b",name:"Model B"}],catalogOnly:true});
  }
  for(const {url,options} of requests){assert.equal(url,"http://127.0.0.1:43210/v1/models");assert.equal(options.method,"GET");assert.equal(options.redirect,"error");}
  assert.equal(requests[0].options.headers.authorization,"Bearer synthetic_catalog_key");
  assert.equal(requests[2].options.headers["x-api-key"],"synthetic_catalog_key");
  assert.equal(requests[2].options.headers["anthropic-version"],"2023-06-01");
  assert.equal(requests[2].options.headers.authorization,undefined);
  assert.deepEqual(await manager.list(),[]);assert.deepEqual(await fs.readdir(dataDir),[]);
});

test("discovery validates temporary inputs before any network request",async t=>{
  let calls=0;
  const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault(),fetchImpl:async()=>{calls++;return Response.json({data:[]});}});
  const valid={baseUrl:"https://example.invalid/v1",api:"openai-completions"};
  for(const body of [{...valid,baseUrl:"http://example.invalid/v1"},{...valid,baseUrl:"https://user:pass@example.invalid/v1"},{...valid,baseUrl:"https://example.invalid/v1?key=x"},{...valid,api:"unknown"},{...valid,credential:null},{...valid,credential:"a\nb"},{...valid,credential:{}},{...valid,sourceId:"saved-secret"}]){
    await assert.rejects(manager.discover(body),e=>e.statusCode===400);
  }
  assert.equal(calls,0);
  assert.deepEqual(await manager.discover(valid),{models:[],catalogOnly:true});
  assert.equal(calls,1);
});

test("discovery suppresses upstream error bodies and transport exceptions",async t=>{
  const secret="synthetic_hidden_error";
  for(const status of [301,401,403,429,500]){
    const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault(),fetchImpl:async()=>new Response(secret,{status})});
    await assert.rejects(manager.discover({baseUrl:"https://example.invalid",api:"openai-completions"}),e=>e.statusCode===502&&!String(e).includes(secret));
  }
  const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault(),fetchImpl:async()=>{throw Error(secret);}});
  await assert.rejects(manager.discover({baseUrl:"https://example.invalid",api:"openai-completions"}),/model_discovery_unavailable/);
});

test("discovery rejects upstream API Key echoes in model IDs or names without altering selected IDs",async t=>{
  const secret="synthetic_catalog_echo_key";
  for(const row of [{id:secret},{id:"valid-model",display_name:`Model ${secret}`},{id:`prefix-${secret}-suffix`,name:"Model"}]){
    const dataDir=await temp(t),manager=createModelSources({dataDir,vault:createMemoryVault(),fetchImpl:async()=>Response.json({data:[row]})});
    await assert.rejects(manager.discover({baseUrl:"https://example.invalid/v1",api:"openai-completions",credential:secret}),e=>
      e.statusCode===502&&e.message==="model_discovery_invalid_response"&&!String(e.stack).includes(secret));
    assert.deepEqual(await manager.list(),[]);assert.deepEqual(await fs.readdir(dataDir),[]);
  }
});

test("discovery bounds response bytes and model count and rejects malformed catalogs",async t=>{
  const responses=[
    ()=>new Response("{}",{headers:{"content-length":String(2*1024*1024+1)}}),
    ()=>new Response(" ".repeat(2*1024*1024+1)),
    ()=>Response.json({data:Array.from({length:1001},(_,i)=>({id:String(i)}))}),
    ()=>new Response("not-json"),()=>Response.json({models:{}}),
  ];
  for(const response of responses){
    const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault(),fetchImpl:async()=>response()});
    await assert.rejects(manager.discover({baseUrl:"https://example.invalid",api:"openai-completions"}),e=>e.statusCode===502&&/^model_discovery_(too_large|invalid_response)$/.test(e.message));
  }
});

test("discovery deadline covers headers and stalled response bodies",async t=>{
  for(const stalledBody of [false,true]){
    let signal;
    const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault(),discoveryTimeoutMs:15,fetchImpl:async(_,options)=>{
      signal=options.signal;
      return stalledBody?new Response(new ReadableStream({start(){}})):new Promise(()=>{});
    }});
    await assert.rejects(manager.discover({baseUrl:"https://example.invalid",api:"openai-completions"}),e=>e.statusCode===504&&e.message==="model_discovery_timeout");
    assert.equal(signal.aborted,true);
  }
});

test("real loopback discovery fetches the catalog and never follows a redirect carrying credentials",async t=>{
  const http=require("node:http");
  let redirected=false,requests=0;
  const server=http.createServer((req,res)=>{
    requests++;
    assert.equal(req.url,"/v1/models");
    assert.equal(req.headers.authorization,"Bearer synthetic_loopback_catalog");
    if(redirected){res.writeHead(302,{location:"/credential-leak"});res.end();return;}
    res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({data:[{id:"local-model"}]}));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault()});
  const body={baseUrl:`http://127.0.0.1:${server.address().port}/v1`,api:"openai-completions",credential:"synthetic_loopback_catalog"};
  assert.deepEqual(await manager.discover(body),{models:[{id:"local-model",name:"local-model"}],catalogOnly:true});
  redirected=true;
  await assert.rejects(manager.discover(body),/model_discovery_unavailable/);
  assert.equal(requests,2);
});

test("closing aborts pending catalog headers or body and never returns a late catalog",async t=>{
  for(const stalledBody of [false,true]){
    let signal,entered;
    const started=new Promise(resolve=>{entered=resolve;});
    const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault(),fetchImpl:async(_,options)=>{
      signal=options.signal;entered();
      return stalledBody?new Response(new ReadableStream({start(){}})):new Promise(()=>{});
    }});
    const pending=manager.discover({baseUrl:"https://example.invalid",api:"openai-completions",credential:"synthetic_closing"});
    const result=pending.catch(error=>error);
    await started;await manager.close();
    assert.equal(signal.aborted,true);
    const error=await result;assert.equal(error.message,"model_sources_closed");assert.equal(error.statusCode,409);
    await assert.rejects(manager.discover({baseUrl:"https://example.invalid",api:"openai-completions"}),/model_sources_closed/);
  }
});

test("editing discovery reuses only the exact saved connection Key without changing its model selection",async t=>{
  const vault=createMemoryVault(),requests=[];
  const manager=createModelSources({dataDir:await temp(t),vault,fetchImpl:async(url,options)=>{
    requests.push({url,options});return Response.json({data:[{id:"catalog-a"},{id:"catalog-b"}]});
  }});
  const saved=await manager.upsert(source({credential:"synthetic_saved_catalog"}));
  const result=await manager.discover({sourceConnectionId:saved.id,baseUrl:saved.baseUrl+"/",api:saved.api});
  assert.deepEqual(result,{models:[{id:"catalog-a",name:"catalog-a"},{id:"catalog-b",name:"catalog-b"}],catalogOnly:true});
  assert.equal(requests.length,1);assert.equal(requests[0].url,saved.baseUrl+"/models");
  assert.equal(requests[0].options.headers.authorization,"Bearer synthetic_saved_catalog");
  assert.deepEqual(manager.get(saved.id).models,saved.models);assert.equal(manager.get(saved.id).revision,saved.revision);
  assert.ok(!JSON.stringify(result).includes("synthetic_saved_catalog"));
});

test("saved discovery refuses changed endpoint or protocol before reading the Key or making a request",async t=>{
  const vault=createMemoryVault();let calls=0,reads=0;
  const manager=createModelSources({dataDir:await temp(t),vault,fetchImpl:async()=>{calls++;return Response.json({data:[]});}});
  const saved=await manager.upsert(source({credential:"synthetic_bound_catalog"}));
  vault.get=async()=>{reads++;throw Error("synthetic_key_must_not_be_read");};
  for(const changed of [{baseUrl:saved.baseUrl+"/different"},{baseUrl:"https://other.invalid/v1"},{api:"openai-responses"},{api:"anthropic-messages"}]){
    await assert.rejects(manager.discover({sourceConnectionId:saved.id,baseUrl:saved.baseUrl,api:saved.api,...changed}),
      e=>e.statusCode===409&&e.message==="credential_reentry_required");
  }
  await assert.rejects(manager.discover({sourceConnectionId:"missing-source",baseUrl:saved.baseUrl,api:saved.api}),
    e=>e.statusCode===404&&e.message==="model_source_not_found");
  assert.equal(calls,0);assert.equal(reads,0);
});

test("explicit discovery credential takes precedence and permits an intentionally changed endpoint and protocol",async t=>{
  const vault=createMemoryVault(),requests=[];
  const manager=createModelSources({dataDir:await temp(t),vault,fetchImpl:async(url,options)=>{
    requests.push({url,options});return Response.json({data:[]});
  }});
  const saved=await manager.upsert(source({credential:"synthetic_old_catalog"}));
  const realGet=vault.get;let reads=0;vault.get=async id=>{reads++;return realGet(id);};
  await manager.discover({sourceConnectionId:saved.id,baseUrl:"https://changed.invalid/v2",api:"anthropic-messages",credential:"synthetic_explicit_catalog"});
  assert.equal(reads,0);assert.equal(requests.length,1);assert.equal(requests[0].url,"https://changed.invalid/v2/models");
  assert.equal(requests[0].options.headers["x-api-key"],"synthetic_explicit_catalog");
  assert.equal(requests[0].options.headers.authorization,undefined);
  assert.equal(await realGet(saved.id),"synthetic_old_catalog");assert.equal(manager.get(saved.id).revision,saved.revision);
  for(const credential of ["",null,"bad\nkey"]){
    await assert.rejects(manager.discover({sourceConnectionId:saved.id,baseUrl:saved.baseUrl,api:saved.api,credential}),
      e=>e.statusCode===400&&e.message==="invalid_model_source_credential");
  }
  assert.equal(requests.length,1);
});

test("saved discovery sanitizes an echoed saved Key just like a temporary entered Key",async t=>{
  const secret="synthetic_saved_echo";
  const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault(),fetchImpl:async()=>Response.json({data:[{id:"valid",name:secret}]})});
  const saved=await manager.upsert(source({credential:secret}));
  await assert.rejects(manager.discover({sourceConnectionId:saved.id,baseUrl:saved.baseUrl,api:saved.api}),
    e=>e.statusCode===502&&e.message==="model_discovery_invalid_response"&&!String(e.stack).includes(secret));
});

test("saved discovery cannot read through a mutation reservation or return a catalog across a completed edit",async t=>{
  let entered,release,calls=0;
  const started=new Promise(r=>{entered=r;});
  const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault(),fetchImpl:async()=>{
    calls++;entered();return new Promise(r=>{release=()=>r(Response.json({data:[{id:"stale-catalog"}]}));});
  }});
  const saved=await manager.upsert(source({credential:"synthetic_catalog_before"}));
  const body={sourceConnectionId:saved.id,baseUrl:saved.baseUrl,api:saved.api};
  const discovering=manager.discover(body);const result=discovering.catch(e=>e);
  await started;
  const saving=manager.upsert(source({id:saved.id,name:"Edited connection"}));
  await assert.rejects(manager.discover(body),e=>e.statusCode===409&&e.message==="model_source_mutating");
  await saving;release();
  const error=await result;assert.equal(error.statusCode,409);assert.equal(error.message,"model_source_mutating");
  assert.equal(calls,1);assert.equal(manager.get(saved.id).revision,saved.revision+1);
});

test("saved discovery waiting for private resolve cannot send a Key across a later mutation",async t=>{
  const vault=createMemoryVault();let calls=0,entered,release,reads=0;
  const started=new Promise(r=>{entered=r;});
  const manager=createModelSources({dataDir:await temp(t),vault,fetchImpl:async()=>{calls++;return Response.json({data:[]});}});
  const saved=await manager.upsert(source({credential:"synthetic_resolve_before"}));
  const realGet=vault.get;
  vault.get=async id=>{if(++reads===1){entered();await new Promise(r=>{release=r;});}return realGet(id);};
  const discovering=manager.discover({sourceConnectionId:saved.id,baseUrl:saved.baseUrl,api:saved.api});
  const result=discovering.catch(e=>e);
  await started;const saving=manager.upsert(source({id:saved.id,credential:"synthetic_resolve_after"}));release();
  const error=await result;assert.equal(error.message,"model_source_mutating");assert.equal(error.statusCode,409);
  await saving;assert.equal(calls,0);
});

test("closing aborts discovery immediately even while its private resolve waits for the vault",{timeout:3000},async t=>{
  const vault=createMemoryVault();let calls=0,entered,release;
  const started=new Promise(r=>{entered=r;});
  const manager=createModelSources({dataDir:await temp(t),vault,fetchImpl:async()=>{calls++;return Response.json({data:[]});}});
  const saved=await manager.upsert(source({credential:"synthetic_resolve_close"}));
  const realGet=vault.get;
  vault.get=async id=>{entered();await new Promise(r=>{release=r;});return realGet(id);};
  const discovering=manager.discover({sourceConnectionId:saved.id,baseUrl:saved.baseUrl,api:saved.api});
  const result=discovering.catch(e=>e);
  await started;const closing=manager.close();
  try {
    const error=await result;assert.equal(error.message,"model_sources_closed");assert.equal(error.statusCode,409);
    assert.equal(calls,0);
  } finally {release();await closing;}
  assert.equal(calls,0);assert.equal(await vault.has(saved.id),false);
});

test("metadata listing is a private-store-free deep copy and respects mutation reservations and close",async t=>{
  const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});
  const saved=await manager.upsert(source({credential:"synthetic_metadata_key"}));
  const realHas=vault.has,realGet=vault.get;
  vault.has=vault.get=async()=>{throw Error("private_store_must_not_be_read");};
  const metadata=manager.listMetadata();
  assert.equal(metadata[0].revision,saved.revision);assert.equal(metadata[0].models[0].id,"model-a");
  assert.equal(Object.hasOwn(metadata[0],"hasCredential"),false);assert.equal(JSON.stringify(metadata).includes("synthetic_metadata_key"),false);
  metadata[0].models[0].id="changed";assert.equal(manager.get(saved.id).models[0].id,"model-a");
  vault.has=realHas;vault.get=realGet;
  const saving=manager.upsert(source({id:saved.id,name:"Changed"}));
  assert.throws(()=>manager.listMetadata(),e=>e.message==="model_source_mutating"&&e.statusCode===409);
  await saving;await manager.close();assert.throws(()=>manager.listMetadata(),/model_sources_closed/);
});

test("credential status checks only local availability and returns no Key-derived value",async t=>{
  let requests=0;
  const manager=createModelSources({dataDir:await temp(t),vault:createMemoryVault(),fetchImpl:async()=>{requests++;throw Error("no_network_allowed");}});
  const empty=await manager.upsert(source());
  assert.deepEqual(await manager.checkCredential(empty.id,{revision:empty.revision}),{available:false,credentialStorage:"none",revision:empty.revision});
  const saved=await manager.upsert(source({id:empty.id,credential:"synthetic_status_key"}));
  const status=await manager.checkCredential(saved.id,{revision:saved.revision});
  assert.deepEqual(status,{available:true,credentialStorage:"memory",revision:saved.revision});
  assert.equal(JSON.stringify(status).includes("synthetic_status_key"),false);assert.equal(requests,0);
  await assert.rejects(manager.checkCredential(saved.id,{revision:1}),e=>e.statusCode===409&&e.message==="model_source_revision_changed");
  await assert.rejects(manager.checkCredential(saved.id,{revision:"2"}),e=>e.statusCode===400);
  await assert.rejects(manager.checkCredential(saved.id,{credential:"synthetic_must_not_accept"}),e=>e.statusCode===400);
  await assert.rejects(manager.checkCredential("unknown"),e=>e.statusCode===404);
  await manager.close();await assert.rejects(manager.checkCredential(saved.id),/model_sources_closed/);
});

test("credential status waiting on the vault cannot report success across mutation or close",async t=>{
  for(const action of ["mutation","close"]){
    const vault=createMemoryVault(),manager=createModelSources({dataDir:await temp(t),vault});
    const saved=await manager.upsert(source({credential:"synthetic_status_before"}));
    const original=vault.get;let entered,release,reads=0;
    const started=new Promise(resolve=>{entered=resolve;});
    vault.get=async id=>{if(++reads===1){entered();await new Promise(resolve=>{release=resolve;});}return original(id);};
    const checking=manager.checkCredential(saved.id,{revision:saved.revision});const result=checking.catch(error=>error);
    await started;
    const changing=action==="mutation"?manager.upsert(source({id:saved.id,credential:"synthetic_status_after"})):manager.close();
    release();const error=await result;
    assert.equal(error.statusCode,409);assert.equal(error.message,action==="mutation"?"model_source_mutating":"model_sources_closed");
    await changing;
  }
});

test("protected record diagnostics retain the original error code but never return private record content",async t=>{
  const dataDir=await temp(t),vault=createProtectedVault({directory:path.join(dataDir,"credentials")}),manager=createModelSources({dataDir,vault});
  const saved=await manager.upsert(source());
  await fs.mkdir(path.join(dataDir,"credentials"),{recursive:true});
  const file=path.join(dataDir,"credentials",saved.id+".dpapi"),privateValue="synthetic_private_invalid_record";
  await fs.writeFile(file,privateValue);
  await assert.rejects(manager.checkCredential(saved.id,{revision:saved.revision}),e=>{
    assert.equal(e.message,"protected_store_unavailable");assert.equal(e.statusCode,503);
    assert.deepEqual(e.credentialFailure,{operation:"read",reason:"record_invalid"});
    assert.equal(JSON.stringify(e).includes(privateValue),false);assert.equal(String(e.stack).includes(privateValue),false);return true;
  });
  assert.equal(await fs.readFile(file,"utf8"),privateValue,"diagnosis must not rewrite or remove unreadable credentials");
});

test("protected transform diagnostics preserve only fixed whitelisted fields through saving and resolving",async t=>{
  const dataDir=await temp(t),privateValue="synthetic_private_process_error";
  const vault=createProtectedVault({directory:path.join(dataDir,"credentials"),transform:async()=>{
    throw Object.assign(Error("protected_store_unavailable"),{credentialFailure:{operation:"protect",reason:"timeout",stderr:privateValue}});
  }});
  const manager=createModelSources({dataDir,vault});
  await assert.rejects(manager.upsert(source({credential:privateValue})),e=>{
    assert.equal(e.message,"protected_store_unavailable");assert.equal(e.statusCode,503);
    assert.deepEqual(e.credentialFailure,{operation:"protect",reason:"timeout"});
    assert.equal(JSON.stringify(e).includes(privateValue),false);return true;
  });
  assert.deepEqual(await manager.list(),[]);
  await assert.rejects(runDpapi("invalid","synthetic"),e=>e.message==="protected_store_unavailable"&&e.credentialFailure.reason==="invalid_operation");
});

test("public credential error projection never copies unrecognized or private diagnostic fields",()=>{
  const error=Object.assign(Error("protected_store_unavailable"),{credentialFailure:{operation:"unprotect",reason:"process_failed",stderr:"synthetic_private_text"}});
  const projected=publicCredentialFailure(error);
  assert.deepEqual(projected,{operation:"unprotect",reason:"process_failed"});
  projected.reason="changed";assert.equal(error.credentialFailure.reason,"process_failed");
  for(const bad of [Error("synthetic_private_error"),{message:"protected_store_unavailable",credentialFailure:{operation:"synthetic_private_text",reason:"process_failed"}},
    {message:"protected_store_unavailable",credentialFailure:{operation:"unprotect",reason:"synthetic_private_text"}}]) assert.equal(publicCredentialFailure(bad),null);
});

test("real Windows DPAPI credential status after restart and corrupted ciphertext diagnostic",{skip:process.platform!=="win32"||process.env.MH_DPAPI_LIVE!=="1"},async t=>{
  const dataDir=await temp(t),manager=createModelSources({dataDir}),secret="synthetic_dpapi_status_"+crypto.randomBytes(32).toString("hex");
  const saved=await manager.upsert(source({credential:secret}));await manager.close();
  const restarted=createModelSources({dataDir});
  assert.deepEqual(await restarted.checkCredential(saved.id,{revision:saved.revision}),{available:true,credentialStorage:"protected",revision:saved.revision});
  const file=path.join(dataDir,"credentials",saved.id+".dpapi");
  const invalid={version:1,protection:"windows-dpapi-current-user",ciphertext:Buffer.from("synthetic-invalid-dpapi-bytes").toString("base64")};
  await fs.writeFile(file,JSON.stringify(invalid));
  await assert.rejects(restarted.checkCredential(saved.id,{revision:saved.revision}),e=>{
    assert.equal(e.message,"protected_store_unavailable");assert.equal(e.statusCode,503);
    assert.deepEqual(e.credentialFailure,{operation:"unprotect",reason:"process_failed"});
    assert.equal(JSON.stringify(e).includes(secret),false);assert.equal(JSON.stringify(e).includes(invalid.ciphertext),false);return true;
  });
  assert.deepEqual(JSON.parse(await fs.readFile(file,"utf8")),invalid);await restarted.close();
});
