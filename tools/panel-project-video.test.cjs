'use strict';
// Run production panel closures against synthetic project metadata, never a live session.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/panel.js'), 'utf8');
const video = {kind: 'video', mime: 'video/mp4', size: 72 * 1024 * 1024, revision: 'ab'.repeat(32)};
const clip = '预览/课件 #1 & 2.mp4';

async function fixture(data, status = 200, locator = {}, platform = 'win32') {
  const session = {id: 'child', project: platform === 'darwin' ? '/Users/me/child' : 'D:/synthetic/child', messages: []};
  const posts = [], preferences = [], alerts = [];
  const MH = {
    state: {panel: {open: false, tab: 'tree'}}, actions: {}, model: {session: id => id === session.id ? session : null, tasks: []},
    api: {post: async (url, body) => posts.push({url, ...body})},
    on() {}, save() {}, emit() {}, toast: msg => alerts.push(msg), icon: () => '',
    esc: t => String(t).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
  };
  const env = {
    window: {MH, mhDesktop: {platform}, addEventListener() {}}, document: {addEventListener() {}, getElementById: () => null, documentElement: {classList: {toggle() {}}}},
    localStorage: {getItem: () => null, setItem: (...args) => preferences.push(args)}, AbortController,
    fetch: typeof data === 'function' ? data : async () => ({ok: status === 200, status, json: async () => ({path: clip, ...data})})
  };
  vm.runInNewContext(source.replace('  MH.panel = {', '  MH.test = {P,openPf,loadPf,pfBody,onMedia,stopTreeRequests,render,docsOf,invalidateFiles};\n  MH.panel = {'), env);
  const {P, loadPf, pfBody} = MH.test;
  P.sid = 'parent';
  P.targets = {list: []};
  P.pf = {path: clip, sid: session.id, project: session.project, ...locator};
  loadPf(P.pf);
  await new Promise(resolve => setImmediate(resolve));
  return {MH, session, posts, preferences, alerts, html: pfBody(session)};
}

test('player requests a revision-pinned stream from the owning session only', async () => {
  const f = await fixture(video);
  assert.match(f.html, /<video [^>]*controls playsinline preload="metadata"/);
  assert.ok(f.html.includes('/api/sessions/child/file?path=' + encodeURIComponent(clip) + '&amp;raw=1&amp;videoRevision=' + video.revision));
  assert.match(f.html, /72\.0 MB/);
  assert.match(f.html, /在资源管理器中显示/);
  assert.doesNotMatch(f.html, /pf-video-foot|pv-foot/);
  assert.doesNotMatch(f.html, /当前磁盘内容/);
  assert.doesNotMatch(f.html, /autoplay|pn-wrap/);
  const actions = new Set(['pn-video-expand', 'pn-reveal-file']);
  const stage = {closest(selector) {
    assert.equal(selector, '.pv');
    return {querySelector(query) {
      const action = /\[data-action="([^"]+)"\]/.exec(query)?.[1];
      return actions.has(action) ? {remove: () => actions.delete(action)} : null;
    }};
  }};
  f.MH.test.onMedia({type: 'error', target: {tagName: 'VIDEO', matches: () => true, closest: () => stage}});
  assert.match(stage.innerHTML, /无法播放这个视频/);
  assert.deepEqual([...actions], ['pn-reveal-file']);
  let paused = false;
  f.MH.test.P.body = {querySelector: () => ({pause() { paused = true; }})};
  f.MH.test.stopTreeRequests({dirs: {}});
  assert.equal(paused, true);
});

test('413 keeps the exact file location and reveals it without changing the editor preference', async () => {
  const f = await fixture({error: '文件超过 2 MB，无法预览'}, 413);
  assert.match(f.html, /文件过大，无法预览/);
  assert.match(f.html, /pn-reveal-file/);
  const reveal = path => f.MH.actions['pn-reveal-file']({dataset: {path}});
  reveal('other.mp4');
  reveal(clip);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.posts, [{url: '/api/sessions/child/open', target: 'explorer', path: clip}]);
  assert.equal(f.preferences.length, 0);
  f.session.project = 'D:/different';
  reveal(clip);
  assert.equal(f.posts.length, 1);
  assert.match(f.alerts[0], /项目已变化/);
});

test('Mac file actions reveal in Finder and copy a POSIX path', async () => {
  const f = await fixture(video, 200, {}, 'darwin');
  assert.match(f.html, /在 Finder 中显示/);
  const copied = [];
  f.MH.basename = path.posix.basename;
  f.MH.menu = { open: (anchor, opts) => opts.onSelect({id: 'copy-path'}) };
  f.MH.copyText = text => copied.push(text);
  f.MH.actions['pn-pf-ctx']({dataset: {path: clip}});
  assert.deepEqual(copied, ['/Users/me/child/' + clip]);
  f.MH.actions['pn-reveal-file']({dataset: {path: clip}});
  assert.deepEqual(f.posts, [{url: '/api/sessions/child/open', target: 'explorer', path: clip}]);
});

test('unsupported formats offer reveal, access errors and unresolved shorthand do not', async () => {
  assert.match((await fixture({kind: 'binary', size: 8})).html, /pn-reveal-file/);
  assert.doesNotMatch((await fixture({...video, revision: null})).html, /<video/);
  assert.doesNotMatch((await fixture({error: '拒绝访问'}, 403)).html, /pn-reveal-file|<video/);
  assert.doesNotMatch((await fixture({error: '文件过大'}, 413, {resolve: 'basename'})).html, /pn-reveal-file/);
  assert.doesNotMatch((await fixture({...video, ownerSessionId: 'different'})).html, /pn-reveal-file|<video/);
});

test('native streams keep their source binding and stay read-only', async () => {
  const f = await fixture({...video, sourceId: 'scope', sourceRevision: 'src1'}, 200, {nativeSourceId: 'scope', nativeSourceRevision: 'src1'});
  assert.ok(f.html.includes('/api/native-sessions/scope/file?path=' + encodeURIComponent(clip) + '&amp;sourceRevision=src1&amp;ownerSessionId=child&amp;raw=1&amp;videoRevision=' + video.revision));
  assert.doesNotMatch(f.html, /pn-reveal-file/);
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const big = '交付/导出 + #1.html';
const revision = 'bc'.repeat(32);
const chunk = 128 * 1024;
const size = 16 * chunk + 6;
const sample = '\n<script>bad()</script>\n' + 'line\n'.repeat(2300) + 'AFTER_2000';
const segment = offset => {
  const end = Math.min(size, offset + chunk);
  return {path: big, kind: 'text', text: offset === 0 ? sample.padEnd(chunk, 'x') : 'n'.repeat(end - offset), size,
    previewRevision: revision, page: {offset, end, nextOffset: end === size ? null : end}};
};
const response = (data, status = 200) => ({ok: status === 200, status, json: async () => data});
function turn(f, direction) {
  const foot = {setAttribute() {}, querySelector: () => ({}), querySelectorAll: () => []};
  const el = {dataset: {path: big, direction, offset: String(f.MH.test.P.pf.rec.d.page.offset)}, closest: () => foot};
  f.MH.actions['pn-pf-page'](el);
}

test('paged HTML is inert, complete past 2,000 lines and clearly copied as the current segment', async () => {
  const calls = [];
  const f = await fixture(async url => {
    calls.push(url);
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'));
    return response(segment(offset));
  }, 200, {path: big, line: 4000});
  const html = () => f.MH.test.pfBody(f.session);
  const base = '/api/sessions/child/file?path=' + encodeURIComponent(big) + '&preview=1';
  assert.equal(calls[0], base);
  assert.match(f.html, /&lt;script>/);
  assert.match(f.html, /AFTER_2000/);
  assert.doesNotMatch(f.html, /<iframe|<script|pn-pf-mode|定位第/);
  assert.match(f.html, /data-direction="prev"[^>]* disabled/);
  const copied = [];
  f.MH.basename = path.posix.basename;
  f.MH.menu = {open(el, opts) {
    assert.equal(opts.items.find(it => it.id === 'copy-text').title, '复制当前段');
    assert.ok(!opts.items.some(it => it.id === 'src'));
    opts.onSelect({id: 'copy-text'});
  }};
  f.MH.copyText = text => copied.push(text);
  f.MH.actions['pn-pf-ctx']({dataset: {path: big}});
  assert.deepEqual(copied, [segment(0).text]);
  turn(f, 'next');
  turn(f, 'next');
  assert.match(html(), /aria-busy="true"/);
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1], base + '&offset=' + chunk + '&previewRevision=' + revision);
  assert.match(html(), /第 2 段/);
  turn(f, 'prev'); await tick();
  assert.equal(calls[2], base + '&offset=0&previewRevision=' + revision);
  assert.match(html(), /第 1 段/);
  for (let i = 0; i < 16; i++) { turn(f, 'next'); await tick(); }
  assert.match(html(), /第 17 段/);
  assert.match(html(), /data-direction="next"[^>]* disabled/);
  turn(f, 'next');
  assert.equal(calls.length, 19);
});

test('native paging stays pinned during refresh, retries transport errors and restarts after 409', async () => {
  const calls = [], binding = {sourceId: 'scope', sourceRevision: 'src1'};
  const f = await fixture(async url => {
    calls.push(url);
    if (calls.length === 2) return response({error: '临时失败'}, 503);
    if (calls.length === 5) return response({error: '版本过期'}, 409);
    return response({...segment(Number(new URL(url, 'http://localhost').searchParams.get('offset'))), ...binding});
  }, 200, {path: big, nativeSourceId: 'scope', nativeSourceRevision: 'src1'});
  const html = () => f.MH.test.pfBody(f.session);
  const base = '/api/native-sessions/scope/file?path=' + encodeURIComponent(big) + '&sourceRevision=src1&ownerSessionId=child&preview=1';
  const retry = () => f.MH.actions['pn-pf-retry-page']({dataset: {path: big}});
  turn(f, 'next'); await tick();
  assert.match(html(), /临时失败/);
  retry(); await tick();
  assert.match(html(), /第 2 段/);
  f.MH.test.loadPf(f.MH.test.P.pf, {silent: true}); await tick();
  assert.match(html(), /第 2 段/);
  assert.equal(calls[0], base);
  for (const url of calls.slice(1)) assert.equal(url, base + '&offset=' + chunk + '&previewRevision=' + revision);
  turn(f, 'next'); await tick();
  assert.match(html(), /从头读取/);
  retry(); await tick();
  assert.equal(calls[5], base);
  assert.match(html(), /第 1 段/);
});

test('stale or malformed responses never replace a different page or file', async () => {
  const f = await fixture(async () => response(segment(0)), 200, {path: big});
  turn(f, 'next'); await tick();
  assert.match(f.MH.test.pfBody(f.session), /分段与当前预览不匹配/);
  let release;
  const g = await fixture(async url => url.includes('&offset=') ? new Promise(resolve => { release = resolve; }) : response(segment(0)), 200, {path: big});
  turn(g, 'next');
  const {P, stopTreeRequests} = g.MH.test;
  const tree = {dirs: {}, version: 1};
  P.pf.tree = tree;
  stopTreeRequests(tree);
  release(response(segment(chunk)));
  await tick();
  assert.equal(P.pf.rec.state, 'paused');
});

test('a background invalidation does not interrupt a page turn or leave the pager disabled', async () => {
  const calls = [];
  const f = await fixture(async (url, opts) => {
    calls.push({url, signal: opts.signal});
    return response(segment(calls.length === 1 ? 0 : chunk));
  }, 200, {path: big});
  f.MH.state.panel.open = true;
  f.MH.state.route = {name: 'task', params: {id: f.session.id}};
  turn(f, 'next');
  f.MH.test.invalidateFiles(f.session.id, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].signal.aborted, false);
  await tick();
  const html = f.MH.test.pfBody(f.session);
  assert.match(html, /第 2 段/);
  assert.match(html, /aria-busy="false"/);
  assert.doesNotMatch(html, /正在读取|data-direction="(?:next|prev)"[^>]* disabled/);
});

test('a late page of the previous file cannot take over a newly opened file', async () => {
  let release, signal;
  const f = await fixture(async (url, opts) => {
    if (url.includes('&offset=')) {
      signal = opts.signal;
      return new Promise(resolve => { release = resolve; });
    }
    if (url.includes('other.txt')) return response({path: 'other.txt', kind: 'text', text: 'different document'});
    return response(segment(0));
  }, 200, {path: big});
  turn(f, 'next');
  const {P, openPf} = f.MH.test;
  openPf({sid: f.session.id, project: f.session.project, dirs: {'': {entries: []}}, version: 1}, 'other.txt');
  assert.equal(signal.aborted, true);
  await tick();
  release(response(segment(chunk)));
  await tick();
  assert.equal(P.pf.path, 'other.txt');
  assert.equal(P.pf.rec.d.text, 'different document');
});

test('binary bytes after a valid first page show the unsupported format instead of a stale-file loop', async () => {
  const f = await fixture(async url => response(url.includes('&offset=') ? {path: big, size, kind: 'binary'} : segment(0)), 200, {path: big});
  turn(f, 'next'); await tick();
  assert.match(f.MH.test.pfBody(f.session), /这种文件不能在这里预览/);
  assert.doesNotMatch(f.MH.test.pfBody(f.session), /从头读取|文件已变化/);
});

test('an uploaded video has its own read-only preview tab and never uses a supplied URL or a workspace file path', async () => {
  const f = await fixture(video);
  const {P, render, docsOf} = f.MH.test;
  const meta = {kind: 'file', id: 'a_0123456789abcdef', bytes: video.size, name: '示例 <A>.mp4', preview: 'https://example.invalid/clip'};
  const open = m => f.MH.panel.openAttachmentVideo(m, {panelSessionId: f.session.id});
  for (const bad of [{id: '../path'}, {name: 'bad.txt'}, {name: '../unsafe.mp4'}, {kind: 'image'}, {bytes: -1}]) assert.equal(open({...meta, ...bad}), false);
  f.MH.state.route = {name: 'task', params: {id: f.session.id}};
  f.MH.model.sessionTasks = () => [];
  P.el = {contains: () => false};
  P.head = {querySelector: () => null};
  let pauses = 0;
  P.body = {dataset: {}, setAttribute() {}, querySelector: () => ({pause() { pauses++; }})};
  assert.equal(open(meta), true);
  assert.match(P.head.innerHTML, /示例 &lt;A>.mp4/);
  assert.match(P.body.innerHTML, /src="\/api\/files\/a_0123456789abcdef\?video=1"/);
  assert.doesNotMatch(P.body.innerHTML, /autoplay|example.invalid|sessions\/|pn-reveal-file|pn-open-with/);
  const before = pauses;
  render();
  assert.equal(pauses, before, 'unrelated updates should not pause playback');
  const doc = docsOf(f.session.id).active;
  await f.MH.actions['pn-doc-x']({dataset: {doc}});
  assert.equal(docsOf(f.session.id).active, null);
});
