'use strict';
// Real frontend model and SSE handlers, synthetic transport metadata only.
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
test('a later shared directory cannot hide exact-project native effort metadata received through SSE',async()=>{
  const streams=[];const calls=[];
  const shared=()=>({engineId:'grok',catalogScope:'engine',catalogSource:'grok-cli-model-list',
    currentModel:null,currentEffort:null,models:[{id:'synthetic-native-model'}]});
  const MH={emit(){},api:{
    get:async route=>{calls.push(['GET',route]);return shared();},
    post:async route=>{calls.push(['POST',route]);return shared();},
    qs:values=>'?'+new URLSearchParams(Object.entries(values).filter(([,value])=>value!=null)).toString(),
    stream:(route,handlers)=>{streams.push({route,handlers});return()=>{};}
  }};
  const noop=()=>{};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/model.js'),'utf8'),{
    window:{MH},document:{hidden:false,addEventListener:noop},localStorage:{getItem:()=>null},
    setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,console});
  const M=MH.model;
  await M.loadModels('grok','/synthetic/project-a');
  M.watch('synthetic-parent');
  streams[0].handlers.models({engineId:'grok',project:'/synthetic/project-a',catalogScope:'project',
    catalogSource:'native-session-config',currentModel:'synthetic-native-model',currentEffort:'high',
    models:[{id:'synthetic-native-model',supportedEfforts:[{id:'low'},{id:'high'}]}]});
  assert.deepEqual(Array.from(M.modelCatalog('grok',null,'/synthetic/project-a').models[0].supportedEfforts,e=>e.id),['low','high']);
  await M.refreshModels('grok','/synthetic/project-b');
  const exact=M.modelCatalog('grok',null,'/synthetic/project-a');
  assert.equal(exact.catalogSource,'native-session-config');
  assert.equal(exact.currentEffort,'high');
  assert.deepEqual(Array.from(exact.models[0].supportedEfforts,e=>e.id),['low','high']);
  assert.equal(M.modelCatalog('grok',null,'/synthetic/project-b').catalogScope,'engine');
  assert.equal(M.modelCatalog('grok',null,'/synthetic/project-b').models[0].supportedEfforts,undefined);
  assert.equal(calls.length,2);
});

function connectionFixture() {
  const noop=()=>{}, streams=[], calls=[];
  const initial={id:'grok',engine:'grok',protocol:'acp',command:'synthetic-grok-a',acpCommand:'synthetic-acp-a',args:['--synthetic'],acpArgs:['--acp'],enabled:true,versionText:'1.0'};
  let connections=[initial], modelReader=async()=>runtime('binding-a','high'), connectionReader=async()=>({connections});
  const MH={emit:noop,api:{get:async route=>{
    calls.push(['GET',route]);
    if(route==='/api/health')return{noModelCalls:true};
    if(route.split('?')[0] === '/api/state')return{connections:{grok:initial},sessions:{},tasks:{},projects:{},workflows:{},settings:{agentDefaults:{grok:{effort:'high'}}}};
    if(route.startsWith('/api/connections'))return connectionReader();
    if(route.startsWith('/api/engines/'))return modelReader(route);
    return{};
  },post:async()=>{throw new Error('Unexpected active refresh');},
  qs:values=>'?'+new URLSearchParams(Object.entries(values).filter(([,value])=>value!=null)).toString(),stream:(route,handlers)=>{streams.push({route,handlers});return noop;}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/model.js'),'utf8'),{window:{MH},document:{hidden:false,addEventListener:noop},localStorage:{getItem:()=>null},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,console});
  return{M:MH.model,initial,streams,calls,setConnections:value=>{connections=value;},setConnectionReader:value=>{connectionReader=value;},setModelReader:value=>{modelReader=value;}};
}
function runtime(binding,effort){return{engineId:'grok',project:'/synthetic/project-a',catalogScope:'project',catalogSource:'native-session-config',
  currentModel:'synthetic-native-model',currentEffort:effort,nativeMetadata:{bindingVersion:binding,agentVersion:'1.0'},
  models:[{id:'synthetic-native-model',supportedEfforts:[{id:effort}]}]};}

test('changed public connection identity invalidates only its native capability cache and keeps explicit preferences',async()=>{
  for(const patch of [{command:'synthetic-new'},{acpCommand:'synthetic-acp-new'},{args:['--new']},{acpArgs:['--new-acp']},{protocol:'codex'},{engine:'other'},{enabled:false},{versionText:'2.0'},{version:'2.0'}]){
    const f=connectionFixture();await f.M.refreshConnections();await f.M.loadModels('grok','/synthetic/project-a');
    f.M.settings={agentDefaults:{grok:{effort:'high'}}};
    f.setConnections([{...f.initial,...patch}]);await f.M.refreshConnections();
    assert.equal(f.M.modelCatalog('grok',null,'/synthetic/project-a'),null,JSON.stringify(patch));
    assert.equal(f.M.models.grok,undefined);assert.equal(f.M.settings.agentDefaults.grok.effort,'high');
    assert.ok(f.calls.every(([method])=>method==='GET'));
  }
});
test('unchanged identity and scan/auth status noise preserve cached choices without another directory request',async()=>{
  const f=connectionFixture();await f.M.refreshConnections();await f.M.loadModels('grok','/synthetic/project-a');
  const before=f.M.modelCatalog('grok',null,'/synthetic/project-a');
  f.setConnections([{...f.initial,found:true,auth:{status:'unknown'},scannedAt:'synthetic-later'}]);await f.M.refreshConnections();
  await f.M.loadModels('grok','/synthetic/project-a');
  assert.equal(f.M.modelCatalog('grok',null,'/synthetic/project-a'),before);
  assert.equal(f.calls.filter(([,route])=>route.startsWith('/api/engines/')).length,1);
});
test('late HTTP response from an invalidated connection cannot restore its old effort options',async()=>{
  const f=connectionFixture();await f.M.refreshConnections();let resolveOld;
  f.setModelReader(()=>new Promise(resolve=>{resolveOld=resolve;}));const old=f.M.loadModels('grok','/synthetic/project-a');await Promise.resolve();
  f.setConnections([{...f.initial,command:'synthetic-new'}]);await f.M.refreshConnections();
  let freshReads=0;f.setModelReader(async()=>{freshReads++;return runtime('binding-b','low');});const fresh=f.M.loadModels('grok','/synthetic/project-a');await Promise.resolve();
  try{assert.equal(freshReads,1,'new connection must not share the old pending request');}
  finally{resolveOld(runtime('binding-a','high'));await Promise.all([old,fresh]);}
  assert.deepEqual(Array.from(f.M.modelCatalog('grok',null,'/synthetic/project-a').models[0].supportedEfforts,e=>e.id),['low']);
});
test('late SSE carrying a known invalidated native binding cannot revive old effort metadata',async()=>{
  const f=connectionFixture();await f.M.refreshConnections();await f.M.loadModels('grok','/synthetic/project-a');f.M.watch('synthetic');
  f.setConnections([{...f.initial,command:'synthetic-new'}]);await f.M.refreshConnections();
  f.streams[0].handlers.models(runtime('binding-a','high'));
  assert.equal(f.M.modelCatalog('grok',null,'/synthetic/project-a'),null);
  f.streams[0].handlers.models(runtime('binding-b','low'));
  assert.deepEqual(Array.from(f.M.modelCatalog('grok',null,'/synthetic/project-a').models[0].supportedEfforts,e=>e.id),['low']);
});
test('first connection scan compares the prewarmed applyState connection identity',async()=>{
  const f=connectionFixture();let release;f.setConnectionReader(()=>new Promise(resolve=>{release=resolve;}));
  await f.M.boot();await f.M.loadModels('grok','/synthetic/project-a');
  const next={connections:[{...f.initial,command:'synthetic-new'}]};release(next);f.setConnectionReader(async()=>next);
  await f.M.refreshConnections();
  assert.equal(f.M.modelCatalog('grok',null,'/synthetic/project-a'),null);
});
test('unversioned project SSE after connection change waits for a current cache-only HTTP read',async()=>{
  const f=connectionFixture();await f.M.refreshConnections();await f.M.loadModels('grok','/synthetic/project-a');f.M.watch('synthetic');
  f.setConnections([{...f.initial,command:'synthetic-new'}]);await f.M.refreshConnections();
  const stale=runtime('binding-a','high');delete stale.nativeMetadata;f.streams[0].handlers.models(stale);
  assert.equal(f.M.modelCatalog('grok',null,'/synthetic/project-a'),null);
  const fresh=runtime('binding-b','low');delete fresh.nativeMetadata;f.setModelReader(async()=>fresh);
  await f.M.loadModels('grok','/synthetic/project-a');
  assert.deepEqual(Array.from(f.M.modelCatalog('grok',null,'/synthetic/project-a').models[0].supportedEfforts,e=>e.id),['low']);
  assert.ok(f.calls.every(([method])=>method==='GET'));
});
