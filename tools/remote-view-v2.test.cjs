'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../v05/js/view-remote.js'), 'utf8');

function createHarness(apiHandlers) {
  const nodes = new Map();
  const listeners = new Map();
  const noop = () => {};
  function makeEl(key) {
    return {
      key, value: '', textContent: '', innerHTML: '', hidden: false, checked: false, disabled: false,
      dataset: {},
      classList: { toggle: noop, add: noop, remove: noop },
      setAttribute: noop, focus: noop, reportValidity: () => true,
      matches: sel => sel === '[data-r-lan-form]' ? key === '[data-r-lan-form]' : false,
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: (ev, fn) => { (listeners.get(key + ':' + ev) || listeners.set(key + ':' + ev, []).get(key + ':' + ev)).push(fn); },
      removeEventListener: noop,
    };
  }
  const querySelector = key => {
    if (!nodes.has(key)) nodes.set(key, makeEl(key));
    return nodes.get(key);
  };
  const root = {
    ...makeEl('root'),
    querySelector,
    querySelectorAll: () => [],
  };
  const calls = [];
  const MH = {
    esc: String, icon: () => '', tile: () => '', ago: () => '刚刚', engineName: s => s,
    toast: noop, confirm: ({ onOk }) => onOk(),
    stKit: { copy: async () => true },
    model: { sessions: [{ id: 's1', title: '测试会话', engine: 'codex', archived: false }], projectLabel: () => '项目A', sessionDisambig: () => '', sessionStatus: () => ({ label: '待命' }) },
    on: () => noop,
    api: {
      get: async url => { calls.push({ method: 'GET', url }); return apiHandlers.get(url); },
      post: async (url, body) => { calls.push({ method: 'POST', url, body }); return apiHandlers.post(url, body); },
      del: async url => { calls.push({ method: 'DELETE', url }); return apiHandlers.del ? apiHandlers.del(url) : { ok: true }; },
    },
  };
  vm.runInNewContext(source, { window: { MH }, document: {}, AbortController, TextEncoder, setInterval: noop, clearInterval: noop });
  return { MH, root, nodes, listeners, calls, querySelector };
}

test('view-remote renders auto-reconnect, workbench toggle, LAN channel and QR SVG encoder', async t => {
  const fp = Array(32).fill('AB').join(':');
  const h = createHarness({
    get: url => {
      if (url === '/api/remote/status') return { state: 'disconnected', serverUrl: 'https://relay.example.com', shareMode: 'all', rememberDevice: false, workbench: false };
      if (url === '/api/remote/lan/status') return { state: 'disconnected', online: false, serverUrl: '', addresses: [{ name: 'WLAN', address: '192.168.1.88' }] };
      if (url === '/api/remote/lan/apps') return { apps: [{ id: 'app_1', name: 'Pixel', platform: 'android', createdAt: new Date().toISOString() }] };
      return {};
    },
    post: (url, body) => {
      if (url === '/api/remote/connect') return { state: 'connected', online: true, serverUrl: body.serverUrl, shareMode: body.shareMode, rememberDevice: !!body.rememberDevice, workbench: !!body.workbench, sharedCount: 1 };
      if (url === '/api/remote/lan/connect') return { state: 'connected', online: true, serverUrl: `https://${body.host}:${body.port}`, shareMode: body.shareMode, workbench: !!body.workbench, fingerprint256: fp, ephemeral: true, sharedCount: 1 };
      if (url === '/api/remote/lan/pairing') return { code: 'K7MQ4XRT2P', expiresAt: new Date(Date.now() + 300000).toISOString(), serverUrl: 'https://192.168.1.88:8791', fingerprint256: fp, qr: { v: 2, url: 'https://192.168.1.88:8791', code: 'K7MQ4XRT2P', fingerprint256: fp } };
      if (url === '/api/remote/lan/disconnect') return { state: 'disconnected', online: false, serverUrl: '', addresses: [{ name: 'WLAN', address: '192.168.1.88' }] };
      return {};
    },
  });

  const html = h.MH.remoteSettings.render();
  assert.match(html, /id="remote-remember"/);
  assert.match(html, /id="remote-workbench"/);
  assert.match(html, /data-channel="lan"/);
  assert.match(html, /data-lan-qr/);

  // Verify pure-JS QR SVG generator for full LAN payload with SHA-256 fingerprint (~168 bytes)
  const payload = JSON.stringify({ v: 2, url: 'https://192.168.1.88:8791', code: 'K7MQ4XRT2P', fingerprint256: fp });
  const matrix = h.MH.remoteSettings.encodeQrMatrix(payload);
  assert.ok(matrix && matrix.length >= 49, 'LAN payload should fit cleanly in QR matrix');
  // Top-left finder pattern 7x7 outer ring check
  for (let i = 0; i < 7; i++) {
    assert.equal(matrix[0][i], 1);
    assert.equal(matrix[6][i], 1);
    assert.equal(matrix[i][0], 1);
    assert.equal(matrix[i][6], 1);
  }
  const svg = h.MH.remoteSettings.qrSvg(payload, 168);
  assert.match(svg, /^<svg class="remote-qr-svg"[\s\S]*<\/svg>$/);

  const unmount = h.MH.remoteSettings.mount(h.root);
  t.after(unmount);
  await new Promise(r => setImmediate(r));

  // Toggle rememberDevice & workbench, then submit cloud connect
  const rememberEl = h.querySelector('[data-r-remember]');
  rememberEl.checked = true;
  h.listeners.get('root:change')[0]({ target: rememberEl });
  const wbEl = h.querySelector('[data-r-workbench]');
  wbEl.checked = true;
  h.listeners.get('root:change')[0]({ target: wbEl });
  h.querySelector('#remote-token').value = 'd'.repeat(40);
  h.listeners.get('[data-r-cloud-form]:submit')[0]({ preventDefault: () => {}, target: h.querySelector('[data-r-cloud-form]') });
  await new Promise(r => setTimeout(r, 15));

  const cloudConnect = h.calls.find(c => c.url === '/api/remote/connect');
  assert.ok(cloudConnect);
  assert.equal(cloudConnect.body.rememberDevice, true);
  assert.equal(cloudConnect.body.workbench, true);
  assert.equal(cloudConnect.body.shareMode, 'all');

  // Switch to LAN channel -> loads /api/remote/lan/status and prefills detected IP
  h.listeners.get('root:click')[0]({ target: { closest: sel => sel === '[data-channel]' ? { dataset: { channel: 'lan' } } : null } });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(h.querySelector('#remote-lan-host').value, '192.168.1.88');

  // Switch LAN mode to all + workbench, connect LAN, generate QR pairing
  h.listeners.get('root:click')[0]({ target: { closest: sel => sel === '[data-lan-mode-btn]' ? { dataset: { lanModeBtn: 'all' } } : null } });
  const lanWbEl = h.querySelector('[data-lan-workbench]');
  lanWbEl.checked = true;
  h.listeners.get('root:change')[0]({ target: lanWbEl });
  h.querySelector('#remote-lan-port').value = '8791';
  h.listeners.get('[data-r-lan-form]:submit')[0]({ preventDefault: () => {}, target: h.querySelector('[data-r-lan-form]') });
  await new Promise(r => setTimeout(r, 15));

  const lanConnect = h.calls.find(c => c.url === '/api/remote/lan/connect');
  assert.ok(lanConnect);
  assert.equal(lanConnect.body.host, '192.168.1.88');
  assert.equal(lanConnect.body.port, 8791);
  assert.equal(lanConnect.body.shareMode, 'all');
  assert.equal(lanConnect.body.workbench, true);

  h.listeners.get('root:click')[0]({ target: { closest: sel => sel === '[data-lan]' ? { dataset: { lan: 'pair' } } : null } });
  await new Promise(r => setTimeout(r, 15));
  assert.match(h.querySelector('[data-lan-qr]').innerHTML, /<svg class="remote-qr-svg"/);
  assert.equal(h.querySelector('[data-lan-code]').textContent, 'K7MQ4XRT2P');
});
