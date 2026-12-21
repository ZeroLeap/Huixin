'use strict';
// Production reader + actual isolated HTTP; all native sources are synthetic.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..'),backend=path.resolve(process.env.MH_NATIVE_SOURCE_TEST_ROOT||root);
const {createNativeHistory}=require(path.join(backend,'app/lib/native-history')),{createRelay}=require(path.join(backend,'app/lib/relay')),{createAppServer}=require(path.join(backend,'app/lib/http')),{createMemoryVault}=require(path.join(backend,'app/lib/model-sources'));
const engines=['codex','grok','claude','kimi'];

function makeMessages(engine,options={}){
 if(options.longSingle){
  const unit='中🚀A';
  const longText='BODY_'+engine+'_LONG_START_'+unit.repeat(180000)+'_END_'+engine;
  return[{role:'user',text:'Synthetic prompt for '+engine},{role:'agent',text:longText}];
 }
 const count=options.count??620,width=options.width??2200,pad='x'.repeat(Math.max(16,width));
 return Array.from({length:count},(_,i)=>({
  role:i%2===0?'user':'agent',
  text:i===0?'Synthetic prompt for '+engine:'BODY_'+engine+'_'+i+'_'+pad+(i===count-1?'_END_'+engine:''),
 }));
}

function buildFixture(dir,options={}){
 const home=path.join(dir,'home'),project=path.join(dir,'project'),stamp='2026-10-26T00:00:00.000Z';
 const sharedId='00000000-0000-4000-8000-000000000001';
 const nativeIds={codex:sharedId,grok:sharedId,claude:sharedId,kimi:sharedId};
 const codexRoot=path.join(home,'.codex','sessions'),grokRoot=path.join(home,'.grok','sessions');
 const claudeRoot=path.join(home,'.claude','projects'),kimiRoot=path.join(home,'.kimi','sessions');
 const piRoot=path.join(home,'.pi','agent','sessions'),kimi2Root=path.join(home,'.kimi-code','sessions');
 for(const d of[project,path.join(codexRoot,'2026','10','26'),path.join(grokRoot,'bucket',sharedId),path.join(claudeRoot,'proj'),path.join(kimiRoot,'hash',sharedId)])fs.mkdirSync(d,{recursive:true});
 const expected={},paths={};
 // Codex
 expected.codex=makeMessages('codex',options);
 paths.codex=path.join(codexRoot,'2026','10','26','rollout-'+sharedId+'.jsonl');
 const codexRows=[{type:'session_meta',timestamp:stamp,payload:{id:sharedId,cwd:project,timestamp:stamp}}];
 for(const m of expected.codex)codexRows.push({type:'event_msg',timestamp:stamp,payload:m.role==='user'?{type:'user_message',message:m.text}:{type:'agent_message',message:m.text,phase:'final_answer'}});
 fs.writeFileSync(paths.codex,codexRows.map(JSON.stringify).join('\n')+'\n');
 // Grok
 expected.grok=makeMessages('grok',options);
 paths.grok=path.join(grokRoot,'bucket',sharedId,'updates.jsonl');
 fs.writeFileSync(path.join(grokRoot,'bucket',sharedId,'summary.json'),JSON.stringify({info:{id:sharedId,cwd:project},created_at:stamp,updated_at:stamp,generated_title:'Synthetic Grok',current_model_id:'grok-synthetic'}));
 const grokRows=[];
 for(let i=0;i<expected.grok.length;i++){
  const m=expected.grok[i];
  grokRows.push({method:'session/update',params:{sessionId:sharedId,update:{sessionUpdate:m.role==='user'?'user_message_chunk':'agent_message_chunk',content:{type:'text',text:m.text},_meta:{promptIndex:Math.floor(i/2)}}}});
 }
 fs.writeFileSync(paths.grok,grokRows.map(JSON.stringify).join('\n')+'\n');
 // Claude (with filtered abandoned branch, sidechain, meta, and team rows)
 expected.claude=makeMessages('claude',options);
 paths.claude=path.join(claudeRoot,'proj',sharedId+'.jsonl');
 const claudeRows=[];
 let prev=null,seq=0;
 const addClaude=(type,role,text,parent,extra={})=>{const uuid='c-'+(++seq);claudeRows.push({uuid,parentUuid:parent,sessionId:sharedId,cwd:project,timestamp:stamp,type,message:{role,content:text},...extra});return uuid;};
 const rootUuid=addClaude('user','user',expected.claude[0].text,null);
 addClaude('assistant','assistant','FILTER_ABANDONED_BRANCH',rootUuid);
 addClaude('user','user','FILTER_SIDECHAIN_RECORD',rootUuid,{isSidechain:true});
 addClaude('user','user','FILTER_TEAM_RECORD',rootUuid,{teamName:'synthetic-team'});
 prev=rootUuid;
 prev=addClaude('user','user','FILTER_META_RECORD',prev,{isMeta:true});
 for(let i=1;i<expected.claude.length;i++){
  const m=expected.claude[i];
  prev=addClaude(m.role==='user'?'user':'assistant',m.role==='user'?'user':'assistant',m.text,prev);
 }
 fs.writeFileSync(paths.claude,claudeRows.map(JSON.stringify).join('\n')+'\n');
 // Kimi legacy
 expected.kimi=makeMessages('kimi',options);
 paths.kimi=path.join(kimiRoot,'hash',sharedId,'context.jsonl');
 const kimiRows=expected.kimi.map(m=>({role:m.role==='user'?'user':'assistant',content:m.text,timestamp:stamp}));
 fs.writeFileSync(paths.kimi,kimiRows.map(JSON.stringify).join('\n')+'\n');
 const roots={codex:[codexRoot],grok:[grokRoot],claude:[claudeRoot],kimi:[kimiRoot],pi:[piRoot],kimi2:[kimi2Root],dsh:[],antigravity:[],cursor:[]};
 const hashes=()=>Object.fromEntries(engines.map(e=>[e,crypto.createHash('sha256').update(fs.readFileSync(paths[e])).digest('hex')]));
 return{dir,home,project,roots,paths,nativeIds,expected,hashes,additional:{}};
}

function addAdditional(f,options={}){
 const count=options.count??620,width=options.width??2200,pad='y'.repeat(Math.max(16,width)),stamp='2026-10-26T00:00:00.000Z';
 const makeExtra=tag=>Array.from({length:count},(_,i)=>({role:i%2===0?'user':'agent',text:'ADDITIONAL_BODY_'+tag+'_'+i+'_'+pad}));
 // Pi format
 const piId='pi-session-0001',piDir=path.join(f.roots.pi[0],'proj'),piFile=path.join(piDir,piId+'.jsonl');
 fs.mkdirSync(piDir,{recursive:true});
 const piExpected=makeExtra('pi');
 const piRows=[{type:'session',version:3,id:piId,cwd:f.project,timestamp:stamp},{type:'session_info',name:'Synthetic Pi',timestamp:stamp}];
 let prev=null;
 for(let i=0;i<piExpected.length;i++){
  const m=piExpected[i],id='pi-'+i;
  piRows.push({type:'message',id,parentId:prev,timestamp:stamp,message:{role:m.role==='user'?'user':'assistant',content:[{type:'text',text:m.text}]}});
  prev=id;
 }
 fs.writeFileSync(piFile,piRows.map(JSON.stringify).join('\n')+'\n');
 // Kimi Code 2 format
 const kimi2Id='kimi2-session-0001',kimi2SessionDir=path.join(f.roots.kimi2[0],'hashdir',kimi2Id),kimi2WireDir=path.join(kimi2SessionDir,'agents','main'),kimi2File=path.join(kimi2WireDir,'wire.jsonl');
 fs.mkdirSync(kimi2WireDir,{recursive:true});
 fs.writeFileSync(path.join(kimi2SessionDir,'state.json'),JSON.stringify({cwd:f.project,title:'Synthetic Kimi2',createdAt:stamp,updatedAt:stamp}));
 const kimi2Expected=makeExtra('kimi2');
 const kimi2Rows=[{type:'metadata',protocol_version:'1.5'}];
 for(const m of kimi2Expected)kimi2Rows.push({type:'context.append_message',time:stamp,message:{role:m.role==='user'?'user':'assistant',content:[{type:'text',text:m.text}]}});
 fs.writeFileSync(kimi2File,kimi2Rows.map(JSON.stringify).join('\n')+'\n');
 f.additional={pi:{id:piId,file:piFile,expected:piExpected},kimi2:{id:kimi2Id,file:kimi2File,expected:kimi2Expected}};
}

async function collectPages(readPage,opts={}){
 const limit=opts.limit??37;let cursor=null,pages=0,segments=0;const raw=[];
 do{
  const page=await readPage(cursor?{cursor,limit}:{limit});
  pages++;
  for(const m of page.messages)if(m.segment&&m.segment.total>m.text.length)segments++;
  raw.unshift(...page.messages);
  cursor=page.nextCursor||null;
 }while(cursor);
 const merged=[];
 for(const m of raw){
  const prev=merged.at(-1);
  if(prev&&prev.id===m.id&&prev.segment&&m.segment&&prev.segment.end===m.segment.start){
   prev.text+=m.text;prev.segment={start:prev.segment.start,end:m.segment.end,total:m.segment.total};
  }else merged.push({...m});
 }
 return{pages,segments,messages:merged};
}

function assertMessages(actual,expected,label){
 assert.equal(actual.length,expected.length,label+': length mismatch');
 for(let i=0;i<expected.length;i++){
  assert.equal(actual[i].role,expected[i].role,label+'['+i+'].role');
  assert.equal(actual[i].text,expected[i].text,label+'['+i+'].text');
 }
}

function fixture(options={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mh-native-source-ref-'));
 const f=buildFixture(dir,options);
 f.pageIndexDir=path.join(f.dir,'page-index');fs.mkdirSync(f.pageIndexDir,{recursive:true});
 return f;
}
function reader(f){return createNativeHistory({roots:f.roots,home:f.home,pageIndexDir:f.pageIndexDir});}
function assertIndexesWithoutBody(dir){for(const name of fs.readdirSync(dir)){const file=path.join(dir,name),stat=fs.statSync(file);if(stat.isDirectory())assertIndexesWithoutBody(file);else{const bytes=fs.readFileSync(file);for(const canary of ['BODY_codex_','BODY_grok_','BODY_claude_','BODY_kimi_','ADDITIONAL_BODY_'])assert.equal(bytes.includes(Buffer.from(canary)),false,'offset indexes do not persist source transcript bodies');}}}
async function closeReader(t,r,f){t.after(async()=>{try{if(typeof r.close==='function')await r.close();assert.deepEqual(fs.readdirSync(f.pageIndexDir),[],'owned temporary offset indexes are released');}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});}

test('four real native formats retain every source message beyond 500 records and 1 MiB via tail-first pages',async t=>{
 const f=fixture(),r=reader(f),before=f.hashes();await closeReader(t,r,f);assert.equal(typeof r.readPage,'function');const items=(await r.list({limit:100})).items;assert.equal(items.length,4);assert.equal(new Set(items.map(i=>i.id)).size,4,'same native UUID is namespaced by engine');
 for(const engine of engines){await t.test(engine,async()=>{const item=items.find(i=>i.engine===engine);assert.ok(item);assert.ok(fs.statSync(f.paths[engine]).size>1024*1024);const tail=await r.readPage(item.id,{limit:37});assert.ok(tail.messages.at(-1).text.includes('_END_'+engine),'first page reaches the real latest message');const result=await collectPages(p=>r.readPage(item.id,p));assert.ok(result.pages>1);assertMessages(result.messages,f.expected[engine],engine);assert.ok(!result.messages.some(m=>/FILTER_(ABANDONED|SIDECHAIN|META|TEAM)/.test(m.text)),'discarded branches/meta/team messages remain excluded');});}
 assert.deepEqual(f.hashes(),before);
});

test('four formats preserve a greater-than-1-MiB Unicode single message through stable UTF16 segments',async t=>{
 const f=fixture({longSingle:true}),r=reader(f),before=f.hashes();await closeReader(t,r,f);const items=(await r.list({limit:100})).items;
 for(const engine of engines){await t.test(engine,async()=>{assert.ok(Buffer.byteLength(f.expected[engine][1].text,'utf8')>1024*1024);const result=await collectPages(p=>r.readPage(items.find(i=>i.engine===engine).id,p),{limit:2});assert.ok(result.pages>1);assert.ok(result.segments>2);assertMessages(result.messages,f.expected[engine],engine+' long');});}
 assert.deepEqual(f.hashes(),before);
});

test('cursor is source-specific, mutations reject old traversal with 409, and external append refreshes the latest tail',async t=>{
 const f=fixture({count:24,width:100}),r=reader(f);await closeReader(t,r,f);const items=(await r.list({limit:100})).items,a=items.find(i=>i.engine==='codex'),other=items.find(i=>i.engine==='grok'),first=await r.readPage(a.id,{limit:3});assert.ok(first.nextCursor);
 await assert.rejects(r.readPage(other.id,{cursor:first.nextCursor,limit:3}),e=>e.statusCode===400);
 const at='2026-10-26T01:00:00.000Z',extra=[{type:'event_msg',timestamp:at,payload:{type:'user_message',message:'External append original question'}},{type:'event_msg',timestamp:at,payload:{type:'agent_message',message:'External append final answer',phase:'final_answer'}}];fs.appendFileSync(f.paths.codex,extra.map(JSON.stringify).join('\n')+'\n');
 await assert.rejects(r.readPage(a.id,{cursor:first.nextCursor,limit:3}),e=>e.statusCode===409);await r.list({refresh:true});const after=await r.readPage(a.id,{limit:3});assert.notEqual(after.sourceRevision,first.sourceRevision);assert.ok(after.messages.some(m=>m.text==='External append final answer'));const result=await collectPages(p=>r.readPage(a.id,p),{limit:3});assertMessages(result.messages,f.expected.codex.concat([{role:'user',text:'External append original question'},{role:'agent',text:'External append final answer'}]),'external append');
});

test('Codex rollback removes whole real turns rather than arbitrary message counts',async t=>{
 const f=fixture({count:2,width:100}),stamp='2026-10-26T00:00:00.000Z',records=[{type:'session_meta',timestamp:stamp,payload:{id:f.nativeIds.codex,cwd:f.project,timestamp:stamp}}],expected=[];
 for(let i=0;i<4;i++){records.push({type:'event_msg',timestamp:stamp,payload:{type:'task_started',turn_id:'turn-'+i}},{type:'event_msg',timestamp:stamp,payload:{type:'user_message',message:'Question turn '+i}});if(i===2)records.push({type:'event_msg',timestamp:stamp,payload:{type:'user_message',message:'Steering inside the same explicit native turn'}});records.push({type:'event_msg',timestamp:stamp,payload:{type:'agent_message',message:'Answer turn '+i,phase:'final_answer'}},{type:'event_msg',timestamp:stamp,payload:{type:'task_complete',turn_id:'turn-'+i}});if(i<2)expected.push({role:'user',text:'Question turn '+i},{role:'agent',text:'Answer turn '+i});}
 records.push({type:'event_msg',timestamp:stamp,payload:{type:'thread_rolled_back',num_turns:2}},{type:'event_msg',timestamp:stamp,payload:{type:'turn_started',turn_id:'turn-new'}},{type:'event_msg',timestamp:stamp,payload:{type:'user_message',message:'New branch question'}},{type:'event_msg',timestamp:stamp,payload:{type:'agent_message',message:'New branch answer',phase:'final_answer'}},{type:'event_msg',timestamp:stamp,payload:{type:'turn_complete',turn_id:'turn-new'}});expected.push({role:'user',text:'New branch question'},{role:'agent',text:'New branch answer'});fs.writeFileSync(f.paths.codex,records.map(JSON.stringify).join('\n')+'\n');const r=reader(f);await closeReader(t,r,f);const item=(await r.list()).items.find(i=>i.engine==='codex'),result=await collectPages(p=>r.readPage(item.id,p),{limit:2});assertMessages(result.messages,expected,'Codex rollback');
});

test('Grok authoritative rewind preserves the earlier prefix, drops the target prompt and ignores ordinary-channel markers',async t=>{
 const f=fixture({count:2,width:100}),id=f.nativeIds.grok,records=[],normal=update=>({method:'session/update',params:{sessionId:id,update}}),control=update=>({method:'_x.ai/session/update',params:{sessionId:id,update}});
 for(let i=0;i<3;i++){records.push(normal({sessionUpdate:'user_message_chunk',content:{type:'text',text:'Prompt '+i},_meta:{promptIndex:i}}),normal({sessionUpdate:'user_message_chunk',content:{type:'text',text:' continued'},_meta:{promptIndex:i}}),normal({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Answer '+i},_meta:{promptIndex:i}}));}
 records.push(normal({sessionUpdate:'rewind_marker',target_prompt_index:0}),control({sessionUpdate:'rewind_marker',target_prompt_index:999}),control({sessionUpdate:'rewind_marker',target_prompt_index:1}),normal({sessionUpdate:'user_message_chunk',content:{type:'text',text:'Replacement prompt 1'},_meta:{promptIndex:1}}),normal({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Replacement answer 1'},_meta:{promptIndex:1}}));fs.writeFileSync(f.paths.grok,records.map(JSON.stringify).join('\n')+'\n');const r=reader(f);await closeReader(t,r,f);const item=(await r.list()).items.find(i=>i.engine==='grok'),result=await collectPages(p=>r.readPage(item.id,p),{limit:2});assertMessages(result.messages,[{role:'user',text:'Prompt 0 continued'},{role:'agent',text:'Answer 0'},{role:'user',text:'Replacement prompt 1'},{role:'agent',text:'Replacement answer 1'}],'Grok rewind');
});

async function httpFixture(t,options={}){
 const f=fixture(options);if(options.additional)addAdditional(f,options);const inventory=engines.concat('pi').map(id=>({id,protocol:id==='codex'?'codex':'acp',found:true,command:'synthetic-'+id})),scanner={peek:()=>inventory,scan:async()=>inventory,scanHarnessesAsync:async()=>[],subscribe:()=>()=>{},status:()=>({scanning:false}),close:async()=>{}};let factoryCalls=0,vaultReads=0;const vault=createMemoryVault(),get=vault.get.bind(vault);vault.get=async(...args)=>{vaultReads++;return get(...args);};const factory=()=>{factoryCalls++;throw Error('NO_NATIVE_ENGINE');};const relay=createRelay({dataDir:path.join(f.dir,'mh-data'),noModelCalls:true,nativeHistory:{roots:f.roots,home:f.home,pageIndexDir:f.pageIndexDir},modelSourceVault:vault,engineScanner:scanner,harnessScanner:scanner,resolveEngines:()=>inventory,createCodex:factory,createGrok:factory,createPi:factory,artifactTimer:false,schedules:{timer:false},skillRoots:[],mcpSources:[]}),server=createAppServer({relay,publicDir:f.dir,port:0,noModelCalls:true});await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r);});const origin='http://127.0.0.1:'+server.address().port;assert.ok(![8787,8809].includes(server.address().port));
 const request=async(method,route,body,status=200)=>{const res=await fetch(origin+route,{method,headers:{Origin:origin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});assert.equal(res.status,status,route);return res.json();};
 t.after(async()=>{try{server.closeAllConnections();await new Promise(r=>server.close(r));await relay.close();assert.equal(factoryCalls,0);assert.equal(vaultReads,0);assert.equal(relay.jobs.size,0);assert.equal(relay.runtimes.size,0);assert.equal(relay.registry.temporaryAdapterStatus().remaining,0);assert.deepEqual(fs.readdirSync(f.pageIndexDir),[],'relay closes its owned offset indexes');}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});return{f,relay,request,stats:()=>({factoryCalls,vaultReads})};
}

test('metadata-only references serve complete source pages for all engines without transcript persistence or read side effects',async t=>{
 const {f,relay,request,stats}=await httpFixture(t,{count:620,width:4096}),sourceHashes=f.hashes(),items=(await request('GET','/api/native-sessions?limit=100')).items;
 for(const engine of engines){const item=items.find(i=>i.engine===engine),result=await request('POST','/api/native-sessions/'+item.id+'/reference',{},201);assert.deepEqual(result.session.messages,[]);assert.equal(result.session.nativeHistories[engine].mode,'reference');assert.equal(result.session.nativeHistories[engine].nativeId,item.nativeId);assert.ok(!JSON.stringify(result).includes('BODY_'));const again=await request('POST','/api/native-sessions/'+item.id+'/reference',{});assert.equal(again.session.id,result.session.id);if(engine==='kimi')assert.equal(result.session.nativeHistories.kimi.canResume,false);}
 assert.equal(Object.keys(relay.store.state.sessions).length,4);assert.equal(Object.keys(relay.store.state.projects).length,0);const stateFile=path.join(relay.store.dataDir,'state.json'),before=fs.readFileSync(stateFile);assert.equal(before.includes(Buffer.from('BODY_')),false);
 for(const engine of engines){const item=items.find(i=>i.engine===engine),collected=await collectPages(p=>request('GET','/api/native-sessions/'+item.id+'/messages?limit=37'+(p.cursor?'&cursor='+encodeURIComponent(p.cursor):'')));assertMessages(collected.messages,f.expected[engine],engine+' HTTP');}
 assert.deepEqual(fs.readFileSync(stateFile),before,'GET source pages do not save or copy into MH state');assertIndexesWithoutBody(f.pageIndexDir);assert.deepEqual(f.hashes(),sourceHashes);assert.deepEqual(stats(),{factoryCalls:0,vaultReads:0});
});

test('a reference preserves genuine MH history and legacy copied records without new copying, including secondary engine access',async t=>{
 const {f,relay,request}=await httpFixture(t,{count:6,width:100}),items=(await request('GET','/api/native-sessions?limit=100')).items,codex=items.find(i=>i.engine==='codex'),grok=items.find(i=>i.engine==='grok'),session=relay.createSession({project:f.project,engine:'codex',nativeId:codex.nativeId,model:null,effort:null,executionMode:'read-only'});session.nativeIds.grok=grok.nativeId;session.messages.push({id:'mh-original',role:'user',text:'Existing genuine MH message'},{id:'legacy-copy',role:'agent',engine:'codex',nativeHistoryId:codex.id,text:'Existing legacy copied record'});relay.saveNow();const before=JSON.stringify(session.messages),result=await request('POST','/api/native-sessions/'+grok.id+'/reference',{});assert.equal(result.session.id,session.id);assert.equal(result.session.engine,'codex','viewing Grok source does not change the sending engine');assert.equal(JSON.stringify(result.session.messages),before);assert.equal(result.session.nativeHistories.grok.mode,'reference');const sources=await request('GET','/api/native-sessions/for-session/'+session.id);assert.ok(sources.sources.some(s=>s.engine==='codex'));assert.ok(sources.sources.some(s=>s.engine==='grok'));
});

test('Pi and Kimi Code 2 discovery, metadata references and original-source HTTP pagination preserve all 620 messages',async t=>{
 const {f,relay,request,stats}=await httpFixture(t,{additional:true,count:620,width:4096}),items=(await request('GET','/api/native-sessions?limit=100')).items;assert.equal(items.length,6);
 for(const format of ['pi','kimi2']){const fixture=f.additional[format],item=items.find(x=>x.nativeId===fixture.id);assert.ok(item,format+' discovered by production catalog');assert.ok(fs.statSync(fixture.file).size>1024*1024);const sourceBefore=fs.readFileSync(fixture.file),result=await request('POST','/api/native-sessions/'+item.id+'/reference',{},201);assert.deepEqual(result.session.messages,[]);assert.equal(result.session.nativeHistories[item.engine].mode,'reference');if(format==='pi')assert.equal(result.session.nativeHistories.pi.canResume,false,'external Pi history must not claim exact MH resumption');const before=fs.readFileSync(path.join(relay.store.dataDir,'state.json')),collected=await collectPages(p=>request('GET','/api/native-sessions/'+item.id+'/messages?limit=37'+(p.cursor?'&cursor='+encodeURIComponent(p.cursor):'')));assertMessages(collected.messages,fixture.expected,format+' HTTP');assert.ok(collected.pages>1);assert.deepEqual(fs.readFileSync(fixture.file),sourceBefore);assert.deepEqual(fs.readFileSync(path.join(relay.store.dataDir,'state.json')),before);assert.equal(before.includes(Buffer.from('ADDITIONAL_BODY_')),false);}
 assertIndexesWithoutBody(f.pageIndexDir);assert.deepEqual(stats(),{factoryCalls:0,vaultReads:0});
});
