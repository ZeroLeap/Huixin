"use strict";
// Actual HTTP boundary only. The update handler records routing, never installs software.
const {test}=require("node:test"),assert=require("node:assert/strict");
const {createAppServer}=require(process.env.MH_CLI_HTTP_MODULE||"../lib/http");
async function service(t){
 const calls=[];
 const relay={_backendServices:true,updateCli:async (id,options)=>{calls.push({id,...options});return {ok:true,id};},checkCliUpdates:async()=>[]};
 const server=createAppServer({relay,port:0,noModelCalls:true});
 await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
 const origin="http://127.0.0.1:"+server.address().port;
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const call=async(method,body,requestOrigin=origin,suffix="")=>{
  const response=await fetch(origin+"/api/cli/update"+suffix,{method,headers:{...(requestOrigin===null?{}:{origin:requestOrigin}),...(body===undefined?{}:{"content-type":"application/json"})},body:body===undefined?undefined:JSON.stringify(body)});
  await response.text();return response.status;
 };
 return{calls,origin,call};
}
test("CLI update requires exact origin before routing any installer request",async t=>{
 const s=await service(t);
 for(const origin of [null,"https://untrusted.invalid","http://127.0.0.1:1","http://localhost:1"])assert.equal(await s.call("POST",{id:"codex"},origin),403);
 assert.deepEqual(s.calls,[]);
});
test("CLI update rejects unsupported methods, queries and injected fields",async t=>{
 const s=await service(t);
 assert.equal(await s.call("GET"),405);
 assert.equal(await s.call("DELETE"),405);
 assert.equal(await s.call("POST",{id:"codex"},s.origin,"?command=untrusted"),400);
 for(const body of [null,[],{},"codex",{id:2},{id:"../codex"},{id:"codex",command:"untrusted"},{id:"codex",args:["untrusted"]},{id:"codex",cleanupOnly:false},{id:"codex",cleanupOnly:"true"}])assert.equal(await s.call("POST",body),400);
 assert.deepEqual(s.calls,[]);
});
test("valid CLI update routes only the selected identifier once",async t=>{
 const s=await service(t);assert.equal(await s.call("POST",{id:"codex"}),200);assert.deepEqual(s.calls,[{id:"codex"}]);
});
test("cleanup-only intent is forwarded explicitly without installer parameters",async t=>{
 const s=await service(t);assert.equal(await s.call("POST",{id:"codex",cleanupOnly:true}),200);assert.deepEqual(s.calls,[{id:"codex",cleanupOnly:true}]);
});
