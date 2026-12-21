'use strict';
// Synthetic API and renderer only. Does not scan the host or start an Agent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/view-integrations.js'), 'utf8');
const composer = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const storage = () => ({getItem: () => null, setItem() {}});
function group(id, overrides = {}) { return {id, name: 'internal-' + id, displayName: 'shared-name', description: 'synthetic', enabled: true, available: true, comparison: 'bundle-sha256', sources: [{source:'codex',sourceLabel:'Codex',path:'C:/synthetic/' + id}], ...overrides}; }
function snapshot(skills = [], mcp = []) { return {skills:{groups:skills, roots:[], summary:{total:skills.length,enabled:skills.filter(s=>s.enabled).length,duplicates:1,conflicts:2,missing:0}},mcp:{groups:mcp,sources:[],summary:{total:mcp.length}},scannedAt:'2026-10-28T00:00:00Z',partial:false}; }
function setup(data = snapshot()) {
  const calls = [], events = [], handlers = {}, state = {data, html:''};
  const k = {head:(title,sub,actions) => ({key:'head',html:'<h1>'+esc(title)+'</h1><p>'+sub+'</p>'+actions}),symTile:()=>'',srcName:s=>s,srcTile:()=>'',tilde:s=>s,copyBtn:p=>'<button data-copy="'+esc(p)+'">复制</button>',group:(key,o)=>({key,html:'<section>'+ (o.title||'')+(o.body||'')+(o.foot||'')+'</section>'}),errorBlock:(t,e)=>'<p role="alert">'+esc(t+e)+'</p>',skeletonRows:()=>'<p>加载</p>',empty:(ic,t,d,a)=>'<p>'+t+d+'</p>'+a,menuInside:()=>false,painter:()=>({seed(){},paint:(_,groups)=>{state.html=groups.map(g=>g.html).join('');}}),scheduler:fn=>({run:fn,cancel(){}})};
  const MH = {actions:{},views:{},esc,icon:()=>'',stKit:k,clockTime:()=> '08:00',toast:v=>{state.toast=v;},emit:v=>events.push(v),on:(evt,fn)=>{handlers[evt]=fn;return ()=>delete handlers[evt];},model:{sessions:[]},api:{post:async(route,body)=>{calls.push(['POST',route,body]);if(state.fail)throw Error('synthetic unavailable');return state.data;},get:async route=>{calls.push(['GET',route]);return state.data;},patch:async(route,body)=>{calls.push(['PATCH',route,body]);if(state.patchFail)throw Error('synthetic patch rejected');const id=decodeURIComponent(route.split('/').pop());const kind=route.split('/')[3];state.data[kind].groups.find(g=>g.id===id).enabled=body.enabled;return {};}}};
  const env = {window:{MH},localStorage:storage(),sessionStorage:storage(),console,URL,setTimeout,clearTimeout,Map,Set};
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/, 'window.helpers = {D, UI, loadLibrary, filtered, pageOf, libraryItem, groups, skillGroups, serverGroups, installedPlugins, resolveAppState, skillState, parseJsonMcpSnippet, ECOSYSTEM_APPS}; })();'), env);
  const host = {querySelector:()=>({focus(){}}), addEventListener:(n,f)=>handlers[n]=f,removeEventListener:n=>delete handlers[n]};
  return {MH,state,calls,events,handlers,host,h:env.window.helpers};
}
test('opening manager synchronizes once and keeps same-name different-content groups distinct', async()=>{
  const a=group('a',{conflict:true}), b=group('b',{conflict:true});
  const f=setup(snapshot([a,b])); f.MH.views.integrations.render({id:'skills'});f.MH.views.integrations.mount(f.host);await f.h.loadLibrary(true);
  assert.equal(f.calls.filter(c=>c[0]==='POST').length,1);
  assert.equal(f.h.skillGroups().length,2);assert.equal(f.h.skillGroups()[1].name,'internal-b');
  assert.match(f.state.html,/插件/);assert.match(f.state.html,/同名不同内容/);assert.ok(f.events.includes('integrations'));
  f.MH.views.integrations.unmount();
});
test('one refresh automatically continues bounded batches and publishes completion once', async()=>{
  const f=setup(snapshot([group('old')]));
  const progress=(batches,completed,pending)=>({scanId:'synthetic-sweep',batches,completed,total:pending?null:3,pending,stage:pending?'skills':'complete'});
  const results=[{...snapshot([group('old')]),syncProgress:progress(1,1,true)},{...snapshot([group('old')]),syncProgress:progress(2,2,true)},{...snapshot([group('old'),group('new')]),syncProgress:progress(3,3,false)}];
  f.MH.api.post=async(route,body)=>{f.calls.push(['POST',route,body]);return results.shift();};
  await f.h.loadLibrary(true);
  assert.equal(f.calls.length,3);assert.ok(f.calls.every(c=>c[1]==='/api/library/sync'&&Object.keys(c[2]).length===0));
  assert.equal(f.h.D.status,'ready');assert.equal(f.h.skillGroups().length,2);assert.equal(f.events.filter(e=>e==='integrations').length,1);
});
test('a failed continuation preserves the previous registry and never retries the failed batch', async()=>{
  const f=setup(snapshot([group('old')]));let n=0;
  f.MH.api.post=async()=>{if(++n===1)return {...snapshot([group('old')]),syncProgress:{scanId:'synthetic-sweep',pending:true,completed:1,batches:1,total:null,stage:'skills'}};throw Error('synthetic batch failed');};
  await f.h.loadLibrary(true);
  assert.equal(n,2);assert.equal(f.h.D.status,'error');assert.match(f.h.D.error,/batch failed/);assert.equal(f.h.skillGroups()[0].id,'old');assert.equal(f.events.length,0);
});
test('automatic continuation stops if the server restarts the sweep', async()=>{
  const f=setup();let n=0;
  f.MH.api.post=async()=>({...snapshot(),syncProgress:{scanId:++n===1?'first':'restarted',pending:true,completed:1,batches:1,total:null,stage:'skills'}});
  await f.h.loadLibrary(true);assert.equal(n,2);assert.equal(f.h.D.status,'error');assert.match(f.h.D.error,/重新开始|变化/);
});
test('content copies are visible, escaped, and never expose delete or name-prune actions',async()=>{
  const a=group('a',{sources:[{source:'codex',path:'<script>'},{source:'claude',path:'C:/synthetic/copy'}]});
  const f=setup(snapshot([a]));await f.h.loadLibrary(true);f.h.UI.open['skills:a']=true;
  const html=f.h.libraryItem(a,0);
  assert.match(html,/相同内容 · 2 份/);assert.match(html,/&lt;script&gt;/);assert.match(html,/C:\/synthetic\/copy/);
  assert.doesNotMatch(html,/<script>|ig-skill-delete|ig-skill-prune|清理重复/);
});
test('status/source/search filters are independent of identical display names and reset pagination',async()=>{
  const rows=Array.from({length:42},(_,i)=>group('g'+i,{enabled:i!==0,conflict:i===1}));
  const f=setup(snapshot(rows));await f.h.loadLibrary(true);f.h.UI.page.skills=2;f.h.pageOf(f.h.filtered('skills'),'skills');
  f.h.UI.state.skills='disabled';assert.equal(f.h.filtered('skills').length,1);assert.equal(f.h.pageOf(f.h.filtered('skills'),'skills').p,1);
  f.h.UI.state.skills='conflict';assert.equal(f.h.filtered('skills')[0].id,'g1');
  f.h.UI.state.skills='';f.h.UI.q='internal-g41';assert.equal(f.h.filtered('skills')[0].id,'g41');
  f.h.UI.src.skills='claude';assert.equal(f.h.filtered('skills').length,0);
});
test('enabled toggle patches immutable id and reloads readonly registry without rescanning',async()=>{
  const f=setup(snapshot([group('id/with space')]));await f.h.loadLibrary(true);f.calls.length=0;
  await f.MH.actions['ig-enabled']({dataset:{kind:'skills',id:'id/with space'}});
  assert.equal(f.calls[0][1],'/api/library/skills/id%2Fwith%20space');assert.equal(f.calls[0][2].enabled,false);
  assert.deepEqual(f.calls.map(c=>c[0]),['PATCH','GET']);assert.equal(f.h.D.skills.groups[0].enabled,false);
});
test('patch failure retains backend state and displays error; sync failure preserves prior groups',async()=>{
  const f=setup(snapshot([group('a')]));await f.h.loadLibrary(true);f.state.patchFail=true;
  await f.MH.actions['ig-enabled']({dataset:{kind:'skills',id:'a'}});assert.equal(f.h.D.skills.groups[0].enabled,true);assert.match(f.state.toast,/rejected/);
  f.state.fail=true;await f.h.loadLibrary(true);assert.equal(f.h.D.status,'error');assert.equal(f.h.skillGroups().length,1);assert.match(f.h.D.error,/unavailable/);
});
test('blocked or missing entries clearly say why they cannot be selected',async()=>{
  const f=setup(snapshot([], [group('auth',{runtimeBlocked:true,reason:'needs refs'}),group('gone',{available:false})]));await f.h.loadLibrary(true);f.h.UI.tab='mcp';
  f.h.UI.open['mcp:auth']=true;const html=f.h.libraryItem(f.h.D.mcp.groups[0],0);
  assert.match(html,/待配置/);assert.match(html,/暂不能传入任务/);assert.match(html,/needs refs/);
  f.h.UI.state.mcp='missing';assert.equal(f.h.filtered('mcp')[0].id,'gone');
});
test('keyboard tabs and escape search preserve accessible native controls',async()=>{
  const f=setup();f.MH.views.integrations.render({});f.MH.views.integrations.mount(f.host);await f.h.loadLibrary(true);
  f.h.UI.q='query';const input={matches:()=>true,value:'query'};f.handlers.keydown({target:input,key:'Escape',preventDefault(){}});assert.equal(f.h.UI.q,'');assert.equal(input.value,'');
  const tab={matches:()=>false,closest:()=>({})};f.handlers.keydown({target:tab,key:'End',preventDefault(){}});assert.equal(f.h.UI.tab,'skills');
  f.handlers.keydown({target:tab,key:'Home',preventDefault(){}});assert.equal(f.h.UI.tab,'plugins');
  f.handlers.keydown({target:tab,key:'ArrowRight',preventDefault(){}});assert.equal(f.h.UI.tab,'apps');
  f.MH.views.integrations.unmount();assert.equal(f.handlers.keydown,undefined);
});
function composerResourceFixture(api, team) {
  const start=composer.indexOf('    let extKey ='),end=composer.indexOf('    function openPromptMenu',start);
  assert.ok(start>0 && end>start);
  const st={target:team?{kind:'team',id:'t'}:{kind:'agent',id:'a'},project:'C:/fixture',skillNames:[],mcpServerNames:[]};
  const env={st,local:false,el:{isConnected:false},M:{normPath:String,capabilities:()=>({})},MH:{api,engineName:String},
    teamById:()=>team,spaceOf:()=>null,getSession:()=>null,commandSnapshot:()=>({key:JSON.stringify(st.target)}),URLSearchParams,setTimeout,clearTimeout};
  vm.runInNewContext(composer.slice(start,end)+'\nthis.warm=warmComposerCatalogs;this.entries=resourceEntries;this.requirements=teamRequirements;this.key=stepResourceKey;this.wait=()=>Promise.all([...extRecords.values()].map(r=>r.promise));',env);
  return env;
}
test('composer warms scoped catalogs before slash, retains aliases, and marks unavailable resources',async()=>{
  const calls=[],api={get:async route=>{calls.push(route);return {engine:'a',project:'C:/fixture',skills:[],mcp:[]};},
    post:async(route,binding)=>{calls.push([route,binding.engine]);return {engine:'a',project:binding.project,
      skills:[{name:'id-a',displayName:'same',sourceLabel:'local'},{name:'id-b',displayName:'same',sourceLabel:'project'},{name:'off',enabled:false}],
      mcp:[{name:'blocked',available:false,reason:'unsupported'}]};}};
  const f=composerResourceFixture(api);f.warm();await f.wait();f.warm();
  assert.equal(calls.length,2);assert.match(calls[0],/capability-catalog\?engine=a/);assert.equal(calls[1][0],'/api/capability-catalog/prepare');
  assert.deepEqual(Array.from(f.entries('skills'),x=>[x.slug,x.title,x.src]),[['id-a','same','local'],['id-b','same','project']]);
  assert.strictEqual(f.entries('skills'),f.entries('skills'),'keystrokes reuse the prepared search index');
  assert.equal(f.entries('mcp')[0].disabled,true);assert.match(f.entries('mcp')[0].detail,/unsupported/);
});
test('late previous-engine response cannot overwrite resources after target changes',async()=>{
  let release; const f=composerResourceFixture({get:async route=>({engine:route.includes('engine=a')?'a':'b',project:'C:/fixture',skills:[],mcp:[]}),
    post:async(_,binding)=>{if(binding.engine==='a') await new Promise(done=>{release=done;});return {engine:binding.engine,project:binding.project,skills:[{name:binding.engine}],mcp:[]};}});
  f.warm();const first=f.wait();await new Promise(resolve=>setImmediate(resolve));f.st.target.id='b';f.warm();await f.wait();release();await first;
  assert.deepEqual(Array.from(f.entries('skills'),row=>row.slug),['b']);
});
test('two team roles using the same engine can receive distinct selected skills',async()=>{
  const steps=[{engine:'a',role:'制作',requirements:{skillNames:['existing']}},{engine:'a',role:'审查'}],data={engine:'a',project:'C:/fixture',skills:[{name:'inspect'}],mcp:[]};
  const f=composerResourceFixture({get:async()=>data,post:async()=>data},{steps});
  f.warm();await f.wait();
  const selected=f.key('inspect',steps[1],1);
  assert.deepEqual(JSON.parse(JSON.stringify(f.requirements(steps,[selected],[]))),[
    {skillNames:['existing'],mcpServerNames:[]},{skillNames:['inspect'],mcpServerNames:[]}]);
  assert.throws(()=>f.requirements(steps.slice().reverse(),[selected],[]),/重新分配/);
});
test('manual MCP configuration stays editable while disabled or awaiting configuration',async()=>{
  const f=setup(snapshot([], [group('manual',{source:'mh',enabled:false,command:'node',args:['synthetic.js'],envRefs:{TOKEN:'SYNTHETIC_ENV'}}),group('blocked',{source:'mh',runtimeBlocked:true})]));
  await f.h.loadLibrary(true);assert.equal(f.h.D.mcp.imported.length,2);
  assert.equal(f.h.D.mcp.imported[0].envRefs.TOKEN,'SYNTHETIC_ENV');assert.equal(f.h.D.mcp.imported[0].enabled,false);
});
test('engine perspective filter isolates an agent native scope plus shared sources and resets source chip',async()=>{
  const rows=[
    group('ag-builtin',{sources:[{source:'antigravity-builtin',sourceLabel:'Antigravity 内置',path:'C:/ag/b'}]}),
    group('ag-plugin',{sources:[{source:'antigravity-plugin',sourceLabel:'Antigravity 已安装插件',path:'C:/ag/p'}]}),
    group('codex-plugin',{sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件',path:'C:/cx/p'}]}),
    group('shared',{sources:[{source:'agents',sourceLabel:'共享 .agents',path:'C:/shared/a'}]}),
  ];
  const f=setup(snapshot(rows));f.h.UI.tab='skills';await f.h.loadLibrary(true);
  f.h.UI.src.skills='codex-plugin';
  f.MH.actions['ig-engine']({dataset:{engine:'antigravity'}});
  assert.equal(f.h.UI.engine.skills,'antigravity');
  assert.equal(f.h.UI.src.skills,null);
  assert.deepEqual(f.h.filtered('skills').map(g=>g.id),['ag-builtin','ag-plugin','shared']);
  f.MH.actions['ig-engine']({dataset:{engine:'shared'}});
  assert.deepEqual(f.h.filtered('skills').map(g=>g.id),['shared']);
  f.MH.actions['ig-clear']();
  assert.equal(f.h.UI.engine.skills,null);
  assert.equal(f.h.filtered('skills').length,4);
});
test('ecosystem bindings use exact aliases including template names and do not claim a live connection',async()=>{
  const f=setup(snapshot([group('autopilot',{name:'autopilot'})],[
    group('other',{name:'my-gmail-backup',displayName:'Gmail'}),
    group('cal',{name:'google_calendar',source:'mh',transport:'stdio'}),
    group('browser',{name:'huixin_browser',builtin:true}),
  ]));
  await f.h.loadLibrary(true);
  const state=id=>f.h.resolveAppState(f.h.ECOSYSTEM_APPS.find(a=>a.id===id));
  assert.equal(state('gmail').installed,false);
  assert.equal(state('github').installed,false);
  assert.equal(state('google-calendar').matchedMcp.id,'cal');
  assert.equal(state('mh_browser').matchedMcp.id,'browser');
  const html=f.MH.views.integrations.render({id:'apps'});
  assert.match(html,/已登记 MCP/);
  assert.doesNotMatch(html,/已接入 MCP|已连接|已就绪|可一键接入/);
  assert.doesNotMatch(JSON.stringify(f.h.ECOSYSTEM_APPS),/mcp\.example\.com/);
  assert.ok(f.h.ECOSYSTEM_APPS.filter(app=>app.mcpPreset?.command==='npx').every(app=>!app.publisher.includes('官方')));
});
test('ambiguous and externally managed app bindings lead to their sources without overwriting an MCP',async()=>{
  const f=setup(snapshot([],[
    group('1',{name:'gmail',source:'mh'}),
    group('2',{name:'google-mail',source:'codex'}),
    group('3',{name:'github',source:'codex'}),
  ]));
  await f.h.loadLibrary(true); f.calls.length=0;
  const gmail={dataset:{appId:'gmail'}};
  assert.equal(f.h.resolveAppState(f.h.ECOSYSTEM_APPS.find(a=>a.id==='gmail')).status,'conflict');
  await f.MH.actions['ig-app-toggle'](gmail);
  f.MH.actions['ig-app-install'](gmail);
  assert.equal(f.h.UI.tab,'mcp');
  assert.deepEqual(f.h.filtered('mcp').map(g=>g.id),['1','2']);
  f.MH.actions['ig-app-install']({dataset:{appId:'github'}});
  assert.deepEqual(f.h.filtered('mcp').map(g=>g.id),['3']);
  f.MH.actions['ig-clear']();
  assert.equal(f.h.filtered('mcp').length,3);
  assert.deepEqual(f.calls,[]);
});
test('blocked, missing and ambiguous resources have no quick-enable path',async()=>{
  const f=setup(snapshot([group('c1',{name:'canvas',conflict:true}),group('c2',{name:'canvas__v2',originalName:'canvas',conflict:true})],[
    group('1',{name:'gmail',source:'mh',enabled:false,runtimeBlocked:true}),
    group('2',{name:'github',source:'codex',enabled:false,available:false}),
  ]));
  await f.h.loadLibrary(true); f.calls.length=0;
  const html=f.MH.views.integrations.render({id:'catalog'});
  assert.match(html,/来源缺失/); assert.match(html,/待配置/);
  assert.doesNotMatch(html,/data-action="ig-app-toggle"/);
  for(const appId of ['gmail','github','canvas']) await f.MH.actions['ig-app-toggle']({dataset:{appId}});
  for(const p of f.h.installedPlugins()) await f.MH.actions['ig-plugin-toggle']({dataset:{pluginId:p.id}});
  await f.MH.actions['ig-enabled']({dataset:{kind:'mcp',id:'1'}});
  assert.deepEqual(f.calls,[]);
});
test('one package patch locks member IDs across views and refreshes after an ambiguous failure',async()=>{
  const member=(id,registry='stable')=>group(id,{name:id,sources:[
    {source:'codex-plugin',path:'C:/plugins/cache/'+registry+'/office/1/skills/'+id}
  ]});
  const f=setup(snapshot([member('gmail'),member('gdrive'),member('third','preview')]));
  await f.h.loadLibrary(true); f.calls.length=0;
  let release;
  f.MH.api.patch=async(route,body)=>{
    f.calls.push(['PATCH',route,JSON.parse(JSON.stringify(body))]);
    await new Promise(resolve=>{release=resolve;});
    f.state.data=snapshot([member('gmail'),member('gdrive')].map(g=>({...g,enabled:false})));
    throw Error('synthetic reply lost');
  };
  const packages=f.h.installedPlugins().filter(p=>p.name==='office');
  assert.equal(packages.length,2);
  const toggle=f.MH.actions['ig-plugin-toggle']({dataset:{pluginId:packages[0].id}});
  await f.MH.actions['ig-enabled']({dataset:{kind:'skills',id:'gmail'}});
  await f.MH.actions['ig-app-toggle']({dataset:{appId:'gmail'}});
  assert.deepEqual(f.calls,[['PATCH','/api/library/skills',{ids:['gmail','gdrive'],enabled:false}]]);
  release(); await toggle;
  assert.equal(f.calls[1][0],'GET'); assert.match(f.state.toast,/reply lost/);
  assert.equal(f.h.skillGroups()[0].enabled,false);
});
test('a mutation during a sync always reads the registry again after the earlier snapshot',async()=>{
  const f=setup(snapshot([group('x')]));
  await f.h.loadLibrary(true); f.calls.length=0;
  let release;
  f.MH.api.post=async()=>new Promise(resolve=>{release=()=>resolve(snapshot([group('x')]));});
  const sync=f.h.loadLibrary(true);
  const toggle=f.MH.actions['ig-enabled']({dataset:{kind:'skills',id:'x'}});
  await new Promise(resolve=>setImmediate(resolve));
  release(); await Promise.all([sync,toggle]);
  assert.deepEqual(f.calls.map(c=>c[0]),['PATCH','GET']);
  assert.equal(f.h.skillGroups()[0].enabled,false);
});
test('installed plugin aggregation groups plugin packages and binds real toggle switches honestly',async()=>{
  const skills=[
    group('g-gmail',{name:'gmail',displayName:'Gmail',enabled:true,sources:[{source:'antigravity-plugin',sourceLabel:'Antigravity 已安装插件 · gmail',path:'C:/p/gmail'}]}),
    group('g-canvas',{name:'canvas',displayName:'Canvas',enabled:true,sources:[{source:'agents',sourceLabel:'共享 .agents',path:'C:/a/canvas'}]}),
  ];
  const mcp=[
    group('m-cf',{name:'cloudflare',displayName:'Cloudflare',transport:'http',enabled:true,sources:[{source:'mh',sourceLabel:'彗心手动'}]}),
  ];
  const f=setup(snapshot(skills,mcp));await f.h.loadLibrary(true);
  const plugins=f.h.installedPlugins();
  assert.ok(plugins.some(p=>p.name==='Gmail'&&p.enabled===true));
  assert.ok(plugins.some(p=>p.name==='Cloudflare'&&p.enabled===true));
  assert.ok(plugins.some(p=>p.name==='Canvas 实时画布'&&p.enabled===true));
  const gmailApp=f.h.ECOSYSTEM_APPS.find(a=>a.id==='gmail');
  const figmaApp=f.h.ECOSYSTEM_APPS.find(a=>a.id==='figma');
  assert.equal(f.h.resolveAppState(gmailApp).installed,true);
  assert.equal(f.h.resolveAppState(figmaApp).installed,false);
  f.calls.length=0;
  await f.MH.actions['ig-plugin-toggle']({dataset:{pluginId:plugins.find(p=>p.name==='Gmail').id}});
  assert.equal(f.calls[0][0],'PATCH');assert.equal(f.calls[0][1],'/api/library/skills/g-gmail');assert.equal(f.calls[0][2].enabled,false);
});
test('JSON MCP import extracts server config and strips plaintext secrets into envRefs/headerRefs',()=>{
  const f=setup();
  const res=f.h.parseJsonMcpSnippet(JSON.stringify({mcpServers:{slack:{command:'npx',args:['-y','@modelcontextprotocol/server-slack'],env:{SLACK_BOT_TOKEN:'xoxb-secret-value'}}}}));
  assert.equal(res.convertedSecrets,true);
  assert.equal(res.draft.name,'slack');
  assert.deepEqual(JSON.parse(JSON.stringify(res.draft.envRefs)),{SLACK_BOT_TOKEN:'SLACK_BOT_TOKEN'});
  assert.equal(JSON.stringify(res.draft).includes('xoxb-secret-value'),false);
});
test('import validates one complete transport, discards raw headers and rejects ambiguous or credential-shaped values before submission',()=>{
  const parse=data=>setup().h.parseJsonMcpSnippet(JSON.stringify(data));
  const config={url:'https://fixture.invalid/mcp',http_headers:{Authorization:'Bearer raw-synthetic'}};
  const {draft,convertedSecrets}=parse({mcp_servers:{demo:config}});
  assert.equal(convertedSecrets,true);
  assert.deepEqual(JSON.parse(JSON.stringify(draft)),{name:'demo',transport:'http',url:config.url,headerRefs:{Authorization:'DEMO_AUTHORIZATION'}});
  for (const input of [
    {mcpServers:{a:config,b:config}}, {name:'demo',...config,headerRefs:{}}, {name:'demo',...config,command:'node'},
    {name:'demo',...config,url:config.url+'?token=raw'}, {name:'demo',...config,url:'http://fixture.invalid/mcp'},
    {name:'demo',command:'node',args:['--token synthetic']}, {name:'demo',command:'node',args:[42]},
    {name:'demo',command:'node',envRefs:{TOKEN:'github_pat_123456789'}}, {name:'demo',...config,unknownOption:true}
  ]) assert.throws(()=>parse(input));
});
test('missing old-version skill does not conflict with live Google Drive skill and app toggle patches only live ID',async()=>{
  const deadOld=group('google-drive',{
    name:'google-drive',originalName:'google-drive',displayName:'google-drive',
    available:false,enabled:true,conflict:true,
    sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件 · google-drive',path:'C:/Users/tester/.codex/plugins/cache/openai-curated/google-drive/0.1.28/skills/google-drive'}]
  });
  const liveNew=group('google-drive__52e1a32a',{
    name:'google-drive__52e1a32a',originalName:'google-drive',displayName:'google-drive',
    available:true,enabled:true,conflict:false,activeConflict:false,
    sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件 · google-drive',path:'C:/Users/tester/.codex/plugins/cache/openai-curated/google-drive/0.1.32/skills/google-drive'}]
  });
  const f=setup(snapshot([deadOld,liveNew]));
  await f.h.loadLibrary(true); f.calls.length=0;
  const gdriveApp=f.h.ECOSYSTEM_APPS.find(a=>a.id==='google-drive');
  const st=f.h.resolveAppState(gdriveApp);
  assert.equal(st.status,'enabled');
  assert.equal(st.enabled,true);
  assert.equal(st.conflict,false);
  assert.equal(st.available,true);
  const appsHtml=f.MH.views.integrations.render({id:'apps'});
  const rowMatch=appsHtml.match(/data-item-key="app:google-drive"[\s\S]*?<\/div><\/div>/);
  assert.ok(rowMatch,'Google Drive row rendered');
  assert.doesNotMatch(rowMatch[0],/请按来源选择|来源缺失/);
  const toggleBtn=rowMatch[0].match(/<button[^>]*data-action="ig-app-toggle"[^>]*data-app-id="google-drive"[^>]*>/);
  assert.ok(toggleBtn,'Google Drive toggle switch rendered');
  assert.doesNotMatch(toggleBtn[0],/\bdisabled\b/);
  await f.MH.actions['ig-app-toggle']({dataset:{appId:'google-drive'}});
  const patches=JSON.parse(JSON.stringify(f.calls.filter(c=>c[0]==='PATCH')));
  assert.deepEqual(patches,[['PATCH','/api/library/skills/google-drive__52e1a32a',{enabled:false}]]);
  assert.equal(f.h.skillGroups().find(g=>g.id==='google-drive__52e1a32a').enabled,false);
  assert.equal(f.h.skillGroups().find(g=>g.id==='google-drive').enabled,true);
});
test('disabled live Google Drive skill alongside missing old version stays disabled and toggleable to enable',async()=>{
  const deadOld=group('google-drive',{
    name:'google-drive',originalName:'google-drive',displayName:'google-drive',
    available:false,enabled:false,
    sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件 · google-drive',path:'C:/Users/tester/.codex/plugins/cache/openai-curated/google-drive/0.1.28/skills/google-drive'}]
  });
  const liveNew=group('google-drive__52e1a32a',{
    name:'google-drive__52e1a32a',originalName:'google-drive',displayName:'google-drive',
    available:true,enabled:false,conflict:false,activeConflict:false,
    sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件 · google-drive',path:'C:/Users/tester/.codex/plugins/cache/openai-curated/google-drive/0.1.32/skills/google-drive'}]
  });
  const f=setup(snapshot([deadOld,liveNew]));
  await f.h.loadLibrary(true); f.calls.length=0;
  const gdriveApp=f.h.ECOSYSTEM_APPS.find(a=>a.id==='google-drive');
  const st=f.h.resolveAppState(gdriveApp);
  assert.equal(st.status,'disabled');
  assert.equal(st.enabled,false);
  assert.equal(st.conflict,false);
  assert.equal(st.available,true);
  const appsHtml=f.MH.views.integrations.render({id:'apps'});
  const rowMatch=appsHtml.match(/data-item-key="app:google-drive"[\s\S]*?<\/div><\/div>/);
  assert.ok(rowMatch,'Google Drive row rendered');
  assert.match(rowMatch[0],/已停用/);
  assert.doesNotMatch(rowMatch[0],/请按来源选择|来源缺失/);
  const toggleBtn=rowMatch[0].match(/<button[^>]*data-action="ig-app-toggle"[^>]*data-app-id="google-drive"[^>]*>/);
  assert.ok(toggleBtn,'Google Drive toggle switch rendered');
  assert.doesNotMatch(toggleBtn[0],/\bdisabled\b/);
  await f.MH.actions['ig-app-toggle']({dataset:{appId:'google-drive'}});
  const patches=JSON.parse(JSON.stringify(f.calls.filter(c=>c[0]==='PATCH')));
  assert.deepEqual(patches,[['PATCH','/api/library/skills/google-drive__52e1a32a',{enabled:true}]]);
  assert.equal(f.h.skillGroups().find(g=>g.id==='google-drive__52e1a32a').enabled,true);
  assert.equal(f.h.skillGroups().find(g=>g.id==='google-drive').enabled,false);
});
test('installedPlugins hides superseded dead plugin version when live version exists, keeps genuinely missing plugin, and patches only live skills',async()=>{
  const deadGdrive=group('google-drive',{
    name:'google-drive',originalName:'google-drive',
    available:false,enabled:true,
    sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件 · google-drive',path:'C:/Users/tester/.codex/plugins/cache/openai-curated/google-drive/0.1.28/skills/google-drive'}]
  });
  const liveGdrive=group('google-drive__52e1a32a',{
    name:'google-drive__52e1a32a',originalName:'google-drive',
    available:true,enabled:true,
    sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件 · google-drive',path:'C:/Users/tester/.codex/plugins/cache/openai-curated/google-drive/0.1.32/skills/google-drive'}]
  });
  const genuinelyMissing=group('slack-old',{
    name:'slack',originalName:'slack',
    available:false,enabled:false,
    sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件 · slack',path:'C:/Users/tester/.codex/plugins/cache/openai-curated/slack/0.1.0/skills/slack'}]
  });
  const mixedLive=group('office-live',{
    name:'gmail',originalName:'gmail',
    available:true,enabled:true,
    sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件 · office',path:'C:/Users/tester/.codex/plugins/cache/openai-curated/office/1.0.0/skills/gmail'}]
  });
  const mixedDead=group('office-dead',{
    name:'gdocs',originalName:'gdocs',
    available:false,enabled:true,
    sources:[{source:'codex-plugin',sourceLabel:'Codex 已安装插件 · office',path:'C:/Users/tester/.codex/plugins/cache/openai-curated/office/1.0.0/skills/gdocs'}]
  });
  const deadMcp=group('gh-dead',{name:'github',source:'codex',available:false,enabled:true,conflict:true});
  const liveMcp=group('gh-live',{name:'github',source:'mh',available:true,enabled:false,conflict:false,activeConflict:false});
  const f=setup(snapshot([deadGdrive,liveGdrive,genuinelyMissing,mixedLive,mixedDead],[deadMcp,liveMcp]));
  await f.h.loadLibrary(true); f.calls.length=0;

  const plugins=f.h.installedPlugins();
  const gdrivePkgs=plugins.filter(p=>p.name==='Google Drive');
  assert.equal(gdrivePkgs.length,1);
  assert.match(gdrivePkgs[0].id,/0\.1\.32$/);
  assert.equal(gdrivePkgs[0].available,true);
  assert.equal(gdrivePkgs[0].enabled,true);
  assert.equal(gdrivePkgs[0].conflict,false);

  const slackPkgs=plugins.filter(p=>p.name==='Slack');
  assert.equal(slackPkgs.length,1);
  assert.equal(slackPkgs[0].available,false);
  assert.equal(slackPkgs[0].status,'missing');
  assert.equal(slackPkgs[0].enabled,false);

  await f.MH.actions['ig-plugin-toggle']({dataset:{pluginId:slackPkgs[0].id}});
  assert.deepEqual(f.calls,[]);

  await f.MH.actions['ig-plugin-toggle']({dataset:{pluginId:gdrivePkgs[0].id}});
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.filter(c=>c[0]==='PATCH'))),[['PATCH','/api/library/skills/google-drive__52e1a32a',{enabled:false}]]);

  f.calls.length=0;
  const officePkg=plugins.find(p=>p.name==='office');
  assert.ok(officePkg);
  assert.equal(officePkg.available,true);
  await f.MH.actions['ig-plugin-toggle']({dataset:{pluginId:officePkg.id}});
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.filter(c=>c[0]==='PATCH'))),[['PATCH','/api/library/skills/office-live',{enabled:false}]]);
  f.calls.length=0;
  await f.MH.actions['ig-plugin-toggle']({dataset:{pluginId:officePkg.id}});
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.filter(c=>c[0]==='PATCH'))),[['PATCH','/api/library/skills/office-live',{enabled:true}]]);

  f.calls.length=0;
  const ghState=f.h.resolveAppState(f.h.ECOSYSTEM_APPS.find(a=>a.id==='github'));
  assert.equal(ghState.status,'disabled');
  assert.equal(ghState.matchedMcp.id,'gh-live');
  await f.MH.actions['ig-app-toggle']({dataset:{appId:'github'}});
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.filter(c=>c[0]==='PATCH'))),[['PATCH','/api/library/mcp/gh-live',{enabled:true}]]);
});
