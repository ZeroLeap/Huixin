"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createRelay}=require("../lib/relay"),{tmpDir,waitUntil}=require("./helpers");
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
function setup(t,config={}){
 const root=tmpDir("managed-agents"),project=path.join(root,"project");fs.mkdirSync(project);
 const source={id:"source",revision:1,api:"openai-completions",baseUrl:"https://synthetic.invalid/v1",models:[{id:"model",input:["text"],contextWindow:128000}]};
 const adapters=[],jobsObserved=[];
 const options={dataDir:root,resolveEngines:()=>[],skillRoots:[],mcpSources:[],integrationEnv:{},artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},
  nativeHistory:{home:path.join(root,"empty-home"),roots:{codex:[],grok:[],claude:[],kimi:[],pi:[]}},
  modelSources:{get:id=>id===source.id?source:null,resolve:async()=>({...source,apiKey:"synthetic"}),getModels:async()=>source.models,list:async()=>[]},
  harnessScanner:{subscribe:()=>()=>{},peek:()=>[],status:()=>({scanning:false}),async close(){}},
  createPi(opts){const held=deferred();const adapter={opts,model:{id:"model",input:["text"]},capabilities:{image:true},nativeId:"pi-managed-"+adapters.length,turnId:"turn-managed-"+adapters.length,
   setExecutionMode({executionMode}){adapter.policy=executionMode;return{executionMode};},
   async start(){},async initialize(){},async sessionNew(){return{sessionId:adapter.nativeId};},async sessionLoad(){return{sessionId:adapter.nativeId};},
   async sessionPrompt(){adapter.started=true;opts.onEvent({type:"notification",method:"pi/event",params:{sessionId:adapter.nativeId,turnId:adapter.turnId,normalized:{kind:"turn_started",status:"running"}}});jobsObserved.push(relay.jobs.size);
    if(opts.managedOrigin&&!config.holdChildren){const failed=opts.managedOrigin.index===1;return{status:failed?"failed":"completed",failed,text:failed?"partial child B":"actual child A result",error:failed?"controlled child B failure":"",executionEnded:true,turnId:adapter.turnId};}
    return held.promise;},
   async sessionCancel(){adapter.cancelled=true;held.resolve({status:"interrupted",interrupted:true,text:"",executionEnded:true,turnId:adapter.turnId});},
   async close(){await adapter.sessionCancel();},finish(){held.resolve({status:"completed",text:"parent final",executionEnded:true,turnId:adapter.turnId});}
  };adapters.push(adapter);return adapter;}
 };
 const relay=createRelay(options);relay.patchSettings({autoCollectArtifacts:false,maxConcurrentTasks:config.serial?1:4,maxConcurrentPerEngine:config.serial?1:4,...(config.sourceLimit?{sourceConcurrencyLimits:{source:config.sourceLimit}}:{})});
 t.after(async()=>{for(const a of adapters)a.finish();await relay.close();const abs=path.resolve(root);assert.equal(path.dirname(abs),path.resolve(os.tmpdir()));assert.match(path.basename(abs),/^agent-relay-app-managed-agents-/);fs.rmSync(abs,{recursive:true,force:true});});
 const parent=relay.createSession({engine:"pi",project,model:"model",sourceConnectionId:"source",sourceConnectionRevision:1,executionMode:"project"});
 const run=relay.send(parent.id,"parent task");
 return {relay,parent,run,adapters,options,root,jobsObserved,async ready(){await waitUntil(()=>adapters[0]?.started,3000);return adapters[0];},ctx(id="tool-call"){return{nativeSessionId:adapters[0].nativeId,turnId:adapters[0].turnId,toolCallId:id};}};
}
const specs={tasks:[{title:"A",instruction:"read synthetic A"},{title:"B",instruction:"read synthetic B"}]};

test("Pi host plan stores real same-length replacement, clear, CAS and tool-call idempotency",async t=>{
 const f=setup(t),a=await f.ready();assert.equal(typeof a.opts.managedTools?.writePlan,"function");
 const host=a.opts.managedTools;assert.equal((await host.readPlan(f.ctx("read"))).revision,0);
 const first=await host.writePlan(f.ctx("write-1"),{steps:[{step:"Alpha",status:"in_progress"}]});
 const next=await host.writePlan(f.ctx("write-2"),{steps:[{step:"Bravo",status:"in_progress"}],expectedRevision:1});assert.equal(next.revision,2);assert.equal(next.steps[0].step,"Bravo");
 assert.equal((await host.writePlan(f.ctx("write-1"),{steps:[{step:"Alpha",status:"in_progress"}]})).revision,first.revision);
 await assert.rejects(host.writePlan(f.ctx("write-3"),{steps:[],expectedRevision:1}));
 assert.deepEqual((await host.writePlan(f.ctx("write-4"),{steps:[],expectedRevision:2})).steps,[]);
 await assert.rejects(host.readPlan({...f.ctx(),nativeSessionId:"foreign"}));a.finish();await f.run;
});

test("batch delegation creates two owned children inheriting parent permission and returns one real failure and one result",async t=>{
 const f=setup(t,{serial:true}),a=await f.ready();assert.equal(typeof a.opts.managedTools?.delegateTasks,"function");
 const result=await a.opts.managedTools.delegateTasks(f.ctx("batch"),specs);
 assert.equal(result.children.length,2);assert.deepEqual(result.children.map(c=>c.status),["completed","failed"]);
 assert.equal(result.children[0].text,"actual child A result");assert.match(result.children[1].error,/controlled child B failure/);assert.equal(result.children.every(c=>c.executionEnded===true),true);
 for(const child of result.children){const s=f.relay.getSession(child.sessionId);assert.equal(s.parentSessionId,f.parent.id);assert.equal(s.executionMode,"project");assert.equal(s.sourceConnectionRevision,1);assert.equal(s.managedOrigin.parentTurnId,a.turnId);assert.equal(f.relay.runtimes.get(s.id).adapter.opts.managedTools.allowDelegate,false);}
 const repeat=await a.opts.managedTools.delegateTasks(f.ctx("batch"),specs);assert.deepEqual(repeat.children.map(c=>c.sessionId),result.children.map(c=>c.sessionId));assert.equal(f.adapters.length,3);
 await assert.rejects(a.opts.managedTools.delegateTasks(f.ctx("batch"),{tasks:[{title:"X",instruction:"different"}]}));
 assert.equal(f.relay.getJob(f.parent.id).waitingForChildren?.size||0,0);assert.ok(Math.max(...f.jobsObserved)<=2);a.finish();await f.run;
});

test("source quota held by the parent fails before creating children instead of waiting forever",async t=>{
 const f=setup(t,{serial:true,sourceLimit:1}),a=await f.ready();
 await assert.rejects(a.opts.managedTools.delegateTasks(f.ctx("quota"),specs),err=>err.code==="MANAGED_RESOURCE_DEADLOCK");assert.equal(Object.keys(f.relay.store.state.sessions).length,1);a.finish();await f.run;
});

test("model parameters cannot choose child ownership, project, engine or permission",async t=>{
 const f=setup(t),a=await f.ready();
 for(const patch of [{project:"C:/foreign"},{engine:"codex"},{executionMode:"full"},{parentSessionId:"foreign"}])await assert.rejects(a.opts.managedTools.spawnAgent(f.ctx("invalid"),{title:"safe",instruction:"synthetic",...patch}));
 assert.equal(Object.keys(f.relay.store.state.sessions).length,1);a.finish();await f.run;
});

test("parent cancellation stops its owned children while preserving waiting marker cleanup",async t=>{
 const f=setup(t,{holdChildren:true}),a=await f.ready();const waiting=a.opts.managedTools.delegateTasks(f.ctx("cancel"),specs);const checked=waiting.catch(error=>error);
 await waitUntil(()=>f.adapters.length===3&&f.adapters.slice(1).every(x=>x.started),3000);
 await f.relay.stop(f.parent.id);await f.run;await checked;
 await waitUntil(()=>f.adapters.slice(1).every(x=>x.cancelled),3000);
 assert.equal(f.relay.getJob(f.parent.id)?.waitingForChildren?.size||0,0);
 for(const s of Object.values(f.relay.store.state.sessions).filter(x=>x.managedOrigin))assert.equal(s.messages.at(-1).status,"interrupted");
});

test("managed child permission ceiling cannot be escalated beyond frozen binding through PATCH, direct send or queued input",async t=>{
 const f=setup(t),a=await f.ready();const child=await a.opts.managedTools.spawnAgent(f.ctx("guard"),{title:"read",instruction:"synthetic read",mode:"read-only"});
 await waitUntil(()=>f.relay.getTask(child.taskId).status==="completed",3000);
 const s=f.relay.getSession(child.sessionId);
 assert.throws(()=>f.relay.patchSession(s.id,{executionMode:"full"}),err=>err.code==="MANAGED_READ_ONLY");
 assert.throws(()=>f.relay.patchSession(s.id,{managedOrigin:null}),err=>err.statusCode===400);
 await assert.rejects(f.relay.send(s.id,"cannot write",{executionMode:"project"}),err=>err.code==="MANAGED_READ_ONLY");
 assert.throws(()=>f.relay.enqueueTask({sessionId:s.id,text:"cannot write",executionMode:"project"}),err=>err.code==="MANAGED_READ_ONLY");
 await assert.rejects(f.relay.send(s.id,"cannot change owner",{managedOrigin:null}),err=>err.code==="MANAGED_OWNER_MISMATCH");
 await assert.rejects(a.opts.managedTools.spawnAgent(f.ctx("escalate"),{title:"escalate",instruction:"try full",mode:"full"}),err=>err.code==="MANAGED_PERMISSION_ESCALATION");
 const expected=s.managedOrigin.binding.accountConnectionId;s.managedOrigin.binding.accountConnectionId="synthetic-account";s.accountConnectionId="synthetic-account";
 assert.throws(()=>f.relay.managedAgents.assertChildBinding(s,{accountConnectionId:null},{requireOwner:false}),err=>err.code==="MANAGED_BINDING_CHANGED");
 s.managedOrigin.binding.accountConnectionId=expected;s.accountConnectionId=expected;
 await a.opts.managedTools.waitAgents(f.ctx("wait-guard"),{sessionIds:[s.id]});
 await assert.rejects(f.relay.runtimes.get(s.id).adapter.opts.managedTools.spawnAgent({nativeSessionId:s.nativeId,turnId:"not-running",toolCallId:"recursive"},{title:"bad",instruction:"bad"}));
 a.finish();await f.run;
});

test("child results respect explicit finalText including an intentionally empty final result",async t=>{
 const f=setup(t),a=await f.ready();const child=await a.opts.managedTools.spawnAgent(f.ctx("final"),{title:"final",instruction:"synthetic"});
 await waitUntil(()=>f.relay.getTask(child.taskId).status==="completed",3000);const s=f.relay.getSession(child.sessionId),message=s.messages.find(m=>m.role==="agent");
 message.text="commentary is not a final result";message.finalText='{"actual":"final"}';
 const result=await a.opts.managedTools.waitAgents(f.ctx("read-final"),{sessionIds:[s.id]});assert.equal(result.children[0].text,'{"actual":"final"}');assert.equal(result.children[0].error,"");
 message.finalText="";const empty=await a.opts.managedTools.waitAgents(f.ctx("empty-final"),{sessionIds:[s.id]});assert.equal(empty.children[0].text,"");
 delete message.finalText;const legacy=await a.opts.managedTools.waitAgents(f.ctx("legacy-result"),{sessionIds:[s.id]});assert.equal(legacy.children[0].text,"commentary is not a final result");
 a.finish();await f.run;
});

test("partial batch enqueue failure keeps durable owned children and replay cannot create a third child",async t=>{
 const f=setup(t),a=await f.ready();const enqueue=f.relay.enqueueTask;let enqueues=0;
 f.relay.enqueueTask=body=>{if(++enqueues===2)throw Object.assign(new Error("controlled enqueue rejection"),{statusCode:409});return enqueue(body);};
 const result=await a.opts.managedTools.delegateTasks(f.ctx("partial"),specs);
 assert.equal(result.children.length,2);assert.equal(result.children[0].status,"completed");assert.equal(result.children[1].status,"failed");assert.match(result.children[1].error,/controlled enqueue rejection/);
 const repeat=await a.opts.managedTools.delegateTasks(f.ctx("partial"),specs);assert.deepEqual(repeat.children.map(c=>c.sessionId),result.children.map(c=>c.sessionId));assert.equal(Object.keys(f.relay.store.state.sessions).length,3);assert.equal(enqueues,2);
 a.finish();await f.run;
});

test("first child durable save already includes managedOrigin and its parent intent",async t=>{
 const f=setup(t),a=await f.ready();const save=f.relay.saveNow,seen=new Set();
 f.relay.saveNow=function(){for(const s of Object.values(this.store.state.sessions)){if(s.parentSessionId===f.parent.id&&!seen.has(s.id)){seen.add(s.id);assert.ok(s.managedOrigin);const intent=f.parent.managedInvocations[s.managedOrigin.invocationId];assert.ok(intent);assert.equal(intent.state,"creating");}}return save.call(this);};
 const result=await a.opts.managedTools.delegateTasks(f.ctx("atomic-origin"),specs);assert.equal(seen.size,2);assert.equal(result.children.length,2);a.finish();await f.run;
});

test("real disk recovery discovers a child saved before parent-reference update without recreating or dispatching",async t=>{
 const f=setup(t),a=await f.ready();const save=f.relay.saveNow;let crashSnapshot;
 f.relay.saveNow=function(){const child=Object.values(this.store.state.sessions).find(s=>s.managedOrigin);if(child&&!crashSnapshot)crashSnapshot=JSON.stringify(this.store.state);return save.call(this);};
 await a.opts.managedTools.delegateTasks(f.ctx("crash-intent"),specs);assert.ok(crashSnapshot);
 const copy=tmpDir("managed-agents");fs.writeFileSync(path.join(copy,"state.json"),crashSnapshot);
 const before=f.adapters.length,next=createRelay({...f.options,dataDir:copy});
 t.after(async()=>{await next.close();const abs=path.resolve(copy);assert.equal(path.dirname(abs),path.resolve(os.tmpdir()));assert.match(path.basename(abs),/^agent-relay-app-managed-agents-/);fs.rmSync(abs,{recursive:true,force:true});});
 const restored=next.getSession(f.parent.id),record=Object.values(restored.managedInvocations)[0];
 assert.equal(record.recovered,true);assert.equal(record.state,"unconfirmed");assert.ok(record.children[0].sessionId);
 assert.equal(record.children[1].sessionId,undefined);assert.equal(Object.keys(next.store.state.tasks).length,0);
 assert.equal(Object.values(next.store.state.sessions).filter(s=>s.managedOrigin).length,1);assert.equal(f.adapters.length,before);
 assert.throws(()=>next.enqueueTask({sessionId:record.children[0].sessionId,text:"must not replay"}),err=>err.code==="MANAGED_OWNER_INACTIVE");
 a.finish();await f.run;
});

test("real local HTTP preserves managed frozen permission ceiling and immutable origin constraints",async t=>{
 const f=setup(t),a=await f.ready(),child=await a.opts.managedTools.spawnAgent(f.ctx("http-child"),{title:"HTTP child",instruction:"synthetic"});
 await waitUntil(()=>f.relay.getTask(child.taskId).status==="completed",3000);
 const {createAppServer}=require("../lib/http"),server=createAppServer({relay:f.relay,publicDir:f.root,port:0});await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
 t.after(async()=>{server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));});
 const base=`http://127.0.0.1:${server.address().port}`;assert.notEqual(server.address().port,8787);
 const patch=body=>fetch(`${base}/api/sessions/${child.sessionId}`,{method:"PATCH",headers:{"content-type":"application/json",origin:base},body:JSON.stringify(body)});
 const denied=await patch({executionMode:"full"});assert.equal(denied.status,409);assert.match((await denied.json()).error,/权限|冻结/);
 assert.equal((await patch({managedOrigin:null})).status,400);
 const state=await(await fetch(base+"/api/state")).json();assert.equal(state.sessions[child.sessionId].executionMode,"project");assert.equal(state.sessions[child.sessionId].managedOrigin.parentSessionId,f.parent.id);
 a.finish();await f.run;
});

test("child metadata preparation cannot outlive a changed parent permission revision",async t=>{
 const gate=deferred();t.after(()=>gate.resolve());const f=setup(t),a=await f.ready();let preparing=false;const prepare=f.relay.preparePiModelMetadata;
 f.relay.preparePiModelMetadata=async(id,input,options)=>{if(id!==f.parent.id){preparing=true;await gate.promise;}return prepare?prepare(id,input,options):input;};
 const child=await a.opts.managedTools.spawnAgent(f.ctx("permission-race"),{title:"readonly",instruction:"synthetic"});await waitUntil(()=>preparing,3000);
 f.relay.patchSession(f.parent.id,{executionMode:"read-only"});gate.resolve();await waitUntil(()=>f.relay.getTask(child.taskId).status==="failed",3000);
 assert.equal(f.adapters.length,1);assert.match(f.relay.getTask(child.taskId).error,/父轮次|权限/);a.finish();await f.run;
});

test("active readonly child cannot recursively delegate and invalid batch arguments create nothing",async t=>{
 const f=setup(t,{holdChildren:true}),a=await f.ready();
 await assert.rejects(a.opts.managedTools.delegateTasks(f.ctx("invalid-batch"),{tasks:[specs.tasks[0],{title:"B",instruction:"B",executionMode:"full"}]}));
 for(const toolCallId of ["__proto__","constructor","prototype","x".repeat(513)])await assert.rejects(a.opts.managedTools.spawnAgent(f.ctx(toolCallId),specs.tasks[0]));
 assert.equal(Object.keys(f.relay.store.state.sessions).length,1);
 const child=await a.opts.managedTools.spawnAgent(f.ctx("real-child"),specs.tasks[0]);await waitUntil(()=>f.adapters[1]?.started,3000);
 const adapter=f.adapters[1];await assert.rejects(adapter.opts.managedTools.spawnAgent({nativeSessionId:adapter.nativeId,turnId:adapter.turnId,toolCallId:"recursive"},specs.tasks[1]),err=>err.code==="MANAGED_DEPTH_LIMIT");
 await f.relay.stop(f.parent.id);await f.run;assert.equal(f.relay.getSession(child.sessionId).executionMode,"project");
});

test("role models enter child execution while unset subagent config inherits parent model and effort without lowering",async t=>{
 const root=tmpDir("managed-agents"),project=path.join(root,"project");fs.mkdirSync(project);
 const source={id:"source",revision:1,api:"openai-completions",baseUrl:"https://synthetic.invalid/v1",models:[
  {id:"parent-opus",input:["text"],contextWindow:128000,reasoning:{mode:"manual",api:"openai-completions",levels:["low","medium","high"],defaultEffort:"high",protocol:{thinkingFormat:"openai",supportsReasoningEffort:true}}},
  {id:"child-sonnet",input:["text"],contextWindow:128000,reasoning:{mode:"manual",api:"openai-completions",levels:["low","medium","high"],defaultEffort:"medium",protocol:{thinkingFormat:"openai",supportsReasoningEffort:true}}},
 ]};
 const adapters=[];
 const relay=createRelay({dataDir:root,resolveEngines:()=>[],skillRoots:[],mcpSources:[],integrationEnv:{},artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},
  nativeHistory:{home:path.join(root,"empty-home"),roots:{codex:[],grok:[],claude:[],kimi:[],pi:[]}},
  modelSources:{get:id=>id===source.id?source:null,listMetadata:()=>[source],resolve:async()=>({...source,apiKey:"synthetic"}),getModels:async()=>source.models,list:async()=>[]},
  harnessScanner:{subscribe:()=>()=>{},peek:()=>[],status:()=>({scanning:false}),async close(){}},
  createPi(opts){const held=deferred();const adapter={opts,currentModel:opts.model,model:{id:opts.model,input:["text"]},actualEffort:opts.effort||null,capabilities:{image:true},nativeId:"pi-role-"+adapters.length,turnId:"turn-role-"+adapters.length,
   setExecutionMode({executionMode}){return{executionMode};},async setEffort({effort}){adapter.actualEffort=effort;return{effort};},
   async start(){},async initialize(){},async sessionNew(){return{sessionId:adapter.nativeId};},async sessionLoad(){return{sessionId:adapter.nativeId};},
   async sessionPrompt(){adapter.started=true;opts.onEvent({type:"notification",method:"pi/event",params:{sessionId:adapter.nativeId,turnId:adapter.turnId,normalized:{kind:"turn_started",status:"running"}}});
    if(opts.managedOrigin){const longBody="## 结论\n模块核查通过 [tasks.js](app/lib/tasks.js)\n\n## 成果\n- 已核对公平调度\n\n## 未解决项\n- 待补充压测\n\n"+"DETAIL_".repeat(800);return{status:"completed",text:longBody,executionEnded:true,turnId:adapter.turnId};}
    return held.promise;},
   async sessionCancel(){held.resolve({status:"interrupted",interrupted:true,text:"",executionEnded:true,turnId:adapter.turnId});},
   async close(){await adapter.sessionCancel();},finish(){held.resolve({status:"completed",text:"done",executionEnded:true,turnId:adapter.turnId});}
  };adapters.push(adapter);return adapter;}
 });
 t.after(async()=>{for(const x of adapters)x.finish();await relay.close();fs.rmSync(root,{recursive:true,force:true});});
 relay.patchSettings({autoCollectArtifacts:false});
 const parent=relay.createSession({engine:"pi",project,model:"parent-opus",effort:"high",sourceConnectionId:"source",sourceConnectionRevision:1,executionMode:"project"});
 const run=relay.send(parent.id,"check inheritance and role config");
 await waitUntil(()=>adapters[0]?.started,3000);
 const ctx=id=>({nativeSessionId:adapters[0].nativeId,turnId:adapters[0].turnId,toolCallId:id});

 // 1) Default: inherits exact parent model + high effort without lowering
 const inherited=await adapters[0].opts.managedTools.spawnAgent(ctx("inherit-1"),{title:"Inherit check",instruction:"inspect files"});
 await waitUntil(()=>relay.getTask(inherited.taskId).status==="completed",3000);
 assert.equal(adapters[1].opts.model,"parent-opus");
 assert.equal(adapters[1].actualEffort,"high");
 const waitedInherit=await adapters[0].opts.managedTools.waitAgents(ctx("wait-1"),{sessionIds:[inherited.sessionId]});
 assert.equal(waitedInherit.children[0].model,"parent-opus");
 assert.equal(waitedInherit.children[0].effort,"high");
 assert.equal(waitedInherit.children[0].textTruncated,true);
 assert.ok(waitedInherit.children[0].text.length<=4000);
 assert.match(waitedInherit.children[0].structured.conclusion,/模块核查通过/);
 assert.ok(waitedInherit.children[0].structured.evidenceRefs.includes("app/lib/tasks.js"));
 assert.ok(waitedInherit.children[0].structured.deliverables.some(x=>x.includes("已核对公平调度")));
 assert.ok(waitedInherit.children[0].structured.unresolved.some(x=>x.includes("待补充压测")));

 // Read full child output on demand via readAgentResult
 const page=await adapters[0].opts.managedTools.readAgentResult(ctx("read-page-1"),{sessionId:inherited.sessionId,offset:0,limit:5000});
 assert.ok(page.totalLength>4000);
 assert.equal(page.text.length,5000);
 assert.equal(page.nextOffset,5000);

 // 2) Role override: configured explore role model + medium effort actually enters child adapter
 relay.patchSettings({agentDefaults:{pi:{sourceConnectionId:"source",sourceConnectionRevision:1,subagentRoles:{explore:{model:"child-sonnet",effort:"medium"}}}}});
 const configured=await adapters[0].opts.managedTools.spawnAgent(ctx("role-2"),{title:"Role explore",role:"explore",instruction:"explore module"});
 await waitUntil(()=>relay.getTask(configured.taskId).status==="completed",3000);
 assert.equal(adapters[2].opts.model,"child-sonnet");
 assert.equal(adapters[2].actualEffort,"medium");
 const childSession=relay.getSession(configured.sessionId);
 assert.equal(childSession.model,"child-sonnet");
 assert.equal(childSession.effort,"medium");
 assert.equal(childSession.messages.find(m=>m.role==="agent").resolvedModel.source,"engine-reported");

 adapters[0].finish();await run;
});
