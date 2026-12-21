'use strict';
// Synthetic message, isolated split panes and a panel spy. No local service or media requests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../v05', name), 'utf8');
const id = 'a_0123456789abcdef', sid = 's-local', mid = 'm-local';
const video = { id, kind: 'file', name: '演示 & "手册".MP4', mime: 'video/mp4', bytes: 26 * 1024 * 1024 };
const esc = value => String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
function fixture(embed = false) {
  const opened = [], notices = [], posted = [], session = { id: sid, messages: [{ id: mid, role: 'user', attachments: [{ ...video }] }] };
  const MH = { embed, actions: {}, on() {}, state: { route: { name: 'task', params: { id: sid } } },
    model: { session: key => key === sid ? session : null, threadMessages: s => s.messages },
    panel: { openAttachmentVideo: (meta, opts) => { opened.push({ ...meta, ...opts }); return true; } },
    icon: () => '', esc, toast: text => notices.push(text) };
  const location = new URL('https://synthetic.invalid/#/task/' + sid);
  const frame = {}, listeners = {}, env = { MH, location, frame, URLSearchParams, parent: { postMessage: (data, origin) => posted.push([{ ...data }, origin]) },
    addEventListener: (name, fn) => { listeners[name] = fn; }, setTimeout() {}, clearTimeout() {},
    document: { readyState: embed ? 'complete' : 'loading', addEventListener() {} } };
  env.window = env;
  vm.createContext(env);
  vm.runInContext(read('js/agent-view.js'), env);
  const button = { dataset: { videoId: id, videoOwner: sid }, closest: () => ({ dataset: { mid } }) };
  const click = () => MH.actions['msg-video-preview'](button);
  const render = () => MH.msg.userHtml(session.messages[0], session);
  const split = () => {
    // Supply a synthetic active iframe and replace layout-only callbacks after installing the real message handler.
    const setup = `stage = {classList:{contains:()=>true}};
      st.rows = [[null, '#/task/s-local']]; cells = [{querySelector:()=>({contentWindow:frame})}];
      window.navigate = hash => { st.rows[0][1] = hash; };
      bindPaneForAction = dockUi = dockBtn = () => {};`;
    vm.runInContext(read('js/split.js').replace(/\}\)\(\);\s*$/, setup + '})();'), env);
  };
  return { MH, opened, notices, session, button, render, click, split, posted, frame, env, listeners };
}

test('a sent MP4 is an accessible button and resolves only from the current message on demand', () => {
  const f = fixture();
  const msg = f.session.messages[0];
  msg.attachments.unshift(...Array.from({ length: 8 }, () => ({ kind: 'file', name: 'notes.pdf' })));
  const html = f.render();
  assert.match(html, /<button type="button" class="um-file um-video" data-action="msg-video-preview"/);
  assert.match(html, /aria-label="预览视频：演示 &amp; &quot;手册&quot;.MP4"/);
  assert.doesNotMatch(html, /<video|\/api\/files\//);
  assert.equal((html.match(/<span class="um-file">/g) || []).length, 8);
  assert.notEqual(f.MH.msg.attachmentSignature([video]), f.MH.msg.attachmentSignature([{ ...video, bytes: 0 }]));
  f.button.dataset.src = 'file:///untrusted';
  f.click();
  assert.deepEqual(f.opened, [{ ...video, preview: '/api/files/' + id, panelSessionId: sid, messageId: mid }]);
  msg.attachments = [];
  f.click();
  msg.attachments = [video];
  f.MH.state.route.params.id = 'another';
  f.click();
  assert.equal(f.opened.length, 1);
  assert.equal(f.notices.length, 2);
});

test('foreign links, native descriptors and unavailable or malformed attachments cannot open local video', () => {
  const f = fixture();
  for (const change of [{ id: '../id' }, { name: 'file.mov' }, { mime: 'text/html' }, { bytes: 0 },
    { preview: 'https://synthetic.invalid/bad' }, { preview: '/api/files/a_0000000000000000' }, { readonly: true }, { status: 'unavailable' }]) {
    f.session.messages[0].attachments = [{ ...video, ...change }];
    assert.doesNotMatch(f.render(), /msg-video-preview/);
    f.click();
  }
  assert.doesNotMatch(f.MH.msg.attachmentsHtml([video], { sourceId: 'nh_test' }, sid), /msg-video-preview/);
  assert.equal(f.opened.length, 0);
});

test('split panes only pass identifiers to their parent, which checks the origin, frame, session and live attachment again', async () => {
  const child = fixture(true), host = fixture();
  child.split(); host.split(); child.click();
  const [[data, origin]] = child.posted;
  assert.deepEqual(data, { mhPane: 1, t: 'openAttachmentVideo', sid, mid, id });
  assert.equal(origin, 'https://synthetic.invalid');
  const send = event => host.listeners.message({ data, origin, source: host.frame, ...event });
  send({ origin: 'https://other.invalid' });
  send({ source: {} });
  send({ data: { ...data, sid: 'other' } });
  send({ data: { ...data, id: 'a_0000000000000000' } });
  assert.equal(host.opened.length, 0);
  send({ data: { ...data, name: 'other.mp4', preview: 'file:///forged.mp4' } });
  assert.equal(host.opened[0].name, video.name);
  assert.equal(host.opened[0].preview, '/api/files/' + id);
  host.session.messages = [];
  let finish;
  host.MH.model.hydrateSession = () => new Promise(resolve => { finish = resolve; });
  send();
  host.env.navigate('#/task/other');
  host.session.messages = child.session.messages;
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.opened.length, 1);
});

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
test('keyboard and mouse open the same attachment on a narrow dark thread with no video preload', {
  skip: !fs.existsSync(chrome), timeout: 20000,
}, async t => {
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 320, height: 420 }, reducedMotion: 'reduce' });
  const requests = [], errors = [];
  await context.route('**/*', route => { requests.push(route.request().url()); return route.abort(); });
  const page = await context.newPage();
  page.on('pageerror', err => errors.push(err.message));
  await page.setContent('<html data-theme="dark"><body><main></main></body></html>');
  for (const css of ['tokens', 'base', 'components', 'thread']) await page.addStyleTag({ content: read('css/' + css + '.css') });
  await page.addScriptTag({ content: read('js/icons.js') });
  await page.evaluate(({ sid, mid, video }) => {
    const session = { id: sid, messages: [{ role: 'user', id: mid, attachments: [video] }] };
    window.opened = [];
    MH.esc = v => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    MH.state = { route: { name: 'task', params: { id: sid } } };
    MH.model = { session: () => session };
    MH.panel = { openAttachmentVideo: meta => { opened.push(meta.id); return true; } };
  }, { sid, mid, video: { ...video, name: '录屏'.repeat(50) + '.mp4' } });
  const core = read('js/core.js');
  const delegate = core.slice(core.indexOf('  MH.actions = {};'), core.indexOf("  document.addEventListener('keydown'", core.indexOf('  MH.actions = {};')));
  await page.addScriptTag({ content: delegate });
  await page.addScriptTag({ content: read('js/agent-view.js') });
  await page.evaluate(() => {
    const s = MH.model.session();
    document.querySelector('main').innerHTML = MH.msg.userHtml(s.messages[0], s);
  });
  const button = page.getByRole('button', { name: /^预览视频/ });
  await button.focus();
  assert.deepEqual(await button.evaluate(b => [b.getBoundingClientRect().right <= innerWidth,
    b.getBoundingClientRect().left >= 0, getComputedStyle(b).transitionDuration, b.querySelector('span').scrollWidth > b.querySelector('span').clientWidth]),
  [true, true, '0s', true]);
  await button.press('Enter');
  await button.press('Space');
  await button.click();
  assert.deepEqual(await page.evaluate(() => opened), [id, id, id]);
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
});
