'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {projectSessionV2}=require('../lib/protocol-v2.cjs');
const {projectSession}=require('../lib/protocol.cjs');
const {createBridge}=require('../bridge.cjs');
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',r));
const close=s=>new Promise(r=>{s.closeAllConnections();s.close(r);});
const delay=ms=>new Promise(r=>setTimeout(r,ms));
test('v2 execution byte caps, safe cross-platform paths, ACP replacements and counts survive reprojection',()=>{
 const diff=Array.from({length:2000},()=>'+abcdef').join('\n');
 const s=projectSessionV2({id:'s',messages:[{id:'m',role:'agent',execution:{items:[{id:'i',type:'fileChange',files:[
  {path:'C:\\project\\src\\file.js',diff}, {path:'C:\\Users\\private\\outside.js',diff:'SECRET'}, {path:'../outside',diff:'SECRET'}, {path:'\\\\host\\share\\private.js',diff:'SECRET'}]}],thoughts:[]}}]},false,{projectRoot:'C:\\project'});
 assert.equal(s.messages[0].execution.items[0].files.length,1);assert.equal(s.messages[0].execution.items[0].files[0].path,'src/file.js');
 assert.equal(s.messages[0].execution.items[0].files[0].added,2000);
 const twice=projectSessionV2(s,true);assert.equal(twice.messages[0].execution.items[0].files[0].added,2000);assert.equal(twice.messages[0].execution.items[0].files[0].diffTruncated,true);
 const planOnly=projectSessionV2({id:'s',messages:[{id:'m',role:'agent',execution:{plan:Array.from({length:100},()=>({step:'中'.repeat(500)}))}}]});
 assert.ok(Buffer.byteLength(JSON.stringify(planOnly.messages[0].execution))<=65536);assert.equal(planOnly.messages[0].execution.planTruncated,true);
 const acp=projectSessionV2({id:'s',messages:[{id:'m',role:'agent',execution:{items:[{id:'i',status:'done',diffs:[{path:'/project/a.js',oldText:'same\nold\nend',newText:'same\nnew\nextra\nend'}]}]}}]},false,{projectRoot:'/project'});
 const item=acp.messages[0].execution.items[0];assert.equal(item.status,'completed');assert.equal(item.files[0].path,'a.js');assert.equal(item.files[0].added,2);assert.equal(item.files[0].removed,1);
});
async function fixture(t,options={}) {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mh-bridge-v2-')),projectRoot=path.join(dir,'project');
 const states=new Map(),uploads=[],posts=[],commands=[],indexed=new Set();let tasks=[],workflows=[],modelReads=0;
 const local=http.createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json');const u=new URL(req.url,'http://local');let value;
  if(req.method==='GET') {
   if(u.pathname==='/api/sessions')value={sessions:[...states.values()].map(s=>u.searchParams.get('summary')==='remote'?{...s,messages:s.messages.slice(-1).map(m=>({id:m.id,role:m.role,text:m.text.slice(0,16000),status:m.status})),generation:projectSession(s).generation}:s)};
   else if(u.pathname==='/api/projects')value={projects:[{id:'p',label:'Project',path:projectRoot}]};
   else if(u.pathname==='/api/engines')value={engines:[{id:'codex',name:'Codex',found:true,canSteer:false}]};
   else if(u.pathname==='/api/engines/codex/models'){modelReads++;value={models:[{id:'provider/model',name:'Model',efforts:['high']}]};}
   else if(u.pathname==='/api/settings')value={defaultEngine:'codex',defaultModel:'provider/model',executionMode:'read-only',teams:[]};
   else if(u.pathname==='/api/tasks')value={tasks};
   else if(u.pathname==='/api/workflows')value={workflows};
   else if(u.pathname.startsWith('/api/sessions/'))value=states.get(u.pathname.split('/').at(-1));
  } else {
   let body='';for await(const c of req)body+=c;posts.push({path:u.pathname,body:JSON.parse(body)});
   if(u.pathname==='/api/sessions'){value=state('created');states.set(value.id,value);res.statusCode=201;}
   else if(u.pathname==='/api/sessions/created/messages'){value={task:{id:'task'}};res.statusCode=202;}
  }
  if(value===undefined){res.statusCode=404;value={};}res.end(JSON.stringify(value));
 });
 const remote=http.createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json');let body='';for await(const c of req)body+=c;
  const value=body?JSON.parse(body):undefined;
  if(req.url==='/remote/device/commands'){res.end(JSON.stringify({commands:commands.splice(0,1)}));return;}
  uploads.push({path:req.url,body:value,bytes:Buffer.byteLength(body)});
  if(req.url==='/remote/device/index'){indexed.clear();for(const s of value.sessions)indexed.add(s.id);}
  if(req.url.startsWith('/remote/device/sessions/')&&!indexed.has(value.session.id)){res.statusCode=409;res.end('{}');return;}
  res.end('{}');
 });await listen(local);await listen(remote);
 const bridge=createBridge({serverUrl:'http://127.0.0.1:'+remote.address().port,localUrl:'http://127.0.0.1:'+local.address().port,deviceToken:'d'.repeat(48),insecureLocalTest:true,shareMode:'all',journalPath:path.join(dir,'journal.json'),...options});
 t.after(async()=>{await bridge.stop();await close(local);await close(remote);assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('mh-bridge-v2-'));await fs.rm(dir,{recursive:true,force:true});});
 function state(id,extra={}){return {id,engine:'codex',title:id,project:projectRoot,rev:1,messages:[],...extra};}
 return {bridge,states,uploads,posts,commands,state,projectRoot,setRuntime(t,w){tasks=t;workflows=w;},modelReads:()=>modelReads};
}
test('v2 actual engine/task/workflow shapes and continuously dirty index deliver after bounded debounce',async t=>{
 const f=await fixture(t,{syncDebounceMs:40});f.states.set('first',f.state('first'));await f.bridge.tick();
 const meta=f.uploads.find(u=>u.path==='/remote/device/meta').body;assert.equal(meta.engines[0].available,true);assert.equal(meta.engines[0].models[0].id,'provider/model');
 f.states.set('new',f.state('new'));f.states.set('paused',f.state('paused'));f.setRuntime([{sessionId:'new',status:'queued'}],[{id:'wf',sessionId:'paused',status:'paused'}]);
 await f.bridge.tick();assert.equal(f.uploads.filter(u=>u.path==='/remote/device/sessions/new').length,0);
 for(let i=0;i<5;i++){f.states.get('new').rev++;await delay(15);await f.bridge.tick();}
 const index=f.uploads.filter(u=>u.path==='/remote/device/index').at(-1).body.sessions;
 assert.equal(index.find(s=>s.id==='new').status,'queued');assert.equal(index.find(s=>s.id==='paused').status,'paused');assert.equal(index.find(s=>s.id==='paused').workflowId,'wf');assert.ok(f.uploads.some(u=>u.path==='/remote/device/sessions/new'));assert.equal(f.modelReads(),1);
 f.commands.push({id:'cmd',leaseId:'lease',expiresAt:new Date(Date.now()+60000).toISOString(),clientRequestId:'create',type:'createSession',projectId:'p',engine:'codex',executionMode:'project',text:'task'});
 await f.bridge.tick();const result=f.uploads.filter(u=>u.path==='/remote/device/results').at(-1).body;assert.equal(result.status,'succeeded');assert.equal(result.result.sessionId,'created');assert.equal(f.posts[0].body.project,f.projectRoot);
});
test('v2 huge histories fit legacy snapshot and individual detail transport budgets without losing newest message',async t=>{
 const f=await fixture(t,{syncDebounceMs:0});
 for(let i=0;i<5;i++)f.states.set('s'+i,f.state('s'+i,{messages:Array.from({length:i===0?500:80},(_,j)=>({id:'m'+j,role:'agent',text:'中'.repeat(16000)}))}));
 await f.bridge.tick();
 for(const upload of f.uploads.filter(u=>u.path==='/remote/device/snapshot'))assert.ok(upload.bytes<=4000000);
 for(const upload of f.uploads.filter(u=>u.path.startsWith('/remote/device/sessions/')))assert.ok(upload.bytes<=2*1024*1024);
 const detail=f.uploads.find(u=>u.path==='/remote/device/sessions/s0').body.session;assert.equal(detail.messagesTruncated,true);assert.equal(detail.messages.at(-1).id,'m499');
});
