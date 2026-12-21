'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../v05/js/voice-settings-ui.js'), 'utf8');

// Only emulate the DOM controls accessed by the settings controller. No device
// permissions, real endpoints, profiles or credential stores are used.
async function setup(provider = 'openai-compat', localStatus = {}) {
  const config = {
    provider,
    local: { numThreads: 2, idleShutdownMinutes: 10, mirror: 'auto' },
    openai: { preset: 'custom', baseUrl: 'https://one.example/v1', model: 'voice', hasApiKey: true }
  };
  const snapshot = {
    config, localStatus, backendAvailable: true, loaded: true,
    presets: [{ id: 'other', label: 'Other', baseUrl: 'https://two.example/v1', model: 'test' }, { id: 'custom', label: 'Custom' }]
  };
  const handlers = {};
  const saved = [];
  const mic = {
    cancels: 0,
    cancel() { this.cancels++; },
    update() { this.disabled = this.options.isDisabled(); },
    destroy() { this.destroyed = true; }
  };
  const fields = {
    '[data-vs-dynamic]': {}, '#vs-oa-key': { value: '' }, '[data-vs-test-input]': {},
    '[data-vs-test-mic-slot]': {}, '[data-vs-test-hint]': {}, '[data-vs-save]': {},
    '[data-vs-act="clear-key"]': {}, '[data-vs-act="test"]': {}
  };
  const root = {
    matches: () => true,
    querySelector: selector => fields[selector] || null,
    addEventListener: (type, fn) => { handlers[type] = fn; },
    removeEventListener: type => { delete handlers[type]; }
  };
  const voiceInput = {
    defaultConfig: () => config,
    getSnapshot: () => snapshot,
    loadConfig: async () => snapshot,
    formatBytes: String,
    mount(options) { mic.options = options; return mic; },
    api: () => ({
      test: async () => {
        mic.tests = (mic.tests || 0) + 1;
        return { ok: true, localStatus: { installed: true, running: true, managedInstalled: true } };
      },
      saveConfig: async payload => {
        saved.push(payload);
        const { apiKey, clearApiKey, ...openai } = payload.openai;
        openai.hasApiKey = !!apiKey || (!clearApiKey && snapshot.config.openai.hasApiKey && openai.baseUrl === snapshot.config.openai.baseUrl);
        return { config: { ...payload, openai } };
      }
    }),
    setSnapshot: data => Object.assign(snapshot, data)
  };
  const MH = { voiceInput, on(type, fn) { handlers[type] = fn; return () => { delete handlers[type]; }; } };
  vm.runInNewContext(source, { window: { MH }, document: { activeElement: null }, navigator: {}, URL });
  const ui = MH.voiceSettingsUI;
  const unmount = ui.mount(root);
  await new Promise(resolve => setImmediate(resolve));
  return {
    ui, saved, unmount, mic, fields, voiceInput,
    html: () => fields['[data-vs-dynamic]'].innerHTML,
    refresh: () => handlers['voice-config'](snapshot),
    edit: (vsField, value) => handlers.input({ target: { dataset: { vsField }, value } }),
    click: (kind, value) => handlers.click({
      target: { closest: selector => selector === '[data-vs-' + kind + ']' ? { dataset: { ['vs' + kind[0].toUpperCase() + kind.slice(1)]: value } } : null }
    })
  };
}

test('voice settings keep a pending key out of markup and snapshots, then clear it on endpoint edits', async () => {
  const page = await setup();
  const field = page.fields['#vs-oa-key'];
  assert.match(field.placeholder, /已安全保存/);
  page.edit('openai.apiKey', 'synthetic-test-entry');
  page.refresh();
  assert.equal(field.value, 'synthetic-test-entry');
  assert.doesNotMatch(page.html(), /synthetic-test-entry/);
  assert.doesNotMatch(JSON.stringify(page.ui.state), /synthetic-test-entry/);
  page.edit('openai.baseUrl', 'https://one.example/another-api');
  assert.equal(field.value, '');
  assert.doesNotMatch(field.placeholder, /已安全保存/);
  assert.equal(page.fields['[data-vs-act="clear-key"]'].hidden, true);
  await page.ui.saveConfig();
  assert.equal(page.saved[0].openai.apiKey, undefined);
  page.edit('openai.apiKey', 'synthetic-new-entry');
  await page.ui.saveConfig();
  assert.equal(page.saved[1].openai.apiKey, 'synthetic-new-entry');
  assert.equal(field.value, '');
  assert.match(field.placeholder, /已安全保存/);
  await page.click('act', 'clear-key');
  await page.ui.saveConfig();
  assert.equal(page.saved[2].openai.clearApiKey, true);
  page.unmount();
});

test('preset changes and settings teardown discard pending credentials', async () => {
  const page = await setup();
  page.edit('openai.apiKey', 'synthetic-test-entry');
  await page.click('preset', 'other');
  await page.ui.saveConfig();
  assert.equal(page.saved[0].openai.baseUrl, 'https://two.example/v1');
  assert.equal(page.saved[0].openai.apiKey, undefined);
  page.edit('openai.apiKey', 'synthetic-test-entry');
  page.unmount();
  assert.equal(page.fields['#vs-oa-key'].value, '');
  assert.equal(page.ui.state.draft, null);
  assert.equal(page.mic.destroyed, true);
  await page.ui.saveConfig();
  assert.equal(page.saved.length, 1);
});

test('editing the provider cancels any active trial and blocks old cloud routing until saved', async () => {
  const page = await setup();
  assert.equal(page.mic.disabled, false);
  assert.match(page.fields['[data-vs-test-hint]'].textContent, /one\.example/);
  const before = page.mic.cancels;
  await page.click('provider', 'sherpa-paraformer');
  assert.equal(page.mic.cancels, before + 1);
  assert.equal(page.mic.disabled, true);
  page.refresh();
  await page.click('act', 'test');
  assert.equal(page.mic.tests, undefined);
  assert.match(page.fields['[data-vs-test-hint]'].textContent, /先保存/);
  await page.ui.saveConfig();
  assert.equal(page.mic.disabled, false);
  assert.match(page.fields['[data-vs-test-hint]'].textContent, /留在本机/);
  await page.click('act', 'test');
  assert.equal(page.mic.tests, 1);
  assert.match(page.html(), /本机运行中/);
  page.unmount();
});

test('saving offline mode keeps the previous cloud endpoint and ignores hidden key edits', async () => {
  const page = await setup();
  page.edit('openai.baseUrl', 'https://unsaved.example/v1');
  page.edit('openai.apiKey', 'synthetic-test-entry');
  await page.click('provider', 'sherpa-paraformer');
  await page.ui.saveConfig();
  assert.equal(page.saved[0].openai.baseUrl, 'https://one.example/v1');
  assert.equal(page.saved[0].openai.apiKey, undefined);
  assert.equal(page.saved[0].openai.clearApiKey, undefined);
  page.unmount();
});

test('failed refresh blocks stale trial and credential writes, unavailable pickers show a useful error', async () => {
  const page = await setup('sherpa-paraformer');
  await page.click('act', 'browse-bin');
  assert.match(page.ui.state.error, /手动输入/);
  page.voiceInput.loadConfig = async () => { throw new Error('读取配置超时'); };
  await page.ui.load(true);
  assert.equal(page.mic.disabled, true);
  assert.match(page.ui.state.error, /读取配置超时/);
  page.edit('local.numThreads', '4');
  await page.ui.saveConfig();
  assert.equal(page.saved.length, 0);
  page.unmount();
});

test('voice settings reject remote HTTP and credential-bearing URLs, accept HTTP loopback', async () => {
  const page = await setup();
  for (const url of ['http://service.example/', 'https://user:pass@one.example/', 'https://one.example/?q=test', 'https://one.example/#part']) {
    page.edit('openai.baseUrl', url);
    await page.ui.saveConfig();
    assert.match(page.ui.state.error, /接口/);
    assert.equal(page.saved.length, 0);
  }
  page.edit('openai.baseUrl', 'http://127.0.0.1:8080/v1');
  await page.ui.saveConfig();
  assert.equal(page.saved.length, 1);
  page.unmount();
});

test('custom paths and managed downloads have separate status, size and uninstall actions', async () => {
  const status = {};
  const page = await setup('sherpa-paraformer', status);
  assert.match(page.html(), /一键下载安装（约 257 MB）/);
  page.edit('local.mirror', 'github');
  assert.match(page.html(), /一键下载安装（约 1 GB）/);
  Object.assign(status, { usingCustomPaths: true, installed: true, running: true, managedInstalled: false });
  page.refresh();
  assert.match(page.html(), /本机运行中/);
  assert.doesNotMatch(page.html(), /端口|local-uninstall/);
  Object.assign(status, { managedInstalled: true, installed: false, running: false, lastError: '自定义路径缺失' });
  page.refresh();
  assert.match(page.html(), /自定义路径缺失/);
  assert.match(page.html(), /local-uninstall/);
  assert.doesNotMatch(page.html(), /data-vs-act="local-install"/);
  page.unmount();
});
