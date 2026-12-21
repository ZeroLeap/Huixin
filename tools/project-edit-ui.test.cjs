'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const base=process.env.MH_PROJECT_EDIT_BASELINE||path.join(__dirname,'../v05');
const source=name=>fs.readFileSync(path.join(base,'js',name),'utf8'),noop=()=>{};
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function fixture(){
 const records=[],calls=[],events=new Map();let menu,modal;
 const MH={state:{route:{name:'home',params:{}},projOpen:{}},actions:{},views:{},esc,icon:()=>'',tile:()=>'',ago:()=>'',kbd:()=>'',basename:s=>String(s||'').split(/[\\/]/).pop(),engineName:String,save:noop,go:noop,toast:noop,
  emit:noop,on:noop,menu:{open:(anchor,options)=>{menu={anchor,...options};},anchor:()=>null,isOpen:()=>false},modal:options=>{modal=options;},
  api:{get:async route=>{calls.push(['GET',route]);return{projects:records.map(p=>({...p}))};},post:async(route,body)=>{calls.push(['POST',route,body]);const p={id:'p'+(records.length+1),...body};records.push(p);return p;},patch:async(route,body)=>{calls.push(['PATCH',route,body]);const p=records.find(x=>route.endsWith('/'+x.id));Object.assign(p,body);return{...p};}}};
 const env={window:{MH},document:{hidden:false,addEventListener:(name,fn)=>events.set(name,fn)},localStorage:{getItem:()=>null},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,URLSearchParams,console};
 vm.runInNewContext(source('model.js'),env);
 const M=MH.model,s=source('shell.js');
 const first=s.indexOf('  const ROW_LIMIT = 6;'),end=s.indexOf('  function sidebarSettings()',first);
 const render={MH,M,esc,Set,Map,console};vm.runInNewContext(s.slice(first,end)+'\nthis.projects=projectsHtml;',render);
 const actionStart=s.indexOf('  function projectMenu('),actionEnd=s.indexOf("  A['session-menu']",actionStart);
 vm.runInNewContext(s.slice(actionStart,actionEnd),{MH,M,A:MH.actions,esc,console});
 M.ready=true;M.settings={};M.nativeSessionGroupsLoaded=true;M.nativeSessionGroups=[{key:'np_native',project:'D:/native/work',title:'work',count:1,updatedAt:'2026-10-26T00:00:00Z'}];
 return{MH,M,records,calls,render,get menu(){return menu;},get modal(){return modal;}};
}
const edit=f=>{f.MH.actions['project-menu']({dataset:{key:f.M.sidebarProjectGroups()[0].key}}, {preventDefault:noop,stopPropagation:noop});f.menu.onSelect({id:'rename'});return f.modal;};
function mount(options,value){let closed=0;const listeners={},input={value,disabled:false,select:noop,focus:noop,addEventListener:(name,fn)=>listeners[name]=fn},save={disabled:false,addEventListener:(name,fn)=>listeners['save:'+name]=fn},error={hidden:true,textContent:''};options.onMount({querySelector:selector=>selector==='#sb-prn'?input:selector==='#sb-pr-error'?error:save},()=>{closed++;});return{input,save,error,listeners,get closed(){return closed;}};}

test('every known native folder exposes a keyboard reachable project menu without creating metadata',()=>{
 const f=fixture(),html=f.render.projects(null);assert.match(html,/proj-more[^>]*tabindex="0"[^>]*data-action="project-menu"/);assert.equal(f.calls.length,0);
 f.MH.actions['project-menu']({dataset:{key:f.M.sidebarProjectGroups()[0].key}}, {preventDefault:noop,stopPropagation:noop});assert.ok(f.menu);assert.ok(f.menu.items.some(item=>item.id==='rename'&&/编辑/.test(item.title)));assert.equal(f.calls.length,0);
});
test('opening or cancelling a native project editor does not register a project or change a directory',()=>{
 const f=fixture(),options=edit(f);assert.equal(options.title,'编辑项目');assert.match(options.body,/id="sb-prp"[^>]*readonly/);assert.match(options.body,/D:\/native\/work/);assert.equal(f.calls.length,0);
});
test('saving a native display name registers once; later edits only patch label and preserve exact path',async()=>{
 const f=fixture();await f.M.saveSidebarProjectName('D:/native/work','A friendly name');assert.equal(f.records.length,1);assert.equal(f.records[0].path,'D:/native/work');assert.equal(f.M.sidebarProjectGroups()[0].label,'A friendly name');
 await f.M.saveSidebarProjectName('d:\\native\\work\\','Second name');assert.equal(f.records.length,1);assert.equal(f.records[0].path,'D:/native/work');assert.equal(f.records[0].label,'Second name');assert.deepEqual(JSON.parse(JSON.stringify(f.calls.filter(c=>c[0]==='PATCH')[0][2])),{label:'Second name'});
});
test('simultaneous edits serialize one registration and do not silently drop the later name',async()=>{
 const f=fixture();await Promise.all([f.M.saveSidebarProjectName('D:/native/work','First'),f.M.saveSidebarProjectName('d:\\native\\work\\','Last')]);assert.equal(f.records.length,1);assert.equal(f.records[0].label,'Last');assert.equal(f.calls.filter(c=>c[0]==='POST').length,1);
});
test('archived native paths stay absent and stale editors cannot unarchive them by renaming',async()=>{
 const f=fixture();f.M.archivedProjects=[{id:'archived',path:'d:\\NATIVE\\work\\',label:'Hidden',archived:true}];f.M.sessions=[{id:'old',project:'D:/native/work',messages:[],createdAt:'2026-10-26T00:00:00Z'}];assert.equal(f.M.sidebarProjectGroups().length,0);await assert.rejects(f.M.saveSidebarProjectName('D:/native/work','Do not restore'),/归档/);assert.equal(f.calls.length,0);
});
test('empty names do not write and a server failure keeps the edit dialog open and retryable',async()=>{
 const f=fixture(),ui=mount(edit(f),'');await ui.listeners['save:click']();assert.equal(ui.closed,0);assert.equal(ui.error.hidden,false);assert.equal(f.calls.length,0);
 ui.input.value='Valid';f.M.saveSidebarProjectName=async()=>{throw Error('Synthetic failure');};await ui.listeners['save:click']();assert.equal(ui.closed,0);assert.equal(ui.error.textContent,'Synthetic failure');assert.equal(ui.save.disabled,false);assert.equal(ui.input.disabled,false);
});
test('unknown working directory has no false edit control and hostile display labels stay escaped',()=>{
 const f=fixture();f.M.nativeSessionGroups=[{key:'np_unassigned',project:null,title:'unknown',count:1}];assert.doesNotMatch(f.render.projects(null),/data-action="project-menu"/);
 f.M.nativeSessionGroups=[{key:'np_native',project:'D:/native/work',title:'<img src=x>',count:1}];const options=edit(f);assert.ok(options.body.includes('&lt;img src=x&gt;'));assert.ok(!options.body.includes('<img src=x>'));
});
