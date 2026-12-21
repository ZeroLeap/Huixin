'use strict';

// Synthetic quota, harness, and DOM fixtures only; no external CLI, network, or real user credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function sampleQuota(extra = {}) {
  return {
    accounts: [{
      engine: 'codex',
      source: 'cli',
      available: true,
      auth: 'chatgpt',
      plan: 'pro',
      planLabel: 'Pro',
      windows: [{
        id: 'codex:primary',
        name: 'Codex',
        kind: 'primary',
        usedPercent: 21,
        remainingPercent: 79,
        windowDurationMins: 10080,
        windowLabel: '7d',
        resetsAt: Math.floor(Date.parse('2026-12-05T12:00:00Z') / 1000),
        resetsAtIso: '2026-12-05T12:00:00Z',
        resetsIn: '3 天后重置',
        reached: false
      }],
      products: [],
      resetCredits: { availableCount: 2 },
      extraCredits: { hasCredits: false, unlimited: false, balance: '0' },
      usage: { lifetimeTokens: 120000, peakDailyTokens: 20000, todayTokens: 5000 },
      error: null,
      fetchedAt: '2026-12-02T12:00:00Z'
    }],
    fetchedAt: '2026-12-02T12:00:00Z',
    ...extra
  };
}

function sampleUsage(extra = {}) {
  const totals = {
    inputTokens: 1000, outputTokens: 200, totalTokens: 1200,
    cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0,
    recordedTurns: 2, partialTurns: 0, unknownTurns: 0, costUsd: null
  };
  return {
    totals,
    engines: [{ engine: 'codex', ...totals }],
    timeZone: 'Asia/Shanghai',
    daily: [{ day: '2026-12-02', totals, engines: [{ engine: 'codex', ...totals }] }],
    undatedTurns: 0,
    ...extra
  };
}

function makeEl() {
  const classes = new Set(), listeners = new Map(), props = new Map();
  const style = {
    getPropertyValue(k) { return props.get(k) || ''; },
    setProperty(k, v) { props.set(k, String(v)); },
    removeProperty(k) { const prev = props.get(k) || ''; props.delete(k); return prev; }
  };
  return {
    innerHTML: '', attributes: {}, style, dataset: {},
    classList: { add: (x) => classes.add(x), remove: (x) => classes.delete(x), contains: (x) => classes.has(x) },
    setAttribute(k, v) { this.attributes[k] = v; },
    addEventListener(k, fn) { if (!listeners.has(k)) listeners.set(k, []); listeners.get(k).push(fn); },
    removeEventListener() {},
    emitClick(match) {
      for (const fn of listeners.get('click') || []) {
        fn({ target: { closest: (sel) => (match && match[sel] ? match[sel] : null) } });
      }
    },
    contains: () => false, querySelector: () => null, remove() {}, focus() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 320, height: 120 })
  };
}

function usageFixture({ quota = sampleQuota(), usage = sampleUsage(), harnesses = [] } = {}) {
  const listeners = new Map(), cards = [], calls = [], nav = [];
  const RealDate = Date;
  const fixedNow = RealDate.parse('2026-12-02T12:00:00Z');
  class ClockDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  const document = {
    createElement: makeEl,
    body: { appendChild: (node) => cards.push(node) },
    addEventListener() {}, removeEventListener() {}
  };
  const MH = {
    model: {
      sessions: [], children: new Map(), tasks: [], settings: {},
      harnessesLoaded: true, harnesses,
      modelSources: [{ id: 'src1', name: 'Synthetic API', enabled: true }],
      connection: () => null
    },
    actions: {}, views: {}, state: { route: { name: 'home', params: {} } },
    esc, icon: (name) => `<ic:${name}>`, sym: () => '', tile: (id) => `<tile:${id}>`,
    engineName: (id) => ({ codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity', pi: 'Pi', grok: 'Grok' }[id] || id),
    clockTime: () => '12:00', $: () => null, placePopover() {},
    go: (route) => nav.push(route),
    on(name, cb) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(cb); return () => listeners.get(name).delete(cb); },
    emit(name, value) { for (const cb of listeners.get(name) || []) cb(value); },
    api: {
      get(route) {
        calls.push(route);
        if (route.startsWith('/api/quota')) return Promise.resolve(typeof quota === 'function' ? quota(route) : quota);
        if (route.startsWith('/api/usage')) return Promise.resolve(typeof usage === 'function' ? usage(route) : usage);
        return Promise.resolve({});
      }
    },
    stKit: {
      compact: String, num: String, skeletonRows: () => '',
      empty: (...a) => a.join(' '), errorBlock: (...a) => a.join(' ')
    }
  };
  const env = { MH, window: { MH, innerWidth: 1200 }, document, Date: ClockDate, console, setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: (cb) => cb() };
  vm.runInNewContext(read('v05/js/usage-peek.js'), env, { filename: 'usage-peek.js' });
  vm.runInNewContext(read('v05/js/view-usage.js'), env, { filename: 'view-usage.js' });
  const btn = makeEl();
  return { MH, cards, calls, nav, open() { MH.actions['usage-peek'](btn); return cards[cards.length - 1]; } };
}

test('usage popover and usage page stay pure token analytics without quota/credential clutter or extra /api/quota wait', async () => {
  const harnesses = [
    { id: 'codex', found: true, enabled: true, auth: { status: 'ok', detail: 'dev@example.com · ~/.codex/auth.json' } },
    { id: 'antigravity', found: true, enabled: true, auth: { status: 'ok', detail: '钥匙串 gemini:antigravity' } },
    { id: 'pi', found: true, enabled: true, auth: null }
  ];
  const f = usageFixture({ harnesses });
  const card = f.open();
  await flush();

  // Opening usage popover fetches only /api/usage, not /api/quota, and shows pure usage footer
  assert.ok(f.calls.includes('/api/usage'));
  assert.ok(!f.calls.some((c) => c.startsWith('/api/quota')), 'usage popover must not stall on /api/quota');
  assert.doesNotMatch(card.innerHTML, /额度来源：|管理额度|data-up-quota/);
  assert.match(card.innerHTML, /用量概览/);
  assert.match(card.innerHTML, /data-up="more">用量总览/);
  assert.match(card.innerHTML, /data-up="detail">调用明细/);

  card.emitClick({ '[data-up="more"]': {} });
  assert.deepEqual(f.nav, ['#/usage']);

  // Usage page overview & agents tab no longer duplicate account quota/credential cards
  const overview = f.MH.views.usage.render({ id: 'overview' });
  assert.match(overview, /按智能体/);
  assert.doesNotMatch(overview, /额度与智能体|账户实时额度/);

  const agents = f.MH.views.usage.render({ id: 'agents' });
  assert.doesNotMatch(agents, /data-g="quota"|账户额度与凭证|本机智能体凭证/);
  assert.match(agents, /data-g="agents"/);
});

test('thread topbar renders wider clickable agent pills that open account credentials, quota, login cmd, and inline connection check', async () => {
  const listeners = new Map(), popups = [], posts = [], refreshes = [];
  const harnesses = [
    { id: 'codex', found: true, enabled: true, version: 'codex-cli 0.171.0-alpha.13.2', loginCmd: 'codex login', auth: { status: 'ok', detail: 'dev@example.com · ~/.codex/auth.json' } },
    { id: 'antigravity', found: true, enabled: true, version: 'agy 2.0.0', loginCmd: 'agy auth login', auth: { status: 'needs_login', detail: '' } },
    { id: 'pi', found: true, enabled: true, auth: null }
  ];
  const document = {
    createElement: makeEl,
    body: { appendChild: (node) => popups.push(node) },
    addEventListener() {}, removeEventListener() {},
    querySelector: () => null
  };
  const MH = {
    model: {
      ready: true, sessions: [], children: new Map(), tasks: [], settings: {},
      harnessesLoaded: true, harnesses,
      modelSources: [{ id: 'src1', name: 'Synthetic Claude API', enabled: true }],
      connection: (id) => harnesses.find((h) => h.id === id) || null,
      agents: () => harnesses.map((h) => ({ id: h.id, name: h.id, enabled: h.enabled, state: h.auth && h.auth.status === 'ok' ? 'ok' : h.auth && h.auth.status === 'needs_login' ? 'login' : 'ok', auth: h.auth })),
      cliVersion: (id) => (harnesses.find((h) => h.id === id) || {}).version || '',
      refreshConnections: async (force) => { refreshes.push(['conn', !!force]); },
      refreshHarnesses: async (force) => { refreshes.push(['har', !!force]); }
    },
    actions: {}, views: {}, state: { route: { name: 'task', params: { id: 's1' } }, panel: { open: false } },
    esc, icon: (name) => `<ic:${name}>`, sym: () => '', tile: (id, s) => `<tile:${id}:${s || 0}>`,
    engineName: (id) => ({ codex: 'Codex', antigravity: 'Antigravity', pi: 'Pi' }[id] || id),
    clockTime: () => '12:00', $: () => null, placePopover() {}, toast() {},
    on(name, cb) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(cb); return () => listeners.get(name).delete(cb); },
    emit(name, value) { for (const cb of listeners.get(name) || []) cb(value); },
    api: {
      post: async (route, body) => { posts.push([route, body]); return { ok: true, durationMs: 120 }; }
    },
    usagePeek: {
      quota: () => sampleQuota(),
      quotaStatus: () => ({ loading: false, error: null }),
      loadQuota: async (force) => { refreshes.push(['quota', !!force]); return sampleQuota(); },
      quotaHelpers: {
        windowTitle: (w) => (w.windowLabel === '7d' ? '每周限额' : '限额'),
        remainingInfo: (w) => ({ rem: w.remainingPercent, reached: false, text: '剩余 ' + w.remainingPercent + '%' }),
        creditsLabel: () => '额度：0',
        resetLabel: (w) => w.resetsIn || '',
        sourceTitle: (acc) => '你的 ' + acc.planLabel + ' 套餐',
        parseAuthDetail: (raw) => {
          const [email, source] = String(raw || '').split(' · ');
          return source ? { email, source, raw } : { email: '', source: String(raw || ''), raw: String(raw || '') };
        }
      }
    }
  };
  const env = {
    MH, window: { MH, innerWidth: 1400, addEventListener() {}, removeEventListener() {} }, document, console,
    setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: (cb) => cb(),
    navigator: { clipboard: { writeText: async () => {} } }
  };
  vm.runInNewContext(
    read('v05/js/view-thread.js').replace(/\}\)\(\);\s*$/, 'window.__th = { peopleHtml, credPopHtml };})();'),
    env,
    { filename: 'view-thread.js' }
  );

  // Wider clickable agent pills with 24px tile, status dot, and name
  const stripHtml = env.window.__th.peopleHtml(['codex', 'antigravity']);
  assert.match(stripHtml, /class="th-agent-btn"[^>]*data-action="th-agent-cred"[^>]*data-engine="codex"/);
  assert.match(stripHtml, /<tile:codex:24>/);
  assert.match(stripHtml, /th-agent-dot is-ok/);
  assert.match(stripHtml, /th-agent-dot is-wait/);
  assert.match(stripHtml, /<span class="th-agent-name">Codex<\/span>/);
  assert.match(stripHtml, /<span class="th-agent-name">Antigravity<\/span>/);

  // Clicking Codex pill opens floating credential & quota popover directly
  const anchor = makeEl();
  anchor.dataset = { engine: 'codex' };
  anchor.isConnected = true;
  MH.actions['th-agent-cred'](anchor);
  await flush();

  const pop = popups[popups.length - 1];
  assert.ok(pop, 'expected credential popover element');
  assert.match(pop.innerHTML, /Codex/);
  assert.match(pop.innerHTML, /v0\.171\.0-alpha\.13\.2/);
  assert.match(pop.innerHTML, /dev@example\.com/);
  assert.match(pop.innerHTML, /~\/\.codex\/auth\.json/);
  assert.match(pop.innerHTML, /codex login/);
  assert.match(pop.innerHTML, /额度来源：你的 Pro 套餐/);
  assert.match(pop.innerHTML, /每周限额/);
  assert.match(pop.innerHTML, /剩余 79%/);
  assert.match(pop.innerHTML, /data-cp="check"/);

  // Inline connection check updates popover without leaving the thread
  pop.emitClick({ '[data-cp]': { dataset: { cp: 'check' } } });
  await flush();
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], '/api/connections/codex/check');
  assert.match(pop.innerHTML, /连接正常 · 120ms/);

  // Pi pill shows configured API model sources
  const piHtml = env.window.__th.credPopHtml('pi');
  assert.match(piHtml, /Synthetic Claude API/);
  assert.match(piHtml, /1 个已启用/);

  // Speed optimizations wired: parallel boot, hover/pointerdown session hydration, panel hover prefetch
  const modelSrc = read('v05/js/model.js');
  const shellSrc = read('v05/js/shell.js');
  const panelSrc = read('v05/js/panel.js');
  assert.match(modelSrc, /Promise\.all\(\[M\.refreshConnections\(\)/);
  assert.match(shellSrc, /prefetchSessionRow/);
  assert.match(panelSrc, /function prefetch\(sid\)/);
  assert.match(panelSrc, /P\.trees(?:\[key\]|\s*\|\|\s*\(P\.trees\s*=\s*Object\.create\(null\)\))/);
});

test('settings agents list and detail visibly display local credentials and live account quota without hiding them in hover tooltips', () => {
  const noop = () => {};
  const harnesses = [
    { id: 'codex', found: true, enabled: true, provider: 'OpenAI', versionText: 'codex 1.0.0', loginCmd: 'codex login', auth: { status: 'ok', detail: 'dev@example.com · ~/.codex/auth.json' } },
    { id: 'antigravity', found: true, enabled: true, provider: 'Google', versionText: 'agy 1.0.0', auth: { status: 'ok', detail: '钥匙串 gemini:antigravity' } },
    { id: 'pi', found: true, enabled: true, protocol: 'pi-sdk', versionText: '1.0.0' }
  ];
  const M = {
    settings: {},
    connections: harnesses.map((h) => ({ ...h })),
    harnessesLoaded: true,
    harnesses,
    tasks: [], sessions: [],
    cliVersions: { status: 'ready', rows: [] },
    cliUpdateStates: {},
    modelSources: [{ id: 's1', name: 'API 1', enabled: true }, { id: 's2', name: 'API 2', enabled: true }],
    connection(id) { return this.connections.find((c) => c.id === id) || null; },
    cliVersionOf: () => null,
    agents() { return this.connections; },
    normalizeExecutionMode: (_e, m) => m || 'project'
  };
  const MH = {
    model: M, actions: {}, views: {}, esc, on: () => noop, emit: noop, refreshShell: noop, toast: noop,
    icon: (n) => `<ic:${n}>`, tile: (id) => `<tile:${id}>`, badgedTile: (id) => `<btile:${id}>`,
    engineName: (id) => ({ codex: 'Codex', antigravity: 'Antigravity', pi: 'Pi' }[id] || id),
    effortLabel: String, modeLabel: String, MODE_INFO: { project: { icon: 'shield', desc: '项目内', short: '项目内' } },
    clockTime: () => '12:00', sym: () => '',
    api: { get: async () => sampleQuota(), post: async () => ({}) },
    modal: noop,
    usagePeek: {
      quota: () => sampleQuota(),
      quotaStatus: () => ({ loading: false, error: null }),
      loadQuota: async () => sampleQuota(),
      quotaHelpers: {
        windowTitle: (w) => (w.windowLabel === '7d' ? '每周限额' : '限额'),
        remainingInfo: (w) => ({ rem: w.remainingPercent, reached: false, text: '剩余 ' + w.remainingPercent + '%' }),
        creditsLabel: () => '额度：0',
        resetLabel: (w) => w.resetsIn || '',
        sourceTitle: (acc) => '你的 ' + acc.planLabel + ' 套餐',
        parseAuthDetail: (raw) => {
          const [email, source] = String(raw).split(' · ');
          return source ? { email, source, raw } : { email: '', source: raw, raw };
        }
      }
    }
  };
  const ctx = vm.createContext({
    window: { MH }, console, setTimeout: () => 0, clearTimeout: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    document: { documentElement: { dataset: {} } }
  });
  vm.runInContext(
    read('v05/js/view-settings.js').replace(/\}\)\(\);\s*$/, 'window.helpers = { SECT };})();'),
    ctx
  );

  // List view shows credentials and cached quota pill
  const listHtml = ctx.window.helpers.SECT.agents.groups().map((g) => g.html).join('');
  assert.match(listHtml, /dev@example\.com · ~\/\.codex\/auth\.json/);
  assert.match(listHtml, /钥匙串 gemini:antigravity/);
  assert.match(listHtml, /2 个 API 模型来源/);
  assert.match(listHtml, /Pro · 周剩 79%/);

  // Codex detail view shows explicit 账号与凭证 row and 账户额度 card
  const detailHtml = ctx.window.helpers.SECT.agents.groups('codex').map((g) => g.html).join('');
  assert.match(detailHtml, /账号与凭证/);
  assert.match(detailHtml, /dev@example\.com/);
  assert.match(detailHtml, /~\/\.codex\/auth\.json/);
  assert.match(detailHtml, /账户额度/);
  assert.match(detailHtml, /额度来源：你的 Pro 套餐/);
  assert.match(detailHtml, /每周限额/);
  assert.match(detailHtml, /剩余 79%/);
  assert.match(detailHtml, /额度：0/);
  assert.match(detailHtml, /href="#\/usage\/agents">管理用量/);
});

test('topbar agent popover renders Codex reset credit granted/expiry timestamps, manual reset confirmation, and Antigravity multi-group quota', async () => {
  const posts = [];
  const confirms = [];
  const toasts = [];
  const richQuota = {
    accounts: [
      {
        engine: 'codex', source: 'cli', available: true, auth: 'chatgpt', plan: 'prolite', planLabel: 'Pro Lite',
        windows: [{ id: 'codex:primary', name: 'Codex', kind: 'primary', usedPercent: 36, remainingPercent: 64, windowDurationMins: 10080, windowLabel: '7d', resetsAtIso: '2026-12-09T12:00:00Z', resetsIn: '7 天后重置', reached: false }],
        products: [],
        resetCredits: {
          availableCount: 2,
          nextExpiresAtIso: '2026-12-13T06:26:35Z',
          nextExpiresIn: '11 天后到期',
          credits: [
            { id: 'rc_1', status: 'available', grantedAtIso: '2026-11-13T06:26:35Z', expiresAtIso: '2026-12-13T06:26:35Z' },
            { id: 'rc_2', status: 'available', grantedAtIso: '2026-11-26T13:58:12Z', expiresAtIso: '2026-12-26T13:58:12Z' }
          ]
        },
        extraCredits: { hasCredits: false, unlimited: false, balance: '0' },
        fetchedAt: '2026-12-02T12:00:00Z'
      },
      {
        engine: 'antigravity', source: 'cli', available: true, auth: 'google', plan: null, planLabel: null,
        windows: [
          { id: 'antigravity:gemini-weekly', name: 'Gemini Models', kind: 'secondary', usedPercent: 13.8, remainingPercent: 86.2, windowDurationMins: 10080, windowLabel: '7d', resetsAtIso: '2026-12-08T06:46:03Z', resetsIn: '6 天后重置', reached: false },
          { id: 'antigravity:3p-weekly', name: 'Claude and GPT models', kind: 'secondary', usedPercent: 57.1, remainingPercent: 42.9, windowDurationMins: 10080, windowLabel: '7d', resetsAtIso: '2026-12-02T22:39:24Z', resetsIn: '11 小时后重置', reached: false }
        ],
        products: [], resetCredits: null, fetchedAt: '2026-12-02T12:00:00Z'
      }
    ],
    fetchedAt: '2026-12-02T12:00:00Z'
  };
  const harnesses = [
    { id: 'codex', found: true, enabled: true, version: 'codex-cli 0.171.0', loginCmd: 'codex login', auth: { status: 'ok', detail: 'dev@example.com · ~/.codex/auth.json' } },
    { id: 'antigravity', found: true, enabled: true, version: 'agy 2.0.0', loginCmd: 'agy auth login', auth: { status: 'ok', detail: '钥匙串 gemini:antigravity' } }
  ];
  const f = usageFixture({ quota: richQuota, harnesses });
  f.MH.model.ready = true;
  f.MH.model.agents = () => harnesses.map((h) => ({ id: h.id, name: h.id, enabled: h.enabled, state: 'ok', auth: h.auth }));
  f.MH.model.cliVersion = (id) => (harnesses.find((h) => h.id === id) || {}).version || '';
  f.MH.state.panel = { open: false };
  f.MH.toast = (msg) => toasts.push(msg);
  f.MH.confirm = (opts) => { confirms.push(opts); opts.onOk(); };
  f.MH.api.post = (route, body) => {
    posts.push({ route, body });
    return Promise.resolve({ ok: true, outcome: 'reset', quota: { ...richQuota, accounts: [{ ...richQuota.accounts[0], resetCredits: { availableCount: 1, credits: [richQuota.accounts[0].resetCredits.credits[1]] } }, richQuota.accounts[1]] } });
  };
  const threadEnv = {
    MH: f.MH, window: { MH: f.MH, innerWidth: 1400 },
    document: { createElement: makeEl, body: { appendChild: (n) => f.cards.push(n) }, addEventListener() {}, removeEventListener() {}, querySelector: () => null },
    console, setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: (cb) => cb()
  };
  vm.runInNewContext(
    read('v05/js/view-thread.js').replace(/\}\)\(\);\s*$/, 'window.__th = { credPopHtml };})();'),
    threadEnv,
    { filename: 'view-thread.js' }
  );
  await f.MH.usagePeek.loadQuota(false);
  await flush();

  const agyPop = threadEnv.window.__th.credPopHtml('antigravity');
  assert.match(agyPop, /Gemini Models · 每周限额/);
  assert.match(agyPop, /剩余 86\.2%/);
  assert.match(agyPop, /Claude and GPT models · 每周限额/);
  assert.match(agyPop, /剩余 42\.9%/);

  const codexPop = threadEnv.window.__th.credPopHtml('codex');
  assert.match(codexPop, /重置券 #1/);
  assert.match(codexPop, /天前/);
  assert.match(codexPop, /天后到期/);
  assert.match(codexPop, /data-action="quota-reset-credit"[^>]*data-credit-id="rc_1"/);

  f.MH.actions['quota-reset-credit']({ dataset: { engine: 'codex', creditId: 'rc_1' } });
  await flush();
  assert.equal(confirms.length, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].route, '/api/quota/reset-credit');
  assert.equal(posts[0].body.engine, 'codex');
  assert.equal(posts[0].body.creditId, 'rc_1');
  assert.ok(posts[0].body.idempotencyKey);
  assert.ok(toasts.some((t) => /已重置/.test(t)));
});

test('topbar lists only conversation/parallel/team agents (never unused installed CLIs), avoids unprobed auth sentinel, and clears quota loading before emitting', async () => {
  const harnesses = [
    { id: 'codex', found: true, enabled: true, versionText: 'codex-cli 0.171.0', loginCmd: 'codex login', auth: { status: 'unknown', detail: '未读取本机登录文件或钥匙串；认证由原生引擎自行处理' } },
    { id: 'antigravity', found: true, enabled: true, versionText: 'agy 2.0.0', loginCmd: 'agy', auth: { status: 'ok', detail: '钥匙串 gemini:antigravity' } },
    { id: 'grok', found: true, enabled: true, versionText: 'grok 1.0.0', loginCmd: 'grok', auth: { status: 'ok', detail: '~/.grok/auth.json' } },
    { id: 'claude', found: true, enabled: true, versionText: 'claude 1.0.0', loginCmd: 'claude', auth: { status: 'ok', detail: '~/.claude/.credentials.json' } },
    { id: 'kimi', found: true, enabled: true, versionText: 'kimi 1.0.0', loginCmd: 'kimi login', auth: { status: 'ok', detail: '~/.kimi-code/auth.json' } }
  ];
  const authCalls = [];
  let loadingDuringEmit = null;
  const f = usageFixture({
    quota: (route) => {
      if (route.includes('engine=codex')) {
        return { accounts: [{ engine: 'codex', available: false, windows: [], error: { code: 'TIMEOUT', message: '读取超时' }, fetchedAt: '2026-12-02T12:00:00Z' }], fetchedAt: '2026-12-02T12:00:00Z' };
      }
      return sampleQuota();
    },
    harnesses
  });
  f.MH.model.ready = true;
  f.MH.model.harnessesAuthLoaded = false;
  f.MH.model.sessions = [
    { id: 'solo', engine: 'codex', messages: [] },
    { id: 'parent', engine: 'codex', messages: [] },
    { id: 'child-codex', parentSessionId: 'parent', engine: 'codex', messages: [] },
    { id: 'child-agy', parentSessionId: 'parent', engine: 'antigravity', messages: [] },
    { id: 'team-chat', spaceId: 'sp1', engine: 'codex', messages: [] }
  ];
  f.MH.model.session = (id) => f.MH.model.sessions.find((s) => s.id === id) || null;
  f.MH.model.sessionEngines = (s) => (s && s.engine ? [s.engine] : []);
  f.MH.model.childrenOf = (pid) => f.MH.model.sessions.filter((s) => s.parentSessionId === pid);
  f.MH.model.agents = () => harnesses.map((h) => ({ id: h.id, name: f.MH.engineName(h.id), enabled: h.enabled, state: 'ok', auth: h.auth }));
  f.MH.spaces = {
    byId: (id) => (id === 'sp1' ? { id: 'sp1', name: '全栈组', members: [{ id: 'm1', engine: 'codex' }, { id: 'm2', engine: 'antigravity' }, { id: 'm3', engine: 'pi' }] } : null),
    current: () => ({ id: 'sp1', name: '全栈组', members: [{ id: 'm1', engine: 'codex' }, { id: 'm2', engine: 'antigravity' }, { id: 'm3', engine: 'pi' }] })
  };
  f.MH.model.refreshHarnesses = async (force, opts) => {
    authCalls.push({ force: !!force, auth: Boolean(opts && opts.auth) });
    if (opts && opts.auth) {
      f.MH.model.harnessesAuthLoaded = true;
      harnesses[0].auth = { status: 'ok', detail: 'real@example.com · ~/.codex/auth.json' };
      f.MH.emit('harnesses');
    }
    return harnesses;
  };
  f.MH.state.panel = { open: false };
  f.MH.on('quota:updated', () => {
    loadingDuringEmit = f.MH.usagePeek.quotaStatus('codex').loading;
  });

  const popups = [];
  const threadEnv = {
    MH: f.MH, window: { MH: f.MH, innerWidth: 1400, addEventListener() {}, removeEventListener() {} },
    document: { createElement: makeEl, body: { appendChild: (n) => popups.push(n) }, addEventListener() {}, removeEventListener() {}, querySelector: () => null },
    console, setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: (cb) => cb()
  };
  vm.runInNewContext(
    read('v05/js/view-thread.js').replace(/\}\)\(\);\s*$/, 'window.__th = { topbarEngines, peopleHtml, credPopHtml };})();'),
    threadEnv,
    { filename: 'view-thread.js' }
  );

  // Solo personal chat shows ONLY its own agent (never unused Grok/Claude/Kimi or unrelated team members)
  assert.deepEqual(Array.from(threadEnv.window.__th.topbarEngines(f.MH.model.session('solo'))), ['codex']);
  // Child parallel session shows BOTH parallel agents (Codex + Antigravity) and zero unused CLIs
  const engines = Array.from(threadEnv.window.__th.topbarEngines(f.MH.model.session('child-codex')));
  assert.deepEqual(engines, ['codex', 'antigravity']);
  // Team space conversation shows ONLY that team's configured members (Codex + Antigravity + Pi)
  assert.deepEqual(Array.from(threadEnv.window.__th.topbarEngines(f.MH.model.session('team-chat'))), ['codex', 'antigravity', 'pi']);
  const pillsHtml = threadEnv.window.__th.peopleHtml(engines);
  assert.match(pillsHtml, /data-engine="codex"/);
  assert.match(pillsHtml, /data-engine="antigravity"/);
  assert.doesNotMatch(pillsHtml, /th-people is-compact/, '2-4 agents stay wide with visible names');

  // Opening Codex popover fetches /api/quota?engine=codex and upgrades local auth via ?auth=1
  const anchor = makeEl();
  anchor.dataset = { engine: 'codex' };
  anchor.isConnected = true;
  f.MH.actions['th-agent-cred'](anchor);
  await flush();

  assert.equal(loadingDuringEmit, false, 'quotaStatus.loading must be false before quota:updated fires');
  assert.ok(f.calls.includes('/api/quota?engine=codex'));
  assert.deepEqual(authCalls, [{ force: false, auth: true }]);

  const pop = popups[popups.length - 1];
  assert.doesNotMatch(pop.innerHTML, /未读取本机登录文件/, 'must not show raw unprobed sentinel');
  assert.match(pop.innerHTML, /real@example\.com/);
  assert.match(pop.innerHTML, /~\/\.codex\/auth\.json/);
  assert.doesNotMatch(pop.innerHTML, /正在读取实时账户额度/, 'must not stay stuck spinning after unavailable response');
  assert.match(pop.innerHTML, /读取超时/);
});
