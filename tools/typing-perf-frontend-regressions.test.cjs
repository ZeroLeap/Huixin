'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const readV05 = (rel) => fs.readFileSync(path.join(ROOT, 'v05', rel), 'utf8');

test('CSS layout containment and scoped typing pause selectors eliminate idle full-document style invalidation', () => {
  const composerCss = readV05('css/composer.css');
  const shellCss = readV05('css/shell.css');
  const threadCss = readV05('css/thread.css');
  const panelCss = readV05('css/panel.css');
  const polishCss = readV05('css/polish.css');

  assert.doesNotMatch(composerCss, /:root\[data-mh-typing="1"\]/, 'idle data-mh-typing must not match global CSS animation-pause rules');
  assert.match(composerCss, /:root\[data-mh-typing-pause="1"\]/);
  assert.match(composerCss, /\.cmp-input-hl:not\(\[hidden\]\)\s*\{\s*mix-blend-mode:\s*lighten;\s*\}/);
  assert.match(composerCss, /\.cmp-card\s*\{[\s\S]*?contain:\s*layout style;/);

  assert.match(shellCss, /\.rail\s*\{[\s\S]*?contain:\s*layout style;/);
  assert.match(shellCss, /\.sidebar\s*\{[\s\S]*?contain:\s*layout style paint;/);
  assert.match(shellCss, /\.sb-scroll\s*\{[\s\S]*?contain:\s*layout style;/);
  assert.match(shellCss, /\.panel-slot\s*\{[\s\S]*?contain:\s*layout style;/);

  assert.match(threadCss, /\.th-head\s*\{[\s\S]*?contain:\s*layout style;/);
  assert.match(threadCss, /\.th-scroll\s*\{[\s\S]*?contain:\s*layout style;/);
  assert.match(threadCss, /\.th-foot\s*\{[\s\S]*?contain:\s*layout style;/);

  assert.match(panelCss, /\.pn-body\s*\{[\s\S]*?contain:\s*layout style;/);
  assert.match(panelCss, /\.pn-ch-main\s*\{[\s\S]*?contain:\s*layout style;/);

  const sendBlock = polishCss.match(/\.cmp-send:not\(:disabled\):not\(\.is-stop\):not\(\.is-queue\)\s*\{[^}]*\}/);
  assert.ok(sendBlock, 'polish.css send button rule must exist');
  assert.doesNotMatch(sendBlock[0], /transition:[^;]*box-shadow/, 'send button activation must not animate multi-layer box-shadow during keystroke #1');
});

test('engageTypingDomShield sets data-mh-typing always and data-mh-typing-pause only when motion exists', () => {
  const src = readV05('js/composer.js');
  const start = src.indexOf('  let typingDomShieldArmed = false;');
  const end = src.indexOf('  // 本机先保留最新输入', start);
  assert.ok(start > 0 && end > start, 'locate engageTypingDomShield block');

  const afterQueue = [];
  const dataset = {};
  const M = { tasks: [], sessions: [], workflows: [] };
  const MH = {
    state: { space: null },
    afterTyping: (fn) => afterQueue.push(fn),
  };
  const sandbox = {
    MH,
    M,
    document: { documentElement: { dataset } },
  };
  vm.runInNewContext(src.slice(start, end) + '\nthis.engage = engageTypingDomShield;', sandbox);

  // 1. Idle personal thread: mhTyping set (contract preserved), mhTypingPause NOT set (zero RecalcStyle!)
  sandbox.engage();
  assert.equal(dataset.mhTyping, '1');
  assert.equal(dataset.mhTypingPause, undefined);
  assert.equal(afterQueue.length, 1);

  // Typing finishes -> cleared
  afterQueue.shift()();
  assert.equal(dataset.mhTyping, undefined);
  assert.equal(dataset.mhTypingPause, undefined);

  // 2. Active running task: both set, then both cleared
  M.tasks.push({ id: 't1', status: 'running' });
  sandbox.engage();
  assert.equal(dataset.mhTyping, '1');
  assert.equal(dataset.mhTypingPause, '1');
  afterQueue.shift()();
  assert.equal(dataset.mhTyping, undefined);
  assert.equal(dataset.mhTypingPause, undefined);

  // 3. Team space (animated .sp-av avatars): both set
  M.tasks.length = 0;
  MH.state.space = 'sp_team';
  sandbox.engage();
  assert.equal(dataset.mhTyping, '1');
  assert.equal(dataset.mhTypingPause, '1');
  afterQueue.shift()();
  assert.equal(dataset.mhTyping, undefined);
  assert.equal(dataset.mhTypingPause, undefined);
});

test('waitingDeliveryNote explains queued/preparing reason while staying strictly quiet-send compliant', () => {
  const src = readV05('js/view-thread.js');
  const start = src.indexOf('  function waitingDeliveryNote(m, s) {');
  const end = src.indexOf('  function headHtml(', start);
  assert.ok(start > 0 && end > start, 'locate waitingDeliveryNote');

  const tasks = new Map();
  const sandbox = {
    M: {
      task: (id) => tasks.get(id) || null,
      sessionTasks: (sid) => [...tasks.values()].filter((t) => t.sessionId === sid),
    },
    MH: { engineName: (id) => ({ antigravity: 'Antigravity', codex: 'Codex' }[id] || id) },
  };
  vm.runInNewContext(src.slice(start, end) + '\nthis.note = waitingDeliveryNote;', sandbox);

  const FORBIDDEN = /等待响应|等待任务受理|已排队|马上开始|高级缓存与请求诊断|prompt_cache_key|HMAC|已等\s*\d/;
  const cases = [
    [{ id: 'u1', executionPhase: 'preparing' }, '待处理 · 引擎准备中'],
    [{ id: 'u2', queueReason: { code: 'session-busy' } }, '待处理 · 本轮结束后处理'],
    [{ id: 'u3', queueReason: { code: 'global-limit' } }, '待处理 · 并发任务已满'],
    [{ id: 'u4', queueReason: { code: 'engine-limit', engine: 'antigravity' } }, '待处理 · Antigravity 并发已满'],
    [{ id: 'u5', queueReason: { code: 'source-limit' } }, '待处理 · 模型来源并发已满'],
    [{ id: 'u6', queueReason: { code: 'account-limit' } }, '待处理 · 账号并发已满'],
    [{ id: 'u7', queueReason: { code: 'project-write' } }, '待处理 · 同项目写入中'],
    [{ id: 'u8', queueReason: { code: 'unconfirmed-session' } }, '待处理 · 前次停止待核对'],
    [{ id: 'u9' }, '待处理'],
  ];

  for (const [msg, expected] of cases) {
    const out = sandbox.note(msg, { id: 's1' });
    assert.equal(out, expected);
    assert.ok(out.includes('待处理'), `must preserve 待处理 contract: ${out}`);
    assert.doesNotMatch(out, FORBIDDEN, `must not emit forbidden quiet-send copy: ${out}`);
  }

  // Fallback lookup via M.task(m.taskId) when queueReason is on the task record
  tasks.set('tk_9', { id: 'tk_9', sessionId: 's1', status: 'queued', queueReason: { code: 'session-busy' } });
  assert.equal(sandbox.note({ id: 'task-user:tk_9', taskId: 'tk_9' }, { id: 's1' }), '待处理 · 本轮结束后处理');
});

test('sidebar nativeHistoryStatusHtml suppresses false partial warnings for uninstalled or minor-skipped engines while keeping real truncation', () => {
  const src = readV05('js/shell.js');
  const start = src.indexOf('  function isMeaningfulPartialHistoryStatus(s) {');
  const end = src.indexOf('  function sidebarApp()', start);
  assert.ok(start > 0 && end > start, 'locate nativeHistoryStatusHtml');

  const M = {
    nativeSessionsLoading: false,
    nativeSessionGroupsLoaded: true,
    nativeSessionsForceLoading: false,
    nativeSessionsError: null,
    nativeSessionsTruncated: false,
    nativeSessionStatuses: [],
    connections: [
      { id: 'dsh', found: false },
      { id: 'grok', found: true },
      { id: 'antigravity', found: true },
    ],
  };
  const sandbox = { M };
  vm.runInNewContext(src.slice(start, end) + '\nthis.html = nativeHistoryStatusHtml;', sandbox);

  // Live machine false-alarm case: uninstalled dsh (owner mismatch) + grok 217 files / 10 skipped / not truncated
  M.nativeSessionStatuses = [
    { engine: 'dsh', status: 'partial', reason: 'dsh_history_owner_mismatch' },
    { engine: 'grok', status: 'partial', files: 217, skipped: 10, truncated: false },
    { engine: 'antigravity', status: 'ready', files: 12, skipped: 0, truncated: false },
  ];
  assert.doesNotMatch(sandbox.html(), /部分本机会话未载入/);

  // Real truncation on an installed engine MUST still show warning
  M.nativeSessionStatuses = [{ engine: 'grok', status: 'partial', files: 217, skipped: 10, truncated: true }];
  assert.match(sandbox.html(), /部分本机会话未载入/);

  // Global truncation flag MUST still show warning
  M.nativeSessionStatuses = [{ engine: 'antigravity', status: 'ready' }];
  M.nativeSessionsTruncated = true;
  assert.match(sandbox.html(), /部分本机会话未载入/);
});

test('view-thread ResizeObserver defers foot+scroll vertical growth during typing and filters models/git/quota storms', () => {
  const src = readV05('js/view-thread.js');
  assert.match(src, /let lastScrollW = -1;/);
  assert.match(src, /const onlyFoot = Boolean\(allFootOrScroll && widthUnchanged\);/);
  assert.match(src, /const scheduleHeadOnly = \(\) =>/);
  assert.match(src, /\['connections', 'harnesses', 'modelSources'\]\.forEach\(\(e\) => ctx\.offs\.push\(MH\.on\(e, scheduleHeadOnly\)\)\)/);
  assert.match(src, /const sessionUsesEngine = \(engine\) =>/);
  assert.match(src, /if \(ctx !== owner \|\| !sessionUsesEngine\(engine\)\) return;/);
});

test('composer defers initial catalogs/prewarm on mount and agent-view annotates large >=200k context processing', () => {
  const composerSrc = readV05('js/composer.js');
  assert.match(composerSrc, /renderAll\(\{ deferCatalogs: true \}\);/);
  assert.match(composerSrc, /const initialPrewarmTimer = \(thread && !local\) \? setTimeout\(/);
  assert.match(composerSrc, /clearTimeout\(initialWarmTimer\);\s*clearTimeout\(initialPrewarmTimer\);/);

  const agentSrc = readV05('js/agent-view.js');
  assert.match(agentSrc, /if \(stage === '引擎处理中' && s\)/);
  assert.match(agentSrc, /if \(ctxTok >= 200000 && typeof MH\.tokens === 'function'\) stage \+= ' · 上下文 ' \+ MH\.tokens\(ctxTok\);/);
});
