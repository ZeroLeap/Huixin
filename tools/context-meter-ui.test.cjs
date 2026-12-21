'use strict';
// Pure production projection. Browser interaction and real HTTP acceptance are separate.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const file=path.join(__dirname,'../v05/js/context-meter.js');
function fixture(model={}){const MH={esc:s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;'),model};vm.runInNewContext(fs.readFileSync(file,'utf8'),{window:{MH},Number,Date,Set,Map,console});return MH.contextMeter;}
const binding={engine:'pi',nativeSessionId:'native-a',model:'model-a',sourceConnectionId:'source-a',sourceConnectionRevision:3,accountConnectionId:null,project:'C:/synthetic/project'};
function context(extra={}){return{...binding,usedTokens:5000,capacityTokens:10000,source:'pi_sdk_estimate',estimated:true,capacitySource:'source_configured',capacityVerified:false,providerCapacityTokens:null,observedAt:'2026-10-31T01:00:00.000Z',...extra};}
function args(messages=[]){return{engine:'pi',model:'model-a',sourceConnectionId:'source-a',sourceConnectionRevision:3,project:binding.project,session:{id:'s-a',engine:'pi',model:'model-a',project:binding.project,accountConnectionId:null,nativeIds:{pi:'native-a'},messages}};}
function agent(extra={}){return{id:'m-a',role:'agent',engine:'pi',model:'model-a',sourceConnectionId:'source-a',sourceConnectionRevision:3,status:'completed',contextUsage:context(),...extra};}
test('new draft and team keep an independent unknown meter without invented token usage',()=>{const api=fixture();assert.equal(api.project({engine:'pi'}).percent,null);const team=api.project({...args([agent()]),team:true});assert.equal(team.percent,null);assert.equal(team.reason,'team');});
test('current binding uses measured occupancy and configured capacity, never provider validation',()=>{const r=fixture().project(args([agent()]));assert.equal(r.percent,50);assert.equal(r.context.remainingTokens,5000);assert.equal(r.context.estimated,true);assert.equal(r.context.capacityVerified,false);assert.equal(r.context.providerCapacityTokens,null);});
test('known zero differs from unknown for context and cache counters',()=>{const api=fixture(),r=api.project(args([agent({contextUsage:context({usedTokens:0}),usage:{inputTokens:0,outputTokens:0,cachedInputTokens:0}})]));assert.equal(r.percent,0);assert.equal(r.usage.cachedInputTokens,0);assert.equal(r.usage.cacheWriteInputTokens,null);const unknown=api.project(args([agent({contextUsage:context({usedTokens:null})})]));assert.equal(unknown.percent,null);});

test('turn totals match the usage page across native input conventions and incomplete Pi receipts', () => {
  const MH = { esc: String, model: {}, actions: {}, views: {}, on() {} };
  const sandbox = vm.createContext({ window: { MH }, Number, Date, Set, Map, console });
  for (const name of ['context-meter.js', 'view-usage.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8'), sandbox);
  }
  const meter = MH.contextMeter;
  const bill = { inputTokens: 570000, cachedInputTokens: 1220000, cacheWriteInputTokens: 0,
    outputTokens: 15400, reasoningOutputTokens: 6970, totalTokens: 1805400, usageSource: 'native_result' };
  for (const usage of [bill, { ...bill, inputIncludesCached: false },
    { ...bill, inputTokens: 1790000, usageSource: 'codex_turn_total' }]) {
    const result = meter.project(args([agent({ usage })]));
    assert.equal(result.context.usedTokens, 5000);
    assert.equal(result.usage.promptInputTokens, 1790000);
    assert.equal(result.usage.freshInputTokens, 570000);
    assert.equal(result.usage.totalTokens, 1805400);
    const html = meter.body(result);
    assert.match(html, /输入合计（含缓存）<\/span><b title="1,790,000">1.79M/);
    assert.match(html, /未缓存输入<\/span><b title="570,000">570k/);
    assert.match(html, /其中推理输出/);
    assert.match(html, /上下文采样/);
  }
  const pi = { inputTokens: 500, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 100,
    usageSource: 'pi_turn', usageComplete: false, inputIncludesCached: false };
  const missing = meter.project(args([agent({ usage: pi })]));
  assert.equal(missing.usage.cachedInputTokens, null);
  assert.equal(missing.usage.promptInputTokens, null);
  assert.match(meter.body(missing), /仅部分用量/);
  const observed = { ...pi, usageComplete: true, cacheAccounting: { version: 1, basis: 'provider_request_observer',
    requestCount: 1, coverageComplete: true, complete: true, promptKnown: true, readKnown: true, writeKnown: true,
    freshKnown: true, promptInputTokens: 500, freshInputTokens: 500, cachedInputTokens: 0, cacheWriteInputTokens: 0 } };
  const knownZero = meter.project(args([agent({ usage: observed })]));
  assert.equal(knownZero.usage.cachedInputTokens, 0);
  assert.equal(knownZero.usage.promptInputTokens, 500);
});
test('effective SDK fallback capacity is labelled configured, not a proven service maximum',()=>{const r=fixture().project(args([agent({contextUsage:context({capacitySource:'mh_fallback',capacityTokens:32768})})]));assert.ok(r.percent>0);assert.equal(r.context.capacitySource,'mh_fallback');assert.equal(r.context.providerCapacityTokens,null);});
test('billing totals are never summed or used as context occupancy and cache ratio is not invented',()=>{const r=fixture().project(args([agent({id:'older',usage:{inputTokens:100,outputTokens:10,totalTokens:110}}),agent({id:'new',contextUsage:null,usage:{inputTokens:2,outputTokens:3,totalTokens:999,cachedInputTokens:200,inputIncludesCached:false}})]));assert.equal(r.percent,null);assert.equal(r.usage.totalTokens,999);assert.equal(r.usage.inputTokens,2);assert.equal(r.usage.cachedInputTokens,200);assert.equal(r.usage.cacheHitPercent,undefined);});
test('native identity, model, source revision, account and project mismatches cannot borrow context or its bill',()=>{const api=fixture();for(const extra of[{nativeSessionId:'other'},{model:'other'},{sourceConnectionId:'other'},{sourceConnectionRevision:4},{accountConnectionId:'other'},{project:'C:/other'}]){const r=api.project(args([agent({contextUsage:context(extra),usage:{totalTokens:99}})]));assert.equal(r.percent,null,JSON.stringify(extra));assert.equal(r.usage,null);}});
test('switching model hides old context and billing of another selected model',()=>{const r=fixture().project({...args([agent({usage:{totalTokens:99}})]),model:'selected-new'});assert.equal(r.percent,null);assert.equal(r.usage,null);});
test('new messages mark the previous sample stale without mislabelling it current',()=>{const r=fixture().project(args([agent(),{id:'u-new',role:'user',text:'new request'}]));assert.equal(r.percent,50);assert.equal(r.stale,true);assert.equal(r.context.observedAt,'2026-10-31T01:00:00.000Z');});
test('missing or invalid capacity keeps percentage unknown and over-capacity keeps actual figures',()=>{const api=fixture();for(const n of[null,0,-1,Infinity,NaN])assert.equal(api.project(args([agent({contextUsage:context({capacityTokens:n})})])).percent,null);const r=api.project(args([agent({contextUsage:context({usedTokens:11000})})]));assert.equal(r.percent,110);assert.equal(r.context.remainingTokens,0);});
test('last selected-engine round is isolated from other engines and partial usage remains partial',()=>{const r=fixture().project(args([agent({usage:{inputTokens:23,usageComplete:false,usageSource:'pi_turn'}}),{id:'other',role:'agent',engine:'codex',usage:{totalTokens:9000}}]));assert.equal(r.usage.inputTokens,23);assert.equal(r.usage.usageComplete,false);assert.equal(r.percent,50);});
test('a strictly bound native sample can confirm a resolved default model for that same bill',()=>{const a=args([agent({model:null,usage:{inputTokens:23,totalTokens:25}})]);a.model=null;a.session.model=null;const r=fixture().project(a);assert.equal(r.model,'model-a');assert.equal(r.percent,50);assert.equal(r.usage.inputTokens,23);});
test('a conflicting explicit turn identity cannot donate a context sample',()=>{const r=fixture().project(args([agent({turnId:'turn-a',contextUsage:context({turnId:'turn-other'})})]));assert.equal(r.context,null);assert.equal(r.percent,null);});
test('a final confirmed model cannot reuse an earlier context snapshot from the requested model',()=>{const r=fixture().project(args([agent({model:'confirmed-other',contextUsage:context(),usage:{totalTokens:23}})]));assert.equal(r.context,null);assert.equal(r.percent,null);assert.equal(r.usage,null);});
test('a new Pi draft shows only the exact server-resolved configured capacity, never occupancy',()=>{const a=args();delete a.session;a.piContextPolicyMeta={status:'ready',models:[{sourceConnectionId:'source-a',sourceConnectionRevision:3,modelId:'model-a',error:null,effective:{contextWindow:128000,capacitySource:'model_catalog',providerValidated:false}}]};const api=fixture(),r=api.project(a);assert.equal(r.context.capacityTokens,128000);assert.equal(r.context.usedTokens,null);assert.equal(r.percent,null);assert.equal(r.context.capacityVerified,false);assert.equal(api.project({...a,sourceConnectionRevision:2}).context,null);assert.equal(api.project({...a,model:'nearby-name'}).context,null);});
test('current policy metadata never overwrites the frozen measurement of an existing native session',()=>{const a=args([agent()]);a.piContextPolicyMeta={status:'ready',models:[{sourceConnectionId:'source-a',sourceConnectionRevision:3,modelId:'model-a',effective:{contextWindow:999999,capacitySource:'user_override'}}]};const r=fixture().project(a);assert.equal(r.context.capacityTokens,10000);assert.equal(r.percent,50);});
function modelFixture(get){const listeners=new Map(),calls=[],noop=()=>{};const MH={emit:(e,...args)=>{for(const fn of listeners.get(e)||[])fn(...args);},on:(e,fn)=>{listeners.set(e,[...(listeners.get(e)||[]),fn]);return noop;},api:{get:async url=>{calls.push(url);return get(url);}}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/model.js'),'utf8'),{window:{MH},document:{hidden:false,addEventListener:noop},localStorage:{getItem:()=>null},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,console});return{MH,M:MH.model,calls};}
test('Pi policy metadata is cache-only on repeated reads and shares an in-flight GET',async()=>{let release;const f=modelFixture(()=>new Promise(resolve=>{release=resolve;}));f.M.modelSources=[{id:'source-a',revision:3}];const a=f.M.loadPiContextPolicyMeta(),b=f.M.loadPiContextPolicyMeta();assert.strictEqual(a,b);await Promise.resolve();assert.deepEqual(f.calls,['/api/pi/context-policy']);release({models:[],policy:{contextWindow:null}});await a;await f.M.loadPiContextPolicyMeta();assert.equal(f.calls.length,1);});
test('Pi metadata invalidates on policy/source revisions and retires a late former response',async()=>{const pending=[],f=modelFixture(()=>new Promise(resolve=>pending.push(resolve)));f.M.modelSources=[{id:'source-a',revision:3}];const old=f.M.loadPiContextPolicyMeta();await Promise.resolve();f.M.modelSources=[{id:'source-a',revision:4}];f.MH.emit('modelSources');assert.equal(f.M.piContextPolicyMeta.status,'idle');const fresh=f.M.loadPiContextPolicyMeta();await Promise.resolve();pending[1]({models:[{modelId:'fresh'}],policy:{}});await fresh;pending[0]({models:[{modelId:'old'}],policy:{}});await old;assert.equal(f.M.piContextPolicyMeta.models[0].modelId,'fresh');f.M.settings.piContextPolicy={contextWindow:64000};f.MH.emit('settings');assert.equal(f.M.piContextPolicyMeta.status,'idle');assert.equal(f.calls.length,2);});
test('metadata failures remain unknown without automatic mount retries',async()=>{const f=modelFixture(()=>{throw Error('Synthetic unavailable metadata');});await f.M.loadPiContextPolicyMeta();assert.equal(f.M.piContextPolicyMeta.status,'error');await f.M.loadPiContextPolicyMeta();assert.equal(f.calls.length,1);});

test('Antigravity effort-variant selection matches base native model with confirmed effort while rejecting other efforts',()=>{
  const api=fixture();
  const base={engine:'antigravity',nativeSessionId:'agy-native',model:'gemini-4-neon',sourceConnectionId:null,sourceConnectionRevision:null,accountConnectionId:'local-native',project:'C:/synthetic/project'};
  const msg={id:'m-agy',role:'agent',engine:'antigravity',model:'gemini-4-neon',confirmedModel:'gemini-4-neon',confirmedEffort:'xhigh',effort:'xhigh',status:'completed',
    contextUsage:{...base,usedTokens:319083,capacityTokens:1048576,source:'acp_usage_update',estimated:false,capacitySource:'engine_reported',capacityVerified:false,providerCapacityTokens:null,observedAt:'2026-11-22T15:00:00.000Z'},
    usage:{inputTokens:181610,outputTokens:40243,totalTokens:5563626,cachedInputTokens:5341773,inputIncludesCached:false,usageComplete:true,usageSource:'native_result'}};
  const session={id:'s-agy',engine:'antigravity',model:'gemini-4-neon-xhigh',project:base.project,accountConnectionId:'local-native',nativeIds:{antigravity:'agy-native'},messages:[msg]};
  const ok=api.project({engine:'antigravity',model:'gemini-4-neon-xhigh',sourceConnectionId:null,sourceConnectionRevision:null,project:base.project,session});
  assert.equal(ok.reason,'sample');
  assert.equal(ok.context.usedTokens,319083);
  assert.equal(ok.context.capacityTokens,1048576);
  assert.ok(Math.abs(ok.percent - 30.43) < 0.1);
  assert.equal(ok.usage.totalTokens,5563626);
  const switched=api.project({engine:'antigravity',model:'gemini-4-neon-high',sourceConnectionId:null,sourceConnectionRevision:null,project:base.project,session});
  assert.equal(switched.context,null);
  assert.equal(switched.percent,null);
});

function groupFixture() {
  const members = ['Alpha', 'Beta', 'Gamma'].map(name => ({
    id: 'member-' + name, name, engine: 'antigravity', model: 'shared-model',
  }));
  const parent = { id: 'group', spaceId: 'space', project: 'C:/synthetic/group', engine: 'antigravity',
    groupLanes: {}, messages: [] };
  const lanes = new Map();
  function assignLane(member, used, cached) {
    const nativeId = 'native-' + member.id;
    const message = { id: 'reply-' + member.id, role: 'agent', engine: member.engine, model: member.model,
      turnId: 'turn-' + member.id, status: 'completed', usage: { inputTokens: 9000, cachedInputTokens: cached } };
    message.contextUsage = { engine: member.engine, model: member.model, nativeSessionId: nativeId,
      turnId: message.turnId, project: parent.project, usedTokens: used, capacityTokens: 10000,
      source: member.engine === 'codex' ? 'codex_context_capacity' : 'acp_usage_update', capacitySource: 'engine_reported' };
    const lane = { id: 'lane-' + member.id, spaceId: parent.spaceId, parentSessionId: parent.id, memberId: member.id,
      groupLane: { parentSessionId: parent.id, memberId: member.id }, project: parent.project,
      engine: member.engine, model: member.model, nativeId, nativeIds: { [member.engine]: nativeId }, messages: [message] };
    parent.groupLanes[member.id] = lane.id;
    lanes.set(lane.id, lane);
    return lane;
  }
  const alpha = assignLane(members[0], 1000, 0);
  const beta = assignLane(members[1], 7000, 4500);
  const api = fixture({ session: id => lanes.get(id) || null });
  function read(memberId = null, selectedBinding) {
    const selected = members.find(member => member.id === memberId) || members[0];
    return api.project({ session: parent, groupMembers: members, memberId, selectedBinding,
      engine: selected.engine, model: selected.model, project: parent.project });
  }
  return { api, parent, alpha, beta, members, read, assignLane };
}

test('group broadcast lists distinct member windows and keeps an unstarted member unknown', () => {
  const { api, members, read } = groupFixture();
  const result = read();
  assert.equal(result.reason, 'group');
  assert.equal(result.percent, null);
  assert.equal(result.usage, null);
  assert.deepEqual(Array.from(result.members, row => [row.id, row.percent]), [
    [members[0].id, 10], [members[1].id, 70], [members[2].id, null],
  ]);
  const html = api.body(result);
  for (const member of members) assert.ok(html.includes(member.name));
});

test('switching between members on the same engine and model reads only their own window and cache receipt', () => {
  const { parent, alpha, beta, members, read } = groupFixture();
  for (const [member, percent, cached] of [[members[0], 10, 0], [members[1], 70, 4500], [members[0], 10, 0]]) {
    const result = read(member.id);
    assert.equal(result.percent, percent);
    assert.equal(result.usage.cachedInputTokens, cached);
  }
  parent.messages.push({ ...alpha.messages[0], id: 'owner-reply' });
  assert.equal(read(members[2].id).context, null);
  assert.equal(read(members[2].id).usage, null);
  beta.messages[0].contextUsage.nativeSessionId = alpha.nativeId;
  assert.equal(read(members[1].id).context, null);
  assert.equal(read(members[1].id).usage, null);
});

test('Codex capacity-only receipts leave occupancy unknown while preserving the member cache counter', () => {
  const { assignLane, members, read } = groupFixture();
  const codex = { id: 'review', name: 'Reviewer', engine: 'codex', model: 'review-model' };
  members.push(codex);
  assignLane(codex, null, 8200);
  const member = read(codex.id);
  assert.equal(member.percent, null);
  assert.equal(member.context.usedTokens, null);
  assert.equal(member.context.capacityTokens, 10000);
  assert.equal(member.usage.cachedInputTokens, 8200);
  const row = read().members.find(entry => entry.id === codex.id);
  assert.equal(row.percent, null);
  assert.equal(row.context.capacityTokens, 10000);
});

test('a selected draft model change retires a group member sample for the previous model', () => {
  const { members, read } = groupFixture();
  const selected = members[0];
  assert.equal(read(selected.id, selected).percent, 10);
  const switched = read(selected.id, { ...selected, model: 'another-model' });
  assert.equal(switched.percent, null);
  assert.equal(switched.usage, null);
});

test('before any lanes exist a directly addressed parent sample belongs only to its recorded member', () => {
  const { parent, alpha, members, read } = groupFixture();
  const [first, second] = members;
  parent.groupLanes = {};
  Object.assign(parent, { memberId: first.id, nativeIds: alpha.nativeIds, model: first.model });
  parent.messages = [{ ...alpha.messages[0], memberId: first.id },
    { ...alpha.messages[0], id: 'sibling', memberId: second.id, contextUsage: { ...alpha.messages[0].contextUsage, usedTokens: 8000 } }];
  assert.equal(read(first.id).percent, 10);
  assert.equal(read(second.id).percent, null);
  assert.equal(read(second.id).usage, null);
});

test('default-model members can use an engine-confirmed default turn only on their exact binding', () => {
  const { members, alpha, read } = groupFixture();
  const selected = { ...members[0], model: null };
  const message = alpha.messages[0];
  Object.assign(message, { requestedModel: null, confirmedModel: message.model });
  const measured = read(selected.id, selected);
  assert.equal(measured.model, message.model);
  assert.equal(measured.percent, 10);
  for (const changed of [{ requestedModel: message.model }, { confirmedModel: 'other-model' },
    { contextUsage: { ...message.contextUsage, nativeSessionId: 'foreign-native' } }]) {
    const original = { ...message };
    Object.assign(message, changed);
    const result = read(selected.id, selected);
    assert.equal(result.context, null);
    assert.equal(result.usage, null);
    Object.assign(message, original);
  }
});

test('Codex codex_last_usage reports real occupancy and omits Pi-only unknown compaction rows on Codex and Antigravity', () => {
  const api = fixture();
  const codexBase = { engine: 'codex', nativeSessionId: 'codex-n', model: 'gpt-6.2-astra', sourceConnectionId: null, sourceConnectionRevision: null, accountConnectionId: 'local-native', project: 'C:/synthetic/project' };
  const codexMsg = {
    id: 'm-codex', role: 'agent', engine: 'codex', model: 'gpt-6.2-astra', status: 'completed',
    contextUsage: { ...codexBase, usedTokens: 117478, capacityTokens: 258400, source: 'codex_last_usage', estimated: false, capacitySource: 'engine_reported', observedAt: '2026-12-03T01:00:00.000Z' },
    usage: { inputTokens: 2500000, outputTokens: 2200, totalTokens: 2502200, cachedInputTokens: 2490000, cacheWriteInputTokens: 0, reasoningOutputTokens: 204 },
  };
  const codexRes = api.project({ engine: 'codex', model: 'gpt-6.2-astra', sourceConnectionId: null, sourceConnectionRevision: null, project: codexBase.project, session: { id: 's-codex', engine: 'codex', model: 'gpt-6.2-astra', project: codexBase.project, accountConnectionId: 'local-native', nativeIds: { codex: 'codex-n' }, messages: [codexMsg] } });
  assert.equal(codexRes.reason, 'sample');
  assert.equal(codexRes.context.usedTokens, 117478);
  assert.equal(codexRes.context.remainingTokens, 140922);
  assert.ok(Math.abs(codexRes.percent - 45.46) < 0.1);
  const codexHtml = api.body(codexRes);
  assert.match(codexHtml, /Codex 引擎报告（末次调用）/);
  assert.match(codexHtml, /剩余空间/);
  assert.doesNotMatch(codexHtml, /配置压缩缓冲区|自动压缩触发点/);

  const agyBase = { engine: 'antigravity', nativeSessionId: 'agy-n', model: 'gemini-4-neon', sourceConnectionId: null, sourceConnectionRevision: null, accountConnectionId: 'local-native', project: 'C:/synthetic/project' };
  const agyRes = api.project({ engine: 'antigravity', model: 'gemini-4-neon', sourceConnectionId: null, sourceConnectionRevision: null, project: agyBase.project, session: { id: 's-agy', engine: 'antigravity', model: 'gemini-4-neon', project: agyBase.project, accountConnectionId: 'local-native', nativeIds: { antigravity: 'agy-n' }, messages: [{ id: 'm-agy', role: 'agent', engine: 'antigravity', model: 'gemini-4-neon', status: 'completed', contextUsage: { ...agyBase, usedTokens: 49000, capacityTokens: 1048576, source: 'acp_usage_update', estimated: false, capacitySource: 'engine_reported' } }] } });
  const agyHtml = api.body(agyRes);
  assert.doesNotMatch(agyHtml, /配置压缩缓冲区|自动压缩触发点/);
  assert.match(agyHtml, /引擎暂未返回本回合用量明细/);
  assert.doesNotMatch(agyHtml, /is-unknown"><span>输入合计/);
});

test('streaming turn with live context update preserves latest matching completed turn billing without unknown wall', () => {
  const MH = { esc: String, model: {}, actions: {}, views: {}, on() {} };
  const sandbox = vm.createContext({ window: { MH }, Number, Date, Set, Map, console });
  for (const name of ['context-meter.js', 'view-usage.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8'), sandbox);
  }
  const meter = MH.contextMeter;
  const base = { engine: 'antigravity', nativeSessionId: 'agy-live', model: 'gemini-4-neon', sourceConnectionId: null, sourceConnectionRevision: null, accountConnectionId: 'local-native', project: 'C:/synthetic/project' };
  const prevDone = {
    id: 'm-prev', role: 'agent', engine: 'antigravity', model: 'gemini-4-neon', confirmedModel: 'gemini-4-neon', confirmedEffort: 'xhigh', effort: 'xhigh', status: 'completed',
    contextUsage: { ...base, usedTokens: 306652, capacityTokens: 1048576, source: 'acp_usage_update', estimated: false, capacitySource: 'engine_reported', observedAt: '2026-12-03T12:31:37.242Z' },
    usage: { inputTokens: 45852, outputTokens: 9206, totalTokens: 5163509, cachedInputTokens: 5108451, cacheWriteInputTokens: 0, reasoningOutputTokens: 5544, inputIncludesCached: false, usageComplete: true, usageSource: 'native_result' },
  };
  const liveStreaming = {
    id: 'm-live', role: 'agent', engine: 'antigravity', model: 'gemini-4-neon', confirmedModel: 'gemini-4-neon', confirmedEffort: 'xhigh', effort: 'xhigh', status: 'streaming',
    contextUsage: { ...base, usedTokens: 321600, capacityTokens: 1048576, source: 'acp_usage_update', estimated: false, capacitySource: 'engine_reported', observedAt: '2026-12-03T12:50:40.000Z' },
    usage: null,
  };
  const session = { id: 's-agy', engine: 'antigravity', model: 'gemini-4-neon-xhigh', project: base.project, accountConnectionId: 'local-native', nativeIds: { antigravity: 'agy-live' }, messages: [prevDone, liveStreaming] };
  const res = meter.project({ engine: 'antigravity', model: 'gemini-4-neon-xhigh', sourceConnectionId: null, sourceConnectionRevision: null, project: base.project, session });
  assert.equal(res.context.usedTokens, 321600);
  assert.equal(res.streaming, true);
  assert.equal(res.usageOrigin, 'previous_turn');
  assert.equal(res.usage.totalTokens, 5163509);
  assert.equal(res.usage.promptInputTokens, 5154303);
  const html = meter.body(res);
  assert.match(html, /上一已完成回合用量/);
  assert.match(html, /本回合进行中，完成后更新/);
  assert.match(html, /5.16M/);
  assert.doesNotMatch(html, /<b>未知<\/b>/);

  // First streaming turn with no prior completed bill renders one concise pending note, never 6 unknown rows
  const firstSession = { ...session, messages: [liveStreaming] };
  const firstRes = meter.project({ engine: 'antigravity', model: 'gemini-4-neon-xhigh', sourceConnectionId: null, sourceConnectionRevision: null, project: base.project, session: firstSession });
  assert.equal(firstRes.usage, null);
  const firstHtml = meter.body(firstRes);
  assert.match(firstHtml, /本回合进行中，结束后显示用量明细/);
  assert.doesNotMatch(firstHtml, /<b>未知<\/b>/);

  // Prior turn from a different effort/model cannot be borrowed during streaming
  const otherEffortPrev = { ...prevDone, confirmedEffort: 'high', effort: 'high' };
  const mismatchSession = { ...session, messages: [otherEffortPrev, liveStreaming] };
  const mismatchRes = meter.project({ engine: 'antigravity', model: 'gemini-4-neon-xhigh', sourceConnectionId: null, sourceConnectionRevision: null, project: base.project, session: mismatchSession });
  assert.equal(mismatchRes.usage, null);
});

test('configured agentDefaults autoCompactTokens shows concise trigger countdown inside context-meter popover only when enabled', () => {
  const MH = { esc: String, model: { settings: { agentDefaults: { antigravity: { autoCompactTokens: 200000 } } } }, actions: {}, views: {}, on() {} };
  const sandbox = vm.createContext({ window: { MH }, Number, Date, Set, Map, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js/context-meter.js'), 'utf8'), sandbox);
  const meter = MH.contextMeter;
  const base = { engine: 'antigravity', nativeSessionId: 'agy-auto', model: 'gemini-4-neon', sourceConnectionId: null, sourceConnectionRevision: null, accountConnectionId: 'local-native', project: 'C:/synthetic/project' };
  const below = meter.project({
    engine: 'antigravity', model: 'gemini-4-neon', project: base.project,
    session: { id: 's-1', engine: 'antigravity', model: 'gemini-4-neon', project: base.project, accountConnectionId: 'local-native', nativeIds: { antigravity: 'agy-auto' }, messages: [{ id: 'm1', role: 'agent', engine: 'antigravity', model: 'gemini-4-neon', status: 'completed', contextUsage: { ...base, usedTokens: 120000, capacityTokens: 1048576, source: 'acp_usage_update' } }] },
  });
  assert.equal(below.configuredAutoCompactTokens, 200000);
  assert.match(meter.body(below), /距自动压缩还剩 80k（已设阈值 200k · 19%）/);

  const reached = meter.project({
    engine: 'antigravity', model: 'gemini-4-neon', project: base.project,
    session: { id: 's-1', engine: 'antigravity', model: 'gemini-4-neon', project: base.project, accountConnectionId: 'local-native', nativeIds: { antigravity: 'agy-auto' }, messages: [{ id: 'm2', role: 'agent', engine: 'antigravity', model: 'gemini-4-neon', status: 'completed', contextUsage: { ...base, usedTokens: 250000, capacityTokens: 1048576, source: 'acp_usage_update' } }] },
  });
  assert.match(meter.body(reached), /已达到设定压缩阈值（200k · 19%），下一轮发送前自动精简/);

  MH.model.settings.agentDefaults.antigravity.autoCompactTokens = null;
  MH.model.settings.agentDefaults.antigravity.autoCompactRatio = 0.3;
  const ratioBelow = meter.project({
    engine: 'antigravity', model: 'gemini-4-neon', project: base.project,
    session: { id: 's-1', engine: 'antigravity', model: 'gemini-4-neon', project: base.project, accountConnectionId: 'local-native', nativeIds: { antigravity: 'agy-auto' }, messages: [{ id: 'm3', role: 'agent', engine: 'antigravity', model: 'gemini-4-neon', status: 'completed', contextUsage: { ...base, usedTokens: 200000, capacityTokens: 1048576, source: 'acp_usage_update' } }] },
  });
  assert.equal(ratioBelow.configuredAutoCompactRatio, 0.3);
  assert.match(meter.body(ratioBelow), /距自动压缩还剩 .*（已设阈值 30% · 314\.6k）/);

  MH.model.settings.agentDefaults.antigravity.autoCompactRatio = null;
  const followNative = meter.project({
    engine: 'antigravity', model: 'gemini-4-neon', project: base.project,
    session: { id: 's-1', engine: 'antigravity', model: 'gemini-4-neon', project: base.project, accountConnectionId: 'local-native', nativeIds: { antigravity: 'agy-auto' }, messages: [{ id: 'm2', role: 'agent', engine: 'antigravity', model: 'gemini-4-neon', status: 'completed', contextUsage: { ...base, usedTokens: 250000, capacityTokens: 1048576, source: 'acp_usage_update' } }] },
  });
  assert.equal(followNative.configuredAutoCompactTokens, undefined);
  assert.equal(followNative.configuredAutoCompactRatio, undefined);
  assert.doesNotMatch(meter.body(followNative), /data-context-trigger/);
});

test('context meter hides zero/null cacheWrite and zero reasoning rows while showing explicit positive cacheWrite and plain occupancy labels', () => {
  const MH = { esc: String, model: {}, actions: {}, views: {}, on() {} };
  const sandbox = vm.createContext({ window: { MH }, Number, Date, Set, Map, console });
  for (const name of ['context-meter.js', 'view-usage.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8'), sandbox);
  }
  const meter = MH.contextMeter;
  const base = { engine: 'antigravity', nativeSessionId: 'agy-cw', model: 'gemini-4-neon', sourceConnectionId: null, sourceConnectionRevision: null, accountConnectionId: 'local-native', project: 'C:/synthetic/project' };
  const agyZeroWrite = meter.project({
    engine: 'antigravity', model: 'gemini-4-neon', project: base.project,
    session: { id: 's-cw', engine: 'antigravity', model: 'gemini-4-neon', project: base.project, accountConnectionId: 'local-native', nativeIds: { antigravity: 'agy-cw' }, messages: [{
      id: 'm1', role: 'agent', engine: 'antigravity', model: 'gemini-4-neon', status: 'completed',
      contextUsage: { ...base, usedTokens: 506700, capacityTokens: 1048576, source: 'acp_usage_update' },
      usage: { inputTokens: 2200, cachedInputTokens: 504000, cacheWriteInputTokens: 0, outputTokens: 521, reasoningOutputTokens: 0, totalTokens: 506721, usageSource: 'native_result', inputIncludesCached: false },
    }] },
  });
  const htmlZero = meter.body(agyZeroWrite);
  assert.match(htmlZero, /已占用上下文/);
  assert.match(htmlZero, /当前引擎仅上报总占用/);
  assert.doesNotMatch(htmlZero, /未分类/);
  assert.doesNotMatch(htmlZero, /缓存写入/);
  assert.doesNotMatch(htmlZero, /其中推理输出/);
  assert.match(htmlZero, /缓存读取/);

  const claudePositiveWrite = meter.project({
    engine: 'claude', model: 'claude-sonnet-4-6', project: base.project,
    session: { id: 's-cl', engine: 'claude', model: 'claude-sonnet-4-6', project: base.project, accountConnectionId: 'local-native', nativeIds: { claude: 'cl-1' }, messages: [{
      id: 'm2', role: 'agent', engine: 'claude', model: 'claude-sonnet-4-6', status: 'completed',
      contextUsage: { ...base, engine: 'claude', nativeSessionId: 'cl-1', model: 'claude-sonnet-4-6', usedTokens: 50000, capacityTokens: 200000, source: 'acp_usage_update' },
      usage: { inputTokens: 1000, cachedInputTokens: 40000, cacheWriteInputTokens: 9000, outputTokens: 800, reasoningOutputTokens: 300, totalTokens: 50800, usageSource: 'native_result', inputIncludesCached: false },
    }] },
  });
  const htmlPos = meter.body(claudePositiveWrite);
  assert.match(htmlPos, /缓存写入<\/span><b title="9,000">9k/);
  assert.match(htmlPos, /其中推理输出<\/span><b title="300">300/);
});
