'use strict';
// Settings UI in a synthetic document. Never open a CLI, a model or a real service.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/view-settings.js'), 'utf8');
const plain = obj => JSON.parse(JSON.stringify(obj));

function fixture() {
  const noop = () => {}, calls = [], alerts = [];
  const M = {
    settings: { agentDefaults: { codex: { model: 'm1', effort: 'high' } } },
    modelSources: ['a', 'b'].map((id, i) => ({ id, revision: i + 1, models: [{ id: 'same' }] })),
    modelSource(id) { return this.modelSources.find(s => s.id === id); },
    modelCatalog(_, id) { return { models: [{ id: 'same', efforts: [id === 'a' ? 'low' : 'high'] }] }; },
    async patchSettings(body) {
      calls.push(plain(body));
      const [id, patch] = Object.entries(body.agentDefaults)[0];
      this.settings.agentDefaults[id] = { ...this.settings.agentDefaults[id], ...patch };
      return this.settings;
    },
    normalizeExecutionMode: (_, mode) => mode || 'project', executionModes: () => ['project'],
  };
  const MH = { model: M, actions: {}, views: {}, on: noop, toast: text => alerts.push(text),
    api: { get: async () => ({ agentDefaults: { autoCompactTokens: { supported: true, engines: ['codex'], min: 1024, max: 2000000 } } }) },
    engineName: String, esc: String, icon: () => '', tile: () => '', modeLabel: String, effortLabel: String,
    MODE_INFO: { project: { label: '项目' }, full: { label: '完全访问' } } };
  const env = { window: { MH }, console, setTimeout: noop, clearTimeout: noop, requestAnimationFrame: noop,
    cancelAnimationFrame: noop, document: { documentElement: { dataset: {} } } };
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/, 'window.h = { CAT, PICK, A, piDefaultsCard, compactRow, compactRows, loadCompactCapabilities, loadCodexCompact, saveAgentCompact, saveAgentCompactRatio, saveCodexCompact, settled: () => queue };})();'), env);
  return { h: env.window.h, MH, M, alerts, calls };
}

test('mainstream agent compaction uses segmented follow-native vs custom mode, supports percentage and token shorthand, and clears cleanly', async () => {
  const { h, M, MH, calls, alerts } = fixture();
  MH.api.get = async () => ({
    agentDefaults: {
      autoCompactTokens: {
        supported: true,
        engines: ['codex', 'antigravity', 'claude', 'grok', 'gemini', 'kimi'],
        defaults: { codex: 150000, antigravity: 200000, claude: 150000 },
        ratioSupported: true,
        minRatio: 0.1,
        maxRatio: 0.95,
        defaultRatios: { antigravity: 0.3, codex: 0.7 },
        min: 1024,
        max: 2000000,
      },
    },
  });
  await h.loadCompactCapabilities();
  const offCodex = h.compactRow({ id: 'codex', name: 'ChatGPT', enabled: true });
  assert.match(offCodex, /data-action="st-compact-mode"[^>]*data-value="native"[^>]*aria-pressed="true"/);
  assert.match(offCodex, /data-action="st-compact-mode"[^>]*data-value="custom"[^>]*aria-pressed="false"/);
  assert.doesNotMatch(offCodex, /st-compact-panel/);
  assert.doesNotMatch(h.compactRow({ id: 'unsupported-engine', enabled: true }), /data-action="st-compact-mode"/);

  // Switch Antigravity to 手动设置 -> defaults to percentage ratio (30% for 1M window!)
  await h.A['st-compact-mode']({ dataset: { engine: 'antigravity', value: 'custom' }, disabled: false });
  assert.equal(M.settings.agentDefaults.antigravity.autoCompactRatio, 0.3);
  assert.equal(M.settings.agentDefaults.antigravity.autoCompactTokens ?? null, null);
  const onAgyRatio = h.compactRow({ id: 'antigravity', name: '反重力', enabled: true });
  assert.match(onAgyRatio, /data-num="agentCompactRatio"/);
  assert.match(onAgyRatio, /data-action="st-compact-preset"[^>]*data-unit="ratio"[^>]*data-value="30"/);
  assert.match(onAgyRatio, /1M 窗口约/);

  // Switch Antigravity unit to 固定 Token -> supports 200k shorthand
  await h.A['st-compact-unit']({ dataset: { engine: 'antigravity', value: 'tokens' }, disabled: false });
  assert.equal(M.settings.agentDefaults.antigravity.autoCompactTokens, 200000);
  assert.equal(M.settings.agentDefaults.antigravity.autoCompactRatio ?? null, null);
  await h.saveAgentCompact({ value: '180k', dataset: { engine: 'antigravity' } });
  assert.equal(M.settings.agentDefaults.antigravity.autoCompactTokens, 180000);

  // Bounds validation for tokens & percentages
  for (const value of ['1000', '1.2', '1e6', '2000001']) {
    const input = { value, dataset: { engine: 'codex' } };
    await h.saveCodexCompact(input);
    assert.equal(input.value, '');
  }
  for (const pct of ['5', '99', 'abc']) {
    const input = { value: pct, dataset: { engine: 'antigravity' } };
    await h.saveAgentCompactRatio(input);
  }
  assert.equal(alerts.length, 7);

  // Back to 跟随原生 clears both ratio & tokens
  await h.A['st-compact-mode']({ dataset: { engine: 'antigravity', value: 'native' }, disabled: false });
  assert.equal(M.settings.agentDefaults.antigravity.autoCompactTokens ?? null, null);
  assert.equal(M.settings.agentDefaults.antigravity.autoCompactRatio ?? null, null);
  assert.equal(M.settings.agentDefaults.codex.effort, 'high');
});

test('older backend never claims support or silently discards a threshold', async () => {
  const { h, M, MH, alerts } = fixture();
  await h.loadCodexCompact();
  M.patchSettings = async () => M.settings;
  const input = { value: '110000' };
  await h.saveCodexCompact(input);
  assert.equal(input.value, '');
  assert.match(alerts.at(-1), /未确认/);
  MH.api.get = async () => ({});
  await h.loadCodexCompact();
  const html = h.compactRow({ id: 'codex', enabled: true });
  assert.doesNotMatch(html, /data-num=/);
  assert.match(html, /更新重启/);
});

test('Pi stores the exact source revision for identical model names and shows only that source’s efforts', async () => {
  const { h, M, calls, alerts } = fixture();
  const pick = h.PICK.piModel();
  assert.equal(pick.items.length, 3);
  pick.onSelect(pick.items[2].value);
  await h.settled();
  assert.deepEqual(calls[0].agentDefaults.pi, { model: 'same', sourceConnectionId: 'b', sourceConnectionRevision: 2, effort: null });
  assert.match(h.piDefaultsCard().html, /b · same/);
  const levels = h.PICK.piEffort();
  assert.deepEqual(plain(levels.items.map(x => x.value)), [null, 'high']);
  levels.onSelect('high');
  await h.settled();
  assert.equal(calls[1].agentDefaults.pi.effort, 'high');
  M.modelSources[0] = { ...M.modelSources[0], revision: 4 };
  pick.onSelect(pick.items[1].value);
  await h.settled();
  assert.equal(calls.length, 2);
  assert.match(alerts.at(-1), /来源已更新/);
  h.PICK.piModel().onSelect(null);
  await h.settled();
  assert.deepEqual(calls[2].agentDefaults.pi, { model: null, sourceConnectionId: null, sourceConnectionRevision: null, effort: null });
});

test('agent mode cannot choose unsupported permissions, model change clears incompatible effort', async () => {
  const { h, calls } = fixture();
  h.CAT.codex = { status: 'ready', models: [{ id: 'm1', efforts: ['high'] }, { id: 'm2', efforts: ['low'] }] };
  const mode = h.PICK.mode({ dataset: { scope: 'agent', id: 'codex' } });
  mode.onSelect('full');
  mode.onSelect('project');
  h.PICK.model({ dataset: { scope: 'agent', engine: 'codex' } }).onSelect('m2');
  await h.settled();
  assert.deepEqual(calls, [{ agentDefaults: { codex: { executionMode: 'project' } } },
    { agentDefaults: { codex: { model: 'm2', effort: null } } }]);
});

test('empty cache exposes explicit refresh and stale models never inherit unrelated effort choices', async () => {
  const { h, M } = fixture();
  const target = { dataset: { engine: 'codex', scope: 'agent' } };
  h.CAT.codex = { status: 'ready', models: [] };
  let refresh = 0;
  M.refreshModels = async id => { refresh++; assert.equal(id, 'codex'); return { models: [{ id: 'm2', efforts: ['low'] }] }; };
  const spec = h.PICK.model(target);
  assert.equal(refresh, 0);
  assert.ok(spec.items.some(x => x.retry));
  spec.retry();
  await h.CAT.codex.promise;
  assert.equal(refresh, 1);
  assert.ok(h.PICK.model(target).items.some(x => x.value === 'm2'));
  assert.ok(!h.PICK.effort(target).items.some(x => x.value === 'low'));
});

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
test('Codex and Antigravity compaction switches persist custom threshold and follow-native independently in desktop and narrow layouts',
  { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 30000 }, async t => {
    const { chromium } = require('./node_modules/playwright-core');
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const root = path.resolve(__dirname, '../v05'), origin = 'http://127.0.0.1:48475';
    const codex = { id: 'codex', name: 'ChatGPT', protocol: 'codex', enabled: true, found: true, capabilities: { executionModes: ['project', 'full'] } };
    const antigravity = { id: 'antigravity', name: '反重力', protocol: 'acp', enabled: true, found: true, capabilities: { executionModes: ['project', 'full'] } };
    const settings = { executionMode: 'project', agentDefaults: { grok: { model: 'other' } } };
    const responses = {
      capabilities: {
        agentDefaults: {
          autoCompactTokens: {
            supported: true,
            engines: ['codex', 'antigravity', 'claude', 'grok', 'gemini', 'kimi'],
            defaults: { codex: 150000, antigravity: 200000 },
            ratioSupported: true,
            minRatio: 0.1,
            maxRatio: 0.95,
            defaultRatios: { codex: 0.7, antigravity: 0.3 },
            min: 1024,
            max: 2000000,
          },
        },
      },
      state: { sessions: {}, tasks: {}, projects: {}, settings, workflows: {}, connections: { codex, antigravity } },
      harnesses: { harnesses: [codex, antigravity] }, connections: { connections: [codex, antigravity] },
      'engines/codex/models': { models: [{ id: 'synthetic-one', efforts: ['low', 'high'] }] },
      'engines/antigravity/models': { models: [{ id: 'gemini-4-neon', efforts: ['low', 'high'] }] },
    };
    await page.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith('/api/')) {
        if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
        if (req.method() === 'PATCH' && url.pathname === '/api/settings') {
          const patch = req.postDataJSON().agentDefaults || {};
          for (const [k, v] of Object.entries(patch)) {
            settings.agentDefaults[k] = { ...(settings.agentDefaults[k] || {}), ...v };
          }
          return route.fulfill({ json: settings });
        }
        return route.fulfill({ json: responses[url.pathname.slice(5)] || {} });
      }
      const file = path.resolve(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      return file.startsWith(root + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    });
    await page.goto(origin + '/#/settings/agents/codex');
    const waitSaved = () => page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/api/settings'));
    const choose = async (key, index) => {
      await page.locator('[data-k="pk-' + key + '"]').click();
      const saved = waitSaved();
      await page.locator('.menu:not(.is-leaving) .menu-item').nth(index).click();
      await saved;
    };
    await choose('agmodel', 1);
    await choose('ageffort', 2);
    await choose('agmode', 1);
    await page.setViewportSize({ width: 430, height: 840 });
    const codexNativeBtn = page.locator('[data-action="st-compact-mode"][data-engine="codex"][data-value="native"]');
    const codexCustomBtn = page.locator('[data-action="st-compact-mode"][data-engine="codex"][data-value="custom"]');
    assert.equal(await codexNativeBtn.getAttribute('aria-pressed'), 'true');
    let saved = waitSaved();
    await codexCustomBtn.click();
    await saved;
    assert.equal(settings.agentDefaults.codex.autoCompactRatio, 0.7);
    const codexTokensUnit = page.locator('[data-action="st-compact-unit"][data-engine="codex"][data-value="tokens"]');
    saved = waitSaved();
    await codexTokensUnit.click();
    await saved;
    const input = page.locator('[data-num="agentCompact"][data-engine="codex"]');
    await input.fill('120k');
    saved = waitSaved();
    await input.press('Enter');
    await saved;
    assert.deepEqual(settings.agentDefaults, { grok: { model: 'other' }, codex: {
      model: 'synthetic-one', effort: 'high', executionMode: 'project', autoCompactTokens: 120000, autoCompactRatio: null } });
    assert.equal(await input.evaluate(el => el.getBoundingClientRect().right <= innerWidth), true);

    // Antigravity: default 跟随原生 -> 手动设置 (default 30%) -> 50% chip -> live clear un-highlights chip -> 跟随原生
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + '/#/settings/agents/antigravity');
    const agyNativeBtn = page.locator('[data-action="st-compact-mode"][data-engine="antigravity"][data-value="native"]');
    const agyCustomBtn = page.locator('[data-action="st-compact-mode"][data-engine="antigravity"][data-value="custom"]');
    assert.equal(await agyNativeBtn.getAttribute('aria-pressed'), 'true');
    saved = waitSaved();
    await agyCustomBtn.click();
    await saved;
    assert.equal(settings.agentDefaults.antigravity.autoCompactRatio, 0.3);
    const chip50 = page.locator('[data-action="st-compact-preset"][data-engine="antigravity"][data-unit="ratio"][data-value="50"]');
    saved = waitSaved();
    await chip50.click();
    await saved;
    assert.equal(settings.agentDefaults.antigravity.autoCompactRatio, 0.5);
    const agyRatioInput = page.locator('[data-num="agentCompactRatio"][data-engine="antigravity"]');
    await agyRatioInput.fill('');
    assert.equal(await chip50.evaluate(el => el.classList.contains('is-on')), false);
    saved = waitSaved();
    await agyNativeBtn.click();
    await saved;
    assert.equal(settings.agentDefaults.antigravity.autoCompactRatio, null);
    assert.equal(settings.agentDefaults.antigravity.autoCompactTokens, null);
    await agyRatioInput.waitFor({ state: 'detached' });
    assert.equal(await agyNativeBtn.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(errors, []);
  });
