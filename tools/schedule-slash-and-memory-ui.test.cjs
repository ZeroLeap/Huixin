'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const COMPOSER_SRC = fs.readFileSync(path.join(WEB, 'js', 'composer.js'), 'utf8');

const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));
const browserOpts = { timeout: 60000, skip: !CHROME && 'Chrome unavailable' };

function createScheduleUnitEnv(opts = {}) {
  const start = COMPOSER_SRC.indexOf('    function parseScheduleCommand(');
  const end = COMPOSER_SRC.indexOf('    async function submitAttempt(', start);
  assert.ok(start > 0 && end > start, 'extract schedule command helpers from composer.js');

  const goes = [];
  const MH = {
    schedulePrefill: null,
    go: (hash) => goes.push(hash),
  };
  const st = {
    target: opts.target || { kind: 'agent', id: 'codex' },
    project: opts.project !== undefined ? opts.project : 'D:/Synthetic/Demo',
    model: opts.model !== undefined ? opts.model : 'gpt-5',
    effort: opts.effort !== undefined ? opts.effort : 'high',
  };
  const session = opts.session !== undefined ? opts.session : { id: 's1', title: '仓库构建排查', project: 'D:/Synthetic/Demo', engine: 'codex' };
  const env = { MH, st, getSession: () => session };
  vm.createContext(env);
  vm.runInContext(
    COMPOSER_SRC.slice(start, end) +
      '\nthis.parseScheduleCommand = parseScheduleCommand;' +
      '\nthis.parseScheduleHint = parseScheduleHint;' +
      '\nthis.openScheduleFromCommand = openScheduleFromCommand;',
    env
  );
  return { env, MH, st, goes };
}

function createHighlightEnv() {
  const start = COMPOSER_SRC.indexOf('    const RECOGNIZED_SLASH_NAMES =');
  const end = COMPOSER_SRC.indexOf('    let lastSlashSbW =', start);
  assert.ok(start > 0 && end > start, 'extract highlight span collector');
  const env = {
    menuOpen: false,
    st: { mention: null },
    M: { prompts: [] },
    MH: { groupAddress: null, spaces: null },
    spaceOf: () => null,
    advertisedCommands: () => [],
    workflowCommands: () => [],
    customPluginCommands: () => [],
  };
  vm.createContext(env);
  vm.runInContext(COMPOSER_SRC.slice(start, end) + '\nthis.collect = collectHighlightSpans;', env);
  return env;
}

test('unit: parseScheduleCommand & parseScheduleHint parse /schedule, /cron, list, multiline, and Chinese/English schedule hints', () => {
  const { env } = createScheduleUnitEnv();

  assert.deepEqual({ ...env.parseScheduleCommand('/schedule') }, { cmd: 'schedule', arg: '' });
  assert.deepEqual({ ...env.parseScheduleCommand('/CRON list') }, { cmd: 'cron', arg: 'list' });
  assert.deepEqual({ ...env.parseScheduleCommand('  ／schedule 列表 ') }, { cmd: 'schedule', arg: '列表' });
  assert.deepEqual(
    { ...env.parseScheduleCommand('/schedule 每天9点检查仓库构建并汇报') },
    { cmd: 'schedule', arg: '每天9点检查仓库构建并汇报' }
  );
  assert.deepEqual(
    { ...env.parseScheduleCommand('/schedule\n每天早上9点检查构建\n并输出摘要') },
    { cmd: 'schedule', arg: '每天早上9点检查构建\n并输出摘要' }
  );
  for (const literal of ['explain /schedule', '\n/schedule', '/schedule/path', '/scheduled', '/cronjob']) {
    assert.equal(env.parseScheduleCommand(literal), null, literal);
  }

  assert.deepEqual({ ...env.parseScheduleHint('每天 9:00 检查构建') }, { kind: 'daily', time: '09:00' });
  assert.deepEqual({ ...env.parseScheduleHint('每天早上9点检查构建') }, { kind: 'daily', time: '09:00' });
  assert.deepEqual({ ...env.parseScheduleHint('每天9点检查仓库构建并汇报') }, { kind: 'daily', time: '09:00' });
  assert.deepEqual({ ...env.parseScheduleHint('每天下午3点半生成简报') }, { kind: 'daily', time: '15:30' });
  assert.deepEqual({ ...env.parseScheduleHint('工作日 18:30 汇报进度') }, { kind: 'weekdays', time: '18:30' });
  assert.deepEqual({ ...env.parseScheduleHint('每30分钟检查接口健康') }, { kind: 'interval', everyMinutes: 30 });
  assert.deepEqual({ ...env.parseScheduleHint('每隔2小时同步构建状态') }, { kind: 'interval', everyMinutes: 120 });
  assert.deepEqual(JSON.parse(JSON.stringify(env.parseScheduleHint('每周一、三 10:00 审计依赖'))), { kind: 'weekly', days: [1, 3], time: '10:00' });
  assert.equal(env.parseScheduleHint('检查仓库构建并汇报'), null);
});

test('unit: openScheduleFromCommand builds agent & team prefills and routes list to #/schedules; highlights recognize /schedule & /cron', () => {
  const { env, MH, goes } = createScheduleUnitEnv();
  env.openScheduleFromCommand('list');
  assert.deepEqual(goes, ['#/schedules']);
  assert.equal(MH.schedulePrefill, null);

  env.openScheduleFromCommand('列表');
  assert.deepEqual(goes, ['#/schedules', '#/schedules']);

  env.openScheduleFromCommand('每天9点检查仓库构建并汇报并列出所有失败测试用例详情');
  assert.equal(goes.at(-1), '#/schedules/new');
  assert.equal(MH.schedulePrefill.name.length, 24);
  assert.equal(MH.schedulePrefill.project, 'D:/Synthetic/Demo');
  assert.equal(MH.schedulePrefill.kind, 'agent');
  assert.equal(MH.schedulePrefill.engine, 'codex');
  assert.equal(MH.schedulePrefill.model, 'gpt-5');
  assert.equal(MH.schedulePrefill.effort, 'high');
  assert.deepEqual({ ...MH.schedulePrefill.schedule }, { kind: 'daily', time: '09:00' });

  // Team target + empty prompt falls back to session title
  const teamUnit = createScheduleUnitEnv({ target: { kind: 'team', id: 'team_ci' }, model: null, effort: null });
  teamUnit.env.openScheduleFromCommand('');
  assert.equal(teamUnit.goes.at(-1), '#/schedules/new');
  assert.equal(teamUnit.MH.schedulePrefill.kind, 'team');
  assert.equal(teamUnit.MH.schedulePrefill.teamId, 'team_ci');
  assert.equal(teamUnit.MH.schedulePrefill.name, '仓库构建排查');

  // Visual highlight recognizes /schedule and /cron
  const hl = createHighlightEnv();
  const sample = '/schedule 每天9点\n/cron 每30分钟\n`/schedule` https://example.com/schedule';
  const spans = hl.collect(sample);
  assert.deepEqual(
    Array.from(spans, (s) => sample.slice(s.start, s.end)),
    ['/schedule', '/cron']
  );
});

async function createAppE2E(t, opts = {}) {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: opts.viewport || { width: 1280, height: 800 },
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);

  const origin = 'http://127.0.0.1:48329';
  const project = 'D:/Synthetic/ScheduleDemo';
  const session = {
    id: 's1',
    project,
    title: '仓库构建巡检会话',
    engine: 'codex',
    model: 'gpt-5',
    effort: 'high',
    executionMode: 'project',
    nativeId: 'native_s1',
    nativeIds: { codex: 'native_s1' },
    rev: 1,
    messages: [
      { id: 'm1', role: 'user', text: '帮我看一下构建状态' },
      { id: 'm2', role: 'agent', status: 'completed', engine: 'codex', text: '构建正常' },
    ],
  };
  const connections = [
    {
      id: 'codex',
      name: 'Codex',
      enabled: true,
      found: true,
      available: true,
      protocol: 'codex',
      models: ['gpt-5'],
      capabilities: { skills: true, mcp: true, executionModes: ['read-only', 'project', 'full'] },
    },
  ];
  const calls = [];
  let factsState = opts.initialFacts || { revision: 1, layers: { L0: [], L1: [], L2: [], L3: [] }, error: null };

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(WEB + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({ path: file })
        : route.fulfill({ status: 404 });
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    const body = req.method() === 'POST' || req.method() === 'PATCH' ? (req.postDataJSON() || {}) : {};
    calls.push({ method: req.method(), key, body });

    if (key === 'state') {
      return route.fulfill({
        json: {
          sessions: { s1: session },
          tasks: {},
          workflows: {},
          ui: {},
          settings: { defaultEngine: 'codex', defaultProject: project, defaultExecutionMode: 'project' },
          projects: { p1: { id: 'p1', path: project, label: 'ScheduleDemo' } },
          connections: { codex: connections[0] },
          engines: connections,
          prompts: [],
        },
      });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: [session] } });
    if (key === 'sessions/s1') return route.fulfill({ json: session });
    if (key === 'connections') return route.fulfill({ json: { connections } });
    if (key === 'projects') return route.fulfill({ json: { projects: [{ id: 'p1', path: project, label: 'ScheduleDemo' }] } });
    if (key === 'models') {
      return route.fulfill({
        json: { engine: 'codex', status: 'ready', currentModel: 'gpt-5', models: [{ id: 'gpt-5', name: 'GPT-5', supportedEfforts: ['low', 'medium', 'high'] }] },
      });
    }
    if (key === 'schedules') return route.fulfill({ json: { schedules: [], supported: true } });
    if (key === 'schedules/system-status') return route.fulfill({ json: { supported: false } });
    if (key === 'tasks') return route.fulfill({ json: { tasks: [] } });
    if (key === 'workflows') return route.fulfill({ json: { workflows: [] } });
    if (key === 'spaces') return route.fulfill({ json: { spaces: [] } });
    if (key === 'teams') return route.fulfill({ json: { teams: [] } });
    if (key === 'prompts') return route.fulfill({ json: { prompts: [] } });
    if (key === 'resource-profiles') return route.fulfill({ json: { roles: [], prompts: [] } });
    if (key === 'capability-catalog' || key === 'capability-catalog/prepare') {
      return route.fulfill({ json: { engine: 'codex', project, status: 'ready', skills: [], mcp: [] } });
    }
    if (key === 'commands') {
      return route.fulfill({ json: { engine: 'codex', sessionId: 's1', commands: [] } });
    }
    if (key === 'memory/vaults') return route.fulfill({ json: { vaults: [{ id: 'local', name: 'local', mode: 'local' }] } });
    if (key === 'memory/vaults/tree') return route.fulfill({ json: { tree: [] } });
    if (key === 'memory/facts' && req.method() === 'GET') {
      return route.fulfill({ json: factsState });
    }
    if (key === 'memory/facts/scan' && req.method() === 'POST') {
      const next = opts.onScan ? opts.onScan(factsState) : null;
      if (next && next.layers) factsState = { revision: next.revision, layers: next.layers, error: null };
      return route.fulfill({ json: next || { scannedSessions: 0, scannedMessages: 0, addedCount: 0, ...factsState } });
    }
    if (key === 'memory/facts/approve-all' && req.method() === 'POST') {
      const next = opts.onApproveAll ? opts.onApproveAll(factsState) : null;
      if (next && next.layers) factsState = { revision: next.revision, layers: next.layers, error: null };
      return route.fulfill({ json: next || { approvedCount: 0, ...factsState } });
    }
    return route.fulfill({ json: {} });
  });

  return {
    page,
    origin,
    project,
    errors,
    calls,
    setFactsState: (next) => { factsState = next; },
  };
}

test('Real Chrome E2E: /schedule in slash menu, /schedule 每天9点检查构建并汇报 prefills #/schedules/new, /cron interval, and /schedule list goes to #/schedules', browserOpts, async (t) => {
  const { page, origin, errors } = await createAppE2E(t);

  await page.goto(origin + '/#/task/s1', { waitUntil: 'domcontentloaded' });
  const input = page.locator('.th-composer textarea.cmp-input').first();
  await input.waitFor();

  // 1. Typing /sch opens slash menu showing /schedule; clicking it navigates to #/schedules/new with session defaults
  await input.click();
  await page.keyboard.type('/sch');
  const menu = page.locator('.cmp-menu:not(.is-leaving)');
  await menu.getByText('/schedule', { exact: true }).waitFor();
  assert.match(await menu.innerText(), /新建或查看定时任务/);
  await menu.getByText('/schedule', { exact: true }).click();
  await page.waitForFunction(() => location.hash === '#/schedules/new');
  await page.locator('#sch-f-name').waitFor();
  assert.equal(await page.locator('#sch-f-name').inputValue(), '仓库构建巡检会话');
  assert.match(await page.locator('#sch-f-project').innerText(), /ScheduleDemo/);

  // 2. Return to chat; submitting /schedule 每天9点检查构建并汇报 navigates to #/schedules/new with prefilled fields
  await page.evaluate(() => MH.go('#/task/s1'));
  await input.waitFor();
  await input.fill('/schedule 每天9点检查构建并汇报');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash === '#/schedules/new');
  await page.locator('#sch-f-prompt').waitFor();

  assert.equal(await page.locator('#sch-f-prompt').inputValue(), '每天9点检查构建并汇报');
  assert.equal(await page.locator('#sch-f-name').inputValue(), '每天9点检查构建并汇报');
  assert.equal(await page.locator('[data-action="sch-ed-sched"][data-value="daily"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#sch-f-when').inputValue(), '09:00');
  assert.match(await page.locator('#sch-f-project').innerText(), /ScheduleDemo/);
  assert.match(await page.locator('#sch-f-target').innerText(), /Codex/);

  // 3. Returning to chat and submitting /cron 每隔2小时检查服务 replaces any stale draft cleanly
  await page.evaluate(() => MH.go('#/task/s1'));
  await input.waitFor();
  assert.equal(await input.inputValue(), '', 'composer draft cleared after /schedule');
  await input.fill('/cron 每隔2小时检查服务');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash === '#/schedules/new');
  await page.locator('[data-action="sch-ed-sched"][data-value="interval"]').waitFor();
  assert.equal(await page.locator('[data-action="sch-ed-sched"][data-value="interval"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('[data-f="every"]').inputValue(), '2');
  assert.equal(await page.locator('[data-f="unit"]').inputValue(), 'hour');
  assert.equal(await page.locator('#sch-f-prompt').inputValue(), '每隔2小时检查服务');

  // 4. /schedule list navigates to #/schedules
  await page.evaluate(() => MH.go('#/task/s1'));
  await input.waitFor();
  await input.fill('/schedule list');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash === '#/schedules');

  // 5. /schedule 列表 navigates to #/schedules
  await page.evaluate(() => MH.go('#/task/s1'));
  await input.waitFor();
  await input.fill('/schedule 列表');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash === '#/schedules');

  // 6. /help mentions /schedule
  await page.evaluate(() => MH.go('#/task/s1'));
  await input.waitFor();
  await input.fill('/help');
  await page.keyboard.press('Enter');
  await page.locator('.modal').waitFor();
  assert.match(await page.locator('.modal').innerText(), /\/schedule/);

  assert.deepEqual(errors, []);
});

test('Real Chrome E2E: #/memory Active Memory scans history, renders L0/L1, batch approves to L2/L3, emits memory:pending, and live-reloads on SSE memory event', browserOpts, async (t) => {
  const project = 'D:/Synthetic/ScheduleDemo';
  const fGlobalId = 'a'.repeat(64);
  const fProjId = 'b'.repeat(64);
  const fSseId = 'c'.repeat(64);
  const src1 = { sessionId: 's1', messageId: 'm1', engine: 'codex', project, createdAt: '2026-12-18T06:00:00Z' };
  const scannedLayers = {
    L0: [src1],
    L1: [
      { id: fGlobalId, key: '回复语言', scope: '', revision: 2, value: '简体中文', status: 'pending', approved: null, pending: { value: '简体中文', source: src1 } },
      { id: fProjId, key: '项目约定', scope: project, revision: 2, value: '统一使用 pnpm', status: 'pending', approved: null, pending: { value: '统一使用 pnpm', source: src1 } },
    ],
    L2: [],
    L3: [],
  };
  const approvedLayers = {
    L0: [src1],
    L1: [
      { id: fGlobalId, key: '回复语言', scope: '', revision: 3, value: '简体中文', status: 'approved', approved: { value: '简体中文', source: src1 }, pending: null },
      { id: fProjId, key: '项目约定', scope: project, revision: 3, value: '统一使用 pnpm', status: 'approved', approved: { value: '统一使用 pnpm', source: src1 }, pending: null },
    ],
    L2: [{ project, items: [{ id: fProjId, key: '项目约定', value: '统一使用 pnpm' }] }],
    L3: [{ id: fGlobalId, key: '回复语言', value: '简体中文' }],
  };

  const { page, origin, errors, calls, setFactsState } = await createAppE2E(t, {
    onScan: () => ({ scannedSessions: 3, scannedMessages: 12, addedCount: 2, revision: 2, layers: scannedLayers }),
    onApproveAll: () => ({ approvedCount: 2, revision: 3, layers: approvedLayers }),
  });

  await page.goto(origin + '/#/memory/facts', { waitUntil: 'domcontentloaded' });
  await page.locator('.mem-layers').waitFor();

  // Track MH.emit('memory:pending', n)
  await page.evaluate(() => {
    window.__pendingEvents = [];
    window.MH.on('memory:pending', (n) => window.__pendingEvents.push(n));
  });

  // Initially empty: idle recall status + scan CTA in both header and empty state; no approve-all button
  assert.match(await page.locator('.mem-recall-status').innerText(), /支持单聊与群聊自动提炼/);
  assert.match(await page.locator('.mem-recall-status').innerText(), /huixin_memory/);
  assert.doesNotMatch(await page.locator('.mem-recall-status').innerText(), /mh_memory/);
  assert.equal(await page.locator('.mem-layer-actions [data-mem="scan-history"]').count(), 1);
  assert.equal(await page.locator('.mem-empty-cta [data-mem="scan-history"]').count(), 1);
  assert.equal(await page.locator('[data-mem="approve-all"]').count(), 0);

  // L0 empty state also exposes scan-history CTA
  await page.locator('[data-mem="layer"][data-value="L0"]').click();
  await page.locator('.mem-empty-cta [data-mem="scan-history"]').waitFor();
  await page.locator('[data-mem="layer"][data-value="L1"]').click();

  // Click 「扫描历史对话」 -> POST /api/memory/facts/scan -> renders L0/L1 items and emits memory:pending = 2
  await page.locator('.mem-layer-actions [data-mem="scan-history"]').click();
  await page.locator(`.mem-fact[data-fact-id="${fGlobalId}"]`).waitFor();
  assert.ok(calls.some((c) => c.method === 'POST' && c.key === 'memory/facts/scan'), 'POST /api/memory/facts/scan called');
  assert.equal(await page.locator('.mem-fact').count(), 2);
  assert.equal(await page.locator('[data-mem="layer"][data-value="L0"] .mem-layer-count').innerText(), '1');
  assert.equal(await page.locator('[data-mem="layer"][data-value="L1"] .mem-layer-count').innerText(), '2');
  assert.equal(await page.locator('[data-mem="approve-all"]').count(), 1);
  assert.equal(await page.evaluate(() => window.__pendingEvents.at(-1)), 2);

  // Switch to L0 and verify evidence item renders
  await page.locator('[data-mem="layer"][data-value="L0"]').click();
  await page.locator('.mem-l0-card').waitFor();
  assert.match(await page.locator('.mem-l0-card').innerText(), /查看来源对话/);

  // Switch back to L1 and click 「全部通过」 -> POST /api/memory/facts/approve-all -> updates L2/L3 and emits memory:pending = 0
  await page.locator('[data-mem="layer"][data-value="L1"]').click();
  await page.locator('[data-mem="approve-all"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-mem="approve-all"]'));
  assert.ok(calls.some((c) => c.method === 'POST' && c.key === 'memory/facts/approve-all'), 'POST /api/memory/facts/approve-all called');
  assert.equal(await page.locator('[data-mem="layer"][data-value="L2"] .mem-layer-count').innerText(), '1');
  assert.equal(await page.locator('[data-mem="layer"][data-value="L3"] .mem-layer-count').innerText(), '1');
  assert.match(await page.locator('.mem-recall-status').innerText(), /已生效 2 条 · 自动注入全智能体/);
  assert.equal(await page.evaluate(() => window.__pendingEvents.at(-1)), 0);

  // Clicking L3 displays approved global persona item
  await page.locator('[data-mem="layer"][data-value="L3"]').click();
  await page.locator('.mem-l3-card').waitFor();
  assert.match(await page.locator('.mem-l3-card').innerText(), /简体中文/);

  // SSE memory_updated (MH.emit('memory')) auto-reloads facts and syncs pending count
  const sseLayers = {
    ...approvedLayers,
    L1: [
      ...approvedLayers.L1,
      { id: fSseId, key: '测试框架', scope: project, revision: 4, value: 'node:test', status: 'pending', approved: null, pending: { value: 'node:test', source: { kind: 'agent', engine: 'codex', sessionId: 's1', createdAt: '2026-12-18T06:05:00Z' } } },
    ],
  };
  setFactsState({ revision: 4, layers: sseLayers, error: null });
  await page.locator('[data-mem="layer"][data-value="L1"]').click();
  await page.evaluate(() => window.MH.emit('memory', { pendingCount: 1 }));
  await page.locator(`.mem-fact[data-fact-id="${fSseId}"]`).waitFor();
  assert.equal(await page.evaluate(() => window.__pendingEvents.at(-1)), 1);

  assert.deepEqual(errors, []);
});

test('Real Chrome E2E: #/memory Active Memory has zero horizontal overflow and keeps L3 pill & action buttons strictly inside viewport at 1440/1280/1024/900px', browserOpts, async (t) => {
  const project = 'D:/Synthetic/ScheduleDemo';
  const src1 = { sessionId: 's1', messageId: 'm1', engine: 'codex', project, createdAt: '2026-12-18T06:00:00Z' };
  const populatedFacts = {
    revision: 2,
    error: null,
    layers: {
      L0: [src1],
      L1: [
        { id: 'a'.repeat(64), key: '回复语言', scope: '', revision: 2, value: '简体中文', status: 'pending', approved: null, pending: { value: '简体中文', source: src1 } },
        { id: 'b'.repeat(64), key: '代码风格', scope: project, revision: 2, value: '偏好简洁无冗余注释', status: 'approved', approved: { value: '偏好简洁无冗余注释', source: src1 }, pending: null },
      ],
      L2: [{ project, items: [{ id: 'b'.repeat(64), key: '代码风格', value: '偏好简洁无冗余注释' }] }],
      L3: [],
    },
  };

  const { page, origin, errors } = await createAppE2E(t, { initialFacts: populatedFacts });
  await page.goto(origin + '/#/memory/facts', { waitUntil: 'domcontentloaded' });
  await page.locator('.mem-layers').waitFor();
  await page.locator('[data-mem="approve-all"]').waitFor();

  const cases = [
    { width: 1440, height: 900, sidebar: null },
    { width: 1280, height: 800, sidebar: null },
    { width: 1024, height: 768, sidebar: null },
    { width: 1024, height: 768, sidebar: 'open' },
    { width: 900, height: 768, sidebar: null },
  ];

  for (const theme of ['light', 'dark']) {
    await page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    for (const c of cases) {
      await page.setViewportSize({ width: c.width, height: c.height });
      await page.evaluate((sb) => {
        if (sb) document.documentElement.dataset.sidebar = sb;
        else document.documentElement.dataset.sidebar = 'hidden';
      }, c.sidebar);
      await page.waitForTimeout(80);

      const m = await page.evaluate(() => {
        const vw = window.innerWidth;
        const pageEl = document.querySelector('.mem-page');
        const layersEl = document.querySelector('.mem-layers');
        const l3El = document.querySelector('[data-mem="layer"][data-value="L3"]');
        const addEl = document.querySelector('[data-mem="create-fact"]');
        const scanEl = document.querySelector('.mem-layer-actions [data-mem="scan-history"]');
        const approveAllEl = document.querySelector('[data-mem="approve-all"]');
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, width: r.width, height: r.height };
        };
        return {
          vw,
          pageScrollW: pageEl.scrollWidth,
          pageClientW: pageEl.clientWidth,
          pageRect: rect(pageEl),
          layersScrollW: layersEl.scrollWidth,
          layersClientW: layersEl.clientWidth,
          l3: rect(l3El),
          add: rect(addEl),
          scan: rect(scanEl),
          approveAll: rect(approveAllEl),
        };
      });

      const label = `${theme} ${c.width}x${c.height} sidebar=${c.sidebar || 'hidden'}`;
      assert.ok(m.pageScrollW <= m.pageClientW, `${label}: .mem-page scrollWidth (${m.pageScrollW}) <= clientWidth (${m.pageClientW})`);
      assert.ok(m.layersScrollW <= m.layersClientW, `${label}: .mem-layers scrollWidth (${m.layersScrollW}) <= clientWidth (${m.layersClientW})`);
      assert.ok(m.l3.right <= m.vw && m.l3.right <= m.pageRect.right + 1, `${label}: L3 right (${m.l3.right}) inside viewport (${m.vw}) & page (${m.pageRect.right})`);
      assert.ok(m.add.right <= m.vw && m.add.right <= m.pageRect.right + 1, `${label}: + 新增记忆 right (${m.add.right}) inside viewport (${m.vw}) & page (${m.pageRect.right})`);
      assert.ok(m.scan.right <= m.vw && m.scan.right <= m.pageRect.right + 1, `${label}: 扫描历史对话 right (${m.scan.right}) inside viewport (${m.vw})`);
      assert.ok(m.approveAll.right <= m.vw && m.approveAll.right <= m.pageRect.right + 1, `${label}: 全部通过 right (${m.approveAll.right}) inside viewport (${m.vw})`);
    }
  }

  assert.deepEqual(errors, []);
});
