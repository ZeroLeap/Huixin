'use strict';
// VM rendering and synthetic usage snapshots only. No browser, server, model, or user data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const at = '2026-11-01T12:00:00.000Z';
class ClockDate extends Date {
  constructor(...args) { super(...(args.length ? args : [at])); }
  static now() { return Date.parse(at); }
}
const esc = value => String(value == null ? '' : value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const clone = value => JSON.parse(JSON.stringify(value));

function fixture(viewPath, snapshot, sessions = []) {
  const listeners = new Map(), calls = [];
  const MH = {
    model: { sessions: clone(sessions), tasks: [], children: new Map(), settings: {} },
    views: {}, actions: {}, esc, icon: () => '', sym: () => '', tile: () => '', engineName: String,
    clockTime: String, $: () => null,
    on(name, callback) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(callback); return () => listeners.get(name).delete(callback); },
    emit(name, data) { for (const callback of listeners.get(name) || []) callback(data); },
    api: { get(route) { calls.push(route); return Promise.resolve(route === '/api/usage' ? clone(snapshot) : { accounts: [] }); } },
    stKit: { compact: String, num: String, skeletonRows: () => '', empty: (...values) => values.join(' '), errorBlock: (...values) => values.join(' ') },
    menu: { open(_element, options) { MH.selectEngine = id => options.onSelect({ id }); } }
  };
  const env = { window: { MH, innerWidth: 1200 }, MH, Date: ClockDate, console,
    document: { addEventListener() {}, removeEventListener() {} }, setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: callback => callback() };
  vm.runInNewContext(fs.readFileSync(viewPath, 'utf8'), env, { filename: viewPath });
  MH.emit('usage:updated', clone(snapshot));
  return {
    MH, calls,
    render: () => MH.views.usage.render(),
    range(value) { MH.actions['us-range']({ dataset: { n: String(value) }, closest: () => false }); },
    engine(value) { MH.actions['us-engine']({}); MH.selectEngine(value); },
    dimension(value) { MH.actions['us-dimension']({ dataset: { dimension: value }, closest: () => false }); },
    model(value) { MH.actions['us-model']({}); MH.selectEngine(value); }
  };
}

function kpi(html, label) {
  const cells = html.match(/<div class="us-kpi"[\s\S]*?(?=<div class="us-kpi"|<\/section>)/g) || [];
  const cell = cells.find(value => value.includes('>' + label + '</div>'));
  assert.ok(cell, 'rendered KPI ' + label);
  const match = cell.match(/class="us-kpi-val[^"]*">([^<]*)<\/div>/);
  assert.ok(match, 'rendered value ' + label);
  return match[1];
}

function composition(html) {
  const section = html.match(/<section class="us-card us-compc"[\s\S]*?<\/section>/);
  assert.ok(section, 'rendered token composition');
  return section[0];
}

function compositionValues(html) {
  return Object.fromEntries(Array.from(composition(html).matchAll(/class="us-crow us-k-([^"]+)"[\s\S]*?class="us-crow-val[^"]*"[^>]*>([^<]*)<\/span>/g), match => [match[1], match[2]]));
}

const viewPath = path.join(__dirname, '../v05/js/view-usage.js');
function totals(extra = {}) {
  return { inputTokens: 1000, outputTokens: 0, totalTokens: 1000, cachedInputTokens: 600, cacheWriteInputTokens: 0,
    reasoningOutputTokens: 0, recordedTurns: 1, partialTurns: 0, unknownTurns: 0,
    promptInputTokens: 1000, freshInputTokens: 400, cacheHitReadTokens: 600, cacheHitInputTokens: 1000,
    cacheHitUnknownTurns: 0, inputUnknownTurns: 0, inputBreakdownUnknownTurns: 0, outputUnknownTurns: 0, ...extra };
}
function snapshot(row, engines = [{ engine: 'synthetic', ...row }]) {
  return { totals: clone(row), engines: clone(engines), timeZone: 'Asia/Shanghai', daily: [
    { day: '2026-11-01', totals: clone(row), engines: clone(engines) }
  ] };
}
function assertSafe(html) {
  assert.doesNotMatch(html, /NaN|Infinity|8797315|(?:width|stroke-dasharray)="?-\d/);
}
function assertComposition(html, expected) {
  const values = compositionValues(html);
  for (const [key, value] of Object.entries(expected)) assert.equal(values[key], String(value), 'composition ' + key);
  assertSafe(html);
}

test('Pi exclusive cached counts render weighted 96.2% and preserve all fresh input in the donut', () => {
  const row = totals({ inputTokens: 178, totalTokens: 16316400, cachedInputTokens: 15694222,
    cacheWriteInputTokens: 622000, promptInputTokens: 16316400, freshInputTokens: 178,
    cacheHitReadTokens: 15694222, cacheHitInputTokens: 16316400 });
  const f = fixture(viewPath, snapshot(row));
  for (const range of [7, 'all']) {
    f.range(range); const html = f.render();
    assert.equal(kpi(html, '缓存命中率'), '96.2%');
    assert.equal(kpi(html, '输入'), '16316400');
    assertComposition(html, { uncached: 178, read: 15694222, write: 622000, output: 0 });
    assert.match(composition(html), /未缓存输入 178/);
  }
  assert.equal(f.calls.length, 0);
});

test('OpenAI inclusive input renders 60% and subtracts cache exactly once', () => {
  const f = fixture(viewPath, snapshot(totals())); const html = f.render();
  assert.equal(kpi(html, '缓存命中率'), '60%');
  assertComposition(html, { uncached: 400, read: 600, write: 0, output: 0 });
});

test('mixed inclusive and exclusive turns use summed paired denominators rather than averaging percentages', () => {
  const inclusive = totals();
  const exclusive = totals({ inputTokens: 100, totalTokens: 200, cachedInputTokens: 50, cacheWriteInputTokens: 50,
    promptInputTokens: 200, freshInputTokens: 100, cacheHitReadTokens: 50, cacheHitInputTokens: 200 });
  const mixed = totals({ inputTokens: 1100, totalTokens: 1200, cachedInputTokens: 650, cacheWriteInputTokens: 50,
    promptInputTokens: 1200, freshInputTokens: 500, cacheHitReadTokens: 650, cacheHitInputTokens: 1200, recordedTurns: 2 });
  const f = fixture(viewPath, snapshot(mixed, [{ engine: 'openai', ...inclusive }, { engine: 'pi', ...exclusive }]));
  assert.equal(kpi(f.render(), '缓存命中率'), '54.2%');
  assertComposition(f.render(), { uncached: 500, read: 650, write: 50, output: 0 });
  f.engine('pi'); assert.equal(kpi(f.render(), '缓存命中率'), '25%');
  f.engine('openai'); assert.equal(kpi(f.render(), '缓存命中率'), '60%');
});

test('known cache-only input with native input zero is valid and is not rendered as an empty denominator', () => {
  const row = totals({ inputTokens: 0, totalTokens: 100, cachedInputTokens: 100, promptInputTokens: 100,
    freshInputTokens: 0, cacheHitReadTokens: 100, cacheHitInputTokens: 100 });
  const html = fixture(viewPath, snapshot(row)).render();
  assert.equal(kpi(html, '缓存命中率'), '100%');
  assertComposition(html, { uncached: 0, read: 100, write: 0 });
});

test('known empty usage has no false percentage', () => {
  const row = totals({ inputTokens: 0, totalTokens: 0, cachedInputTokens: 0, promptInputTokens: 0,
    freshInputTokens: 0, cacheHitReadTokens: 0, cacheHitInputTokens: 0 });
  assert.equal(kpi(fixture(viewPath, snapshot(row)).render(), '缓存命中率'), '—');
});

for (const [name, patch] of [
  ['missing denominator', { cacheHitInputTokens: null }],
  ['missing cache read', { cacheHitReadTokens: null }],
  ['partial ratio coverage', { cacheHitUnknownTurns: 1 }],
  ['partial native usage', { partialTurns: 1 }],
  ['unknown native turn', { unknownTurns: 1 }],
  ['negative denominator', { cacheHitInputTokens: -1 }],
  ['impossible cache subset', { cacheHitReadTokens: 1200 }]
]) test(name + ' renders unknown rather than inferring or clamping the cache ratio', () => {
  const html = fixture(viewPath, snapshot(totals(patch))).render();
  assert.equal(kpi(html, '缓存命中率'), '未知'); assertSafe(html);
});

test('legacy server aggregates without normalized denominator fields stay unknown even for Pi', () => {
  const row = totals({ inputTokens: 178, cachedInputTokens: 15694222 });
  for (const key of ['promptInputTokens', 'freshInputTokens', 'cacheHitReadTokens', 'cacheHitInputTokens',
    'cacheHitUnknownTurns', 'inputUnknownTurns', 'inputBreakdownUnknownTurns', 'outputUnknownTurns']) delete row[key];
  const f = fixture(viewPath, snapshot(row, [{ engine: 'pi', ...row }]));
  const html = f.render(); assert.equal(kpi(html, '缓存命中率'), '未知');
  assert.notEqual(compositionValues(html).uncached, '0'); assertSafe(html);
});

test('incomplete output coverage does not draw a complete composition from a partial subtotal', () => {
  const html = fixture(viewPath, snapshot(totals({ outputUnknownTurns: 1 }))).render();
  assert.doesNotMatch(composition(html), /class="us-arc /);
  assert.match(composition(html), /未知|不完整/); assertSafe(html);
});

function legacy(usage, engine = 'pi') {
  return fixture(viewPath, { totals: {}, engines: [], timeZone: 'Asia/Shanghai' }, [{ id: 'synthetic-session', engine,
    messages: [{ id: 'synthetic-message', role: 'agent', engine, finishedAt: at, usage }] }]);
}

const observedPi = (patch = {}) => ({ version: 1, basis: 'provider_request_observer', requestCount: 1, coverageComplete: true, complete: true,
  promptInputTokens: 100, freshInputTokens: 55, cachedInputTokens: 40, cacheWriteInputTokens: 5,
  promptKnown: true, freshKnown: true, readKnown: true, writeKnown: true, ...patch });
const piLocal = (meta, patch = {}) => ({ usageSource: 'pi_turn', inputIncludesCached: false, usageComplete: true,
  inputTokens: 55, outputTokens: 10, totalTokens: 110, cachedInputTokens: 40, cacheWriteInputTokens: 5,
  ...(meta ? { cacheAccounting: meta } : {}), ...patch });

test('Pi SDK-only zero cache defaults render unknown in overview and detail while input/output facts remain', () => {
  const f = legacy(piLocal(null, { inputTokens: 100, cachedInputTokens: 0, cacheWriteInputTokens: 0 }));
  const html = f.render(); assert.equal(kpi(html, '缓存命中率'), '未知'); assert.equal(kpi(html, '输入'), '100');
  assert.equal(kpi(html, '输出'), '10'); assert.equal(kpi(html, 'Token 总量'), '110');
  f.MH.actions['us-view']({ dataset: { view: 'detail' }, closest: () => false });
  const detail = f.render(); assert.match(detail, /调用明细/); assert.doesNotMatch(detail, /<b>0%<\/b>/); assertSafe(detail);
});

test('Pi reported cache zero and reported positive cache remain distinct from unknown', () => {
  const zero = legacy(piLocal(observedPi({ cachedInputTokens: 0, freshInputTokens: 95 }), { cachedInputTokens: 0, inputTokens: 95 })).render();
  assert.equal(kpi(zero, '缓存命中率'), '0%'); assert.equal(kpi(zero, '输入'), '100');
  const hit = legacy(piLocal(observedPi())).render(); assert.equal(kpi(hit, '缓存命中率'), '40%'); assertComposition(hit, { uncached: 55, read: 40, write: 5, output: 10 });
});

test('Pi missing cache read preserves known raw prompt and output without claiming 0%', () => {
  const html = legacy(piLocal(observedPi({ complete: false, readKnown: false, cachedInputTokens: null, freshKnown: false, freshInputTokens: null }),
    { inputTokens: 95, cachedInputTokens: 0 })).render();
  assert.equal(kpi(html, '缓存命中率'), '未知'); assert.equal(kpi(html, '输入'), '100'); assert.equal(kpi(html, '输出'), '10');
  assert.doesNotMatch(composition(html), /class="us-arc /); assertSafe(html);
});

test('Pi inclusive prompt/read allow a known ratio with unknown write/fresh, while partial coverage cannot', () => {
  const openai = observedPi({ writeKnown: false, cacheWriteInputTokens: null, freshKnown: false, freshInputTokens: null });
  const html = legacy(piLocal(openai)).render(); assert.equal(kpi(html, '缓存命中率'), '40%'); assert.doesNotMatch(composition(html), /class="us-arc /);
  for (const meta of [{ ...openai, complete: false }, { ...openai, coverageComplete: false }, { ...openai, requestCount: 0 }]) {
    assert.equal(kpi(legacy(piLocal(meta)).render(), '缓存命中率'), '未知');
  }
});
test('legacy local snapshots honor explicit input semantics without guessing from engine labels', () => {
  const base = { inputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 50, outputTokens: 0,
    totalTokens: 200, usageComplete: true };
  const exclusive = legacy({ ...base, inputIncludesCached: false }, 'codex').render();
  assert.equal(kpi(exclusive, '缓存命中率'), '25%');
  assertComposition(exclusive, { uncached: 100, read: 50, write: 50 });
  const inclusive = legacy({ ...base, inputTokens: 200, inputIncludesCached: true }, 'pi').render();
  assert.equal(kpi(inclusive, '缓存命中率'), '25%');
  assertComposition(inclusive, { uncached: 100, read: 50, write: 50 });
  const ambiguous = legacy(base, 'pi').render();
  assert.equal(kpi(ambiguous, '缓存命中率'), '未知');
});

for (const [name, patch] of [
  ['missing read', { cachedInputTokens: null }], ['missing write', { cacheWriteInputTokens: null }],
  ['partial usage', { usageComplete: false }], ['negative input', { inputTokens: -1 }]
]) test('exclusive local ' + name + ' remains unknown', () => {
  const html = legacy({ inputTokens: 100, outputTokens: 0, totalTokens: 200, cachedInputTokens: 50,
    cacheWriteInputTokens: 50, inputIncludesCached: false, usageComplete: true, ...patch }).render();
  assert.equal(kpi(html, '缓存命中率'), '未知'); assertSafe(html);
});

test('native total disagreement does not corrupt independently known cache-hit counts but leaves composition unknown', () => {
  const html = legacy({ inputTokens: 100, outputTokens: 5, totalTokens: 99999, cachedInputTokens: 50,
    cacheWriteInputTokens: 50, inputIncludesCached: false, usageComplete: true }).render();
  assert.equal(kpi(html, '缓存命中率'), '25%');
  assert.equal(kpi(html, 'Token 总量'), '99999');
  assert.doesNotMatch(composition(html), /class="us-arc /);
  assert.match(composition(html), /未知|不完整|不一致/); assertSafe(html);
});

function modelSnapshot() {
  const a = totals({ cachedInputTokens: 400, cacheHitReadTokens: 400, freshInputTokens: 600 });
  const b = totals({ cachedInputTokens: 800, cacheHitReadTokens: 800, freshInputTokens: 200 });
  const rows = [
    { key: 'opaque-source-a-v1-model', model: 'same-model-id', modelName: 'Shared model', engine: 'pi',
      sourceConnectionId: 'source-a', sourceConnectionRevision: 1, sourceName: 'Synthetic Alpha', ...a },
    { key: 'opaque-source-b-v7-model', model: 'same-model-id', modelName: 'Shared model', engine: 'pi',
      sourceConnectionId: 'source-b', sourceConnectionRevision: 7, sourceName: 'Synthetic Beta', ...b }
  ];
  const total = totals({ inputTokens: 2000, totalTokens: 2000, cachedInputTokens: 1200,
    promptInputTokens: 2000, freshInputTokens: 800, cacheHitReadTokens: 1200, cacheHitInputTokens: 2000, recordedTurns: 2 });
  const source = snapshot(total); source.models = rows; source.daily[0].models = clone(rows);
  return source;
}

test('model-filtered outcomes and hours include only loaded turns for the exact recorded source revision', () => {
  const message = { id: 'first', role: 'agent', finishedAt: at, engine: 'pi', status: 'completed',
    resolvedModel: { source: 'engine-reported', model: 'same-model-id' }, sourceConnectionId: 'source-a', sourceConnectionRevision: 1 };
  const f = fixture(viewPath, modelSnapshot(), [{ id: 's', messages: [
    message, { ...message, id: 'failed', status: 'failed', sourceConnectionRevision: 2 },
    { ...message, id: 'mirror', status: 'failed', laneSessionId: 's2' },
    { ...message, id: 'unconfirmed', status: 'failed', requestedModel: 'same-model-id', resolvedModel: null },
  ] }]);
  f.dimension('model'); f.model('opaque-source-a-v1-model');
  assert.equal(kpi(f.render(), '成功率'), '100%');
  assert.match(f.render(), /时段[\s\S]{0,60}已加载 1 轮/);
});

test('a missing receipt leaves overall hit rate unknown but shows a labelled composition of the reported turn', () => {
  const counts = totals({ unknownTurns: 1, inputUnknownTurns: 1, outputUnknownTurns: 1, cacheHitUnknownTurns: 1, inputBreakdownUnknownTurns: 1 });
  const html = fixture(viewPath, snapshot(counts)).render();
  assert.match(composition(html), /已记录 1\/2 轮/);
  assert.match(composition(html), /class="us-arc /);
  assert.equal(kpi(html, '缓存命中率'), '未知');
});

test('model dimension preserves exact opaque keys for identical model IDs on separate source revisions', () => {
  const f = fixture(viewPath, modelSnapshot()); f.dimension('model');
  const html = f.render();
  assert.match(html, /按模型/); assert.match(html, /全部模型/);
  assert.match(html, /Synthetic Alpha/); assert.match(html, /Synthetic Beta/);
  assert.match(html, /v1/); assert.match(html, /v7/);
  for (const range of [7, 'all']) {
    f.range(range);
    f.model('opaque-source-a-v1-model');
    assert.equal(kpi(f.render(), '缓存命中率'), '40%');
    assert.equal(kpi(f.render(), '输入'), '1000');
    f.model('opaque-source-b-v7-model');
    assert.equal(kpi(f.render(), '缓存命中率'), '80%');
    assert.equal(kpi(f.render(), '输入'), '1000');
  }
  assert.equal(f.calls.length, 0);
});

test('model unknown row stays unknown without substituting the currently selected session model', () => {
  const source = modelSnapshot();
  source.models = [{ ...totals(), key: 'opaque-unknown-model', model: null, engine: 'pi',
    sourceConnectionId: null, sourceConnectionRevision: null, sourceName: null }];
  source.daily[0].models = clone(source.models);
  const f = fixture(viewPath, source, [{ id: 'synthetic-active', model: 'MUST_NOT_GUESS_MODEL', engine: 'pi', messages: [] }]);
  f.dimension('model'); const html = f.render();
  assert.match(html, /未记录模型/); assert.doesNotMatch(html, /MUST_NOT_GUESS_MODEL/);
  f.model('opaque-unknown-model'); assert.equal(kpi(f.render(), '缓存命中率'), '60%');
});

test('model usage distinguishes launch catalog evidence, engine confirmation, and mixed daily evidence', () => {
  const source = modelSnapshot();
  source.models[0].basis = 'catalog-current'; source.models[1].basis = 'confirmed';
  source.daily[0].models = clone(source.models);
  const f = fixture(viewPath, source); f.dimension('model');
  assert.match(f.render(), /发起时目录记录/);
  assert.match(f.render(), /引擎确认/);
  const other = clone(source.daily[0]); other.day = '2026-10-31'; other.models[0].basis = 'confirmed';
  source.daily.push(other);
  const mixed = fixture(viewPath, source); mixed.dimension('model'); mixed.range(7);
  assert.match(mixed.render(), /含不同模型依据/);
});

for (const unknownTurns of [0, 2]) test('personal space comparison remains visible without recorded usage: unknown turns ' + unknownTurns, () => {
  const empty = { inputTokens: null, outputTokens: null, totalTokens: null, recordedTurns: 0, unknownTurns };
  const source = snapshot(empty, []);
  source.bySpace = [{ spaceId: null, name: '个人空间', totals: empty }, { spaceId: 'sp_synthetic', name: '合成团队', totals: empty }];
  const f = fixture(viewPath, source);
  f.MH.spaces = { current: () => null, byId: () => null, glyphOf: () => '合' };
  const html = f.render();
  const card = html.match(/<section[^>]*data-g="spaces"[\s\S]*?<\/section>/);
  assert.ok(card, 'space comparison card exists when usage is empty or unknown');
  assert.match(card[0], /合成团队/);
  assert.match(card[0], /未知|—/);
  assert.doesNotMatch(card[0], /us-sp-total[^>]*>0</);
});

test('legacy backend without model rows exposes unsupported model dimension instead of reconstructing partial local history', () => {
  const f = fixture(viewPath, snapshot(totals()), [{ id: 'synthetic-active', model: 'MUST_NOT_FAKE_MODEL', engine: 'pi',
    messages: [{ id: 'm', role: 'agent', finishedAt: at, model: 'MUST_NOT_FAKE_MODEL', usage: { totalTokens: 99999 } }] }]);
  f.dimension('model'); const html = f.render();
  assert.match(html, /模型维度尚未返回/); assert.doesNotMatch(html, /MUST_NOT_FAKE_MODEL/);
  assert.equal(f.calls.length, 0);
});

test('daily rows missing model breakdown do not pretend cumulative models belong to the chosen date range', () => {
  const source = modelSnapshot(); delete source.daily[0].models;
  const f = fixture(viewPath, source); f.dimension('model');
  f.model('opaque-source-a-v1-model');
  const html = f.render();
  assert.match(html, /模型/);
  assert.equal(kpi(html, '缓存命中率'), '未知');
  f.range('all'); f.model('opaque-source-a-v1-model');
  const allHtml = f.render();
  assert.equal(kpi(allHtml, '缓存命中率'), '40%');
  assert.match(allHtml, /模型每日维度尚未返回/);
  const trend = allHtml.match(/<section class="us-card us-trend"[\s\S]*?<\/section>/)[0];
  assert.doesNotMatch(trend, /<svg/);
});

test('today and all model scopes keep undated cumulative usage out of the daily model chart', () => {
  const source = modelSnapshot();
  source.models[0] = { ...source.models[0], inputTokens: 1500, totalTokens: 1500,
    promptInputTokens: 1500, freshInputTokens: 1100, cacheHitInputTokens: 1500, recordedTurns: 2 };
  source.totals = totals({ inputTokens: 2500, totalTokens: 2500, cachedInputTokens: 1200,
    promptInputTokens: 2500, freshInputTokens: 1300, cacheHitReadTokens: 1200, cacheHitInputTokens: 2500, recordedTurns: 3 });
  source.engines = [{ engine: 'pi', ...source.totals }];
  const undated = totals({ inputTokens: 500, totalTokens: 500, cachedInputTokens: 0,
    promptInputTokens: 500, freshInputTokens: 500, cacheHitReadTokens: 0, cacheHitInputTokens: 500 });
  source.undatedTurns = 1;
  source.undated = { totals: undated, engines: [{ engine: 'pi', ...undated }], models: [
    { ...source.models[0], ...undated }
  ] };
  const f = fixture(viewPath, source); f.dimension('model'); f.model('opaque-source-a-v1-model'); f.range('today');
  assert.equal(kpi(f.render(), '输入'), '1000');
  assert.equal(kpi(f.render(), '缓存命中率'), '40%');
  let trend = f.render().match(/<section class="us-card us-trend"[\s\S]*?<\/section>/)[0];
  assert.match(trend, /今天 · 按模型/); assert.match(trend, /Synthetic Alpha/); assert.doesNotMatch(trend, /Synthetic Beta/);
  f.range('all'); const allHtml = f.render();
  assert.equal(kpi(allHtml, '输入'), '1500');
  assert.equal(kpi(allHtml, '缓存命中率'), '26.7%');
  trend = allHtml.match(/<section class="us-card us-trend"[\s\S]*?<\/section>/)[0];
  assert.match(trend, /合计 1000/); assert.match(trend, /1 轮没有时间，未计入图表/);
  assert.doesNotMatch(trend, /Synthetic Beta|合计 1500/);
  assert.equal(f.calls.length, 0);
});

test('missing undated model breakdown stays explicitly unknown while authoritative cumulative model totals remain usable', () => {
  const source = modelSnapshot();
  source.undatedTurns = 3;
  source.undated = { totals: totals({ recordedTurns: 3 }), engines: [{ engine: 'pi', ...totals({ recordedTurns: 3 }) }] };
  const f = fixture(viewPath, source); f.dimension('model'); f.model('opaque-source-a-v1-model'); f.range('all');
  const html = f.render();
  assert.equal(kpi(html, '输入'), '1000');
  assert.equal(kpi(html, '缓存命中率'), '40%');
  const trend = html.match(/<section class="us-card us-trend"[\s\S]*?<\/section>/)[0];
  assert.match(trend, /未定日模型细分尚未返回/);
  assert.match(trend, /无法判断筛选后的无时间回合数/);
  assert.doesNotMatch(trend, /0 轮没有时间|3 轮没有时间/);
  assert.equal(f.calls.length, 0);
});

test('local unknown input semantics keep a missing native total unknown and mark the turn partial despite known raw input and output', () => {
  const f = legacy({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 50,
    cacheWriteInputTokens: 0, usageComplete: true });
  const html = f.render();
  assert.equal(kpi(html, 'Token 总量'), '未知');
  assert.equal(kpi(html, '缓存命中率'), '未知');
  assert.match(html, /1 轮用量不完整/);
  assert.doesNotMatch(html, /都返回了用量/);
  assertSafe(html);
});

test('usage page defaults to all spaces even inside a team space and lets users switch space filters explicitly', async () => {
  const teamSpace = { id: 'sp_team_1', name: '示例开发小组' };
  const allTotals = totals({ totalTokens: 8690, inputTokens: 8000, outputTokens: 690, recordedTurns: 6 });
  const teamTotals = totals({ totalTokens: 1800, inputTokens: 1700, outputTokens: 100, recordedTurns: 2 });
  const personalTotals = totals({ totalTokens: 6890, inputTokens: 6300, outputTokens: 590, recordedTurns: 4 });
  const allSnap = snapshot(allTotals, [{ engine: 'antigravity', ...allTotals }]);
  allSnap.bySpace = [
    { spaceId: null, name: '个人空间', totals: personalTotals },
    { spaceId: teamSpace.id, name: teamSpace.name, totals: teamTotals },
  ];
  const teamSnap = snapshot(teamTotals, [{ engine: 'antigravity', ...teamTotals }]);
  const personalSnap = snapshot(personalTotals, [{ engine: 'codex', ...personalTotals }]);

  const calls = [];
  const listeners = new Map();
  let lastMenuOpts = null;
  const MH = {
    model: { sessions: [], tasks: [], children: new Map(), settings: {} },
    views: {}, actions: {}, esc, icon: () => '', sym: () => '', tile: () => '', engineName: String,
    clockTime: String, $: () => null,
    spaces: {
      current: () => teamSpace,
      list: () => [teamSpace],
      byId: (id) => (id === teamSpace.id ? teamSpace : null),
      sessionSpaceId: (s) => (s && s.spaceId) || null,
      teamGlyph: () => '<i>团</i>',
      glyphOf: () => '团',
    },
    on(name, cb) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(cb); return () => listeners.get(name).delete(cb); },
    emit(name, data) { for (const cb of listeners.get(name) || []) cb(data); },
    api: {
      get(route) {
        calls.push(route);
        if (route === '/api/usage') return Promise.resolve(clone(allSnap));
        if (route === '/api/usage?spaceId=' + teamSpace.id) return Promise.resolve(clone(teamSnap));
        if (route === '/api/usage?spaceId=personal') return Promise.resolve(clone(personalSnap));
        return Promise.resolve({ accounts: [] });
      },
    },
    stKit: { compact: String, num: String, skeletonRows: () => '', empty: (...v) => v.join(' '), errorBlock: (...v) => v.join(' ') },
    menu: { open(_el, opts) { lastMenuOpts = opts; } },
  };
  const env = {
    window: { MH, innerWidth: 1200 }, MH, Date: ClockDate, console,
    document: { addEventListener() {}, removeEventListener() {} },
    setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: (cb) => cb(),
  };
  vm.runInNewContext(fs.readFileSync(viewPath, 'utf8'), env, { filename: viewPath });

  // Refresh while currently inside teamSpace -> must still query /api/usage (all spaces), NOT ?spaceId=sp_team_1
  MH.actions['us-refresh']();
  await Promise.resolve();
  assert.deepEqual(calls, ['/api/usage']);
  const allHtml = MH.views.usage.render();
  assert.equal(kpi(allHtml, 'Token 总量'), '8690');
  assert.match(allHtml, /data-action="us-space"[^>]*>[\s\S]*?全部空间/);
  assert.match(allHtml, /data-g="spaces"/);
  assert.doesNotMatch(allHtml, /回到个人空间查看全部/);

  // Explicit filter -> team space
  MH.actions['us-space']({});
  assert.ok(lastMenuOpts.items.some((x) => x.id === 'all' && x.checked));
  assert.ok(lastMenuOpts.items.some((x) => x.id === teamSpace.id && /当前所在空间/.test(x.desc)));
  lastMenuOpts.onSelect({ id: teamSpace.id });
  await Promise.resolve();
  assert.equal(calls.at(-1), '/api/usage?spaceId=' + teamSpace.id);
  const teamHtml = MH.views.usage.render();
  assert.equal(kpi(teamHtml, 'Token 总量'), '1800');
  assert.match(teamHtml, /data-action="us-space"[^>]*>[\s\S]*?示例开发小组/);
  assert.doesNotMatch(teamHtml, /data-g="spaces"/);

  // Explicit filter -> personal space
  MH.actions['us-space']({});
  lastMenuOpts.onSelect({ id: 'personal' });
  await Promise.resolve();
  assert.equal(calls.at(-1), '/api/usage?spaceId=personal');
  assert.equal(kpi(MH.views.usage.render(), 'Token 总量'), '6890');

  // Switch back to all spaces via us-space-all
  MH.actions['us-space-all']();
  await Promise.resolve();
  assert.equal(calls.at(-1), '/api/usage');
  assert.equal(kpi(MH.views.usage.render(), 'Token 总量'), '8690');
});
