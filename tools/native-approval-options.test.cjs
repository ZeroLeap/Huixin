'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function setup() {
  const posts = [];
  const MH = { model: { settings: {}, session: () => null, isLiveMessage: (m) => m.status === 'streaming' }, esc, actions: {}, views: {}, icon: () => '', sym: () => '', engineName: (x) => x,
    $$: (_s, card) => card.buttons, toast: () => {}, api: { post: async (url, body) => posts.push({ url, body: JSON.parse(JSON.stringify(body)) }) } };
  const context = vm.createContext({ window: { MH }, document: { activeElement: null }, CSS: { escape: String }, console, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: () => {}, Map, Set });
  vm.runInContext(fs.readFileSync(path.join(root, 'v05/js/agent-view.js'), 'utf8').replace('MH.msg = {', 'MH.testApproval = approvalCard; MH.msg = {'), context);
  vm.runInContext(fs.readFileSync(path.join(root, 'v05/js/view-thread.js'), 'utf8').replace('let ctx = null;', 'let ctx = { id: "task/id" };'), context);
  return { MH, posts };
}
test('native labels and IDs are escaped, no default approval, cancellation retained', () => {
  const { MH } = setup();
  const html = MH.testApproval({ id: 'ap1', status: 'pending', protocol: 'acp', nativeOptions: [{ optionId: 'id"<x>', name: '<img onerror="x">', kind: 'allow_always' }] }, { engine: 'grok', status: 'streaming' }, { id: 's' });
  assert.match(html, /data-native-option="id&quot;&lt;x&gt;"/);
  assert.match(html, /&lt;img onerror=&quot;x&quot;&gt;/);
  assert.match(html, /data-decision="cancel"/);
  assert.doesNotMatch(html, /btn-primary|本次任务总是允许|<img/);
  const empty = MH.testApproval({ id: 'ap2', status: 'pending', protocol: 'acp', nativeOptions: [] }, { engine: 'grok', status: 'streaming' }, { id: 's' });
  assert.doesNotMatch(empty, /data-native-option|allow_once/);
});
test('UI posts the exact native ID rather than a lossy kind decision', async () => {
  const { MH, posts } = setup();
  const card = { buttons: [] };
  const el = { dataset: { approval: 'ap/id', nativeOption: 'same-kind-second' }, textContent: '具体原生选项', closest: (selector) => selector === '.ap-card' ? card : null };
  card.buttons.push(el);
  MH.actions['th-approve'](el);
  await Promise.resolve();
  assert.deepEqual(posts, [{ url: '/api/sessions/task%2Fid/approvals/ap%2Fid', body: { optionId: 'same-kind-second' } }]);
  assert.equal(el.disabled, true);
});
