'use strict';
// Synthetic native-history projections in a VM only; no real history, authentication, or engine calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const MH = { model: {}, engineName: String,
    esc: value => String(value == null ? '' : value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;') };
  const file = path.join(__dirname, '../v05/js/context-meter.js');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { window: { MH }, Number, Date, Set, Map, console }, { filename: file });
  return MH.contextMeter;
}

const binding = { engine: 'codex', nativeSessionId: 'synthetic-native-history', model: 'synthetic-model',
  sourceConnectionId: null, sourceConnectionRevision: null, accountConnectionId: null,
  project: 'C:/synthetic/history-project' };

function args(extra = {}) {
  return { engine: binding.engine, model: binding.model, project: binding.project,
    session: { id: 'synthetic-session', engine: binding.engine, model: binding.model, project: binding.project,
      nativeIds: { codex: binding.nativeSessionId }, nativeHistories: { codex: {
        id: 'synthetic-history-source', engine: 'codex', nativeId: binding.nativeSessionId,
        sourceRevision: 'synthetic-revision-a', canResume: true
      } }, messages: [] }, ...extra };
}

function snapshot(extra = {}) {
  return { ...binding, source: 'codex_history_snapshot', sourceId: 'synthetic-history-source',
    sourceRevision: 'synthetic-revision-a', turnId: 'synthetic-turn', usedTokens: 12500,
    capacityTokens: 200000, observedAt: '2026-11-01T01:00:00.000Z', stale: true,
    usage: { inputTokens: 12000, outputTokens: 500, totalTokens: 12500 }, ...extra };
}
function history(extra = {}) {
  return { sourceId: 'synthetic-history-source', sourceRevision: 'synthetic-revision-a',
    engine: 'codex', nativeSessionId: binding.nativeSessionId, project: binding.project, model: binding.model,
    loaded: true, loading: false, error: null, stale: false, loadedMessages: 3,
    coverage: { history: 'complete', pagination: 'source', toolDetails: 'not_imported' },
    snapshotStatus: { status: 'available', reason: null }, snapshot: snapshot(), ...extra };
}
function project(api, item = history(), extra = {}) { return api.project(args({ history: item, ...extra })); }

test('loaded transcript alone explains why context occupancy is unknown and never tokenizes visible text', () => {
  const api = fixture(), a = args({ history: history({ snapshot: null,
    snapshotStatus: { status: 'unreported', reason: 'missing_native_sample' } }) });
  a.session.messages = [{ id: 'transcript', role: 'agent', engine: 'codex', model: binding.model,
    nativeHistoryId: 'synthetic-history-source', text: 'Synthetic transcript '.repeat(10000) }];
  const result = api.project(a), html = api.body(result);
  assert.equal(result.percent, null);
  assert.equal(result.context && result.context.usedTokens, null);
  assert.match(html, /历史已加载\s*3\s*条/);
  assert.match(html, /未.*(?:上下文|采样)|(?:上下文|采样).*未/);
  assert.doesNotMatch(html, /data-category="(?:skills|systemPrompt|memoryFiles)"/);
});

test('strictly bound last native context snapshot displays historical occupancy and leaves unavailable categories unclassified', () => {
  const api = fixture(), result = project(api), html = api.body(result);
  assert.equal(result.context.usedTokens, 12500);
  assert.equal(result.context.capacityTokens, 200000);
  assert.equal(result.context.remainingTokens, 187500);
  assert.equal(result.percent, 6.25);
  assert.equal(result.stale, true);
  assert.equal(result.context.source, 'codex_history_snapshot');
  assert.equal(result.context.components.categories.unclassified.tokens, 12500);
  assert.equal(result.context.components.categories.messages.tokens, null);
  assert.match(html, /上次原生采样/);
  assert.match(html, /已占用上下文/);
  assert.match(html, /原生历史仅记录总占用/);
  assert.doesNotMatch(html, /未分类/);
  assert.equal(result.usageOrigin, 'history_last_call');
  assert.match(html, /最后一次原生 API 调用/);
  assert.match(html, /不是累计用量/);
  assert.doesNotMatch(html, /data-category="(?:skills|systemPrompt|memoryFiles)"/);
});

test('history capacity alone does not invent used or remaining tokens', () => {
  const api = fixture(), result = project(api, history({ snapshot: snapshot({ usedTokens: null, usage: null }) }));
  assert.equal(result.context.capacityTokens, 200000);
  assert.equal(result.context.usedTokens, null);
  assert.equal(result.context.remainingTokens, null);
  assert.equal(result.percent, null);
  assert.match(api.body(result), /200|上限/);
});

test('history occupancy without a known capacity retains the sample but keeps the percentage unknown', () => {
  const result = project(fixture(), history({ snapshot: snapshot({ capacityTokens: null }) }));
  assert.equal(result.context.usedTokens, 12500);
  assert.equal(result.context.capacityTokens, null);
  assert.equal(result.percent, null);
});

test('read-only partial history remains a historical sample and does not pretend full context reconstruction', () => {
  const api = fixture(), a = args({ history: history({ coverage: { history: 'partial', reasons: ['compacted'], pagination: 'source' } }) });
  a.session.nativeHistories.codex.canResume = false;
  const result = api.project(a), html = api.body(result);
  assert.equal(result.context.usedTokens, 12500);
  assert.equal(result.stale, true);
  assert.match(html, /部分历史|历史.*部分|只读/);
});

for (const [name, patch] of [
  ['native ID', { nativeSessionId: 'different-native' }],
  ['project', { project: 'C:/different-project' }],
  ['engine', { engine: 'pi' }],
  ['source ID', { sourceId: 'different-source' }],
  ['source revision', { sourceRevision: 'different-revision' }],
  ['model', { model: 'different-model' }]
]) test('a history ' + name + ' mismatch cannot donate occupancy or billing', () => {
  const result = project(fixture(), history({ snapshot: snapshot(patch) }));
  assert.equal(result.context, null); assert.equal(result.percent, null); assert.equal(result.usage, null);
});

test('a wrapper for another native source is rejected even if the nested snapshot looks correct', () => {
  const result = project(fixture(), history({ sourceId: 'different-source' }));
  assert.equal(result.context, null); assert.equal(result.percent, null);
});

test('an explicitly selected model cannot borrow context of another recorded historical model', () => {
  const result = project(fixture(), history(), { model: 'new-selected-model' });
  assert.equal(result.context, null); assert.equal(result.usage, null);
});

test('a default model can show the exactly bound model recorded by the history source', () => {
  const a = args({ model: null, history: history() }); a.session.model = null;
  const result = fixture().project(a);
  assert.equal(result.model, binding.model);
  assert.equal(result.context.usedTokens, 12500);
  assert.equal(result.stale, true);
});

test('new MH input or a later agent without a context sample cannot label the old history snapshot current', () => {
  const api = fixture();
  for (const message of [{ id: 'new-input', role: 'user', text: 'synthetic new input' },
    { id: 'new-response', role: 'agent', engine: 'codex', model: binding.model, text: 'synthetic response' }]) {
    const a = args({ history: history({ snapshot: snapshot({ stale: false }) }) }); a.session.messages = [message];
    const result = api.project(a);
    if (result.context) assert.equal(result.stale, true);
    assert.doesNotMatch(api.body(result), /最近一次测量/);
  }
});

test('an eligible newer MH live context sample takes precedence over the imported snapshot', () => {
  const a = args({ history: history() });
  a.session.messages = [{ id: 'live-sample', role: 'agent', engine: 'codex', model: binding.model,
    turnId: 'live-turn', contextUsage: { ...binding, turnId: 'live-turn', usedTokens: 7000, capacityTokens: 200000,
      source: 'codex_context_capacity', estimated: false, capacitySource: 'engine_reported',
      observedAt: '2026-11-01T02:00:00.000Z' } }];
  const result = fixture().project(a);
  assert.equal(result.context.usedTokens, 7000);
  assert.equal(result.sampleId, 'live-sample');
  assert.equal(result.stale, false);
});

test('history read errors do not restore a formerly cached snapshot as current context', () => {
  const result = project(fixture(), history({ error: 'native_history_source_changed' }));
  assert.equal(result.context, null); assert.equal(result.percent, null);
});

test('a changed history page cache invalidates its old snapshot rather than treating it as an ordinary stale native measurement', () => {
  const result = project(fixture(), history({ stale: true }));
  assert.equal(result.context, null); assert.equal(result.percent, null);
  assert.equal(result.reason, 'history_changed');
});

test('account conflicts and an unproven explicit remote account cannot borrow a local history sample', () => {
  const api = fixture();
  const conflict = project(api, history({ accountConnectionId: 'different-account' }));
  assert.equal(conflict.context, null); assert.equal(conflict.usage, null);
  const a = args({ history: history() }); a.session.accountConnectionId = 'synthetic-remote-account';
  const unproven = api.project(a);
  assert.equal(unproven.context, null); assert.equal(unproven.usage, null);
});

test('a current-model fallback cannot relabel an unknown recorded historical model', () => {
  const api = fixture(), a = args({ model: 'MUST_NOT_BORROW_CURRENT_MODEL', historyModel: null,
    history: history({ model: null, snapshot: snapshot({ model: null }) }) });
  a.session.model = null;
  const result = api.project(a), html = api.body(result);
  assert.equal(result.context.usedTokens, 12500);
  assert.equal(result.model, null);
  assert.match(html, /class="cm-model">codex<\/span>/);
  assert.doesNotMatch(html, /MUST_NOT_BORROW_CURRENT_MODEL/);
});

test('a valid legacy MH round bill remains separate from fallback history last-call context', () => {
  const api = fixture(), a = args({ history: history() });
  a.session.messages = [{ id: 'legacy-bill', role: 'agent', engine: 'codex', model: binding.model,
    nativeSessionId: binding.nativeSessionId, project: binding.project,
    usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25, usageComplete: true } }];
  const result = api.project(a), html = api.body(result);
  assert.equal(result.context.usedTokens, 12500);
  assert.equal(result.usage.totalTokens, 25);
  assert.notEqual(result.usageOrigin, 'history_last_call');
  assert.match(html, /最近回合/);
  assert.doesNotMatch(html, /最后一次原生 API 调用记录/);
});

test('refreshing an already loaded transcript explains that context sampling is still loading', () => {
  const api = fixture(), result = project(api, history({ loaded: true, loading: true, snapshot: null,
    snapshotStatus: { status: 'unreported', reason: null } }));
  const html = api.body(result);
  assert.equal(result.reason, 'history_loading');
  assert.equal(result.context, null);
  assert.match(html, /正在读取原生历史/);
  assert.match(html, /历史已加载\s*3\s*条/);
  assert.doesNotMatch(html, /历史未提供可用上下文采样|当前智能体尚未返回/);
});

test('invalidated compaction and rollback snapshots explain the native history boundary rather than a generic unreported meter', () => {
  const api = fixture();
  for (const [reason, text] of [['compacted', /历史发生过压缩/], ['rollback', /历史已回退/]]) {
    const result = project(api, history({ snapshot: null, snapshotStatus: { status: 'invalidated', reason } }));
    const html = api.body(result);
    assert.equal(result.context, null); assert.equal(result.percent, null);
    assert.match(html, text);
    assert.doesNotMatch(html, /当前智能体尚未返回上下文信息|历史未提供可用上下文采样/);
  }
});


test('a source-bound cache preview is verified separately and never claims history changed or cached context', () => {
  const api = fixture(), result = project(api, history({preview: true, stale: true, loading: true, error: 'old-cache-warning'}));
  const html = api.body(result);
  assert.equal(result.reason, 'history_preview'); assert.equal(result.context, null); assert.equal(result.usage, null);
  assert.equal(result.percent, null); assert.equal(result.sampleId, null); assert.equal(result.stale, false);
  assert.match(html, /缓存预览，正在核对原生记录/); assert.match(html, /缓存预览\s*3\s*条/);
  assert.doesNotMatch(html, /原生历史源已变化|原生历史读取失败|上次原生采样|12\.5k|200k/);
});

test('a strictly matched newer MH live sample takes precedence over a native preview', () => {
  const api = fixture(), a = args({history: history({preview: true, stale: true})});
  a.session.messages = [{id: 'authoritative-live-sample', role: 'agent', engine: 'codex', model: binding.model, turnId: 'new-turn',
    contextUsage: {...binding, turnId: 'new-turn', usedTokens: 7000, capacityTokens: 200000, source: 'codex_context_capacity', estimated: false, capacitySource: 'engine_reported'},
    usage: {inputTokens: 20, outputTokens: 5, totalTokens: 25, usageComplete: true}}];
  const live = api.project(a); assert.equal(live.reason, 'sample'); assert.equal(live.context.usedTokens, 7000); assert.equal(live.usage.totalTokens, 25);
  assert.equal(live.percent, 3.5); assert.equal(live.sampleId, 'authoritative-live-sample'); assert.equal(live.stale, false);
  assert.equal(live.history, undefined); assert.doesNotMatch(api.body(live), /缓存预览|历史源已变化/);
  a.history.preview = false;
  const verified = api.project(a); assert.equal(verified.context.usedTokens, live.context.usedTokens); assert.equal(verified.usage.totalTokens, live.usage.totalTokens);
});

test('preview fallback never injects cached usage while a separately matched legacy MH bill remains independent', () => {
  const api = fixture(), a = args({history: history({preview: true})});
  a.session.messages = [{id: 'legacy-bill', role: 'agent', engine: 'codex', model: binding.model, nativeSessionId: binding.nativeSessionId,
    project: binding.project, usage: {inputTokens: 20, outputTokens: 5, totalTokens: 25, usageComplete: true}}];
  const result = api.project(a), html = api.body(result);
  assert.equal(result.reason, 'history_preview'); assert.equal(result.context, null); assert.equal(result.percent, null);
  assert.equal(result.usage.totalTokens, 25); assert.notEqual(result.usageOrigin, 'history_last_call');
  assert.match(html, /缓存预览，正在核对原生记录/); assert.match(html, /最近回合/); assert.doesNotMatch(html, /12\.5k|200k|最后一次原生 API 调用记录/);
  a.session.messages[0].nativeSessionId = 'foreign-native';
  const foreign = api.project(a); assert.equal(foreign.usage, null); assert.equal(foreign.context, null); assert.equal(foreign.reason, 'history_preview');
});

test('a preview for a different native source cannot relabel this conversation', () => {
  const result = project(fixture(), history({preview: true, sourceId: 'foreign-native-source'}));
  assert.notEqual(result.reason, 'history_preview'); assert.equal(result.context, null); assert.equal(result.usage, null);
});
