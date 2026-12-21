'use strict';
// Production renderers in a VM with synthetic descriptors and modal/event doubles only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, value => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[value]));
const sourceId = 'nh_' + 'a'.repeat(64), revision = 'b'.repeat(64), imageId = 'ni_' + 'c'.repeat(64);
function nativeImage(extra = {}) { return { id: imageId, kind: 'image', name: '历史图片 1', mime: 'image/png',
  sourceId, sourceRevision: revision, readonly: true, status: 'available',
  preview: '/api/native-sessions/' + sourceId + '/images/' + imageId + '?sourceRevision=' + revision, ...extra }; }
const attachment = () => ({ id: 'a_0123456789abcdef', kind: 'image', name: 'Synthetic screenshot.png', mime: 'image/png', preview: '/api/files/a_0123456789abcdef' });
function fixture() {
  const modals = [], model = { settings: {}, modelInfo: () => null, modelSource: () => null,
    tasks: [], sessions: [], children: new Map(), nativeTranscriptSources: () => [], nativeTranscript: () => null };
  const MH = { model, actions: {}, views: {}, esc, icon: () => '', tile: () => '', sym: () => '', rich: esc,
    engineName: String, basename: String, effortLabel: String, modeLabel: String, modal: options => { modals.push(options); } };
  const env = { window: { MH }, console, Date, setTimeout: () => 1, clearTimeout() {} };
  vm.runInNewContext(read('agent-view.js'), env, { filename: 'agent-view.js' });
  vm.runInNewContext(read('view-thread.js').replace(/\}\)\(\);\s*$/, 'window.imageTest = {nativeMessageHtml,nativeReferenceBlocks};})();'), env, { filename: 'view-thread.js' });
  return { MH, api: MH.msg, native: env.window.imageTest, model, modals };
}

test('a sent MH image renders a button thumbnail for its canonical attachment endpoint without claiming model receipt', () => {
  const f = fixture(), html = f.api.userHtml({ id: 'synthetic-user', text: '查看图片', attachments: [attachment()] });
  assert.match(html, /<button[^>]*data-action="msg-image-preview"/);
  assert.match(html, /<img src="\/api\/files\/a_0123456789abcdef"/);
  assert.match(html, /放大查看/); assert.doesNotMatch(html, /file:\/\/|target="_blank"|模型已收到|已发送给模型/);
});

test('native user and agent history render only source-bound image descriptors', () => {
  const f = fixture();
  for (const role of ['user', 'agent']) {
    const html = f.native.nativeMessageHtml({ id: 'm-' + role, role, engine: 'codex', text: 'Synthetic history', attachments: [nativeImage()] }, sourceId, false, revision);
    assert.match(html, /data-action="msg-image-preview"/);
    assert.match(html, /<img src="\/api\/native-sessions\/nh_/);
    assert.match(html, /Synthetic history/);
  }
});

for (const [name, extra] of [
  ['another source', { sourceId: 'nh_' + 'd'.repeat(64) }], ['another revision', { sourceRevision: 'e'.repeat(64) }],
  ['unavailable asset', { status: 'unavailable', preview: undefined, mime: null }], ['unproven status', { status: undefined }]
]) test(name + ' displays a visible unavailable image rather than an unsafe or mismatched thumbnail', () => {
  const f = fixture(), html = f.api.attachmentsHtml([nativeImage(extra)], { sourceId, sourceRevision: revision });
  assert.match(html, /图片暂不可用/); assert.doesNotMatch(html, /<img |data-action="msg-image-preview"/);
});

for (const url of ['file:///C:/private.png', 'https://untrusted.invalid/picture.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)', '/api/files/../private.png'])
  test('an arbitrary preview URL is rejected: ' + url.split(':')[0], () => {
    const f = fixture(), html = f.api.attachmentsHtml([{ ...attachment(), preview: url }]);
    assert.doesNotMatch(html, /<img |data-action="msg-image-preview"/);
    assert.equal(f.api.openImage({ ...attachment(), preview: url }), false); assert.equal(f.modals.length, 0);
  });

test('ordinary text containing an image path never becomes an image or a file URL', () => {
  const f = fixture(), html = f.api.userHtml({ id: 'text', text: 'C:\\synthetic\\screenshot.png' });
  assert.match(html, /screenshot\.png/); assert.doesNotMatch(html, /<img |file:\/\/|msg-image-preview/);
});

test('native history cannot present an MH attachment endpoint as a native-source image', () => {
  const f = fixture(), html = f.api.attachmentsHtml([{ ...attachment(), sourceId, sourceRevision: revision, readonly: true }], { sourceId, sourceRevision: revision });
  assert.match(html, /图片暂不可用/); assert.doesNotMatch(html, /<img /);
});

test('image descriptors are bounded and metadata changes invalidate signatures even when the count is unchanged', () => {
  const f = fixture(), image = nativeImage(), changed = nativeImage({ status: 'unavailable', preview: undefined });
  assert.notEqual(f.api.attachmentSignature([image]), f.api.attachmentSignature([changed]));
  const html = f.api.attachmentsHtml(Array.from({ length: 9 }, (_, index) => ({ ...attachment(), name: 'Image ' + index })));
  assert.equal((html.match(/data-action="msg-image-preview"/g) || []).length, 8);
});

test('clicking a validated thumbnail opens the existing modal with the same controlled media route', () => {
  const f = fixture(), image = nativeImage();
  f.MH.actions['msg-image-preview']({ dataset: { imageId: image.id, imageName: image.name, imageMime: image.mime,
    imageSrc: image.preview, imageReadonly: 'true', imageSource: image.sourceId, imageRevision: image.sourceRevision } });
  assert.equal(f.modals.length, 1);
  assert.equal(f.modals[0].className, 'message-image-modal');
  assert.ok(f.modals[0].body.includes('src="' + esc(image.preview) + '"'));
  assert.match(f.modals[0].body, /图片暂不可用/);
  assert.equal(f.modals[0].title, '历史图片 1');
});

test('an image load failure exposes an unavailable state and the binding is removed on cleanup', () => {
  const f = fixture(), listeners = new Map(), removed = [], classes = new Set();
  const host = { addEventListener: (event, callback) => listeners.set(event, callback), removeEventListener: (...args) => removed.push(args) };
  const card = { classList: { add: value => classes.add(value) }, tagName: 'BUTTON', disabled: false };
  const unbind = f.api.bindImagePreviews(host);
  listeners.get('error')({ target: { matches: () => true, closest: () => card } });
  assert.equal(card.disabled, true); assert.ok(classes.has('is-unavailable'));
  unbind(); assert.equal(removed.length, 1); assert.equal(removed[0][0], 'error'); assert.equal(removed[0][2], true);
});

test('a native attachment change updates the source block signature and unavailable images remain visible', () => {
  const f = fixture(), message = { id: 'native', role: 'user', engine: 'codex', text: '', attachments: [nativeImage()] };
  const state = { sourceId, sourceRevision: revision, loaded: true, messages: [message] };
  f.model.nativeTranscriptSources = () => [{ id: sourceId, engine: 'codex' }]; f.model.nativeTranscript = () => state;
  const session = { id: 's', engine: 'codex', nativeIds: { codex: 'n' }, messages: [] };
  const before = f.native.nativeReferenceBlocks(session).find(block => block.key.includes('native:' + sourceId));
  assert.match(before.html(), /<img /);
  message.attachments = [nativeImage({ status: 'unavailable', preview: undefined, mime: null })];
  const after = f.native.nativeReferenceBlocks(session).find(block => block.key === before.key);
  assert.notEqual(after.sig, before.sig); assert.match(after.html(), /图片暂不可用/);
});
