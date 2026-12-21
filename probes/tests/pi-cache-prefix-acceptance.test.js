'use strict';

// Pinned real SDK/adapter + real owned-file tools; provider HTTP/SSE is injected.
// Payload differences describe wire structure only. All usage below is explicit
// synthetic vendor fixture data: neither measured cache hits nor savings.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const {performance} = require('node:perf_hooks');
const {pathToFileURL} = require('node:url');
const child = require('node:child_process');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[name] = () => {throw Error('CACHE_PREFIX_NO_NATIVE_PROCESS:' + name);};
globalThis.fetch = () => {throw Error('CACHE_PREFIX_NO_EXTERNAL_FETCH');};
const {PiSdkAdapter, detectPiRuntime} = require('../adapters/pi-sdk');
const {resolvePiContext} = require('../../app/lib/pi-context-policy');
const runtimePath = path.resolve(__dirname, '../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
const MODEL = 'synthetic-cache-prefix-model', MARKER = 'SYNTHETIC_LARGE_TOOL_EVIDENCE_';
const large = Array.from({length: 240}, (_, i) => MARKER + String(i).padStart(4, '0') + ' '.repeat(48)).join('\n');
function sse(content, {tool, read = null} = {}) {
  const delta = tool ? {tool_calls: [{index: 0, id: tool.id, type: 'function', function: {name: tool.name, arguments: JSON.stringify(tool.args)}}]} : {content};
  const usage = {prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: {cache_write_tokens: 0, ...(read === null ? {} : {cached_tokens: read})}};
  const rows = [{id: 'synthetic-prefix-response', choices: [{index: 0, delta, finish_reason: null}]},
    {id: 'synthetic-prefix-response', choices: [{index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop'}], usage}];
  return new Response(rows.map(row => `data: ${JSON.stringify(row)}\n\n`).join('') + 'data: [DONE]\n\n', {headers: {'content-type': 'text/event-stream'}});
}
function firstDifference(a, b, prefix = '$') {
  if (Object.is(a, b)) return null;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return prefix;
  if (Array.isArray(a) !== Array.isArray(b)) return prefix;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!Object.hasOwn(a, key) || !Object.hasOwn(b, key)) return `${prefix}.${key}`;
    const found = firstDifference(a[key], b[key], `${prefix}.${key}`); if (found) return found;
  }
  return null;
}
function structure(a, b) {
  let common = 0;
  while (common < Math.min(a.messages.length, b.messages.length) && !firstDifference(a.messages[common], b.messages[common])) common++;
  return {scope: 'wire_structure_only', beforeBytes: Buffer.byteLength(JSON.stringify(a)), afterBytes: Buffer.byteLength(JSON.stringify(b)),
    beforeMessages: a.messages.length, afterMessages: b.messages.length, commonMessagePrefix: common,
    firstChangedMessage: common < Math.min(a.messages.length, b.messages.length) ? firstDifference(a.messages[common], b.messages[common], `messages.${common}`) : null,
    systemChanged: Boolean(firstDifference(a.messages.filter(row => row.role === 'system' || row.role === 'developer'), b.messages.filter(row => row.role === 'system' || row.role === 'developer'))),
    toolsChanged: Boolean(firstDifference(a.tools, b.tools)), providerCacheEffect: 'not_measured', billingEffect: 'not_measured'};
}
async function fixture(t, config = {}) {
  assert.equal(detectPiRuntime(runtimePath).compatible, true, 'requires installed pinned SDK; never silently skip');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mh-cache-prefix-acceptance-')), project = path.join(root, 'project'), sessions = path.join(root, 'sessions');
  await fs.mkdir(project); await fs.mkdir(sessions); await fs.writeFile(path.join(project, 'large.txt'), large);
  const model = config.model || MODEL, source = {id: config.sourceId || 'synthetic-cache-source', revision: config.revision || 1,
    api: 'openai-completions', baseUrl: 'https://synthetic.invalid/v1', apiKey: 'SYNTHETIC_PREFIX_KEY',
    models: [{id: model, input: ['text'], reasoning: {mode: 'disabled'}, outputBudget: {mode: 'explicit', maxTokens: 2048}}]};
  const payloads = [], observations = [], durations = [], registeredOrders = []; let adapter, phase = 'ordinary';
  t.after(async () => {
    try {await adapter?.close();} finally {
      const absolute = await fs.realpath(root), temporary = await fs.realpath(os.tmpdir());
      assert.equal(path.dirname(absolute), temporary); assert.match(path.basename(absolute), /^mh-cache-prefix-acceptance-/);
      await fs.rm(absolute, {recursive: true, force: true});
    }
  });
  adapter = new PiSdkAdapter({cwd: project, projectRoot: project, sessionRoot: sessions, runtimePath, executionMode: 'read-only',
    ...(config.projection ? {toolResultProjection: config.projection} : {}),
    ...(config.registrationOrder ? {sdkLoader: async () => {
      const sdk = await import(pathToFileURL(runtimePath).href);
      return {...sdk, createAgentSession(options) {
        const reverse = config.registrationOrder === 'reverse';
        const customTools = reverse ? [...options.customTools].reverse() : options.customTools;
        const tools = reverse ? [...options.tools].reverse() : options.tools;
        registeredOrders.push(customTools.map(tool => tool.name));
        return sdk.createAgentSession({...options, customTools, tools});
      }};
    }} : {}),
    model, mhSessionId: config.owner || 'synthetic-mh-cache-owner', sourceConnectionId: source.id, modelSource: source,
    piContextSnapshot: resolvePiContext(source.models[0], source.api, {autoCompactEnabled: false, contextWindow: 131072, keepRecentTokens: 1024}, source),
    onEvent: event => {const normalized = event.params?.normalized; if (normalized?.kind === 'request_observation') observations.push(normalized.observation);},
    recoveryTransport: {fetch: async (url, init) => {
      assert.equal(new URL(url).hostname, 'synthetic.invalid');
      const payload = JSON.parse(init.body); assert.equal(payload.model, model);
      payloads.push({phase, payload}); assert.ok(payloads.length < 30, 'bounded synthetic request count');
      return config.respond ? config.respond({payload, phase, count: payloads.length}) : sse('SYNTHETIC_ANSWER', {read: config.read ?? null});
    }}});
  await adapter.start(); const {sessionId} = await adapter.sessionNew();
  return {adapter, sessionId, project, payloads, observations, durations, registeredOrders, source,
    async run(text, nextPhase = 'ordinary') {phase = nextPhase; const start = performance.now();
      const result = await adapter.sessionPrompt({sessionId, text}); durations.push(Math.round((performance.now() - start) * 100) / 100);
      assert.equal(result.status, 'completed', result.error); return result;},
    async compact() {phase = 'manual_compact'; return adapter.executeCommand({name: 'compact', nativeId: sessionId, timeoutMs: 5000});},
    latest() {return [...new Map(observations.map(row => [row.requestId, row])).values()];}};
}

test('legacy-v1 adjacent large-tool requests retain their earlier messages and expose the later turn-boundary difference', {timeout: 20000}, async t => {
  const f = await fixture(t, {projection: 'legacy-v1', respond({count}) {
    if (count === 1) return sse('', {tool: {id: 'read-large-one', name: 'mh_read_file', args: {path: 'large.txt'}}, read: 400});
    if (count === 2) return sse('', {tool: {id: 'list-after-large', name: 'mh_list_directory', args: {path: '.'}}, read: 400});
    return sse('SYNTHETIC_ANSWER', {read: 400});
  }});
  const first = await f.run('Read the synthetic large file and then list its directory.');
  assert.equal(f.payloads.length, 3);
  const followup = f.payloads[1].payload, third = f.payloads[2].payload;
  const tool = followup.messages.find(row => row.role === 'tool' && row.tool_call_id === 'read-large-one');
  assert.ok(String(tool?.content).includes(MARKER)); assert.ok(Buffer.byteLength(String(tool.content)) > 16000);
  assert.deepEqual(third.messages.slice(0, followup.messages.length), followup.messages);
  assert.deepEqual(third.tools, followup.tools);
  assert.equal(first.usage.cacheAccounting.requestCount, 3);
  assert.equal(first.usage.cacheAccounting.cachedInputTokens, 1200, '3 x 400 is synthetic reported usage, not an empirical cache result');
  for (let turn = 2; turn <= 4; turn++) await f.run(`Synthetic follow-up ${turn}.`);
  const turnThree = f.payloads[4].payload, turnFour = f.payloads[5].payload;
  const canonical = f.adapter.session.messages.find(row => row.role === 'toolResult' && row.toolCallId === 'read-large-one');
  assert.ok(JSON.stringify(canonical.content).includes(MARKER), 'wire projection must never destroy the canonical evidence');
  assert.equal(Object.hasOwn(canonical.details.toolEvidence, 'projectionPolicy'), false, 'explicit legacy control retains an unversioned receipt');
  t.diagnostic(JSON.stringify({case: 'turn-three-to-four', policy: 'legacy-v1', ...structure(turnThree, turnFour), localTurnMilliseconds: f.durations,
    usageEvidence: 'synthetic_vendor_fixture_only'}));
});

test('default stable projection fixes the first large receipt and never rewrites it at turn four, while immutable retrieval still returns original A', {timeout: 20000}, async t => {
  let reference, retrievalRequested = false;
  const f = await fixture(t, {respond({count, phase}) {
    if (count === 1) return sse('', {tool: {id: 'stable-read-original-A', name: 'mh_read_file', args: {path: 'large.txt'}}});
    if (phase === 'retrieve' && !retrievalRequested) {
      retrievalRequested = true;
      return sse('', {tool: {id: 'recover-original-A', name: 'mh_read_tool_result', args: {reference, offset: 0, limit: 8192}}});
    }
    return sse('SYNTHETIC_ANSWER');
  }});
  await f.run('Read original synthetic evidence A once.');
  const first = f.payloads[1].payload;
  const projected = first.messages.find(row => row.role === 'tool' && row.tool_call_id === 'stable-read-original-A');
  const text = String(projected?.content);
  assert.ok(text.length <= 16384, `first wire receipt must already honor its fixed 16K projection budget; got ${text.length}`);
  reference = text.match(/ev_[a-f0-9]{64}/)?.[0];
  assert.ok(reference, 'large receipt carries an immutable original-result reference on its first request');
  assert.match(text, new RegExp(MARKER + '0000')); assert.match(text, new RegExp(MARKER + '0239'));
  const canonical = f.adapter.session.messages.find(row => row.role === 'toolResult' && row.toolCallId === 'stable-read-original-A');
  const canonicalBefore = JSON.stringify(canonical.content), descriptor = canonical.details.toolEvidence;
  assert.ok(canonicalBefore.length > 16384); assert.ok(canonicalBefore.includes(MARKER + '0000'));
  assert.deepEqual(descriptor.projectionPolicy, {version: 1, mode: 'stable-v1', maxChars: 16384});
  assert.equal(descriptor.ownerSessionId, f.sessionId); assert.equal(descriptor.mhSessionId, 'synthetic-mh-cache-owner');
  assert.equal(descriptor.reference, reference); assert.equal(descriptor.recoverable, true);
  await fs.writeFile(path.join(f.project, 'large.txt'), 'SYNTHETIC_CURRENT_DISK_B_NOT_ORIGINAL_A');
  for (let turn = 2; turn <= 4; turn++) await f.run(`Stable projection ordinary follow-up ${turn}.`);
  const third = f.payloads[3].payload, fourth = f.payloads[4].payload;
  assert.deepEqual(fourth.messages.slice(0, third.messages.length), third.messages, 'ordinary turn four must append; it cannot rewrite already transmitted tool content');
  for (const row of f.payloads.slice(1)) {
    const same = row.payload.messages.find(message => message.role === 'tool' && message.tool_call_id === 'stable-read-original-A');
    assert.equal(same.content, projected.content);
  }
  await f.run('Retrieve a bounded page of original A by its immutable reference.', 'retrieve');
  const recovered = f.payloads.at(-1).payload.messages.find(row => row.role === 'tool' && row.tool_call_id === 'recover-original-A');
  assert.match(String(recovered?.content), new RegExp(MARKER + '0000'));
  assert.equal(String(recovered.content).includes('SYNTHETIC_CURRENT_DISK_B_NOT_ORIGINAL_A'), false);
  assert.equal(JSON.stringify(canonical.content), canonicalBefore, 'request projection and recovery do not mutate the canonical original');
  const beforeCompact = f.payloads.at(-1).payload;
  const compact = await f.compact(); assert.equal(compact.status, 'completed');
  const compactTurnId = f.adapter.turnId;
  await f.run('Continue after explicitly requested SDK compaction.');
  const afterCompact = f.payloads.at(-1).payload;
  assert.notDeepEqual(afterCompact.messages, beforeCompact.messages, 'manual SDK summary is an explicit prefix boundary even under stable projection');
  const compactObservations = f.latest().filter(row => row.identity.turnId === compactTurnId);
  assert.ok(compactObservations.length > 0);
  assert.ok(compactObservations.every(row => row.declaredChangeReasons.includes('compaction_request')), 'a summary request is an attempted compaction, not proof of a committed history change');
  const postCompactObservation = f.latest().find(row => row.identity.turnId === f.adapter.turnId);
  assert.ok(postCompactObservation.declaredChangeReasons.includes('context_compacted'), 'first request after confirmed compaction identifies its committed prefix boundary');
  await f.run('Ordinary follow-up without another compaction.');
  const followingObservation = f.latest().find(row => row.identity.turnId === f.adapter.turnId);
  assert.equal(followingObservation.declaredChangeReasons.includes('context_compacted'), false, 'the committed boundary reason is consumed by its first actual request');
  assert.ok(f.latest().every(row => row.usage.cacheHitRatio === null), 'stable wire structure cannot invent an absent raw vendor cache counter');
  t.diagnostic(JSON.stringify({case: 'default-stable-turn-three-to-four', policy: 'stable-v1', ...structure(third, fourth),
    firstProjectedReceiptCharacters: text.length, canonicalContentCharacters: canonicalBefore.length, evidenceRecovered: true}));
  t.diagnostic(JSON.stringify({case: 'default-stable-explicit-compact', policy: 'stable-v1', ...structure(beforeCompact, afterCompact), reason: 'context_compacted'}));
});

test('legacy-v1 manual compact is an explicit history boundary and omitted raw cache counters remain unknown', {timeout: 20000}, async t => {
  const f = await fixture(t, {projection: 'legacy-v1', respond({count, phase}) {
    if (count === 1) return sse('', {tool: {id: 'read-before-compact', name: 'mh_read_file', args: {path: 'large.txt'}}});
    return sse(phase === 'manual_compact' ? 'SYNTHETIC_MANUAL_COMPACTION_SUMMARY: retain the owned immutable read evidence.' : 'SYNTHETIC_ANSWER');
  }});
  await f.run('Read synthetic large evidence.'); await f.run('Retain that evidence without rereading it.');
  const before = f.payloads.at(-1).payload, countBefore = f.payloads.length;
  const compact = await f.compact(); assert.equal(compact.status, 'completed');
  assert.ok(f.payloads.length > countBefore, 'real SDK compact uses the injected provider boundary');
  const after = await f.run('Continue after explicit compact.');
  assert.notDeepEqual(f.payloads.at(-1).payload.messages, before.messages, 'explicit SDK summary changes the actual history representation');
  assert.equal(after.usage.cacheAccounting.readKnown, false); assert.equal(after.usage.cacheAccounting.cachedInputTokens, null);
  assert.equal(after.usage.cacheAccounting.complete, false);
  const rows = f.latest();
  assert.ok(rows.every(row => row.usage.cacheHitRatio === null));
  const manualRows = rows.filter(row => row.identity.turnId !== rows[0].identity.turnId && row.contextCoverage.state === 'unknown');
  assert.ok(manualRows.length > 0);
  t.diagnostic(JSON.stringify({case: 'manual-compact', policy: 'legacy-v1', ...structure(before, f.payloads.at(-1).payload),
    providerRequestsForCompact: f.payloads.length - countBefore - 1, usageEvidence: 'raw_cache_fields_omitted'}));
});

test('legacy-v1 source, model and MH session boundaries cannot borrow a previous request baseline or another conversation text', {timeout: 20000}, async t => {
  const configs = [{owner: 'owner-a', sourceId: 'source-a', model: MODEL}, {owner: 'owner-b', sourceId: 'source-a', model: MODEL},
    {owner: 'owner-a', sourceId: 'source-b', model: MODEL}, {owner: 'owner-a', sourceId: 'source-a', model: MODEL + '-other'}];
  const baselines = [];
  for (let index = 0; index < configs.length; index++) {
    const f = await fixture(t, {...configs[index], projection: 'legacy-v1'}), prompt = 'PRIVATE_SYNTHETIC_OWNER_TEXT_' + index;
    await f.run(prompt); await f.run('Same owned binding follow-up.');
    const rows = f.latest(); assert.equal(rows.length, 2); assert.equal(rows[0].prefix.change, 'baseline_unavailable');
    assert.equal(rows[0].prefix.previousRequestId, null);
    assert.equal(rows[0].identity.sourceId, configs[index].sourceId); assert.equal(rows[0].identity.model, configs[index].model);
    assert.equal(rows[0].identity.ownerSessionId, configs[index].owner);
    assert.equal(rows[0].identity.nativeSessionIdHash, rows[1].identity.nativeSessionIdHash);
    for (let other = 0; other < index; other++) assert.equal(JSON.stringify(f.payloads).includes('PRIVATE_SYNTHETIC_OWNER_TEXT_' + other), false);
    baselines.push(rows[0].identity.nativeSessionIdHash);
  }
  assert.equal(new Set(baselines).size, 4);
});

test('legacy-v1 same tool definitions in a changed selection order are diagnosed from actual wire rather than claimed as a cache miss', {timeout: 20000}, async t => {
  const f = await fixture(t, {projection: 'legacy-v1'}); await f.run('Record the original tool registration.');
  const names = f.adapter.session.getActiveToolNames(); assert.ok(names.length > 2);
  f.adapter.session.setActiveToolsByName([...names].reverse());
  await f.run('Record the equivalent tools after deliberate reordering.');
  const [before, after] = f.payloads.map(row => row.payload), rows = f.latest();
  assert.deepEqual(before.tools.map(tool => tool.function.name).sort(), after.tools.map(tool => tool.function.name).sort());
  const changed = Boolean(firstDifference(before.tools, after.tools));
  assert.equal(rows[1].prefix.observedChanges.includes('tools_changed'), changed);
  assert.equal(rows[1].usage.cacheHitRatio, null, 'structure alone cannot fill absent raw vendor cache counters');
  assert.equal(rows[1].policy.effect, 'wire_fields_do_not_prove_provider_cache_or_billing');
  t.diagnostic(JSON.stringify({case: 'tool-selection-order', policy: 'legacy-v1', ...structure(before, after), usageEvidence: 'raw_cache_fields_omitted'}));
});

test('opposite real SDK registration orders distinguish wire order from equivalent schemas without inventing cache evidence', {timeout: 20000}, async t => {
  const forward = await fixture(t, {projection: 'legacy-v1', registrationOrder: 'forward'});
  const reverse = await fixture(t, {projection: 'legacy-v1', registrationOrder: 'reverse'});
  assert.deepEqual(reverse.registeredOrders[0], [...forward.registeredOrders[0]].reverse(), 'the actual SDK receives opposite registration arrays');
  await forward.run('Compare only the tool declarations.'); await reverse.run('Compare only the tool declarations.');
  const a = forward.payloads[0].payload.tools, b = reverse.payloads[0].payload.tools;
  const byName = tools => [...tools].sort((x, y) => x.function.name.localeCompare(y.function.name));
  assert.deepEqual(byName(b), byName(a), 'the registration-order experiment changes no schema or tool capability');
  for (const f of [forward, reverse]) {
    assert.equal(f.latest()[0].usage.cacheHitRatio, null);
    assert.equal(f.latest()[0].prefix.change, 'baseline_unavailable', 'independent native owners do not borrow a comparison baseline');
  }
  t.diagnostic(JSON.stringify({case: 'actual-tool-registration-order', policy: 'legacy-v1', equivalentToolSchemas: true,
    wireOrderChanged: Boolean(firstDifference(a, b)), firstToolDifference: firstDifference(a, b, 'tools'),
    toolCount: a.length, providerCacheEffect: 'not_measured', billingEffect: 'not_measured'}));
});
