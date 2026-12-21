'use strict';
// Production boot/model/sidebar with synthetic catalog promises and inert timers.
// No network, filesystem history, CLI, server, account files, or real storage.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = name => fs.readFileSync(path.join(process.env.MH_SIDEBAR_REFRESH_BASELINE && ['model.js','shell.js'].includes(name) ? process.env.MH_SIDEBAR_REFRESH_BASELINE : path.join(root, 'v05/js'), name), 'utf8');
const noop = () => {};
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const A = 'D:\\Synthetic\\Frontend', B = 'D:\\Synthetic\\Native Research';
const KEY = 'np_' + 'b'.repeat(64);
const CACHE = 'mh-v05-sidebar-folders-v1', NOW = Date.parse('2026-11-01T00:00:00Z');
const C = 'D:\\Synthetic\\Other Native', D = 'D:\\Synthetic\\Fourth Native';
function deferred() { let resolve, reject; const promise = new Promise((a,b) => {resolve=a; reject=b;}); return {promise,resolve,reject}; }
const catalog = () => ({items: [], groups: [{key:KEY, project:B, title:'Native Research', count:4, updatedAt:'2026-11-01T00:00:00Z'}], statuses:[{engine:'codex',status:'ready'}]});
const allCatalog = () => ({...catalog(), groups:[B,C,D].map((project,i)=>({key:'np_'+String(i+1).repeat(64),project,title:path.win32.basename(project),count:3,updatedAt:new Date(NOW).toISOString()})),items:[{id:'nh_'+ 'a'.repeat(64),engine:'codex',nativeId:'PRIVATE_NATIVE_ID',project:B,projectKey:'np_'+'1'.repeat(64),title:'PRIVATE_TRANSCRIPT_TITLE',sessionId:'PRIVATE_SESSION_ID',text:'PRIVATE_BODY'}]});
const cacheRow = (at=NOW) => JSON.stringify({version:1,savedAt:at,rows:[B,C,D].map(project=>({project,title:path.win32.basename(project)}))});
function fixture(options = {}) {
  const calls = [], frames = [], events = [], listeners = new Map(), nodes = new Map(), catalogReads = [], signals=[];
  const storage=options.storage || new Map(), timers=new Map();let now=options.now || NOW, nextTimer=0;
  class ClockDate extends Date {constructor(...args){super(...(args.length?args:[now]));} static now(){return now;}}
  const sessionStorage=options.denied ? {getItem(){throw Error('denied');},setItem(){throw Error('denied');},removeItem(){throw Error('denied');}} : {getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)};
  const saved = {theme:'system', compose:{project:B}, projOpen:{[B.toLowerCase()]:false}, ...options.saved};
  const core = source('core.js');
  const env = {window:{MH:{},sessionStorage}, sessionStorage,Date:ClockDate,AbortController,localStorage:{getItem:key => key === 'mh-v05-prefs' ? JSON.stringify(saved) : null, setItem() {throw Error('No persistent writes');}},
    document:{hidden:false,readyState:'complete',addEventListener:noop,getElementById:id => nodes.get(id) || null}, location:{hash:'#/home'},
    console,URLSearchParams,setTimeout:(fn,delay)=>{const id=++nextTimer;timers.set(id,{fn,delay,at:now+delay});return id;},clearTimeout:id=>timers.delete(id),setInterval:noop,clearInterval:noop,
    requestAnimationFrame:fn => {frames.push(fn); return frames.length;}};
  // Read the actual persisted UI schema, without executing unrelated DOM widgets.
  vm.runInNewContext('const MH=window.MH;'+core.slice(core.indexOf("  const STORE_KEY ="), core.indexOf('  /** 各路由的滚动位置')),env);
  const MH = env.window.MH;
  Object.assign(MH,{esc,icon:() => '',tile:() => '',brandMark:() => '',kbd:() => '',actions:{},views:{},
    save:noop,applyTheme:noop,applySidebar:noop,renderRail:noop,renderChromeRight:noop,
    tabs:{mount:noop,render:noop,load:noop},
    emit(name,data) {events.push(name); for (const fn of listeners.get(name)||[]) fn(data);},
    on(name,fn) {if (!listeners.has(name)) listeners.set(name,[]); listeners.get(name).push(fn); return noop;},
    api:{qs:values => {const q = new URLSearchParams(Object.entries(values).filter(([,v]) => v != null && v !== '')).toString();return q?'?'+q:'';},
      get(route,opts) {calls.push(['GET',route]);
        if (route === '/api/health') return Promise.resolve({noModelCalls:true});
        if (route.startsWith('/api/state')) return Promise.resolve({settings:{theme:'system',defaultProject:B},projects:{a:{id:'a',path:A,label:'Frontend'},...options.projects},sessions:{},tasks:{},workflows:{},ui:{seen:{},dismissed:{}}});
        if (route === '/api/prompts') return Promise.resolve({prompts:[]});
        if (route.startsWith('/api/native-sessions?')) {
          if (route.includes('projectKey=')) return Promise.resolve({items:[],nextCursor:null});
          const read=deferred(); catalogReads.push(read);signals.push(opts&&opts.signal); return read.promise;
        }
        throw Error('Unexpected synthetic request '+route);
      }, post(route) {calls.push(['POST',route]); throw Error('No mutations permitted');}}});
  for (const id of ['app','boot','tabs','stage']) nodes.set(id,{innerHTML:'',classList:{add:noop},addEventListener:noop,prepend:noop});
  vm.runInNewContext(source('model.js'),env,{filename:'v05/js/model.js'});
  const M=MH.model;
  // Optional executable/Git scans are unrelated to this directory-only contract.
  for (const name of ['refreshConnections','refreshHarnesses','refreshCliVersions','refreshSchedules']) M[name]=async()=>({});
  M.loadAllGit=noop;
  const shell=source('shell.js');
  const renderer={MH,M,esc,Set,Map,console};
  vm.runInNewContext(shell.slice(shell.indexOf('  const ROW_LIMIT = 6;'),shell.indexOf('  function sidebarSettings()'))+'\nthis.render=sidebarApp;',renderer);
  const render=()=>{nodes.get('sidebar').innerHTML=renderer.render();};
  nodes.set('sidebar',{innerHTML:''}); MH.route=render;
  // Same subscription statements as shell, with its unrelated chrome stubbed.
  MH.refreshShell=render; MH.island={refresh:noop};
  const at=shell.indexOf("  ['sessions', 'nativeSessions', 'tasks'");
  vm.runInNewContext(shell.slice(at,shell.indexOf("  MH.on('sessions'",at)),{MH});
  function start(){vm.runInNewContext(source('app.js'),env,{filename:'v05/js/app.js'});}
  async function paint(){for(const fn of frames.splice(0))fn();await flush();}
  async function advance(ms){now+=ms;for(const [id,timer] of [...timers])if(timer.delay===20000&&timer.at<=now){timers.delete(id);timer.fn();}await flush();}
  return {M,MH,calls,catalogReads,signals,events,start,paint,advance,storage,timers,html:()=>nodes.get('sidebar').innerHTML};
}

test('refresh with saved UI state obtains an unregistered native folder from the all-folder catalog, not only page items',async()=>{
  const f=fixture(); f.start();await flush();
  assert.equal(f.M.ready,true);assert.match(f.html(),/Frontend/);
  assert.equal(f.catalogReads.length,0);await f.paint();
  assert.equal(f.catalogReads.length,1);f.catalogReads[0].resolve(catalog());await flush();
  assert.match(f.html(),/Native Research/);assert.match(f.html(),/data-native-folder="np_b+/);
  assert.equal(f.M.projects.length,1);assert.equal(f.M.projects[0].path,A);
  assert.equal(f.MH.state.compose.project,B);assert.equal(f.MH.state.projOpen[B.toLowerCase()],false);
  assert.equal(f.calls.some(([method])=>method==='POST'),false);
});

test('a delayed native catalog is visibly still loading rather than presenting the registered project as the complete list',async()=>{
  const f=fixture();f.start();await flush();await f.paint();
  assert.equal(f.M.nativeSessionsLoading,true);assert.match(f.html(),/正在.*(?:目录|文件夹)|(?:目录|文件夹).*读取中/);
  f.catalogReads[0].resolve(catalog());await flush();assert.match(f.html(),/Native Research/);
});

test('a failed first native read shows a retry, and an explicit second read restores missing folders without registration',async()=>{
  const f=fixture();f.start();await flush();await f.paint();
  f.catalogReads[0].reject(Error('Synthetic directory failure'));await flush();
  assert.match(f.html(),/目录读取失败/);assert.match(f.html(),/native-sessions-refresh/);
  const read=f.M.loadNativeSessions({force:true});await flush();assert.equal(f.catalogReads.length,2);
  f.catalogReads[1].resolve(catalog());await read;
  assert.match(f.html(),/Native Research/);assert.doesNotMatch(f.html(),/目录读取失败/);
  assert.equal(f.M.projects.length,1);assert.equal(f.calls.some(([method])=>method==='POST'),false);
});

test('a failed refresh preserves loaded native folders and a later successful refresh replaces authoritative groups',async()=>{
  const f=fixture();f.start();await flush();await f.paint();f.catalogReads[0].resolve(catalog());await flush();
  const fail=f.M.loadNativeSessions({force:true});await flush();f.catalogReads[1].reject(Error('Synthetic later failure'));await assert.rejects(fail);
  assert.match(f.html(),/Native Research/);assert.match(f.html(),/目录读取失败/);
  const retry=f.M.loadNativeSessions({force:true});await flush();f.catalogReads[2].resolve({items:[],groups:[],statuses:[]});await retry;
  assert.doesNotMatch(f.html(),/Native Research/);assert.match(f.html(),/Frontend/);
  assert.equal(f.MH.state.compose.project,B);
});

test('a second cold frontend refresh loads the same unregistered folders despite already saved collapse preferences',async()=>{
  for(let round=0;round<2;round++){
    const f=fixture({saved:{projOpen:{[B.toLowerCase()]:false,__section:false}}});
    f.start();await flush();await f.paint();assert.equal(f.catalogReads.length,1);
    f.catalogReads[0].resolve(catalog());await flush();
    assert.match(f.html(),/Native Research/);assert.equal(f.M.nativeSessionGroups.length,1);
    assert.equal(f.MH.state.projOpen.__section,false);
  }
});

async function boot(f){f.start();await flush();await f.paint();return f;}
function hasAll(f){for(const label of ['Frontend','Native Research','Other Native','Fourth Native'])assert.ok(f.html().includes(label),'Missing folder '+label);}

test('same-tab cold refresh restores every previous directory B/C/D while the catalog hangs, independently of selected B',async()=>{
  const storage=new Map();const first=await boot(fixture({storage}));
  first.catalogReads[0].resolve(allCatalog());await flush();hasAll(first);
  const saved=JSON.parse(storage.get(CACHE));assert.deepEqual(Object.keys(saved).sort(),['rows','savedAt','version']);
  assert.equal(saved.rows.length,3);assert.ok(saved.rows.every(row=>Object.keys(row).sort().join(',')==='project,title'));
  assert.doesNotMatch(storage.get(CACHE),/PRIVATE_|nativeId|sessionId|projectKey|count|messages|body|text/);
  const next=await boot(fixture({storage}));hasAll(next);assert.match(next.html(),/上次|待核对/);
  assert.equal(next.MH.state.compose.project,B);assert.equal(next.M.projects.length,1);
  assert.equal(next.M.nativeSessions.length,0);assert.equal(next.M.tasks.length,0);
  assert.equal(next.calls.some(([method])=>method==='POST'),false);
});

test('selected compose path alone is not invented as a sidebar folder before any catalog evidence',async()=>{
  const f=await boot(fixture());assert.equal(f.MH.state.compose.project,B);
  assert.doesNotMatch(f.html(),/Native Research/);assert.match(f.html(),/Frontend/);
});

for(const status of ['partial','error','unsupported','truncated'])test(status+' response preserves all previous directory metadata and original expiry clock',async()=>{
  const savedAt=NOW-86400000,storage=new Map([[CACHE,cacheRow(savedAt)]]);
  const f=await boot(fixture({storage}));hasAll(f);
  const response={items:[],groups:[],statuses:status==='truncated'?[]:[{engine:'codex',status}],truncated:status==='truncated'};
  f.catalogReads[0].resolve(response);await flush();hasAll(f);
  assert.equal(JSON.parse(storage.get(CACHE)).savedAt,savedAt);
  assert.match(f.html(),/上次|待核对/);
});

test('only a complete authoritative empty catalog evicts all old B/C/D folders and leaves the selected compose path untouched',async()=>{
  const storage=new Map([[CACHE,cacheRow()]]),f=await boot(fixture({storage}));hasAll(f);
  f.catalogReads[0].resolve({items:[],groups:[],statuses:[{engine:'codex',status:'ready'}]});await flush();
  for(const label of ['Native Research','Other Native','Fourth Native'])assert.ok(!f.html().includes(label));
  assert.match(f.html(),/Frontend/);assert.equal(f.MH.state.compose.project,B);
  assert.deepEqual(JSON.parse(storage.get(CACHE)).rows,[]);
});

for(const [label,response] of [
  ['invalid group entry',{items:[],groups:[null],statuses:[]}],
  ['invalid group count',{items:[],groups:[{key:KEY,project:B,count:-1}],statuses:[]}],
  ['items referencing a group missing from an allegedly empty catalog',{items:[{id:'nh_x',engine:'codex',project:B,projectKey:KEY}],groups:[],statuses:[]}],
])test(label+' rejects the whole response instead of erasing earlier folders',async()=>{
  const storage=new Map([[CACHE,cacheRow()]]),f=await boot(fixture({storage}));
  f.catalogReads[0].resolve(response);await flush();hasAll(f);
  assert.equal(f.M.nativeSessionsError,true);assert.equal(f.M.nativeSessionsLoading,false);
  assert.equal(JSON.parse(storage.get(CACHE)).rows.length,3);
});

for(const status of [401,403])test('hard '+status+' removes persisted preview rather than retaining prior authorization metadata',async()=>{
  const storage=new Map([[CACHE,cacheRow()]]),f=await boot(fixture({storage}));hasAll(f);
  f.catalogReads[0].reject(Object.assign(Error('Synthetic permission rejection'),{status}));await flush();
  assert.equal(storage.has(CACHE),false);assert.doesNotMatch(f.html(),/Other Native|Fourth Native/);
  assert.equal(f.M.nativeSessionsError,true);
});

test('20-second total deadline aborts and releases the shared slot; force retry and late former response remain isolated',async()=>{
  const storage=new Map([[CACHE,cacheRow()]]),f=await boot(fixture({storage}));hasAll(f);
  await f.advance(19999);assert.equal(f.M.nativeSessionsLoading,true);
  await f.advance(1);assert.equal(f.M.nativeSessionsLoading,false);assert.equal(f.M.nativeSessionsError,true);
  assert.equal(f.signals[0].aborted,true);hasAll(f);
  const next=f.M.loadNativeSessions({force:true});await flush();assert.equal(f.catalogReads.length,2);
  f.catalogReads[1].resolve({items:[],groups:[],statuses:[]});await next;
  f.catalogReads[0].resolve(allCatalog());await flush();
  assert.doesNotMatch(f.html(),/Native Research|Other Native|Fourth Native/);
  assert.equal(f.M.nativeSessions.length,0);assert.equal(JSON.parse(storage.get(CACHE)).rows.length,0);
});

for(const [label,raw] of [
  ['broken JSON','{broken'],
  ['expired snapshot',cacheRow(NOW-7*86400000-1)],
  ['future snapshot',cacheRow(NOW+86400000)],
  ['too many rows',JSON.stringify({version:1,savedAt:NOW,rows:Array.from({length:257},(_,i)=>({project:B+i,title:'Oversized'}))})],
  ['UTF16 memory bound',JSON.stringify({version:1,savedAt:NOW,rows:[{project:B,title:'字'.repeat(66000)}]})],
])test(label+' is ignored without blocking normal boot or catalog reload',async()=>{
  const f=await boot(fixture({storage:new Map([[CACHE,raw]])}));
  assert.equal(f.M.ready,true);assert.doesNotMatch(f.html(),/Other Native|Fourth Native|Oversized/);
  assert.equal(f.M.nativeFolderPreview.length,0);assert.equal(f.catalogReads.length,1);
  f.catalogReads[0].resolve(allCatalog());await flush();hasAll(f);
});

test('storage denial cannot stop startup or a successful directory read',async()=>{
  const f=await boot(fixture({denied:true}));assert.equal(f.M.ready,true);
  f.catalogReads[0].resolve(allCatalog());await flush();hasAll(f);
  assert.equal(f.M.nativeSessionsError,false);
});

test('archived registered folders remain hidden when older preview contains them',async()=>{
  const f=await boot(fixture({storage:new Map([[CACHE,cacheRow()]]),projects:{c:{id:'c',path:C,archived:true}}}));
  assert.match(f.html(),/Native Research|Fourth Native/);assert.doesNotMatch(f.html(),/Other Native/);
});

test('personal directory preview never appears inside a team-space sidebar',async()=>{
  const f=fixture({storage:new Map([[CACHE,cacheRow()]])});
  const space={id:'synthetic-space',name:'Scoped team',folders:['D:\\Synthetic\\Team Only'],mode:'relay',members:[]};
  f.MH.spaces={current:()=>space,inCurrent:s=>s.spaceId===space.id,isEnforced:()=>true,folderLabel:p=>path.win32.basename(p),teamGlyph:()=>'',MODES:{relay:{icon:'team',title:'接力',desc:'Synthetic team'}}};
  await boot(f);assert.match(f.html(),/Scoped team|Team Only/);
  assert.doesNotMatch(f.html(),/Native Research|Other Native|Fourth Native|Frontend/);
  assert.equal(f.M.nativeFolderPreview.length,3);
});
