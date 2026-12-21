"use strict";
// Real isolated loopback HTTP, synthetic credentials. Not provider authentication.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createRelay} = require("../lib/relay");
const {createAppServer} = require("../lib/http");

test("credential status is same-origin, revision-bound, local-only and never returns credential material", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-credential-status-http-"));
  const secrets = new Map(); let reads = 0; let failure = null;
  const secret = "synthetic-credential-never-return-this";
  const vault = {storage:"memory", async has(id) {return secrets.has(id);},
    async get(id) {reads++; if (failure) throw failure; return secrets.get(id) || null;},
    async set(id, value) {secrets.set(id,value);}, async remove(id) {secrets.delete(id);} };
  const scanner = {peek:()=>[], scan:async()=>[], scanHarnessesAsync:async()=>[],
    status:()=>({scanning:false}), subscribe:()=>()=>{}, isFile:async()=>false,
    commandFor:async()=>null, resolveEngine:async()=>null, close:async()=>{}};
  let engineCalls=0;
  const deny=()=>{engineCalls++; throw Error("ENGINE_CREATION_FORBIDDEN");};
  const relay=createRelay({dataDir:dir,noModelCalls:true,modelSourceVault:vault,
    skillRoots:[],mcpSources:[],artifactTimer:false,schedules:{timer:false},
    engineScanner:scanner,harnessScanner:scanner,resolveEngines:()=>[],createPi:deny,createCodex:deny,createGrok:deny});
  const server=createAppServer({relay,publicDir:dir,port:0,noModelCalls:true});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); await relay.close();
    assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-credential-status-http-")); fs.rmSync(dir,{recursive:true});});
  const origin=`http://127.0.0.1:${server.address().port}`;
  const source=await relay.modelSources.upsert({name:"Synthetic",kind:"openai-compatible",executionTopology:"unknown",
    baseUrl:"http://127.0.0.1:9/v1",api:"openai-completions",models:[{id:"synthetic"}],credential:secret});
  const endpoint=`${origin}/api/model-sources/${source.id}/credential-status`;
  const call=(body,headerOrigin=origin)=>fetch(endpoint,{method:"POST",headers:{"content-type":"application/json",...(headerOrigin?{origin:headerOrigin}:{})},body:JSON.stringify(body)});
  assert.equal((await call({revision:source.revision},null)).status,403);
  assert.equal((await call({revision:source.revision},"https://foreign.invalid")).status,403);
  assert.equal(reads,0);
  let response=await call({revision:source.revision});
  assert.equal(response.status,200);
  assert.match(response.headers.get("cache-control"),/no-store/);
  let text=await response.text(); assert.equal(text.includes(secret),false);
  assert.deepEqual(JSON.parse(text),{available:true,credentialStorage:"memory",revision:source.revision,authenticationValidated:false,inferenceValidated:false});
  const readsBeforeBad=reads;
  for(const body of [{},{revision:0},{revision:source.revision,credential:secret},{revision:"1"},null]) assert.equal((await call(body)).status,400);
  assert.equal((await call({revision:source.revision+1})).status,409);
  assert.equal(reads,readsBeforeBad);
  failure=Object.assign(new Error("protected_store_unavailable"),{status:503,statusCode:503,
    credentialFailure:{operation:"unprotect",reason:"timeout",stderr:secret,path:secret}});
  response=await call({revision:source.revision}); assert.equal(response.status,503); text=await response.text();
  assert.equal(text.includes(secret),false);
  assert.deepEqual(JSON.parse(text),{error:"protected_store_unavailable",credentialFailure:{operation:"unprotect",reason:"timeout"}});
  failure=Object.assign(new Error("protected_store_unavailable"),{status:503,statusCode:503,
    credentialFailure:{operation:secret,reason:secret}});
  response=await call({revision:source.revision}); assert.equal(response.status,503); text=await response.text();
  assert.equal(text.includes(secret),false); assert.deepEqual(JSON.parse(text),{error:"protected_store_unavailable"});
  assert.equal(engineCalls,0);
});
