"use strict";
// Entirely synthetic discovery/protocol: no real CLI, auth, filesystem data or model.
const { test } = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const { EventEmitter } = require("node:events");
const { catalogEntry, createHarnessScanner, syncHarnessRows } = require("../lib/harnesses");
const { createEngineRegistry } = require("../lib/engines");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const binary = path.resolve("synthetic-native/agy.exe"), external = path.resolve("synthetic-native/custom-server.exe");
const shim = path.resolve(__dirname, "../lib/agy-acp-shim.js");
const row = () => ({ ...catalogEntry("antigravity"), found:true, command:binary, args:["acp"], acpCommand:binary, acpArgs:["acp"] });

test("Antigravity discovery selects native acp even when an old sidecar exists", async t => {
 const item={...catalogEntry("antigravity"),bins:[],knownPaths:[binary],acpKnownPaths:[external]},calls=[];
 const scanner=createHarnessScanner({catalog:[item],readLocalAuth:false,platform:"win32",env:{PATH:""},fs:{promises:{async stat(file){assert.ok([binary,external].includes(file));return{isFile:()=>true};}}},spawn(command,args){calls.push([command,args]);const c=new EventEmitter();c.stdout=new EventEmitter();c.stderr=new EventEmitter();c.kill=()=>true;queueMicrotask(()=>{c.stdout.emit("data",Buffer.from("synthetic-version"));c.emit("close",0);});return c;}});
 t.after(()=>scanner.close());const [result]=await scanner.scanHarnessesAsync(true);
 assert.equal(result.acpCommand,binary);assert.deepEqual(result.args,["acp"]);assert.deepEqual(result.acpArgs,["acp"]);
 assert.deepEqual(calls,[[binary,["--version"]]]);
});

test("new AGy connection uses native command and args, heals obsolete internal bridges, and keeps custom external servers unchanged",()=>{
 const fresh=syncHarnessRows({},[row()]).connections.antigravity;assert.equal(fresh.command,binary);assert.deepEqual(fresh.args,["acp"]);
 for(const cur of [
  {id:"antigravity",protocol:"acp",command:external,args:["--custom"]},
  {id:"antigravity",protocol:"acp",command:binary,args:[]},
 ]){const next=syncHarnessRows({antigravity:cur},[row()],{preserveConfigured:true}).connections.antigravity;
 assert.equal(next.command,cur.command);assert.deepEqual(next.args,cur.args);assert.equal(next.acpCommand,cur.acpCommand||null);assert.deepEqual(next.acpArgs,cur.acpArgs??null);}
 for(const obsolete of [
  {id:"antigravity",protocol:"acp",command:binary,args:[],acpCommand:process.execPath,acpArgs:[shim]},
  {id:"antigravity",protocol:"acp",command:binary,args:[],acpCommand:path.resolve("synthetic-native/agy_acp_server.exe"),acpArgs:[]},
  {id:"antigravity",protocol:"acp",command:binary,args:[],acpCommand:path.resolve("synthetic-native/agy-acp-server.exe"),acpArgs:[]},
  {id:"antigravity",protocol:"acp",command:binary,args:[],acpCommand:binary,acpArgs:[]},
 ]){const healed=syncHarnessRows({antigravity:obsolete},[row()],{preserveConfigured:true}).connections.antigravity;
 assert.equal(healed.command,binary);assert.deepEqual(healed.args,["acp"]);assert.equal(healed.acpCommand,null);assert.equal(healed.acpArgs,null);}
});

function registry(connection){return createEngineRegistry({getConnections:()=>({antigravity:connection}),harnessScanner:{peek:()=>[row()]},engineScanner:{peek:()=>[],isFile:async()=>true},});}
test("real registry selects native for new conversations (including healing obsolete internal shim/sidecar) while restoring old shim identities",async()=>{
 for(const [connection,command,args,transport,nativeId] of [
  [{command:binary,args:[]},binary,["acp"],"native-acp"],
  [{command:binary,args:["acp"]},binary,["acp"],"native-acp"],
  [{command:external,args:["--custom"]},external,["--custom"],"external-acp"],
  [{command:binary,args:["acp"],acpCommand:external,acpArgs:["--explicit"]},external,["--explicit"],"external-acp"],
  [{command:binary,args:null},binary,["acp"],"native-acp"],
  [{command:binary,args:[]},process.execPath,[shim],"legacy-shim","agy-7"],
  [{command:binary,args:null},process.execPath,[shim],"legacy-shim","agy-8"],
  [{command:binary,args:[]},binary,["acp"],"native-acp","native-acp-session"],
  [{command:binary,args:[],acpCommand:process.execPath,acpArgs:[shim]},binary,["acp"],"native-acp"],
  [{command:binary,args:[],acpCommand:process.execPath,acpArgs:[shim]},process.execPath,[shim],"legacy-shim","agy-11"],
  [{command:binary,args:[],acpCommand:path.resolve("synthetic-native/agy_acp_server.exe"),acpArgs:[]},binary,["acp"],"native-acp"],
  [{command:binary,args:[],acpCommand:path.resolve("synthetic-native/agy-acp-server.exe"),acpArgs:[]},binary,["acp"],"native-acp"],
  [{command:binary,args:[],acpCommand:binary,acpArgs:[]},binary,["acp"],"native-acp"],
  [{command:external,args:["--explicit"]},external,["--explicit"],"external-acp","agy-9"],
  [{command:external,args:[]},external,[],"external-acp"],
  [{command:null,args:null},binary,["acp"],"native-acp"],
 ]){const r=registry({id:"antigravity",protocol:"acp",enabled:true,...connection});
 for(const create of [()=>r.create("antigravity",{fake:true,metadataOnly:true,nativeId}),()=>r.createAsync("antigravity",{fake:true,metadataOnly:true,nativeId})]){const adapter=await create();
 assert.equal(adapter.command,command);assert.deepEqual(adapter.argv(),args);assert.equal(adapter.antigravityTransport,transport);await adapter.close();}}
});

test("saved empty argv starts a new native fake conversation but old shim restore cannot create or replay",async t=>{
 const connection={id:"antigravity",protocol:"acp",enabled:true,command:binary,args:[]},r=registry(connection);
 const fresh=await r.createAsync("antigravity",{fake:true,executionMode:"full"});t.after(()=>fresh.close());assert.equal(fresh.antigravityTransport,"native-acp");assert.deepEqual(fresh.argv(),["acp","--dangerously-skip-permissions"]);assert.deepEqual(connection.args,[]);await fresh.start();
 const meta=await r.createAsync("antigravity",{fake:true,executionMode:"full",metadataOnly:true});t.after(()=>meta.close());assert.deepEqual(meta.argv(),["acp"]);
 const restricted=await r.createAsync("antigravity",{fake:true,executionMode:"read-only"});t.after(()=>restricted.close());assert.deepEqual(restricted.argv(),["acp"]);
 const init=fresh.initialize(100),request=written(fresh).at(-1);fresh.client.ingestLine(JSON.stringify({id:request.id,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}}}));await init;
 const creation=fresh.sessionNew({cwd:path.resolve("synthetic-project"),mcpServers:[]},100),newRequest=written(fresh).at(-1);fresh.client.ingestLine(JSON.stringify({id:newRequest.id,result:{sessionId:"native-new-conversation"}}));await creation;
 assert.deepEqual(written(fresh).map(value=>value.method),["initialize","session/new"]);assert.deepEqual(connection.args,[]);
 const old=await r.createAsync("antigravity",{fake:true,executionMode:"full",nativeId:"agy-9"});t.after(()=>old.close());assert.equal(old.antigravityTransport,"legacy-shim");await old.start();
 const oldInit=old.initialize(100),oldRequest=written(old).at(-1);old.client.ingestLine(JSON.stringify({id:oldRequest.id,result:{protocolVersion:1,agentInfo:{name:"antigravity",version:"agy-shim"},agentCapabilities:{loadSession:false,promptCapabilities:{image:false}}}}));await oldInit;
 await assert.rejects(old.sessionLoad({sessionId:"agy-9",cwd:path.resolve("synthetic-project")}),{code:"SESSION_LOAD_UNSUPPORTED"});assert.deepEqual(written(old).map(value=>value.method),["initialize"]);
});

test("explicit ACP sidecar and argv survive real isolated store close/reopen without discovery migration",t=>{
 const fs=require("node:fs"),os=require("node:os"),{createStore,publicConnection}=require("../lib/store"),dir=fs.mkdtempSync(path.join(os.tmpdir(),"mh-agy-connection-"));let store;
 t.after(()=>{store?.close();fs.rmSync(dir,{recursive:true,force:true});});
 const configured={id:"antigravity",protocol:"acp",command:binary,args:[],acpCommand:external,acpArgs:["--synthetic-sidecar",7],enabled:true};
 store=createStore(dir);store.state.connections.antigravity=publicConnection(configured);store.save();store.close();store=createStore(dir);
 const loaded=store.state.connections.antigravity;assert.equal(loaded.command,binary);assert.equal(loaded.acpCommand,external);assert.deepEqual(loaded.acpArgs,["--synthetic-sidecar","7"]);
 const synced=syncHarnessRows(store.state.connections,[row()],{preserveConfigured:true}).connections.antigravity;assert.equal(synced.acpCommand,external);assert.deepEqual(synced.acpArgs,loaded.acpArgs);assert.deepEqual(synced.args,[]);
 assert.equal(publicConnection({id:"pi",acpCommand:external,acpArgs:["synthetic"]}).acpCommand,undefined);
});

const written=a=>a.client.written.map(line=>JSON.parse(line));
async function fakeInit(t,result){const a=new GrokAcpAdapter({command:binary,args:["acp"],cwd:path.resolve("synthetic-project"),fake:true,metadataOnly:true});await a.start();t.after(()=>a.close());const p=a.initialize(100);const request=written(a).at(-1);a.client.ingestLine(JSON.stringify({id:request.id,result}));await p;return a;}
test("actual ACP adapter preserves advertised image payload and explicit MCP capability in a fake exchange",async t=>{
 const adapter=await fakeInit(t,{protocolVersion:1,agentInfo:{name:"synthetic-native"},agentCapabilities:{loadSession:false,promptCapabilities:{image:true},mcpCapabilities:{http:true,sse:false}}});
 assert.deepEqual(written(adapter)[0].params.clientCapabilities,{fs:{readTextFile:false,writeTextFile:false},terminal:false});assert.equal(adapter.agentCapabilities().promptCapabilities.image,true);
 const create=adapter.sessionNew({cwd:path.resolve("synthetic-project"),mcpServers:[]},100),newRequest=written(adapter).at(-1);adapter.client.ingestLine(JSON.stringify({id:newRequest.id,result:{sessionId:"synthetic-native-1"}}));await create;
 const image={type:"image",mimeType:"image/png",data:"synthetic-image-data"},prompt=adapter.sessionPrompt({sessionId:adapter.sessionId,prompt:[{type:"text",text:"synthetic fixture"},image],timeoutMs:100});const request=written(adapter).at(-1);assert.deepEqual(request.params.prompt[1],image);adapter.client.ingestLine(JSON.stringify({id:request.id,result:{stopReason:"end_turn"}}));assert.equal((await prompt).executionEnded,true);
});

test("unsupported native initialize has no automatic fallback, session/new or prompt",async t=>{
 const adapter=new GrokAcpAdapter({command:binary,args:["acp"],fake:true,metadataOnly:true});await adapter.start();t.after(()=>adapter.close());const init=adapter.initialize(100),request=written(adapter).at(-1);adapter.client.ingestLine(JSON.stringify({id:request.id,error:{code:-32601,message:"synthetic unsupported native acp"}}));await assert.rejects(init);assert.deepEqual(written(adapter).map(r=>r.method),["initialize"]);
});

test("registry image discovery uses a real fake ACP handshake and confirmed close without creating a session",async()=>{
 let adapter;
 const r=createEngineRegistry({resolveEngines:()=>[],getConnections:()=>({antigravity:{id:"antigravity",protocol:"acp",command:binary,args:["acp"],enabled:true}}),
  createGrok(options){adapter=new GrokAcpAdapter({...options,command:binary,args:["acp"],fake:true});const initialize=adapter.initialize.bind(adapter);adapter.initialize=()=>{const promise=initialize(100),request=written(adapter).at(-1);adapter.client.ingestLine(JSON.stringify({id:request.id,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}}}));return promise;};return adapter;}});
 const caps=await r.imageCapabilities("antigravity",{fake:true,project:path.resolve("synthetic-project")});assert.equal(caps.image,true);assert.equal(caps.wire,"agy.exe acp");assert.deepEqual(written(adapter).map(request=>request.method),["initialize"]);assert.equal(adapter.lastClose.processExitConfirmed,true);assert.equal(adapter.lastClose.cleanupVerified,true);
});

test("native Antigravity ACP passes --gemini-dir/--app-data-dir for IDE storage roots and prefers session/resume when advertised",async t=>{
 const os=require("node:os");
 const connection={id:"antigravity",protocol:"acp",enabled:true,command:binary,args:["acp"]},r=registry(connection);
 const ideRoot=path.resolve(os.homedir(),".gemini","antigravity");
 const cliRoot=path.resolve(os.homedir(),".gemini","antigravity-cli");

 const ideAdapter=await r.createAsync("antigravity",{fake:true,executionMode:"full",antigravityStorageRoot:ideRoot});
 t.after(()=>ideAdapter.close());
 assert.equal(ideAdapter.antigravityTransport,"native-acp");
 assert.equal(ideAdapter.antigravityStorageRoot,ideRoot);
 assert.deepEqual(ideAdapter.argv(),["acp","--dangerously-skip-permissions","--gemini-dir",path.dirname(ideRoot),"--app-data-dir","antigravity"]);

 const cliAdapter=await r.createAsync("antigravity",{fake:true,executionMode:"full",antigravityStorageRoot:cliRoot});
 t.after(()=>cliAdapter.close());
 assert.equal(cliAdapter.antigravityStorageRoot,null);
 assert.deepEqual(cliAdapter.argv(),["acp","--dangerously-skip-permissions"]);

 const metaAdapter=await r.createAsync("antigravity",{fake:true,executionMode:"full",metadataOnly:true,antigravityStorageRoot:ideRoot});
 t.after(()=>metaAdapter.close());
 assert.deepEqual(metaAdapter.argv(),["acp"]);

 // Verify session/resume is used instead of session/load when native-acp advertises sessionCapabilities.resume
 await ideAdapter.start();
 const initP=ideAdapter.initialize(100),initReq=written(ideAdapter).at(-1);
 ideAdapter.client.ingestLine(JSON.stringify({id:initReq.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}}}}}));
 await initP;
 const loadP=ideAdapter.sessionLoad({sessionId:"ide-conv-1",cwd:path.resolve("synthetic-project"),mcpServers:[]},100);
 const loadReq=written(ideAdapter).at(-1);
 assert.equal(loadReq.method,"session/resume");
 assert.equal(loadReq.params.sessionId,"ide-conv-1");
 ideAdapter.client.ingestLine(JSON.stringify({id:loadReq.id,result:{sessionId:"ide-conv-1",models:{currentModelId:"gemini-4-neon-high",availableModels:[]}}}));
 const res=await loadP;
 assert.equal(res.sessionId,"ide-conv-1");

 // Verify fallback to session/load when sessionCapabilities.resume is absent
 await cliAdapter.start();
 const init2=cliAdapter.initialize(100),initReq2=written(cliAdapter).at(-1);
 cliAdapter.client.ingestLine(JSON.stringify({id:initReq2.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}}));
 await init2;
 const load2=cliAdapter.sessionLoad({sessionId:"cli-conv-1",cwd:path.resolve("synthetic-project"),mcpServers:[]},100);
 const loadReq2=written(cliAdapter).at(-1);
 assert.equal(loadReq2.method,"session/load");
 cliAdapter.client.ingestLine(JSON.stringify({id:loadReq2.id,result:{sessionId:"cli-conv-1"}}));
 await load2;
});

test("ACP session/load drains late asynchronous history replay tail and relay filters replayed prior-turn updates",async t=>{
 const fs=require("node:fs"),os=require("node:os"),{createRelay}=require("../lib/relay");
 // 1. GrokAcpAdapter drains late session/load history notifications before returning so sessionPrompt stays clean
 const adapter=new GrokAcpAdapter({command:binary,args:["acp"],cwd:path.resolve("synthetic-project"),fake:true,loadReplayQuietMs:25,loadReplayMaxMs:400});
 await adapter.start();t.after(()=>adapter.close());
 const initP=adapter.initialize(100),initReq=written(adapter).at(-1);
 adapter.client.ingestLine(JSON.stringify({id:initReq.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}}));
 await initP;
 const loadP=adapter.sessionLoad({sessionId:"s-replay",cwd:path.resolve("synthetic-project"),mcpServers:[]},200);
 const loadReq=written(adapter).at(-1);
 assert.equal(loadReq.method,"session/load");
 // History chunk arrives during session/load, then response arrives, then late replay tail arrives 10ms later
 adapter.client.ingestLine(JSON.stringify({method:"session/update",params:{sessionId:"s-replay",update:{sessionUpdate:"user_message_chunk",content:{type:"text",text:"prior user"}}}}));
 adapter.client.ingestLine(JSON.stringify({id:loadReq.id,result:{sessionId:"s-replay"}}));
 setTimeout(()=>{
  adapter.client.ingestLine(JSON.stringify({method:"session/update",params:{sessionId:"s-replay",update:{sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"Stale previous turn thinking from session/load"}}}}));
  adapter.client.ingestLine(JSON.stringify({method:"session/update",params:{sessionId:"s-replay",update:{sessionUpdate:"tool_call",toolCallId:"prev-call-1",kind:"edit",title:"v05/css/composer.css",status:"completed"}}}));
 },10);
 await loadP;
 const promptP=adapter.sessionPrompt({sessionId:"s-replay",text:"new turn",timeoutMs:200});
 const promptReq=written(adapter).at(-1);
 adapter.client.ingestLine(JSON.stringify({method:"session/update",params:{sessionId:"s-replay",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Fresh Turn 2 answer"}}}}));
 adapter.client.ingestLine(JSON.stringify({id:promptReq.id,result:{stopReason:"end_turn"}}));
 const promptRes=await promptP;
 assert.equal(promptRes.text,"Fresh Turn 2 answer");
 assert.equal(promptRes.events.some(e=>e.params?.update?.toolCallId==="prev-call-1"),false);

 // 2. Relay preserves antigravityStorageRoot across turns and blocks any late replayed prior-turn toolCallId/thought/user_message_chunk
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mh-agy-replay-"));
 const projDir=path.join(dir,"proj");fs.mkdirSync(projDir);
 let createCount=0,lastAdapter=null;
 const ideRoot=path.resolve(os.homedir(),".gemini","antigravity");
 const relay=createRelay({
  dataDir:dir,artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},
  skillRoots:[],mcpSources:[],libraryHome:path.join(dir,"empty-home"),integrationEnv:{},
  nativeHistory:{home:path.join(dir,"empty-home"),roots:{codex:[],grok:[],claude:[],kimi:[],pi:[],kimi2:[],dsh:[]}},
  git:{run:async()=>({ok:false,stderr:"synthetic"})},
  resolveEngines:()=>[],
  createGrok(opts){
   createCount++;
   lastAdapter={
    protocol:"acp",antigravityTransport:"native-acp",_lastLoadMethod:"session/load",
    initializeResult:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{}}}},
    _prefersSessionResume:()=>true,
    async start(){},async initialize(){return this.initializeResult;},
    async sessionLoad(p){this.sessionId=p.sessionId;return{sessionId:p.sessionId};},
    async sessionPrompt(p){
     // Emit stale prior-turn replay followed by genuine Turn 2 events
     opts.onEvent({type:"notification",method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"user_message_chunk",content:{type:"text",text:"Turn 1 prompt"}}}});
     opts.onEvent({type:"notification",method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"Initial hypothesis: a file v05/css/composer.css might have inconsistent line endings."}}}});
     opts.onEvent({type:"notification",method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"tool_call",toolCallId:"call_prev_1",kind:"edit",title:"v05/css/composer.css",status:"completed"}}});
     opts.onEvent({type:"notification",method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"Now evaluating the light-theme polish request for Turn 2."}}}});
     opts.onEvent({type:"notification",method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"tool_call",toolCallId:"call_turn2_1",kind:"read",title:"v05/css/tokens.css",status:"completed"}}});
     opts.onEvent({type:"notification",method:"session/update",params:{sessionId:p.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Turn 2 done"}}}});
     return{stopReason:"end_turn",executionEnded:true,text:"Turn 2 done"};
    },
    async close(){return{exited:true,processExitConfirmed:true};},
   };
   return lastAdapter;
  },
 });
 relay.store.state.settings.autoCollectArtifacts=false;
 relay.resolveAntigravityStorageRoot=async()=>ideRoot;
 t.after(async()=>{await relay.close();fs.rmSync(dir,{recursive:true,force:true});});
 relay.store.state.connections.antigravity={id:"antigravity",protocol:"acp",command:binary,args:["acp"],enabled:true};
 const s=relay.createSession({engine:"antigravity",project:projDir,executionMode:"full",title:"replay-test"});
 s.nativeId="conv-replay-1";s.nativeIds={antigravity:"conv-replay-1"};
 s.messages.push(
  {id:"u1",role:"user",text:"Turn 1 prompt",createdAt:"2026-11-23T00:50:00Z"},
  {id:"a1",role:"agent",engine:"antigravity",nativeId:"conv-replay-1",status:"completed",text:"Turn 1 done",
   execution:{thoughts:[{id:"thought",text:"Initial hypothesis: a file v05/css/composer.css might have inconsistent line endings."}],
    items:[{id:"call_prev_1",type:"edit",title:"v05/css/composer.css",status:"completed"}],counts:{tools:0,reads:0,files:1}}}
 );
 await relay.send(s.id,"Turn 2 light polish",{executionMode:"full"});
 const turn2Msg=s.messages.at(-1);
 assert.equal(turn2Msg.text,"Turn 2 done");
 assert.deepEqual(turn2Msg.execution.items.map(i=>i.id),["call_turn2_1"]);
 assert.equal(turn2Msg.execution.thoughts.map(x=>x.text).join("\n"),"Now evaluating the light-theme polish request for Turn 2.");
 assert.equal(relay.runtimes.get(s.id).antigravityStorageRoot,ideRoot);
 // Turn 3 must reuse the exact same runtime instead of restarting agy acp
 await relay.send(s.id,"Turn 3 follow up",{executionMode:"full"});
 assert.equal(createCount,1,"runtime with antigravityStorageRoot must be reused across turns");
});
