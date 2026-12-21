'use strict';
// Production model, synthetic HTTP. Source rendering is transient, never MH data.
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const id='nh_'+ 'a'.repeat(64),other='nh_'+'b'.repeat(64),noop=()=>{},copy=x=>JSON.parse(JSON.stringify(x));
function fixture(){
 const calls=[],events=[],writes=[];let failPage=null;
 const session={id:'s_reference',engine:'codex',nativeId:'native-a',nativeIds:{codex:'native-a'},project:'D:/synthetic',title:'Original native title',createdAt:'2026-10-25T01:00:00Z',messages:[],nativeHistories:{codex:{id,engine:'codex',mode:'reference',sourceUpdatedAt:'2026-10-25T02:00:00Z'}}};
 const sources=[{id,engine:'codex',nativeId:'native-a'},{id:other,engine:'grok',nativeId:'native-b'}];
 const handlers={get:async route=>{
   if(route.includes('/for-session/'))return{sources:copy(sources),statuses:sources.map(x=>({engine:x.engine,status:'ready'}))};
   if(route.includes('/messages')){if(failPage)throw failPage;const older=route.includes('cursor=older');return{sourceRevision:'revision-1',messages:older?[{id:'native-message',role:'agent',text:'SOURCE_BODY_HEAD',segment:{start:0,end:16,total:32}},{id:'native-message',role:'agent',text:'SOURCE_BODY_TAIL',segment:{start:16,end:32,total:32}}]:[{id:'native-message',role:'agent',text:'SOURCE_BODY_TAIL',segment:{start:16,end:32,total:32}}],nextCursor:older?null:'older',coverage:{history:'complete'}};}
   return{};
 },post:async route=>{assert.ok(route.endsWith('/reference'),'viewer must not call import');return{session:copy(session),source:copy(sources[0]),created:true};}};
 const MH={state:{route:{name:'home',params:{}}},emit:(...x)=>events.push(x),on:noop,engineName:String,basename:String,save:noop,api:{qs:o=>'?'+new URLSearchParams(Object.entries(o).filter(([,v])=>v!=null)),get:async route=>{calls.push(['GET',route]);return handlers.get(route);},post:async(route,body)=>{calls.push(['POST',route,body]);return handlers.post(route,body);}}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/model.js'),'utf8'),{window:{MH},document:{hidden:false,addEventListener:noop},localStorage:{getItem:()=>null,setItem:(...x)=>writes.push(x)},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,URLSearchParams,console});
 MH.model.kick=noop; // This fixture isolates source paging, not the background session poller.
 return{M:MH.model,MH,session,sources,calls,events,writes,handlers,setFail:e=>{failPage=e;}};
}
test('reference stores only a native handle; reading source pages never adds transcript text to MH sessions or storage',async()=>{
 const f=fixture(),s=await f.M.referenceNativeSession(id);assert.equal(s.messages.length,0);
 await f.M.loadNativeTranscript(s.id);assert.equal(f.M.nativeTranscript(s).messages[0].text,'SOURCE_BODY_TAIL');
 assert.equal(JSON.stringify(f.M.sessions).includes('SOURCE_BODY'),false);assert.equal(f.writes.length,0);
 assert.deepEqual(f.calls.filter(c=>c[0]==='POST').map(c=>c[1]),['/api/native-sessions/'+id+'/reference']);
 assert.ok(f.events.some(([name,p])=>name==='nativeTranscript'&&p.sid===s.id));
});
test('older pages prepend unique source ranges without losing parts of the same long message',async()=>{
 const f=fixture(),s=await f.M.referenceNativeSession(id);await f.M.loadNativeTranscript(s.id);await f.M.loadNativeTranscript(s.id,{more:true});
 const p=f.M.nativeTranscript(s);assert.deepEqual(copy(p.messages.map(m=>m.segment.start)),[0,16]);assert.equal(p.hasMore,false);assert.equal(p.messages.map(m=>m.text).join(''),'SOURCE_BODY_HEADSOURCE_BODY_TAIL');
});
test('source selection reads the selected native engine without changing the execution engine or model',async()=>{
 const f=fixture(),s=await f.M.referenceNativeSession(id);s.model='kept-model';await f.M.selectNativeTranscript(s.id,other);
 assert.equal(f.M.nativeTranscript(s).sourceId,other);assert.equal(s.engine,'codex');assert.equal(s.model,'kept-model');
 assert.ok(f.calls.some(c=>c[1].startsWith('/api/native-sessions/'+other+'/messages')));
});
test('legacy copied previews are projected out without deleting them or MH-authored tools and usage',async()=>{
 const f=fixture(),s=await f.M.referenceNativeSession(id);const legacy={id:'old',nativeHistoryId:id,role:'agent',text:'legacy copy'},own={id:'own',role:'agent',text:'MH answer',tools:[{id:'tool'}],usage:{inputTokens:3}};
 s.messages=[legacy,own];assert.deepEqual(copy(f.M.threadMessages(s)),[own]);assert.deepEqual(copy(s.messages),[legacy,own]);
});
test('changed sources clear stale pages and restart from a fresh revision instead of mixing branches',async()=>{
 const f=fixture(),s=await f.M.referenceNativeSession(id);await f.M.loadNativeTranscript(s.id);
 f.setFail(Object.assign(Error('source changed'),{status:409}));await assert.rejects(f.M.loadNativeTranscript(s.id,{more:true}),/source changed/);
 assert.equal(f.M.nativeTranscript(s).messages.length,0);assert.equal(f.M.nativeTranscript(s).stale,true);
 f.setFail(null);await f.M.loadNativeTranscript(s.id,{reset:true});assert.equal(f.M.nativeTranscript(s).loaded,true);assert.equal(f.M.nativeTranscript(s).stale,false);
});
test('parallel loads share the source request and ordinary revisits use only the in-memory pages',async()=>{
 const f=fixture(),s=await f.M.referenceNativeSession(id);await Promise.all([f.M.loadNativeTranscript(s.id),f.M.loadNativeTranscript(s.id)]);
 const before=f.calls.filter(c=>c[1].includes('/messages')).length;assert.equal(before,1);await f.M.loadNativeTranscript(s.id);assert.equal(f.calls.filter(c=>c[1].includes('/messages')).length,before);
});
test('ordinary MH conversations without native identities do not show or fetch an empty source reader',async()=>{
 const f=fixture(),s={id:'s_plain',engine:'pi',nativeIds:{},messages:[]};f.M.sessions=[s];
 assert.equal(f.M.nativeTranscript(s),null);assert.equal(await f.M.loadNativeTranscript(s.id),null);assert.equal(f.calls.length,0);
});
test('reopening validates the current source revision and replaces only transient pages when the file changes',async()=>{
 const f=fixture(),s=await f.M.referenceNativeSession(id);await f.M.loadNativeTranscript(s.id);
 f.sources[0].sourceRevision='revision-2';const get=f.handlers.get;
 f.handlers.get=async route=>{const r=await get(route);return route.includes('/messages')?{...r,sourceRevision:'revision-2',messages:[{id:'fresh',role:'agent',text:'FRESH_SOURCE_BODY'}]}:r;};
 await f.M.loadNativeTranscript(s.id,{refresh:true});const state=f.M.nativeTranscript(s);
 assert.equal(state.sourceRevision,'revision-2');assert.equal(state.messages.length,1);assert.equal(state.messages[0].id,'fresh');assert.equal(JSON.stringify(f.M.sessions).includes('FRESH_SOURCE_BODY'),false);
});
