'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {createRemoteServer}=require('../server.cjs');
const {createBridge}=require('../bridge.cjs');
const deviceToken='test_device_'+ 'D'.repeat(48),mobileToken='test_mobile_'+ 'M'.repeat(48);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const close=server=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});
const errorCode=response=>response.data.error?.code || response.data.error;
const stamp=()=>new Date().toISOString();
function summary(id,extra={}) {return {id,title:'Task '+id,engine:'codex',model:'model',status:'idle',project:{id:'p1',label:'Fixture'},rev:1,lastActivityAt:stamp(),updatedAt:stamp(),generation:'generation_'+id,preview:'visible preview',pending:{approvals:0,inputs:0,interactions:0},...extra};}
async function setup(t,extra={}) {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mh-app-v2-'));
 const options={deviceToken,mobileToken,publicOrigin:'http://127.0.0.1:0',insecureLocalTest:true,dataDir:path.join(dir,'server'),...extra};
 let server=createRemoteServer(options);await listen(server);let origin=server.remote.publicOrigin,token='';const servers=[server],bridges=[];
 async function call(route,method='GET',body,headers={}) {
  const response=await fetch(origin+route,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})});
  return {status:response.status,data:await response.json(),headers:response.headers};
 }
 const device=(route,body,method='POST')=>call('/remote/device/'+route,method,body,{Authorization:'Bearer '+deviceToken});
 async function online(){const response=await device('snapshot',{capturedAt:stamp(),sessions:[]});assert.equal(response.status,200);}
 async function issue(){const response=await device('pairing',{});assert.equal(response.status,200);return response.data.code;}
 async function pair(){const response=await call('/remote/app/pair','POST',{code:await issue(),deviceName:'Fixture phone',platform:'android'});assert.equal(response.status,200,JSON.stringify(response.data));token=response.data.appToken;return response;}
 async function index(rows,extra={}) {const response=await device('index',{capturedAt:stamp(),sessions:rows,...extra});assert.equal(response.status,200,JSON.stringify(response.data));return response;}
 async function detail(session){const response=await device('sessions/'+session.id,{capturedAt:stamp(),session});assert.equal(response.status,200,JSON.stringify(response.data));return response;}
 async function restart(){await close(server);server=createRemoteServer(options);servers.push(server);await listen(server);origin=server.remote.publicOrigin;}
 t.after(async()=>{for(const bridge of bridges)await bridge.stop();for(const s of servers)if(s.listening)await close(s);assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('mh-app-v2-'));await fs.rm(dir,{recursive:true,force:true});});
 return {dir,call,device,online,issue,pair,index,detail,restart,bridges,get server(){return server;},get origin(){return origin;},get token(){return token;}};
}

test('v2 native pairing persists only token hashes, survives restart, disconnect and individual revocation',async t=>{
 const f=await setup(t);await f.online();const paired=await f.pair();assert.match(f.token,/^mha_[A-Za-z0-9_-]{43}$/);assert.equal(paired.data.app.name,'Fixture phone');
 assert.equal((await f.call('/remote/app/overview')).status,200);
 assert.equal((await f.call('/remote/app/overview','GET',undefined,{Origin:'https://evil.invalid'})).status,403);
 assert.equal((await f.call('/remote/app/overview','GET',undefined,{Authorization:'Bearer bad'})).status,401);
 const stored=await fs.readFile(path.join(f.dir,'server','apps.json'),'utf8');assert.ok(!stored.includes(f.token));assert.ok(!stored.includes(deviceToken));
 await f.restart();const overview=await f.call('/remote/app/overview');assert.equal(overview.status,200);assert.equal(overview.data.device.online,false);
 await f.online();await f.device('disconnect',{});assert.equal((await f.call('/remote/app/overview')).status,200);
 const apps=await f.device('apps',undefined,'GET');assert.equal(apps.status,200);assert.equal(apps.data.apps.length,1);assert.equal(apps.data.apps[0].id,paired.data.app.id);assert.ok(apps.data.apps[0].lastSeenAt);
 assert.equal((await f.device('apps/'+paired.data.app.id,undefined,'DELETE')).status,200);
 const revoked=await f.call('/remote/app/overview');assert.equal(revoked.status,401);assert.equal(errorCode(revoked),'app_revoked');await f.restart();assert.equal(errorCode(await f.call('/remote/app/overview')),'app_revoked');
});

test('v2 pairing rejects malformed, wrong, repeated, expired and offline codes and shares v1 code pool',async t=>{
 const f=await setup(t,{pairingTtlMs:100});await f.online();
 assert.equal(errorCode(await f.call('/remote/app/pair','POST',{code:'bad'})),'invalid_pairing_code');
 assert.equal(errorCode(await f.call('/remote/app/pair','POST',{code:'AAAAAAAAAA'})),'pairing_unavailable');
 let code=await f.issue();assert.equal((await f.call('/remote/app/pair','POST',{code})).status,200);assert.equal(errorCode(await f.call('/remote/app/pair','POST',{code})),'pairing_unavailable');
 code=await f.issue();const cookie=await f.call('/remote/pairing/redeem','POST',{code},{Origin:f.origin});assert.equal(cookie.status,200);assert.equal(errorCode(await f.call('/remote/app/pair','POST',{code})),'pairing_unavailable');
 code=await f.issue();await delay(140);assert.equal(errorCode(await f.call('/remote/app/pair','POST',{code})),'pairing_unavailable');
 code=await f.issue();await f.device('disconnect',{});const offline=await f.call('/remote/app/pair','POST',{code});assert.equal(offline.status,409);assert.equal(errorCode(offline),'device_offline');
});

test('v2 pairing enforces IP limits and app capacity without replacing an existing app',async t=>{
 const limited=await setup(t);await limited.online();let response;for(let i=0;i<11;i++)response=await limited.call('/remote/app/pair','POST',{code:'AAAAAAAAAA'});assert.equal(response.status,429);assert.equal(errorCode(response),'rate_limited');
 const f=await setup(t,{maxApps:1});await f.online();await f.pair();response=await f.call('/remote/app/pair','POST',{code:await f.issue()});assert.equal(response.status,409);assert.equal(errorCode(response),'too_many_apps');assert.equal((await f.call('/remote/app/overview')).status,200);
});

test('v2 index and detail uploads are independent; message pagination retains newest 500 and mirrors offline',async t=>{
 const f=await setup(t);await f.online();await f.pair();const row=summary('history');await f.index([row]);
 const messages=Array.from({length:510},(_,i)=>({id:'m'+i,role:i%2?'agent':'user',status:'completed',text:i===509?'x'.repeat(17000):'message '+i}));await f.detail({...row,executionMode:'project',effort:'high',messages});
 let page=await f.call('/remote/app/sessions/history?limit=3');assert.equal(page.status,200);assert.deepEqual(page.data.messages.map(m=>m.id),['m507','m508','m509']);assert.equal(page.data.hasMore,true);assert.equal(page.data.messages[2].text.length,16000);
 const earlier=[];let before='m507';do {page=await f.call('/remote/app/sessions/history?before='+before+'&limit=100');assert.equal(page.status,200);earlier.unshift(...page.data.messages);before=page.data.messages[0]?.id;}while(page.data.hasMore);assert.equal(earlier.length,497);assert.equal(earlier[0].id,'m10');assert.equal(earlier.at(-1).id,'m506');assert.equal(page.data.hasMore,false);
 assert.equal(page.data.session.effort,'high');assert.equal(page.data.session.executionMode,'project');
 await f.device('disconnect',{});assert.equal((await f.call('/remote/app/sessions/history?limit=1')).data.messages[0].id,'m509');await f.restart();assert.equal((await f.call('/remote/app/sessions/history?limit=1')).data.messages[0].id,'m509');
});

test('v2 session index filters, ordering, cursors and deleted tombstones',async t=>{
 const f=await setup(t);await f.online();await f.pair();const rows=[summary('old',{lastActivityAt:'2026-01-01T00:00:00.000Z'}),summary('new',{lastActivityAt:'2026-02-01T00:00:00.000Z',title:'Searchable',status:'running'}),summary('middle',{lastActivityAt:'2026-01-15T00:00:00.000Z',project:{id:'p2',label:'Other'}})];await f.index(rows);
 let page=await f.call('/remote/app/sessions?limit=2');assert.deepEqual(page.data.sessions.map(s=>s.id),['new','middle']);assert.ok(page.data.nextCursor);page=await f.call('/remote/app/sessions?limit=2&cursor='+encodeURIComponent(page.data.nextCursor));assert.deepEqual(page.data.sessions.map(s=>s.id),['old']);
 page=await f.call('/remote/app/sessions?q=searchable&status=running&project=p1');assert.deepEqual(page.data.sessions.map(s=>s.id),['new']);
 await f.detail({...rows[0],messages:[{id:'m1',role:'agent',text:'retained'}]});await f.index(rows.slice(1));page=await f.call('/remote/app/sessions');assert.equal(page.data.sessions.find(s=>s.id==='old').deleted,true);assert.equal((await f.call('/remote/app/sessions/old')).data.messages[0].text,'retained');
});

test('v2 excluded archived or overflow sessions stay hidden across restart, restore safely, and real deletion remains readable',async t=>{
 const f=await setup(t);await f.online();await f.pair();const row=summary('visibility');await f.index([row]);await f.detail({...row,messages:[{id:'visible_history',role:'agent',text:'preserved history'}]});
 await f.index([],{excludedSessionIds:[row.id]});assert.deepEqual((await f.call('/remote/app/sessions')).data.sessions,[]);assert.equal((await f.call('/remote/app/sessions/'+row.id)).status,404);assert.deepEqual((await f.call('/remote/app/overview')).data.attention,[]);
 await f.restart();assert.deepEqual((await f.call('/remote/app/sessions')).data.sessions,[]);assert.equal((await f.call('/remote/app/sessions/'+row.id)).status,404);
 await f.index([row]);assert.equal((await f.call('/remote/app/sessions/'+row.id)).data.messages[0].text,'preserved history');assert.equal((await f.call('/remote/app/sessions')).data.sessions[0].deleted,undefined);
 await f.index([]);const removed=(await f.call('/remote/app/sessions')).data.sessions[0];assert.equal(removed.id,row.id);assert.equal(removed.deleted,true);assert.equal((await f.call('/remote/app/sessions/'+row.id)).data.messages[0].text,'preserved history');
});

test('v2 long polling returns immediately, times out, survives restart, resets and caps pending polls',async t=>{
 const f=await setup(t,{changesLimit:3});await f.online();await f.pair();let poll=await f.call('/remote/app/changes?since=0&wait=0');assert.equal(poll.status,200);let cursor=poll.data.cursor;
 await f.index([summary('change')]);poll=await f.call('/remote/app/changes?since='+cursor+'&wait=1');assert.ok(poll.data.cursor>cursor);assert.ok(poll.data.changes.some(change=>change.kind==='index'));cursor=poll.data.cursor;
 const started=Date.now();poll=await f.call('/remote/app/changes?since='+cursor+'&wait=0.06');assert.ok(Date.now()-started>=30);assert.deepEqual(poll.data.changes,[]);assert.equal(poll.data.reset,false);
 const waking=f.call('/remote/app/changes?since='+cursor+'&wait=1');await delay(30);await f.index([summary('change',{rev:2})]);const awakened=await waking;assert.ok(awakened.data.changes.some(change=>change.kind==='index'));cursor=awakened.data.cursor;
 const first=f.call('/remote/app/changes?since='+cursor+'&wait=0.3'),second=f.call('/remote/app/changes?since='+cursor+'&wait=0.3');await delay(30);const thirdStarted=Date.now();const third=await f.call('/remote/app/changes?since='+cursor+'&wait=0.3');assert.deepEqual(third.data.changes,[]);assert.ok(Date.now()-thirdStarted<200);await Promise.all([first,second]);
 await f.restart();poll=await f.call('/remote/app/changes?since='+cursor+'&wait=0');assert.ok(poll.data.cursor>=cursor);cursor=poll.data.cursor;
 for(let i=0;i<5;i++)await f.index([summary('change',{rev:2+i})]);poll=await f.call('/remote/app/changes?since=0&wait=0');assert.equal(poll.data.reset,true);assert.ok(poll.data.cursor>cursor);
});

test('v2 createSession rejects unknown projects and full access, preserves idempotency and result session ID',async t=>{
 const f=await setup(t);await f.online();await f.pair();await f.device('meta',{projects:[{id:'p1',label:'Fixture'}],engines:[{id:'codex',name:'Codex',available:true,models:[]}],defaults:{engine:'codex'},teams:[]});
 const command={clientRequestId:'create_once',type:'createSession',projectId:'p1',engine:'codex',executionMode:'project',text:'fixture task'};
 const unknown=await f.call('/remote/app/commands','POST',{...command,projectId:'unknown'});assert.equal(unknown.status,409);assert.equal(errorCode(unknown),'unknown_project');
 const full=await f.call('/remote/app/commands','POST',{...command,executionMode:'full'});assert.equal(errorCode(full),'full_access_desktop_only');
 assert.equal((await f.call('/remote/app/commands','POST',{...command,projectId:'C:\\private'})).status,400);
 const created=await f.call('/remote/app/commands','POST',command);assert.equal(created.status,202);const repeat=await f.call('/remote/app/commands','POST',command);assert.equal(repeat.data.command.id,created.data.command.id);assert.equal((await f.call('/remote/app/commands','POST',{...command,text:'different'})).status,409);
 const lease=(await f.device('commands',undefined,'GET')).data.commands[0];assert.equal(lease.type,'createSession');assert.equal((await f.device('results',{id:lease.id,leaseId:lease.leaseId,status:'succeeded',result:{sessionId:'created_session',httpStatus:202}})).status,200);
 const receipt=await f.call('/remote/app/commands/'+created.data.command.id);assert.equal(receipt.data.command.status,'succeeded');assert.equal(receipt.data.command.result.sessionId,'created_session');
});

test('v2 revocation during a streaming command body prevents dispatch after device reconnect',async t=>{
 const f=await setup(t);await f.online();const paired=await f.pair();const row=summary('slow');await f.index([row]);await f.detail({...row,messages:[]});
 const payload=JSON.stringify({clientRequestId:'slow_body',type:'send',sessionId:row.id,generation:row.generation,text:'must never dispatch'});let finish;
 const pending=new Promise((resolve,reject)=>{const req=http.request(f.origin+'/remote/app/commands',{method:'POST',headers:{Authorization:'Bearer '+f.token,'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}},res=>{let body='';res.setEncoding('utf8');res.on('data',chunk=>{body+=chunk;});res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(body)}));});req.on('error',reject);req.write(payload.slice(0,25));finish=()=>req.end(payload.slice(25));});
 await delay(30);await f.device('apps/'+paired.data.app.id,undefined,'DELETE');await f.device('disconnect',{});await f.online();finish();const result=await pending;assert.equal(result.status,401);assert.equal(errorCode(result),'app_revoked');assert.deepEqual((await f.device('commands',undefined,'GET')).data.commands,[]);
});

test('v2 revoking an app releases all pending change polls with app_revoked',async t=>{
 const f=await setup(t);await f.online();const paired=await f.pair();const cursor=(await f.call('/remote/app/changes?since=0&wait=0')).data.cursor;
 const first=f.call('/remote/app/changes?since='+cursor+'&wait=10'),second=f.call('/remote/app/changes?since='+cursor+'&wait=10');await delay(30);await f.device('apps/'+paired.data.app.id,undefined,'DELETE');for(const response of await Promise.all([first,second])){assert.equal(response.status,401);assert.equal(errorCode(response),'app_revoked');}
 await f.pair();const next=(await f.call('/remote/app/changes?since=0&wait=0')).data.cursor;const start=Date.now();assert.deepEqual((await f.call('/remote/app/changes?since='+next+'&wait=0.05')).data.changes,[]);assert.ok(Date.now()-start>=25);
});

test('v2 app queued and leased commands restart as unknown without payload persistence or redelivery',async t=>{
 const f=await setup(t);await f.online();await f.pair();const row=summary('restart');await f.index([row]);await f.detail({...row,messages:[]});const base={type:'send',sessionId:row.id,generation:row.generation,text:'DO_NOT_PERSIST_V2_PAYLOAD'};
 const leased=await f.call('/remote/app/commands','POST',{...base,clientRequestId:'app_leased'});const batch=await f.device('commands',undefined,'GET');assert.equal(batch.data.commands[0].id,leased.data.command.id);const queued=await f.call('/remote/app/commands','POST',{...base,clientRequestId:'app_queued'});assert.equal(queued.status,202);assert.ok(!(await fs.readFile(path.join(f.dir,'server','commands.json'),'utf8')).includes(base.text));
 await f.restart();await f.online();for(const command of [leased,queued]){const receipt=await f.call('/remote/app/commands/'+command.data.command.id);assert.equal(receipt.data.command.status,'unknown');assert.equal(receipt.data.command.result.code,'server_restarted');}
 assert.deepEqual((await f.device('commands',undefined,'GET')).data.commands,[]);assert.equal((await f.call('/remote/app/commands','POST',{...base,clientRequestId:'app_queued'})).data.command.id,queued.data.command.id);
});

test('v2 preserves over 400 deleted index tombstones across restart',async t=>{
 const f=await setup(t);await f.online();await f.pair();for(let batch=0;batch<4;batch++)await f.index(Array.from({length:150},(_,i)=>summary('batch_'+batch+'_'+i)));await f.restart();let cursor='',rows=[];do{const response=await f.call('/remote/app/sessions?limit=200'+(cursor?'&cursor='+encodeURIComponent(cursor):''));assert.equal(response.status,200);rows.push(...response.data.sessions);cursor=response.data.nextCursor;}while(cursor);assert.equal(rows.length,600);assert.equal(rows.filter(row=>row.deleted).length,450);assert.equal(rows.filter(row=>!row.deleted).length,150);
});

test('v2 lastSeen persistence is throttled during requests and flushed on server close',async t=>{
 const f=await setup(t);await f.online();await f.pair();const file=path.join(f.dir,'server','apps.json');const initial=JSON.parse(await fs.readFile(file,'utf8'))[0].lastSeenAt;await delay(20);assert.equal((await f.call('/remote/app/overview')).status,200);assert.equal(JSON.parse(await fs.readFile(file,'utf8'))[0].lastSeenAt,initial);await f.restart();assert.ok(Date.parse(JSON.parse(await fs.readFile(file,'utf8'))[0].lastSeenAt)>Date.parse(initial));
});

test('v2 app receipts and idempotency remain isolated between paired apps; disconnect never redelivers leases',async t=>{
 const f=await setup(t);await f.online();await f.pair();const firstToken=f.token,row=summary('owners');await f.index([row]);await f.detail({...row,messages:[]});const command={clientRequestId:'app_owner',type:'send',sessionId:row.id,generation:row.generation,text:'isolated fixture'};
 const first=await f.call('/remote/app/commands','POST',command);assert.equal(first.status,202);await f.pair();assert.equal((await f.call('/remote/app/commands/'+first.data.command.id)).status,404);const conflict=await f.call('/remote/app/commands','POST',command);assert.equal(conflict.status,409);assert.equal(errorCode(conflict),'idempotency_conflict');
 assert.equal((await f.device('commands',undefined,'GET')).data.commands[0].id,first.data.command.id);const queued=await f.call('/remote/app/commands','POST',{...command,clientRequestId:'second_owner'});assert.equal(queued.status,202);await f.device('disconnect',{});
 assert.equal((await f.call('/remote/app/commands/'+first.data.command.id,'GET',undefined,{Authorization:'Bearer '+firstToken})).data.command.status,'unknown');assert.equal((await f.call('/remote/app/commands/'+queued.data.command.id)).data.command.status,'expired');await f.online();assert.deepEqual((await f.device('commands',undefined,'GET')).data.commands,[]);
});

test('v1 rejects v2 command types and v2 setSession and resumeWorkflow validate their boundaries',async t=>{
 const f=await setup(t);await f.online();await f.pair();const row=summary('boundaries',{workflowId:'workflow_shared'});await f.index([row]);await f.detail({...row,messages:[]});const command={clientRequestId:'boundaries',sessionId:row.id,generation:row.generation};
 for(const extra of [{type:'setSession',title:'safe',engine:'codex'},{type:'setSession',title:'safe',executionMode:'full'},{type:'resumeWorkflow',workflowId:'workflow_shared',params:{}}])assert.equal((await f.call('/remote/app/commands','POST',{...command,...extra})).status,400);
 const mismatched=await f.call('/remote/app/commands','POST',{...command,type:'resumeWorkflow',workflowId:'workflow_other'});assert.equal(errorCode(mismatched),'workflow_not_shared');
 const login=await f.call('/remote/login','POST',{token:mobileToken},{Origin:f.origin});assert.equal(login.status,200);const headers={Origin:f.origin,cookie:login.headers.get('set-cookie').split(';')[0],'X-CSRF-Token':login.data.csrf};
 for(const type of ['createSession','steer','setSession','resumeWorkflow'])assert.equal((await f.call('/remote/commands','POST',{...command,type},headers)).status,400);
 assert.equal((await f.call('/remote/app/commands','POST',{...command,type:'setSession',title:'Safe title',pinned:true})).status,202);
});

async function bridgeFixture(t,bridgeOptions={},steerReply) {
 const f=await setup(t);const states=new Map();const uploads=[],posts=[],tasks=[],workflows=[];const projectRoot=path.join(f.dir,'project');await fs.mkdir(projectRoot);
 const local=http.createServer(async(req,res)=>{res.setHeader('Content-Type','application/json');const url=new URL(req.url,'http://local');
  if(req.method==='GET'&&url.pathname==='/api/sessions'){res.end(JSON.stringify({sessions:[...states.values()]}));return;}
  if(req.method==='GET'&&url.pathname==='/api/projects'){res.end(JSON.stringify({projects:[{id:'p1',label:'Fixture',path:projectRoot}]}));return;}
  if(req.method==='GET'&&url.pathname==='/api/engines'){res.end(JSON.stringify({engines:[{id:'codex',name:'Codex',found:true,models:[{id:'model',name:'Model'}]}]}));return;}
  if(req.method==='GET'&&url.pathname==='/api/tasks'){res.end(JSON.stringify({tasks}));return;}
  if(req.method==='GET'&&url.pathname==='/api/workflows'){res.end(JSON.stringify({workflows}));return;}
  if(req.method==='GET'&&url.pathname==='/api/settings'){res.end(JSON.stringify({defaultEngine:'codex',defaultModel:'model',defaultEffort:'high',executionMode:'project',teams:[]}));return;}
  if(req.method==='GET'&&url.pathname.startsWith('/api/sessions/')){const state=states.get(url.pathname.slice(14));if(state){res.end(JSON.stringify(state));return;}}
  if(['POST','PATCH'].includes(req.method)){let body='';for await(const chunk of req)body+=chunk;const data=JSON.parse(body);posts.push({path:url.pathname,body:data,method:req.method});
   if(url.pathname==='/api/sessions'){const state={id:'created_session',title:'Created',engine:'codex',project:projectRoot,rev:1,messages:[]};states.set(state.id,state);res.statusCode=201;res.end(JSON.stringify(state));return;}
   if(url.pathname==='/api/sessions/created_session/messages'){states.get('created_session').messages.push({id:'created_agent',role:'agent',status:'running',text:'started'});states.get('created_session').rev++;res.statusCode=202;res.end(JSON.stringify({task:{id:'task_created'}}));return;}
   if(url.pathname==='/api/sessions/p1/steer'){
    const [status,reply]=steerReply ? steerReply(data) : [409,{error:{code:'steer_unsupported'}}];
    res.statusCode=status;res.end(JSON.stringify(reply));return;
   }
   if(url.pathname==='/api/sessions/p1/messages'){res.statusCode=202;res.end(JSON.stringify({task:{id:'task_p1'}}));return;}
   if(url.pathname==='/api/sessions/p1'&&req.method==='PATCH'){Object.assign(states.get('p1'),data);states.get('p1').rev++;res.end(JSON.stringify(states.get('p1')));return;}
   if(url.pathname==='/api/workflows/workflow_p1/resume'){res.statusCode=202;res.end(JSON.stringify({ok:true}));return;}
  }
  res.statusCode=404;res.end('{}');
 });await listen(local);t.after(()=>close(local));
 // Observe actual accepted HTTP uploads without replacing either implementation.
 f.server.on('request',req=>{if(req.method==='POST'&&/^\/remote\/device\/(index|sessions\/)/.test(req.url))uploads.push(req.url);});
 const bridge=createBridge({serverUrl:f.origin,localUrl:'http://127.0.0.1:'+local.address().port,deviceToken,insecureLocalTest:true,shareMode:'all',sessionIds:[],journalPath:path.join(f.dir,'bridge.json'),syncDebounceMs:0,...bridgeOptions});f.bridges.push(bridge);
 const state=(id,extra={})=>({id,title:'Task '+id,engine:'codex',model:'model',project:projectRoot,rev:1,lastActivityAt:stamp(),messages:[{id:'a_'+id,role:'agent',status:'completed',text:'visible'}],...extra});
 return {...f,states,uploads,posts,tasks,workflows,bridge,state,projectRoot};
}

test('v2 all bridge includes new and child sessions, excludes archives, caps 200 and skips unchanged rev uploads',async t=>{
 const f=await bridgeFixture(t);f.states.set('first',f.state('first'));await f.bridge.tick();await f.pair();assert.deepEqual((await f.call('/remote/app/sessions')).data.sessions.map(s=>s.id),['first']);
 const firstUploads=f.uploads.filter(p=>p==='/remote/device/sessions/first').length;assert.equal(firstUploads,1);await f.bridge.tick();assert.equal(f.uploads.filter(p=>p==='/remote/device/sessions/first').length,firstUploads);
 f.states.set('child',f.state('child',{parentSessionId:'first'}));await f.bridge.tick();assert.ok((await f.call('/remote/app/sessions')).data.sessions.some(s=>s.id==='child'));
 f.states.get('first').archived=true;await f.bridge.tick();const archived=(await f.call('/remote/app/sessions')).data.sessions.find(s=>s.id==='first');assert.equal(archived,undefined);assert.equal((await f.call('/remote/app/sessions/first')).status,404);
 for(let i=0;i<202;i++)f.states.set('bulk_'+i,f.state('bulk_'+i,{lastActivityAt:new Date(Date.UTC(2026,9,24,0,0,i)).toISOString()}));await f.bridge.tick();let count=0,cursor='';do{const page=(await f.call('/remote/app/sessions?limit=100'+(cursor?'&cursor='+encodeURIComponent(cursor):''))).data;count+=page.sessions.filter(s=>!s.deleted).length;cursor=page.nextCursor;}while(cursor);assert.equal(count,200);assert.equal(f.bridge.stats().truncated,true);
});

test('v2 actual found engine and task/workflow API shapes drive meta, queued, running and paused overview',async t=>{
 const f=await bridgeFixture(t);for(const id of ['queued','running','paused','paused_child'])f.states.set(id,f.state(id,id==='paused_child'?{workflowId:'workflow_paused',parentSessionId:'paused'}:{}));
 f.tasks.push({id:'task_queued',sessionId:'queued',status:'queued'},{id:'task_running',sessionId:'running',status:'running'});f.workflows.push({id:'workflow_paused',sessionId:'paused',status:'paused',steps:[{sessionId:'paused_child'}]});await f.bridge.tick();await f.pair();const meta=(await f.call('/remote/app/meta')).data;assert.equal(meta.engines[0].available,true);assert.equal(meta.defaults.engine,'codex');assert.equal(meta.defaults.model,'model');assert.equal(meta.defaults.effort,'high');
 const rows=(await f.call('/remote/app/sessions')).data.sessions;for(const [id,status]of [['queued','queued'],['running','running'],['paused','paused'],['paused_child','paused']])assert.equal(rows.find(s=>s.id===id).status,status,id);
 const overview=(await f.call('/remote/app/overview')).data;assert.equal(overview.queued,1);assert.deepEqual(overview.running.map(s=>s.sessionId),['running']);assert.deepEqual(overview.attention.filter(a=>a.kind==='paused').map(a=>a.sessionId).sort(),['paused','paused_child']);
});

test('v2 continuous rev changes cannot starve debounced index updates or upload a new detail before its index',async t=>{
 const f=await bridgeFixture(t,{syncDebounceMs:120});f.states.set('active',f.state('active'));await f.bridge.tick();await f.pair();const initialIndexCount=f.uploads.filter(url=>url==='/remote/device/index').length;f.states.set('new_during_sync',f.state('new_during_sync'));
 for(let rev=2;rev<8;rev++){f.states.get('active').rev=rev;await f.bridge.tick();await delay(35);}
 assert.ok(f.uploads.filter(url=>url==='/remote/device/index').length>initialIndexCount);assert.ok((await f.call('/remote/app/sessions')).data.sessions.some(s=>s.id==='new_during_sync'));assert.equal((await f.call('/remote/app/sessions/new_during_sync')).status,200);
});

test('v2 bridge projects execution relative paths, diff counts, text limits and a 64 KB item budget',async t=>{
 const f=await bridgeFixture(t);const diff='--- a/file.js\n+++ b/file.js\n@@ -1 +1,2 @@\n-old\n+new\n+extra\n'+ ' '.repeat(7000);
 const item=i=>({id:'item_'+i,type:'fileChange',title:'Change',status:'completed',output:'O'.repeat(2500),files:[{path:path.join(f.projectRoot,'src','file.js'),kind:'update',diff}],command:'test'});
 f.states.set('execution',f.state('execution',{messages:[{id:'agent_execution',role:'agent',text:'done',status:'completed',execution:{plan:[{step:'Verify',status:'completed'}],items:Array.from({length:30},(_,i)=>item(i)),thoughts:'T'.repeat(2500)}}]}));await f.bridge.tick();await f.pair();const message=(await f.call('/remote/app/sessions/execution')).data.messages[0];const execution=message.execution;assert.ok(execution);assert.equal(execution.thoughts.length,2000);assert.equal(execution.itemsTruncated,true);assert.ok(Buffer.byteLength(JSON.stringify(execution))<=65536);assert.equal(execution.items.at(-1).id,'item_29');assert.ok(execution.items.length<30);
 const projected=execution.items.at(-1);assert.equal(projected.output.length,2000);assert.equal(projected.outputTruncated,true);assert.equal(projected.files[0].path,'src/file.js');assert.equal(projected.files[0].added,2);assert.equal(projected.files[0].removed,1);assert.equal(projected.files[0].diff.length,6000);assert.equal(projected.files[0].diffTruncated,true);assert.ok(!JSON.stringify(execution).includes(f.projectRoot));
});

test('v2 createSession traverses real outbound bridge once and newly created session is mirrored',async t=>{
 const f=await bridgeFixture(t);await f.bridge.tick();await f.pair();const command={clientRequestId:'create_bridge_once',type:'createSession',projectId:'p1',engine:'codex',executionMode:'project',text:'Start fixture task'};const submitted=await f.call('/remote/app/commands','POST',command);assert.equal(submitted.status,202,JSON.stringify(submitted.data));await f.bridge.tick();const receipt=await f.call('/remote/app/commands/'+submitted.data.command.id);assert.equal(receipt.data.command.status,'succeeded');assert.equal(receipt.data.command.result.sessionId,'created_session');assert.equal((await f.call('/remote/app/commands','POST',command)).data.command.id,submitted.data.command.id);await f.bridge.tick();assert.equal(f.posts.filter(p=>p.path==='/api/sessions').length,1);assert.equal(f.posts.filter(p=>p.path==='/api/sessions/created_session/messages').length,1);assert.ok((await f.call('/remote/app/sessions')).data.sessions.some(s=>s.id==='created_session'));
});

test('v2 P1 commands use constrained local routes, preserve turn options and return steer_unsupported',async t=>{
 const f=await bridgeFixture(t);f.states.set('p1',f.state('p1',{workflowId:'workflow_p1',busy:true,
  messages:[{id:'agent_p1',role:'agent',engine:'codex',status:'streaming',turnId:'turn_p1'}]}));await f.bridge.tick();await f.pair();
 async function run(extra,index){const row=(await f.call('/remote/app/sessions')).data.sessions.find(s=>s.id==='p1');const submitted=await f.call('/remote/app/commands','POST',{clientRequestId:'p1_'+index,sessionId:row.id,generation:row.generation,...extra});assert.equal(submitted.status,202,JSON.stringify(submitted.data));await f.bridge.tick();return (await f.call('/remote/app/commands/'+submitted.data.command.id)).data.command;}
 const send=await run({type:'send',text:'turn',engine:'codex',model:'model_other',effort:'high'},0);assert.equal(send.status,'succeeded');const message=f.posts.find(p=>p.path==='/api/sessions/p1/messages');assert.equal(message.body.model,'model_other');assert.equal(message.body.effort,'high');assert.equal(message.body.engine,'codex');
 const steer=await run({type:'steer',text:'adjust'},1);assert.equal(steer.status,'failed');assert.equal(steer.result.code,'steer_unsupported');
 assert.equal(f.posts.filter(p=>p.path==='/api/sessions/p1/steer').length,1);
 assert.equal((await run({type:'setSession',title:'Edited',pinned:true},2)).status,'succeeded');const update=f.posts.find(p=>p.method==='PATCH');assert.equal(update.path,'/api/sessions/p1');assert.deepEqual(update.body,{title:'Edited',pinned:true});
 assert.equal((await run({type:'resumeWorkflow',workflowId:'workflow_p1'},3)).status,'succeeded');assert.deepEqual(f.posts.find(p=>p.path==='/api/workflows/workflow_p1/resume').body,{});
});

test('v2 phone reads only a matched native steer ACK and never replays an ambiguous request',async t=>{
 const f=await bridgeFixture(t,{},body=>{
  const delivery={state:'accepted',requestId:body.clientRequestId,expectedTurnId:body.expectedTurnId,
   messageId:'reply_1',nativeId:'private_thread',fingerprint:'private_hash'};
  switch(body.text) {
   case 'save failed': return [500,{nativeAccepted:true,deliveryState:'accepted',
    delivery:{...delivery,persistencePending:true,persistenceError:'private_error'}}];
   case 'lost': return [409,{code:'STEER_DELIVERY_UNKNOWN',deliveryState:'unknown'}];
   case 'rejected': return [503,{nativeAccepted:false,deliveryState:'rejected'}];
   case 'wrong turn': return [200,{delivery:{...delivery,expectedTurnId:'other'}}];
   case 'wrong request': return [200,{delivery:{...delivery,requestId:'other'}}];
   case 'queued': return [202,{task:{id:'queued_task'}}];
   default: return [200,{delivery,message:{text:'private_body'}}];
  }
 });
 const agent={id:'live',role:'agent',engine:'codex',status:'streaming',turnId:'native:turn',taskId:'task_1'};
 const session=f.state('p1',{busy:true,messages:[{...agent,id:'older',turnId:'previous'},agent]});
 f.states.set('p1',session);await f.bridge.tick();await f.pair();
 const row=(await f.call('/remote/app/sessions')).data.sessions[0];
 const command={sessionId:'p1',generation:row.generation,type:'steer'};
 let seq=0;
 async function run(text,beforeDispatch) {
  const body={...command,text,clientRequestId:'phone_'+(++seq)};
  const submitted=await f.call('/remote/app/commands','POST',body);
  assert.equal(submitted.status,202);assert.equal(submitted.data.command.status,'queued');
  beforeDispatch?.();
  await f.bridge.tick();
  const receipt=(await f.call('/remote/app/commands/'+submitted.data.command.id)).data.command;
  assert.deepEqual((await f.call('/remote/app/commands','POST',body)).data.command,receipt);
  return receipt;
 }
 const first=await run('adjust');
 assert.equal(first.status,'succeeded');
 assert.deepEqual(first.result,{httpStatus:200,delivery:{state:'accepted',messageId:'reply_1'}});
 assert.deepEqual(f.posts[0].body,{text:'adjust',clientRequestId:'remote_phone_1',expectedTurnId:'native:turn',
  expectedAgentMessageId:'live',expectedTaskId:'task_1',expectedEngine:'codex',keepDraft:true});
 const saved=await run('save failed');
 assert.equal(saved.status,'succeeded');
 assert.deepEqual(saved.result,{httpStatus:500,delivery:{state:'accepted',messageId:'reply_1',persistencePending:true}});
 for (const text of ['lost','wrong turn','wrong request','queued']) {
  const receipt=await run(text);
  assert.equal(receipt.status,'unknown',text);
  assert.deepEqual(receipt.result.delivery,{state:'unknown'});
 }
 const rejected=await run('rejected');
 assert.equal(rejected.status,'failed');
 assert.deepEqual(rejected.result.delivery,{state:'rejected'});
 const posted=seq;
 assert.equal(f.posts.length,posted);
 agent.turnId=null;
 assert.equal((await run('starting')).result.code,'steer_turn_unavailable');
 agent.turnId='native:turn';agent.status='completed';
 assert.equal((await run('ended')).result.code,'steer_turn_unavailable');
 agent.status='streaming';
 const stale=await run('new turn',()=>session.messages.push({...agent,id:'new_reply',turnId:'another_turn'}));
 assert.equal(stale.result.code,'stale_generation');
 assert.equal(f.posts.length,posted);
 assert.doesNotMatch(await fs.readFile(path.join(f.dir,'server','commands.json'),'utf8'),/private_|native:turn/);
});

test('device results validate steer acknowledgement fields and command status before persistence',async t=>{
 const f=await setup(t);await f.online();await f.pair();
 const row=summary('s1',{status:'running'});await f.index([row]);await f.detail({...row,messages:[]});
 for (const type of ['steer','send']) {
  const command={clientRequestId:'validate_'+type,sessionId:row.id,generation:row.generation,type,text:'fixture'};
  assert.equal((await f.call('/remote/app/commands','POST',command)).status,202);
  const {id,leaseId}=(await f.device('commands',undefined,'GET')).data.commands[0];
  const report=delivery=>f.device('results',{id,leaseId,status:'succeeded',result:{httpStatus:200,delivery}});
  for (const delivery of [{state:'accepted',nativeId:'private'},{state:'unknown'},{state:'accepted',messageId:{}},
    {state:'accepted',persistencePending:'yes'}]) {
   assert.equal((await report(delivery)).status,400);
  }
  assert.equal((await report({state:'accepted'})).status,type==='steer'?200:400);
 }
});

test('an approval named steer still reports a local HTTP error as a failure',async t=>{
 const f=await bridgeFixture(t);
 const approvals=[{id:'steer',status:'pending',decisions:['reject']}];
 f.states.set('p1',f.state('p1',{messages:[{id:'reply',role:'agent',approvals}]}));
 await f.bridge.tick();await f.pair();
 const {generation}=(await f.call('/remote/app/sessions')).data.sessions[0];
 const command={clientRequestId:'reject_1',sessionId:'p1',generation,type:'respondApproval',requestId:'steer',decision:'reject'};
 const submitted=await f.call('/remote/app/commands','POST',command);
 assert.equal(submitted.status,202);
 await f.bridge.tick();
 const receipt=(await f.call('/remote/app/commands/'+submitted.data.command.id)).data.command;
 assert.equal(receipt.status,'failed');
 assert.equal(receipt.result.httpStatus,404);
});
