'use strict';
// Unit contracts only. API objects are deliberate stubs, not engine adapters or real integration evidence.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..'),read=file=>fs.readFileSync(path.join(root,'v05/js',file),'utf8'),noop=()=>{};
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function fixture(platform){
 const records=[],calls=[];let menu,modal,confirm;
 const MH={state:{route:{name:'home',params:{}},projOpen:{}},actions:{},views:{},esc,icon:()=>'',tile:()=>'',ago:()=>'',kbd:()=>'',basename:s=>String(s||'').split(/[\\/]/).pop(),engineName:String,save:noop,go:noop,toast:noop,emit:noop,on:noop,
  menu:{open:(anchor,options)=>{menu={anchor,...options};},anchor:()=>null,isOpen:()=>false},modal:options=>{modal=options;},confirm:options=>{confirm=options;},
  api:{qs:values=>{const q=new URLSearchParams(Object.entries(values).filter(([,value])=>value!=null));return q.size?'?'+q:'';},
   get:async route=>{calls.push(['GET',route]);if(route==='/api/settings')return{};if(route.startsWith('/api/projects'))return{projects:records.map(p=>({...p}))};throw Error('Unexpected unit GET '+route);},
   post:async(route,body)=>{calls.push(['POST',route,body]);if(route!=='/api/projects')throw Error('Unexpected unit POST '+route);const p={id:'p'+(records.length+1),...body};records.push(p);return p;},
   patch:async(route,body)=>{calls.push(['PATCH',route,body]);const p=records.find(x=>route.endsWith('/'+x.id));Object.assign(p,body);return{...p};}}};
 const env={window:{MH},document:{hidden:false,addEventListener:noop},localStorage:{getItem:()=>null},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,URLSearchParams,console};
 vm.runInNewContext(read('model.js'),env);const M=MH.model,s=read('shell.js');
 const first=s.indexOf('  const ROW_LIMIT = 6;'),end=s.indexOf('  function sidebarSettings()',first),render={MH,M,esc,Set,Map,console};
 vm.runInNewContext(s.slice(first,end)+'\nthis.projects=projectsHtml;',render);
 const actionStart=s.indexOf('  function projectMenu('),actionEnd=s.indexOf("  A['session-menu']",actionStart);
 vm.runInNewContext(s.slice(actionStart,actionEnd),{MH,M,A:MH.actions,esc,console,window:{mhDesktop:{platform}}});
 M.ready=true;M.settings={};M.nativeSessionGroupsLoaded=true;M.nativeSessionGroups=[{key:'np_native',project:'D:/native/work',title:'work',count:1,updatedAt:'2026-10-26T00:00:00Z'}];
 return{MH,M,records,calls,render,get menu(){return menu;},get modal(){return modal;},get confirm(){return confirm;}};
}
const open=f=>{const g=f.M.sidebarProjectGroups()[0];f.MH.actions['project-menu']({dataset:{key:g.key}},{preventDefault:noop,stopPropagation:noop});return f.menu;};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('opening native folder menu exposes six real actions plus existing utilities without a metadata write',()=>{
 const f=fixture(),menu=open(f);assert.deepEqual(Array.from(menu.items.slice(0,6),x=>x.id),['pin-project','rename','section','reveal','archive-chats','remove']);assert.equal(menu.items.filter(x=>x.id==='archive').length,0);assert.ok(menu.items.some(x=>x.id==='new'));assert.ok(menu.items.some(x=>x.id==='default'));assert.equal(f.calls.length,0);
});
test('pin/section/name share per-path persistence without duplicate registration or overwriting the display name',async()=>{
 const f=fixture();await Promise.all([f.M.saveSidebarProjectName('D:/native/work','My display name'),f.M.updateSidebarProject('d:\\native\\work\\',{pinned:true}),f.M.updateSidebarProject('D:/native/work',{section:'  开发  '})]);assert.equal(f.records.length,1);assert.equal(f.records[0].label,'My display name');assert.equal(f.records[0].pinned,true);assert.equal(f.records[0].section,'开发');assert.equal(f.calls.filter(c=>c[0]==='POST').length,1);
});
test('section labels are bounded, null moves to default, and invalid values perform no write',async()=>{
 const f=fixture();await assert.rejects(f.M.updateSidebarProject('D:/native/work',{section:' '}),/分区/);await assert.rejects(f.M.updateSidebarProject('D:/native/work',{section:'x'.repeat(81)}),/分区/);assert.equal(f.calls.length,0);await f.M.updateSidebarProject('D:/native/work',{section:'A'});await f.M.updateSidebarProject('D:/native/work',{section:null});assert.equal(f.records[0].section,null);
});
test('default section comes first and project pin only reorders within the same section',()=>{
 const f=fixture();f.M.nativeSessionGroups=[];f.M.projects=[{id:'a',path:'D:/a',label:'a',section:'Z',pinned:true},{id:'b',path:'D:/b',label:'b',section:null,pinned:false},{id:'c',path:'D:/c',label:'c',section:'A',pinned:false},{id:'d',path:'D:/d',label:'d',section:'A',pinned:true}];assert.deepEqual(Array.from(f.M.sidebarProjectGroups(),g=>g.label),['b','d','c','a']);assert.equal(f.M.sessions.length,0);
});
test('section and project title markup escape untrusted display strings',()=>{
 const f=fixture();f.M.nativeSessionGroups=[];f.M.projects=[{id:'a',path:'D:/a',label:'<img src=x>',section:'<svg onload=x>',pinned:true}];const html=f.render.projects(null);assert.match(html,/&lt;svg onload=x&gt;/);assert.match(html,/&lt;img src=x&gt;/);assert.doesNotMatch(html,/<svg onload=x>|<img src=x>/);
});
test('remove confirmation requires an explicit action and targets trash rather than legacy archive',async()=>{
 const f=fixture();open(f).onSelect({id:'remove'});assert.equal(f.calls.length,0);assert.match(f.confirm.desc,/回收站/);let trashed=null;f.M.trashProject=async id=>{trashed=id;return{project:{id}};};f.MH.renderSidebar=noop;f.confirm.onOk();await tick();assert.equal(trashed,'p1');assert.equal(f.calls.filter(c=>c[0]==='PATCH').length,0);
});
test('reveal does not announce success without launchObserved, and keeps exact project identity',async()=>{
 const f=fixture(),messages=[];f.MH.toast=text=>messages.push(text);let revealed=null;f.M.revealProject=async id=>{revealed=id;return{launchObserved:false};};open(f).onSelect({id:'reveal'});await tick();assert.equal(revealed,'p1');assert.deepEqual(messages,['资源管理器启动未确认']);messages.length=0;f.M.revealProject=async()=>({launchObserved:true,windowObserved:false});open(f).onSelect({id:'reveal'});await tick();assert.deepEqual(messages,['已请求资源管理器打开']);
});
test('macOS sidebar requests Finder and waits for a confirmed launch',async()=>{
 const f=fixture('darwin'),messages=[];f.MH.toast=text=>messages.push(text);
 f.M.nativeSessionGroups[0].project='/Users/example/Work';
 const menu=open(f);
 assert.equal(menu.items.find(it=>it.id==='reveal').title,'在 Finder 中打开');
 f.M.revealProject=async()=>({launchObserved:false});
 menu.onSelect({id:'reveal'});await tick();assert.deepEqual(messages,['Finder 启动未确认']);
 f.M.revealProject=async()=>({launchObserved:true,windowObserved:false});
 open(f).onSelect({id:'reveal'});await tick();assert.deepEqual(messages,['Finder 启动未确认','已请求 Finder 打开']);
});
test('macOS suggests a POSIX project path and opens the desktop folder picker for integrations', async () => {
  const f = fixture('darwin'), window = { MH: f.MH, mhDesktop: { platform: 'darwin' } };
  const shell = read('shell.js'), create = shell.indexOf("  A['new-project'] = function ()");
  vm.runInNewContext(shell.slice(create, shell.indexOf('  let agentsMenuState', create)), { window, MH: f.MH, A: f.MH.actions });
  f.MH.actions['new-project']();
  assert.match(f.modal.body, /placeholder="\/Users\/me\/Projects\/my-app"/);
  const integrations = read('view-integrations.js'), browse = integrations.indexOf('  async function browseFolderPath(');
  const ctx = { window, MH: f.MH, igApi: () => ({ browseFolder: () => assert.fail('Unexpected Windows folder picker') }) };
  vm.runInNewContext(integrations.slice(browse, integrations.indexOf('  async function browseFilePath(', browse)), ctx);
  f.M.browseFolder = async ({ title }) => { assert.equal(title, '选择项目'); return { path: '/Users/me/Example Folder' }; };
  assert.equal(await ctx.browseFolderPath('选择项目'), '/Users/me/Example Folder');
  f.M.browseFolder = async () => ({ canceled: true });
  assert.equal(await ctx.browseFolderPath(), null);
});
test('archive chats is distinct from project removal and active rejection remains visible',async()=>{
 const f=fixture(),messages=[];f.MH.toast=text=>messages.push(text);open(f).onSelect({id:'archive-chats'});assert.equal(f.calls.length,0);f.M.archiveProjectChats=async()=>{const e=Error('等待审批，不能归档');e.status=409;throw e;};await f.confirm.onOk();assert.deepEqual(messages,['等待审批，不能归档']);assert.equal(f.records[0].archived,undefined);
});
test('archive/restore wrappers use metadata endpoints and report a saved mutation separately from refresh failure',async()=>{
 const f=fixture();f.MH.api.post=async(route,body)=>{f.calls.push(['POST',route,body]);return{mhArchivedCount:1,nativeArchivedCount:2};};f.M.refreshSessions=async()=>{throw Error('local catalog unavailable');};f.M.loadNativeSessions=async options=>{assert.equal(options.force,true);};const result=await f.M.archiveProjectChats('p/1');assert.equal(f.calls[0][1],'/api/projects/p%2F1/archive-chats');assert.match(result.refreshError,/归档已保存/);assert.equal(f.M.sessions.length,0);await f.M.restoreProjectChat('p/1',{kind:'native',nativeId:'nh_opaque'});assert.equal(f.calls[1][1],'/api/projects/p%2F1/restore-chat');assert.equal(f.calls[1][2].nativeId,'nh_opaque');
});
test('trash view initially disables unloaded settings and never enables retention by default',()=>{
 const f=fixture();vm.runInNewContext(read('view-trash.js'),{window:{MH:f.MH}});const html=f.MH.views.trash.render();assert.match(html,/name="enabled" disabled/);assert.doesNotMatch(html,/name="enabled"[^>]*checked/);assert.match(html,/min="1" max="3650"/);assert.equal(f.calls.length,0);
});
test('project purge requires confirmed content deletion scope and reports real MH/native counts',async()=>{
 const f=fixture();f.MH.api.post=async(route,body)=>{f.calls.push(['POST',route,body]);return{scope:'project-session-content',clearedProjects:2,deletedProjects:2,deletedMhSessions:3,nativeSessionsDeleted:4};};f.M.refreshProjects=async()=>{};f.M.refreshSettings=async()=>{};f.M.refreshSessions=async()=>{};f.M.loadNativeSessions=async()=>{};
 const result=await f.M.emptyProjectTrash();assert.equal(f.calls[0][1],'/api/project-trash/purge');assert.match(f.M.trashCleanupSummary(result),/3 个彗心会话及 4 个原生会话的记录，项目源码文件夹保留/);await f.M.purgeTrashedProject('p/1');assert.equal(f.calls[1][1],'/api/projects/p%2F1/purge');assert.throws(()=>f.M.trashCleanupSummary({scope:'project-registration',clearedProjects:1}),/未确认/);assert.throws(()=>f.M.trashCleanupSummary({...result,deletedMhSessions:-1}),/未确认/);assert.throws(()=>f.M.trashCleanupSummary({...result,nativeSessionsDeleted:null}),/未确认/);
});
test('explicitly re-adding a trashed folder restores its project without overwriting its saved label',async()=>{
 const f=fixture();f.records.push({id:'old',path:'D:/native/work',label:'Saved',archived:true,trashedAt:'2026-10-26T00:00:00Z'});f.MH.api.post=async()=>{const error=Error('duplicate');error.status=409;throw error;};let restored=null;f.M.restoreTrashedProject=async id=>{restored=id;Object.assign(f.records[0],{archived:false,trashedAt:null});return{project:{...f.records[0]}};};const project=await f.M.createProject({path:'d:\\native\\work\\',label:'Do not overwrite'});assert.equal(restored,'old');assert.equal(project.label,'Saved');assert.equal(project.archived,false);
});
test('explicitly re-adding a purged registration uses metadata restoration and preserves original path identity',async()=>{
 const f=fixture();f.records.push({id:'old',path:'D:/native/work',label:'Saved',archived:true,purgedAt:'2026-10-26T00:00:00Z'});f.MH.api.post=async()=>{const error=Error('duplicate');error.status=409;throw error;};let restoreCalls=0;f.M.restoreTrashedProject=async()=>{restoreCalls++;throw Error('wrong restore path');};const project=await f.M.createProject({path:'d:\\native\\work\\'});assert.equal(restoreCalls,0);assert.equal(project.path,'D:/native/work');assert.equal(project.archived,false);assert.equal(f.calls.filter(c=>c[0]==='PATCH').length,1);
});
