'use strict';
// Real model, synthetic requests only; no service, configuration or native reads.
const {test} = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
function fixture(post) {
  const calls = [], events = [], timers = [], noop = () => {};
  const MH = {on: noop, emit: e => events.push(e), state: {}, api: {post(route, body) {calls.push([route, body]); return post();}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8'), {window: {MH}, document: {addEventListener: noop}, localStorage: {getItem: () => null}, setInterval: noop, setTimeout: (fn, ms) => {timers.push({fn,ms});return timers.length;}, clearTimeout: noop, clearInterval: noop});
  return {M: MH.model, calls, events, timers};
}
test('an explicit default action coalesces concurrent calls and registers an ordinary project without changing settings', async () => {
  let resolve; const p = {id: 'default-a', path: 'D:/Synthetic/default', label: 'Default'};
  const f = fixture(() => new Promise(r => {resolve = r;})); f.M.settings.defaultProject = p.path;
  const a = f.M.ensureDefaultWorkspace(), b = f.M.ensureDefaultWorkspace();
  assert.equal(a,b); await Promise.resolve(); assert.equal(f.calls.length,1);
  assert.equal(f.calls[0][0], '/api/projects/default-workspace'); assert.equal(JSON.stringify(f.calls[0][1]), '{}');
  resolve({project: p, workingDirectory: p.path}); assert.equal(await a,p); await b;
  assert.equal(f.M.projects.length,1); assert.equal(f.M.settings.defaultProject,p.path);
  assert.deepEqual(f.events,['projects']); assert.equal('projectMode' in p,false);
});
test('inflight requests for different default settings do not share results or overwrite the current setting', async () => {
  const resolve=[]; const f=fixture(()=>new Promise(r=>resolve.push(r)));
  f.M.settings.defaultProject='/synthetic/a'; const a=f.M.ensureDefaultWorkspace(); await Promise.resolve();
  f.M.settings.defaultProject='/synthetic/b'; const b=f.M.ensureDefaultWorkspace(); await Promise.resolve();
  assert.notEqual(a,b); assert.equal(f.calls.length,2);
  resolve[0]({project:{id:'a',path:'/synthetic/a'}}); await assert.rejects(a,/设置已变化/);
  resolve[1]({project:{id:'b',path:'/synthetic/b'}}); assert.equal((await b).id,'b');
  assert.equal(f.M.projects.length,1); assert.equal(f.M.projects[0].id,'b');
});
test('the backend echoes the exact configured selection while resolving whitespace and dot path segments', async () => {
  const configured=' D:/Synthetic/nested/../default ';
  const f=fixture(async()=>({project:{id:'resolved',path:'D:/Synthetic/default'},configuredDefault:configured}));
  f.M.settings.defaultProject=configured; assert.equal((await f.M.ensureDefaultWorkspace()).path,'D:/Synthetic/default');
  assert.equal(f.M.settings.defaultProject,configured);
});
test('a timed out request releases its slot and a late result cannot add or replace the newly selected default', async () => {
  const resolve=[]; const f=fixture(()=>new Promise(r=>resolve.push(r)));
  const a=f.M.ensureDefaultWorkspace(); await Promise.resolve(); assert.equal(f.timers[0].ms,20000);
  f.timers[0].fn(); await assert.rejects(a,/超时/);
  const b=f.M.ensureDefaultWorkspace(); await Promise.resolve();
  resolve[1]({project:{id:'new',path:'/synthetic/default'}}); await b;
  resolve[0]({project:{id:'late',path:'/synthetic/late'}}); for(let i=0;i<10;i++)await Promise.resolve();
  assert.equal(f.M.projects.length,1); assert.equal(f.M.projects[0].id,'new'); assert.equal(f.calls.length,2);
});
test('a previously registered project keeps its current metadata and the next explicit action does not reuse a stale result', async () => {
  const p = {id:'existing',path:'/synthetic/default',label:'Current label'};
  const f=fixture(async()=>({project:{...p,label:'Old response label'}})); f.M.projects=[p];
  assert.equal(await f.M.ensureDefaultWorkspace(),p); assert.equal(await f.M.ensureDefaultWorkspace(),p);
  assert.equal(f.calls.length,2); assert.equal(f.M.projects.length,1); assert.deepEqual(f.events,[]);
});
test('invalid or archived responses fail visibly, leave projects intact and release the request for retry', async () => {
  for (const project of [null, {id:'x',path:'relative'}, {id:'x',path:'/valid',archived:true}, {id:'x',path:'/valid',trashedAt:'now'}]) {
    let good=false; const f=fixture(async()=>({project:good?{id:'ok',path:'/synthetic/good'}:project}));
    await assert.rejects(f.M.ensureDefaultWorkspace(), /默认项目/); assert.equal(f.M.projects.length,0);
    good=true; assert.equal((await f.M.ensureDefaultWorkspace()).id,'ok'); assert.equal(f.calls.length,2);
  }
});
