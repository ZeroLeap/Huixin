'use strict';
// Production recall handler/helpers and synthetic owner drafts only. No server,
// browser storage, providers, processes, file bytes or user configuration.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../v05/js/composer.js'),'utf8');
const json=value=>JSON.parse(JSON.stringify(value));
const section=(start,end)=>{const a=source.indexOf(start),b=source.indexOf(end,a);assert.ok(a>=0&&b>a,start);return source.slice(a,b);};
function response(){return{task:{id:'t1',sessionId:'s1',status:'cancelled',input:{text:'queued',attachments:['a_image','a_ref'],references:['a_ref']}},draft:{sessionId:'s1',text:'queued',attachments:[{id:'a_image',sessionId:'s1',name:'image.png',kind:'image',bytes:100,mime:'image/png'},{id:'a_ref',sessionId:'s1',name:'source.js',kind:'text',bytes:20,sourcePath:'source.js'}],references:['a_ref'],skillNames:['skill'],mcpServerNames:['mcp']}};}
function fixture(post=async()=>response()){
 const sessions={s1:{id:'s1',draft:'existing',draftAttachments:[]},s2:{id:'s2',draft:'other view draft'}},errors=[],posts=[],patches=[],toasts=[];
 let cancels=0;
 const M={session:id=>sessions[id],task:()=>({id:'t1',sessionId:'s1',status:'queued',input:response().task.input}),patchSession:async(id,patch)=>{patches.push({id,patch});Object.assign(sessions[id],patch);},cancelTask:async()=>{cancels++;},refreshTasks:async()=>{}};
 const MH={model:M,basename:s=>String(s||'').split('/').at(-1),toast:s=>toasts.push(s)};
 const env={window:{MH},Map,Set,Promise,console};vm.createContext(env);
 vm.runInContext(source.replace(/\}\)\(\);\s*$/, 'window.recallHelpers={recalledDraftState,readRecalledDraft,persistDraft,pendingRecalls,localDrafts,appliedRecalls,draftWrites};})();'),env);
 Object.assign(env,env.window.recallHelpers,{MH,M,opts:{sessionId:'s1'},thread:true,local:false,el:{isConnected:true},draftOwner:{},
  st:{files:[],refs:[],skillNames:[],mcpServerNames:[],sending:false},input:{value:'existing'},qBusy:{},getSession:()=>sessions.s1,queueBlocked:()=>false,
  setBusy:()=>{},renderQueue:()=>{},renderFiles:()=>{},renderBar:()=>{},setError:e=>errors.push(e),enc:encodeURIComponent});
 env.rememberDraft=()=>{const draft={text:env.input.value,owner:env.draftOwner,files:env.st.files.slice(),refs:env.st.refs.slice(),skillNames:env.st.skillNames.slice(),mcpServerNames:env.st.mcpServerNames.slice()};env.localDrafts.set('s1',draft);return draft;};
 env.setText=text=>{env.input.value=text;env.rememberDraft();};
 MH.api={post:async(url,body)=>{posts.push({url,body:json(body)});return post(url,body);}};
 MH.emit=(name,data)=>{if(name==='compose:queued-recalled')env.applyRecalledDraft(data);};
 vm.runInContext(section('    function applyRecalledDraft(', '    async function saveQueuedEdit(')+'\nthis.recall=recallQueued;this.applyRecalledDraft=applyRecalledDraft;',env);
 return{env,M,MH,sessions,posts,patches,errors,toasts,cancels:()=>cancels,recall:()=>env.recall('t1')};
}
test('actual recall restores image and project reference IDs and merges existing selections without generic cancellation or reupload',async()=>{
 const f=fixture();f.env.st.files=[{key:'local',file:{},name:'pending.txt',size:3,status:'pending'}];f.env.st.skillNames=['existing-skill'];
 await f.recall();assert.equal(f.cancels(),0);assert.equal(f.posts[0].url,'/api/tasks/t1/recall');assert.equal(f.posts[0].body.sessionId,'s1');
 assert.equal(f.posts[0].body.pendingFileCount,1);assert.equal(f.posts[0].body.pendingFileBytes,3);
 assert.equal(f.env.input.value,'queued\nexisting');assert.deepEqual(json(f.env.st.files.map(a=>a.id||a.key)),['local','a_image']);
 assert.equal(f.env.st.files[1].status,'ready');assert.deepEqual(json(f.env.st.refs.map(a=>a.id)),['a_ref']);
 assert.deepEqual(json(f.env.st.skillNames),['existing-skill','skill']);assert.deepEqual(json(f.env.st.mcpServerNames),['mcp']);
});
test('same immutable uploaded/reference IDs are restored once',async()=>{
 const f=fixture();f.env.st.files=[{key:'a_image',id:'a_image',name:'image.png',kind:'image',size:100,status:'ready'}];f.env.st.refs=[{id:'a_ref',path:'source.js',name:'source.js'}];
 await f.recall();assert.equal(f.env.st.files.length,1);assert.equal(f.env.st.refs.length,1);
 await f.recall();assert.equal(f.env.input.value,'queued\nexisting');assert.equal(f.env.st.files.length,1);assert.equal(f.env.st.refs.length,1);
});
test('definite failure keeps current text/files and permits a new explicit attempt',async()=>{
 const f=fixture(async()=>{throw Object.assign(Error('synthetic rejection'),{status:409});});const original={key:'original',name:'pending.png',size:2,status:'pending'};f.env.st.files=[original];
 await f.recall();assert.equal(f.env.input.value,'existing');assert.equal(f.env.st.files[0],original);assert.equal(f.env.pendingRecalls.size,0);assert.equal(f.cancels(),0);assert.match(f.errors[0],/synthetic rejection/);
});
test('unknown acknowledgement blocks stale draft persistence and explicit retry restores once',async()=>{
 let n=0;const f=fixture(async()=>{if(!n++)throw Object.assign(Error('synthetic response lost'),{status:0});return response();});
 await f.recall();assert.equal(f.env.pendingRecalls.get('s1').state,'unknown');assert.equal(f.env.input.value,'existing');
 await f.env.persistDraft('s1',f.env.rememberDraft());assert.equal(f.patches.length,0);
 f.env.input.value='typed while uncertain';await f.recall();assert.equal(f.env.input.value,'queued\ntyped while uncertain');assert.equal(f.env.pendingRecalls.size,0);assert.equal(f.posts.length,2);
});
test('foreign/missing metadata or false durable receipt is not presented as a successful recall',async()=>{
 for(const mode of ['foreign','missing','durability']){const r=response();if(mode==='foreign')r.draft.attachments[0].sessionId='s2';if(mode==='missing')r.draft.attachments.pop();if(mode==='durability')r.task.durability={persisted:false};
 const f=fixture(async()=>r);await f.recall();assert.equal(f.env.input.value,'existing');assert.equal(f.env.st.files.length,0);assert.equal(f.env.pendingRecalls.get('s1').state,'unknown');assert.equal(f.toasts.length,0);}
});
test('an off-screen completion restores only the origin cache and draft, preserving the other view',async()=>{
 let release,entered;const ready=new Promise(resolve=>entered=resolve),f=fixture(()=>{entered();return new Promise(resolve=>release=resolve);});
 const pending=f.recall();await ready;f.env.el.isConnected=false;f.env.localDrafts.set('s1',{...f.env.rememberDraft(),text:'later owner text'});
 release(response());await pending;const owner=f.env.localDrafts.get('s1');assert.equal(owner.text,'queued\nlater owner text');assert.equal(owner.files[0].id,'a_image');assert.equal(owner.refs[0].id,'a_ref');
 assert.equal(f.sessions.s2.draft,'other view draft');assert.equal(f.patches.at(-1).id,'s1');assert.equal(f.env.input.value,'existing');
});
test('selected attachments and integrations survive a successful text draft persistence',async()=>{
 const f=fixture();await f.recall();const draft=f.env.localDrafts.get('s1');await f.env.persistDraft('s1',draft);
 assert.equal(f.env.localDrafts.get('s1'),draft);assert.equal(draft.files[0].id,'a_image');assert.equal(draft.refs[0].id,'a_ref');
});
test('both UI withdrawal entry points use the same atomic recall and retry action',()=>{
 assert.match(source,/it\.id === 'recall'\) recallQueued\(id\)/);
 assert.match(source,/k === 'queue-edit' \|\| k === 'queue-recall-retry'\) recallQueued\(b\.dataset\.task\)/);
 assert.doesNotMatch(section('    async function recallQueued(', '    async function saveQueuedEdit('),/M\.cancelTask\(/);
});

function laneReceipt(){
 const r=response();
 r.task.sessionId='lane';
 r.task.input.attachments=['a_image']; // Older lane tasks may keep refs separately.
 r.draft.attachments[0].id='parent-image'; r.draft.attachments[1].id='parent-ref';
 r.draft.references=['parent-ref'];
 r.draft.attachmentBindings=[{sourceId:'a_ref',draftId:'parent-ref'},{sourceId:'a_image',draftId:'parent-image'}];
 return r;
}
function bindLane(f){
 f.M.queueScopeIds=()=>new Set(['s1','lane']);
 f.M.task=()=>({id:'t1',sessionId:'lane',status:'queued'});
}
test('group recall restores cloned attachments and references once while retaining edits after the click',async()=>{
 let release,entered;
 const ready=new Promise(resolve=>entered=resolve);
 const f=fixture(async()=>{entered();await new Promise(resolve=>release=resolve);return laneReceipt();});
 bindLane(f);
 const run=f.recall();await ready;
 f.env.input.value='typed later';await f.recall();assert.equal(f.posts.length,1);
 release();await run;
 assert.equal(f.env.input.value,'queued\ntyped later');
 assert.deepEqual(json(f.env.st.files.map(x=>x.id)),['parent-image']);
 assert.deepEqual(json(f.env.st.refs.map(x=>x.id)),['parent-ref']);
 assert.equal(f.env.pendingRecalls.size,0);
});
test('a missing, duplicate, swapped-reference or foreign lane binding stays unconfirmed until a valid replay',async()=>{
 for(const damage of [r=>delete r.draft.attachmentBindings,r=>{r.draft.attachmentBindings[0].sourceId='a_image';},
   r=>{r.draft.attachmentBindings[0].draftId='parent-image';},r=>{r.draft.references=['parent-image'];},
   r=>{r.draft.attachments[0].sessionId='another';}]){
   const broken=laneReceipt();damage(broken);
   let attempt=0;const f=fixture(async()=>attempt++?laneReceipt():broken);bindLane(f);
   await f.recall();
   assert.equal(f.env.input.value,'existing');
   assert.equal(f.env.pendingRecalls.get('s1').state,'unknown');
   assert.equal(f.toasts.length,0);
   f.env.st.recallError=true;
   await f.recall();
   assert.equal(f.env.input.value,'queued\nexisting');
   assert.equal(f.errors.at(-1),'');
   assert.equal(f.env.pendingRecalls.size,0);
 }
});

test('a withdrawn addressed lane retains its own recipient after the existing unrelated draft', async () => {
  const receipt = laneReceipt();
  const { task, draft } = receipt;
  task.memberId = 'b';
  task.memberSnapshot = { memberId: 'b', name: 'Antigravity' };
  task.groupTurn = { addressed: true };
  draft.text = '@Antigravity queued';
  const f = fixture(async () => receipt);
  f.MH.groupAddress = require('../v05/js/group-address');
  bindLane(f);
  await f.recall();
  assert.equal(f.env.input.value, 'existing\n@Antigravity queued');
  assert.equal(f.env.pendingRecalls.size, 0);
  draft.text = '@Codex queued';
  assert.throws(() => f.env.readRecalledDraft(receipt, 't1', 's1', 'lane'), { code: 'RECALL_ACK_UNKNOWN' });
});

test('an incompatible draft typed during withdrawal keeps the addressed task separately', async () => {
  const receipt = laneReceipt();
  Object.assign(receipt.task, { memberId: 'b', memberSnapshot: { memberId: 'b', name: 'Antigravity' }, groupTurn: { addressed: true } });
  receipt.draft.text = '@Antigravity queued';
  const saved = [];
  let refreshed = 0, renderedQueue = 0;
  const emitted = [];
  const f = fixture(async () => {
    f.env.input.value = '@Codex';
    // Exercise real in-place textOnly mutation on the same localDrafts object held before POST /recall.
    const existing = f.env.localDrafts.get('s1');
    if (existing) existing.text = '@Codex';
    else f.env.rememberDraft();
    return receipt;
  });
  bindLane(f);
  f.M.refreshTasks = async () => { refreshed++; };
  f.env.renderQueue = () => { renderedQueue++; };
  const origEmit = f.MH.emit;
  f.MH.emit = (name, data) => { emitted.push({ name, data }); origEmit(name, data); };
  f.MH.groupAddress = require('../v05/js/group-address');
  f.env.SP = { byId: () => ({ members: [{ id: 'a', name: 'Codex' }, { id: 'b', name: 'Antigravity' }] }) };
  f.env.retainStashedDraft = draft => saved.push(draft);
  f.env.st.recallError = true;
  await f.recall();
  assert.equal(f.env.input.value, '@Codex');
  assert.equal(f.env.st.files.length, 0);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].text, '@Antigravity queued');
  assert.equal(saved[0].files[0].id, 'parent-image');
  assert.equal(f.env.pendingRecalls.size, 0);
  assert.equal(f.errors.at(-1), '');
  assert.ok(renderedQueue >= 1, 'stashed group recall must re-render queue tray');
  assert.equal(refreshed, 1, 'stashed group recall must trigger M.refreshTasks()');
  const ev = emitted.find(e => e.name === 'compose:queued-recalled');
  assert.ok(ev, 'stashed group recall must emit compose:queued-recalled');
  assert.equal(ev.data.sessionId, 's1');
  assert.equal(ev.data.taskId, 't1');
  assert.equal(ev.data.stashed, true);
});

test('stashed addressed group recall immediately cancels task in real model.js and defeats stale in-flight task slices', async () => {
  const modelSource = fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8');
  const receipt = laneReceipt();
  Object.assign(receipt.task, { memberId: 'b', memberSnapshot: { memberId: 'b', name: 'Antigravity' }, groupTurn: { addressed: true } });
  receipt.draft.text = '@Antigravity queued';
  const listeners = new Map(), taskEvents = [], taskGets = [], replies = [];
  let resolveStale, resolveFresh;
  replies.push(
    new Promise(r => { resolveStale = r; }),
    new Promise(r => { resolveFresh = r; }),
  );
  const queuedTask = { id: 't1', sessionId: 'lane', status: 'queued', createdAt: '2026-12-01', memberId: 'b', input: receipt.task.input };
  const parentSession = { id: 's1', spaceId: 'sp1', project: '/proj', draft: 'existing', draftAttachments: [], groupLanes: { b: 'lane' } };
  const laneSession = { id: 'lane', parentSessionId: 's1', spaceId: 'sp1', project: '/proj', memberId: 'b', messages: [] };
  const modelMH = {
    on(name, cb) { const a = listeners.get(name) || []; a.push(cb); listeners.set(name, a); return () => {}; },
    emit(name, data) { if (name === 'tasks') taskEvents.push(data); for (const cb of listeners.get(name) || []) cb(data); },
    basename: s => String(s || '').split('/').at(-1),
    toast() {},
    groupAddress: require('../v05/js/group-address'),
    api: {
      async get(route) {
        if (route.startsWith('/api/state?sessionSummary=1')) {
          return { sessions: [parentSession, laneSession], tasks: { t1: { ...queuedTask } }, taskCount: 2, tasksTruncated: true };
        }
        if (route === '/api/health') return { noModelCalls: true };
        if (route === '/api/prompts') return { prompts: [] };
        if (route.startsWith('/api/tasks')) { taskGets.push(route); return replies.shift(); }
        return {};
      },
      async patch(route, body) {
        if (route === '/api/sessions/s1') { Object.assign(parentSession, body); return { ...parentSession, compact: true }; }
        return {};
      },
      async post(route) {
        if (route === '/api/tasks/t1/recall') {
          env.input.value = '@Codex';
          // Mirror real composer.js:2918 textOnly in-place mutation of localDrafts entry while /recall is in flight.
          env.rememberDraft({ deferSave: true, textOnly: true });
          return receipt;
        }
        throw new Error('unexpected POST ' + route);
      },
    },
  };
  const noop = () => {};
  vm.runInNewContext(modelSource, {
    window: { MH: modelMH }, console, document: { hidden: false, addEventListener: noop },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    requestAnimationFrame: noop, setTimeout: () => 1, clearTimeout: noop, setInterval: noop, clearInterval: noop,
  });
  const M = modelMH.model;
  for (const name of ['refreshSchedules', 'refreshConnections', 'refreshHarnesses', 'refreshCliVersions',
    'refreshSessions', 'refreshWorkflows', 'loadNativeSessions', 'loadAllGit']) M[name] = async () => {};
  await M.boot({ deferBackground: true });
  assert.equal(M.queueOf('s1').map(t => t.id).join(','), 't1');

  const env = { window: { MH: modelMH }, Map, Set, Promise, console };
  vm.createContext(env);
  vm.runInContext(source.replace(/\}\)\(\);\s*$/, 'window.recallHelpers={recalledDraftState,readRecalledDraft,persistDraft,pendingRecalls,localDrafts,appliedRecalls,draftWrites};})();'), env);
  const saved = [];
  let queueRenders = 0;
  Object.assign(env, env.window.recallHelpers, {
    MH: modelMH, M, opts: { sessionId: 's1' }, thread: true, local: false, el: { isConnected: true }, draftOwner: {},
    st: { files: [], refs: [], skillNames: [], mcpServerNames: [], sending: false }, input: { value: 'existing' },
    qBusy: {}, getSession: () => M.session('s1'), queueBlocked: () => false, setBusy: noop,
    renderQueue: () => { queueRenders++; }, renderFiles: noop, renderBar: noop, setError: noop, enc: encodeURIComponent,
    SP: { byId: () => ({ id: 'sp1', members: [{ id: 'a', name: 'Codex' }, { id: 'b', name: 'Antigravity' }] }) },
    retainStashedDraft: draft => { saved.push(draft); return 'stash-1'; },
  });
  env.rememberDraft = (optsDraft) => {
    if (optsDraft && optsDraft.textOnly) {
      const existing = env.localDrafts.get('s1');
      if (existing && existing.owner === env.draftOwner) {
        existing.text = env.input.value;
        return existing;
      }
    }
    const draft = { text: env.input.value, owner: env.draftOwner, files: env.st.files.slice(), refs: env.st.refs.slice(), skillNames: env.st.skillNames.slice(), mcpServerNames: env.st.mcpServerNames.slice() };
    env.localDrafts.set('s1', draft);
    return draft;
  };
  env.setText = text => { env.input.value = text; env.rememberDraft(); };
  vm.runInContext(section('    function applyRecalledDraft(', '    async function saveQueuedEdit(') + '\nthis.recall=recallQueued;this.applyRecalledDraft=applyRecalledDraft;', env);
  modelMH.on('compose:queued-recalled', env.applyRecalledDraft);

  // Start a stale in-flight bootstrap /api/tasks read before recalling.
  const staleRead = M.refreshTasks();
  assert.equal(taskGets.length, 1);
  taskEvents.length = 0;

  await env.recall('t1');

  // Immediate local transition + queue cleared + fresh /api/tasks opened + live draft untouched.
  assert.equal(env.input.value, '@Codex');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].text, '@Antigravity queued');
  assert.equal(M.task('t1').status, 'cancelled');
  assert.deepEqual(json(M.queueOf('s1')), []);
  assert.ok(taskEvents.length >= 1, 'real model.js must emit tasks on stashed recall');
  assert.ok(queueRenders >= 1, 'composer must re-render queue on stashed recall');
  assert.equal(taskGets.length, 2, 'stashed recall must trigger a fresh /api/tasks read past stale in-flight bootstrap read');

  // Stale pre-recall response resolving later must NOT revert t1 back to queued.
  resolveStale({ version: 'stale', tasks: [{ ...queuedTask }] });
  resolveFresh({ version: 'fresh', tasks: [{ ...queuedTask, status: 'cancelled' }] });
  await staleRead;
  await new Promise(r => setImmediate(r));
  assert.equal(M.task('t1').status, 'cancelled');
  assert.deepEqual(json(M.queueOf('s1')), []);
});
