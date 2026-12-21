'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function fixture(server){const calls=[],streams=[];const copy=v=>JSON.parse(JSON.stringify(v));const MH={emit(){},api:{get:async route=>{calls.push(route);if(route.startsWith('/api/sessions?')){const listed=server.rows;if(server.waitList)await server.waitList;return {sessions:listed.map(s=>({id:s.id,rev:s.rev,updatedAt:s.updatedAt,parentSessionId:s.parentSessionId||null,light:true})),summaries:listed.map(s=>({...s,messages:[],_summary:true,_messageCount:s.messages.length,_lastAgent:s.messages.at(-1)}))};}const pathname=route.split('?')[0],id=decodeURIComponent(pathname.split('/').at(-1)),row=server.rows.find(s=>s.id===id);if(server.fail===id)throw Object.assign(Error('temporary'),{status:503});if(!row)throw Object.assign(Error('gone'),{status:404});const snapshot=copy(row);if(server.waitId===id)await server.waitFor;return snapshot;},del:async route=>{const id=decodeURIComponent(route.split('?')[0].split("/").at(-1));server.rows=server.rows.filter(s=>s.id!==id&&s.parentSessionId!==id);return {ok:true};},qs:v=>'?'+new URLSearchParams(v),stream:(route,handlers)=>{streams.push({route,handlers});return()=>{};}}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/model.js'),'utf8'),{window:{MH},document:{hidden:false,addEventListener(){}},localStorage:{getItem:()=>null},sessionStorage:{getItem:()=>null,setItem(){},removeItem(){}},setTimeout:server.setTimeout || (() => {}),clearTimeout:server.clearTimeout || (() => {}),setInterval(){},clearInterval(){},console});return{M:MH.model,calls,streams};}
const row=(id,extra={})=>({id,title:id,project:'synthetic',rev:1,updatedAt:'2026-11-15T01:00:00Z',messages:[{id:'m-'+id,role:'agent',text:'FULL_PRIVATE_'+id,status:'completed'}],...extra});

test('opening a prefetched cold session transfers the body once, then streams from the actual read revision', async () => {
  const server = { rows: [row('a')] };
  const { M, calls, streams } = fixture(server);
  await M.refreshSessions();
  server.rows = [row('a', { rev: 3 })];
  const reading = M.hydrateSession('a');
  M.watch('a');
  M.watch('a');
  await reading;
  assert.equal(streams.length, 1);
  assert.match(streams[0].route, /[?&]knownRev=3(?:&|$)/);
  const h = streams[0].handlers;
  h['session-unchanged']({ id: 'a', rev: 3 });
  h['session-patch']({ id: 'a', baseRev: 3, rev: 4, session: { id: 'a', rev: 4 },
    messageIndex: 0, messageCount: 1, messages: [], deltas: [{ id: 'm-a', textAppend: '!' }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(M.session('a').messages[0].text, 'FULL_PRIVATE_a!');
  assert.equal(calls.filter(route => route.split('?')[0] === '/api/sessions/a').length, 1);
});

test('leaving a cold session cancels its delayed watch, and a failed prefetch falls back to full SSE', async () => {
  const server = { rows: [row('a'), row('b')] };
  const { M, streams } = fixture(server);
  await M.refreshSessions();
  const reading = M.hydrateSession('a');
  M.watch('a');
  M.unwatch();
  await reading;
  assert.equal(streams.length, 0);
  server.fail = 'b';
  const failed = M.hydrateSession('b');
  M.watch('b');
  await assert.rejects(failed, /temporary/);
  assert.equal(streams.length, 1);
  assert.doesNotMatch(streams[0].route, /knownRev/);
  streams[0].handlers.session({ session: row('b', { rev: 7 }) });
  assert.equal(M.session('b').rev, 7);
  assert.equal(M.sessionLoadState('b').error, null);
});

test('a directory poll does not read the same version twice during a cold open', async () => {
  let release;
  const server = { rows: [row('a')], waitId: 'a', waitFor: new Promise(r => { release = r; }) };
  const { M, calls } = fixture(server);
  await M.refreshSessions();
  const reading = M.hydrateSession('a');
  M.watch('a');
  const poll = M.refreshSessions();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([reading, poll]);
  assert.equal(calls.filter(route => route.split('?')[0] === '/api/sessions/a').length, 1);
  assert.ok(!M.session('a')._summary);
});

test('a stalled GET cannot prevent live updates, and its late result cannot reopen the stream', async () => {
  let release;
  const timers = new Set();
  const server = { rows: [row('a')], waitId: 'a', waitFor: new Promise(r => { release = r; }),
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); } };
  const { M, streams } = fixture(server);
  await M.refreshSessions();
  const reading = M.hydrateSession('a');
  M.watch('a');
  await Promise.resolve();
  assert.equal(streams.length, 0);
  assert.equal(timers.size, 1);
  [...timers][0]();
  assert.equal(streams.length, 1);
  assert.doesNotMatch(streams[0].route, /knownRev/);
  streams[0].handlers.session({ session: row('a', { rev: 7 }) });
  release();
  await reading;
  assert.equal(streams.length, 1);
  assert.equal(M.session('a').rev, 7);
  assert.equal(timers.size, 0);
});

test('status and action reads reuse live candidates while rechecking cards and revisions', () => {
  const { M } = fixture({});
  const messages = Array.from({ length: 8000 }, (_, i) => ({ id: 'm' + i, role: 'agent', status: 'completed' }));
  const current = messages.at(-1);
  Object.assign(current, { status: 'streaming', approvals: [{ id: 'x', status: 'pending' }] });
  const s = row('long', { busy: true, messages });
  const live = M.isLiveMessage;
  let visits = 0;
  M.isLiveMessage = m => { visits++; return live(m); };
  for (let i = 0; i < 10; i++) {
    assert.equal(M.sessionStatus(s).key, 'waiting');
    assert.equal(M.pendingApprovals(s).length, 1);
    assert.equal(M.pendingUserInputs(s).length + M.pendingInteractions(s).length, 0);
  }
  assert.ok(visits < 8200, 'full-history checks ' + visits);
  current.approvals[0].status = 'approved';
  assert.equal(M.sessionStatus(s).key, 'running');
  current.approvals[0].status = 'pending';
  current.status = 'completed';
  assert.equal(M.pendingApprovals(s).length, 0);
  messages[2].status = 'streaming';
  messages[2].userInputs = [{ id: 'q', status: 'pending' }];
  s.rev++;
  assert.equal(M.pendingUserInputs(s)[0].message.id, 'm2');
  s.messages = [];
  assert.equal(M.pendingUserInputs(s).length, 0);
});

test('a settled thread skips the history scan for pending previews but still shows locally queued rows', () => {
  const { M } = fixture({});
  const messages = [{ id: 'old', get role() { throw Error('unnecessary history scan'); } }];
  const s = row('done', { messages });
  M.tasks = [{ id: 't', sessionId: s.id, status: 'completed' }];
  assert.equal(M.threadMessages(s), messages);
  M.setWaitingSubmissions(s.id, [{ id: 'w', text: 'waiting' }]);
  assert.equal(M.threadMessages(s).at(-1).text, 'waiting');
  assert.equal(messages.length, 1);
});

test('a group can load a member before its directory entry while late or foreign replies are discarded', async () => {
  const groupOwner = { parentId: 'parent', memberId: 'member' };
  for (const scenario of ['valid', 'remapped', 'wrong-member']) {
    const parent = row('parent', { spaceId: 'space', groupLanes: { member: 'child' } });
    const memberId = scenario === 'wrong-member' ? 'other' : groupOwner.memberId;
    const child = row('child', { parentSessionId: parent.id, spaceId: parent.spaceId, memberId,
      groupLane: { parentSessionId: parent.id, memberId } });
    let release;
    const server = { rows: [child], waitId: child.id, waitFor: new Promise(resolve => { release = resolve; }) };
    const { M, calls } = fixture(server);
    const sessionReads = () => calls.filter(route => route.startsWith('/api/sessions'));
    M.upsertSession(parent);
    assert.equal(M.session(child.id), null);
    assert.equal(await M.hydrateSession(child.id, { groupOwner: { ...groupOwner, memberId: 'unrelated' } }), null);
    assert.deepEqual(sessionReads(), []);
    const pending = M.hydrateSession(child.id, { groupOwner });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sessionReads(), ['/api/sessions/child']);
    if (scenario === 'remapped') M.upsertSession({ ...parent, rev: 2, groupLanes: { member: 'replacement' } });
    release();
    const result = await pending;
    if (scenario === 'valid') {
      assert.equal(result.id, child.id);
      assert.equal(M.children.get(child.id).messages[0].id, child.messages[0].id);
    } else {
      assert.equal(result, null, scenario);
      assert.equal(M.session(child.id), null, scenario);
    }
  }
});
test('more than four cold histories remain metadata and selected full reads are single-flight without a whole-list fallback',async()=>{const server={rows:Array.from({length:9},(_,i)=>row('s'+i))},f=fixture(server);await f.M.refreshSessions();assert.equal(f.M.sessions.length,9);assert.ok(f.M.sessions.every(s=>s._summary===true&&s.messages.length===0));assert.equal(f.calls.filter(s=>/^\/api\/sessions\/[^/?]+$/.test(s.split('?')[0])).length,0);assert.equal(f.calls.some(s=>s==='/api/sessions?includeChildren=1'),false);const a=f.M.hydrateSession('s8'),b=f.M.hydrateSession('s8');await Promise.all([a,b]);assert.equal(f.calls.filter(s=>s.split('?')[0]==='/api/sessions/s8').length,1);assert.match(f.M.session('s8').messages[0].text,/FULL_PRIVATE_s8/);const full=f.M.session('s8');await f.M.refreshSessions();assert.equal(f.M.session('s8'),full);assert.equal(f.M.isDraftSession(f.M.session('s1')),false);assert.equal(f.M.lastAgent(f.M.session('s1')).status,'completed');});
test('failed selected hydration remains explicitly incomplete and retry succeeds; child metadata retains its owner',async()=>{const server={rows:[row('parent'),row('kid',{parentSessionId:'parent'})],fail:'kid'},f=fixture(server);await f.M.refreshSessions();assert.equal(f.M.children.get('kid').parentSessionId,'parent');await assert.rejects(f.M.hydrateSession('kid'),e=>e.status===503);assert.equal(f.M.session('kid')._summary,true);server.fail=null;await f.M.hydrateSession('kid');assert.equal(f.M.session('kid')._summary,undefined);assert.equal(f.M.session('kid').messages.length,1);});
test('a stale full read cannot overwrite a newer SSE copy',async()=>{const server={rows:[row('s1')]},f=fixture(server);await f.M.refreshSessions();let resolve;const original=f.M.hydrateSession;const full=row('s1');f.M.upsertSession({...full,rev:3,messages:[{id:'new',role:'agent',text:'new SSE'}]});server.rows=[{...full,rev:2}];await original('s1',{force:true});assert.equal(f.M.session('s1').rev,3);assert.equal(f.M.session('s1').messages[0].text,'new SSE');});

test('a selected read finishing after parent deletion cannot resurrect its child',async()=>{const server={rows:[row('parent'),row('kid',{parentSessionId:'parent'})]},f=fixture(server);await f.M.refreshSessions();let release;server.waitId='kid';server.waitFor=new Promise(r=>release=r);const pending=f.M.hydrateSession('kid');await new Promise(r=>setImmediate(r));await f.M.deleteSession('parent');release();assert.equal(await pending,null);assert.equal(f.M.session('parent'),null);assert.equal(f.M.session('kid'),null);});

test('an old watched child SSE callback cannot revive a child after parent deletion',async()=>{const server={rows:[row('parent'),row('kid',{parentSessionId:'parent'})]},f=fixture(server);await f.M.refreshSessions();f.M.watch('kid');const old=f.streams[0].handlers;await f.M.deleteSession('parent');old.session({session:row('kid',{parentSessionId:'parent',rev:5})});assert.equal(f.M.session('kid'),null);});

test('metadata with a real draft or pending child is not mislabeled as an empty idle session',()=>{const f=fixture({rows:[]}),parent={...row('parent'),title:'新会话',messages:[],_summary:true,_messageCount:0,_hasDraft:true},kid={...row('kid',{parentSessionId:'parent'}),messages:[],_summary:true,_messageCount:1,_lastAgent:{role:'agent',status:'streaming'},_pending:{approvals:1}};f.M.sessions=[parent];f.M.children.set('kid',kid);assert.equal(f.M.isDraftSession(parent),false);assert.equal(f.M.sessionStatus(parent).key,'waiting');});

test('a metadata poll started before parent deletion cannot revive its child',async()=>{const server={rows:[row('parent'),row('kid',{parentSessionId:'parent'})]},f=fixture(server);await f.M.refreshSessions();let release;server.waitList=new Promise(r=>release=r);const poll=f.M.refreshSessions();await new Promise(r=>setImmediate(r));await f.M.deleteSession('parent');release();await poll;assert.equal(f.M.session('parent'),null);assert.equal(f.M.session('kid'),null);});

test('a newer summary poll racing ahead during cold hydration never discards the full hydrated session', async () => {
  let release;
  const server = { rows: [row('a', { rev: 5, busy: true })], waitId: 'a', waitFor: new Promise(r => { release = r; }) };
  const { M, calls } = fixture(server);
  await M.refreshSessions();
  assert.equal(M.session('a')._summary, true);
  // Start cold hydration (captures snapshot at rev 5), then advance server summary to rev 8 mid-flight.
  const reading = M.hydrateSession('a');
  await new Promise(r => setImmediate(r));
  server.rows = [row('a', { rev: 8, busy: true })];
  await M.refreshSessions();
  assert.equal(M.session('a')._summary, true);
  assert.equal(M.session('a').rev, 8);
  assert.equal(calls.filter(r => r.split('?')[0] === '/api/sessions/a').length, 1, 'poll does not double-fetch while cold hydration is in flight');
  release();
  const hydrated = await reading;
  assert.equal(hydrated._summary, undefined);
  assert.equal(M.session('a')._summary, undefined, 'full session must replace higher-rev summary');
  assert.match(M.session('a').messages[0].text, /FULL_PRIVATE_a/);
});

test('owner null vs undefined mismatch never silently drops a hydrated session, and retry supersedes a stalled fetch', async () => {
  let releaseFirst;
  const server = { rows: [row('a', { rev: 2, parentSessionId: null, spaceId: null })], waitId: 'a', waitFor: new Promise(r => { releaseFirst = r; }) };
  const { M, calls } = fixture(server);
  M.sessions = [{ id: 'a', title: 'a', project: 'synthetic', rev: 2, _summary: true, messages: [] }];
  const hung = M.hydrateSession('a');
  await new Promise(r => setImmediate(r));
  // Mutate live summary to explicit null (e.g. from poll) while GET is in flight.
  M.sessions[0].parentSessionId = null;
  M.sessions[0].spaceId = null;
  // Retry supersedes the hung GET immediately without waiting for releaseFirst.
  server.waitId = null;
  const retried = await M.hydrateSession('a', { force: true, retry: true });
  assert.equal(retried._summary, undefined);
  assert.match(M.session('a').messages[0].text, /FULL_PRIVATE_a/);
  assert.equal(calls.filter(r => r.split('?')[0] === '/api/sessions/a').length, 2);
  releaseFirst();
  await hung;
  assert.equal(M.session('a')._summary, undefined);
});
