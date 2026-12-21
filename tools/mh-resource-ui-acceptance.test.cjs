'use strict';

// Run the production desktop web UI in a fresh browser context. Every request
// is intercepted: only v05 static assets and the synthetic API below exist.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const frontend = path.resolve(__dirname, '../v05');
const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const options = { timeout: 30000, skip: !fs.existsSync(chrome) && 'Set MH_CHROME_PATH to Chrome' };
const project = { id: 'p_demo', path: 'C:/synthetic/desk', label: '示例工作区' };
const members = [{ engine: 'antigravity', role: '提取资料' }, { engine: 'codex', role: '执行实现' }];
const team = { id: 'team-demo', name: '测试接力', steps: members };
const connections = members.map(({ engine }) => ({ id: engine, found: true, enabled: true, protocol: engine === 'codex' ? 'codex' : 'acp',
  capabilities: { executionModes: ['read-only', 'project', 'full'], skills: true } }));
const token = 'mhcap_' + 'a'.repeat(32);
const skill = { name: token, displayName: 'fixture-inspect', description: '检视资料', enabled: true, sourceLabel: '示例项目来源' };
const state = { projects: [project], connections, settings: { defaultProject: project.path, defaultEngine: 'antigravity', teams: [team] } };
const session = { id: 's_synthetic', project: project.path, engine: 'antigravity', nativeId: 'native-demo', title: '演示会话',
  rev: 1, messages: [], nativeIds: { antigravity: 'native-demo' }, executionMode: 'project' };
const binding = { nativeSessionId: session.nativeId, project: project.path, sourceConnectionId: null, sourceConnectionRevision: null,
  accountConnectionId: 'local-native', model: null, executionMode: session.executionMode };

async function fixture(t, view, overrides = {}) {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking', '--no-first-run'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  const page = await context.newPage(), requests = [], pageErrors = [], external = [], files = new Map();
  page.setDefaultTimeout(4500);
  page.on('pageerror', error => pageErrors.push(error.message));
  const origin = 'http://127.0.0.1:40801';
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), key = url.pathname;
    if (url.origin !== origin) { external.push(url.origin); return route.abort(); }
    if (!key.startsWith('/api/')) {
      const filename = path.resolve(frontend, '.' + (key === '/' ? '/index.html' : key));
      if (!filename.startsWith(frontend + path.sep) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) return route.fulfill({ status: 404 });
      return route.fulfill({ path: filename });
    }
    const method = request.method(), body = request.postDataJSON() || {};
    requests.push({ key, method, body, query: Object.fromEntries(url.searchParams) });
    const json = value => route.fulfill({ json: value });
    if (key === '/api/state') return json(overrides.state || state);
    if (key === '/api/health') return json({ noModelCalls: false });
    if (key === '/api/connections') return json({ connections });
    if (key === '/api/harnesses') return json({ harnesses: [] });
    if (key === '/api/prompts') return json({ prompts: [] });
    if (key === '/api/resource-profiles') return json({ roles: [], prompts: [] });
    if (key === '/api/commands') return json({ engine: url.searchParams.get('engine'), sessionId: url.searchParams.get('sessionId'),
      binding, identity: 'fixture-command-identity', commands: overrides.commands || [] });
    if (key === '/api/sessions/' + session.id + '/commands' && method === 'POST') return json({ command: { name: body.command, status: 'completed' } });
    if (key === '/api/sessions/' + session.id && method === 'GET') return json(session);
    if (key.startsWith('/api/capability-catalog')) {
      const engine = url.searchParams.get('engine') || body.engine;
      if (method === 'POST' && overrides.awaitRefresh) await overrides.awaitRefresh;
      const stale = Boolean(method === 'GET' && overrides.awaitRefresh);
      return json({ engine, project: project.path, status: stale ? 'stale' : 'ready', partial: stale, revision: 'synthetic', skills: engine === 'antigravity' ? [skill] : [], mcp: [],
        ...(overrides.resources?.[engine] || {}) });
    }
    if (key === '/api/library') return json({ skills: { groups: [], summary: {}, roots: [] }, mcp: { groups: [], summary: {}, sources: [] } });
    if (key === '/api/skill-folders') return json({ folders: [] });
    if (key === '/api/mh-resources') {
      const scope = method === 'GET' ? Object.fromEntries(url.searchParams) : body;
      const prefix = [scope.scope, scope.projectId || '', scope.kind].join('/');
      const id = prefix + '/' + (scope.name || '');
      if (method === 'POST') files.set(id, { kind: body.kind, name: body.name, content: body.content, revision: 'f'.repeat(64) });
      if (scope.name) return json({ item: files.get(id) });
      return json({ root: scope.projectId ? project.path + '/.mh' : 'C:/synthetic/home/.mh', items: [...files.entries()].filter(([key]) => key.startsWith(prefix + '/')).map(([, item]) => item) });
    }
    if (key === '/api/mh-resources/reveal') return json({ opened: true });
    if (key === '/api/sessions' && method === 'GET') return json({ sessions: overrides.state?.sessions || [] });
    if (key === '/api/sessions' && method === 'POST') return json({ ...body, id: 's_synthetic', rev: 1, messages: [], nativeIds: {} });
    if (key === '/api/schedules') return json({ schedules: [] });
    if (key === '/api/native-sessions') return json({ sessions: [] });
    if (method !== 'GET') return route.fulfill({ status: 409, json: { error: 'synthetic endpoint disabled' } });
    return json({});
  });
  await page.goto(origin + '/#/' + view);
  const assertClean = () => { assert.deepEqual(pageErrors, []); assert.deepEqual(external, []); };
  return { page, requests, assertClean };
}

test('project resource library creates a skill, reopens its original file and reveals the selected scope', options, async t => {
  const { page, requests, assertClean } = await fixture(t, 'integrations');
  await page.getByRole('button', { name: '打开彗心资源库' }).click();
  await page.locator('[data-r-scope]').selectOption(project.id);
  await page.locator('[data-r-add]').click();
  await page.locator('[data-r-name]').fill('review-checklist');
  await page.locator('[data-r-content]').fill('核对交接产物');
  await page.locator('[data-r-save]').click();
  await page.getByRole('button', { name: 'review-checklist' }).click();
  await page.locator('[data-r-content]').waitFor({ state: 'visible' });
  assert.match(await page.locator('[data-r-content]').inputValue(), /name: review-checklist[\s\S]+核对交接产物/);
  await page.locator('[data-r-back]').click();
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/mh-resources/reveal')),
    page.locator('[data-r-folder]').click(),
  ]);
  const writes = requests.filter(entry => entry.key === '/api/mh-resources' && entry.method === 'POST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.expectedRevision, null);
  assert.equal(writes[0].body.projectId, project.id);
  assert.equal(requests.find(entry => entry.key.endsWith('/reveal')).body.scope, 'project');
  assertClean();
});

test('ACP advertised command selected in an existing conversation sends its exact arguments and native binding', options, async t => {
  const command = { kind: 'native', name: 'skills', description: '原生技能目录', argumentHint: '[filter]', advertised: true,
    enabled: true, supported: true, runtimeVerified: true };
  const { page, requests, assertClean } = await fixture(t, 'task/' + session.id, {
    state: { ...state, sessions: [session] }, commands: [command],
  });
  const input = page.locator('.th-composer textarea').first();
  await input.fill('/skills');
  const native = page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: '原生技能目录' });
  await native.click();
  assert.equal(await input.inputValue(), '/native:skills ');
  await input.pressSequentially('reload');
  assert.equal(await input.inputValue(), '/native:skills reload');
  await page.locator('[data-cmp="send"]').click();
  const submission = await waitForRequest(requests, entry => entry.method === 'POST' && entry.key.endsWith('/commands'));
  assert.deepEqual(submission.body, { engine: session.engine, command: 'skills', argument: 'reload', expectedBinding: binding, expectedCatalogIdentity: 'fixture-command-identity' });
  await page.waitForFunction(() => document.querySelector('.th-composer textarea')?.value === '');
  assertClean();
});

test('slash distinguishes external scan limits and confirmed session tools from disconnected servers', options, async t => {
  const native = { runtimeSource: true, sessionOnly: true, sourceLabel: '当前会话', enabled: true };
  const mcp = [
    { ...native, name: 'fixture-live', available: true, tools: ['inspect'], toolEvidence: 'reported' },
    { ...native, name: 'fixture-offline', available: false, tools: [], toolEvidence: 'unconfirmed', reason: '连接已断开' },
    { name: 'fixture-config', available: true, sourceLabel: '项目配置' },
  ];
  const { page, requests, assertClean } = await fixture(t, 'task/' + session.id, {
    state: { ...state, sessions: [session] },
    resources: { antigravity: { mcp, partial: true, engineScopedPartial: false } },
  });
  await waitForRequest(requests, entry => entry.key.endsWith('/prepare') && entry.body.sessionId === session.id);
  await page.locator('.th-composer textarea').first().fill('/fixture');
  const menu = page.locator('.menu:not(.is-leaving)');
  const row = name => menu.locator('.menu-item').filter({ hasText: name });
  await row('fixture-offline').waitFor();
  assert.match(await menu.innerText(), /其他引擎的扩展目录仅部分读取/);
  assert.doesNotMatch(await menu.innerText(), /Antigravity 目录仅部分读取/);
  assert.equal(await row('fixture-live').locator('.is-live').count(), 1);
  assert.equal(await row('fixture-offline').locator('.is-live').count(), 0);
  assert.equal(await row('fixture-config').locator('.is-live').count(), 0);
  assertClean();
});

test('expired session tool catalog offers no live indicator or selectable tool', options, async t => {
  const mcp = [{ name: 'fixture-studio', available: true, runtimeSource: true, sessionOnly: true,
    sourceLabel: '当前会话', toolEvidence: 'reported', tools: ['fixture-inspect-tool'],
    toolChoices: [{ name: 'mhcap_native_test', displayName: 'fixture-inspect-tool' }] }];
  const { page, requests, assertClean } = await fixture(t, 'task/' + session.id, {
    state: { ...state, sessions: [session] },
    resources: { antigravity: { mcp, nativeExpiresAt: Date.now() - 1000 } },
  });
  await waitForRequest(requests, entry => entry.key.endsWith('/prepare') && entry.body.sessionId === session.id);
  await page.locator('.th-composer textarea').first().fill('/fixture');
  const menu = page.locator('.menu:not(.is-leaving)');
  const server = menu.locator('.menu-item').filter({ hasText: 'fixture-studio' });
  await server.waitFor();
  assert.match(await server.innerText(), /目录已过期/);
  assert.equal(await server.locator('.is-live').count(), 0);
  assert.equal(await menu.locator('.menu-item').filter({ hasText: 'fixture-inspect-tool' }).count(), 0);
  assertClean();
});

test('warm slash menu latency with the complete desktop renderer', options, async t => {
  const { page, requests, assertClean } = await fixture(t, 'home');
  const input = page.locator('.home-composer textarea').first();
  await input.waitFor();
  await waitForRequest(requests, entry => entry.key.endsWith('/prepare'));
  await input.fill('/fixture');
  await page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: 'fixture-inspect' }).waitFor();
  await page.evaluate(() => {
    window.slashLongFrames = [];
    if (!PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) return;
    window.slashFrameObserver = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) window.slashLongFrames.push({
        duration: Math.round(entry.duration), blocking: Math.round(entry.blockingDuration),
        scripts: entry.scripts.map(script => ({ name: script.sourceFunctionName || script.invoker, duration: Math.round(script.duration),
          layout: Math.round(script.forcedStyleAndLayoutDuration) })),
      });
    });
    window.slashFrameObserver.observe({ type: 'long-animation-frame' });
  });
  const samples = [];
  for (let i = 0; i < 30; i++) {
    await input.fill('');
    await input.evaluate(el => {
      window.slashFrame = new Promise((resolve, reject) => {
        el.addEventListener('keydown', () => {
          const start = performance.now();
          let inputAt, domAt, layoutAt;
          document.addEventListener('input', () => { inputAt = performance.now(); }, { capture: true, once: true });
          window.addEventListener('input', () => {
            const menu = document.querySelector('.menu:not(.is-leaving)');
            if (menu?.textContent.includes('fixture-inspect')) domAt = performance.now();
          }, { once: true });
          function check() {
            const menu = document.querySelector('.menu:not(.is-leaving)');
            if (menu?.getBoundingClientRect().height && menu.textContent.includes('fixture-inspect')) {
              layoutAt = performance.now();
              requestAnimationFrame(() => {
                const end = performance.now();
                resolve({ keyToInput: inputAt - start, inputToMenu: domAt - inputAt, menuToLayout: layoutAt - domAt,
                  layoutToFrame: end - layoutAt, total: end - start, visible: document.visibilityState === 'visible' });
              });
            } else if (performance.now() - start > 2000) reject(Error('Cached skill missing from the slash menu'));
            else requestAnimationFrame(check);
          }
          requestAnimationFrame(check);
        }, { once: true });
      });
    });
    await input.press('/');
    samples.push(await page.evaluate(() => window.slashFrame));
  }
  const ordered = key => samples.map(sample => sample[key]).sort((a, b) => a - b);
  assert.ok(samples.every(sample => sample.visible && Number.isFinite(sample.inputToMenu)), 'warm menu rendered by the end of the input event in a visible document');
  t.diagnostic('30 Chromium warm-menu samples (ms), keydown to post-layout frame P50=' + ordered('total')[14].toFixed(1) +
    ', P95=' + ordered('total')[28].toFixed(1) + '. Stage P95: ' +
    ['keyToInput', 'inputToMenu', 'menuToLayout', 'layoutToFrame'].map(key => key + '=' + ordered(key)[28].toFixed(1)).join(', ') +
    '. Slowest sample: ' + JSON.stringify(samples.reduce((a, b) => a.total >= b.total ? a : b), (key, value) => typeof value === 'number' ? +value.toFixed(1) : value));
  const frameBaseline = await page.evaluate(async () => {
    window.slashFrameObserver?.disconnect();
    const intervals = [];
    for (let index = 0; index < 30; index++) {
      const start = performance.now();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      intervals.push(performance.now() - start);
    }
    return { idlePairP95: Math.round(intervals.sort((a, b) => a - b)[28]),
      longest: window.slashLongFrames.sort((a, b) => b.duration - a.duration).slice(0, 2) };
  });
  t.diagnostic('Same renderer, 30 idle double-frame samples and observed long frames: ' + JSON.stringify(frameBaseline));
  assertClean();
});

test('opening and searching slash uses the prepared agent catalog and shows the skill source', options, async t => {
  let finishRefresh;
  const pending = new Promise(resolve => { finishRefresh = resolve; });
  const { page, requests, assertClean } = await fixture(t, 'home', { awaitRefresh: pending });
  const input = page.locator('.home-composer textarea').first();
  await input.waitFor();
  await waitForRequest(requests, entry => entry.key.endsWith('/prepare') && entry.body.engine === 'antigravity');
  try {
    await input.fill('/fixture');
    const item = page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: 'fixture-inspect' });
    await item.waitFor();
    assert.match(await item.innerText(), /示例项目来源/);
    assert.match(await page.locator('.menu:not(.is-leaving)').innerText(), /目录仅部分读取/);
    assert.match(await page.locator('.menu:not(.is-leaving)').innerText(), /当前显示上次目录/);
    const previous = requests.filter(entry => entry.key.includes('capability-catalog')).length;
    await input.fill('/fixture-ins');
    await item.click();
    await page.locator('[data-cmp="un-integration"]').waitFor();
    assert.equal(requests.filter(entry => entry.key.includes('capability-catalog')).length, previous);
    assertClean();
  } finally {
    finishRefresh();
  }
});

test('a trailing slash token uses the command name and opens resource pickers without consuming the draft', options, async t => {
  const unrelated = { ...skill, displayName: 'index', description: "when the user's main goal is design" };
  const longName = 'project-documentation-accessibility-verification';
  const longSkill = { ...skill, name: 'mhcap_long_skill', displayName: longName };
  const server = { name: 'fixture-server', displayName: 'studio', enabled: true, available: true };
  const { page, requests, assertClean } = await fixture(t, 'home', {
    resources: { antigravity: { skills: [unrelated, longSkill], mcp: [server], partial: true } },
  });
  const input = page.locator('.home-composer textarea').first();
  const menu = page.locator('.menu:not(.is-leaving)');
  await waitForRequest(requests, entry => entry.key.endsWith('/prepare') && entry.body.engine === 'antigravity');
  const draft = '  第一段\n第二段\n';
  await input.fill(draft + '/goal');
  await menu.getByText('当前目录没有匹配的命令、提示词、Skill 或 MCP').waitFor();
  assert.equal(await menu.locator('.menu-item').count(), 0);
  assert.match(await menu.innerText(), /目录仅部分读取/);
  await input.fill(draft + '$' + longName);
  await menu.locator('.menu-item').filter({ hasText: longName }).click();
  assert.equal(await input.inputValue(), draft);
  for (const [command, name] of [['skills', 'index'], ['mcp', 'studio']]) {
    await input.fill(draft + '/' + command);
    await menu.locator('.menu-item').filter({ hasText: '/' + command }).first().click();
    await menu.locator('.menu-item').filter({ hasText: name }).click();
    assert.equal(await input.inputValue(), draft);
    await menu.press('Escape');
  }
  const selected = await page.locator('[data-cmp="un-integration"]').evaluateAll(buttons => buttons.map(b => b.dataset.name));
  assert.deepEqual(selected.sort(), [token, longSkill.name, server.name].sort());
  assert.ok(!requests.some(entry => entry.key.endsWith('/send') || entry.key.endsWith('/commands') && entry.method === 'POST'));
  assertClean();
});

const teamCases = [
  { label: 'different engines expose only compatible members', steps: members, choice: '提取资料', expected: [[token], []] },
  { label: 'two members on the same engine preserve explicit assignment', steps: members.map(step => ({ ...step, engine: 'antigravity' })), choice: '执行实现', expected: [[], [token]] },
  { label: 'all compatible steps inherit the selection', steps: members.map(step => ({ ...step, engine: 'antigravity' })), choice: '所有兼容步骤', expected: [[token], [token]] },
];
for (const scenario of teamCases) test('team slash selection: ' + scenario.label, options, async t => {
  const settings = { ...state.settings, teams: [{ ...team, steps: scenario.steps }] };
  const { page, requests, assertClean } = await fixture(t, 'home', { state: { ...state, settings } });
  const input = page.locator('.home-composer textarea').first();
  await input.waitFor();
  await page.locator('[data-cmp="target"]').click();
  await page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: team.name }).click();
  await waitForRequest(requests, entry => entry.key.endsWith('/prepare') && entry.body.engine === scenario.steps[1].engine);
  await input.fill('/fixture');
  await page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: 'fixture-inspect' }).click();
  const menu = page.locator('.menu:not(.is-leaving)');
  const choice = menu.locator('.menu-item').filter({ hasText: scenario.choice });
  await choice.waitFor();
  if (scenario.steps[1].engine === 'codex') assert.equal(await menu.locator('.menu-item').filter({ hasText: '执行实现' }).count(), 0);
  await choice.click();
  const chip = page.locator('[data-cmp="un-integration"]');
  await chip.waitFor();
  assert.ok((await chip.getAttribute('data-name')).includes(token));
  await input.fill('团队接力检查');
  await page.locator('[data-cmp="send"]').click();
  await waitForRequest(requests, entry => entry.key === '/api/workflows' && entry.method === 'POST');
  const workflow = requests.find(entry => entry.key === '/api/workflows' && entry.method === 'POST').body;
  assert.deepEqual(workflow.steps.map(step => step.requirements), scenario.expected.map(skillNames => ({ skillNames, mcpServerNames: [] })));
  assertClean();
});

async function waitForRequest(requests, predicate) {
  const until = Date.now() + 5000;
  while (!requests.some(predicate)) {
    if (Date.now() >= until) throw Error('Expected UI request. Observed: ' + requests.map(x => x.key).join(', '));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return requests.find(predicate);
}
