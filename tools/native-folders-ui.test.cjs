'use strict';
// Actual model/sidebar logic with synthetic HTTP only; no user files, keys, CLI or inference.
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const base=process.env.MH_NATIVE_FOLDERS_BASELINE||path.join(__dirname,'../v05');
const read=name=>fs.readFileSync(path.join(base,'js',name),'utf8'),noop=()=>{};
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const group=(key,project,count=1,extra={})=>({key,project,title:project?project.split(/[\\/]/).pop():'工作目录未知',count,updatedAt:'2026-10-26T01:00:00Z',...extra});
const native=(id,project,projectKey,engine='codex',extra={})=>({id,engine,nativeId:'native-'+id,title:'Original title '+id,project,projectKey,updatedAt:'2026-10-26T01:00:00Z',canResume:!!project,...extra});
const session=(id,project,extra={})=>({id,project,engine:'codex',title:'MH '+id,messages:[{role:'user',text:'existing'}],createdAt:'2026-10-26T01:00:00Z',updatedAt:'2026-10-26T01:00:00Z',...extra});
function fixture(get=async()=>({groups:[],items:[]})){
 const calls=[],listeners=new Map();const MH={state:{route:{name:'home',params:{}},projOpen:{}},actions:{},views:{},esc,brandMark:()=>'',icon:n=>'<svg data-icon="'+esc(n)+'"></svg>',tile:e=>'<i data-engine="'+esc(e)+'"></i>',kbd:()=>'',save:noop,go:noop,toast:noop,
  emit(e,v){for(const fn of listeners.get(e)||[])fn(v);},on(e,fn){const list=listeners.get(e)||[];list.push(fn);listeners.set(e,list);return noop;},
  api:{get:async route=>{calls.push(['GET',route]);return get(route);},qs:p=>{const q=new URLSearchParams(Object.entries(p).filter(([,v])=>v!=null&&v!==''));return String(q)?'?'+q:'';}}};
 vm.runInNewContext(read('model.js'),{window:{MH},document:{addEventListener:noop,hidden:false},localStorage:{getItem:()=>null},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,console});
 MH.model.kick=noop;return{MH,M:MH.model,calls};
}
function shell(f){const text=read('shell.js'),from=text.indexOf('  const ROW_LIMIT = 6;'),to=text.indexOf('  function sidebarSettings()',from);const env={MH:f.MH,M:f.M,esc};vm.runInNewContext(text.slice(from,to)+'\nthis.render=sidebarApp; this.projects=projectsHtml;',env);return env;}
test('all folder headers come from complete groups, including a folder absent from the global first thirty rows',async()=>{
 const groups=[group('np_a','D:/one/alpha',40),group('np_b','D:/older/beta')];const f=fixture(()=>({groups,items:Array.from({length:30},(_,i)=>native('a'+i,'D:/one/alpha','np_a'))}));
 await f.M.loadNativeSessions();const folders=f.M.sidebarProjectGroups();assert.equal(folders.length,2);assert.ok(folders.some(g=>g.nativeKey==='np_b'));
 const html=shell(f).render();assert.match(html,/beta/);assert.doesNotMatch(html,/sb-native-sessions|>本机会话</);assert.equal((html.match(/data-native-folder=/g)||[]).length,2);
});
test('same canonical cwd merges native engines and an existing MH project without creating another project',async()=>{
 const f=fixture(()=>({groups:[group('np_a','d:/one/work',2)],items:[native('x','d:/one/work','np_a','grok'),native('y','d:/one/work','np_a','claude')]}));
 f.M.projects=[{id:'configured',path:'D:\\one\\work',label:'My named project'}];f.M.sessions=[session('existing','D:\\one\\work')];await f.M.loadNativeSessions();
 const groups=f.M.sidebarProjectGroups();assert.equal(groups.length,1);assert.equal(groups[0].label,'My named project');assert.equal(groups[0].nativeKey,'np_a');assert.equal(f.M.projects.length,1);
 const rows=f.M.sidebarProjectRows(groups[0]);assert.equal(rows.length,3);assert.equal(f.calls.some(([m])=>m==='POST'),false);
});
test('same basenames at different paths stay separate and unknown cwd has exactly one explicit unassigned folder',async()=>{
 const f=fixture(()=>({groups:[group('np_a','D:/one/work'),group('np_b','D:/two/work'),group('np_unassigned',null,2)],items:[native('u1',null,'np_unassigned','kimi'),native('u2',null,'np_unassigned','grok')]}));await f.M.loadNativeSessions();
 const groups=f.M.sidebarProjectGroups();assert.equal(groups.length,3);assert.equal(groups.filter(g=>g.path==null).length,1);assert.equal(groups.find(g=>!g.path).label,'未归属文件夹');
 const html=shell(f).projects();assert.match(html,/D:\/one\/work/);assert.match(html,/D:\/two\/work/);assert.match(html,/未归属文件夹/);
 const unknown=html.slice(html.indexOf('data-native-folder="np_unassigned"'));assert.doesNotMatch(unknown.split('</div></div></div>')[0],/data-action="new-task-in"|data-action="project-menu"/);
});
test('each folder independently requests six rows and only its own opaque cursor',async()=>{
 const groups=[group('np_a','D:/one/a',12),group('np_b','D:/two/b',2)];const f=fixture(route=>{const q=new URL(route,'http://synthetic').searchParams;if(!q.has('projectKey'))return{groups,items:[]};const key=q.get('projectKey');return{groups,items:[native(key+(q.get('cursor')||'first'),key==='np_a'?'D:/one/a':'D:/two/b',key)],nextCursor:key==='np_a'&&!q.has('cursor')?'nc_a_first':null};});
 await f.M.loadNativeSessions();await Promise.all([f.M.loadNativeSessionGroup('np_a'),f.M.loadNativeSessionGroup('np_b')]);await f.M.loadNativeSessionGroup('np_a',{more:true});
 const routes=f.calls.slice(1).map(([,p])=>new URL(p,'http://synthetic').searchParams);assert.ok(routes.every(q=>q.get('limit')==='6'));assert.equal(routes[2].get('projectKey'),'np_a');assert.equal(routes[2].get('cursor'),'nc_a_first');
 assert.equal(f.M.nativeSessionPages.np_b.items.length,1);assert.equal(f.M.nativeSessionPages.np_b.cursor,null);assert.equal(f.M.nativeSessionPages.np_a.items.length,2);
});
test('only the first six combined conversation rows are rendered until that folder shows more',async()=>{
 const f=fixture(()=>({groups:[group('np_a','D:/one/a',10)],items:Array.from({length:10},(_,i)=>native('n'+i,'D:/one/a','np_a'))}));await f.M.loadNativeSessions();const env=shell(f),html=env.projects();
 assert.equal((html.match(/data-native-id=/g)||[]).length,6);assert.match(html,/data-action="project-more"/);assert.match(html,/显示更多/);
});
test('a linked native source and its MH conversation render once in the MH folder and never in a flat recent list',async()=>{
 const f=fixture(()=>({groups:[group('np_a','D:/one/a')],items:[native('n','D:/one/a','np_a','codex',{linkedSessionId:'linked'})]}));f.M.sessions=[session('linked','D:/one/a',{nativeHistory:{id:'n',engine:'codex',canResume:true}})];await f.M.loadNativeSessions();
 const html=shell(f).render();assert.equal((html.match(/data-session="linked"/g)||[]).length,1);assert.doesNotMatch(html,/>最近<|sb-native-sessions/);assert.equal((html.match(/data-native-id="n"/g)||[]).length,1);
});
test('a shared linked source with another original cwd stays as metadata and explicitly points to its MH folder',async()=>{
 const f=fixture(()=>({groups:[group('np_other','D:/source/other')],items:[native('n','D:/source/other','np_other','grok',{linkedSessionId:'linked'})]}));f.M.sessions=[session('linked','D:/mh/current')];await f.M.loadNativeSessions();
 f.MH.state.projOpen={'d:/mh/current':true,'d:/source/other':true};
 const html=shell(f).render();assert.equal((html.match(/data-session="linked"/g)||[]).length,1);assert.match(html,/关联到其他文件夹/);assert.equal(f.M.sessions[0].project,'D:/mh/current');
});
test('folder pagination failures keep existing rows and can retry that folder without refreshing other folders',async()=>{
 let fail=false;const f=fixture(route=>{if(route.includes('projectKey')){if(fail)throw Error('synthetic');return{groups:[group('np_a','D:/a')],items:[native('n','D:/a','np_a')],nextCursor:'next'};}return{groups:[group('np_a','D:/a')],items:[]};});await f.M.loadNativeSessions();await f.M.loadNativeSessionGroup('np_a');fail=true;
 await assert.rejects(f.M.loadNativeSessionGroup('np_a',{more:true}));assert.equal(f.M.nativeSessionPages.np_a.items.length,1);assert.equal(f.M.nativeSessionPages.np_a.error,true);
 fail=false;await f.M.loadNativeSessionGroup('np_a',{force:true});assert.equal(f.M.nativeSessionPages.np_a.error,false);
});
test('a late group response from before a directory refresh cannot replace the new folder page',async()=>{
 let hold,first=true;const f=fixture(route=>route.includes('projectKey')?(first?(first=false,new Promise(r=>{hold=r;})):{groups:[group('np_a','D:/a')],items:[native('fresh','D:/a','np_a')]}):{groups:[group('np_a','D:/a')],items:[]});await f.M.loadNativeSessions();const old=f.M.loadNativeSessionGroup('np_a');await Promise.resolve();await Promise.resolve();await f.M.loadNativeSessions({force:true});hold({groups:[group('np_a','D:/a')],items:[native('old','D:/a','np_a')]});await old;await f.M.loadNativeSessionGroup('np_a');
 assert.equal(f.M.nativeSessionPages.np_a.items[0].id,'fresh');
});
test('loading folder metadata does not add native paths to the existing Git scan list',async()=>{
 const f=fixture(()=>({groups:[group('np_a','D:/native/only')],items:[]}));f.M.projects=[{id:'p',path:'D:/mh/configured'}];await f.M.loadNativeSessions();assert.equal(f.M.sidebarProjectGroups().length,2);assert.equal(f.M.projectGroups().length,1);assert.equal(f.M.projectGroups()[0].path,'D:/mh/configured');
});
test('new-task plus in a native-only indexed folder retains that cwd instead of choosing the configured default',async()=>{
 const f=fixture(()=>({groups:[group('np_a','D:/native/only')],items:[]}));f.M.projects=[{id:'default',path:'D:/configured/default'}];await f.M.loadNativeSessions();
 f.MH.state.compose={};let clicked=0;f.MH.actions['new-task']=()=>{clicked++;};
 const text=read('shell.js'),a=text.indexOf("  A['new-task-in'] ="),b=text.indexOf("  A['island-go']",a);
 vm.runInNewContext(text.slice(a,b),{A:f.MH.actions,MH:f.MH,setTimeout:noop});
 f.MH.actions['new-task-in']({dataset:{path:'D:/native/only'}},{stopPropagation:noop});assert.equal(clicked,1);
 const composer=read('composer.js'),start=composer.indexOf('    function initState() {'),end=composer.indexOf('    function applyAgentPrefs()',start);
 const env={thread:false,M:f.M,MH:f.MH,cs:f.MH.state.compose,settings:{defaultProject:'D:/configured/default'},st:{},firstUsableAgent:()=> 'codex',applyAgentPrefs:noop};
 vm.runInNewContext(composer.slice(start,end)+'\ninitState();',env);assert.equal(env.st.project,'D:/native/only');assert.equal(f.M.projects.length,1);assert.equal(f.calls.some(([method])=>method==='POST'),false);
});
test('a global metadata refresh cannot disconnect a linked MH row already resolved in an older folder page',async()=>{
 const groups=[group('np_b','D:/older/b')],f=fixture(route=>route.includes('projectKey')?{groups,items:[native('linked-native','D:/older/b','np_b','codex',{linkedSessionId:'linked'})]}:{groups,items:[]});
 f.M.sessions=[session('linked','D:/older/b',{nativeIds:{codex:'native-linked-native'}})];await f.M.loadNativeSessions();await f.M.loadNativeSessionGroup('np_b');await f.M.loadNativeSessions({force:true});
 assert.equal(f.M.nativeSessionFor(f.M.sessions[0]).id,'linked-native');
});
test('archived links stay out of the folder conversation rows with an accurate hidden-history hint and a working more cursor',async()=>{
 const item=native('archived-native','D:/a','np_a','codex',{linkedSessionId:'archived'}),f=fixture(()=>({groups:[group('np_a','D:/a',7)],items:[item]}));
 f.M.sessions=[session('archived','D:/a',{archived:true})];await f.M.loadNativeSessions();f.M.nativeSessionPages.np_a={items:[item],loaded:true,loadedAt:Date.now(),cursor:'next-hidden',loading:false,error:false};
 const g=f.M.sidebarProjectGroups()[0];assert.equal(f.M.sidebarProjectRows(g).length,0);assert.equal(g.linkedHidden,1);
 const html=shell(f).projects();assert.doesNotMatch(html,/data-session="archived"|data-native-id="archived-native"/);assert.match(html,/已有记录已归档或在团队中/);assert.doesNotMatch(html,/还没有任务/);assert.match(html,/data-action="project-more"/);assert.equal(f.M.nativeSessionPages.np_a.cursor,'next-hidden');
});
test('child links remain in the team rather than reappearing as ordinary folder conversations',async()=>{
 const item=native('child-native','D:/a','np_a','grok',{linkedSessionId:'child'}),f=fixture(()=>({groups:[group('np_a','D:/a')],items:[item]}));
 f.M.children.set('child',session('child','D:/a',{parentSessionId:'team-parent'}));await f.M.loadNativeSessions();f.M.nativeSessionPages.np_a={items:[item],loaded:true,loadedAt:Date.now(),cursor:null,loading:false,error:false};
 const g=f.M.sidebarProjectGroups()[0];assert.equal(f.M.sidebarProjectRows(g).length,0);assert.equal(g.linkedHidden,1);
 const html=shell(f).projects();assert.doesNotMatch(html,/data-session="child"|data-native-id="child-native"/);assert.match(html,/已有记录已归档或在团队中/);assert.doesNotMatch(html,/还没有任务/);
});
