'use strict';
// Production frontend functions, synthetic metadata only. No CLI/provider calls.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..'),read=name=>fs.readFileSync(path.join(root,'v05/js',name),'utf8');
const plain=value=>JSON.parse(JSON.stringify(value));
const legacy=(id='source-a',revision=1)=>({id,revision,name:'Synthetic',kind:'cpa',api:'openai-completions',baseUrl:'https://synthetic.invalid/v1',executionTopology:'unknown',models:[{id:'claude-opus-5-5'}]});
const inferred=source=>({...source,revision:source.revision+1,models:source.models.map(model=>({...model,reasoningSnapshot:{version:1,fingerprint:'a'.repeat(64),capability:{match:'inferred',levels:['low','medium','high'],defaultEffort:'medium'}}}))});
function fixture(get,post=async()=>({})){
 const calls=[],events=[],listeners=new Map(),noop=()=>{};
 const MH={emit:(event,data)=>{events.push([event,data]);for(const fn of listeners.get(event)||[])fn(data);},on:(event,fn)=>{listeners.set(event,[...(listeners.get(event)||[]),fn]);return noop;},api:{get:async route=>{calls.push(['GET',route]);return get(route);},post:async(route,body)=>{calls.push(['POST',route,plain(body)]);return post(route,body);},qs:values=>'?'+new URLSearchParams(Object.entries(values).filter(([,v])=>v!=null)).toString()}};
 vm.runInNewContext(read('model.js'),{window:{MH},document:{hidden:false,addEventListener:noop},localStorage:{getItem:()=>null},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,console});
 return{M:MH.model,MH,calls,events};
}
const catalog=()=>({models:[{id:'claude-opus-5-5',supportedEfforts:['low','medium','high']}],catalogOnly:true});
test('passive Pi history metadata reads never perform automatic configuration writes',async()=>{
 const source=legacy(),f=fixture(route=>route==='/api/model-sources'?{sources:[source]}:catalog());
 await f.M.loadModelSources();await f.M.loadModels('pi',null,source.id);
 assert.equal(f.calls.filter(c=>c[0]==='POST').length,0);
});
test('two fresh draft reads share one auto POST, confirm snapshots and publish exact revision transition',async()=>{
 let source=legacy();const f=fixture(route=>route==='/api/model-sources'?{sources:[source]}:catalog(),async(route,body)=>{
  assert.equal(route,'/api/model-sources/reasoning/auto');assert.deepEqual(plain(body),{id:source.id,expectedRevision:1});
  source=inferred(source);return{source,changed:true,updatedModelIds:['claude-opus-5-5']};
 });
 await f.M.loadModelSources();const before=plain(source);
 await Promise.all([f.M.loadModels('pi',null,source.id,{discover:true}),f.M.loadModels('pi',null,source.id,{discover:true})]);
 assert.equal(f.calls.filter(c=>c[0]==='POST').length,1);assert.equal(f.M.modelSource(source.id).revision,2);
 assert.equal(f.calls.filter(c=>c[1].startsWith('/api/engines/pi/models')).length,1);
 assert.deepEqual(plain(f.events.filter(([e])=>e==='piReasoningAuto').map(([,v])=>v)),[{sourceId:source.id,fromRevision:1,toRevision:2}]);
 assert.equal(before.revision,1);assert.equal(f.M.modelCatalog('pi',source.id).autoReasoning.status,'ready');
});
test('an unrecognized model is attempted once per source revision without repeated automatic writes',async()=>{
 const source=legacy();let f;f=fixture(route=>route==='/api/model-sources'?{sources:[source]}:{models:[]},async()=>({source,changed:false,updatedModelIds:[]}));
 await f.M.loadModelSources();await f.M.loadModels('pi',null,source.id,{discover:true});await f.M.loadModels('pi',null,source.id,{discover:true});
 await f.M.loadModels('pi',null,source.id,{automaticReasoning:true});
 assert.equal(f.calls.filter(c=>c[0]==='POST').length,1);assert.equal(f.M.modelSource(source.id).revision,1);
 assert.equal(f.events.filter(([e])=>e==='piReasoningAuto').length,0);
});
test('in-use auto migration is deferred visibly without render retries; explicit refresh may retry once',async()=>{
 let source=legacy(),attempts=0;const f=fixture(route=>route==='/api/model-sources'?{sources:[source]}:catalog(),async()=>{
  if(++attempts===1)throw Object.assign(Error('model_source_in_use'),{status:409,code:'model_source_in_use'});
  source=inferred(source);return{source,changed:true,updatedModelIds:['claude-opus-5-5']};
 });
 await f.M.loadModelSources();let result=await f.M.loadModels('pi',null,source.id,{discover:true});assert.equal(result.autoReasoning.status,'deferred');
 await f.M.loadModels('pi',null,source.id,{discover:true});assert.equal(attempts,1);
 result=await f.M.refreshModels('pi',null,source.id,{automaticReasoning:true,retryReasoning:true});
 assert.equal(attempts,2);assert.equal(result.autoReasoning.status,'ready');assert.equal(f.M.modelSource(source.id).revision,2);
});
test('CAS and network auto failures remain explicit and are not retried by another catalog read',async()=>{
 for(const error of [Object.assign(Error('model_source_revision_changed'),{status:409,code:'model_source_revision_changed'}),Error('synthetic network failure')]){
  const source=legacy(),f=fixture(route=>route==='/api/model-sources'?{sources:[source]}:{models:[]},async()=>{throw error;});
  await f.M.loadModelSources();const original=f.M.modelSource(source.id);let result=await f.M.loadModels('pi',null,source.id,{discover:true});
  assert.equal(result.autoReasoning.status,'error');assert.equal(result.autoReasoning.message,error.message);
  await f.M.loadModels('pi',null,source.id,{discover:true});assert.equal(f.calls.filter(c=>c[0]==='POST').length,1);
  assert.equal(f.M.modelSource(source.id),original);assert.equal(f.events.filter(([e])=>e==='piReasoningAuto').length,0);
 }
});
test('known snapshots and explicit manual, disabled or profile overrides do not trigger automatic migration',async()=>{
 for(const model of [{id:'claude-opus-5-5',reasoning:{mode:'manual'}},{id:'claude-opus-5-5',reasoning:{mode:'disabled'}},{id:'claude-opus-5-5',reasoning:{mode:'auto',profileId:'explicit'}},inferred(legacy()).models[0]]){
  const source={...legacy(),models:[model]},f=fixture(route=>route==='/api/model-sources'?{sources:[source]}:catalog());
  await f.M.loadModelSources();await f.M.loadModels('pi',null,source.id,{discover:true});assert.equal(f.calls.filter(c=>c[0]==='POST').length,0);
 }
});
test('incomplete successful migration responses cannot mark an unknown snapshot as ready',async()=>{
 let source=legacy();const f=fixture(route=>route==='/api/model-sources'?{sources:[source]}:catalog(),async()=>{source={...source,revision:2};return{source,changed:true,updatedModelIds:['claude-opus-5-5']};});
 await f.M.loadModelSources();const result=await f.M.loadModels('pi',null,source.id,{discover:true});
 assert.equal(result.autoReasoning.status,'error');assert.match(result.autoReasoning.message,/未确认/);assert.equal(f.events.filter(([e])=>e==='piReasoningAuto').length,0);
});
test('an older source-list request cannot restore the pre-migration revision',async()=>{
 let source=legacy(),release,reads=0;const f=fixture(route=>route==='/api/model-sources'?++reads===2?new Promise(resolve=>{release=()=>resolve({sources:[legacy()]});}):{sources:[source]}:catalog(),async()=>{source=inferred(source);return{source,changed:true,updatedModelIds:['claude-opus-5-5']};});
 await f.M.loadModelSources();const old=f.M.loadModelSources();await Promise.resolve();await f.M.loadModels('pi',null,source.id,{discover:true});release();await old;
 assert.equal(f.M.modelSource(source.id).revision,2);
});
function draftFixture(options={}){
 const source=read('composer.js'),start=source.indexOf('    function onPiReasoningAuto('),end=source.indexOf('    const offs = [',start);
 assert.ok(start>=0&&end>start);const state={target:{kind:'agent',id:'pi'},sourceConnectionId:'source-a',sourceConnectionRevision:1,draftSession:null,sending:false},calls={persist:0,render:0};
 const env={st:state,thread:!!options.thread,local:!!options.local,persistChoice:()=>calls.persist++,renderAll:()=>calls.render++};vm.runInNewContext(source.slice(start,end)+'this.apply=onPiReasoningAuto;',env);
 return{state,calls,apply:data=>env.apply(data)};
}
test('only an unbound fresh draft adopts the confirmed automatic revision; existing sessions never do',()=>{
 const update={sourceId:'source-a',fromRevision:1,toRevision:2},fresh=draftFixture();fresh.apply(update);assert.equal(fresh.state.sourceConnectionRevision,2);assert.equal(fresh.calls.persist,1);
 for(const options of [{thread:true},{local:true},{draftSession:'already-created'},{sending:true},{sourceConnectionRevision:3},{sourceConnectionId:'other'}]){
  const f=draftFixture(options);Object.assign(f.state,Object.fromEntries(Object.entries(options).filter(([k])=>!['thread','local'].includes(k))));const before=plain(f.state);f.apply(update);assert.deepEqual(f.state,before);assert.equal(f.calls.persist,0);
 }
});
test('adjusting an inferred cross-API model starts from its valid current-API recommendation',()=>{
 const source=inferred(legacy()),saved=source.models[0];saved.reasoningSnapshot.capability={...saved.reasoningSnapshot.capability,profileId:'anthropic-native-reference',protocol:{thinkingFormat:'openai',supportsReasoningEffort:true}};
 const M={settings:{},modelSources:[source],modelSource:()=>source,modelCatalog:()=>({status:'ready',models:[{id:saved.id,defaultEffort:'medium',supportedEfforts:['low','medium','high'],reasoning:{match:'inferred',profileId:'anthropic-native-reference'}}]}),reasoningProfiles:[{id:'anthropic-native-reference',api:'anthropic-messages',levels:['low','medium','high'],defaultEffort:'medium',protocol:{forceAdaptiveThinking:true}}]};
 const MH={model:M,actions:{},views:{},esc:value=>String(value??''),on(){},icon:()=>'',tile:()=>'',engineName:value=>value,effortLabel:value=>value,modal:spec=>{MH.dialog=spec;}};
 vm.runInNewContext(read('view-settings.js'),{window:{MH},console,setTimeout:()=>0,clearTimeout(){},requestAnimationFrame:()=>0,cancelAnimationFrame(){},document:{documentElement:{dataset:{}}}});
 MH.actions['st-pi-reason-edit']({dataset:{source:source.id,model:saved.id}});
 assert.match(MH.dialog.body,/value="manual" selected/);assert.match(MH.dialog.body,/value="openai" selected/);assert.match(MH.dialog.body,/value="true" selected/);
 assert.match(MH.dialog.body,/data-pr-level="medium" checked/);assert.doesNotMatch(MH.dialog.body,/data-pr="adaptive"/);
});
test('a fast submit cannot race an automatic migration, lose the draft, or capture its old revision',()=>{
 const source=read('composer.js'),start=source.indexOf('    async function submit('),end=source.indexOf('      if (isTeam && !text)',start);
 assert.ok(start>=0&&end>start);const state={sending:false,target:{kind:'agent',id:'pi'},draftSession:null,sourceConnectionId:'source-a',files:[],refs:[]},errors=[];
 const env={st:state,thread:false,opts:{},el:{isConnected:true},getSession:()=>null,steerable:()=>false,input:{value:'synthetic draft'},M:{piReasoningAutoState:()=>({status:'loading'})},setError:value=>errors.push(value)};
 vm.runInNewContext(source.slice(start,end)+"      return 'continued';\n      } finally { if (frozen && !liveRestored) restoreLiveState(false); }\n    }\nthis.send=submit;",env);
 return Promise.resolve(env.send()).then(result=>{
  assert.equal(result,undefined);assert.equal(env.input.value,'synthetic draft');assert.equal(state.sending,false);assert.match(errors[0],/正在自动匹配.*草稿已保留/);
  env.M.piReasoningAutoState=()=>({status:'ready'});return env.send();
 }).then(result=>assert.equal(result,'continued'));
});
