'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { applyAdapterEvent, textFromEvents, executionFromEvents } = require('../app/lib/turn-view');
const { compactPersistedSession, migrateState } = require('../app/lib/store');

const ROOT = path.resolve(__dirname, '..');

test('catalog arrivals refresh the active slash query once per frame and do not reopen a closed menu', () => {
  const source = fs.readFileSync(path.join(ROOT, 'v05/js/composer.js'), 'utf8');
  const start = source.indexOf('    let slashRefreshScheduled');
  const end = source.indexOf('    function warmComposerCatalogs', start);
  const frames = [], rendered = [];
  const env = { el: { isConnected: true }, menuOpen: true, st: { mention: { kind: '/', query: 'g' } },
    requestAnimationFrame: callback => frames.push(callback), openPromptMenu: query => rendered.push(query) };
  vm.runInNewContext(source.slice(start, end) + 'this.refresh = refreshSlashMenu;', env);
  env.refresh();
  env.st.mention.query = 'goal';
  env.refresh();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.deepEqual(rendered, ['goal']);
  env.refresh();
  env.menuOpen = false;
  frames.shift()();
  assert.deepEqual(rendered, ['goal']);
  env.menuOpen = true;
  env.st.mention = { kind: '$', query: 'inspect' };
  env.refresh();
  frames.shift()();
  assert.deepEqual(rendered, ['goal', 'inspect']);
});

test('applyAdapterEvent coalesces consecutive ACP text/thought chunks immutably with identical folded output', () => {
  const retained = [];
  const buf = [];
  for (let i = 0; i < 600; i++) {
    const ev = {
      type: 'notification',
      method: 'session/update',
      params: {
        sessionId: 'acp_s1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `词${i} ` } },
      },
    };
    retained.push(ev);
    applyAdapterEvent(buf, ev);
  }
  for (let i = 0; i < 300; i++) {
    const ev = {
      type: 'notification',
      method: 'session/update',
      params: {
        sessionId: 'acp_s1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `想${i} ` } },
      },
    };
    retained.push(ev);
    applyAdapterEvent(buf, ev);
  }
  assert.equal(buf.length, 2, '900 consecutive ACP chunks collapse to 2 coalesced events');
  assert.equal(retained[0].params.update.content.text, '词0 ', 'adapter retained event must never be mutated');
  const scope = { sessionId: 'acp_s1' };
  assert.equal(textFromEvents('grok', buf, scope, 'acp'), textFromEvents('grok', retained, scope, 'acp'));
  assert.deepEqual(executionFromEvents('grok', buf, scope, 'acp'), executionFromEvents('grok', retained, scope, 'acp'));
});

test('applyAdapterEvent coalesces consecutive Codex text/reasoning/command-output deltas immutably', () => {
  const retained = [];
  const buf = [];
  const push = (ev) => { retained.push(ev); applyAdapterEvent(buf, ev); };
  for (let i = 0; i < 400; i++) {
    push({ type: 'notification', method: 'item/agentMessage/delta', params: { threadId: 't1', turnId: 'u1', itemId: 'm1', delta: `a${i} ` } });
  }
  for (let i = 0; i < 200; i++) {
    push({ type: 'notification', method: 'item/reasoning/summaryTextDelta', params: { threadId: 't1', turnId: 'u1', itemId: 'r1', summaryIndex: 0, delta: `r${i} ` } });
  }
  for (let i = 0; i < 200; i++) {
    push({ type: 'notification', method: 'item/commandExecution/outputDelta', params: { threadId: 't1', turnId: 'u1', itemId: 'c1', delta: `line-${i}\n` } });
  }
  assert.equal(buf.length, 3, '800 consecutive Codex deltas collapse to 3 coalesced events');
  assert.equal(retained[0].params.delta, 'a0 ', 'Codex adapter retained delta must never be mutated');
  const scope = { threadId: 't1', turnId: 'u1' };
  assert.equal(textFromEvents('codex', buf, scope, 'codex'), textFromEvents('codex', retained, scope, 'codex'));
  assert.deepEqual(executionFromEvents('codex', buf, scope, 'codex'), executionFromEvents('codex', retained, scope, 'codex'));
});

test('compactPersistedSession trims completed outputs/details/progress/diffs/tools and raw prefix hashes while preserving drift and usage', () => {
  const big = 'HEAD_' + 'x'.repeat(20000) + '_TAIL';
  const session = {
    id: 's_compact',
    engine: 'pi',
    project: 'D:/synthetic/proj',
    messages: [
      {
        id: 'a1',
        role: 'agent',
        engine: 'pi',
        status: 'completed',
        text: 'final answer stays intact',
        execution: {
          items: [{
            id: 'i1',
            type: 'commandExecution',
            status: 'completed',
            output: big,
            detail: big,
            progress: 'P_' + 'p'.repeat(5000) + '_END',
            diffs: [{ path: 'a.js', oldText: big, newText: big }],
            files: [{ path: 'a.js', diff: '@@ -1 +1 @@\n-a\n+b' }],
            collaboration: { source: 'pi-managed', children: [{ title: 'Sub', status: 'completed' }] },
          }],
          cacheObservations: [{
            version: 1,
            requestId: 'req_1',
            usage: { reported: true, complete: true, counts: { prompt: 1000, fresh: 200, read: 800, write: 0, output: 50 }, cacheHitRatio: 0.8 },
            latency: { version: 1, basis: 'actual_fetch', firstOutputTextMs: 120, totalMs: 850 },
            prefix: {
              hashScope: 'hmac_sha256_runtime',
              messageCount: 64,
              hashesComplete: true,
              messageHashes: Array.from({ length: 64 }, () => 'a'.repeat(64)),
              messageHashesOmitted: 0,
              change: 'history_appended',
              segmentLengths: { systemUtf8Bytes: 100, toolsUtf8Bytes: 200, historyUtf8Bytes: 4000, messageUtf8Bytes: Array(64).fill(62), complete: true },
              drift: { comparable: true, firstChangedRegion: 'none', stableHistoryUtf8Bytes: 4000 },
            },
          }],
        },
        tools: [{ id: 'i1', kind: 'commandExecution', summary: 'run', detail: big, output: big, status: 'done' }],
      },
    ],
  };
  const before = Buffer.byteLength(JSON.stringify(session));
  const out = compactPersistedSession(session);
  const after = Buffer.byteLength(JSON.stringify(out));
  assert.ok(after < before * 0.2, `expected >5x reduction, before=${before} after=${after}`);
  const msg = out.messages[0];
  const item = msg.execution.items[0];
  assert.match(item.output, /^HEAD_/);
  assert.match(item.output, /_TAIL$/);
  assert.match(item.output, /已折叠/);
  assert.ok(item.output.length <= 2600);
  assert.ok(item.detail.length <= 1300);
  assert.ok(item.progress.length <= 260);
  assert.equal(item.files[0].diff, '@@ -1 +1 @@\n-a\n+b');
  assert.equal(item.collaboration.children[0].title, 'Sub');
  assert.ok(msg.tools[0].detail.length <= 320);
  const obs = msg.execution.cacheObservations[0];
  assert.deepEqual(obs.prefix.messageHashes, []);
  assert.equal(obs.prefix.messageHashesOmitted, 64);
  assert.deepEqual(obs.prefix.segmentLengths.messageUtf8Bytes, []);
  assert.equal(obs.prefix.segmentLengths.historyUtf8Bytes, 4000);
  assert.equal(obs.prefix.drift.comparable, true);
  assert.equal(obs.prefix.drift.stableHistoryUtf8Bytes, 4000);
  assert.equal(obs.usage.cacheHitRatio, 0.8);
  assert.equal(obs.latency.firstOutputTextMs, 120);
  assert.equal(migrateState({ version: 1, sessions: { s_compact: session } }).sessions.s_compact.messages[0].text, 'final answer stays intact');
});

test('composer paintBar skips innerHTML rewrite and fitBar reflow on repeated typing keystrokes', () => {
  const src = fs.readFileSync(path.join(ROOT, 'v05/js/composer.js'), 'utf8');
  const start = src.indexOf('    function renderBar() {');
  const end = src.indexOf('    const FIT_MAX = 5;', start);
  assert.ok(start > 0 && end > start);
  let fitCount = 0, syncCount = 0, leftWrites = 0, rightWrites = 0, sendWrites = 0;
  const makeEl = (onWrite) => {
    let val = '';
    return {
      get innerHTML() { return val; },
      set innerHTML(v) { val = v; onWrite(); },
    };
  };
  const leftEl = makeEl(() => { leftWrites++; });
  const rightEl = makeEl(() => { rightWrites++; });
  const sendEl = makeEl(() => { sendWrites++; });
  const input = { value: '' };
  const ctx = {
    st: { target: { kind: 'agent', id: 'codex' }, mode: 'project', project: 'D:/p', model: 'gpt-5', effort: 'high', refs: [], files: [], sending: false, skillNames: [], mcpServerNames: [] },
    thread: true, local: null, opts: { sessionId: 's1' },
    getSession: () => ({ id: 's1', busy: false, project: 'D:/p' }),
    sessionBusy: () => false,
    historyCannotResume: () => false,
    pill: (k, body, tip, cls) => `<button data-cmp="${k}" class="${cls || ''}" title="${tip || ''}">${body}</button>`,
    selectedCatalog: () => ({ status: 'ready', currentModel: 'gpt-5', currentEffort: 'high', models: [{ id: 'gpt-5', name: 'GPT-5', efforts: ['low', 'high'] }] }),
    effortsOf: () => ['low', 'high'],
    M: {
      submissionInFlight: () => false,
      agents: () => [{ id: 'codex', state: 'ok' }],
      executionModes: () => ['read-only', 'project', 'full'],
      capabilities: () => ({}),
      modelCatalog: () => ({ status: 'ready', currentModel: 'gpt-5', currentEffort: 'high', models: [{ id: 'gpt-5', name: 'GPT-5', efforts: ['low', 'high'] }] }),
      agentUsable: () => true,
      agentTitle: () => 'Codex',
      modeMeta: () => ({ label: '项目读写', desc: '', cls: '' }),
      effortOptions: () => ['low', 'high'],
      modelSource: () => null,
      modelSources: [],
    },
    MH: {
      esc: String, icon: (n) => `<i ${n}>`, tile: () => '<tile>', effortLabel: String,
      engineName: () => 'Codex', contextMeter: true,
      MODE_INFO: { project: { icon: 'edit', label: '项目读写', desc: '' }, 'read-only': { icon: 'eye', label: '只读', desc: '' } },
    },
    esc: String,
    modelName: (_e, m) => m,
    matchAntigravityVariant: () => null,
    input, leftEl, rightEl, sendEl, contextMeter: { update() {} },
    sendTip: () => '发送',
    fitBar: () => { fitCount++; },
    syncLook: () => { syncCount++; },
  };
  vm.runInNewContext(src.slice(start, end) + '\nthis.renderBar = renderBar;', ctx);
  ctx.renderBar(); // initial empty render
  assert.equal(fitCount, 1);
  input.value = 'a';
  ctx.renderBar(); // empty -> hasDraft flips send button disabled->enabled
  assert.equal(fitCount, 2);
  const afterSecond = { fitCount, leftWrites, rightWrites, sendWrites };
  for (let i = 0; i < 20; i++) {
    input.value += 'x';
    ctx.renderBar();
  }
  assert.equal(fitCount, afterSecond.fitCount, 'typing additional characters must trigger 0 fitBar layout reflows');
  assert.equal(leftWrites, afterSecond.leftWrites, 'left toolbar DOM must not be rewritten on keystrokes');
  assert.equal(rightWrites, afterSecond.rightWrites, 'right toolbar DOM must not be rewritten on keystrokes');
  assert.equal(sendWrites, afterSecond.sendWrites, 'send button DOM must not be rewritten while draft stays non-empty');
  assert.ok(syncCount >= 20, 'lightweight syncLook still runs');
});

test('agent-view structSig + patchStreamText updates streaming text in place without rebuilding tool items', () => {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MH = {
    esc, rich: (t) => '<p>' + esc(t) + '</p>', icon: (n) => `[${n}]`, tile: () => '[tile]', sym: () => '[sym]',
    engineName: String, effortLabel: String, modeLabel: String, tokens: String, basename: String,
    duration: () => '1 秒', promptTokens: () => 0,
    api: { get: async () => ({}), post: async () => ({}), qs: () => '', stream: () => () => {} },
    emit() {}, on: () => () => {}, actions: {},
    model: {
      settings: { autoCollapse: true },
      task: () => null,
      modelInfo: () => null,
      modelSource: () => null,
      children: new Map(),
      sessionStatus: () => ({ key: 'running' }),
    },
  };
  const env = {
    window: { MH }, MH, CSS: { escape: String },
    document: { hidden: false, addEventListener() {} },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    Number, Date, Set, Map, WeakMap, console,
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'v05/js/agent-view.js'), 'utf8'), env);
  const items = Array.from({ length: 40 }, (_, i) => ({
    id: `tool_${i}`, type: 'read', title: `file_${i}.js`, status: 'completed', output: 'x'.repeat(2000),
  }));
  const session = { id: 's1', engine: 'codex', project: 'D:/p' };
  const msg = {
    id: 'm1', role: 'agent', engine: 'codex', status: 'streaming', text: 'First chunk',
    execution: { items, thoughts: [] }, tools: [],
  };
  const s1 = MH.msg.structSig(msg);
  const full1 = MH.msg.sig(msg);

  // Appending text must change full sig while keeping structSig identical
  msg.text = 'First chunk + second chunk';
  const s2 = MH.msg.structSig(msg);
  const full2 = MH.msg.sig(msg);
  assert.equal(s1, s2, 'pure text append keeps structSig identical');
  assert.notEqual(full1, full2, 'full sig reflects appended text');

  // Mock minimal mounted element containing .am-text + .md
  let patchedInner = '<div class="md"><p>First chunk</p></div>';
  const classes = new Set();
  const textBox = {
    hasAttribute: () => false,
    classList: { toggle(c, on) { if (on) classes.add(c); else classes.delete(c); } },
    querySelector: (sel) => sel === '.md' ? { textContent: 'First chunk' } : null,
    get innerHTML() { return patchedInner; },
    set innerHTML(v) { patchedInner = v; },
  };
  const mountedEl = { querySelector: (sel) => sel === '.am-text' ? textBox : null };
  const ok = MH.msg.patchStreamText(mountedEl, msg, { session, streamActive: true, streamAppend: false });
  assert.equal(ok, true, 'patchStreamText succeeds in-place');
  assert.match(patchedInner, /First chunk \+ second chunk/);
  assert.equal(classes.has('is-streaming'), true);

  // Structural change (new tool item) MUST change structSig so full render runs
  msg.execution.items.push({ id: 'tool_40', type: 'read', title: 'new.js', status: 'running' });
  const s3 = MH.msg.structSig(msg);
  assert.notEqual(s2, s3, 'structural change invalidates structSig');
});

test('group-lane sibling rev updates preserve structSig fastPatch while owned subagents and ended-sig cache stay accurate', () => {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const tasks = new Map();
  const children = new Map();
  const MH = {
    esc, rich: (t) => '<p>' + esc(t) + '</p>', icon: (n) => `[${n}]`, tile: () => '[tile]', sym: () => '[sym]',
    engineName: String, effortLabel: String, modeLabel: String, tokens: String, basename: String,
    duration: () => '1 秒', promptTokens: () => 0,
    api: { get: async () => ({}), post: async () => ({}), qs: () => '', stream: () => () => {} },
    emit() {}, on: () => () => {}, actions: {},
    model: {
      settings: { autoCollapse: true },
      task: (id) => tasks.get(id) || null,
      modelInfo: () => null,
      modelSource: () => null,
      children,
      sessionStatus: () => ({ key: 'running' }),
    },
  };
  const env = {
    window: { MH }, MH, CSS: { escape: String },
    document: { hidden: false, addEventListener() {} },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    Number, Date, Set, Map, WeakMap, console,
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'v05/js/agent-view.js'), 'utf8'), env);

  // Sibling group lane updates must NOT invalidate structSig for an active turn
  children.set('lane_peer', { id: 'lane_peer', rev: 1, busy: true, groupLane: { parentSessionId: 'g1', memberId: 'codex' } });
  children.set('other_sub', { id: 'other_sub', rev: 1, busy: true, managedOrigin: { parentTurnId: 'other_turn' } });
  const liveMsg = {
    id: 'm_live', role: 'agent', engine: 'antigravity', status: 'streaming', turnId: 'turn_1',
    text: 'Streaming part 1', execution: { items: [], thoughts: [] }, tools: [],
  };
  const baseStruct = MH.msg.structSig(liveMsg);
  children.set('lane_peer', { id: 'lane_peer', rev: 99, busy: true, groupLane: { parentSessionId: 'g1', memberId: 'codex' } });
  children.set('other_sub', { id: 'other_sub', rev: 42, busy: false, managedOrigin: { parentTurnId: 'other_turn' } });
  assert.equal(MH.msg.structSig(liveMsg), baseStruct, 'sibling group lane and unrelated child revs must not break fastPatch');

  // Owned managed subagent for the same turn MUST invalidate structSig
  children.set('owned_sub', { id: 'owned_sub', rev: 1, busy: true, managedOrigin: { parentTurnId: 'turn_1' } });
  const withOwned1 = MH.msg.structSig(liveMsg);
  assert.notEqual(withOwned1, baseStruct, 'owned managed subagent affects structSig');
  children.set('owned_sub', { id: 'owned_sub', rev: 2, busy: false, managedOrigin: { parentTurnId: 'turn_1' } });
  assert.notEqual(MH.msg.structSig(liveMsg), withOwned1, 'owned managed subagent rev change invalidates structSig');

  // Ended message sig WeakMap cache skips re-scanning unchanged historical tool items
  let toolDetailReads = 0;
  const endedItems = Array.from({ length: 30 }, (_, i) => ({
    id: `done_${i}`, type: 'read', status: 'completed',
    get detail() { toolDetailReads++; return 'd'; },
  }));
  const endedMsg = {
    id: 'm_done', role: 'agent', engine: 'codex', status: 'completed', text: 'Done.',
    execution: { items: endedItems, thoughts: [] }, tools: [],
  };
  const sigA = MH.msg.sig(endedMsg);
  const readsAfterFirst = toolDetailReads;
  assert.ok(readsAfterFirst >= 30);
  const sigB = MH.msg.sig(endedMsg);
  assert.equal(sigB, sigA);
  assert.equal(toolDetailReads, readsAfterFirst, 'cached ended sig must not re-read unchanged historical tool details');

  // Queued group placeholder shows calm queue state, pending model badge, and .is-queued without fake timer
  tasks.set('t_q', { id: 't_q', status: 'queued', queueReason: { code: 'session-busy' } });
  const queuedMsg = {
    id: 'm_q', role: 'agent', engine: 'codex', status: 'streaming', taskId: 't_q',
    laneSessionId: 'lane_codex', laneMessageId: null, requestedModel: 'gpt-5',
    deliveryState: 'preparing', text: '', startedAt: null, createdAt: '2026-12-02T14:03:00Z',
    groupTurn: { roundId: 'r2' }, execution: { items: [], thoughts: [] }, tools: [],
  };
  const qHtml = MH.msg.agentHtml(queuedMsg, { session: { id: 'g1', busy: true, groupChat: { roundId: 'r2', status: 'active' } }, ui: {} });
  assert.match(qHtml, /class="am is-queued"/);
  assert.match(qHtml, /am-stage is-queued">排队中 · 等上一轮完成</);
  assert.match(qHtml, /gpt-5（待确认）/);
  assert.doesNotMatch(qHtml, /连接引擎中|data-live-since/);
});

test('composer slash resourceMatchRank blocks short ASCII prose hits like /sw -> swipe while ranking name matches first', () => {
  const src = fs.readFileSync(path.join(ROOT, 'v05/js/composer.js'), 'utf8');
  const start = src.indexOf('    function resourceMatchRank(');
  const end = src.indexOf('    function openPromptMenu(', start);
  assert.ok(start > 0 && end > start, 'resourceMatchRank found in composer.js');
  const env = {};
  vm.runInNewContext(src.slice(start, end) + '\nthis.rank = resourceMatchRank;', env);
  const make = (slug, title, detail) => ({
    slug, title, detail,
    slugLower: slug.toLowerCase(),
    titleLower: title.toLowerCase(),
    nameKey: (slug + ' ' + title).toLowerCase(),
    detailKey: detail.toLowerCase(),
  });
  const mag = make('magazine-web-ppt', 'magazine-web-ppt', 'Grok · horizontal swipe deck editorial magazine');
  const swift = make('swift-helper', 'swift-helper', 'Swift language helper');
  const mid = make('my-swarm-tool', 'my-swarm-tool', 'helper');
  assert.equal(env.rank(mag, 'sw'), -1, 'short ASCII /sw must not match swipe buried in description');
  assert.equal(env.rank(swift, 'sw'), 0, 'name prefix match ranks 0');
  assert.equal(env.rank(mid, 'sw'), 1, 'name substring match ranks 1');
  assert.equal(env.rank(mag, 'swipe'), -1, 'command-like names must not match prose alone');
  assert.equal(env.rank(make('index', 'index', "when the user's main goal is design"), 'goal'), -1);
  assert.equal(env.rank(make('goal-tracker', 'goal-tracker', ''), 'goal'), 0);
  assert.equal(env.rank(mag, '杂志'), -1);
  assert.equal(env.rank(make('mag', 'mag', '生成电子杂志风格'), '杂志'), 2, 'CJK description search still works');
});

test('LOCAL_REQUEST_TIMEOUT / LOCAL_RECEIPT_UNKNOWN copy is deduplicated and preserves error code', () => {
  const apiSrc = fs.readFileSync(path.join(ROOT, 'v05/js/api.js'), 'utf8');
  const composerSrc = fs.readFileSync(path.join(ROOT, 'v05/js/composer.js'), 'utf8');
  // Extract the exact receiptPending formatting block inside submit()
  const blockStart = composerSrc.indexOf("if (submitted.receiptPending && explicitDelivery !== 'accepted')");
  assert.ok(blockStart > 0, 'receiptPending error block exists in composer.js');
  const blockEnd = composerSrc.indexOf('cleanupRetry =', blockStart);
  assert.ok(blockEnd > blockStart);
  const snippet = composerSrc.slice(blockStart, blockEnd);

  const runCase = (errInput) => {
    const env = {
      submitted: { receiptPending: true },
      explicitDelivery: null,
      sameSubmittedView: () => true,
      st: { receiptSessionId: null },
      s: { id: 'sess_1' },
      err: errInput,
      errCode: errInput.code || '',
      Error, Object, String,
    };
    vm.runInNewContext(snippet, env);
    return env.err;
  };

  // Run api.js timeout error through composer's receiptPending block
  const timeoutMsgMatch = apiSrc.match(/LOCAL_REQUEST_TIMEOUT[\s\S]{0,160}new Error\('([^']+)'\)|new Error\('([^']+)'\)[\s\S]{0,160}LOCAL_REQUEST_TIMEOUT/);
  const apiTimeoutMsg = (timeoutMsgMatch && (timeoutMsgMatch[1] || timeoutMsgMatch[2])) || '本机请求超时，提交回执待核对，草稿已保留';
  const timeoutErr = runCase(Object.assign(new Error(apiTimeoutMsg), { status: 0, code: 'LOCAL_REQUEST_TIMEOUT' }));
  assert.equal(timeoutErr.code, 'LOCAL_REQUEST_TIMEOUT');
  assert.equal((timeoutErr.message.match(/请先查看原任务/g) || []).length, 1, 'must mention 请先查看原任务 exactly once: ' + timeoutErr.message);
  assert.equal((timeoutErr.message.match(/待核对/g) || []).length, 1, 'must mention 待核对 exactly once: ' + timeoutErr.message);
  assert.match(timeoutErr.message, /本机请求超时/);
  assert.match(timeoutErr.message, /草稿已保留/);
  assert.match(timeoutErr.message, /沿用原请求标识/);

  const unknownErr = runCase(Object.assign(new Error('提交回执不完整，结果待核对，草稿已保留'), { status: 0, code: 'LOCAL_RECEIPT_UNKNOWN' }));
  assert.equal(unknownErr.code, 'LOCAL_RECEIPT_UNKNOWN');
  assert.equal((unknownErr.message.match(/请先查看原任务/g) || []).length, 1, 'must not repeat 请先查看原任务');
  assert.equal((unknownErr.message.match(/待核对/g) || []).length, 1, 'must not repeat 待核对');

  const genericErr = runCase(Object.assign(new Error('网络断开，请先查看原任务'), { status: 0 }));
  assert.equal((genericErr.message.match(/请先查看原任务/g) || []).length, 1, 'generic error must not duplicate 请先查看原任务');
  assert.match(genericErr.message, /结果待核对/);
  assert.match(genericErr.message, /沿用原请求标识/);
});

test('failSubmissionPreview clears stuck 发送中… state, updates threadRelevantSig, and reconciles via delivery-status', async () => {
  const modelSrc = fs.readFileSync(path.join(ROOT, 'v05/js/model.js'), 'utf8');
  const threadSrc = fs.readFileSync(path.join(ROOT, 'v05/js/view-thread.js'), 'utf8');
  const events = [];
  const getCalls = [];
  let deliveryReply = { found: true, deliveryState: 'accepted' };
  const MH = {
    state: { ui: {} },
    emit(evt, data) { events.push({ evt, data }); },
    on() { return () => {}; },
    save() {},
    typingActive() { return false; },
    afterTyping(fn) { fn(); },
    clearTyping() {},
    api: {
      qs(q) {
        const parts = Object.entries(q || {}).filter(([, v]) => v != null).map(([k, v]) => k + '=' + encodeURIComponent(v));
        return parts.length ? '?' + parts.join('&') : '';
      },
      async get(url) {
        getCalls.push(url);
        if (url.includes('/delivery-status')) return deliveryReply;
        if (url === '/api/sessions/s1') return { id: 's1', rev: 2, messages: [{ id: 'u1', role: 'user', text: 'hello' }] };
        if (url.startsWith('/api/tasks')) return { tasks: [], version: 1 };
        return {};
      },
      async post() { return {}; },
      async patch() { return {}; },
    },
  };
  const env = {
    window: { MH }, MH, document: { hidden: false, addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    URL, AbortController, Date, Map, Set, WeakMap, JSON, Promise, Number, Array, Object, Error, console,
  };
  vm.runInNewContext(modelSrc, env);
  const M = MH.model;
  M.online = true;
  M.sessions = [{ id: 's1', rev: 1, title: 'T', busy: false, messages: [] }];

  // Extract threadRelevantSig from view-thread.js
  const sigStart = threadSrc.indexOf('  function threadRelevantSig(sid)');
  const sigEnd = threadSrc.indexOf('  /* ================= 团队成员视角条', sigStart);
  assert.ok(sigStart > 0 && sigEnd > sigStart);
  const sigEnv = { M, JSON, Set, Array };
  vm.runInNewContext(threadSrc.slice(sigStart, sigEnd) + '\nthis.sig = threadRelevantSig;', sigEnv);

  const sigBefore = sigEnv.sig('s1');
  const previewId = M.beginSubmissionPreview('s1', { text: '发两张图', attachments: [] }, 'send');
  const pending1 = M.pendingUserMessages(M.session('s1'));
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0].submissionPending, true);
  assert.equal(pending1[0].submissionError, undefined);
  const sigPending = sigEnv.sig('s1');
  assert.notEqual(sigPending, sigBefore, 'beginSubmissionPreview must change threadRelevantSig');

  // Simulate LOCAL_REQUEST_TIMEOUT after dispatch
  const timeoutErr = Object.assign(new Error('本机请求超时'), { status: 0, code: 'LOCAL_REQUEST_TIMEOUT' });
  M.failSubmissionPreview('s1', previewId, timeoutErr, true);
  const pending2 = M.pendingUserMessages(M.session('s1'));
  assert.equal(pending2.length, 1);
  assert.equal(pending2[0].submissionPending, false, 'timeout must clear submissionPending so bubble stops showing 发送中…');
  assert.match(pending2[0].submissionError, /待核对/);
  const sigTimeout = sigEnv.sig('s1');
  assert.notEqual(sigTimeout, sigPending, 'failSubmissionPreview must change threadRelevantSig so view-thread repaints immediately');

  // Reconcile via delivery-status -> found: true clears bubble and emits compose:submission-reconciled
  events.length = 0;
  const rec = await M.reconcilePendingSubmissions('s1');
  assert.equal(rec.found, true);
  assert.ok(getCalls.some((u) => u.includes('/api/sessions/s1/delivery-status?clientRequestId=')), 'reconciles via lightweight delivery-status');
  assert.equal(M.pendingUserMessages(M.session('s1')).length, 0, 'reconciled preview is cleared');
  assert.ok(events.some((e) => e.evt === 'compose:submission-reconciled' && e.data.sessionId === 's1'));
});

test('team-mode compactTaskTitle strips /swarm @mentions and paintPresence updates text in place without replacing .wsp-faces', () => {
  const tmSrc = fs.readFileSync(path.join(ROOT, 'v05/js/team-mode.js'), 'utf8');
  const fnStart = tmSrc.indexOf('  function compactTaskTitle(');
  const fnEnd = tmSrc.indexOf('  function doingText(', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const env = { String };
  vm.runInNewContext(tmSrc.slice(fnStart, fnEnd) + '\nthis.compact = compactTaskTitle;', env);
  assert.equal(env.compact('/swarm @全体成员 修复多会话卡顿问题', 14), '修复多会话卡顿问题');
  assert.equal(env.compact('/swarm @全体成员 修复多会话卡顿以及中文输入法连贯性优化', 14), '修复多会话卡顿以及中文输入法…');
  assert.equal(env.compact('/goal @Codex 检查后端存储锁死原因', 22), '检查后端存储锁死原因');
  assert.equal(env.compact('/swarm', 14), '/swarm');

  // Verify paintPresence preserves .wsp-faces node when only textHtml/countHtml changes
  const paintStart = tmSrc.indexOf('  function paintPresence(bar, data)');
  const paintEnd = tmSrc.indexOf('  function syncPresence(', paintStart);
  assert.ok(paintStart > 0 && paintEnd > paintStart);
  let innerHtmlWrites = 0;
  const textEl = { innerHTML: '' };
  const countEl = { className: '', textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } };
  const bar = {
    hidden: false,
    classList: { toggle() {} },
    _inner: '',
    set innerHTML(v) { innerHtmlWrites++; this._inner = v; },
    get innerHTML() { return this._inner; },
    firstElementChild: { tag: 'faces' },
    querySelector(sel) {
      if (sel === ':scope > .wsp-text') return textEl;
      if (sel === ':scope > .wsp-count') return countEl;
      return null;
    },
  };
  const pEnv = { presenceResize: null, revealRecipient() {} };
  vm.runInNewContext(tmSrc.slice(paintStart, paintEnd) + '\nthis.paint = paintPresence;', pEnv);
  pEnv.paint(bar, { busy: true, facesHtml: '<f/>', textHtml: '<span>t1</span>', countHtml: '<c>1/2</c>', countText: '1/2 在忙', countTip: '', html: 'H1' });
  assert.equal(innerHtmlWrites, 1);
  pEnv.paint(bar, { busy: true, facesHtml: '<f/>', textHtml: '<span>t2</span>', countHtml: '<c>1/2</c>', countText: '1/2 在忙', countTip: '', html: 'H2' });
  assert.equal(innerHtmlWrites, 1, 'streaming text change with unchanged facesHtml must patch .wsp-text in place without rewriting bar.innerHTML');
  assert.equal(textEl.innerHTML, '<span>t2</span>');
});
