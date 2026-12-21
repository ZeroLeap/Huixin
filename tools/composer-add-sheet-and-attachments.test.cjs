'use strict';
// #138 Verification:
// 1. Flagship composer-docked '+' add-on sheet (.cmp-add-sheet) layout, keyboard nav, inline MCP toggle, Ctrl+U shortcut
// 2. Universal multi-format file upload acceptance (.pdf/.docx/.xlsx/.mp4/.zip + vision image guard) & format-aware chips
// 3. Local folder attachment chip & outgoing [附带本地文件夹：<path>] context without mutating raw draft
// 4. Whiteboard sketch mode (MH.imageAnnotator.openSketch) 1280x800 blank canvas, 白板/黑板 toggle & 草图-*.png export
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');

const root = path.resolve(__dirname, '..');
const web = path.join(root, 'v05');
const chrome = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find(p => p && fs.existsSync(p));
const browserOpts = { timeout: 60000, skip: !chrome && 'Chrome unavailable' };

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGXRFWHRTb2Z0d2FyZQBBZG9iZSBJbWFnZVJlYWR5ccllPAAAABhJREFUeNpi+M/AQATg+E80YGCgHAAEGAA7pQER/n53aQAAAABJRU5ErkJggg==',
  'base64'
);

test('Universal attKind classification, size limits, format-aware badges, unrestricted input, and Ctrl+U shortcut documentation', () => {
  const composerSrc = fs.readFileSync(path.join(web, 'js', 'composer.js'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(web, 'js', 'view-settings.js'), 'utf8');

  // File input in composer template must NOT carry a restrictive accept="..." attribute
  assert.match(composerSrc, /<input type="file" class="cmp-file-input" multiple hidden>/);
  assert.doesNotMatch(composerSrc, /class="cmp-file-input"[^>]*accept=/);

  // Settings shortcut section documents Ctrl+U upload
  assert.match(settingsSrc, /krow\('k-upload',\s*'上传文件',\s*\['Ctrl',\s*'U'\]/);

  // Extract ATT_* constants & attKind()
  const attStart = composerSrc.indexOf('const ATT_MAX_FILE =');
  const attEnd = composerSrc.indexOf('const draftWrites = new Map();', attStart);
  assert.ok(attStart > 0 && attEnd > attStart);
  const attCtx = {};
  vm.runInNewContext(
    composerSrc.slice(attStart, attEnd) +
    '\nthis.out = { ATT_MAX_FILE, ATT_MAX_IMAGE, ATT_MAX_TOTAL, ATT_MAX_IMAGE_TOTAL, ATT_MAX_COUNT, ATT_MAX_IMAGE_COUNT, attKind };',
    attCtx
  );
  const { ATT_MAX_FILE, ATT_MAX_IMAGE, ATT_MAX_TOTAL, ATT_MAX_IMAGE_TOTAL, ATT_MAX_COUNT, ATT_MAX_IMAGE_COUNT, attKind } = attCtx.out;
  assert.equal(ATT_MAX_FILE, 512 * 1024 * 1024);
  assert.equal(ATT_MAX_IMAGE, 4 * 1024 * 1024);
  assert.equal(ATT_MAX_TOTAL, 1024 * 1024 * 1024);
  assert.equal(ATT_MAX_IMAGE_TOTAL, 12 * 1024 * 1024);
  assert.equal(ATT_MAX_COUNT, 12);
  assert.equal(ATT_MAX_IMAGE_COUNT, 8);

  // Vision images
  assert.equal(attKind({ name: 'shot.png', type: 'image/png' }), 'image');
  assert.equal(attKind({ name: 'photo.JPEG', type: '' }), 'image');
  assert.equal(attKind({ name: 'diagram.webp', type: 'image/webp' }), 'image');

  // Expanded text/code/config formats
  for (const name of ['README.md', 'index.tsx', 'config.yaml', 'schema.sql', 'Dockerfile', '.env.local', 'data.csv']) {
    assert.equal(attKind({ name, type: '' }), 'text', `${name} should classify as text`);
  }

  // Universal binary/office/media/archive formats are accepted as 'file' (never rejected)
  for (const [name, type] of [
    ['report.pdf', 'application/pdf'],
    ['proposal.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['budget.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['slides.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['bundle.zip', 'application/zip'],
    ['demo.mp4', 'video/mp4'],
    ['meeting.mp3', 'audio/mpeg'],
    ['custom.bin', 'application/octet-stream'],
  ]) {
    assert.equal(attKind({ name, type }), 'file', `${name} should classify as universal file`);
  }

  // Extract fileTypeMeta() and verify distinct format badges & semantic tones
  const metaStart = composerSrc.indexOf('    function fileTypeMeta(');
  const metaEnd = composerSrc.indexOf('    function renderFiles(', metaStart);
  assert.ok(metaStart > 0 && metaEnd > metaStart);
  const metaCtx = {};
  vm.runInNewContext(composerSrc.slice(metaStart, metaEnd) + '\nthis.fileTypeMeta = fileTypeMeta;', metaCtx);
  const { fileTypeMeta } = metaCtx;
  assert.deepEqual({ ...fileTypeMeta('a.pdf', 'file') }, { tag: 'PDF', tone: 'pdf', icon: 'file-text' });
  assert.deepEqual({ ...fileTypeMeta('b.docx', 'file') }, { tag: 'DOC', tone: 'doc', icon: 'file-text' });
  assert.deepEqual({ ...fileTypeMeta('c.xlsx', 'file') }, { tag: 'XLS', tone: 'xls', icon: 'file-text' });
  assert.deepEqual({ ...fileTypeMeta('d.csv', 'text') }, { tag: 'CSV', tone: 'xls', icon: 'file-text' });
  assert.deepEqual({ ...fileTypeMeta('e.pptx', 'file') }, { tag: 'PPT', tone: 'ppt', icon: 'file-text' });
  assert.deepEqual({ ...fileTypeMeta('f.zip', 'file') }, { tag: 'ZIP', tone: 'zip', icon: 'archive' });
  assert.deepEqual({ ...fileTypeMeta('g.mp3', 'file') }, { tag: 'AUDIO', tone: 'media', icon: 'mic' });
  assert.deepEqual({ ...fileTypeMeta('h.mp4', 'file') }, { tag: 'VIDEO', tone: 'media', icon: 'play' });
  assert.deepEqual({ ...fileTypeMeta('i.ts', 'text') }, { tag: 'TS', tone: 'code', icon: 'file-code' });
  assert.deepEqual({ ...fileTypeMeta('j.bin', 'file') }, { tag: 'BIN', tone: 'file', icon: 'file' });
  assert.deepEqual({ ...fileTypeMeta('noext', 'file') }, { tag: 'FILE', tone: 'file', icon: 'file' });
});

async function createE2EFixture(t, startRoute = '/#/task/s1', opts = {}) {
  const browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1440, height: 900 },
  });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(12000);

  const origin = 'http://127.0.0.1:48138';
  const project = 'D:/Synthetic/Workspace';
  const session = {
    id: 's1',
    project,
    title: '附件与工作台测试',
    engine: 'codex',
    executionMode: 'project',
    rev: 1,
    messages: [],
  };
  const sessions = { s1: session };
  let sessionSeq = 1;
  const browserState = {
    sessionId: 's1',
    engine: 'codex',
    status: 'idle',
    enabled: true,
    generation: 'gen-1',
    revision: 1,
    url: '',
    capabilities: { mcp: true, modelConfigured: false, modelConnected: false },
  };
  const connections = [{
    id: 'codex',
    name: 'Codex',
    enabled: true,
    found: true,
    available: true,
    models: ['gpt-5'],
    capabilities: {
      mcp: true,
      image: opts.imageSupported !== undefined ? opts.imageSupported : true,
      executionModes: ['read-only', 'project', 'full'],
    },
  }];
  if (opts.extraSessions) Object.assign(sessions, opts.extraSessions);
  const uploads = [];
  const sent = [];
  const folderQueue = ['D:\\Datasets\\Q4-Reports'];
  let attSeq = 0;
  let uploadFailOnce = opts.failFirstUpload ? new Set(opts.failFirstUpload) : null;

  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    const key = url.pathname.slice(5);
    if (key === 'state') {
      return route.fulfill({
        json: {
          sessions,
          tasks: {},
          workflows: {},
          ui: {},
          settings: { defaultEngine: 'codex', defaultProject: project, defaultExecutionMode: 'project' },
          projects: { p1: { id: 'p1', path: project, label: 'Workspace' } },
          connections: { codex: connections[0] },
          engines: connections,
        },
      });
    }
    if (key === 'sessions' && req.method() === 'POST') {
      const body = req.postDataJSON() || {};
      sessionSeq += 1;
      const id = 's_home_' + sessionSeq;
      const created = {
        id,
        project: body.project || project,
        title: body.title || '新会话',
        engine: body.engine || 'codex',
        executionMode: body.executionMode || 'project',
        rev: 1,
        messages: [],
      };
      sessions[id] = created;
      return route.fulfill({ json: created });
    }
    if (key === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessions) } });
    const sessMatch = key.match(/^sessions\/([^/]+)(?:\/(.*))?$/);
    if (sessMatch && !sessMatch[2] && sessions[sessMatch[1]]) return route.fulfill({ json: sessions[sessMatch[1]] });
    if (key === 'connections') return route.fulfill({ json: { connections } });
    if (key === 'projects') return route.fulfill({ json: { projects: [{ id: 'p1', path: project, label: 'Workspace' }] } });
    if (key === 'tasks') return route.fulfill({ json: { tasks: [] } });
    if (key === 'workflows') return route.fulfill({ json: { workflows: [] } });
    if (key === 'spaces') return route.fulfill({ json: { spaces: [] } });
    if (key === 'teams') return route.fulfill({ json: { teams: [] } });
    if (key === 'prompts') return route.fulfill({ json: { prompts: [] } });
    if (key === 'schedules') return route.fulfill({ json: { schedules: [] } });
    if (key === 'capability-catalog' || key === 'capability-catalog/prepare') {
      if (opts.catalogGate) await opts.catalogGate;
      const mcpList = opts.mcpList || [{ name: 'mh_browser', source: 'mh' }, { name: 'fixture_docs', source: 'user' }];
      return route.fulfill({
        json: {
          engine: 'codex',
          project,
          status: 'ready',
          skills: [{ name: 'doc-review', description: '审阅文档' }],
          mcp: mcpList,
        },
      });
    }
    if (sessMatch && sessMatch[2] === 'browser') return route.fulfill({ json: { ...browserState, sessionId: sessMatch[1] } });
    if (sessMatch && sessMatch[2] === 'browser/action') {
      return route.fulfill({ json: { state: { ...browserState, sessionId: sessMatch[1] }, result: {} } });
    }
    if (key.startsWith('files/')) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    }
    if (sessMatch && sessMatch[2] === 'attachments' && req.method() === 'POST') {
      const body = req.postDataJSON();
      if (uploadFailOnce && uploadFailOnce.has(body.name)) {
        uploadFailOnce.delete(body.name);
        return route.fulfill({ status: 400, json: { error: '模拟上传失败' } });
      }
      attSeq += 1;
      const isImg = /^image\/(png|jpeg|webp)$/i.test(body.mime || '') || /\.(png|jpe?g|webp)$/i.test(body.name || '');
      const meta = {
        id: 'a_' + attSeq.toString(16).padStart(16, '0'),
        sessionId: sessMatch[1],
        name: body.name,
        mime: body.mime,
        kind: isImg ? 'image' : 'file',
        size: Buffer.from(body.data || '', 'base64').length,
      };
      uploads.push(meta);
      return route.fulfill({ json: meta });
    }
    if (sessMatch && sessMatch[2]?.startsWith('attachments/') && req.method() === 'DELETE') {
      return route.fulfill({ json: { ok: true } });
    }
    if (key === 'system/browse-folder' && req.method() === 'POST') {
      const next = folderQueue.length ? folderQueue.shift() : null;
      return route.fulfill({ json: next ? { path: next } : { cancelled: true } });
    }
    if (sessMatch && sessMatch[2] === 'tasks' && req.method() === 'POST') {
      const body = req.postDataJSON();
      sent.push({ sessionId: sessMatch[1], ...body });
      if (sessions[sessMatch[1]]) {
        sessions[sessMatch[1]].messages = sessions[sessMatch[1]].messages || [];
        sessions[sessMatch[1]].messages.push({ id: 'm_' + sent.length, role: 'user', text: body.text });
      }
      return route.fulfill({ json: { task: { id: 'task_' + sent.length, sessionId: sessMatch[1], status: 'queued' } } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto(origin + startRoute, { waitUntil: 'domcontentloaded' });
  const selector = startRoute === '/#/home' ? '.home-composer textarea' : '.th-composer textarea';
  await page.locator(selector).first().waitFor({ timeout: 10000 });
  return { page, errors, uploads, sent, folderQueue };
}

test('Real Chrome E2E: flagship composer-docked .cmp-add-sheet layout, keyboard nav, inline MCP 1-click toggle, Ctrl+U, and Dark mode', browserOpts, async (t) => {
  const f = await createE2EFixture(t);
  const addBtn = f.page.locator('.th-composer [data-cmp="add"]');
  const input = f.page.locator('.th-composer textarea').first();

  await addBtn.click();
  const sheet = f.page.locator('.cmp-add-sheet:not(.is-leaving)');
  await sheet.waitFor();

  // Verify ARIA linkage & docked geometry (same width as .cmp-card, 8px gap above composer tray)
  const geo = await f.page.evaluate(() => {
    const btn = document.querySelector('.th-composer [data-cmp="add"]');
    const sh = document.querySelector('.cmp-add-sheet:not(.is-leaving)');
    const card = document.querySelector('.th-composer .cmp-card');
    const dock = card.closest('.cmp-tray') || card;
    const sr = sh.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    const dr = dock.getBoundingClientRect();
    return {
      expanded: btn.getAttribute('aria-expanded'),
      controls: btn.getAttribute('aria-controls'),
      sheetId: sh.id,
      role: sh.getAttribute('role'),
      widthDiff: Math.abs(sr.width - cr.width),
      gapAbove: dr.top - sr.bottom,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      sections: [...sh.querySelectorAll('.cmp-add-sec-title')].map(el => el.textContent.trim()),
      manageHref: sh.querySelector('[data-add-manage]')?.getAttribute('href'),
    };
  });
  assert.equal(geo.expanded, 'true');
  assert.equal(geo.controls, geo.sheetId);
  assert.equal(geo.role, 'menu');
  assert.ok(geo.widthDiff <= 2, `sheet width should match composer card (diff=${geo.widthDiff})`);
  assert.ok(Math.abs(geo.gapAbove - 8) <= 2, `sheet should dock 8px above composer tray (gap=${geo.gapAbove})`);
  assert.ok(geo.overflowX <= 0, 'no horizontal overflow');
  assert.deepEqual(geo.sections, ['添加', '插件']);
  assert.equal(geo.manageHref, '#/plugins');

  // Keyboard ArrowDown / ArrowUp navigation moves .is-active across rows
  const activeId = () => f.page.locator('.cmp-add-sheet .cmp-add-row.is-active').getAttribute('data-add-id');
  assert.equal(await activeId(), 'upload');
  await f.page.keyboard.press('ArrowDown');
  assert.equal(await activeId(), 'folder');
  await f.page.keyboard.press('ArrowDown');
  assert.equal(await activeId(), 'sketch');
  await f.page.keyboard.press('ArrowUp');
  assert.equal(await activeId(), 'folder');

  // Direct inline 1-click toggle for MCP plugin right inside the open sheet (no second menu)
  const docsRow = sheet.locator('.cmp-add-row[data-slug="fixture_docs"]');
  const docsChip = f.page.locator('.th-composer [data-cmp="un-integration"][data-field="mcpServerNames"][data-name="fixture_docs"]');
  await docsRow.waitFor();
  assert.equal(await docsRow.getAttribute('aria-checked'), 'false');
  await docsRow.click();
  await docsChip.waitFor();
  assert.equal(await docsRow.getAttribute('aria-checked'), 'true');
  // Toggle back off with 1 click
  await docsRow.click();
  await docsChip.waitFor({ state: 'detached' });
  assert.equal(await docsRow.getAttribute('aria-checked'), 'false');

  // Escape closes sheet cleanly and clears aria-expanded
  await f.page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'detached' });
  assert.equal(await addBtn.getAttribute('aria-expanded'), 'false');

  // Ctrl+U shortcut triggers fileInput.click() when focused in composer, and ignores unrelated inputs
  await f.page.evaluate(() => {
    window.__uploadClicks = 0;
    const inp = document.querySelector('.th-composer .cmp-file-input');
    inp.addEventListener('click', (e) => { e.preventDefault(); window.__uploadClicks += 1; });
  });
  await input.focus();
  await f.page.keyboard.press('Control+u');
  assert.equal(await f.page.evaluate(() => window.__uploadClicks), 1, 'Ctrl+U should trigger composer file input click');

  // Unrelated input suppresses Ctrl+U
  await f.page.evaluate(() => {
    const other = document.createElement('input');
    other.id = 'unrelated-test-input';
    document.body.appendChild(other);
    other.focus();
  });
  await f.page.keyboard.press('Control+u');
  assert.equal(await f.page.evaluate(() => window.__uploadClicks), 1, 'Ctrl+U inside unrelated input must not trigger composer upload');

  // Dark theme check: sheet renders cleanly with zero horizontal overflow
  await f.page.evaluate(() => {
    document.getElementById('unrelated-test-input')?.remove();
    document.documentElement.dataset.theme = 'dark';
  });
  await addBtn.click();
  await sheet.waitFor();
  assert.ok(await f.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await f.page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'detached' });

  assert.deepEqual(f.errors, []);
});

test('Real Chrome E2E: universal multi-format uploads, 4MB image guard, local folder chip, and outgoing prompt folder context', browserOpts, async (t) => {
  const f = await createE2EFixture(t);
  const fileInput = f.page.locator('.th-composer .cmp-file-input');
  const input = f.page.locator('.th-composer textarea').first();

  // Verify no restrictive accept attribute on DOM file input
  assert.equal(await fileInput.getAttribute('accept'), null);

  // Upload mixed universal formats including a 5MB PDF and a vision PNG
  const fiveMbPdf = Buffer.alloc(5 * 1024 * 1024, 0x25);
  await fileInput.setInputFiles([
    { name: 'annual-report.pdf', mimeType: 'application/pdf', buffer: fiveMbPdf },
    { name: 'contract.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('PK\x03\x04docx') },
    { name: 'metrics.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from('PK\x03\x04xlsx') },
    { name: 'demo.mp4', mimeType: 'video/mp4', buffer: Buffer.from('\x00\x00\x00\x18ftypmp42') },
    { name: 'archive.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\x03\x04zip') },
    { name: 'preview.png', mimeType: 'image/png', buffer: TINY_PNG },
  ]);

  // All 6 uploads succeed serially with zero error banner
  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file:not(.is-folder)').length === 6, { timeout: 10000 });
  const deadline = Date.now() + 10000;
  while (f.uploads.length < 6 && Date.now() < deadline) await new Promise(r => setTimeout(r, 40));
  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file .spinner, .th-composer .cmp-file.is-uploading').length === 0, { timeout: 10000 });
  assert.equal(f.uploads.length, 6);
  assert.equal(await f.page.locator('.th-composer .cmp-error').isHidden(), true);

  // Verify format-aware badges and PNG thumbnail preview
  const chips = await f.page.evaluate(() => [...document.querySelectorAll('.th-composer .cmp-file')].map(el => ({
    isImage: el.classList.contains('is-image'),
    badge: el.querySelector('.cmp-file-badge')?.textContent?.trim() || null,
    badgeClass: el.querySelector('.cmp-file-badge')?.className || null,
    name: el.querySelector('.cmp-file-name')?.textContent?.trim() || null,
  })));
  assert.ok(chips.some(c => c.badge === 'PDF' && c.badgeClass.includes('is-tone-pdf')));
  assert.ok(chips.some(c => c.badge === 'DOC' && c.badgeClass.includes('is-tone-doc')));
  assert.ok(chips.some(c => c.badge === 'XLS' && c.badgeClass.includes('is-tone-xls')));
  assert.ok(chips.some(c => c.badge === 'VIDEO' && c.badgeClass.includes('is-tone-media')));
  assert.ok(chips.some(c => c.badge === 'ZIP' && c.badgeClass.includes('is-tone-zip')));
  assert.ok(chips.some(c => c.isImage && c.name === 'preview.png'));

  // Oversized (>4MB) vision PNG is still blocked by the strict 4MB image guard
  await fileInput.setInputFiles({
    name: 'huge.png',
    mimeType: 'image/png',
    buffer: Buffer.alloc(4.2 * 1024 * 1024, 0x89),
  });
  await f.page.locator('.th-composer .cmp-error').filter({ hasText: /超过 4 MB 图片上限/ }).waitFor();
  assert.equal(f.uploads.length, 6, 'oversized PNG must not be uploaded');

  // Attach local folder via '+' sheet -> 添加本地文件夹 (M.browseFolder -> /api/system/browse-folder)
  await input.fill('请汇总这些资料');
  await f.page.locator('.th-composer [data-cmp="add"]').click();
  await f.page.locator('.cmp-add-sheet .cmp-add-row[data-add-id="folder"]').click();
  const folderChip = f.page.locator('.th-composer .cmp-file.is-folder');
  await folderChip.waitFor();
  assert.equal(await folderChip.locator('.cmp-file-name').innerText(), 'Q4-Reports');
  assert.match(await folderChip.getAttribute('title'), /D:\\Datasets\\Q4-Reports/);
  // Raw draft input must remain clean (not mutated with folder tags)
  assert.equal(await input.inputValue(), '请汇总这些资料');

  // Duplicate folder selection is deduplicated cleanly
  f.folderQueue.push('D:\\Datasets\\Q4-Reports', 'D:\\Specs\\Design');
  await f.page.locator('.th-composer [data-cmp="add"]').click();
  await f.page.locator('.cmp-add-sheet .cmp-add-row[data-add-id="folder"]').click();
  assert.equal(await folderChip.count(), 1);

  // Add second folder and remove it cleanly via remove button
  await f.page.locator('.th-composer [data-cmp="add"]').click();
  await f.page.locator('.cmp-add-sheet .cmp-add-row[data-add-id="folder"]').click();
  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file.is-folder').length === 2);
  await f.page.locator('.th-composer .cmp-file.is-folder [data-cmp="un-folder"]').nth(1).click();
  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file.is-folder').length === 1);

  // Send message and verify outgoing payload prepends [附带本地文件夹：<path>] and includes all 6 universal attachments
  await Promise.all([
    f.page.waitForResponse(r => r.url().endsWith('/api/sessions/s1/tasks') && r.request().method() === 'POST'),
    f.page.locator('.th-composer [data-cmp="send"]').click(),
  ]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text, '[附带本地文件夹：D:\\Datasets\\Q4-Reports]\n\n请汇总这些资料');
  assert.deepEqual(f.sent[0].attachments, f.uploads.map(u => u.id));
  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file').length === 0);
  assert.deepEqual(f.errors, []);
});

test('Large MP4 selection, drop and paste keep the File body, retry one upload ID and preview only after acknowledgement', browserOpts, async (t) => {
  const { page, sent, errors } = await createE2EFixture(t);
  await page.evaluate(() => {
    const state = window.largeUploads = { calls: [], previews: [], reads: [] };
    const original = window.fetch;
    window.fetch = async (url, init) => {
      if (!String(url).endsWith('/attachments') || init?.method !== 'POST') return original(url, init);
      const h = new Headers(init.headers);
      const size = init.body.size, name = decodeURIComponent(h.get('X-MH-File-Name')), mime = decodeURIComponent(h.get('X-MH-File-Type'));
      state.calls.push({ url, body: init.body instanceof File, name, mime, size, id: h.get('X-MH-Upload-Id'), type: h.get('Content-Type') });
      if (state.calls.length === 1) {
        await new Promise(resolve => { window.retryLarge = resolve; });
        return Response.json({ error: 'retry' }, { status: 503 });
      }
      const id = 'a_' + state.calls.length.toString(16).padStart(16, '0');
      return Response.json({ id, sessionId: 's1', name, mime, bytes: size, kind: 'file', preview: '/api/files/' + id });
    };
    MH.panel.openAttachmentVideo = (meta, options) => { state.previews.push({ meta, options }); return true; };
    const unexpected = () => { state.reads.push('buffered'); throw Error('unexpected buffered read'); };
    File.prototype.arrayBuffer = FileReader.prototype.readAsArrayBuffer = FileReader.prototype.readAsDataURL = unexpected;
    window.mhDesktop = { readDroppedFile: unexpected };
    const blob = new Blob([new Uint8Array(25 * 1024 * 1024 + 1)]);
    const transfer = name => {
      const dt = new DataTransfer();
      dt.items.add(new File([blob], name, { type: 'video/mp4' }));
      return dt;
    };
    const input = document.querySelector('.th-composer .cmp-file-input');
    input.files = transfer('视频 #1%.mp4').files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    const textarea = document.querySelector('.th-composer textarea');
    textarea.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer('拖入.mp4') }));
    textarea.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer('粘贴.mp4') }));
  });
  const preview = page.locator('.th-composer [data-cmp="preview-video"]');
  await page.waitForFunction(() => window.largeUploads.calls.length === 1);
  assert.equal(await preview.count(), 0);
  await page.evaluate(() => window.retryLarge());
  await preview.nth(2).waitFor();
  await preview.first().click();
  const state = await page.evaluate(() => window.largeUploads);
  assert.deepEqual(state.reads, []);
  assert.deepEqual(state.calls.map(c => c.name), ['视频 #1%.mp4', '视频 #1%.mp4', '拖入.mp4', '粘贴.mp4']);
  assert.ok(state.calls.every(c => c.body && c.id && c.url === '/api/sessions/s1/attachments' &&
    c.mime === 'video/mp4' && c.type === 'application/octet-stream' && c.size === 25 * 1024 * 1024 + 1));
  assert.equal(state.calls[0].id, state.calls[1].id);
  assert.equal(new Set(state.calls.map(c => c.id)).size, 3);
  assert.deepEqual(state.previews, [{
    meta: { id: 'a_0000000000000002', preview: '/api/files/a_0000000000000002', name: '视频 #1%.mp4', kind: 'file', mime: 'video/mp4', bytes: 25 * 1024 * 1024 + 1 },
    options: { panelSessionId: 's1' },
  }]);
  await page.locator('.th-composer [data-cmp="unfile"]').first().click();
  assert.equal(await preview.count(), 2);
  assert.equal(await page.evaluate(() => window.largeUploads.previews.length), 1);
  await page.locator('.th-composer textarea').first().fill('查看这两段视频');
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/sessions/s1/tasks') && r.request().method() === 'POST'),
    page.locator('.th-composer [data-cmp="send"]').click(),
  ]);
  assert.deepEqual(sent[0].attachments, ['a_0000000000000003', 'a_0000000000000004']);
  assert.deepEqual(errors, []);
});

test('Large-file quota is checked before reading, including a delayed drop recovered via entry.file()', browserOpts, async t => {
  const { page, errors } = await createE2EFixture(t, '/#/home');
  await page.evaluate(() => {
    const max = 512 * 1024 * 1024;
    window.unexpectedReads = [];
    const synthetic = (name, size) => {
      const file = new File([], name, { type: 'video/mp4' });
      Object.defineProperty(file, 'size', { value: size });
      if (size) file.arrayBuffer = () => { window.unexpectedReads.push(name); throw Error('unexpected read'); };
      return file;
    };
    window.mhDesktop = { readDroppedFile: async file => {
      if (file.size) window.unexpectedReads.push('IPC ' + file.name);
      return { ok: false, kind: 'too-large', size: max };
    } };
    window.dropFixture = (name, size, delayed) => {
      const file = synthetic(name, delayed ? 0 : size);
      const entry = delayed ? { isFile: true, file: done => done(synthetic(name, size)) } : null;
      const item = { kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => entry };
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { files: [file], items: [item], types: ['Files'], getData: () => '' } });
      document.querySelector('.home-composer textarea').dispatchEvent(event);
    };
    window.dropFixture('over.mp4', max + 1);
  });
  const banner = page.locator('.home-composer .cmp-error');
  await banner.filter({ hasText: '超过 512 MB' }).waitFor();
  assert.equal(await page.locator('.home-composer .cmp-file').count(), 0);
  await page.evaluate(() => window.dropFixture('late.mp4', 512 * 1024 * 1024, true));
  await page.locator('.home-composer .cmp-file-size').filter({ hasText: '512.0 MB' }).waitFor();
  await page.evaluate(() => {
    window.dropFixture('full.mp4', 512 * 1024 * 1024);
    const extra = new File(['x'], 'extra.mp4', { type: 'video/mp4' });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { items: [{ kind: 'file', getAsFile: () => extra }], getData: () => '' } });
    document.querySelector('.home-composer textarea').dispatchEvent(event);
  });
  await banner.filter({ hasText: '附件合计不能超过 1024 MB' }).waitFor();
  assert.equal(await page.locator('.home-composer .cmp-file').count(), 2);
  assert.deepEqual(await page.evaluate(() => window.unexpectedReads), []);
  assert.deepEqual(errors, []);
});

test('Real Chrome E2E: Whiteboard Sketch Mode (openSketch) launches from + sheet, toggles 白板/黑板, draws, and attaches 草图-*.png', browserOpts, async (t) => {
  const f = await createE2EFixture(t);

  await f.page.locator('.th-composer [data-cmp="add"]').click();
  await f.page.locator('.cmp-add-sheet .cmp-add-row[data-add-id="sketch"]').click();

  await f.page.locator('.imga-overlay .imga-canvas-draw').waitFor({ timeout: 5000 });
  const initialCanvas = await f.page.evaluate(() => {
    const base = document.querySelector('.imga-canvas-base');
    const px = base.getContext('2d').getImageData(10, 10, 1, 1).data;
    return {
      width: base.width,
      height: base.height,
      rgb: [px[0], px[1], px[2]],
      title: document.querySelector('.imga-filename')?.textContent?.trim(),
      toggleText: document.querySelector('[data-imga="toggle-board"]')?.textContent?.trim(),
    };
  });
  assert.equal(initialCanvas.width, 1280);
  assert.equal(initialCanvas.height, 800);
  assert.deepEqual(initialCanvas.rgb, [255, 255, 255], 'default whiteboard background is crisp white');
  assert.equal(initialCanvas.title, '白板绘图');
  assert.match(initialCanvas.toggleText, /切换黑板/);

  // Toggle to blackboard -> dark background & auto-switch ink to white
  await f.page.locator('[data-imga="toggle-board"]').click();
  const readBoardState = () => f.page.evaluate(() => {
    const base = document.querySelector('.imga-canvas-base');
    const px = base.getContext('2d').getImageData(10, 10, 1, 1).data;
    return {
      rgb: [px[0], px[1], px[2]],
      toggleText: document.querySelector('[data-imga="toggle-board"]')?.textContent?.trim(),
      activeColor: document.querySelector('[data-imga-color].is-on')?.dataset.imgaColor,
    };
  });
  const darkCanvas = await readBoardState();
  assert.ok(darkCanvas.rgb[0] < 40 && darkCanvas.rgb[1] < 40 && darkCanvas.rgb[2] < 45, 'blackboard background turns dark');
  assert.match(darkCanvas.toggleText, /切换白板/);
  assert.equal(darkCanvas.activeColor, '#ffffff', 'ink auto-switches from dark ink to white on blackboard');

  // Regression (#140 bug #2): Undo after toggle-board restores white canvas, button label, ink color, and origCanvas
  await f.page.locator('[data-imga="undo"]').click();
  const undoneCanvas = await readBoardState();
  assert.deepEqual(undoneCanvas.rgb, [255, 255, 255], 'undo restores crisp white canvas');
  assert.match(undoneCanvas.toggleText, /切换黑板/, 'undo restores toggle button label to 切换黑板');
  assert.equal(undoneCanvas.activeColor, '#18181b', 'undo restores dark ink swatch on whiteboard');

  // Draw a stroke and click 清空 (reset): origCanvas must remain white (NOT turn black!)
  const box = await f.page.locator('.imga-canvas-draw').boundingBox();
  await f.page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await f.page.mouse.down();
  await f.page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.45);
  await f.page.mouse.up();
  await f.page.locator('[data-imga="reset"]').click();
  const resetWhite = await readBoardState();
  assert.deepEqual(resetWhite.rgb, [255, 255, 255], 'reset after undoing toggle-board keeps whiteboard white');
  assert.match(resetWhite.toggleText, /切换黑板/);

  // Toggle dark -> Undo -> Redo restores blackboard, button label, and white ink cleanly
  await f.page.locator('[data-imga="toggle-board"]').click();
  await f.page.locator('[data-imga="undo"]').click();
  await f.page.locator('[data-imga="redo"]').click();
  const redoneDark = await readBoardState();
  assert.ok(redoneDark.rgb[0] < 40 && redoneDark.rgb[1] < 40 && redoneDark.rgb[2] < 45, 'redo restores blackboard');
  assert.match(redoneDark.toggleText, /切换白板/, 'redo restores toggle button label to 切换白板');
  assert.equal(redoneDark.activeColor, '#ffffff', 'redo restores white ink swatch');

  // Draw a freehand stroke on the sketch canvas
  await f.page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await f.page.mouse.down();
  await f.page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.55);
  await f.page.mouse.up();
  assert.match(await f.page.locator('[data-imga-stat]').innerText(), /1 笔绘制/);

  // Save sketch back to composer -> attaches 草图-YYYYMMDD-HHmmss.png image chip
  await f.page.locator('[data-imga="save"]').click();
  await f.page.locator('.imga-overlay').waitFor({ state: 'detached', timeout: 5000 });
  await f.page.locator('.th-composer .cmp-file.is-image').waitFor({ timeout: 5000 });
  const deadline = Date.now() + 10000;
  while (f.uploads.length < 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 40));
  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file.is-uploading').length === 0, { timeout: 10000 });

  assert.equal(f.uploads.length, 1);
  assert.match(f.uploads[0].name, /^草图-\d{8}-\d{6}\.png$/);
  assert.equal(f.uploads[0].mime, 'image/png');
  assert.deepEqual(f.errors, []);
});

test('Real Chrome E2E (#140 bug #1): sending a local folder from #/home does not leave a ghost folder on subsequent #/home tasks', browserOpts, async (t) => {
  const f = await createE2EFixture(t, '/#/home');
  f.folderQueue.length = 0;
  f.folderQueue.push('D:\\Datasets\\Invoices2026');

  const homeInput = f.page.locator('.home-composer textarea').first();
  await f.page.locator('.home-composer [data-cmp="add"]').click();
  await f.page.locator('.cmp-add-sheet .cmp-add-row[data-add-id="folder"]').click();
  await f.page.locator('.home-composer .cmp-file.is-folder').waitFor();
  assert.equal(await f.page.locator('.home-composer .cmp-file.is-folder .cmp-file-name').innerText(), 'Invoices2026');

  await homeInput.fill('处理发票');
  await Promise.all([
    f.page.waitForResponse(r => /\/api\/sessions\/[^/]+\/tasks$/.test(r.url()) && r.request().method() === 'POST'),
    f.page.locator('.home-composer [data-cmp="send"]').click(),
  ]);
  // Sending from #/home navigates to #/task/<newId>
  await f.page.locator('.th-composer textarea').first().waitFor({ timeout: 10000 });
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text, '[附带本地文件夹：D:\\Datasets\\Invoices2026]\n\n处理发票');

  // Return to #/home (新任务) -> NO ghost folder chip may reappear!
  await f.page.evaluate(() => MH.go('#/home'));
  await f.page.locator('.home-composer textarea').first().waitFor({ timeout: 10000 });
  assert.equal(await f.page.locator('.home-composer .cmp-file.is-folder').count(), 0, 'sent local folder must not ghost-reappear on #/home');

  // Send a second unrelated task from #/home -> must NOT prepend the previously sent folder
  await f.page.locator('.home-composer textarea').first().fill('新的无关任务');
  await Promise.all([
    f.page.waitForResponse(r => /\/api\/sessions\/[^/]+\/tasks$/.test(r.url()) && r.request().method() === 'POST'),
    f.page.locator('.home-composer [data-cmp="send"]').click(),
  ]);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].text, '新的无关任务');
  assert.deepEqual(f.errors, []);
});

test('Real Chrome E2E (#142): open .cmp-add-sheet live-refreshes when delayed capability-catalog finishes preparing', browserOpts, async (t) => {
  let releaseCatalog;
  const catalogGate = new Promise(resolve => { releaseCatalog = resolve; });
  const f = await createE2EFixture(t, '/#/task/s1', {
    catalogGate,
    mcpList: [{ name: 'mh_browser', source: 'mh' }, { name: 'fixture_delayed_mcp', source: 'user' }],
  });

  // Open '+' sheet while capability-catalog is still pending -> shows loading indicator
  await f.page.locator('.th-composer [data-cmp="add"]').click();
  const sheet = f.page.locator('.cmp-add-sheet:not(.is-leaving)');
  await sheet.waitFor();
  await sheet.locator('.cmp-add-loading').waitFor();
  assert.equal(await sheet.locator('.cmp-add-row[data-slug="fixture_delayed_mcp"]').count(), 0);

  // Release delayed catalog WITHOUT closing/reopening sheet -> loading clears & MCP row appears live!
  releaseCatalog();
  await sheet.locator('.cmp-add-row[data-slug="fixture_delayed_mcp"]').waitFor({ timeout: 5000 });
  await sheet.locator('.cmp-add-loading').waitFor({ state: 'detached', timeout: 5000 });
  assert.deepEqual(f.errors, []);
});

test('Unit (#147): non-vision image formats (.gif/.bmp/.svg/.avif/.ico/.tif) never misclassify as vision image across helpers & recall', () => {
  const composerSrc = fs.readFileSync(path.join(web, 'js', 'composer.js'), 'utf8');
  const env = { window: { MH: { model: {}, esc: String, on: () => () => {} } } };
  vm.createContext(env);
  vm.runInContext(
    composerSrc.replace(/\}\)\(\);\s*$/, 'window.h = { attKind, fileKind, normalizedAttachmentKind, isImageAttachment, recalledDraftState, readRecalledDraft }; })();'),
    env
  );
  const { attKind, fileKind, normalizedAttachmentKind, isImageAttachment, recalledDraftState, readRecalledDraft } = env.window.h;

  for (const [name, mime] of [
    ['anim.gif', 'image/gif'],
    ['photo.bmp', 'image/bmp'],
    ['logo.svg', 'image/svg+xml'],
    ['hero.avif', 'image/avif'],
    ['favicon.ico', 'image/x-icon'],
    ['scan.tif', 'image/tiff'],
  ]) {
    assert.notEqual(attKind({ name, type: mime }), 'image', `attKind(${name}) must not be vision image`);
    assert.notEqual(fileKind({ name, type: mime }), 'image', `fileKind(${name}) must not be vision image`);
    assert.equal(isImageAttachment({ name, mime, kind: 'file' }), false, `explicit kind=file for ${name} is not vision image`);
    assert.equal(isImageAttachment({ name, mime }), false, `omitted kind for ${name} is not vision image`);
    assert.equal(normalizedAttachmentKind({ name, mime, kind: 'file' }), 'file', `backend kind=file preserved for ${name}`);
    assert.notEqual(normalizedAttachmentKind({ name, mime }), 'image', `omitted kind for ${name} must not infer vision image`);
  }

  // Explicit backend kind='file' or 'text' short-circuits even if filename ends in .png
  assert.equal(isImageAttachment({ name: 'corrupt.png', mime: 'image/png', kind: 'file' }), false);
  assert.equal(isImageAttachment({ name: 'diagram.webp', mime: 'image/webp', kind: 'text' }), false);
  // True vision images stay 'image'
  assert.equal(isImageAttachment({ name: 'shot.png', mime: 'image/png', kind: 'image' }), true);
  assert.equal(isImageAttachment({ name: 'shot.jpg' }), true);
  assert.equal(fileKind({ name: 'shot.webp', type: 'image/webp' }), 'image');

  // Queue recall preserves backend kind='file' for image/gif & image/svg+xml
  const recalled = readRecalledDraft({
    task: {
      id: 't1', sessionId: 's1', status: 'cancelled',
      input: { text: '检查', attachments: ['a_0000000000000011', 'a_0000000000000012'], references: [] },
    },
    draft: {
      sessionId: 's1', text: '检查', references: [], skillNames: [], mcpServerNames: [],
      attachments: [
        { id: 'a_0000000000000011', sessionId: 's1', name: 'anim.gif', mime: 'image/gif', kind: 'file', bytes: 200 },
        { id: 'a_0000000000000012', sessionId: 's1', name: 'logo.svg', mime: 'image/svg+xml', kind: 'file', bytes: 180 },
      ],
    },
  }, 't1', 's1', 's1');
  const next = recalledDraftState({ text: '', files: [], refs: [] }, recalled);
  assert.deepEqual(next.files.map(f => ({ name: f.name, kind: f.kind })), [
    { name: 'anim.gif', kind: 'file' },
    { name: 'logo.svg', kind: 'file' },
  ]);
  assert.equal(next.files.some(isImageAttachment), false);
});

test('Real Chrome E2E (#147): .gif & .svg survive upload, retry, thread-switch restore, queue recall, and send on a non-vision model', browserOpts, async (t) => {
  const project = 'D:/Synthetic/Workspace';
  const gifMeta = { id: 'a_00000000000000a1', sessionId: 's2', name: 'restored.gif', mime: 'image/gif', kind: 'file', bytes: 64 };
  const svgMeta = { id: 'a_00000000000000a2', sessionId: 's2', name: 'restored.svg', mime: 'image/svg+xml', kind: 'file', bytes: 96 };
  const f = await createE2EFixture(t, '/#/task/s1', {
    imageSupported: false,
    failFirstUpload: ['anim.gif'],
    extraSessions: {
      s2: { id: 's2', project, title: '切换恢复测试', engine: 'codex', executionMode: 'project', rev: 1, messages: [], draft: '恢复草稿', draftAttachments: [gifMeta, svgMeta] },
      s3: { id: 's3', project, title: '撤回恢复测试', engine: 'codex', executionMode: 'project', rev: 1, messages: [] },
    },
  });

  // (a) Upload + failed-upload retry on a non-vision model (image: false)
  const fileInput = f.page.locator('.th-composer .cmp-file-input');
  await fileInput.setInputFiles([
    { name: 'anim.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a\x01\x00\x01\x00') },
    { name: 'logo.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') },
  ]);

  // First anim.gif upload fails with 400 -> retry button appears on file chip (NOT vision thumbnail)
  await f.page.locator('.th-composer [data-cmp="retry-file"]').waitFor({ timeout: 5000 });
  assert.equal(await f.page.locator('.th-composer .cmp-file.is-image').count(), 0);
  await f.page.locator('.th-composer [data-cmp="retry-file"]').click();
  const waitUploads = async (n) => {
    const deadline = Date.now() + 10000;
    while (f.uploads.length < n && Date.now() < deadline) await new Promise(r => setTimeout(r, 40));
  };
  await waitUploads(2);
  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file .spinner').length === 0, { timeout: 10000 });

  // Both render cleanly as IMG file chips with ZERO vision thumbnail and ZERO imageProblem error state
  const s1State = await f.page.evaluate(() => ({
    imageCount: document.querySelectorAll('.th-composer .cmp-file.is-image').length,
    errCount: document.querySelectorAll('.th-composer .cmp-file.is-err').length,
    badges: [...document.querySelectorAll('.th-composer .cmp-file-badge.is-tone-img')].map(el => el.textContent.trim()),
  }));
  assert.equal(s1State.imageCount, 0);
  assert.equal(s1State.errCount, 0);
  assert.deepEqual(s1State.badges, ['IMG', 'IMG']);

  // (b) Thread / window switch restore via draftAttachments (s2)
  await f.page.evaluate(() => MH.go('#/task/s2'));
  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file').length === 2, { timeout: 10000 });
  const s2State = await f.page.evaluate(() => ({
    imageCount: document.querySelectorAll('.th-composer .cmp-file.is-image').length,
    errCount: document.querySelectorAll('.th-composer .cmp-file.is-err').length,
    badges: [...document.querySelectorAll('.th-composer .cmp-file-badge.is-tone-img')].map(el => el.textContent.trim()),
    names: [...document.querySelectorAll('.th-composer .cmp-file-name')].map(el => el.textContent.trim()),
  }));
  assert.equal(s2State.imageCount, 0, 'restored .gif/.svg must not render as vision image thumbnail');
  assert.equal(s2State.errCount, 0, 'restored .gif/.svg must not trigger imageProblem on non-vision model');
  assert.deepEqual(s2State.badges, ['IMG', 'IMG']);
  assert.deepEqual(s2State.names, ['restored.gif', 'restored.svg']);

  // (c) Queue recall restore on fresh thread (s3) + (d) Send on non-vision (image: false) model succeeds!
  await f.page.evaluate(() => MH.go('#/task/s3'));
  await f.page.waitForFunction(() => location.hash === '#/task/s3', { timeout: 10000 });
  await f.page.evaluate(() => {
    MH.emit('compose:queued-recalled', {
      sessionId: 's3',
      taskId: 'recall_t1',
      draft: {
        sessionId: 's3',
        text: '分析撤回的非视觉附件',
        references: [],
        skillNames: [],
        mcpServerNames: [],
        attachments: [
          { id: 'a_00000000000000b1', sessionId: 's3', name: 'recalled.gif', mime: 'image/gif', kind: 'file', bytes: 120 },
          { id: 'a_00000000000000b2', sessionId: 's3', name: 'recalled.svg', mime: 'image/svg+xml', kind: 'file', bytes: 140 },
        ],
      },
    });
  });
  await f.page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file').length === 2, { timeout: 10000 });
  const s3State = await f.page.evaluate(() => ({
    imageCount: document.querySelectorAll('.th-composer .cmp-file.is-image').length,
    errCount: document.querySelectorAll('.th-composer .cmp-file.is-err').length,
    badges: [...document.querySelectorAll('.th-composer .cmp-file-badge.is-tone-img')].map(el => el.textContent.trim()),
  }));
  assert.equal(s3State.imageCount, 0, 'recalled .gif/.svg must not render as vision image');
  assert.equal(s3State.errCount, 0, 'recalled .gif/.svg must not flag imageProblem');
  assert.deepEqual(s3State.badges, ['IMG', 'IMG']);

  // Send on non-vision model (capabilities.image === false) -> MUST succeed without imageProblem block!
  await Promise.all([
    f.page.waitForResponse(r => r.url().endsWith('/api/sessions/s3/tasks') && r.request().method() === 'POST'),
    f.page.locator('.th-composer [data-cmp="send"]').click(),
  ]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].sessionId, 's3');
  assert.equal(f.sent[0].text, '分析撤回的非视觉附件');
  assert.deepEqual(f.sent[0].attachments, ['a_00000000000000b1', 'a_00000000000000b2']);
  assert.deepEqual(f.errors, []);
});

test('Real-backend + Real Chrome E2E (#152): mixed GIF/HEIC/GBK-CSV/PDF upload, thread switch, queue recall, non-vision send, and 8-image / 12-total limits', browserOpts, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-mixed-e2e-'));
  const project = path.join(home, 'project');
  fs.mkdirSync(project);

  const grokCalls = [];
  let serial = 0;
  let releaseBusyTurn = null;
  let holdNextGrokTurn = false;
  let busyTurnStartedResolve = null;
  const busyTurnStarted = new Promise(resolve => { busyTurnStartedResolve = resolve; });

  const makeGrokAdapter = () => ({
    async start() {},
    async initialize() { return this.initializeResult; },
    async close() { if (releaseBusyTurn) { const fn = releaseBusyTurn; releaseBusyTurn = null; fn(); } return { cleanupVerified: true, processExitConfirmed: true }; },
    agentCapabilities() { return { promptCapabilities: { image: false, embeddedContext: true } }; },
    initializeResult: { agentCapabilities: { promptCapabilities: { image: false, embeddedContext: true } } },
    async sessionNew() { return { sessionId: 'grok-sess-' + (++serial) }; },
    async sessionLoad(p) { return { sessionId: p.sessionId || 'grok-sess-' + (++serial) }; },
    pickAuthMethod() { return null; },
    async setEffort() {},
    async sessionCancel() { if (releaseBusyTurn) { const fn = releaseBusyTurn; releaseBusyTurn = null; fn(); } },
    async sessionPrompt(p) {
      grokCalls.push(p);
      if (holdNextGrokTurn) {
        holdNextGrokTurn = false;
        if (busyTurnStartedResolve) busyTurnStartedResolve();
        await new Promise(resolve => { releaseBusyTurn = resolve; });
      }
      return { status: 'completed', stopReason: 'end_turn', text: 'grok ok' };
    },
  });
  const makeCodexAdapter = () => ({
    async start() {},
    async initialize() {},
    async close() { return { cleanupVerified: true, processExitConfirmed: true }; },
    async threadStart() { return { thread: { id: 'codex-thread-' + (++serial) } }; },
    async runTurn() { return { status: 'completed', completed: { status: 'completed' }, text: 'codex ok', turnId: 'turn-' + serial }; },
  });

  const scanner = {
    peek: () => [],
    status: () => ({ scanning: false }),
    subscribe: () => () => {},
    scan: async () => [],
    scanHarnessesAsync: async () => [],
    commandFor: () => null,
    close: async () => {},
  };
  const relay = createRelay({
    dataDir: path.join(home, 'data'),
    libraryHome: home,
    harnessScanner: scanner,
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    modelSourceVault: createMemoryVault(),
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [], antigravity: [] } },
    resolveEngines: () => [
      { id: 'grok', name: 'Grok', enabled: true, found: true, available: true, protocol: 'acp', capabilities: { image: false, mcp: true, executionModes: ['project'] } },
      { id: 'codex', name: 'Codex', enabled: true, found: true, available: true, protocol: 'codex', capabilities: { image: true, mcp: true, executionModes: ['project'] } },
    ],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    git: { run: async () => ({ ok: false }) },
    createGrok: makeGrokAdapter,
    createCodex: makeCodexAdapter,
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  const server = createAppServer({ relay, publicDir: web, port: 0 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;

  const browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(async () => {
    if (releaseBusyTurn) releaseBusyTurn();
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await relay.close();
    assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()));
    assert.match(path.basename(home), /^mh-mixed-e2e-/);
    fs.rmSync(home, { recursive: true, force: true });
  });

  const s1 = relay.createSession({ project, engine: 'grok', title: '非视觉混合附件会话' });
  const s2 = relay.createSession({ project, engine: 'codex', title: '图片上限验证会话' });

  const page = await browser.newPage({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    viewport: { width: 1440, height: 900 },
  });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(15000);

  // Real binary payloads: GIF, HEIC, non-UTF-8 GBK CSV ("姓名,部门\n"), PDF
  const gifBuf = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary');
  const heicBuf = Buffer.from('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic', 'binary');
  const gbkCsvBuf = Buffer.concat([Buffer.from([0xD0, 0xD5, 0xC3, 0xFB, 0x2C, 0xB2, 0xBF, 0xC3, 0xC5, 0x0A]), Buffer.from('A,1\n')]);
  const pdfBuf = Buffer.from('%PDF-1.7\n%mixed-e2e\n%%EOF');

  await page.goto(origin + '/#/task/' + s1.id, { waitUntil: 'domcontentloaded' });
  await page.locator('.th-composer textarea').first().waitFor();

  // (a) Mixed upload via real .cmp-file-input -> real POST /api/sessions/:id/attachments
  const fileInput = page.locator('.th-composer .cmp-file-input');
  await fileInput.setInputFiles([
    { name: 'anim.gif', mimeType: 'image/gif', buffer: gifBuf },
    { name: 'photo.heic', mimeType: 'image/heic', buffer: heicBuf },
    { name: '员工名单.csv', mimeType: 'text/csv', buffer: gbkCsvBuf },
    { name: '发票.pdf', mimeType: 'application/pdf', buffer: pdfBuf },
  ]);
  await page.waitForFunction(() => {
    const chips = document.querySelectorAll('.th-composer .cmp-file:not(.is-folder)');
    const spins = document.querySelectorAll('.th-composer .cmp-file .spinner, .th-composer .cmp-file.is-uploading');
    return chips.length === 4 && spins.length === 0;
  }, { timeout: 15000 });

  // Verify real backend stored ALL 4 (including GBK CSV!) as kind: 'file'
  const liveS1 = relay.store.state.sessions[s1.id];
  assert.equal(liveS1.draftAttachments.length, 4);
  assert.deepEqual(liveS1.draftAttachments.map(a => a.kind), ['file', 'file', 'file', 'file']);

  // (b) Open .cmp-add-sheet cleanly and verify all 4 non-vision file chips render with 0 thumbnails & 0 errors
  await page.locator('.th-composer [data-cmp="add"]').click();
  await page.locator('.cmp-add-sheet:not(.is-leaving)').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.cmp-add-sheet').waitFor({ state: 'detached' });

  const inspectChips = () => page.evaluate(() => ({
    total: document.querySelectorAll('.th-composer .cmp-file:not(.is-folder)').length,
    images: document.querySelectorAll('.th-composer .cmp-file.is-image').length,
    errs: document.querySelectorAll('.th-composer .cmp-file.is-err').length,
    badges: [...document.querySelectorAll('.th-composer .cmp-file-badge')].map(el => el.textContent.trim()).sort(),
    names: [...document.querySelectorAll('.th-composer .cmp-file-name')].map(el => el.textContent.trim()).sort(),
  }));
  const afterUpload = await inspectChips();
  assert.equal(afterUpload.total, 4);
  assert.equal(afterUpload.images, 0);
  assert.equal(afterUpload.errs, 0);
  assert.deepEqual(afterUpload.badges, ['CSV', 'IMG', 'IMG', 'PDF']);

  // (c) Switch away to s2 and switch back to s1 -> draftAttachments restore keeps all 4 as kind='file'
  await page.evaluate(id => MH.go('#/task/' + id), s2.id);
  await page.waitForFunction(id => location.hash === '#/task/' + id, s2.id);
  await page.evaluate(id => MH.go('#/task/' + id), s1.id);
  await page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file:not(.is-folder)').length === 4);
  const afterSwitch = await inspectChips();
  assert.equal(afterSwitch.images, 0);
  assert.equal(afterSwitch.errs, 0);
  assert.deepEqual(afterSwitch.badges, ['CSV', 'IMG', 'IMG', 'PDF']);

  // (d) Hold a live turn on s1 (non-vision grok becomes actively busy), submit -> queued -> recall -> resend!
  holdNextGrokTurn = true;
  const busyRes = await fetch(origin + '/api/sessions/' + s1.id + '/tasks', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '占位运行中任务' }),
  });
  assert.equal(busyRes.status, 202);
  await busyTurnStarted;
  // Wait for SSE to reflect busy session state in browser
  await page.waitForFunction(id => !!MH.model.session(id)?.busy, s1.id);

  await page.locator('.th-composer textarea').first().fill('核对混合附件');
  const [queuedRes] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/sessions/' + s1.id + '/tasks') && r.request().method() === 'POST'),
    page.locator('.th-composer [data-cmp="send"]').click(),
  ]);
  assert.equal(queuedRes.status(), 202);
  const queuedTaskId = (await queuedRes.json()).task.id;
  assert.ok(queuedTaskId);

  // Open queue panel via '+' add sheet -> 待处理消息 -> queue-more -> 撤回到输入框 (real POST /api/tasks/:id/recall)
  const moreBtn = page.locator('.th-composer [data-cmp="queue-more"][data-task="' + queuedTaskId + '"]');
  if (await moreBtn.count() === 0) {
    await page.locator('.th-composer [data-cmp="add"]').click();
    await page.locator('.cmp-add-sheet .cmp-add-row[data-add-id="queue"]').click();
  }
  await moreBtn.waitFor({ timeout: 10000 });
  await moreBtn.click();
  const recallMenuItem = page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: '撤回到输入框' });
  await recallMenuItem.waitFor({ timeout: 5000 });
  await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/tasks/' + queuedTaskId + '/recall') && r.request().method() === 'POST'),
    recallMenuItem.click(),
  ]);

  await page.waitForFunction(() => document.querySelectorAll('.th-composer .cmp-file:not(.is-folder)').length === 4);
  const afterRecall = await inspectChips();
  assert.equal(afterRecall.images, 0, 'recalled GIF/HEIC/GBK-CSV/PDF must stay non-vision chips');
  assert.equal(afterRecall.errs, 0, 'recalled non-vision chips must not trigger imageProblem');
  assert.deepEqual(afterRecall.badges, ['CSV', 'IMG', 'IMG', 'PDF']);

  // Release busy turn so s1 finishes & goes idle, then resend the recalled 4-file draft on non-vision grok!
  releaseBusyTurn();
  releaseBusyTurn = null;
  await page.waitForFunction(id => !MH.model.session(id)?.busy, s1.id);

  const [resendRes] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/sessions/' + s1.id + '/tasks') && r.request().method() === 'POST'),
    page.locator('.th-composer [data-cmp="send"]').click(),
  ]);
  assert.equal(resendRes.status(), 202);
  // Wait for second Grok turn to complete
  const deadline = Date.now() + 10000;
  while (grokCalls.length < 2 && Date.now() < deadline) await new Promise(r => setTimeout(r, 40));
  assert.equal(grokCalls.length, 2);
  const deliveredWire = JSON.stringify(grokCalls[1]);
  assert.equal(deliveredWire.includes('"type":"image"'), false, 'non-vision files must produce 0 image blocks');
  assert.equal(deliveredWire.includes('"localImage"'), false, 'non-vision files must produce 0 localImage parts');
  assert.equal(await page.locator('.th-composer .cmp-error').isHidden(), true);

  // (e) Switch to s2 (Codex): upload 8 native PNGs -> 9th PNG blocked with 一次最多 8 张图片 -> +4 non-vision files succeed (12 total)!
  await page.evaluate(id => MH.go('#/task/' + id), s2.id);
  await page.waitForFunction(id => location.hash === '#/task/' + id, s2.id);
  const s2Input = page.locator('.th-composer .cmp-file-input');

  const eightPngs = Array.from({ length: 8 }, (_, i) => ({
    name: `img-${i + 1}.png`,
    mimeType: 'image/png',
    buffer: TINY_PNG,
  }));
  await s2Input.setInputFiles(eightPngs);
  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('.th-composer .cmp-file.is-image');
    const spins = document.querySelectorAll('.th-composer .cmp-file.is-uploading');
    return imgs.length === 8 && spins.length === 0;
  }, { timeout: 15000 });
  assert.equal(relay.store.state.sessions[s2.id].draftAttachments.length, 8);

  // 9th native PNG is rejected immediately on add with '一次最多 8 张图片'
  await s2Input.setInputFiles([{ name: 'img-9.png', mimeType: 'image/png', buffer: TINY_PNG }]);
  await page.locator('.th-composer .cmp-error').filter({ hasText: /一次最多 8 张图片/ }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('.th-composer .cmp-file.is-image').count(), 8);
  assert.equal(relay.store.state.sessions[s2.id].draftAttachments.length, 8);

  // Adding 4 non-vision files (GIF, HEIC, GBK CSV, PDF) on top of 8 PNGs succeeds -> 12 total!
  await s2Input.setInputFiles([
    { name: 'anim.gif', mimeType: 'image/gif', buffer: gifBuf },
    { name: 'photo.heic', mimeType: 'image/heic', buffer: heicBuf },
    { name: '员工名单.csv', mimeType: 'text/csv', buffer: gbkCsvBuf },
    { name: '发票.pdf', mimeType: 'application/pdf', buffer: pdfBuf },
  ]);
  await page.waitForFunction(() => {
    const chips = document.querySelectorAll('.th-composer .cmp-file:not(.is-folder)');
    const spins = document.querySelectorAll('.th-composer .cmp-file .spinner, .th-composer .cmp-file.is-uploading');
    return chips.length === 12 && spins.length === 0;
  }, { timeout: 15000 });
  assert.equal(await page.locator('.th-composer .cmp-file.is-image').count(), 8);
  assert.equal(relay.store.state.sessions[s2.id].draftAttachments.length, 12);

  // 13th file hits total limit '一次最多 12 个附件'
  await s2Input.setInputFiles([{ name: 'extra.pdf', mimeType: 'application/pdf', buffer: pdfBuf }]);
  await page.locator('.th-composer .cmp-error').filter({ hasText: /一次最多 12 个附件/ }).waitFor({ timeout: 5000 });
  assert.equal(relay.store.state.sessions[s2.id].draftAttachments.length, 12);

  assert.deepEqual(errors, []);
});
