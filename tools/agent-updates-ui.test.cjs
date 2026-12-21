'use strict';
// Actual frontend model/menu code; synthetic metadata only, no CLI/network/install.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=name=>fs.readFileSync(path.join(process.env.MH_AGENT_UPDATE_BASELINE || path.join(__dirname,'../v05/js'),name),'utf8');
const noop=()=>{},plain=value=>JSON.parse(JSON.stringify(value));
const connection=(command='C:/synthetic/codex.cmd')=>({id:'codex',command,found:true,enabled:true,versionText:'codex 1.0.0',auth:{status:'unknown'},protocol:'codex'});
const row=(extra={})=>({id:'codex',found:true,command:'C:/synthetic/codex.exe',installedCommand:'C:/synthetic/codex.exe',connectionCommand:'C:/synthetic/codex.cmd',matchesConnection:true,installed:'codex 1.1.0',latest:'1.2.0',installedVer:[1,1,0],updateAvailable:true,updateSupported:true,checkState:'available',error:null,...extra});
function fixture(get){
 const calls=[],events=[],listeners={};
 const MH={engineName:id=>id,emit:(event,value)=>{events.push([event,value]);for(const f of listeners[event]||[])f(value);},on:(event,fn)=>{(listeners[event]||(listeners[event]=[])).push(fn);return noop;},api:{get:async route=>{calls.push(route);return get(route);},post:()=>{throw Error('UNEXPECTED_INSTALL_OR_WRITE');},qs:()=>''}};
 vm.runInNewContext(source('model.js'),{window:{MH},document:{hidden:false,addEventListener:noop},localStorage:{getItem:()=>null},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,console});
 MH.model.connections=[connection()];return {M:MH.model,MH,calls,events};
}
test('automatic version reads share one in-flight request and are bounded between menu openings',async()=>{
 let release;const f=fixture(()=>new Promise(resolve=>release=resolve));
 const a=f.M.refreshCliVersions(),b=f.M.refreshCliVersions();assert.equal(a,b);await Promise.resolve();assert.equal(f.calls.length,1);
 release({rows:[row()]});await a;await f.M.refreshCliVersions();assert.equal(f.calls.length,1);
 assert.equal(f.M.cliVersions.status,'ready');assert.equal(f.M.agents()[0].version,'codex 1.1.0');
});
test('observed versions patch only the verified connection identity and retire native model caches',async()=>{
 const f=fixture(route=>route.includes('version-check')?{rows:[row()]}:{models:[{id:'synthetic'}],catalogScope:'engine'});
 await f.M.loadModels('codex');assert.ok(f.M.modelCatalog('codex'));
 const original=plain(f.M.connection('codex'));await f.M.refreshCliVersions();
 assert.equal(f.M.connection('codex').versionText,'codex 1.1.0');assert.equal(f.M.connection('codex').command,original.command);assert.equal(f.M.connection('codex').enabled,original.enabled);assert.deepEqual(plain(f.M.connection('codex').auth),original.auth);
 assert.equal(f.M.modelCatalog('codex'),null);assert.ok(f.events.some(([event])=>event==='connections'));
});
test('another configured installation cannot borrow scanned versions or update badges',async()=>{
 const f=fixture(()=>({rows:[row({connectionCommand:'C:/different/codex.cmd'})]}));await f.M.refreshCliVersions();
 assert.equal(f.M.agents()[0].version,'codex 1.0.0');assert.equal(f.M.agents()[0].versionInfo,null);
 assert.equal(f.M.cliVersionOf('codex'),null);
});
test('check failure preserves the last catalog and explicit retry alone bypasses throttle',async()=>{
 let fail=false;const f=fixture(()=>{if(fail)throw Error('synthetic offline');return {rows:[row()]};});
 await f.M.refreshCliVersions();const rows=f.M.cliVersions.rows;fail=true;await assert.rejects(f.M.refreshCliVersions(true),/offline/);
 assert.equal(f.M.cliVersions.rows,rows);assert.equal(f.M.cliVersions.status,'error');await f.M.refreshCliVersions();assert.equal(f.calls.length,2);
});
test('malformed metadata cannot overwrite the last usable catalog',async()=>{
 let bad=false;const f=fixture(()=>({rows:bad?[null]:[row()]}));await f.M.refreshCliVersions();const rows=f.M.cliVersions.rows;bad=true;
 await assert.rejects(f.M.refreshCliVersions(true),/格式不完整/);assert.equal(f.M.cliVersions.rows,rows);assert.equal(f.M.agents()[0].version,'codex 1.1.0');
});
function menuFixture(){
 const navigations=[],updates=[],opens=[],A={'st-cli-update':node=>updates.push(node.dataset.id)},anchor={isConnected:true};
 const agents=[{id:'codex',name:'Codex',state:'ok',version:'codex 1.0.0',versionInfo:row()},{id:'pi',name:'Pi',state:'ok',version:'1.4.0',versionInfo:null},{id:'dsh',name:'DSH',state:'ok',version:'0.2.1',versionInfo:row({id:'dsh',updateSupported:false})}];
 const M={agents:()=>agents,cliVersions:{status:'ready'},cliUpdateStates:{},tasks:[],sessions:[],refreshCliVersions:async()=>[],};
 const MH={tile:()=>'<svg></svg>',icon:name=>'<svg data-icon="'+name+'"></svg>',go:route=>navigations.push(route),toast:noop,on:noop,menu:{open:(a,o)=>{opens.push(o);if(o.onOpen)o.onOpen({isConnected:true});},isOpen:()=>false,anchor:()=>anchor}};
 const script=source('shell.js'),a=script.indexOf('  let agentsMenuState = null;'),b=script.indexOf('  /* ================= 订阅',a);
 vm.runInNewContext(script.slice(a,b),{M,MH,A,esc:String,document:{activeElement:null},console});A['agents-menu'](anchor);
 return {A,M,MH,agents,get options(){return opens[opens.length-1];},navigations,updates};
}
test('download is a focusable sibling menuitem and never navigates the main row',()=>{
 const f=menuFixture(),item=f.options.items.find(item=>item.id==='codex');assert.match(item.html,/<\/div><button class="menu-item agent-menu-update"/);assert.match(item.html,/role="menuitem"[^>]*data-agent-update="codex" aria-label="更新 Codex"/);
 assert.equal(f.options.onSelect(item,{dataset:{agentUpdate:'codex'}}),false);assert.deepEqual(f.updates,['codex']);assert.deepEqual(f.navigations,[]);
 f.options.onSelect(item,{dataset:{}});assert.deepEqual(f.navigations,['#/settings/agents/codex']);
});
test('Pi and unsupported native channels never acquire a fabricated download action',()=>{
 const f=menuFixture();assert.doesNotMatch(f.options.items.find(item=>item.id==='pi').html,/data-agent-update/);assert.doesNotMatch(f.options.items.find(item=>item.id==='dsh').html,/data-agent-update/);
});
test('per-agent running tasks block only that download and unknown checks never say latest',()=>{
 const f=menuFixture();f.M.tasks=[{status:'running',input:{engine:'codex'}}];
 f.A['agents-menu']({isConnected:true});let item=f.options.items.find(item=>item.id==='codex');
 assert.match(item.html,/data-agent-update="codex"[^>]*disabled aria-disabled="true"/);f.options.onSelect(item,{dataset:{agentUpdate:'codex'}});assert.deepEqual(f.updates,[]);
 f.agents[0].versionInfo=row({error:'synthetic unavailable',updateAvailable:false,checkState:'unknown'});f.A['agents-menu']({isConnected:true});item=f.options.items.find(item=>item.id==='codex');
 assert.doesNotMatch(item.html,/已最新|data-agent-update/);assert.match(item.html,/检查失败/);
});
test('menu metadata refresh preserves the download action identity for the next Enter',()=>{
 const core=source('core.js'),a=core.indexOf('    function update(items, options)'),b=core.indexOf('    const api = { open,',a),c=core.indexOf('    function choose(el,'),d=core.indexOf('    function clearSubTimers(',c);
 assert.ok(a>=0&&b>a&&c>=0&&d>c,'extract current root menu update and choose functions');
 // This fixture exercises the root download action only; no child menu is open.
 const rows=[],selected=[],anchor={setAttribute:noop},root={contains:node=>rows.includes(node),scrollTop:31};
 const env={document:{activeElement:null},st:{anchor,el:root,items:[{id:'codex'}],active:1,opts:{focus:true,onSelect:(item,node)=>{selected.push(node.dataset.menuKey);return false;}},list:{scrollTop:17}},selectable:()=>rows,markActive:noop,position:noop,close:noop,closeSubmenu:noop,sub:null};
 const paint=()=>{rows.splice(0,rows.length,...['codex:primary','codex:update'].map(menuKey=>{const node={dataset:{mi:'0',menuKey},closest:()=>node,focus(){env.document.activeElement=node;}};return node;}));};
 paint();env.document.activeElement=rows[1];env.render=()=>{paint();env.st.active=0;};
 vm.runInNewContext(core.slice(c,d)+core.slice(a,b)+'\nthis.update=update;this.choose=choose;',env);
 env.update([{id:'codex'}],{expectedElement:root,expectedAnchor:anchor});
 assert.equal(env.st.active,1);assert.equal(env.st.el.scrollTop,31);assert.equal(env.document.activeElement.dataset.menuKey,'codex:update');env.choose();assert.deepEqual(selected,['codex:update']);
});
test('Enter follows an explicitly focused action and never falls through a disabled action',()=>{
 const core=source('core.js'),a=core.indexOf('    function onKey(e)'),b=core.indexOf('    function onDocDown(e)',a),c=core.indexOf('    function choose(el,'),d=core.indexOf('    function clearSubTimers(',c);
 assert.ok(a>=0&&b>a&&c>=0&&d>c,'extract current root menu key handler and choose functions');
 // No submenu participates in focus/disabled handling for sibling download actions.
 const chosen=[],primary={dataset:{mi:'0',menuKey:'codex:primary'},getAttribute:()=>null},download={dataset:{mi:'0',menuKey:'codex:update'},getAttribute:()=>null};
 download.closest=()=>download;primary.closest=()=>primary;
 const env={st:{active:0,el:{contains:node=>node===primary||node===download},opts:{onSelect:(item,node)=>{chosen.push(node.dataset.menuKey);return false;}},items:[{id:'codex'}]},sub:null,selectable:()=>[primary,download],close:noop,setActive:noop};
 vm.runInNewContext(core.slice(c,d)+core.slice(a,b)+'\nthis.key=onKey;',env);
 env.key({key:'Enter',target:download,preventDefault:noop});assert.deepEqual(chosen,['codex:update']);
 download.getAttribute=()=> 'true';env.key({key:'Enter',target:download,preventDefault:noop});assert.deepEqual(chosen,['codex:update']);
 env.key({key:'Enter',target:{closest:()=>null},preventDefault:noop});assert.deepEqual(chosen,['codex:update','codex:primary']);
});
function settingsFixture(){
 const versions=[row(),row({id:'grok',installed:'grok 2.0.0',latest:'2.1.0',connectionCommand:'C:/synthetic/grok.cmd',checkState:'stable_reference_available',channelVerified:false})], calls=[], confirmations=[], toasts=[];
 const M={settings:{},connections:[connection(),{...connection('C:/synthetic/grok.cmd'),id:'grok'}],harnessesLoaded:true,harnesses:[{id:'codex',found:true,versionText:'codex 0.9.0'},{id:'grok',found:true,versionText:'grok 0.9.0'}],tasks:[],sessions:[],cliVersions:{status:'ready',rows:versions},cliUpdateStates:{},connection(id){return this.connections.find(c=>c.id===id);},cliVersionOf(id){return versions.find(r=>r.id===id)||null;},agents(){return this.connections.map(c=>({id:c.id,versionInfo:this.cliVersionOf(c.id)}));},modelSources:[]};
 const MH={model:M,actions:{},views:{},esc:String,on:noop,emit:noop,refreshShell:noop,toast:message=>toasts.push(message),icon:()=>'',tile:()=>'',engineName:id=>id,clockTime:()=> '12:00',sym:()=>'',api:{post:async(route,body)=>{calls.push([route,body]);return MH.result;},get:async()=>({})},modal:noop};
 const context=vm.createContext({window:{MH},console,setTimeout:()=>0,clearTimeout:noop,requestAnimationFrame:()=>0,cancelAnimationFrame:noop,document:{documentElement:{dataset:{}}}});
 vm.runInContext(source('view-settings.js').replace(/\}\)\(\);\s*$/,'window.helpers={SECT,agentVersionCard,agentInfo,cliStatus,runUpdate};})();'),context);
 MH.stKit.confirm=spec=>confirmations.push(spec);
 return {M,MH,h:context.window.helpers,versions,calls,confirmations,toasts};
}
const groupHtml=groups=>groups.map(g=>g.html).join('');
test('Agent settings owns version checks; environment has system diagnostics only',()=>{
 const f=settingsFixture(),html=groupHtml(f.h.SECT.agents.groups());
 assert.match(html,/data-action="st-ver-check"/);assert.match(html,/data-agent-version="codex"/);assert.match(html,/data-agent-version="grok"/);
 assert.match(html,/1.1.0/);assert.doesNotMatch(html,/0.9.0/);assert.equal((html.match(/data-id="codex"[^>]*data-k="up-codex"/g)||[]).length,1);
 assert.match(html,/data-action="st-cli-update"/);
 const env=groupHtml(f.h.SECT.environment.groups());assert.match(env,/运行环境/);assert.doesNotMatch(env,/st-ver-check|st-cli-update|命令行工具|data-agent-version/);
 assert.equal(f.MH.settingsSections.find(s=>s.id==='agents').badge(),'有更新');assert.equal(f.MH.settingsSections.find(s=>s.id==='environment').badge,undefined);
 const detail=f.h.agentVersionCard('grok').html;assert.match(detail,/data-agent-version="grok"/);assert.doesNotMatch(detail,/data-agent-version="codex"/);assert.match(detail,/稳定版参考/);assert.doesNotMatch(detail,/已是最新/);
});
test('mismatched source is pending consistently in Agent overview and detail',()=>{
 const f=settingsFixture();f.M.cliVersionOf=()=>null;f.M.agents=()=>[];
 const html=groupHtml(f.h.SECT.agents.groups());assert.doesNotMatch(html,/st-cli-update|可更新到|稳定版参考/);assert.match(html,/更新来源待确认/);
 assert.match(f.h.agentVersionCard('codex').html,/更新来源待确认/);assert.equal(f.MH.settingsSections.find(s=>s.id==='agents').badge(),'');
});
test('cleanup retry is explicit, remains available under held update lock, and never claims updated',async()=>{
 const f=settingsFixture();Object.assign(f.versions[0],{needsCleanup:true,updating:true,latest:null,updateSupported:false});
 const html=f.h.cliStatus(f.versions[0]);assert.match(html,/清理未确认/);assert.match(html,/重试清理/);assert.doesNotMatch(html,/disabled/);
 f.M.tasks=[{status:'queued',input:{engine:'codex'}}];f.MH.actions['st-cli-update']({dataset:{id:'codex'}});assert.equal(f.confirmations.length,1);assert.equal(f.confirmations[0].ok,'重试清理');
 f.MH.result={ok:false,verified:false,cleanupOnly:true,needsCleanup:false,retryUpdateRequired:true};f.confirmations[0].onOk();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.calls.length,1);assert.deepEqual(plain(f.calls[0][1]),{id:'codex',cleanupOnly:true});assert.equal(f.M.cliUpdateStates.codex.ok,false);assert.equal(f.M.cliUpdateStates.codex.cleaned,true);assert.match(f.toasts.join(' '),/清理完成，可重新更新/);assert.doesNotMatch(f.toasts.join(' '),/已更新/);
});
test('menu cleanup retry survives task lease and stable references do not claim channel latest',()=>{
 const f=menuFixture();f.agents[0].versionInfo=row({needsCleanup:true,updating:true,latest:null,updateSupported:false});f.M.tasks=[{status:'queued',input:{engine:'codex'}}];f.A['agents-menu']({isConnected:true});
 let html=f.options.items.find(i=>i.id==='codex').html;assert.match(html,/aria-label="重试清理 Codex"/);assert.doesNotMatch(html,/disabled/);assert.match(html,/清理未确认/);
 f.M.cliUpdateStates.codex={needsCleanup:true};f.options.onSelect(f.options.items.find(i=>i.id==='codex'),{dataset:{agentUpdate:'codex'}});assert.deepEqual(f.updates,['codex']);
 f.agents[0].versionInfo=row({checkState:'stable_reference_current',updateAvailable:false,channelVerified:false});f.M.cliUpdateStates={};f.A['agents-menu']({isConnected:true});html=f.options.items.find(i=>i.id==='codex').html;assert.match(html,/已达到稳定版参考/);assert.doesNotMatch(html,/已最新/);
});

test('available versions use a thin-line transition without a redundant new-version label',()=>{
 const f=menuFixture();f.agents[0].version='grok 1.0.44 (5b807183dd79)';f.agents[0].versionInfo=row({latest:'1.0.70',channelVerified:false,checkState:'stable_reference_available'});f.A['agents-menu']({isConnected:true});
 let html=f.options.items.find(i=>i.id==='codex').html;
 assert.match(html,/<span class="agent-version-from">1.0.44<\/span><span class="agent-version-arrow" aria-hidden="true"><\/span><span class="agent-version-to">1.0.70<\/span>/);
 assert.match(html,/aria-label="当前版本 1.0.44，稳定版参考 1.0.70"/);assert.match(html,/title="稳定版参考；当前安装渠道尚未完全确认"/);assert.match(html,/data-agent-update="codex"/);
 assert.doesNotMatch(html,/agent-update-tag|有新版本|有新版|5b807183dd79|grok 1.0.44/);
 f.agents[0].version='codex-cli 0.164.0-alpha.11';f.agents[0].versionInfo=row({installedVer:[0,164,0],latest:'0.165.0',channelVerified:true});f.A['agents-menu']({isConnected:true});html=f.options.items.find(i=>i.id==='codex').html;
 assert.match(html,/<span class="agent-version-from">0.164.0-alpha.11<\/span>/);assert.match(html,/aria-label="当前版本 0.164.0-alpha.11，目标版本 0.165.0"/);
 const css=fs.readFileSync(path.join(__dirname,'../v05/css/shell.css'),'utf8');assert.match(css,/\.agent-version-arrow\s*\{[^}]*height: 1px;[^}]*flex: 0 0 24px/);assert.match(css,/\.agent-menu-update\s*\{[^}]*flex: 0 0 32px/);
});

test('DSH release candidates are RC references in settings and never enable an installer',()=>{
 const f=settingsFixture();
 const r=row({id:'dsh',installed:'0.2.1-rc.3',latest:'0.2.1-rc.5',versionChannel:'rc-reference',channelVerified:false,checkState:'channel_reference_available',updateSupported:false,updateReason:'请通过 DSH 桌面应用更新'});
 let html=f.h.cliStatus(r);assert.match(html,/RC 版参考 0.2.1-rc.5/);assert.doesNotMatch(html,/稳定版|已是最新|data-action="st-cli-update"/);
 html=f.h.cliStatus({...r,updateAvailable:false,checkState:'channel_reference_current'});assert.match(html,/已达到RC 版参考/);assert.doesNotMatch(html,/稳定版|已是最新/);
});

test('DSH RC menu uses its release channel for version arrows and current-reference state',()=>{
 const f=menuFixture(),a=f.agents.find(x=>x.id==='dsh');a.version='0.2.1-rc.3';a.versionInfo=row({id:'dsh',installed:'0.2.1-rc.3',latest:'0.2.1-rc.5',versionChannel:'rc-reference',channelVerified:false,checkState:'channel_reference_available',updateSupported:false});
 f.A['agents-menu']({isConnected:true});let html=f.options.items.find(x=>x.id==='dsh').html;
 assert.match(html,/RC 版参考 0.2.1-rc.5/);assert.doesNotMatch(html,/稳定版|data-agent-update|已最新/);
 a.versionInfo={...a.versionInfo,updateAvailable:false,checkState:'channel_reference_current'};f.A['agents-menu']({isConnected:true});html=f.options.items.find(x=>x.id==='dsh').html;
 assert.match(html,/已达到RC 版参考/);assert.doesNotMatch(html,/稳定版|已最新/);
});

test('unsupported release lookup is distinct from a failed network query',()=>{
 const f=menuFixture();f.agents[0].versionInfo=row({latest:null,updateAvailable:false,updateSupported:false,checkState:'unsupported',checkErrorCode:'LATEST_SOURCE_UNSUPPORTED',error:null,updateReason:'当前安装渠道不支持检查'});f.A['agents-menu']({isConnected:true});
 const html=f.options.items.find(x=>x.id==='codex').html;assert.match(html,/当前安装渠道不支持检查/);assert.doesNotMatch(html,/检查失败|已最新|data-agent-update/);
 const s=settingsFixture();assert.match(s.h.cliStatus(f.agents[0].versionInfo),/不支持检查更新/);
});

test('missing installable agent renders install action and command, confirms before POST, and surfaces install logs on failure',async()=>{
 const f=settingsFixture();
 f.M.harnesses=[
  {id:'codex',name:'Codex',provider:'OpenAI',protocol:'codex',found:false,installable:true,installing:false,installCmd:'npm install -g @openai/codex'},
  {id:'dsh',name:'DSH',provider:'DeepSeek',protocol:'acp',found:false,installable:false,installing:false,installCmd:null}
 ];
 f.M.connections=[{id:'codex',found:false,enabled:true,protocol:'codex'},{id:'dsh',found:false,enabled:true,protocol:'acp'}];
 f.M.cliVersionOf=()=>null;
 const refreshed=[];
 f.M.refreshConnections=async(force)=>{refreshed.push(['conn',!!force]);};
 f.M.refreshHarnesses=async(force)=>{refreshed.push(['har',!!force]);};
 const listHtml=groupHtml(f.h.SECT.agents.groups());
 assert.match(listHtml,/未安装 · 可安装/);
 const codexHtml=groupHtml(f.h.SECT.agents.groups('codex'));
 assert.match(codexHtml,/data-action="st-agent-install"[^>]*data-id="codex"/);
 assert.match(codexHtml,/npm install -g @openai\/codex/);
 const dshHtml=groupHtml(f.h.SECT.agents.groups('dsh'));
 assert.doesNotMatch(dshHtml,/data-action="st-agent-install"/);
 assert.match(dshHtml,/不支持在彗心内一键安装/);

 f.MH.actions['st-agent-install']({dataset:{id:'codex'}});
 assert.equal(f.confirmations.length,1);
 assert.equal(f.confirmations[0].ok,'开始安装');
 assert.match(f.confirmations[0].body,/npm install -g @openai\/codex/);
 assert.equal(f.calls.length,0);

 f.MH.result={id:'codex',found:false,ok:false,exitCode:1,log:'npm ERR! network'};
 f.confirmations[0].onOk();
 await new Promise(resolve=>setImmediate(resolve));
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(plain(f.calls),[['/api/harnesses/codex/install',{}]]);
 assert.deepEqual(refreshed,[['conn',true],['har',true]]);
 const failedHtml=groupHtml(f.h.SECT.agents.groups('codex'));
 assert.match(failedHtml,/上次安装未完成/);
 assert.match(failedHtml,/data-action="st-agent-install-log"[^>]*data-id="codex"/);
 assert.match(f.toasts.join(' '),/安装未成功/);
});

test('rail update badge is flex-centered and app update toast is single, top-aligned, fast, and dismisses on outside click',async()=>{
 const shellJs=source('shell.js');
 assert.match(shellJs,/a\.versionInfo\.updateAvailable\s*&&\s*a\.versionInfo\.updateSupported\s*===\s*true/, 'rail badge must only count updates that MH can actually apply');
 const mf=menuFixture();
 mf.agents[0].versionInfo=row({installed:'0.171.0-alpha.13.2',latest:'0.173.0',updateAvailable:true,updateSupported:false,updateReason:'当前为预发布渠道，请使用原安装渠道更新'});
 mf.A['agents-menu']({isConnected:true});
 const codexRow=mf.options.items.find(i=>i.id==='codex').html;
 assert.match(codexRow,/原渠道更新/);
 assert.doesNotMatch(codexRow,/data-agent-update/);
 const shellCss=fs.readFileSync(path.join(__dirname,'../v05/css/shell.css'),'utf8');
 assert.match(shellCss,/\.rail-agent-update-badge\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*line-height:\s*1;/);
 const compCss=fs.readFileSync(path.join(__dirname,'../v05/css/components.css'),'utf8');
 assert.match(compCss,/\.toast-region\.is-top\s*\{[^}]*top:\s*calc\(var\(--chrome-h,\s*44px\)\s*\+\s*10px\);[^}]*bottom:\s*auto;/);

 // Verify MH.toast top placement, key deduplication, and outside-click dismissal.
 const core=source('core.js'),a=core.indexOf('  /* ================= 通知 ================= */'),b=core.indexOf('  /* =================',a+20);
 assert.ok(a>=0&&b>a,'extract MH.toast');
 const regions={},docListeners={pointerdown:[],keydown:[]};
 const makeNode=(tag)=>{
  const el={tag,className:'',dataset:{},children:[],listeners:{},attrs:{},
   classList:{items:new Set(),add(c){this.items.add(c);},contains(c){return this.items.has(c);}},
   setAttribute(k,v){this.attrs[k]=v;},
   addEventListener(k,fn){(this.listeners[k]||(this.listeners[k]=[])).push(fn);},
   appendChild(c){c._parent=this;this.children.push(c);return c;},
   remove(){if(this._parent)this._parent.children=this._parent.children.filter(x=>x!==this);},
   contains(target){return target===this;},
   querySelector:()=>null,
   get firstElementChild(){return this.children[0]||null;}
  };
  return el;
 };
 const body={appendChild(r){regions[r.className]=r;return r;}};
 const document={body,createElement:makeNode,
  addEventListener(k,fn){(docListeners[k]||(docListeners[k]=[])).push(fn);},
  removeEventListener(k,fn){docListeners[k]=(docListeners[k]||[]).filter(x=>x!==fn);}
 };
 const MH={icon:()=>'',$(sel){return sel==='.toast-region.is-top'?regions['toast-region is-top']||null:regions['toast-region']||null;}};
 const timers=[];
 vm.runInNewContext(core.slice(a,b),{MH,esc:String,document,setTimeout:(fn,ms)=>{const id=timers.length+1;timers.push({id,fn,ms});return id;},clearTimeout:noop});
 MH.toast('检测到 MH 有更新',{key:'mh-app-update',position:'top',duration:2400,dismissOnOutsideClick:true});
 MH.toast('检测到 MH 有更新',{key:'mh-app-update',position:'top',duration:2400,dismissOnOutsideClick:true});
 const topRegion=regions['toast-region is-top'];
 assert.ok(topRegion,'top toast region created');
 assert.equal(topRegion.children.length,1,'same key deduplicates instead of stacking');
 assert.equal(docListeners.pointerdown.length,1);
 docListeners.pointerdown[0]({target:{}});
 assert.equal(topRegion.children[0].classList.contains('is-leaving'),true,'outside click dismisses toast immediately');
 assert.equal(docListeners.pointerdown.length,0,'outside click listener cleaned up');

 // Verify model.js fires the app update toast only once across multiple rapid file-save fingerprints.
 const toasts=[];
 const f=fixture(route=>route==='/api/app/update-status'?f._status:{rows:[]});
 f.MH.toast=(msg,opts)=>toasts.push({msg,opts});
 f._status={supported:true,canRestart:true,available:true,fingerprint:'fp-1',changedCount:1};
 await f.M.checkAppUpdate();
 f._status={supported:true,canRestart:true,available:true,fingerprint:'fp-2',changedCount:2};
 await f.M.checkAppUpdate();
 f._status={supported:true,canRestart:true,available:true,fingerprint:'fp-3',changedCount:3};
 await f.M.checkAppUpdate();
 assert.equal(toasts.length,1,'only one update toast even when multiple files change');
 assert.equal(toasts[0].opts.position,'top');
 assert.equal(toasts[0].opts.dismissOnOutsideClick,true);
 assert.equal(toasts[0].opts.key,'mh-app-update');
 assert.ok(toasts[0].opts.duration<=2500);
});

test('install exit code 0 without detected CLI shows re-detect guidance and silent boot available still toasts once on next update event',async()=>{
 // 1. Exit code 0 with found:false hits the "安装命令已完成，但未检测到命令行工具" branch (not "安装未成功（退出码 0）")
 const f1=settingsFixture();
 f1.M.harnesses=[{id:'codex',name:'Codex',provider:'OpenAI',protocol:'codex',found:false,installable:true,installing:false,installCmd:'npm install -g @openai/codex'}];
 f1.M.connections=[{id:'codex',found:false,enabled:true,protocol:'codex'}];
 f1.M.cliVersionOf=()=>null;
 f1.M.refreshConnections=async()=>{};
 f1.M.refreshHarnesses=async()=>{};
 f1.MH.result={id:'codex',ok:false,commandOk:true,found:false,exitCode:0,log:'added 1 package'};
 f1.MH.actions['st-agent-install']({dataset:{id:'codex'}});
 f1.confirmations[0].onOk();
 await new Promise(resolve=>setImmediate(resolve));
 await new Promise(resolve=>setImmediate(resolve));
 assert.match(f1.toasts.join(' '),/安装命令已完成，但未检测到命令行工具/);
 assert.doesNotMatch(f1.toasts.join(' '),/安装未成功（退出码 0）/);

 // 2. Reopening app when /api/health silently sets available:true still shows 1 top toast on subsequent update event (and doesn't spam on further saves)
 const toasts=[];
 const f2=fixture(route=>{
  if(route==='/api/health')return {noModelCalls:true,appUpdate:{supported:true,canRestart:true,available:true,fingerprint:'fp-boot',changedCount:1}};
  if(route.startsWith('/api/state'))return {settings:{},sessions:[],tasks:[],projects:[],prompts:[],workflows:[],connections:{}};
  if(route==='/api/app/update-status')return f2._status;
  return {rows:[]};
 });
 f2.MH.toast=(msg,opts)=>toasts.push({msg,opts});
 await f2.M.boot();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f2.M.appUpdate.available,true);
 assert.equal(toasts.length,0,'silent health boot must not fire toast prematurely');
 // Subsequent update event (even with same or changed fingerprint) fires exactly 1 top toast!
 f2._status={supported:true,canRestart:true,available:true,fingerprint:'fp-boot-2',changedCount:2};
 await f2.M.checkAppUpdate();
 assert.equal(toasts.length,1,'must notify once after silent boot available=true');
 assert.equal(toasts[0].opts.position,'top');
 // Another file change does not spam a 2nd toast
 f2._status={supported:true,canRestart:true,available:true,fingerprint:'fp-boot-3',changedCount:3};
 await f2.M.checkAppUpdate();
 assert.equal(toasts.length,1,'must stay deduplicated to 1 toast');
});
