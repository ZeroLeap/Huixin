'use strict';
// Native paging/model/composer bridge in a VM. Synthetic responses only; no services or native files.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const read=file=>fs.readFileSync(path.join(__dirname,'../v05/js',file),'utf8');
const copy=value=>JSON.parse(JSON.stringify(value)),noop=()=>{};
const id='nh_'+'a'.repeat(64),other='nh_'+'b'.repeat(64);
const deferred=()=>{let resolve;const promise=new Promise(yes=>resolve=yes);return{promise,resolve};};
const tick=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
function fixture(){
 const calls=[],writes=[],events=[];
 const session={id:'synthetic-history-session',engine:'codex',nativeId:'native-a',nativeIds:{codex:'native-a'},project:'D:/synthetic/project',model:'MUTABLE_SESSION_MODEL',messages:[],nativeHistories:{codex:{id,engine:'codex',nativeId:'native-a',project:'D:/synthetic/project',sourceRevision:'revision-1'}}};
 const sources=[{id,engine:'codex',nativeId:'native-a',project:session.project,sourceRevision:'revision-1'},{id:other,engine:'grok',nativeId:'native-other',project:session.project,sourceRevision:'revision-1'}];
 const sample=(patch={})=>({source:'codex_history_snapshot',sourceId:id,sourceRevision:'revision-1',engine:'codex',nativeSessionId:'native-a',project:session.project,model:'recorded-model',turnId:'recorded-turn',usedTokens:400,capacityTokens:1000,observedAt:'2026-11-01T00:00:00Z',stale:false,usage:{inputTokens:300,outputTokens:100,totalTokens:400},...patch});
 const page=(patch={})=>({id,engine:'codex',nativeId:'native-a',project:session.project,sourceRevision:'revision-1',messages:[{id:'synthetic-source-text',role:'agent',text:'NATIVE_SOURCE_BODY_ONLY'}],coverage:{history:'complete'},nextCursor:'older',historicalContext:sample(),historicalContextStatus:{status:'available',reason:'last_native_call'},...patch});
 const handler={page:async()=>page()};
 const MH={state:{route:{name:'home',params:{}}},emit:(...args)=>events.push(args),on:noop,engineName:String,basename:String,save:noop,
  api:{qs:o=>'?'+new URLSearchParams(Object.entries(o).filter(([,v])=>v!=null)),get:async route=>{calls.push(route);return route.includes('/for-session/')?{sources:copy(sources),statuses:[]}:handler.page(route);}}};
 vm.runInNewContext(read('model.js'),{window:{MH},document:{hidden:false,addEventListener:noop},localStorage:{getItem:()=>null,setItem:(...args)=>writes.push(args)},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,URLSearchParams,console});
 const M=MH.model;M.sessions=[session];M.kick=noop;
 return{M,MH,session,sources,calls,writes,events,handler,sample,page,context:()=>M.nativeTranscriptContext(session,'codex'),load:options=>M.loadNativeTranscript(session.id,options)};
}

test('cache-only helper returns exact unloaded identity without fetching or creating transcript pages',()=>{
 const f=fixture(),before=JSON.stringify(f.M.sessions);
 const a=f.context(),b=f.context();assert.equal(a.loaded,false);assert.equal(a.snapshot,null);assert.equal(a.nativeSessionId,'native-a');assert.equal(a.sourceId,id);assert.equal(a.loadedMessages,0);
 assert.equal(b.snapshot,null);assert.equal(f.calls.length,0);assert.equal(f.writes.length,0);assert.equal(JSON.stringify(f.M.sessions),before);
});

test('loaded page exposes only context whitelist and numeric per-call usage without copying history into MH',async()=>{
 const f=fixture();f.handler.page=async()=>f.page({historicalContext:f.sample({headers:{authorization:'SYNTHETIC_NOT_FOR_UI'},context:'SYNTHETIC_CONTEXT_BODY',usage:{inputTokens:300,outputTokens:100,totalTokens:400,request:'SYNTHETIC_REQUEST_BODY'}})});
 await f.load();const value=f.context(),calls=f.calls.length;
 assert.equal(value.loaded,true);assert.equal(value.loadedMessages,1);assert.equal(value.snapshot.usedTokens,400);assert.equal(value.model,'recorded-model');assert.equal(value.project,f.session.project);
 assert.deepEqual(copy(value.snapshot.usage),{inputTokens:300,outputTokens:100,totalTokens:400});assert.equal(value.snapshotStatus.reason,'last_native_call');
 assert.doesNotMatch(JSON.stringify(value),/SYNTHETIC_NOT_FOR_UI|SYNTHETIC_CONTEXT_BODY|SYNTHETIC_REQUEST_BODY|NATIVE_SOURCE_BODY_ONLY/);
 assert.doesNotMatch(JSON.stringify(f.M.sessions),/NATIVE_SOURCE_BODY_ONLY|codex_history_snapshot/);assert.equal(f.writes.length,0);
 f.context();f.context();assert.equal(f.calls.length,calls);
});

test('native activity stale flag preserves historical sample but wrapper stale invalidates cached source',async()=>{
 const f=fixture();f.handler.page=async()=>f.page({historicalContext:f.sample({stale:true})});await f.load();
 assert.equal(f.context().stale,false);assert.equal(f.context().snapshot.stale,true);
 f.M.nativeTranscript(f.session).stale=true;assert.equal(f.context().stale,true);assert.equal(f.context().snapshot,null);
});

test('capacity-only sample preserves unknown usage without synthesizing zero or a bill',async()=>{
 const f=fixture();f.handler.page=async()=>f.page({historicalContext:f.sample({usedTokens:null,usage:undefined}),historicalContextStatus:{status:'available',reason:'capacity_only'}});await f.load();
 assert.equal(f.context().snapshot.usedTokens,null);assert.equal(f.context().snapshot.capacityTokens,1000);assert.equal(f.context().snapshot.usage,undefined);assert.equal(f.context().snapshotStatus.reason,'capacity_only');
});

test('explicit null and whitelisted unsupported/invalidated statuses clear previous samples',async()=>{
 const f=fixture();await f.load();assert.ok(f.context().snapshot);
 for(const reason of ['compacted','rollback','info_unavailable','no_context_sample']){
  f.handler.page=async()=>f.page({historicalContext:null,historicalContextStatus:{status:reason==='no_context_sample'?'unreported':'invalidated',reason}});
  await f.load({reset:true});assert.equal(f.context().snapshot,null);assert.equal(f.context().snapshotStatus.reason,reason);
 }
});

test('same-revision explicit refresh rereads and restores the new sample after clearing old metadata',async()=>{
 const f=fixture();await f.load();const before=f.calls.filter(route=>route.includes('/messages')).length;
 f.handler.page=async()=>f.page({historicalContext:f.sample({usedTokens:550})});await f.load({refresh:true});
 assert.equal(f.calls.filter(route=>route.includes('/messages')).length,before+1);assert.equal(f.context().snapshot.usedTokens,550);
});

test('source revision update clears cached sample before a new page is read',async()=>{
 const f=fixture();await f.load();const before=f.calls.filter(route=>route.includes('/messages')).length;
 f.sources[0].sourceRevision='revision-2';await f.M.loadNativeTranscriptSources(f.session.id,{force:true});
 assert.equal(f.context().snapshot,null);assert.equal(f.context().stale,true);assert.equal(f.calls.filter(route=>route.includes('/messages')).length,before);
 f.handler.page=async()=>f.page({sourceRevision:'revision-2',historicalContext:f.sample({sourceRevision:'revision-2',usedTokens:600})});await f.load({refresh:true});
 assert.equal(f.context().sourceRevision,'revision-2');assert.equal(f.context().snapshot.usedTokens,600);
});

test('reader errors and 409 source changes remove context metadata instead of showing stale numbers',async()=>{
 for(const status of [409,500]){const f=fixture();await f.load();f.handler.page=async()=>{throw Object.assign(Error('synthetic reader error'),{status});};
  await assert.rejects(f.load({reset:true}),/synthetic reader error/);assert.equal(f.context().snapshot,null);assert.ok(f.context().error);
 }
});

test('old page response cannot overwrite a newer reset page or release its in-flight lock',async()=>{
 const f=fixture();await f.load();const oldGate=deferred(),newGate=deferred();let pages=0;
 f.handler.page=()=>++pages===1?oldGate.promise:newGate.promise;
 const old=f.load({reset:true});await tick();assert.equal(pages,1);const newer=f.load({reset:true});await tick();assert.equal(pages,2);
 oldGate.resolve(f.page({historicalContext:f.sample({usedTokens:999})}));await old;
 assert.equal(f.context().loading,true);assert.equal(f.context().snapshot,null);
 newGate.resolve(f.page({historicalContext:f.sample({usedTokens:650})}));await newer;
 assert.equal(f.context().snapshot.usedTokens,650);assert.equal(f.context().loading,false);
});

test('late old response after a newer completed page cannot pollute that page',async()=>{
 const f=fixture();await f.load();const oldGate=deferred();let pages=0;
 f.handler.page=()=>++pages===1?oldGate.promise:Promise.resolve(f.page({historicalContext:f.sample({usedTokens:700})}));
 const old=f.load({reset:true});await tick();await f.load({reset:true});oldGate.resolve(f.page({historicalContext:f.sample({usedTokens:999})}));await old;
 assert.equal(f.context().snapshot.usedTokens,700);assert.equal(f.context().loading,false);
});

test('source engine, exact native identity and project conflicts return status without foreign samples',async()=>{
 const f=fixture();await f.load();await f.M.loadNativeTranscriptSources(f.session.id);const calls=f.calls.length;
 f.session.nativeIds.codex='other-native';assert.equal(f.context().snapshot,null);assert.equal(f.context().error,'native_history_binding_changed');
 f.session.nativeIds.codex='native-a';f.session.project='D:/other-project';assert.equal(f.context().snapshot,null);f.session.project='D:/synthetic/project';
 assert.equal(f.M.nativeTranscriptContext(f.session,'grok').snapshot,null);assert.equal(f.calls.length,calls);
});

test('sample source ID/revision mismatch and unrecognized status reasons are not trusted',async()=>{
 const f=fixture();f.handler.page=async()=>f.page({historicalContext:f.sample({sourceId:other}),historicalContextStatus:{status:'available',reason:'last_native_call'}});await f.load();
 assert.equal(f.context().snapshot,null);assert.equal(f.context().snapshotStatus.reason,'malformed_record');
 f.handler.page=async()=>f.page({historicalContext:null,historicalContextStatus:{status:'invalidated',reason:'UNTRUSTED_MODEL_CONTEXT'}});await f.load({reset:true});assert.equal(f.context().snapshotStatus,null);
});

test('composer bridge keeps live model fallback but history gets explicit-null selection and cache helper',()=>{
 const source=read('composer.js'),begin=source.indexOf('    const contextMeter = MH.contextMeter'),end=source.indexOf('    function prefetchContextPolicyMeta()',begin);
 const calls=[],session={id:'s',model:'existing-live-model'},st={target:{kind:'agent',id:'codex'},model:null,sourceConnectionId:null,sourceConnectionRevision:null,project:'D:/synthetic'};
 let current;const env={thread:true,getSession:()=>session,spaceOf:()=>null,st,$:()=>null,M:{nativeTranscriptContext:(value,engine)=>{calls.push([value.id,engine]);return{sourceId:id};}},MH:{contextMeter:{mount:(_slot,fn)=>{current=fn;return{update:noop};}}}};
 vm.runInNewContext(source.slice(begin,end),env);const args=current();assert.equal(args.model,'existing-live-model');assert.equal(args.historyModel,null);assert.equal(args.history.sourceId,id);assert.deepEqual(calls,[['s','codex']]);
});

test('composer native transcript events update only the current meter and do not rerender the composer',()=>{
 const source=read('composer.js'),begin=source.indexOf("      MH.on('nativeTranscript', data =>"),end=source.indexOf("      MH.on('nativeSessions'",begin);
 const activity=source.indexOf('    function renderActivity()'),activityEnd=source.indexOf('    function renderHistoryNotice()',activity);
 assert.ok(activity>=0 && activityEnd>activity && begin>=0 && end>begin);
 let callback,updates=0;
 const env={thread:true,local:null,getSession:()=>({id:'s'}),st:{draftSession:'s'},M:{session:id=>({id})},contextMeter:{update:()=>updates++},
   MH:{contextMeter:{},on:(name,cb)=>{assert.equal(name,'nativeTranscript');callback=cb;return noop;}},
   input:{placeholder:''},lastBusy:false,historyCannotResume:()=>false,renderHistoryNotice:noop,renderQueue:noop,
   placeholder:()=>'',sessionBusy:()=>false,renderAll:()=>{throw Error('NO_COMPOSER_RERENDER');}};
 vm.runInNewContext(source.slice(activity,activityEnd)+'\n['+source.slice(begin,end)+']',env);
 for (const isThread of [true,false]) {
   env.thread=isThread; const before=updates;
   callback({sid:'foreign'});callback(null);assert.equal(updates,before);callback({sid:'s'});assert.equal(updates,before+1);
 }
});


test('used-only native snapshot keeps unknown capacity rather than inventing a context maximum',async()=>{
 const f=fixture();f.handler.page=async()=>f.page({historicalContext:f.sample({capacityTokens:null})});await f.load();
 assert.equal(f.context().snapshot.usedTokens,400);assert.equal(f.context().snapshot.capacityTokens,null);assert.equal(f.context().snapshotStatus.reason,'last_native_call');
});
