'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {createRemoteServer}=require('../server.cjs');
const {createBridge}=require('../bridge.cjs');
const {projectSession,validateCommand,checkTarget}=require('../lib/protocol.cjs');
const mobileToken='m'.repeat(48),deviceToken='d'.repeat(48);
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const close=server=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});
async function setup(t,options={}){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mh-remote-test-'));
 const state={id:'shared_session',title:'Shared',engine:'codex',nativeIds:{codex:'native_1'},messages:[{id:'agent_1',role:'agent',status:'running',text:'visible body',rawEvents:['DO_NOT_SHARE'],interactionRequests:[{id:'form_1',kind:'mcpForm',status:'pending',message:'Confirm',requestedSchema:{type:'object',properties:{value:{type:'string',default:'PRIVATE_DEFAULT'}},required:['value']},answer:'PRIVATE_ANSWER'}],approvals:[{id:'approval_1',status:'pending',decisions:['allow_once','reject'],command:'read isolated file'}]}]};
 const posts=[];let unavailable=false,lostPostResponse=false;
 const mh=http.createServer(async(req,res)=>{res.setHeader('Content-Type','application/json');if(unavailable){res.statusCode=503;res.end('{}');return;}if(req.method==='GET'&&req.url==='/api/sessions/shared_session'){res.end(JSON.stringify(state));return;}if(req.method==='POST'&&req.url.startsWith('/api/sessions/shared_session/')){let b='';for await(const x of req)b+=x;posts.push({url:req.url,body:JSON.parse(b)});if(lostPostResponse){res.destroy();return;}res.statusCode=202;res.end(JSON.stringify({task:{id:'task_1'},RAW_SECRET:'private'}));return;}res.statusCode=404;res.end('{}');});
 await listen(mh);
 const config={mobileToken,deviceToken,publicOrigin:'http://127.0.0.1:0',insecureLocalTest:true,dataDir:path.join(dir,'server'),...options};
 const server=createRemoteServer(config);await listen(server);let origin=server.remote.publicOrigin;
 const bridge=createBridge({serverUrl:origin,localUrl:`http://127.0.0.1:${mh.address().port}`,deviceToken,insecureLocalTest:true,sessionIds:['shared_session'],journalPath:path.join(dir,'bridge.json')});
 let cookie='',csrf='';
 async function call(route,method='GET',body,extra={}){const r=await fetch(origin+route,{method,headers:{...(cookie?{cookie}:{}),...(method!=='GET'?{Origin:origin,'Content-Type':'application/json','X-CSRF-Token':csrf}:{}),...extra},...(body!==undefined?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json(),headers:r.headers};}
 async function login(){const r=await call('/remote/login','POST',{token:mobileToken});assert.equal(r.status,200);cookie=r.headers.get('set-cookie').split(';')[0];csrf=r.data.csrf;}
 t.after(async()=>{await bridge.stop();await close(server);await close(mh);assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('mh-remote-test-'));await fs.rm(dir,{recursive:true,force:true});});
 return {dir,state,posts,server,bridge,call,login,config,get origin(){return origin;},setOrigin(v){origin=v;},offline(){unavailable=true;},losePostResponse(){lostPostResponse=true;}};
}
test('mobile cookie, CSRF, Origin and device role separation',async t=>{
 const f=await setup(t);
 assert.equal((await f.call('/remote/snapshot')).status,401);
 assert.equal((await f.call('/remote/login','POST',{token:deviceToken})).status,401);
 await f.login();
 assert.equal((await f.call('/remote/commands','POST',{}, {'X-CSRF-Token':'bad'})).status,403);
 assert.equal((await f.call('/remote/commands','POST',{}, {Origin:'https://attacker.invalid'})).status,403);
 assert.equal((await f.call('/remote/device/commands','GET',undefined,{Authorization:'Bearer '+mobileToken})).status,401);
 assert.equal((await f.call('/remote/session')).data.authenticated,true);
});
test('HTTP server→outbound bridge→Huixin send, stop, approvals and form with idempotent receipts',async t=>{
 const f=await setup(t);await f.login();await f.bridge.tick();
 const snap=(await f.call('/remote/snapshot')).data;
 assert.equal(snap.device.online,true);assert.equal(snap.sessions.length,1);
 assert.ok(!JSON.stringify(snap).includes('PRIVATE'));assert.ok(!JSON.stringify(snap).includes('DO_NOT_SHARE'));
 const common={sessionId:'shared_session',generation:snap.sessions[0].generation};
 const actions=[{type:'send',text:'remote test'},{type:'stop'},{type:'respondApproval',requestId:'approval_1',decision:'allow_once'},{type:'respondInteraction',requestId:'form_1',action:'accept',content:{value:'DO_NOT_PERSIST_ANSWER'}}];
 for(let i=0;i<actions.length;i++){const payload={...common,...actions[i],clientRequestId:'request_'+i};const first=await f.call('/remote/commands','POST',payload);assert.equal(first.status,202);assert.equal((await f.call('/remote/commands','POST',payload)).data.command.id,first.data.command.id);await f.bridge.tick();const result=await f.call('/remote/commands/'+first.data.command.id);assert.equal(result.data.command.status,'succeeded');assert.equal((await f.call('/remote/commands','POST',payload)).data.command.id,first.data.command.id);await f.bridge.tick();}
 assert.equal(f.posts.length,4);assert.equal(f.posts[0].body.async,true);assert.equal(f.posts[3].body.content.value,'DO_NOT_PERSIST_ANSWER');
 const files=await fs.readdir(path.join(f.dir,'server'));for(const name of files){const text=await fs.readFile(path.join(f.dir,'server',name),'utf8');assert.ok(!text.includes('DO_NOT_PERSIST_ANSWER'));assert.ok(!text.includes(mobileToken));assert.ok(!text.includes(deviceToken));assert.ok(!text.includes('PRIVATE_DEFAULT'));}
 const saved=JSON.parse(await fs.readFile(path.join(f.dir,'server','snapshot.json'),'utf8'));assert.equal(saved.sessions[0].messages[0].text,'visible body');
 assert.equal((await f.call('/remote/commands','POST',{...common,...actions[0],text:'different',clientRequestId:'request_0'})).status,409);
});
test('bridge rejects stale generation, expired cards, arbitrary endpoints and unshared sessions',async t=>{
 const f=await setup(t);await f.login();await f.bridge.tick();const s=(await f.call('/remote/snapshot')).data.sessions[0];
 assert.equal((await f.call('/remote/commands','POST',{clientRequestId:'x',type:'send',sessionId:'other',generation:s.generation,text:'no'})).status,409);
 const base={clientRequestId:'stale',type:'stop',sessionId:s.id,generation:s.generation};const r=await f.call('/remote/commands','POST',base);f.state.messages.push({id:'agent_2',role:'agent',status:'running',text:''});await f.bridge.tick();assert.equal((await f.call('/remote/commands/'+r.data.command.id)).data.command.result.code,'stale_generation');assert.equal(f.posts.length,0);
 assert.throws(()=>validateCommand({...base,endpoint:'/api/files'}));
 const card=projectSession({id:'s',messages:[{id:'a',role:'agent',interactionRequests:[{id:'i',kind:'mcpUrl',status:'pending',requestedSchema:{type:'object',properties:{}}}]}]});assert.throws(()=>checkTarget({sessionId:'s',generation:card.generation,type:'respondInteraction',requestId:'i'},card),/requires_desktop/);
});
test('lost device lease becomes unknown and is never redelivered',async t=>{
 const f=await setup(t,{leaseMs:15});await f.login();await f.bridge.tick();const s=(await f.call('/remote/snapshot')).data.sessions[0];const created=await f.call('/remote/commands','POST',{clientRequestId:'lease',type:'send',sessionId:s.id,generation:s.generation,text:'once'});
 const headers={Authorization:'Bearer '+deviceToken};const leased=await f.call('/remote/device/commands','GET',undefined,headers);assert.equal(leased.data.commands.length,1);await new Promise(r=>setTimeout(r,30));assert.equal((await f.call('/remote/device/commands','GET',undefined,headers)).data.commands.length,0);assert.equal((await f.call('/remote/commands/'+created.data.command.id)).data.command.status,'unknown');assert.equal(f.posts.length,0);
});
test('restart preserves snapshot but marks pending command unknown without payload replay',async t=>{
 const f=await setup(t);await f.login();await f.bridge.tick();const s=(await f.call('/remote/snapshot')).data.sessions[0];const c={clientRequestId:'restart',type:'send',sessionId:s.id,generation:s.generation,text:'not persisted'};await f.call('/remote/commands','POST',c);
 await close(f.server);const restarted=createRemoteServer(f.config);await listen(restarted);t.after(()=>close(restarted));f.setOrigin(restarted.remote.publicOrigin);await f.login();const receipt=await f.call('/remote/commands','POST',c);assert.equal(receipt.status,200);assert.equal(receipt.data.command.status,'unknown');const snapshot=(await f.call('/remote/snapshot')).data;assert.equal(snapshot.device.online,false);assert.equal(snapshot.sessions[0].id,s.id);assert.ok(!(await fs.readFile(path.join(f.dir,'server','commands.json'),'utf8')).includes('not persisted'));
});
test('commands require online snapshot, expire while queued and preserve reordered idempotency',async t=>{
 const f=await setup(t,{commandTtlMs:15});await f.login();
 assert.equal((await f.call('/remote/commands','POST',{clientRequestId:'off',type:'send',sessionId:'shared_session',generation:'g',text:'no'})).status,409);
 await f.bridge.tick();const s=(await f.call('/remote/snapshot')).data.sessions[0];
 const c={clientRequestId:'expire',type:'send',sessionId:s.id,generation:s.generation,text:'你好'};
 const r=await f.call('/remote/commands','POST',c);
 const reordered=Object.fromEntries(Object.entries(c).reverse());assert.equal((await f.call('/remote/commands','POST',reordered)).data.command.id,r.data.command.id);
 await new Promise(resolve=>setTimeout(resolve,30));await f.bridge.tick();assert.equal((await f.call('/remote/commands/'+r.data.command.id)).data.command.status,'expired');assert.equal(f.posts.length,0);
});
test('lost local POST response is unknown and never automatically replayed',async t=>{
 const f=await setup(t);await f.login();await f.bridge.tick();const s=(await f.call('/remote/snapshot')).data.sessions[0];
 const c={clientRequestId:'ambiguous',type:'send',sessionId:s.id,generation:s.generation,text:'exactly one attempt'};
 const r=await f.call('/remote/commands','POST',c);f.losePostResponse();await f.bridge.tick();
 assert.equal((await f.call('/remote/commands/'+r.data.command.id)).data.command.status,'unknown');
 await f.call('/remote/commands','POST',c);await f.bridge.tick();assert.equal(f.posts.length,1);
 assert.equal(f.posts[0].body.expectedAgentMessageId,'agent_1');assert.equal(f.posts[0].body.expectedEngine,'codex');
});
test('plain remote HTTP and arbitrary local endpoints are rejected at configuration boundary',()=>{
 assert.throws(()=>createRemoteServer({mobileToken,deviceToken,publicOrigin:'http://example.com',insecureLocalTest:true}),/HTTPS/);
 assert.throws(()=>createBridge({serverUrl:'https://example.com',localUrl:'http://192.168.1.1',deviceToken,sessionIds:['s'],journalPath:'unused'}),/loopback/);
});
test('switching engine without starting another turn invalidates previous mobile generation',async t=>{
 const f=await setup(t);await f.login();await f.bridge.tick();const s=(await f.call('/remote/snapshot')).data.sessions[0];
 const r=await f.call('/remote/commands','POST',{clientRequestId:'engine_change',type:'send',sessionId:s.id,generation:s.generation,text:'use visible engine'});
 f.state.engine='grok';await f.bridge.tick();assert.equal((await f.call('/remote/commands/'+r.data.command.id)).data.command.result.code,'stale_generation');assert.equal(f.posts.length,0);
});
test('unsupported schema constraints cannot become mobile-answerable after one or two projections',()=>{
 const base={type:'object',properties:{value:{type:'string'}},required:['value']};
 const schemas=[
   {...base,allOf:[{properties:{value:{minLength:3}}}]},
   {...base,$ref:'#/$defs/value'},
   {...base,properties:{value:{type:'string',pattern:'^yes$'}}},
   {...base,properties:{value:{type:'string',allOf:[{minLength:3}]}}},
   {...base,properties:{value:{type:'string',$ref:'#/a'}}},
   {...base,properties:{value:{type:'integer',multipleOf:2}}},
   {...base,properties:{value:{type:'string',oneOf:[{const:'yes'}]}}},
   {...base,additionalProperties:true},
 ];
 for(const schema of schemas){
   const once=projectSession({id:'s',messages:[{id:'a',role:'agent',interactionRequests:[{id:'i',kind:'mcpForm',status:'pending',requestedSchema:schema}]}]});
   const twice=projectSession(once,true);
   for(const s of [once,twice]){
     assert.equal(s.messages[0].interactionRequests[0].requiresDesktop,true);
     assert.equal(s.messages[0].interactionRequests[0].requestedSchema,undefined);
     for(const action of ['accept','decline','cancel'])assert.throws(()=>checkTarget({type:'respondInteraction',sessionId:'s',generation:s.generation,requestId:'i',action,content:{value:'yes'}},s),/requires_desktop/);
   }
 }
 const forced=projectSession({id:'s',messages:[{id:'a',role:'agent',interactionRequests:[{id:'i',kind:'mcpForm',status:'pending',requiresDesktop:true,requestedSchema:base}]}]});
 assert.equal(projectSession(forced,true).messages[0].interactionRequests[0].requiresDesktop,true);
});
test('supported form constraints survive reprojection and defaults remain excluded',()=>{
 const schema={type:'object',additionalProperties:false,required:['value','count'],properties:{value:{type:'string',minLength:2,maxLength:8,enum:['yes','no'],default:'SECRET'},count:{type:'integer',minimum:1,maximum:4},flags:{type:'array',items:{type:'string',enum:['a','b']},minItems:1,maxItems:2}}};
 const s=projectSession(projectSession({id:'s',messages:[{id:'a',role:'agent',interactionRequests:[{id:'i',kind:'mcpForm',status:'pending',requestedSchema:schema}]}]}),true);
 const card=s.messages[0].interactionRequests[0];assert.equal(card.requiresDesktop,false);const expected=structuredClone(schema);delete expected.properties.value.default;
 assert.deepEqual(JSON.parse(JSON.stringify(card.requestedSchema)),expected);
});
test('desktop-only and explicit elevated approval flags survive projections and block all remote choices',()=>{
 for(const flag of [{requiresDesktop:true},{highPrivilege:true},{highRisk:true},{elevated:true},{kind:'permissions'}]){
   const s=projectSession(projectSession({id:'s',messages:[{id:'a',role:'agent',approvals:[{id:'p',status:'pending',decisions:['allow_once','reject'],...flag}]}]}),true);
   assert.equal(s.messages[0].approvals[0].requiresDesktop,true);
   for(const decision of ['allow_once','reject','cancel'])assert.throws(()=>checkTarget({type:'respondApproval',sessionId:'s',generation:s.generation,requestId:'p',decision},s),/requires_desktop/);
 }
});
test('HTTP submission and bridge recheck both reject schema that requires desktop handling',async t=>{
 const f=await setup(t);await f.login();await f.bridge.tick();let s=(await f.call('/remote/snapshot')).data.sessions[0];
 const c={clientRequestId:'schema_changed',type:'respondInteraction',sessionId:s.id,generation:s.generation,requestId:'form_1',action:'accept',content:{value:'yes'}};
 const queued=await f.call('/remote/commands','POST',c);assert.equal(queued.status,202);
 f.state.messages[0].interactionRequests[0].requestedSchema.properties.value.pattern='^yes$';
 await f.bridge.tick();assert.equal((await f.call('/remote/commands/'+queued.data.command.id)).data.command.result.code,'requires_desktop');assert.equal(f.posts.length,0);
 s=(await f.call('/remote/snapshot')).data.sessions[0];assert.equal(s.messages[0].interactionRequests[0].requiresDesktop,true);
 assert.equal((await f.call('/remote/commands','POST',{...c,clientRequestId:'schema_direct'})).status,409);
 f.state.messages[0].approvals[0].requiresDesktop=true;await f.bridge.tick();
 assert.equal((await f.call('/remote/commands','POST',{clientRequestId:'approval_desktop',type:'respondApproval',sessionId:s.id,generation:s.generation,requestId:'approval_1',decision:'allow_once'})).status,409);
});
