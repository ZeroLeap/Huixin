'use strict';
// Synthetic directory, sessions and HTTP only. Browser requests never reach a service.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../v05');
const old = 'D:/work/旧目录', next = 'D:/work/新目录';
const source = { id: 'nh_' + 'a'.repeat(64), engine: 'codex', nativeId: 'old-id', project: old, sourceRevision: 'b'.repeat(64) };
const transcript = { ...source, canResume: true, messages: [{ id: 'a', role: 'agent', engine: 'codex', text: '迁移前的回复' }] };
const noop = () => {};

function model(api) {
  const MH = { state: {}, api: { qs: () => '', ...api }, on: noop, emit: noop, save: noop, toast: noop };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'js/model.js'), 'utf8'), {
    window: { MH }, document: { hidden: false, addEventListener: noop }, localStorage: { getItem: noop },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console, URLSearchParams,
  });
  return MH.model;
}

test('concurrent checks share one request and same-folder confirmation is a no-op', async () => {
  const requests = [];
  const M = model({ post: async (route, body) => {
    assert.equal(route, '/api/projects/relocate');
    requests.push({ ...body });
    return { status: body.path ? 'unchanged' : 'missing' };
  } });
  const results = await Promise.all([M.relocateProject(old), M.relocateProject(old)]);
  assert.deepEqual(results.map(r => r.status), ['missing', 'missing']);
  assert.equal((await M.relocateProject(old, old)).status, 'unchanged');
  assert.deepEqual(requests, [{ expectedPath: old }, { expectedPath: old, path: old }]);
});

test('relocated references retain exact read-only pages across a fresh native execution', async () => {
  let reply = transcript;
  const M = model({ get: async () => reply });
  const s = { id: 's', engine: 'codex', project: next, title: '新会话', relocatedHistories: [source], messages: [] };
  M.sessions = [s];
  assert.equal(M.isDraftSession(s), false);
  assert.equal(M.isDraftSession({ title: '新会话', _summary: true, hasRelocatedHistory: true }), false);
  assert.equal(M.nativeHistoryReadOnly(s, 'codex'), false);
  assert.equal(M.nativeHistoryFor(s, 'codex'), null);
  assert.equal(M.nativeTranscriptContext(s, 'codex'), null);
  await M.loadNativeTranscript(s.id);
  s.nativeId = 'new-id';
  assert.equal(M.nativeTranscript(s).messages[0].text, '迁移前的回复');
  assert.equal(M.nativeTranscript(s).canResume, false);
  for (const change of [{ sourceRevision: 'different' }, { sourceRevision: null }, { nativeId: 'new-id' }, { project: next }, { engine: 'other' }, { id: 'other' }]) {
    reply = { ...transcript, ...change };
    await assert.rejects(M.loadNativeTranscript(s.id, { refresh: true }), { status: 409 });
    assert.equal(M.nativeTranscript(s).messages.length, 0);
  }
  assert.equal(s.messages.length, 0);
});

test('reopening the original catalog entry selects the relocated chat without linking the old execution ID', async () => {
  const session = { id: 's', project: next, engine: 'codex', nativeId: 'new-id', relocatedHistories: [source], messages: [] };
  const M = model({ post: async () => ({ created: false, session, source: { ...source, relocated: true, canResume: false } }) });
  M.nativeSessions = [{ ...source }];
  const chat = await M.referenceNativeSession(source.id);
  assert.equal(chat.id, session.id);
  assert.equal(M.session(chat.id).nativeId, 'new-id');
  assert.equal(M.nativeSessions[0].linkedSessionId, undefined);
  assert.equal(M.nativeSessionLink(M.nativeSessions[0]), null);
  assert.equal(M.nativeTranscript(chat).sourceId, source.id);
  assert.equal(M.nativeHistoryFor(chat, 'codex'), null);
});

test('legacy imports without a revision use only the saved copy and never read a replacement log', async () => {
  let reads = 0;
  const M = model({ get: async () => { reads++; return transcript; } });
  const s = { id: 's', engine: 'codex', project: next, relocatedHistories: [{ ...source, sourceRevision: null }],
    messages: [{ id: 'c', role: 'agent', nativeHistoryId: source.id, text: '已导入的副本' }, { id: 'u', role: 'user', text: '迁移后的消息' }] };
  M.sessions = [s];
  const page = await M.loadNativeTranscript(s.id, { refresh: true });
  assert.equal(page.copied, true);
  assert.equal(page.canResume, false);
  assert.deepEqual(page.messages.map(m => m.text), ['已导入的副本']);
  assert.deepEqual(M.threadMessages(s).map(m => m.text), ['迁移后的消息']);
  assert.equal(reads, 0);
});

test('a late response from the old directory cannot restore a detached page or active binding', async () => {
  const oldPage = Promise.withResolvers();
  let reads = 0;
  const M = model({ get: async () => reads++ ? transcript : oldPage.promise });
  const s = { id: 's', engine: 'codex', project: old, nativeId: source.nativeId, nativeHistory: source, messages: [] };
  M.sessions = [s];
  const loading = M.loadNativeTranscript(s.id);
  await Promise.resolve();
  M.sessions = [{ ...s, project: next, nativeId: null, nativeHistory: null, relocatedHistories: [source] }];
  await M.loadNativeTranscript(s.id, { refresh: true });
  oldPage.resolve({ ...transcript, messages: [{ id: 'stale', role: 'agent', text: '过期回复' }] });
  await loading;
  assert.equal(M.nativeTranscript(s.id).messages[0].text, '迁移前的回复');
  assert.equal(M.nativeTranscriptContext(s.id, 'codex'), null);
  assert.equal(M.nativeSessionLink({ ...source, linkedSessionId: s.id }), null);
});

test('a light directory refresh supersedes pending old detail, project and default reads', async () => {
  const oldDetail = Promise.withResolvers(), oldProject = Promise.withResolvers(), oldSettings = Promise.withResolvers();
  const original = { id: 's', rev: 1, project: old, engine: 'codex', messages: [] };
  const moved = { ...original, rev: 2, project: next, relocatedHistories: [source] };
  const project = { id: 'p', path: next };
  let committed = false;
  const M = model({
    post: async () => {
      committed = true;
      return { status: 'relocated', project, sessionCount: 1, scheduleCount: 0 };
    },
    get: async route => {
      if (route === '/api/projects') return committed ? { projects: [project] } : oldProject.promise;
      if (route === '/api/settings') return committed ? { defaultProject: next } : oldSettings.promise;
      if (route === '/api/sessions/s' || route.startsWith('/api/sessions/s?')) return committed ? moved : oldDetail.promise;
      if (route === '/api/sessions') return { sessions: [{ id: 's', light: true, rev: 2 }],
        summaries: [{ ...original, rev: 2, project: next, hasRelocatedHistory: true, _summary: true }] };
      if (route === '/api/native-sessions') return { items: [], groups: [] };
      return {};
    },
  });
  M.sessions = [{ ...original, _summary: true }];
  const pending = [M.hydrateSession('s'), M.refreshProjects(), M.refreshSettings()];
  await Promise.resolve();
  const result = await M.relocateProject(old, next);
  oldDetail.resolve(original);
  oldProject.resolve({ projects: [{ id: 'p', path: old }] });
  oldSettings.resolve({ defaultProject: old });
  await Promise.all(pending);
  assert.equal(result.refreshError, undefined);
  assert.equal(M.settings.defaultProject, next);
  assert.equal(M.projects[0].path, next);
  assert.equal(M.session('s').project, next);
  assert.equal(M.session('s').relocatedHistories[0].id, source.id);
});

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browserTest = { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 30000 };
async function fixture(t, check) {
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [], requests = [], sends = [], control = { check };
  page.on('pageerror', err => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  const origin = 'http://127.0.0.1:31987';
  const engine = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['project'] } };
  const project = { id: 'p', path: old, label: '工作区' }, settings = { defaultProject: old, defaultEngine: 'codex' };
  const s = { id: 's', title: '旧对话', engine: 'codex', project: old, rev: 1, messages: [{ id: 'u', role: 'user', text: '原始消息' }] };
  const replies = {
    health: { noModelCalls: false }, prompts: { prompts: [] }, connections: { connections: [engine] },
    state: { projects: { p: project }, sessions: { s }, settings, connections: { codex: engine }, tasks: {}, workflows: {}, ui: {} },
    settings, sessions: { sessions: [s] }, 'sessions/s': s, projects: { projects: [project] },
    tasks: { tasks: [] }, workflows: { workflows: [] }, 'native-sessions': { items: [], groups: [] },
    ['native-sessions/' + source.id + '/messages']: transcript,
    'system/browse-folder': { path: next },
  };
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      return file.startsWith(root + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    }
    if (request.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    if (key === 'projects/relocate') {
      const body = request.postDataJSON();
      requests.push(body);
      if (!body.path && control.check !== 'relocated') return route.fulfill({ json: { status: control.check } });
      if (body.path === old && control.check === 'unchanged') return route.fulfill({ json: { status: 'unchanged' } });
      if (body.path && body.path !== next) return route.fulfill({ status: 409, json: { error: '目标文件夹已有其他项目' } });
      s.project = settings.defaultProject = project.path = next;
      s.rev++; s.bindingSwitchSeq = 1; s.relocatedHistories = [source];
      return route.fulfill({ json: { status: 'relocated', project, sessionCount: 1, scheduleCount: 1 } });
    }
    if (key === 'sessions/s' && request.method() === 'PATCH') {
      const patch = request.postDataJSON();
      Object.assign(s, patch);
      return route.fulfill({ json: { compact: true, id: s.id, ...patch } });
    }
    if (request.method() === 'POST' && /(?:tasks|messages)$/.test(key)) {
      sends.push(key);
      return route.fulfill({ status: 409, json: { error: '项目文件夹已更换', code: 'PROJECT_PATH_REPLACED' } });
    }
    return route.fulfill({ json: replies[key] || {} });
  });
  await page.goto(origin + '/#/task/s');
  const input = page.locator('.th-composer .cmp-input');
  await input.waitFor();
  return { page, input, requests, sends, control };
}

test('missing folder offers a retryable explicit reassociation without losing the current editor', browserTest, async t => {
  const { page, input, requests, sends } = await fixture(t, 'missing');
  await input.fill('尚未发送的内容');
  const reopen = page.locator('[data-project-location] [data-action="relocate-project"]');
  await reopen.click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-browse]').click();
  await page.waitForFunction(value => document.querySelector('#pr-location')?.value === value, next);
  await dialog.getByText('取消', { exact: true }).click();
  assert.deepEqual(requests, [{ expectedPath: old }]);
  await reopen.click();
  await dialog.locator('input').fill('D:/conflict');
  await dialog.locator('[data-ok]').click();
  await dialog.getByText('目标文件夹已有其他项目').waitFor();
  await dialog.locator('input').fill(next);
  await dialog.locator('[data-ok]').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('迁移前的回复', { exact: false }).first().waitFor();
  assert.equal(await input.inputValue(), '尚未发送的内容');
  assert.equal(await reopen.isVisible(), false);
  assert.equal(await page.evaluate(() => MH.model.session('s').project), next);
  assert.equal(await page.evaluate(() => MH.model.settings.defaultProject), next);
  assert.deepEqual(requests.at(-1), { expectedPath: old, path: next });
  assert.deepEqual(sends, []);
});

test('opening a renamed project updates the original conversation without a dialog or automatic send', browserTest, async t => {
  const { page, requests, sends } = await fixture(t, 'relocated');
  await page.waitForFunction(value => MH.model.session('s').project === value, next);
  await page.getByText('原始消息', { exact: true }).first().waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(requests, [{ expectedPath: old }]);
  assert.deepEqual(sends, []);
});

test('project menu explicitly confirms a healthy existing directory without switching chats', browserTest, async t => {
  const { page, input, requests, sends } = await fixture(t, 'unchanged');
  await input.fill('保留草稿');
  await page.waitForFunction(() => MH.model.nativeSessionGroupsLoaded);
  await page.locator('.sb-proj').first().focus();
  await page.locator('[data-action="project-menu"]').first().click();
  await page.getByText('重新关联文件夹…', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input').fill(old);
  await dialog.locator('[data-ok]').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '保留草稿');
  assert.equal(await page.evaluate(() => MH.model.session('s').project), old);
  assert.deepEqual(requests, [{ expectedPath: old }, { expectedPath: old, path: old }]);
  assert.deepEqual(sends, []);
});

test('a replaced directory detected during send restores the draft and never retries the send automatically', browserTest, async t => {
  const { page, input, requests, sends, control } = await fixture(t, 'unchanged');
  await input.fill('发送时目录已变化');
  control.check = 'replaced';
  await page.locator('.th-composer [data-cmp="send"]').click();
  await page.locator('[data-project-location] [data-action="relocate-project"]').click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input').fill(next);
  await dialog.locator('[data-ok]').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '发送时目录已变化');
  assert.equal(await page.evaluate(() => MH.model.session('s').project), next);
  assert.deepEqual(requests, [{ expectedPath: old }, { expectedPath: old }, { expectedPath: old, path: next }]);
  assert.deepEqual(sends, ['sessions/s/tasks']);
});
