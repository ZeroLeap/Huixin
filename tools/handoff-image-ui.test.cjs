'use strict';
// Exercise the real handoff modal handlers with synthetic DOM and HTTP promises.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/view-thread.js'), 'utf8');
const code = source.slice(source.indexOf('  function handoffDialog('), source.indexOf("  A['th-steps']"));
const copy = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(setImmediate);
function element() {
  return { value: '', innerHTML: '', textContent: '', hidden: false, disabled: false, listeners: {},
    setAttribute() {}, focus() {}, addEventListener(name, fn) { this.listeners[name] = fn; } };
}
function fixture() {
  const previews = [], commits = [], pending = [], nodes = new Map(), timers = []; let modal;
  const dlg = { ...element(), isConnected: true, querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector, element()); return nodes.get(selector);
  } };
  dlg.querySelector('.ho-ok').disabled = true;
  const M = { handoffPreview: async (sid, body) => {
    previews.push({ sid, body: copy(body) });
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  }, handoff: async (sid, body) => { commits.push({ sid, body: copy(body) }); } };
  const env = { M, ctx: null, esc: String, RELAY_INTENTS: [], CSS: { escape: String }, document: { querySelector: () => null },
    setTimeout: fn => timers.push(fn), clearTimeout: () => {}, MH: { engineName: String, icon: () => '', basename: String, toast: () => {},
      $$: () => [], modal(options) { modal = options; options.onMount(dlg, () => { dlg.isConnected = false; }); } } };
  vm.runInNewContext(code + '\nthis.open=handoffDialog;', env);
  env.open('session', { id: 'reply', engine: 'codex' }, 'grok');
  const node = selector => dlg.querySelector(selector);
  const resolve = async (index, ids = ['image-A', 'image-B'], digest = 'digest-original') => {
    pending[index].resolve({ text: 'continue this result', fileRefs: [], images: ids.map(id => ({ id, name: id + '.png' })), imageAttachmentIds: ids, imageSelectionDigest: digest });
    await tick();
  };
  const click = async selector => {
    const target = { closest: match => match === selector ? node(selector) : null };
    await dlg.listeners.click({ target }); await tick();
  };
  const submit = () => node('.ho-ok').listeners.click();
  return { previews, commits, pending, dlg, node, resolve, click, submit, runTimer: () => timers.shift()(), get modal() { return modal; } };
}

test('handoff shows original-image count and commits precisely the preview selection/digest', async () => {
  const f = fixture(); await f.resolve(0);
  assert.match(f.modal.body, /ho-images/);
  assert.match(f.node('.ho-images').innerHTML, /将带 2 张原图/);
  assert.equal(f.node('.ho-ok').disabled, false);
  await f.submit();
  assert.deepEqual(f.commits[0].body.imageAttachmentIds, ['image-A', 'image-B']);
  assert.equal(f.commits[0].body.imageSelectionDigest, 'digest-original');
});

test('canceling images requires a new explicit-empty preview before commit', async () => {
  const f = fixture(); await f.resolve(0);
  await f.click('.ho-images-clear');
  assert.equal(f.previews.length, 2);
  assert.deepEqual(f.previews[1].body.imageAttachmentIds, []);
  assert.equal(f.node('.ho-ok').disabled, true);
  await f.submit(); assert.equal(f.commits.length, 0, 'old digest cannot submit while empty preview is pending');
  await f.resolve(1, [], 'digest-empty');
  assert.match(f.node('.ho-images').innerHTML, /未选原图/);
  await f.submit();
  assert.deepEqual(f.commits[0].body.imageAttachmentIds, []);
  assert.equal(f.commits[0].body.imageSelectionDigest, 'digest-empty');
});

test('failed empty preview cannot fall back to the former image digest', async () => {
  const f = fixture(); await f.resolve(0);
  await f.click('.ho-images-clear');
  assert.equal(f.pending.length, 2);
  f.pending[1].reject(Error('synthetic selection unavailable')); await tick();
  assert.equal(f.node('.ho-ok').disabled, true);
  f.node('.ho-text').value = 'manually edited result'; f.node('.ho-text').listeners.input();
  assert.equal(f.node('.ho-ok').disabled, true);
  await f.submit(); assert.equal(f.commits.length, 0);
});

test('empty original selection is visible and remains explicitly empty on commit', async () => {
  const f = fixture(); await f.resolve(0, [], 'empty-original');
  assert.match(f.node('.ho-images').innerHTML, /未选原图/);
  await f.submit(); assert.deepEqual(f.commits[0].body.imageAttachmentIds, []);
  assert.equal(f.commits[0].body.imageSelectionDigest, 'empty-original');
});

test('a later preview owns the selection even when the earlier response arrives last', async () => {
  const f = fixture();
  f.node('.ho-extra').value = 'new requirement'; f.node('.ho-extra').listeners.input(); f.runTimer();
  assert.equal(f.previews.length, 2);
  await f.resolve(1, [], 'new-empty'); await f.resolve(0);
  assert.match(f.node('.ho-images').innerHTML, /未选原图/);
  await f.submit();
  assert.deepEqual(f.commits[0].body.imageAttachmentIds, []);
  assert.equal(f.commits[0].body.imageSelectionDigest, 'new-empty');
});

test('a preview without the image freeze contract cannot silently commit a text-only handoff', async () => {
  const f = fixture(); f.pending[0].resolve({ text: 'old preview', fileRefs: [] }); await tick();
  f.node('.ho-text').value = 'manual handoff'; f.node('.ho-text').listeners.input();
  assert.equal(f.node('.ho-ok').disabled, true);
  assert.match(f.node('.ho-err').innerHTML, /原图选择核对未完成/);
  await f.submit(); assert.equal(f.commits.length, 0);
});
