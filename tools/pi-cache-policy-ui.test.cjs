'use strict';
// Offline production controller and settings integration; all APIs are local fakes.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const clone = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const gate = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const defaults = () => ({version:1,retention:'short',toolResultProjection:'stable-v1'});
function fixture(options = {}) {
  let server = {piCachePolicy:defaults(),unrelated:'preserve',modelSources:[{id:'source-a',revision:2}]};
  let health = {status:'healthy',writable:true};
  const calls = {get:[],patch:[]}, listeners = new Map();
  const model = {settings:clone(server),async patchSettings(body) {
    calls.patch.push(clone(body)); if (options.patch) await options.patch(body);
    server = {...server,...clone(body)}; model.settings = clone(server); MH.emit('settings'); return clone(server);
  }};
  const api = {async get(url) { calls.get.push(url); assert.ok(['/api/settings','/api/persistence'].includes(url), 'no model, CLI, credentials or external API');
    if (options.get) return options.get(url,clone(server),clone(health),calls.get.length);
    return clone(url === '/api/settings' ? server : health);
  }};
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const MH = {model,api,esc,emit(event) { (listeners.get(event)||[]).slice().forEach(fn=>fn()); },
    on(event,fn) { const list=listeners.get(event)||[]; list.push(fn); listeners.set(event,list); return ()=>listeners.set(event,(listeners.get(event)||[]).filter(value=>value!==fn)); }};
  const context=vm.createContext({window:{MH},console,setTimeout:()=>1,clearTimeout(){},requestAnimationFrame:()=>1,cancelAnimationFrame(){}});
  const helper=path.join(__dirname,'../v05/js/cache-policy-ui.js');
  assert.ok(fs.existsSync(helper),'Pi cache policy controller must be implemented');
  vm.runInContext(fs.readFileSync(helper,'utf8'),context);
  const ui=MH.cachePolicyUI.createController({model,api,esc});
  return {MH,model,ui,calls,context,setServer(value) { server=clone(value); model.settings=clone(value); }, server:()=>clone(server),
    setHealth(value) { health=clone(value); },
    host() { const events=new Map(); return {events,addEventListener:(name,fn)=>events.set(name,fn),removeEventListener:name=>events.delete(name)}; },
    async ready() { await ui.load(); await ui.readHealth(); }};
}

test('Pi settings renders and mounts a distinct cache policy card without changing source controls',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../v05/js/view-settings.js'),'utf8');
  assert.match(source,/MH\.cachePolicyUI\.render\(\)/);
  assert.match(source,/MH\.cachePolicyUI\.mount\(c\.host\)/);
  assert.match(source,/'pi-cache-policy-ui'/);
  assert.match(source,/g\.push\(piContextPolicyGroup\(\)\)/);
  assert.match(source,/loadPiReasoning\(\)/);
  const f=fixture(); Object.assign(f.MH,{actions:{},views:{},state:{},settingsSections:[],icon:()=>'',tile:()=>'',sym:()=>'',engineName:String});
  Object.assign(f.model,{connection:id=>({id,protocol:'pi-sdk',found:true}),harnesses:[],modelSources:[],modelSourcesLoaded:true});
  vm.runInContext(source,f.context);
  const html=f.MH.views.settings.render({section:'agents',sub:'pi'});
  assert.match(html,/data-pi-cache-form/); assert.match(html,/data-pi-context-field/); assert.match(html,/模型思考强度/);
  assert.deepEqual(f.calls.get,[]); assert.deepEqual(f.calls.patch,[]);
});

test('short and stable defaults disclose provider limits, exact characters and frozen task scope',()=>{
  const f=fixture(), html=f.ui.render();
  assert.deepEqual(clone(f.ui.state.draft),defaults());
  assert.match(html,/<option value="short" selected/); assert.match(html,/<option value="stable-v1" selected/);
  assert.match(html,/不附加缓存提示/); assert.match(html,/不会关闭上游.*自动缓存/);
  assert.match(html,/来源实际支持/); assert.match(html,/可能增加.*写入费用/); assert.match(html,/不保证.*命中/);
  assert.match(html,/16384 个字符/); assert.match(html,/不可变原文引用/); assert.match(html,/不是 16KB/); assert.match(html,/旧记录保持原规则/);
  assert.match(html,/新接受的 Pi 任务/); assert.match(html,/已排队和执行中的任务.*冻结/);
  assert.doesNotMatch(html,/24h|1h|24 小时|1 小时|保证命中/);
  assert.deepEqual(f.calls.get,[]); assert.deepEqual(f.calls.patch,[]);
});

test('explicit save patches only cache policy and a fresh controller restores the exact saved choices',async()=>{
  const f=fixture(); await f.ready(); f.ui.update('retention','long'); f.ui.update('toolResultProjection','legacy-v1');
  assert.equal(await f.ui.save(),true);
  assert.deepEqual(f.calls.patch,[{piCachePolicy:{version:1,retention:'long',toolResultProjection:'legacy-v1'}}]);
  assert.equal(f.server().unrelated,'preserve'); assert.equal(f.server().modelSources[0].revision,2);
  assert.equal(f.ui.state.saved,true); assert.equal(f.ui.state.dirty,false);
  const next=f.MH.cachePolicyUI.createController({model:f.model,api:f.MH.api,esc:f.MH.esc}); await next.load();
  assert.deepEqual(clone(next.state.draft),f.server().piCachePolicy);
});

test('none means no added prompt, and invalid enums or malformed version cannot be silently normalized',async()=>{
  const f=fixture(); await f.ready(); f.ui.update('retention','none'); assert.equal(await f.ui.save(),true); assert.equal(f.calls.patch[0].piCachePolicy.retention,'none');
  for(const [key,value] of [['retention','forever'],['toolResultProjection','invented']]) {
    f.ui.update(key,value); assert.equal(await f.ui.save(),false); assert.ok(f.ui.state.error); assert.equal(f.calls.patch.length,1);
    f.ui.update(key,key==='retention'?'none':'stable-v1');
  }
  f.setServer({piCachePolicy:{...defaults(),version:99}}); assert.equal(await f.ui.load(true),false); assert.equal(f.ui.state.saved,false);
});

test('write and read-back failures retain the draft and never claim saved',async()=>{
  for(const mode of ['write','readback','mismatch']) {
    let settingsReads=0;
    const f=fixture({patch:mode==='write'?async()=>{throw Error('SYNTHETIC_PATCH_503');}:undefined,
      get:(url,server,health)=>{
        if(url==='/api/persistence')return health;
        if(++settingsReads===3) { if(mode==='readback')throw Error('SYNTHETIC_READBACK_FAILED'); if(mode==='mismatch')return {piCachePolicy:defaults()}; }
        return server;
      }});
    await f.ready(); f.ui.update('retention','long'); const before=clone(f.ui.state.draft);
    assert.equal(await f.ui.save(),false); assert.deepEqual(clone(f.ui.state.draft),before); assert.equal(f.ui.state.dirty,true); assert.equal(f.ui.state.saved,false); assert.ok(f.ui.state.error);
    assert.equal(f.calls.patch.length,1,'no automatic write retry');
  }
});

test('saving a cache choice cannot overwrite a concurrent source change',async()=>{
  const f=fixture(); await f.ready(); f.ui.update('retention','long');
  f.setServer({...f.server(),modelSources:[{id:'source-b',revision:9}],unrelated:'newer'}); f.MH.emit('settings');
  assert.equal(f.ui.state.draft.retention,'long'); assert.equal(await f.ui.save(),true);
  assert.equal(f.server().modelSources[0].id,'source-b'); assert.equal(f.server().unrelated,'newer');
  assert.deepEqual(Object.keys(f.calls.patch[0]),['piCachePolicy']);
});

test('a concurrent cache-policy change is explicit and cannot replace an unsaved draft',async()=>{
  const f=fixture(); await f.ready(); f.ui.update('retention','long');
  f.setServer({...f.server(),piCachePolicy:{...defaults(),retention:'none'}});
  assert.equal(await f.ui.save(),false); assert.equal(f.ui.state.draft.retention,'long'); assert.match(f.ui.state.error,/其他地方改变|变化/); assert.equal(f.calls.patch.length,0);
  assert.equal(await f.ui.load(true),true); assert.equal(f.ui.state.draft.retention,'none'); assert.equal(f.ui.state.dirty,false);
});

test('late reads and source/settings broadcasts preserve user edits',async()=>{
  let held;
  const f=fixture({get:(url,server,health)=>url==='/api/persistence'?health:held?held.promise:server}); await f.ready();
  held=gate(); const reading=f.ui.load(true); f.ui.update('retention','long'); held.resolve(f.server()); await reading;
  assert.equal(f.ui.state.draft.retention,'long'); assert.equal(f.ui.state.dirty,true);
  const unmount=f.ui.mount(f.host()); f.MH.emit('settings'); f.MH.emit('modelSources'); await tick();
  assert.equal(f.ui.state.draft.retention,'long'); unmount();
});

test('unavailable storage blocks saving and failed PATCH refreshes health without retrying or dropping edits',async()=>{
  const f=fixture(); await f.ready(); f.ui.update('retention','long'); f.setHealth({status:'failed',writable:false,lastError:{code:'ENOSPC'}});
  assert.equal(await f.ui.save(),false); assert.equal(f.calls.patch.length,0); assert.match(f.ui.render(),/ENOSPC/); assert.equal(f.ui.state.draft.retention,'long');
  const g=fixture({patch:async()=>{g.setHealth({status:'failed',writable:false,lastError:{code:'ENOSPC'}});throw Error('SYNTHETIC_PERSISTENCE_503');}}); await g.ready();
  g.ui.update('retention','none'); assert.equal(await g.ui.save(),false); assert.equal(g.calls.patch.length,1); assert.match(g.ui.render(),/ENOSPC/); assert.equal(g.ui.state.dirty,true);
  g.setHealth({status:'healthy',writable:true}); await g.ui.readHealth(); assert.equal(await g.ui.save(),false,'fake PATCH keeps failing until explicitly repaired'); assert.equal(g.calls.patch.length,2);
});

test('health can be explicitly checked after repair without discarding a failed cache draft',async()=>{
  const f=fixture(),host=f.host(),off=f.ui.mount(host); await tick(); f.ui.update('retention','long');
  f.setHealth({status:'failed',writable:false,lastError:{code:'ENOSPC'}}); await f.ui.readHealth(); assert.match(f.ui.render(),/data-pi-cache-health/);
  f.setHealth({status:'healthy',writable:true});
  host.events.get('click')({target:{closest:()=>({disabled:false,hasAttribute:()=>false})}}); await tick();
  assert.equal(f.ui.state.health.writable,true); assert.equal(f.ui.state.draft.retention,'long'); assert.equal(f.ui.state.dirty,true);
  assert.equal(await f.ui.save(),true); off();
});

test('a failed manual save permits a later explicit retry and duplicate saves are single flight',async()=>{
  let first=true, held;
  const f=fixture({patch:async()=>{if(first){first=false;throw Error('SYNTHETIC_ONCE');} if(held)await held.promise;}}); await f.ready(); f.ui.update('retention','long');
  assert.equal(await f.ui.save(),false); held=gate(); const a=f.ui.save(),b=f.ui.save(); assert.equal(a,b); await tick(); assert.equal(f.calls.patch.length,2);
  held.resolve(); assert.equal(await a,true); assert.equal(f.ui.state.saved,true);
});

test('leaving Pi settings during preflight prevents a late write and keeps the draft',async()=>{
  let held;
  const f=fixture({get:(url,server,health)=>url==='/api/persistence'?health:held?held.promise:server});
  const host=f.host(),off=f.ui.mount(host); await tick(); f.ui.update('retention','long'); held=gate();
  const pending=f.ui.save(); await tick(); off(); held.resolve(f.server());
  assert.equal(await pending,false); assert.deepEqual(f.calls.patch,[]); assert.equal(f.ui.state.draft.retention,'long'); assert.equal(host.events.size,0);
});

test('mounted select and form handlers use the same validated controller and unsubscribe on leave',async()=>{
  const f=fixture(),host=f.host(),off=f.ui.mount(host); await tick();
  host.events.get('change')({target:{dataset:{piCacheField:'retention'},value:'long'}});
  assert.equal(f.ui.state.draft.retention,'long');
  let prevented=false; host.events.get('submit')({target:{matches:selector=>selector==='[data-pi-cache-form]'},preventDefault(){prevented=true;}});
  await tick(); assert.equal(prevented,true); assert.equal(f.calls.patch.length,1); assert.equal(f.ui.state.saved,true); off(); assert.equal(host.events.size,0);
});
