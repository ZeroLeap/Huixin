'use strict';
// Real renderer and signature with synthetic persisted facts; zero network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
function fixture() {
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MH = { esc, rich: esc, icon: () => '', tile: () => '', sym: () => '', engineName: String, effortLabel: String, modeLabel: String, tokens: String, promptTokens: usage => usage.inputTokens, basename: String,
    model: { settings: {}, task: () => null, modelInfo: () => null, modelSource: () => null } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/agent-view.js'), 'utf8'), { window: { MH }, URL });
  const render = (execution, ui = {}, extra = {}) => MH.msg.agentHtml({ id: 'm', role: 'agent', engine: 'pi', status: 'completed', text: 'Synthetic final answer', execution, ...extra }, { session: { id: 'owner', engine: 'pi' }, ui });
  return { MH, render };
}
const web = () => ({ version: 1, executionSource: 'host', callId: 'call-web', kind: 'search', status: 'completed', ownerVerification: 'verified', query: 'synthetic query', source: { sourceId: 'source-a', revision: 3, api: 'openai-completions', model: 'synthetic' },
  retrievedAt: '2026-11-15T01:00:00.000Z', cache: { hit: true, expiresAt: '2026-11-15T02:00:00.000Z' },
  results: [{ id: 'source-1', url: 'https://example.com/source', title: 'Retrieved title', snippet: 'Captured text', retrievedAt: '2026-11-15T01:00:00.000Z' }],
  citations: [{ sourceId: 'source-1', url: 'https://example.com/source', title: 'Retrieved title', position: { state: 'unknown', unit: 'unknown' } }], coverage: { returned: 1, notReturned: null, providerReportedTotal: null, partial: null } });
const primaryUsage = () => ({ usageSource: 'pi_turn', usageComplete: true, inputTokens: 55, outputTokens: 8, totalTokens: 108,
  cacheAccounting: { version: 1, basis: 'provider_request_observer', requestCount: 1, coverageComplete: true, complete: true,
    promptKnown: true, readKnown: true, writeKnown: true, promptInputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 5 } });
const cache = () => ({ requestId: 'request-1', sequence: 1, attempt: 1, httpStatus: 200, bodyState: 'ended', payloadObserved: true, bindingMatches: true,
  identity: { sourceId: 'source-a', revision: 3, api: 'openai-completions', model: 'synthetic', ownerSessionId: 'owner', turnId: 'turn-1' },
  policy: { cacheWarming: 'off', providerCaching: 'unknown', promptCacheKey: { state: 'sent', hash: 'a'.repeat(64) }, promptCacheRetention: { state: 'omitted' }, cacheControl: { state: 'omitted' }, promptCacheOptions: { state: 'unsupported' } },
  prefix: { systemHash: 'b'.repeat(64), toolsHash: 'c'.repeat(64), change: 'history_appended', observedChanges: ['history_appended'], rootCause: 'unknown' },
  contextCoverage: { state: 'partial', includedMessages: 3, omittedMessages: 1, includedToolResults: 1, omittedToolResults: null },
  usage: { reported: true, complete: false, state: 'reported_partial', counts: { prompt: 100, fresh: null, read: null, write: null, output: 8 }, cacheHitRatio: 0.9, cacheHitEvidence: 'unknown', ttft: { clientFirstTextMs: 23, cacheEffect: 'unknown' }, billing: { state: 'unknown' } } });

test('persisted host sources show safe links and original cached retrieval time, never inferred inline citation offsets', () => {
  const f = fixture(), row = web();
  row.results.push({ id: 'bad', url: 'javascript:alert(1)', title: '<script>untrusted</script>' });
  row.results.push({ id: 'bad-token', url: 'https://example.com/?token=PRIVATE_TOKEN', title: 'bad credential link' });
  const html = f.render({ items: [], webResults: [row], citations: row.citations });
  assert.match(html, /data-web-source/); assert.match(html, /href="https:\/\/example.com\/source"/);
  assert.match(html, /2026-11-15T01:00:00.000Z/); assert.match(html, /缓存结果/);
  assert.match(html, /引用位置未知/); assert.doesNotMatch(html, /href="javascript:|token=PRIVATE_TOKEN|<script>/);
  assert.doesNotMatch(f.render({ items: [], thoughts: [] }), /data-web-source/);
});

test('web/cache metadata-only updates change ended and streaming signatures', () => {
  const { MH } = fixture();
  for (const status of ['completed', 'streaming']) {
    const m = { id: 'm', status, text: 'same text', execution: { items: [], webResults: [web()], cacheObservations: [cache()] } };
    const a = MH.msg.sig(m); m.execution.webResults[0].results[0].title = 'Another title';
    assert.notEqual(MH.msg.sig(m), a);
    const b = MH.msg.sig(m); m.execution.cacheObservations[0].usage.counts.output = 9;
    assert.notEqual(MH.msg.sig(m), b);
  }
});

test('failed or unconfirmed web calls remain visible with the actual code instead of a fabricated empty search success', () => {
  const row = web(); Object.assign(row, { status: 'unconfirmed', retrievedAt: null, results: [], citations: [], error: { code: 'WEB_TRANSPORT_UNCONFIRMED', remoteExecution: 'unknown', retryable: false } });
  const html = fixture().render({ items: [], webResults: [row] });
  assert.match(html, /WEB_TRANSPORT_UNCONFIRMED/); assert.match(html, /结果待核对/);
  assert.doesNotMatch(html, /搜不到|暂无搜索结果|抓取成功/);
});

test('cache-only metadata changes remain in live and ended signatures without rendering diagnostics', () => {
  const {MH}=fixture();for(const status of ['streaming','completed']) {
    const m={id:'m',role:'agent',engine:'pi',status,text:'same',usage:primaryUsage(),execution:{items:[]}};
    const before=MH.msg.sig(m);m.usage.cacheAccounting.cachedInputTokens=50;assert.notEqual(MH.msg.sig(m),before);
  }
});

test('a streaming turn leaves empty waits silent while actual provided thinking stays visible', () => {
  const f=fixture(),html=f.render({items:[],thoughts:[]},{},{status:'streaming',text:''});
  assert.doesNotMatch(html,/等待响应|am-live-sec|正在思考/);
  const thinking=f.render({items:[],activity:[{id:'th',type:'thought',sequence:1,text:'Provided real summary',phase:'unknown',status:'running'}]},{},{status:'streaming',text:''});
  assert.match(thinking,/正在思考/);
});

test('chat omits every cache entry even when old summary and diagnostic states are open', () => {
  const f=fixture(),execution={items:[],cacheObservations:[cache()]};
  for(const ui of [{},{'m:cache-observations':true,'m:cache-diagnostics':true}]) {
    const before=JSON.stringify(execution),html=f.render(execution,ui,{usage:primaryUsage()});
    assert.doesNotMatch(html,/am-cache|cache-diagnostics|缓存命中率|缓存·暂无数据|高级缓存|HMAC|prompt_cache_key|data-request-latency/);
    assert.match(html,/Synthetic final answer/);assert.equal(JSON.stringify(execution),before);
  }
});

test('empty stream has no waiting message or countdown while real stopping remains visible', () => {
  const f=fixture(),empty=f.render({items:[]},{},{status:'streaming',text:''});
  assert.doesNotMatch(empty,/等待响应|正在思考|am-live-sec|class="am-live /);
  assert.match(f.render({items:[]},{},{status:'stopping',text:''}),/正在停止/);
});
