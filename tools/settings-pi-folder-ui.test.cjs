'use strict';
// Production settings selectors/actions with synthetic metadata. Native dialog/HTTP is separate.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../v05/js/view-settings.js'),'utf8');
const norm=value=>String(value||'').replaceAll('\\','/').replace(/\/$/,'').toLowerCase();
function fixture(options={}){
 const calls={browse:0,create:[],patch:[],refresh:0,toasts:[]},owner={alive:true,id:'general'},settings={defaultProject:null};
 const pi={id:'pi',protocol:'pi-sdk',found:true,enabled:true,versionText:'Pi 1.4.0',...options.pi};
 const connections={pi,codex:{id:'codex',protocol:'codex',enabled:true,found:true,versionText:'codex-cli 1.2.3'}};
 const M={settings,projects:[],harnesses:[{id:'codex',provider:'OpenAI',found:true}],connection:id=>connections[id],normPath:norm,
  browseFolder:()=>{calls.browse++;return options.browse?options.browse():{cancelled:true};},
  createProject:async body=>{calls.create.push(body);if(options.create)return options.create(body);const project={id:'synthetic-created',...body};M.projects.push(project);return project;},
  refreshProjects:async()=>{calls.refresh++;if(options.refresh)await options.refresh(M);}};
 const listeners={};
 const env={M,ov:{},sched:{run(){}},K:{errText:error=>typeof error==='string'?error:error.message||String(error),ver:text=>(String(text||'').match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)||[])[0]||''},cliVersion:()=>null,sv:key=>settings[key],ctx:owner,
  MH:{on:(event,fn)=>{listeners[event]=fn;},engineName:id=>id==='pi'?'Pi':id,icon:()=>'',tile:()=>'',basename:p=>String(p).split(/[\\/]/).pop(),toast:text=>calls.toasts.push(text)},
  PICK:{},patch:async(body,marks,opts)=>{if(opts&&opts.guard&&!opts.guard())return;calls.patch.push(body);if(options.patch)await options.patch(body);Object.assign(settings,body);},Promise,console};
 const a=source.indexOf('  function agentInfo('),b=source.indexOf('  const STATE =',a),helper=source.indexOf('  let projectBrowse ='),c=helper>=0?helper:source.indexOf('  PICK.project ='),d=source.indexOf('  PICK.engine =',c);
 assert.ok(a>=0&&b>a&&c>=0&&d>c);vm.runInNewContext(source.slice(a,b)+source.slice(c,d)+'\nthis.engineItems=engineItems;',env);
 return{env,M,pi,connections,settings,calls,owner,route:()=>listeners.route?.(),items:cur=>env.engineItems(cur),pick:()=>env.PICK.project(),async browse(){const spec=env.PICK.project(),item=spec.items.find(x=>x.browse);assert.ok(item,'Default project picker must offer the real folder dialog');return spec.onSelect(item.value,item);}};
}
const plain=value=>JSON.parse(JSON.stringify(value));
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
test('embedded ready Pi is selected and usable even when native CLI discovery has no Pi',()=>{
 const f=fixture(),pi=f.items('pi').find(x=>x.value==='pi');assert.ok(pi);assert.equal(pi.disabled,false);assert.equal(pi.checked,true);assert.doesNotMatch(pi.desc,/未安装/);assert.match(pi.desc,/内嵌/);assert.match(pi.desc,/1\.4\.0/);
 assert.equal(f.items('codex').find(x=>x.value==='codex').disabled,false);
});
test('disabled and unresolved Pi preserve their true runtime state rather than pretending CLI installation',()=>{
 for(const config of [{enabled:false,found:false},{found:false},{found:null}]){
  const f=fixture({pi:config}),pi=f.items('pi').find(x=>x.value==='pi');assert.equal(pi.disabled,true);assert.doesNotMatch(pi.desc,/未安装/);assert.match(pi.desc,config.enabled===false?/已停用/:config.found===false?/未就绪/:/待检测/);
 }
});
test('folder cancellation makes no registration or settings writes',async()=>{
 const f=fixture();await f.browse();assert.equal(f.calls.browse,1);assert.deepEqual(f.calls.create,[]);assert.deepEqual(f.calls.patch,[]);
});
test('folder service failures are reported and never confused with cancellation',async()=>{
 for(const browse of [async()=>({path:null,error:'synthetic folder service failure'}),async()=>{throw Error('synthetic folder service failure');}]){
  const f=fixture({browse});await f.browse();assert.deepEqual(f.calls.create,[]);assert.deepEqual(f.calls.patch,[]);assert.deepEqual(f.calls.toasts,['synthetic folder service failure']);
 }
});
test('a synchronous dialog failure releases the operation so the next click can retry',async()=>{
 const f=fixture({browse:()=>{throw Error('synthetic synchronous dialog failure');}});await f.browse();await f.browse();assert.equal(f.calls.browse,2);assert.equal(f.calls.toasts.length,2);assert.deepEqual(f.calls.create,[]);assert.deepEqual(f.calls.patch,[]);
});
test('an existing project selected by folder dialog is reused by normalized path',async()=>{
 const f=fixture({browse:async()=>({path:'C:\\Synthetic\\Existing\\'})});f.M.projects=[{id:'existing',path:'c:/synthetic/existing',label:'Existing'}];await f.browse();assert.deepEqual(f.calls.create,[]);assert.deepEqual(plain(f.calls.patch),[{defaultProject:'c:/synthetic/existing'}]);
});
test('new folder registration completes before saving and overlapping folder clicks share one operation',async()=>{
 const gate=deferred(),f=fixture({browse:()=>gate.promise});const first=f.browse(),second=f.browse();assert.equal(f.calls.browse,1);assert.equal(f.calls.create.length,0);gate.resolve({path:'C:/Synthetic/New'});await Promise.all([first,second]);assert.deepEqual(plain(f.calls.create),[{path:'C:/Synthetic/New'}]);assert.deepEqual(plain(f.calls.patch),[{defaultProject:'C:/Synthetic/New'}]);
});
test('leaving settings or changing the default retires a pending folder selection',async()=>{
 for(const change of [f=>{f.env.ctx={alive:true,id:'general'};f.owner.alive=false;},f=>{f.settings.defaultProject='C:/Other';},f=>{f.route();f.route();}]){
  const gate=deferred(),f=fixture({browse:()=>gate.promise});const pending=f.browse();change(f);gate.resolve({path:'C:/Synthetic/New'});await pending;assert.deepEqual(f.calls.create,[]);assert.deepEqual(f.calls.patch,[]);
 }
});
test('the production serialized patch checks a retired selection again before writing',async()=>{
 const writes=[],env={mark:()=>()=>{},sched:{touch(){},run(){}},serial:run=>Promise.resolve().then(run),M:{patchSettings:async value=>writes.push(value)},MH:{toast(){}},paint:{invalidate(){}}};
 const a=source.indexOf('  function patch(body, marks, opts)'),b=source.indexOf('  // Claude Code',a);assert.ok(a>=0&&b>a);
 vm.runInNewContext(source.slice(a,b)+'\nthis.patch=patch;',env);let alive=true;const pending=env.patch({defaultProject:'C:/Synthetic/New'},null,{guard:()=>alive});alive=false;await pending;assert.deepEqual(writes,[]);
});
test('leaving during registration never overwrites settings and registration failure reports its error',async()=>{
 const gate=deferred(),f=fixture({browse:async()=>({path:'C:/Synthetic/New'}),create:()=>gate.promise});const pending=f.browse();await Promise.resolve();f.owner.alive=false;f.env.ctx=null;gate.resolve({id:'new',path:'C:/Synthetic/New'});await pending;assert.deepEqual(f.calls.patch,[]);
 const fail=fixture({browse:async()=>({path:'C:/Synthetic/New'}),create:async()=>{throw Error('synthetic registration failure');}});await fail.browse();assert.deepEqual(fail.calls.patch,[]);assert.ok(fail.calls.toasts.some(x=>x.includes('synthetic registration failure')));
});
test('a competing registration is reused only after a genuine 409 and metadata refresh',async()=>{
 const f=fixture({browse:async()=>({path:'C:/Synthetic/New'}),create:async()=>{throw Object.assign(Error('conflict'),{status:409});},refresh:M=>{M.projects.push({id:'raced',path:'c:/synthetic/new'});}});await f.browse();assert.equal(f.calls.refresh,1);assert.deepEqual(plain(f.calls.patch),[{defaultProject:'c:/synthetic/new'}]);
});
test('a mismatched registration response cannot change the chosen project',async()=>{
 const f=fixture({browse:async()=>({path:'C:/Synthetic/New'}),create:async()=>({id:'wrong',path:'C:/Synthetic/Wrong'})});await f.browse();assert.deepEqual(f.calls.patch,[]);assert.ok(f.calls.toasts.some(text=>text.includes('登记未确认')));
});
test('production settings failures stay failures and show their actual error',async()=>{
 const messages=[],env={mark:()=>()=>{},sched:{touch(){},run(){}},serial:run=>Promise.resolve().then(run),M:{patchSettings:async()=>{throw Error('synthetic settings write failed');}},MH:{toast:text=>messages.push(text)},paint:{invalidate(){}}};
 const a=source.indexOf('  function patch(body, marks, opts)'),b=source.indexOf('  // Claude Code',a);vm.runInNewContext(source.slice(a,b)+'\nthis.patch=patch;',env);
 await assert.rejects(env.patch({defaultProject:'C:/Synthetic/New'}),/synthetic settings write failed/);assert.deepEqual(messages,['synthetic settings write failed']);
});
