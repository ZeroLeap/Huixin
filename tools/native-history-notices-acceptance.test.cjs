'use strict';
// Production native reader and actual HTTP over small synthetic Claude records.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
const {createNativeHistory}=require(path.join(root,'app/lib/native-history'));
function buildNoticeFixture(dir){
 const home=path.join(dir,'home'),claudeRoot=path.join(home,'.claude','projects'),project=path.join(dir,'project'),indexDir=path.join(dir,'page-index');
 const sessionDir=path.join(claudeRoot,'synthetic-project'),file=path.join(sessionDir,'synthetic-claude-notice.jsonl');
 const outputFile=path.resolve(path.join(dir,'forbidden-output-result.txt'));
 fs.mkdirSync(sessionDir,{recursive:true});fs.mkdirSync(project,{recursive:true});fs.mkdirSync(indexDir,{recursive:true});
 fs.writeFileSync(outputFile,'FORBIDDEN_OUTPUT_FILE_BYTES_MUST_NOT_BE_READ\n');
 const xml='<task-notification><task-id>synthetic-bg-1</task-id><status>completed</status><summary>Synthetic background summary</summary><output-file>'+outputFile+'</output-file><result>SYNTHETIC_NOTICE_RESULT_START synthetic payload SYNTHETIC_NOTICE_RESULT_END</result></task-notification>';
 const apiError='API Error: 429 synthetic rate limit';
 const sessionId='synthetic-claude-notices-' + crypto.randomUUID(),stamp='2026-10-26T00:00:00.000Z';
 let seq=0,prev=null;
 const row=(type,role,content,extra={})=>{const uuid='u-'+(++seq),rec={uuid,parentUuid:prev,sessionId,cwd:project,timestamp:stamp,type,message:{role,content},...extra};prev=uuid;return rec;};
 const rows=[
  row('user','user','SYNTHETIC_ORDINARY_HUMAN_QUESTION'),
  row('user','user',xml,{origin:{kind:'task-notification'}}),
  row('user','user',xml,{commandMode:'task-notification'}),
  row('user','user',xml,{isMeta:true}),
  row('assistant','assistant',apiError,{isApiErrorMessage:true}),
  row('user','user',xml),
  row('user','user',xml,{origin:{kind:'human'},commandMode:'task-notification'}),
  row('assistant','assistant','SYNTHETIC_ORDINARY_ASSISTANT_ANSWER'),
 ];
 fs.writeFileSync(file,rows.map(JSON.stringify).join('\n')+'\n');
 const roots={codex:[],grok:[],claude:[claudeRoot],kimi:[],kimi2:[],pi:[],dsh:[],antigravity:[],cursor:[]};
 return{dir,home,project,roots,indexDir,file,outputFile,xml,apiError};
}
function fixture(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mh-history-notices-'));return buildNoticeFixture(dir);}
async function setup(t){const f=fixture(),before=fs.readFileSync(f.file),reader=createNativeHistory({roots:f.roots,home:f.home,pageIndexDir:f.indexDir});t.after(async()=>{try{await reader.close();assert.deepEqual(fs.readFileSync(f.file),before);assert.deepEqual(fs.readdirSync(f.indexDir),[]);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});const item=(await reader.list({limit:100})).items.find(x=>x.engine==='claude');assert.ok(item);return{f,reader,item};}
test('native metadata classifies notifications without losing original branch records or inventing actions',async t=>{const {f,reader,item}=await setup(t),page=await reader.readPage(item.id,{limit:50});assert.equal(page.messages.length,8,'source metadata notices must not silently disappear');const notices=page.messages.filter(m=>m.kind==='native_notice');assert.equal(notices.length,4);assert.equal(notices.filter(m=>m.notice.type==='task_notification').length,2,'origin and explicit legacy command mode are supported');for(const m of notices){assert.equal(m.notice.origin,'native_metadata');assert.equal(m.notice.historical,true);assert.ok(['user','agent'].includes(m.role));if(m.notice.type==='task_notification'){assert.equal(m.notice.status,'completed');assert.ok(m.notice.result.includes('SYNTHETIC_NOTICE_RESULT_END'));}}const generic=notices.find(m=>m.notice.type==='source_record');assert.ok(generic);assert.ok(!generic.notice.status,'generic metadata XML must not pretend to have trustworthy task status');assert.equal(generic.text,f.xml);assert.ok(notices.some(m=>m.notice.type==='api_error'&&m.text===f.apiError));});
test('identical notification XML supplied by a human stays a user message and the 429 source record stays exact',async t=>{const {f,reader,item}=await setup(t),page=await reader.readPage(item.id,{limit:50}),literals=page.messages.filter(m=>m.text===f.xml&&!m.kind);assert.equal(literals.length,2,'plain human XML and explicit human origin overriding legacy command mode both remain human');for(const literal of literals)assert.equal(literal.role,'user','XML syntax alone cannot turn a human message into a system notice');assert.ok(page.messages.some(m=>m.text==='SYNTHETIC_ORDINARY_HUMAN_QUESTION'&&m.role==='user'));assert.ok(page.messages.some(m=>m.text===f.apiError),'the original API 429 record remains byte-exact and reachable');});

test('viewing native notifications over real HTTP reads no referenced result path and persists no source body',async t=>{
 const f=fixture(),sourceBefore=fs.readFileSync(f.file),{createRelay}=require(path.join(root,'app/lib/relay')),{createAppServer}=require(path.join(root,'app/lib/http')),{createMemoryVault}=require(path.join(root,'app/lib/model-sources'));let factories=0,vaultReads=0,pathReads=0;
 const restored=[];for(const [target,names] of [[fs,['readFile','readFileSync','open','openSync']],[fs.promises,['readFile','open']]])for(const name of names){const original=target[name];target[name]=function(file,...args){if(path.resolve(String(file))===f.outputFile){pathReads++;throw Error('SOURCE_NOTICE_MUST_NOT_OPEN_OUTPUT_PATH');}return original.call(this,file,...args);};restored.push(()=>{target[name]=original;});}t.after(()=>{for(const restore of restored)restore();});
 const rows=[{id:'claude',protocol:'acp',found:true,command:'synthetic-only'}],scanner={peek:()=>rows,scan:async()=>rows,scanHarnessesAsync:async()=>[],subscribe:()=>()=>{},status:()=>({scanning:false}),close:async()=>{}},vault=createMemoryVault(),get=vault.get.bind(vault);vault.get=async(...args)=>{vaultReads++;return get(...args);};const factory=()=>{factories++;throw Error('NO_CLI_IN_NOTICE_TEST');};
 const relay=createRelay({dataDir:path.join(f.dir,'mh-data'),noModelCalls:true,nativeHistory:{roots:f.roots,home:f.home,pageIndexDir:f.indexDir},modelSourceVault:vault,engineScanner:scanner,harnessScanner:scanner,resolveEngines:()=>rows,createCodex:factory,createGrok:factory,createPi:factory,artifactTimer:false,schedules:{timer:false},skillRoots:[],mcpSources:[]}),server=createAppServer({relay,publicDir:f.dir,port:0,noModelCalls:true});await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r);});const origin='http://127.0.0.1:'+server.address().port;assert.ok(![8787,8809].includes(server.address().port));
 t.after(async()=>{try{server.closeAllConnections();await new Promise(r=>server.close(r));await relay.close();assert.deepEqual(fs.readdirSync(f.indexDir),[]);assert.equal(factories,0);assert.equal(vaultReads,0);assert.equal(pathReads,0);assert.equal(relay.jobs.size,0);assert.equal(relay.runtimes.size,0);assert.deepEqual(fs.readFileSync(f.file),sourceBefore);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
 const items=await(await fetch(origin+'/api/native-sessions?limit=100')).json(),id=items.items[0].id,ref=await fetch(origin+'/api/native-sessions/'+id+'/reference',{method:'POST',headers:{Origin:origin,'content-type':'application/json'},body:'{}'});assert.equal(ref.status,201);const linked=await ref.json();assert.deepEqual(linked.session.messages,[]);const stateFile=path.join(relay.store.dataDir,'state.json'),before=fs.readFileSync(stateFile),page=await(await fetch(origin+'/api/native-sessions/'+id+'/messages')).json();assert.ok(page.messages.some(m=>m.text===f.apiError));assert.deepEqual(fs.readFileSync(stateFile),before);assert.equal(before.includes(Buffer.from('<task-notification>')),false);assert.equal(before.includes(Buffer.from('API Error: 429')),false);assert.equal(Object.keys(relay.store.state.tasks).length,0);
});
