'use strict';
// Isolated browser-state regressions. No model, server, credentials or device access.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../remote/web/app.js'),'utf8');
function setup() {
  const elements=new Map();
  const element=()=>({value:'',disabled:false,hidden:false,textContent:'',dataset:{},children:[],classList:{toggle(){}},addEventListener(){},append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},setAttribute(){}});
  const get=id=>{if(!elements.has(id))elements.set(id,element());return elements.get(id);};
  let complete; const calls=[];
  const context=vm.createContext({document:{hidden:false,getElementById:get,createElement:element,querySelectorAll:()=>[],addEventListener(){}},window:{addEventListener(){}},fetch:(url,options)=>{calls.push({url,options});return new Promise(resolve=>{complete=(data,headers={})=>resolve({ok:true,status:200,json:async()=>data,headers:{get:key=>headers[key]||null}});});},setTimeout:()=>1,clearTimeout(){},setInterval(){},AbortController,crypto:{randomUUID:()=> 'command-test'},console});
  const instrumented=source.replace(/;refresh\(\);\s*\}\)\(\);\s*$/, ';window.test={state,labels,command,snapshotLifetime,enabled,refresh};})();');
  assert.notEqual(instrumented,source,'startup refresh replaced by explicit harness invocation');
  vm.runInContext(instrumented,context,{filename:'remote/web/app.js'});
  const api=context.window.test;
  Object.assign(api.state,{authenticated:true,fresh:true,freshUntil:Date.now()+15000,device:{online:true},selected:'a',sessions:[{id:'a',generation:'g',messages:[]},{id:'b',generation:'g2',messages:[]}]});
  return {api,get,calls,finish:(value,headers)=>complete(value,headers)};
}
test('native streaming and interrupted statuses have Chinese display labels',()=>{
  const {api}=setup();assert.equal(api.labels.streaming,'回复中');assert.equal(api.labels.interrupted,'已中断');assert.equal(api.labels.waiting_approval,'等待审批');assert.equal(api.labels.timed_out,'已超时');
});
test('late send acknowledgement preserves draft in another selected task',async()=>{
  const f=setup();f.get('message').value='first draft';const pending=f.api.command('send',{text:'first draft'});
  assert.equal(f.calls.length,1);f.api.state.selected='b';f.get('message').value='second task draft';
  f.finish({command:{id:'c1',status:'queued',type:'send'}});await pending;assert.equal(f.get('message').value,'second task draft');
});
test('late send acknowledgement preserves newly typed draft in the same task',async()=>{
  const f=setup();f.get('message').value='first draft';const pending=f.api.command('send',{text:'first draft'});f.get('message').value='new draft';
  f.finish({command:{id:'c1',status:'queued',type:'send'}});await pending;assert.equal(f.get('message').value,'new draft');
});
test('successful send clears only the unchanged original draft including surrounding whitespace',async()=>{
  const f=setup();f.get('message').value='  first draft  ';const pending=f.api.command('send',{text:'first draft'});
  f.finish({command:{id:'c1',status:'queued',type:'send'}});await pending;assert.equal(f.get('message').value,'');assert.equal(JSON.parse(f.calls[0].options.body).text,'first draft');
});
test('snapshot freshness rejects missing, stale or future server timestamps',()=>{
  const {api}=setup();const now=Date.now();
  assert.equal(api.snapshotLifetime({},now),0);assert.equal(api.snapshotLifetime({receivedAt:'invalid'},now),0);
  assert.equal(api.snapshotLifetime({receivedAt:new Date(now-15000).toISOString()},now),0);
  assert.equal(api.snapshotLifetime({receivedAt:new Date(now+1001).toISOString()},now),0);
  assert.equal(api.snapshotLifetime({receivedAt:new Date(now-2000).toISOString()},now),13000);
  assert.equal(api.snapshotLifetime({receivedAt:new Date(now+500).toISOString()},now),15000);
});
test('successful GET with an old snapshot leaves send and stop disabled',async()=>{
  const f=setup();const now=Date.now();const pending=f.api.refresh();
  f.finish({receivedAt:new Date(now-16000).toISOString(),device:{online:true},sessions:f.api.state.sessions},{date:new Date(now).toUTCString()});
  await pending;assert.equal(f.api.state.fresh,false);assert.equal(f.get('send').disabled,true);assert.equal(f.get('stop').disabled,true);assert.equal(f.get('stale').hidden,false);
});
test('freshness uses server Date instead of a skewed phone clock and ages out locally',async()=>{
  const f=setup();const serverNow=Date.now()-3600000;const pending=f.api.refresh();
  f.finish({receivedAt:new Date(serverNow-2000).toISOString(),device:{online:true},sessions:f.api.state.sessions},{date:new Date(serverNow).toUTCString()});
  await pending;assert.equal(f.api.state.fresh,true);assert.equal(f.api.enabled(),true);f.api.state.freshUntil=Date.now()-1;assert.equal(f.api.enabled(),false);
});
