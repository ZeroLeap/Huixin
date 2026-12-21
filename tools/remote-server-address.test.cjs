'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../v05/js/view-remote.js'), 'utf8');
const saved = 'https://saved.example.org';
const typed = 'https://typed.example.org';

for (const [description, serverUrl, initial, expected] of [
  ['no configured relay leaves the required address empty', null, '', ''],
  ['a configured relay is restored', saved, '', saved],
  ['a late status response preserves the address being typed', saved, typed, typed],
]) test(description, async t => {
  const requests = [], nodes = new Map();
  const noop = () => {};
  const element = () => ({
    value: '', querySelectorAll: () => [], addEventListener: noop, removeEventListener: noop,
    classList: { toggle: noop },
  });
  const querySelector = key => {
    if (!nodes.has(key)) nodes.set(key, element());
    return nodes.get(key);
  };
  const MH = {
    esc: String, icon: () => '', model: { sessions: [] }, on: () => noop,
    api: {
      get: async url => { requests.push(url); return { serverUrl, state: 'disconnected', shareMode: 'all' }; },
      post: async url => { requests.push(url); },
    },
  };
  vm.runInNewContext(source, { window: { MH }, document: {}, AbortController, setInterval: noop, clearInterval: noop });
  const html = MH.remoteSettings.render();
  assert.match(html, /id="remote-server"[^>]*placeholder="https:\/\/relay\.example\.com"[^>]*required/);
  assert.doesNotMatch(html, /id="remote-server"[^>]*\bvalue=/);
  const unmount = MH.remoteSettings.mount({ ...element(), querySelector });
  t.after(unmount);
  const address = querySelector('#remote-server');
  address.value = initial;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(address.value, expected);
  assert.deepEqual(requests, ['/api/remote/status']);
  assert.equal(querySelector('[data-r-error]').textContent || '', '');
  if (!serverUrl) assert.equal(querySelector('[data-r-server-hint]').textContent, '');
});
