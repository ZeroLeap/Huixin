'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const childProcess=require('node:child_process');
for(const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])childProcess[name]=()=>{throw Error('PI_PERMISSION_FIXTURE_NO_REAL_PROCESS:'+name);};
const localOrigins=new Set(),nativeFetch=globalThis.fetch;
globalThis.fetch=(input,options)=>{const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);assert.ok(localOrigins.has(url.origin),'PI_PERMISSION_FIXTURE_NO_EXTERNAL_FETCH');return nativeFetch(input,options);};
const {createRelay}=require('../lib/relay'),{createAppServer}=require('../lib/http');
const {createMemoryVault}=require('../lib/model-sources');
const defer=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
async function until(check){for(let n=0;n<300;n++){if(check())return;await new Promise(r=>setTimeout(r,5));}assert.ok(check(),'condition timed out');}
function setup(t,config={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'mh-live-permission-')),calls=[],adapters=[];
 const source={id:'fixture',revision:1,api:'openai-completions',baseUrl:'https://example.invalid/v1',models:[{id:'fixture-model'}]};
 const sources={get:id=>id===source.id?source:null,resolve:async()=>({...source,apiKey:'synthetic'}),getModels:async()=>source.models,list:async()=>[]};
 const home=path.join(root,'empty-home'),vault=createMemoryVault();vault.get=async()=>{throw Error('PI_PERMISSION_FIXTURE_NO_CREDENTIAL_READ');};
 const options={dataDir:path.join(root,'data'),schedules:{timer:false},modelSources:sources,modelSourceVault:vault,
  resolveEngines:()=>[],artifactTimer:false,projectMenu:{timer:false},skillRoots:[],mcpSources:[],integrationEnv:{},libraryHome:home,
  harnessScanner:{peek:()=>[],scanHarnessesAsync:async()=>[],subscribe:()=>()=>{},status:()=>({scanning:false}),async close(){}},
  nativeHistory:{home,roots:{codex:[],grok:[],claude:[],kimi:[],kimi2:[],pi:[],dsh:[]}},createPi:opts=>{
  let id,mode=opts.executionMode;const adapter={model:{id:'fixture-model',input:['text','image']},capabilities:{image:true},
   async start(){if(config.startGate)await config.startGate.promise;},async initialize(){},
   async sessionNew(){id='pi-exact-fixture';return{sessionId:id};},async sessionLoad(p){id=p.sessionId;calls.push({kind:'resume',id});return{sessionId:id};},
   setExecutionMode(p){mode=p.executionMode;calls.push({kind:'mode',mode});return{executionMode:mode};},
   async sessionPrompt(p){calls.push({kind:'prompt',policy:opts.getExecutionPolicy(),images:p.images,id,timeoutMs:p.timeoutMs});
    if(config.approval){opts.onEvent({type:'notification',method:'pi/event',params:{sessionId:id,turnId:'fixture-turn',normalized:{kind:'turn_started'}}});
     const decision=await opts.onApproval({id:'pending',method:'pi/tool/requestApproval',params:{sessionId:id,turnId:'fixture-turn',toolName:'mh_run_command',command:'echo fixture',path:opts.cwd}});calls.push({kind:'approval',decision});}
    return{status:'completed',text:'fixture response, not provider inference'};},async close(){calls.push({kind:'close'});},getApprovalDecisions(){return['allow_once','reject'];}};
  adapters.push(adapter);return adapter;}};
 const relay=createRelay(options);relay.store.state.settings.autoCollectArtifacts=false;
 const instances=[relay],servers=[];
 t.after(async()=>{config.startGate?.resolve();for(const server of servers){localOrigins.delete('http://127.0.0.1:'+server.address()?.port);await server.closeRemoteControl?.();server.closeAllConnections();if(server.listening)await new Promise(r=>server.close(r));}
  for(const instance of instances.slice().reverse())await instance.close();
  const absolute=path.resolve(root);assert.equal(path.dirname(absolute),path.resolve(os.tmpdir()));assert.match(path.basename(absolute),/^mh-live-permission-/);fs.rmSync(absolute,{recursive:true,force:true});});
 const create=(extra={})=>relay.createSession({project:path.join(root,'project'),engine:'pi',sourceConnectionId:source.id,model:'fixture-model',...extra});
 return{root,relay,options,create,calls,adapters,source,reopen(){const next=createRelay(options);instances.push(next);return next;},registerServer(server){servers.push(server);localOrigins.add('http://127.0.0.1:'+server.address().port);}};
}
test('new implicit Pi uses approval, legacy personal readonly migrates to project while team readonly and full remain supported',async t=>{
 const f=setup(t);assert.equal(f.create().executionMode,'project');assert.equal(f.create({executionMode:'read-only'}).executionMode,'project');
 const projectDir=path.join(f.root,'project');fs.mkdirSync(projectDir,{recursive:true});
 const space=f.relay.createSpace({name:'RO Team',folders:[projectDir],members:[{id:'m_ro',name:'RO',engine:'pi',model:'fixture-model',sourceConnectionId:f.source.id,sourceConnectionRevision:f.source.revision,executionMode:'read-only'}]}).space;
 assert.equal(f.create({spaceId:space.id,memberId:space.members[0].id,executionMode:'read-only'}).executionMode,'read-only');
 const full=f.create({executionMode:'full'});await f.relay.send(full.id,'hello');assert.equal(full.messages.at(-1).status,'completed');assert.equal(f.calls.find(c=>c.kind==='prompt').policy.mode,'full');
});
test('live PATCH preserves native ID/history; source/model identity stays immutable; reload retains mode',async t=>{
 const f=setup(t),s=f.create();await f.relay.send(s.id,'one');const id=s.nativeId,history=JSON.stringify(s.messages);
 const saved=f.relay.patchSession(s.id,{executionMode:'full',expectedExecutionMode:'project',expectedPermissionRevision:0});
 assert.equal(saved.executionMode,'full');assert.equal(saved.permissionRevision,1);assert.equal(s.nativeId,id);assert.equal(JSON.stringify(s.messages),history);assert.equal(s.piBinding.executionMode,'full');
 await f.relay.send(s.id,'two',{executionMode:'full'});assert.equal(f.adapters.length,1);assert.equal(s.nativeId,id);
 assert.throws(()=>f.relay.patchSession(s.id,{model:'different'}),{statusCode:409});
 await f.relay.releaseIdleRuntime(s.id);f.relay.patchSession(s.id,{executionMode:'project'});await f.relay.send(s.id,'three');
 assert.equal(s.nativeId,id);assert.equal(f.calls.find(c=>c.kind==='resume').id,id);
 await f.relay.close();const restored=f.reopen();
 assert.equal(restored.getSession(s.id).executionMode,'project');assert.equal(restored.getSession(s.id).permissionRevision,2);assert.equal(restored.getSession(s.id).nativeId,id);
});
test('CAS rejects stale ABA permission edits and stale full-access queued sends',async t=>{
 const f=setup(t),s=f.create();await f.relay.send(s.id,'one');
 f.relay.patchSession(s.id,{executionMode:'full'});f.relay.patchSession(s.id,{executionMode:'project'});
 assert.throws(()=>f.relay.patchSession(s.id,{executionMode:'full',expectedExecutionMode:'project',expectedPermissionRevision:0}),{statusCode:409});
 await assert.rejects(f.relay.send(s.id,'stale queued full',{executionMode:'full'}),{statusCode:409});
 assert.equal(s.executionMode,'project');assert.equal(f.calls.filter(c=>c.kind==='prompt').length,1);
});
test('permission PATCH expires pending approval; late click cannot authorize it',async t=>{
 const f=setup(t,{approval:true}),s=f.create();const run=f.relay.send(s.id,'ask');
 await until(()=>f.relay.getJob(s.id)?.pendingApprovals.size);const pending=[...f.relay.getJob(s.id).pendingApprovals.values()][0];
 const card=s.messages.at(-1).approvals.find(a=>a.id===pending.approvalId);assert.equal(card.command,'echo fixture');
 f.relay.patchSession(s.id,{executionMode:'full'});await run;
 assert.equal(card.status,'expired');assert.equal(card.decisionReason,'permission-changed');assert.equal(f.calls.find(c=>c.kind==='approval').decision,'reject');
 assert.throws(()=>f.relay.respondApproval(s.id,pending.approvalId,'allow_once'),{statusCode:409});assert.equal(s.executionMode,'full');
});
test('permission changed during startup wins over captured full mode without replacing conversation',async t=>{
 const gate=defer(),f=setup(t,{startGate:gate}),s=f.create({executionMode:'full'});const run=f.relay.send(s.id,'start');
 await until(()=>f.adapters.length);f.relay.patchSession(s.id,{executionMode:'project'});gate.resolve();await run;
 assert.equal(f.calls.find(c=>c.kind==='prompt').policy.mode,'project');assert.equal(f.relay.runtimes.get(s.id).executionMode,'project');assert.equal(s.executionMode,'project');
});
test('metadata-await race cannot restore obsolete full access even before first native binding',async t=>{
 const f=setup(t),s=f.create({executionMode:'full'}),gate=defer();f.relay.preparePiModelMetadata=async(_id,input)=>{await gate.promise;return input;};
 const run=f.relay.send(s.id,'first');const rejected=assert.rejects(run,{statusCode:409});
 f.relay.patchSession(s.id,{executionMode:'project'});gate.resolve();await rejected;
 assert.equal(s.executionMode,'project');assert.equal(f.adapters.length,0);assert.equal(s.messages.length,0);
});
test('real local HTTP PATCH acknowledges authority, supports repeat switches, rejects stale revision',async t=>{
 const f=setup(t),s=f.create(),server=createAppServer({relay:f.relay,publicDir:f.root,port:0,noModelCalls:false});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 f.registerServer(server);
 const url=`http://127.0.0.1:${server.address().port}/api/sessions/${s.id}`;
 const patch=body=>fetch(url,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 const first=await patch({executionMode:'full',expectedPermissionRevision:0});assert.equal(first.status,200);assert.equal((await first.json()).executionMode,'full');
 assert.equal((await patch({executionMode:'project',expectedPermissionRevision:0})).status,409);
 assert.equal((await patch({executionMode:'project',expectedPermissionRevision:1})).status,200);assert.equal((await(await fetch(url)).json()).permissionRevision,2);
});
test('unknown model image uses the image channel, explicit text-only still denies before dispatch',async t=>{
 const f=setup(t),s=f.create(),image={name:'pixel.png',mime:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='};
 const file=f.relay.addAttachment(s.id,image);await f.relay.send(s.id,'look',{attachments:[file.id]});assert.equal(f.calls.find(c=>c.kind==='prompt').images[0].data,image.data);
 f.source.models[0].input=['text'];const other=f.create(),next=f.relay.addAttachment(other.id,image);
 await assert.rejects(f.relay.send(other.id,'no',{attachments:[next.id]}),/仅文字/);assert.equal(other.draftAttachments.length,1);
});

test('interactive Pi dispatch does not inherit the 180-second probe limit',async t=>{
 const f=setup(t),s=f.create();await f.relay.send(s.id,'long task');
 assert.equal(f.calls.find(c=>c.kind==='prompt').timeoutMs,0);
 assert.equal(s.messages.at(-1).nativeRun.turnTimeoutMs,0);
 f.relay.patchSettings({piTurnTimeoutMs:900000});await f.relay.send(s.id,'bounded task');
 assert.equal(f.calls.filter(c=>c.kind==='prompt').at(-1).timeoutMs,900000);
 assert.equal(s.messages.at(-1).nativeRun.turnTimeoutMs,900000);
 f.relay.patchSettings({piTurnTimeoutMs:0});await f.relay.send(s.id,'unlimited again');
 assert.equal(f.calls.filter(c=>c.kind==='prompt').at(-1).timeoutMs,0);
});
test('changing the Pi deadline during startup changes only the next task',async t=>{
 const gate=defer(),f=setup(t,{startGate:gate}),s=f.create();f.relay.patchSettings({piTurnTimeoutMs:900000});
 const run=f.relay.send(s.id,'start');await until(()=>f.adapters.length);
 f.relay.patchSettings({piTurnTimeoutMs:0});gate.resolve();await run;
 assert.equal(f.calls.find(c=>c.kind==='prompt').timeoutMs,900000);
 await f.relay.send(s.id,'next');assert.equal(f.calls.filter(c=>c.kind==='prompt').at(-1).timeoutMs,0);
});
test('Pi timeout cause survives relay finalization instead of becoming user interruption',async t=>{
 const f=setup(t),s=f.create();await f.relay.send(s.id,'initialize');
 f.adapters[0].sessionPrompt=async()=>({status:'failed',failed:true,executionEnded:true,stopReason:'timeout',errorCode:'PI_TURN_TIMEOUT',
  text:'partial result',error:'达到设置的 Pi 单轮任务时长上限',errorInfo:{category:'timeout',retryable:false,executionEnded:true,attempts:23}});
 await f.relay.send(s.id,'bounded');const message=s.messages.at(-1);
 assert.equal(message.errorCode,'PI_TURN_TIMEOUT');assert.equal(message.status,'failed');
 assert.equal(message.errorInfo.category,'timeout');assert.equal(message.errorInfo.retryable,false);
 assert.equal(message.text,'partial result');assert.equal(s.busy,false);assert.equal(f.relay.getJob(s.id),null);
});
