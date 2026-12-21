'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('./node_modules/playwright-core');
const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve(__dirname, '../v05');

const options = { timeout: 30000, skip: !fs.existsSync(chrome) && 'Chrome unavailable' };
async function markdownPage(t) {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(4000);
  await page.route('**/*', r => r.request().url() === 'http://127.0.0.1:46237/'
    ? r.fulfill({ contentType: 'text/html', body: '<!doctype html><div data-file-owner="source"></div>' }) : r.abort());
  await page.goto('http://127.0.0.1:46237/');
  for (const file of ['tokens', 'base', 'components', 'content', 'polish']) await page.addStyleTag({ path: path.join(root, 'css', file + '.css') });
  for (const file of ['core', 'icons', 'markdown']) await page.addScriptTag({ path: path.join(root, 'js', file + '.js') });
  return { page, errors };
}

test('a streamed Codex workbook citation opens the original session path on click and Enter', options, async t => {
  const { page, errors } = await markdownPage(t);
  const name = '退款 & 成本_明细[1].xlsx';
  const file = 'D:/project/Telegram Desktop/核对/outputs/' + name;
  const text = '### Excel 完整表格\n\n:codex-file-citation{path="' + file + '" artifact_kind="workbook" purpose="output"}';
  await page.evaluate(partial => {
    const holder = document.querySelector('[data-file-owner]');
    holder.dataset.fileProject = 'D:/project';
    MH.model = { session: id => id === 'source' ? { id, project: 'D:/project' } : null };
    window.opens = [];
    MH.panel = { openFile: target => window.opens.push([target.ownerSessionId, target.path, target.source]) };
    MH.md.patchDom(holder, partial);
  }, text.slice(0, -1));
  await page.addScriptTag({ path: path.join(root, 'js/view-thread.js') });
  assert.equal(await page.getByRole('link').count(), 0);
  await page.evaluate(full => MH.md.patchDom(document.querySelector('[data-file-owner]'), full), text);
  const link = page.getByRole('link', { name, exact: true });
  assert.equal(await link.getAttribute('title'), file);
  assert.equal(await page.getByText(/codex-file-citation/).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.opens), []);
  const expected = ['source', file, 'workspace'];
  await link.click();
  assert.deepEqual(await page.evaluate(() => window.opens), [expected]);
  await link.press('Enter');
  assert.deepEqual(await page.evaluate(() => window.opens), [expected, expected]);
  assert.deepEqual(errors, []);
});

test('external workbook links require a trusted choice bound to the original message and project when confirmation is enabled', options, async t => {
  const { page, errors } = await markdownPage(t);
  await page.addStyleTag({ path: path.join(root, 'css/panel.css') });
  const desktop = 'C:/synthetic/Desktop/核对 & 收款.xlsx';
  const output = 'C:/synthetic/Telegram Desktop/' + 'reference'.repeat(10) + '/明细%20表.xlsx';
  await page.evaluate(({ desktop, output }) => {
    const holder = document.querySelector('[data-file-owner]');
    Object.assign(holder.dataset, { fileProject: 'D:/project', mid: 'm1' });
    const text = '[打开桌面 Excel 表格](<' + desktop + '>)\n\n:codex-file-citation{path="' + output + '" artifact_kind="workbook" purpose="output"}\n\n[相对路径](../outside.xlsx)';
    const owner = { id: 'source', project: 'D:/project', messages: [{ id: 'm1', role: 'agent', text }] };
    window.settingsPatches = [];
    MH.model = {
      settings: { confirmExternalFileOpen: true },
      patchSettings: async (patch) => {
        window.settingsPatches.push(patch);
        Object.assign(MH.model.settings, patch);
        return MH.model.settings;
      },
      session: id => id === owner.id ? owner : null,
    };
    window.requests = [];
    MH.api = { post: async (url, body) => {
      window.requests.push([url, body]);
      if (window.requests.length === 1) throw Error('文件正忙，请重试');
      return { ok: true, target: body.target, launchObserved: true };
    } };
    window.fetch = MH.api.get = url => { throw Error('unexpected project read ' + url); };
    holder.innerHTML = MH.md.render(text);
  }, { desktop, output });
  for (const file of ['view-thread', 'panel']) await page.addScriptTag({ path: path.join(root, 'js', file + '.js') });
  const requests = () => page.evaluate(() => window.requests);
  const link = page.getByRole('link', { name: '打开桌面 Excel 表格' });
  const dialog = page.getByRole('dialog', { name: '打开项目外的文件？' });
  const open = dialog.getByRole('button', { name: '用默认应用打开' });
  await link.click();
  assert.ok((await dialog.textContent()).includes(desktop));
  await open.evaluate(button => button.click());
  await dialog.getByRole('button', { name: '取消' }).click();
  assert.deepEqual(await requests(), []);
  await link.click();
  await open.click();
  const call = (path, target) => ['/api/sessions/source/open-external-file', { project: 'D:/project', messageId: 'm1', path, target }];
  const expected = [call(desktop, 'default')];
  assert.deepEqual(await requests(), expected);
  assert.equal(await dialog.getByRole('alert').textContent(), '文件正忙，请重试');
  await open.click();
  expected.push(call(desktop, 'default'));
  assert.deepEqual(await requests(), expected);
  await page.getByRole('link', { name: '明细%20表.xlsx' }).press('Enter');
  assert.equal(await dialog.locator('.pf-external-path').textContent(), output);
  assert.ok(await dialog.evaluate(el => [el, ...el.querySelectorAll('.modal-body, .pf-external-path, .modal-foot')]
    .every(node => node.scrollWidth <= node.clientWidth)), 'long absolute paths and actions fit the narrow dialog');
  await dialog.getByRole('button', { name: '显示位置' }).click();
  expected.push(call(output, 'explorer'));
  assert.deepEqual(await requests(), expected);
  await page.evaluate(path => MH.panel.openFile({ ownerSessionId: 'source', project: 'D:/project', path }), desktop);
  await page.getByRole('link', { name: '相对路径' }).press('Enter');
  assert.equal(await page.getByRole('dialog').count(), 0);
  await link.press('Enter');
  // Checking "不再弹窗" and confirming persists confirmExternalFileOpen: false
  await dialog.locator('[data-external-skip-confirm]').check();
  await open.click();
  expected.push(call(desktop, 'default'));
  assert.deepEqual(await requests(), expected);
  assert.deepEqual(await page.evaluate(() => window.settingsPatches), [{ confirmExternalFileOpen: false }]);
  assert.equal(await page.evaluate(() => MH.model.settings.confirmExternalFileOpen), false);
  // Re-enable confirmation and confirm rebound project is rejected before posting
  await page.evaluate(() => { MH.model.settings.confirmExternalFileOpen = true; });
  await link.press('Enter');
  await page.evaluate(() => { MH.model.session('source').project = 'D:/rebound'; });
  await open.click();
  assert.deepEqual(await requests(), expected);
  assert.deepEqual(errors, []);
});

test('external safe docs/media direct-open by default while executables always require confirmation', options, async t => {
  const { page, errors } = await markdownPage(t);
  await page.addStyleTag({ path: path.join(root, 'css/panel.css') });
  const docFile = 'C:/synthetic/Desktop/汇总报告.xlsx';
  const mediaFile = 'C:/synthetic/Desktop/演示截图.png';
  const exeFile = 'C:/synthetic/Desktop/installer.exe';
  const ps1File = 'C:/synthetic/Desktop/deploy.ps1';
  await page.evaluate(({ docFile, mediaFile, exeFile, ps1File }) => {
    const holder = document.querySelector('[data-file-owner]');
    Object.assign(holder.dataset, { fileProject: 'D:/project', mid: 'm1' });
    const text = [
      '[打开外部表格](<' + docFile + '>)',
      '[打开外部图片](<' + mediaFile + '>)',
      '[打开安装程序](<' + exeFile + '>)',
      '[打开脚本](<' + ps1File + '>)',
      '[越界相对路径](../outside.xlsx)',
    ].join('\n\n');
    const owner = { id: 'source', project: 'D:/project', messages: [{ id: 'm1', role: 'agent', text }] };
    MH.model = {
      settings: { confirmExternalFileOpen: false },
      session: id => id === owner.id ? owner : null,
    };
    window.toasts = [];
    MH.toast = (msg, opts) => window.toasts.push({ msg, opts: opts || null });
    window.requests = [];
    window.holdResolve = null;
    MH.api = {
      post: (url, body) => {
        window.requests.push([url, body]);
        if (body.path === docFile && window.requests.length === 1) {
          return new Promise((resolve) => {
            window.holdResolve = () => resolve({ ok: true, target: body.target, launchObserved: true });
          });
        }
        if (body.path === mediaFile) return Promise.reject(new Error('文件不存在'));
        return Promise.resolve({ ok: true, target: body.target, launchObserved: true });
      },
    };
    window.fetch = MH.api.get = url => { throw Error('unexpected project read ' + url); };
    holder.innerHTML = MH.md.render(text);
  }, { docFile, mediaFile, exeFile, ps1File });
  for (const file of ['view-thread', 'panel']) await page.addScriptTag({ path: path.join(root, 'js', file + '.js') });

  const requests = () => page.evaluate(() => window.requests);
  const dialog = page.getByRole('dialog', { name: '打开项目外的文件？' });

  // 1. Safe document direct-opens WITHOUT modal, deduplicates rapid clicks while in-flight
  const docLink = page.getByRole('link', { name: '打开外部表格' });
  await docLink.click();
  await docLink.click();
  assert.equal(await dialog.count(), 0, 'safe doc must NOT pop up confirmation modal when confirmExternalFileOpen is false');
  assert.deepEqual(await requests(), [
    ['/api/sessions/source/open-external-file', { project: 'D:/project', messageId: 'm1', path: docFile, target: 'default' }],
  ]);
  const toasts1 = await page.evaluate(() => window.toasts);
  assert.ok(toasts1.some(x => x.msg.includes('正在打开') && x.msg.includes('汇总报告.xlsx')));
  await page.evaluate(() => window.holdResolve && window.holdResolve());

  // 2. Direct-open error surfaces via unobtrusive error toast without crashing
  await page.getByRole('link', { name: '打开外部图片' }).click();
  await page.waitForFunction(() => window.toasts.some(x => x.msg.includes('文件不存在') && x.opts && x.opts.tone === 'err'));
  assert.equal(await dialog.count(), 0);

  // 3. Executable (.exe) and script (.ps1) MUST ALWAYS show confirmation modal with ONLY 显示位置/取消 (NEVER direct-open!)
  for (const [label, filePath] of [['打开安装程序', exeFile], ['打开脚本', ps1File]]) {
    const reqCountBefore = (await requests()).length;
    await page.getByRole('link', { name: label }).click();
    await dialog.waitFor();
    assert.ok((await dialog.textContent()).includes(filePath));
    assert.equal(await dialog.getByRole('button', { name: '用默认应用打开' }).count(), 0, 'executables must NEVER offer direct default launch');
    assert.equal(await dialog.locator('[data-external-skip-confirm]').count(), 0, 'executables must NEVER show skip-confirm checkbox');
    assert.equal((await requests()).length, reqCountBefore, 'executables must NEVER launch without explicit reveal click');
    await dialog.getByRole('button', { name: '显示位置' }).click();
    assert.equal((await requests()).length, reqCountBefore + 1);
    assert.deepEqual((await requests()).at(-1), [
      '/api/sessions/source/open-external-file',
      { project: 'D:/project', messageId: 'm1', path: filePath, target: 'explorer' },
    ]);
    await dialog.waitFor({ state: 'detached' });
  }

  // 4. Relative traversal and unbound openFile calls remain strictly rejected
  const beforeBlocked = (await requests()).length;
  await page.getByRole('link', { name: '越界相对路径' }).click();
  await page.evaluate(p => MH.panel.openFile({ ownerSessionId: 'source', project: 'D:/project', path: p }), docFile);
  assert.equal((await requests()).length, beforeBlocked);
  assert.equal(await dialog.count(), 0);

  // 5. Enabling confirmExternalFileOpen immediately restores the confirmation modal for safe docs
  await page.evaluate(() => { MH.model.settings.confirmExternalFileOpen = true; });
  await docLink.click();
  await dialog.waitFor();
  assert.equal(await dialog.getByRole('button', { name: '用默认应用打开' }).count(), 1);
  assert.equal(await dialog.locator('[data-external-skip-confirm]').count(), 1);
  await dialog.getByRole('button', { name: '取消' }).click();
  assert.deepEqual(errors, []);
});

test('Markdown tools preserve original code, table content and file target in a narrow view', options, async t => {
  const { page, errors } = await markdownPage(t);
  const code = 'const data = "' + 'alpha'.repeat(40) + '";';
  await page.evaluate(source => {
    window.copied = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => window.copied.push(text) } });
    MH.actions['th-open-file'] = el => { window.opened = [el.closest('[data-file-owner]').dataset.fileOwner, el.dataset.path, el.dataset.line]; };
    document.querySelector('[data-file-owner]').innerHTML = MH.md.render([
      '```js', source, '```', '', '```', '示例', '```', '',
      '| 名称 | 位置 |', '| --- | --- |', '| **源码** | [file.js](src/file.js#L42) |',
    ].join('\n'));
  }, code);
  const block = page.locator('.code-block').first();
  assert.deepEqual(await page.locator('.code-lang').allTextContents(), ['JavaScript', '纯文本']);
  const pre = block.locator('pre');
  assert.ok(await pre.evaluate(p => p.scrollWidth > p.clientWidth));
  await block.locator('[data-action="wrap-code"]').click();
  assert.ok(await pre.evaluate(p => p.scrollWidth <= p.clientWidth));
  await block.locator('[data-action="copy-code"]').click();
  assert.equal((await page.evaluate(() => window.copied))[0].trimEnd(), code);
  await page.locator('[data-action="copy-table"]').click();
  assert.equal((await page.evaluate(() => window.copied))[1], '名称\t位置\n源码\tfile.js · 第 42 行');
  await page.locator('[data-action="expand-table"]').click();
  const modal = page.getByRole('dialog');
  await modal.locator('[data-action="copy-table"]').click();
  assert.equal(await page.evaluate(() => window.copied[1] === window.copied[2]), true);
  await modal.locator('[data-line="42"]').press('Enter');
  assert.deepEqual(await page.evaluate(() => window.opened), ['source', 'src/file.js', '42']);
  assert.equal(await modal.count(), 0);
  assert.deepEqual(errors, []);
});

test('Settings -> 文件 exposes confirmExternalFileOpen toggle off by default and persists updates', options, async t => {
  const { createRelay } = require('../app/lib/relay');
  const { createAppServer } = require('../app/lib/http');
  const os = require('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huixin-ext-set-'));
  const inventory = [{ id: 'codex', protocol: 'codex', found: true, command: 'synthetic-codex' }];
  const scanner = { peek: () => inventory, scan: async () => inventory, scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const noEngine = () => { throw new Error('NO_LIVE_ENGINE'); };
  const relay = createRelay({
    dataDir: path.join(tmpDir, 'mh-data'),
    noModelCalls: true,
    engineScanner: scanner,
    harnessScanner: scanner,
    resolveEngines: () => inventory,
    createCodex: noEngine,
    createGrok: noEngine,
    createPi: noEngine,
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  const server = createAppServer({ relay, publicDir: root, port: 0, noModelCalls: true });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const port = server.address().port;
  assert.ok(![8787, 8809].includes(port));
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(async () => {
    await browser.close();
    await new Promise(r => server.close(r));
    if (typeof relay.close === 'function') await relay.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + port + '/#/settings/files', { waitUntil: 'domcontentloaded' });
  const sw = page.locator('[data-setting="confirmExternalFileOpen"]');
  await sw.waitFor();
  assert.equal(await sw.getAttribute('aria-checked'), 'false');
  assert.ok((await page.locator('#lb-confirmExternalFileOpen').textContent()).includes('打开项目外文件前弹出确认'));
  await sw.click();
  await page.waitForFunction(() => document.querySelector('[data-setting="confirmExternalFileOpen"]')?.getAttribute('aria-checked') === 'true');
  assert.equal(relay.getSettings().confirmExternalFileOpen, true);
  await sw.click();
  await page.waitForFunction(() => document.querySelector('[data-setting="confirmExternalFileOpen"]')?.getAttribute('aria-checked') === 'false');
  assert.equal(relay.getSettings().confirmExternalFileOpen, false);
  assert.deepEqual(errors, []);
});
