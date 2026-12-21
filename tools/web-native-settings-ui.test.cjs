'use strict';
// Actual UI/controller with synthetic local APIs only; no browser, credentials,
// configuration on disk, external search, or model calls.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const plain=value=>JSON.parse(JSON.stringify(value));
function fixture(options={}) {
  let server={webTools:{version:1,fetch:{enabled:false,allowedDomains:[],maxAgeSeconds:300},search:{enabled:true,driver:'native_auto',allowedDomains:[],maxAgeSeconds:300,safeSearch:1}}};
  const calls={get:[],patch:[]},listeners=new Map(),esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const api={async get(url){calls.get.push(url);if(url==='/api/settings')return plain(server);if(url==='/api/persistence')return{status:'healthy',writable:true};if(options.get)return options.get(url);throw Error('NO_CAPABILITY_FIXTURE');}};
  const model={settings:plain(server),async patchSettings(body){calls.patch.push(plain(body));if(options.patch)await options.patch(body);server={...server,...plain(body)};model.settings=plain(server);}};
  const MH={model,api,esc,on(name,fn){listeners.set(name,fn);return()=>listeners.delete(name);},emit(){},state:{route:{name:'settings',params:{section:'web-tools'}}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/web-tools-ui.js'),'utf8'),{window:{MH},URL});
  const ui=MH.webToolsUI.createController({model,api,esc,getSessionId:options.getSessionId});
  return{MH,ui,calls,async ready(){await ui.load();await ui.readHealth();},set(value){server=plain(value);model.settings=plain(value);}};
}
test('unconfigured defaults use automatic current-source native search without a service, key or default fetch',()=>{
  const f=fixture(),html=f.ui.render();assert.equal(f.MH.webToolsUI.defaults().search.driver,'native_auto');assert.equal(f.MH.webToolsUI.defaults().search.enabled,true);
  assert.equal(f.MH.webToolsUI.defaults().fetch.enabled,false);assert.match(html,/厂商原生（自动）/);assert.match(html,/发送时.*当前来源/);assert.match(html,/无需.*额外.*[Kk]ey|无需.*额外.*密钥/);assert.doesNotMatch(html,/type="password"/);assert.deepEqual(f.calls.get,[]);
});
test('automatic native settings save/readback without an endpoint and explicit false stays off',async()=>{
  const f=fixture();await f.ready();assert.equal(f.ui.state.config.search.driver,'native_auto');f.ui.update('search.enabled',false);assert.equal(await f.ui.save(),true);
  assert.equal(f.calls.patch[0].webTools.search.enabled,false);assert.equal(f.calls.patch[0].webTools.search.driver,'native_auto');assert.equal(f.calls.patch[0].webTools.search.endpoint,undefined);
  await f.ui.load(true);assert.equal(f.ui.state.draft['search.enabled'],false);assert.equal(f.ui.state.draft['fetch.enabled'],false);
  assert.match(f.ui.render(),/搜索已明确关闭/);
});
test('SearXNG remains explicit and switching driver preserves pending fields without sending its endpoint to native',async()=>{
  const f=fixture();await f.ready();f.ui.update('search.driver','searxng');assert.equal(await f.ui.save(),false);assert.equal(f.calls.patch.length,0);
  f.ui.update('search.endpoint','https://search.synthetic.example/');f.ui.update('search.language','zh-CN');f.ui.update('search.driver','native_auto');assert.equal(f.ui.state.draft['search.endpoint'],'https://search.synthetic.example/');
  assert.equal(await f.ui.save(),true);assert.equal(f.calls.patch[0].webTools.search.endpoint,undefined);assert.equal(f.calls.patch[0].webTools.search.language,undefined);
});
test('native save failure preserves exact pending selection and does not invent saved state',async()=>{
  const f=fixture({patch:async()=>{throw Error('SYNTHETIC_WRITE_FAILURE');}});await f.ready();f.ui.update('search.driver','provider_native');const before=plain(f.ui.state.draft);
  assert.equal(await f.ui.save(),false);assert.deepEqual(plain(f.ui.state.draft),before);assert.equal(f.ui.state.saved,false);assert.equal(f.ui.state.dirty,true);
});
test('settings without a current explicit session never guess one or make capability probes',async()=>{
  const f=fixture();await f.ready();await f.ui.readCapability();assert.ok(f.calls.get.every(url=>['/api/settings','/api/persistence'].includes(url)));assert.match(f.ui.render(),/未选择当前会话|当前没有明确会话/);
});
test('explicit current session capability displays safe binding/API and unsupported reason honestly',async()=>{
  const f=fixture({getSessionId:()=> 'session-a',get:()=>({version:1,binding:{sourceId:'synthetic-source',revision:2,api:'openai-completions',model:'synthetic-model'},native:{status:'unsupported',providerStatus:'unknown',adapterStatus:'unsupported',protocol:'openai-responses'},search:{status:'unsupported',reason:'native_protocol_not_supported'},secret:'PRIVATE_DO_NOT_RENDER'})});
  await f.ready();await f.ui.readCapability();const html=f.ui.render();assert.match(html,/synthetic-source/);assert.match(html,/来源 API openai-completions/);assert.match(html,/原生协议 openai-responses/);assert.match(html,/不支持/);assert.match(html,/native_protocol_not_supported/);assert.doesNotMatch(html,/PRIVATE_DO_NOT_RENDER|已搜索完成/);assert.ok(f.calls.get.includes('/api/sessions/session-a/web-capabilities'));
});
test('capability error or stale source response cannot retain an old supported badge or overwrite drafts',async()=>{
  let resolve,mode='supported';const f=fixture({getSessionId:()=> 'session-a',get:()=>mode==='held'?new Promise(r=>resolve=r):mode==='error'?Promise.reject(Error('CAPABILITY_UNAVAILABLE')):{version:1,binding:{sourceId:'source-a',revision:1,api:'openai-responses'},search:{status:'supported',driver:'native_auto',reason:'configured_native_implementation'}}});
  await f.ready();await f.ui.readCapability();f.ui.update('fetch.maxAgeSeconds','42');mode='held';const old=f.ui.readCapability();mode='error';await f.ui.readCapability();resolve({version:1,binding:{sourceId:'STALE_SOURCE',revision:1,api:'openai-responses'},search:{status:'supported'}});await old;
  assert.doesNotMatch(f.ui.render(),/STALE_SOURCE/);assert.match(f.ui.render(),/CAPABILITY_UNAVAILABLE/);assert.equal(f.ui.state.draft['fetch.maxAgeSeconds'],'42');assert.equal(f.ui.state.dirty,true);
});
test('legacy explicit SearXNG settings stay off and native server filters cannot be silently normalized away',async()=>{
  const f=fixture(),settings=plain(f.MH.model.settings);settings.webTools.search={...settings.webTools.search,enabled:false,endpoint:'https://legacy.synthetic.example/'};delete settings.webTools.search.driver;
  f.set(settings);assert.equal(await f.ui.load(),true);assert.equal(f.ui.state.draft['search.driver'],'searxng');assert.equal(f.ui.state.draft['search.enabled'],false);
  settings.webTools.search={enabled:true,driver:'native_auto',allowedDomains:[],maxAgeSeconds:300,safeSearch:2};f.set(settings);assert.equal(await f.ui.load(true),false);assert.match(f.ui.state.error,/不支持的过滤/);assert.equal(f.ui.state.draft['search.driver'],'searxng');
});
