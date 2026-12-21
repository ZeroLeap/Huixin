'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

test('streaming group patches reuse unchanged collaboration observations from lane and mirror history', t => {
  const noop = () => {};
  const MH = { api: { enc: encodeURIComponent }, emit: noop, on: noop, actions: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/model.js'), 'utf8'), {
    window: { MH }, document: { addEventListener: noop }, localStorage: { getItem: () => null },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
  });
  const M = MH.model, count = 240, itemsPerTurn = 80;
  let historicalReads = 0;
  const observed = (id, status = 'running') => ({
    id, collaboration: { source:'codex-native', threadId:'native', senderThreadId:'native',
      observedOrder:1, receiverThreadIds:['child'], agentsStates:{child:{status}} },
  });
  const tools = index => Array.from({length:itemsPerTurn}, (_, i) => ({
    id:index + ':' + i, get collaboration() { historicalReads++; return null; }
  }));
  const originals = Array.from({length:count}, (_, i) => ({
    id:'m' + i, role:'agent', engine:'codex', nativeId:'native', status:'completed',
    execution:{items:i === count - 1 ? [observed('spawn')] : tools(i)}
  }));
  const mirrors = originals.map((m,i) => ({ ...m, id:'mirror' + i, laneSessionId:'lane', laneMessageId:m.id,
    execution:{items:i === count - 1 ? [observed('spawn')] : tools(i)} }));
  const lane = { id:'lane', rev:1, parentSessionId:'group', groupLane:{parentSessionId:'group'}, messages:originals };
  M.children.set(lane.id,lane);
  let group = { id:'group', rev:1, groupLanes:{a:'lane'}, messages:mirrors };
  assert.equal(M.agentProjection(group).native[0].state,'running');
  const baseReads = historicalReads, start = performance.now(), ids = mirrors.map(m => m.id);
  for (let rev = 2; rev <= 31; rev++) {
    const tail = { ...mirrors.at(-1), text:'update ' + rev,
      execution:{items:[{id:'done',collaboration:{...observed('done','completed').collaboration, observedOrder:rev}}]} };
    group = M.applySessionPatch(group,{ id:group.id,baseRev:rev-1,session:{...group,rev},messageIds:ids,messages:[tail] });
    const projection = M.agentProjection(group);
    assert.equal(projection.native.length,1);
    assert.equal(projection.native[0].state,'done');
    assert.equal(projection.native[0].observations.at(-1).observedOrder,rev);
  }
  t.diagnostic('240 history turns × 80 tools, original and mirror, 30 patches: ' +
    (performance.now()-start).toFixed(1) + ' ms; unchanged tool property reads: ' + (historicalReads-baseReads));
  assert.equal(historicalReads-baseReads,0);
  M.children.delete('lane');
  assert.equal(M.agentProjection(group).native[0].state,'done', 'mirrors still identify an unhydrated lane');
  assert.equal(historicalReads-baseReads,0);
});
