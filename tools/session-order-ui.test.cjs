'use strict';
// Real frontend source, synthetic HTTP/session records only. No engine, user data or keys.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const base=process.env.MH_SESSION_ORDER_BASELINE||path.join(__dirname,'../v05');
const read=name=>fs.readFileSync(path.join(base,'js',name),'utf8'),noop=()=>{},clone=value=>JSON.parse(JSON.stringify(value));
const project='D:/synthetic/session-order',projectKey='np_synthetic_order';
const oldMessageAt='2026-10-18T01:00:00.000Z',uiWriteAt='2030-10-26T01:00:00.000Z';
const stamp=minutes=>new Date(Date.parse('2026-10-20T12:00:00.000Z')+minutes*60000).toISOString();
const opaque=(engine,id)=>'nh_'+crypto.createHash('sha256').update(engine+'\0'+id).digest('hex');
const native=(name,minutes,engine='codex',extra={})=>({id:opaque(engine,name),engine,nativeId:name,title:'Native '+name,project,projectKey,updatedAt:stamp(minutes),createdAt:oldMessageAt,canResume:true,...extra});
const mh=(id,at,extra={})=>({id,project,title:'MH '+id,engine:'codex',messages:[{id:id+'-user',role:'user',text:'Synthetic prior question',createdAt:at}],createdAt:at,updatedAt:at,lastActivityAt:at,rev:1,unread:false,...extra});
class Clock extends Date{constructor(...args){super(...(args.length?args:[uiWriteAt]));}static now(){return Date.parse(uiWriteAt);}}
async function flush(){for(let i=0;i<8;i++)await Promise.resolve();}
function fixture(input,options={}){
 const rows=clone(input),calls=[],listeners=new Map(),records=new Map(),ids=new Map(),timeless=new Set(options.timeless||[]);let serial=0;
 const groups=()=>[{key:projectKey,project,title:'session-order',count:rows.length,updatedAt:rows.reduce((v,r)=>r.updatedAt>v?r.updatedAt:v,'')}];
 const emit=(e,v)=>{for(const fn of listeners.get(e)||[])fn(v);};
 const MH={state:{route:{name:'home',params:{}},projOpen:{}},actions:{},views:{},save:noop,go:noop,toast:noop,emit,on(e,fn){const list=listeners.get(e)||[];list.push(fn);listeners.set(e,list);return noop;},
  api:{qs:p=>{const q=new URLSearchParams(Object.entries(p).filter(([,v])=>v!=null&&v!==''));return String(q)?'?'+q:'';},
   get:async route=>{calls.push(['GET',route]);const q=new URL(route,'http://synthetic.invalid').searchParams;if(!q.has('projectKey'))return{groups:groups(),items:clone(options.initialLimit?rows.slice(0,options.initialLimit):rows)};assert.equal(q.get('projectKey'),projectKey);const offset=q.has('cursor')?6:0;return{groups:groups(),items:clone(rows.slice(offset,offset+6)),nextCursor:offset+6<rows.length?'opaque-next-page':null};},
   post:async route=>{calls.push(['POST',route]);const id=decodeURIComponent(route.split('/')[3]),row=rows.find(r=>r.id===id);assert.ok(row,'import targets an existing native source');const binding={id:row.id,engine:row.engine,nativeId:row.nativeId,sourceUpdatedAt:row.updatedAt,canResume:true};const name=ids.get(id)||'s_imported_z_'+(++serial),activity=timeless.has(id)?null:options.previewAt?.[id]||oldMessageAt;
    const s=mh(name,activity,{engine:row.engine,nativeId:row.nativeId,nativeIds:{[row.engine]:row.nativeId},nativeHistory:binding,nativeHistories:{[row.engine]:binding},updatedAt:row.updatedAt,lastActivityAt:activity,messages:[{id:name+'-user',role:'user',text:'Synthetic original question',createdAt:activity,nativeHistoryId:row.id,deliveredEngines:[row.engine]},{id:name+'-agent',role:'agent',engine:row.engine,status:'done',text:'Synthetic original answer',createdAt:activity,finishedAt:activity,nativeHistoryId:row.id}]});records.set(name,s);return{session:clone(s),created:true,history:{added:2}};},
   patch:async(route,body)=>{calls.push(['PATCH',route,clone(body)]);const pathname=new URL(route,'http://synthetic.invalid').pathname;if(pathname==='/api/ui')return{};const id=decodeURIComponent(pathname.split('/')[3]),current=records.get(id);assert.ok(current);const next={...current,...body,updatedAt:uiWriteAt,rev:current.rev+1};records.set(id,next);return clone(next);}}
 };
 vm.runInNewContext(read('model.js'),{window:{MH},document:{addEventListener:noop,hidden:false},localStorage:{getItem:()=>null,setItem:noop},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,Date:Clock,console});
 MH.model.kick=noop;MH.model.projects=[{id:'configured',path:project,label:'Session order fixture'}];
 return{MH,M:MH.model,rows,calls,records,ids};
}
const logical=row=>row.kind==='native'?row.native.engine+':'+row.native.nativeId:(row.session.nativeId?row.session.engine+':'+row.session.nativeId:'mh:'+row.session.id);
const groupOf=f=>f.M.sidebarProjectGroups().find(g=>f.M.nativeFolderPath(g.path)===f.M.nativeFolderPath(project));
const order=(f,active)=>Array.from(f.M.sidebarProjectRows(groupOf(f),active),logical);
const load=async f=>{await f.M.loadNativeSessions();return f;};

test('opening a native conversation preserves its original position when transcript messages are older than source activity',async()=>{
 const rows=[native('newest',30),native('clicked-middle',20,'grok'),native('oldest',10,'claude')],f=await load(fixture(rows));const before=order(f);
 await f.M.importNativeSession(rows[1].id);assert.deepEqual(order(f),before,'no new message was sent; import must not replace source activity with old transcript timestamps');
 assert.equal(f.calls.filter(([m])=>m==='POST').length,1);assert.equal(f.M.tasks.length,0);
});

test('opening newest and oldest native rows keeps logical order independent of random MH IDs',async()=>{
 const rows=[native('newest',30),native('middle',20),native('oldest',10)],f=await load(fixture(rows));const before=order(f);
 f.ids.set(rows[0].id,'s_random_zzzz');f.ids.set(rows[2].id,'s_random_aaaa');await f.M.importNativeSession(rows[0].id);await f.M.importNativeSession(rows[2].id);
 assert.deepEqual(order(f),before);
});

test('marking an imported timeless transcript read cannot promote it using a UI updatedAt write',async()=>{
 const rows=[native('newer-native',30),native('legacy-kimi',20,'kimi')],f=await load(fixture(rows,{timeless:[rows[1].id]}));await f.M.importNativeSession(rows[1].id);const before=order(f),s=f.M.sessions[0];s.unread=true;
 f.M.markSeen(s.id);await flush();assert.equal(f.M.session(s.id).unread,false);assert.equal(f.M.session(s.id).updatedAt,uiWriteAt);assert.deepEqual(order(f),before,'read metadata is not native conversation activity');
});

test('persisted own-engine source activity preserves ordering when the native page is absent after restart',async()=>{
 const row=native('offline-native',20),f=await load(fixture([row]));const peer=mh('peer-mh',stamp(10));f.M.upsertSession(peer);const before=order(f);await f.M.importNativeSession(row.id);
 f.M.nativeSessions=[];f.M.nativeSessionPages={};f.M.nativeSessionGroups=[];f.M.nativeSessionGroupsLoaded=true;
 assert.deepEqual(order(f),before,'binding.sourceUpdatedAt survives without a loaded native directory');
});

test('equal timestamps and concurrent cross-engine imports preserve stable native identity instead of new MH IDs',async()=>{
 const rows=[native('shared-native-id',20,'codex'),native('shared-native-id',20,'grok'),native('lower',10,'claude')],f=await load(fixture(rows));const before=order(f),first=rows.find(r=>r.engine+':'+r.nativeId===before[0]),second=rows.find(r=>r.engine+':'+r.nativeId===before[1]);
 f.ids.set(first.id,'s_zzzz_random');f.ids.set(second.id,'s_aaaa_random');await Promise.all([f.M.importNativeSession(first.id),f.M.importNativeSession(second.id)]);
 assert.deepEqual(order(f),before);assert.equal(new Set(order(f)).size,3);
});

test('genuine new MH activity newer than original native source is allowed to move the conversation forward',async()=>{
 const rows=[native('newer',30),native('middle',20),native('active',10)],f=await load(fixture(rows));await f.M.importNativeSession(rows[2].id);const s=f.M.sessions[0],activity=stamp(60);
 f.M.upsertSession({...s,messages:s.messages.concat({id:'real-new-activity',role:'agent',engine:s.engine,status:'completed',text:'New synthetic actual reply',createdAt:activity,finishedAt:activity}),lastActivityAt:activity,updatedAt:activity,rev:s.rev+1});
 assert.equal(order(f)[0],'codex:active');
});

test('genuine newer native source metadata can reorder an already imported conversation',async()=>{
 const rows=[native('newer',30),native('middle',20),native('native-updated',10)],f=await load(fixture(rows));await f.M.importNativeSession(rows[2].id);f.rows[2].updatedAt=stamp(90);await f.M.loadNativeSessions({force:true});
 assert.equal(order(f)[0],'codex:native-updated');
});

test('loading more keeps original logical ordering and retains the active imported conversation exactly once',async()=>{
 const rows=Array.from({length:8},(_,i)=>native('paged-'+i,80-i)),f=await load(fixture(rows,{initialLimit:6}));await f.M.loadNativeSessionGroup(projectKey);assert.equal(order(f).length,6);await f.M.loadNativeSessionGroup(projectKey,{more:true});const before=order(f);assert.equal(before.length,8);
 const s=await f.M.importNativeSession(rows[7].id);f.M.markSeen(s.id);await flush();assert.deepEqual(order(f,s.id),before);assert.equal(order(f,s.id).filter(k=>k==='codex:paged-7').length,1);assert.equal(f.M.nativeSessionPages[projectKey].cursor,null);
 const scoped=f.calls.filter(([m,p])=>m==='GET'&&p.includes('projectKey'));assert.equal(scoped.length,2);assert.ok(scoped.every(([,p])=>new URL(p,'http://synthetic.invalid').searchParams.get('limit')==='6'));assert.equal(new URL(scoped[1][1],'http://synthetic.invalid').searchParams.get('cursor'),'opaque-next-page');
});

test('a foreign engine binding cannot promote the current native conversation when its own source is absent',async()=>{
 const f=await load(fixture([]));const own={id:opaque('codex','current-native'),engine:'codex',nativeId:'current-native',sourceUpdatedAt:stamp(20)},foreign={id:opaque('grok','foreign-native'),engine:'grok',nativeId:'foreign-native',sourceUpdatedAt:stamp(9999)};
 f.M.upsertSession(mh('shared',oldMessageAt,{engine:'codex',nativeId:'current-native',nativeIds:{codex:'current-native',grok:'foreign-native'},nativeHistory:foreign,nativeHistories:{codex:own,grok:foreign}}));f.M.upsertSession(mh('newer-peer',stamp(30)));
 assert.deepEqual(order(f),['mh:newer-peer','codex:current-native']);
});

test('an imported preview later than its catalog activity cannot promote a conversation merely by opening it',async()=>{
 const rows=[native('catalog-newer',30),native('preview-later',20)],f=await load(fixture(rows,{previewAt:{[rows[1].id]:stamp(120)}}));const before=order(f);await f.M.importNativeSession(rows[1].id);
 assert.equal(f.M.sessions[0].lastActivityAt,stamp(120),'actual imported-preview clock remains intact outside sidebar ordering');assert.deepEqual(order(f),before);
});

test('a genuine MH message at exactly the imported-preview timestamp still counts as real activity',async()=>{
 const rows=[native('catalog-newer',30),native('real-same-time',20)],f=await load(fixture(rows,{previewAt:{[rows[1].id]:stamp(120)}}));const before=order(f);await f.M.importNativeSession(rows[1].id);assert.deepEqual(order(f),before);
 const s=f.M.sessions[0],at=stamp(120);f.M.upsertSession({...s,messages:s.messages.concat({id:'genuine-local-message',role:'agent',engine:s.engine,status:'completed',text:'New MH activity, not an imported preview',createdAt:at,finishedAt:at}),lastActivityAt:at,updatedAt:at,rev:s.rev+1});
 assert.equal(order(f)[0],'codex:real-same-time');
});
