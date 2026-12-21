'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { chromium } = require('./node_modules/playwright-core');
const { makeDriver } = require('../desktop/browser-driver.cjs');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://mh.invalid';

test('native browser driver uses isolated world 1002 for native reads, paints pointer marker on clickAt, and clears visuals in world 1001 without leaking page data', async (t) => {
  const url = 'https://eea.gd.gov.cn/secret-token?a=1';
  const world1001Calls = [];
  const world1002Calls = [];
  const evalCalls = [];
  const actions = [];
  let attached = false;
  let captured = false;
  const cdp = Object.assign(new EventEmitter(), {
    attach() { attached = true; },
    detach() { attached = false; this.emit('detach'); },
    isAttached: () => attached,
    async sendCommand(method, args) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 11 };
      if (method === 'Runtime.evaluate') {
        evalCalls.push(String(args.expression || ''));
        if (args.expression.includes('document.readyState')) return { result: { value: 'complete' } };
        if (args.expression.includes('innerWidth') && args.expression.includes('innerHeight')) return { result: { value: { width: 800, height: 600 } } };
        if (args.expression.includes('data-mh-ai-pointer')) return { result: { value: { glideMs: 0 } } };
        return { result: { value: { url, title: 'T', text: 'ok', elements: [] } } };
      }
      if (method === 'Page.captureScreenshot') {
        captured = true;
        return { data: 'aW1hZ2U=' };
      }
      return {};
    },
  });
  const wc = {
    debugger: cdp,
    getURL: () => url,
    isDestroyed: () => false,
    capturePage: async () => {
      captured = true;
      return { isEmpty: () => false, toPNG: () => Buffer.from('png') };
    },
    executeJavaScriptInIsolatedWorld: async (worldId, scripts) => {
      assert.ok(worldId === 1001 || worldId === 1002, 'isolated world must be visual cleanup (1001) or nativeRead (1002)');
      const code = scripts[0].code;
      if (worldId === 1002) {
        world1002Calls.push(code);
        if (code.includes('width: innerWidth')) return { width: 800, height: 600 };
        return { url, title: 'T', text: 'ok', elements: [] };
      }
      world1001Calls.push(code);
      return true;
    },
  };
  const driver = makeDriver(wc, {
    getDocumentId: () => 'doc-1',
    allowURL: () => true,
    visible: () => true,
    onAction: (act) => actions.push(act),
  });
  t.after(() => driver.dispose());

  await driver.run('snapshot', {}, { actor: 'ai' });
  await driver.run('screenshot', {}, { actor: 'ai' });
  await driver.run('press', { key: 'Enter' }, { actor: 'ai' });
  await driver.run('clickAt', { x: 240, y: 180 }, { actor: 'ai' });
  driver.clearVisuals();
  assert.equal(captured, true);
  assert.ok(world1002Calls.length >= 1, 'snapshot should execute in nativeRead isolated world 1002');
  assert.ok(actions.some((a) => a.op === 'press'), 'press should emit onAction');
  assert.ok(actions.some((a) => a.op === 'clickAt' && a.x === 240 && a.y === 180), 'clickAt should emit pointer coordinates');
  assert.ok(evalCalls.some((c) => c.includes('data-mh-ai-pointer') && c.includes('(240,180,')), 'clickAt should paint pointer marker at target coordinates');
  assert.ok(world1001Calls.some((c) => c.includes('data-mh-ai-pointer')), 'clearVisuals should clean pointer in isolated world 1001');
  assert.ok([...world1001Calls, ...evalCalls].every((c) => !c.includes('secret-token') && !c.includes('eea.gd.gov.cn')), 'pointer visuals must never inject URLs or secrets');
});

test('team chat right panel shows compact inline AI status pill, brand icons, and multi-member independent browser switcher (zero top banner)', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1480, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const project = 'C:/synthetic/edu-search';
  const engineAg = { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full'], mcp: true } };
  const engineCx = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'], mcp: true } };
  const space = {
    id: 'team-edu', name: '示例实验小组', color: '#ea6e36', revision: 1, folders: [project], mode: 'free',
    members: [
      { id: 'm-ag', name: 'Antigravity', model: 'gemini-4-neon', engine: 'antigravity' },
      { id: 'm-cx', name: 'Codex', model: 'gpt-5.4', engine: 'codex' },
    ]
  };
  const sessions = {
    'grp-1': {
      id: 'grp-1', title: '两个成员并行查网页', spaceId: 'team-edu', project,
      memberId: 'm-ag', engine: 'antigravity', groupTargetMode: 'single', rev: 4,
      groupLanes: { 'm-ag': 'lane-ag', 'm-cx': 'lane-cx' },
      messages: [{ role: 'user', id: 'u1', text: '你们两个帮我在浏览器搜索资料' }]
    },
    'lane-ag': {
      id: 'lane-ag', parentSessionId: 'grp-1', spaceId: 'team-edu', project, memberId: 'm-ag',
      engine: 'antigravity', executionMode: 'full', busy: true, groupLane: { parentSessionId: 'grp-1', memberId: 'm-ag' }, messages: []
    },
    'lane-cx': {
      id: 'lane-cx', parentSessionId: 'grp-1', spaceId: 'team-edu', project, memberId: 'm-cx',
      engine: 'codex', executionMode: 'full', busy: false, groupLane: { parentSessionId: 'grp-1', memberId: 'm-cx' }, messages: []
    }
  };
  const baseAt = Date.now();
  const brStates = {
    'lane-ag': {
      sessionId: 'lane-ag', engine: 'antigravity', nativeView: true, enabled: true, status: 'ready',
      url: 'https://eea.gd.gov.cn/ptgk/index.html', title: '广东省教育考试院',
      generation: 'gen-ag-1', documentId: 'doc-ag-1', revision: 4,
      tabs: [{ id: 'tab-ag-1', title: '广东省教育考试院', url: 'https://eea.gd.gov.cn/ptgk/index.html' }],
      activeTabId: 'tab-ag-1',
      aiActive: true, aiStopped: false,
      aiAction: { op: 'click', actionLabel: '点击「普通专升本」', x: 342, y: 218, at: baseAt },
      capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
    },
    'lane-cx': {
      sessionId: 'lane-cx', engine: 'codex', nativeView: true, enabled: true, status: 'ready',
      url: 'https://gaokao.chsi.com.cn/gkxx/', title: '阳光高考信息平台',
      generation: 'gen-cx-1', documentId: 'doc-cx-1', revision: 2,
      tabs: [{ id: 'tab-cx-1', title: '阳光高考信息平台', url: 'https://gaokao.chsi.com.cn/gkxx/' }],
      activeTabId: 'tab-cx-1',
      aiActive: false, aiStopped: false, aiAction: null,
      capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
    }
  };

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: 'team-edu' }));
    window.__brStateHandlers = [];
    window.__brLayouts = [];
    window.mhDesktop = {
      browserLayout: (box) => { window.__brLayouts.push(box); },
      onBrowserState: (fn) => { window.__brStateHandlers.push(fn); return () => {}; }
    };
  });

  await context.route('**/*', (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [space] } });
      if (sub === 'state') return route.fulfill({ json: { sessions, spaces: { [space.id]: space }, tasks: {}, workflows: {}, ui: {}, settings: {}, projects: {}, connections: { antigravity: engineAg, codex: engineCx } } });
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessions) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: [engineAg, engineCx] } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      const sMatch = /^sessions\/([^/]+)$/.exec(sub);
      if (sMatch && sessions[sMatch[1]]) return route.fulfill({ json: sessions[sMatch[1]] });
      const bMatch = /^sessions\/([^/]+)\/browser$/.exec(sub);
      if (bMatch) {
        if (bMatch[1] === 'grp-1') { errors.push('probed parent group browser'); return route.abort(); }
        return route.fulfill({ json: brStates[bMatch[1]] || {} });
      }
      if (/^sessions\/[^/]+\/artifacts$/.test(sub)) return route.fulfill({ json: { artifacts: [] } });
      if (/^sessions\/[^/]+\/changes$/.test(sub)) return route.fulfill({ json: { turns: [], files: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/#/task/grp-1', { timeout: 30000 });
  await page.locator('#view .th-title').waitFor();
  await page.evaluate(() => MH.panel.open('grp-1', 'browser'));
  await page.locator('.br-bar .br-ai-pill').waitFor();
  await page.locator('.br-members').waitFor();
  assert.equal(await page.locator('.br-ai-livebar').count(), 0, 'full-width top AI horizontal banner must be removed');

  // Verify colorful 4-color Antigravity icon (no duplicate SVG ids) & crisp Codex icon inside member pills and inline status pill
  const brandAudit = await page.evaluate(() => {
    const agPill = document.querySelector('.br-mem-pill[data-member-id="m-ag"]');
    const cxPill = document.querySelector('.br-mem-pill[data-member-id="m-cx"]');
    const aiPill = document.querySelector('.br-bar .br-ai-pill');
    const agSvg = agPill?.querySelector('.br-mem-ic.has-tile .tile svg')?.outerHTML || '';
    const cxSvg = cxPill?.querySelector('.br-mem-ic.has-tile .tile svg')?.outerHTML || '';
    const aiSvg = aiPill?.querySelector('.br-ai-pill-ic svg')?.outerHTML || '';
    return {
      agSvg, cxSvg, aiSvg,
      hasDefId: /\bid=/.test(window.BRAND_MARKS?.antigravity || ''),
      hasCodexMark: Boolean(window.BRAND_MARKS?.codex && window.BRAND_MARKS.codex.includes('<svg')),
    };
  });
  assert.equal(brandAudit.hasDefId, false, 'Antigravity multi-color SVG must not use outer DOM id attributes that collide across instances');
  assert.equal(brandAudit.hasCodexMark, true, 'Codex must have an explicit SVG brand mark');
  assert.ok(brandAudit.agSvg.includes('brand-mark-color') && brandAudit.aiSvg.includes('brand-mark-color'));
  for (const hex of ['3186FF', '00B95C', 'FFE432', 'FC413D']) {
    assert.ok(brandAudit.agSvg.includes(hex), 'Antigravity member pill must render official gradient icon (' + hex + ')');
    assert.ok(brandAudit.aiSvg.includes(hex), 'Inline AI browser pill must render official gradient Antigravity icon (' + hex + ')');
  }
  assert.ok(brandAudit.cxSvg.includes('<path') && !brandAudit.cxSvg.includes('M5 7l5 5'), 'Codex member pill must render Codex brand icon, not fallback glyph');

  // Push newer real-time IPC action while HTTP GET still returns older action: newer IPC action must win!
  await page.evaluate((t) => {
    for (const fn of window.__brStateHandlers) {
      fn({
        sessionId: 'lane-ag', generation: 'gen-ag-1', status: 'ready',
        action: { op: 'scroll', actionLabel: '向下滚动查看正文', x: 420, y: 310, at: t }
      });
    }
  }, baseAt + 500);
  await page.waitForFunction(() => (document.querySelector('.br-ai-pill-text')?.textContent || '').includes('向下滚动查看正文'));
  const pillInfo = await page.evaluate(() => {
    const pill = document.querySelector('.br-bar .br-ai-pill');
    const bar = document.querySelector('.br-bar');
    const url = document.querySelector('.br-url');
    const slot = document.querySelector('.br-native-slot');
    return {
      text: pill?.textContent?.trim() || '',
      title: pill?.getAttribute('title') || '',
      pillRect: pill?.getBoundingClientRect().toJSON(),
      barRect: bar?.getBoundingClientRect().toJSON(),
      urlRect: url?.getBoundingClientRect().toJSON(),
      slotTop: slot?.getBoundingClientRect().top || 0,
    };
  });
  assert.ok(pillInfo.text.includes('向下滚动查看正文'));
  assert.ok(pillInfo.title.includes('Antigravity') && pillInfo.title.includes('→'), 'compact pill keeps full trail in tooltip');
  assert.ok(pillInfo.pillRect.top >= pillInfo.barRect.top - 1 && pillInfo.pillRect.bottom <= pillInfo.barRect.bottom + 1, 'AI status pill must sit inline inside .br-bar');
  assert.ok(Math.abs(pillInfo.pillRect.top + pillInfo.pillRect.height / 2 - (pillInfo.urlRect.top + pillInfo.urlRect.height / 2)) <= 6, 'AI status pill shares the single .br-bar row with URL bar');
  assert.ok(pillInfo.slotTop >= pillInfo.barRect.bottom - 1);
  assert.ok(pillInfo.barRect.height <= 48, 'single-row .br-bar stays compact without extra vertical banner');

  // Sibling Codex browser status appears in .br-members without probing parent group session
  await page.waitForFunction(() => (document.querySelector('.br-members')?.textContent || '').includes('gaokao.chsi.com.cn'));
  const memText = await page.locator('.br-members').textContent();
  assert.ok(memText.includes('Antigravity') && memText.includes('操作中'));
  assert.ok(memText.includes('Codex') && memText.includes('gaokao.chsi.com.cn'));

  // Clicking Codex pill pins panel browser to Codex without changing composer target
  await page.locator('.br-mem-pill[data-member-id="m-cx"]').click();
  await page.waitForFunction(() => document.querySelector('.br')?.dataset.browserSid === 'lane-cx');
  assert.equal(await page.locator('.br-url').inputValue(), 'https://gaokao.chsi.com.cn/gkxx/');
  assert.ok((await page.locator('.th-composer textarea').first().getAttribute('placeholder') || '').includes('Antigravity'));
  await page.locator('.br-mem-pill.is-pinned[data-member-id="m-cx"]').waitFor();
  await page.locator('[data-action="pn-br-follow"]').waitFor();

  // Decoupled viewing vs recipient: changing composer recipient or receiving Antigravity activity MUST NOT steal focus while Codex is pinned
  await page.locator('.wsp-face').filter({ hasText: 'Codex' }).first().click();
  await page.locator('.wsp-face').filter({ hasText: 'Antigravity' }).first().click();
  await page.evaluate((t) => {
    MH.model.browserActivity('grp-1', {
      sessionId: 'lane-ag', generation: 'gen-ag-1', revision: 5, at: t, op: 'clickAt'
    });
  }, baseAt + 1200);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  assert.equal(await page.locator('.br').getAttribute('data-browser-sid'), 'lane-cx');
  assert.equal(await page.locator('.br-url').inputValue(), 'https://gaokao.chsi.com.cn/gkxx/');
  assert.ok((await page.locator('.br-mem-pill[data-member-id="m-ag"]').textContent() || '').includes('操作中'));

  // Clicking 跟随操作 unpins Codex and follows active Antigravity cleanly
  await page.locator('[data-action="pn-br-follow"]').click();
  await page.waitForFunction(() => document.querySelector('.br')?.dataset.browserSid === 'lane-ag');
  assert.equal(await page.locator('.br-url').inputValue(), 'https://eea.gd.gov.cn/ptgk/index.html');
  assert.equal(await page.locator('[data-action="pn-br-follow"]').count(), 0);

  // When Antigravity becomes idle and Codex is pinned then unpinned, 跟随操作 returns cleanly to composer target
  brStates['lane-ag'].aiActive = false;
  brStates['lane-ag'].aiAction = null;
  await page.locator('.br-mem-pill[data-member-id="m-cx"]').click();
  await page.waitForFunction(() => document.querySelector('.br')?.dataset.browserSid === 'lane-cx');
  await page.locator('[data-action="pn-br-follow"]').click();
  await page.waitForFunction(() => document.querySelector('.br')?.dataset.browserSid === 'lane-ag');

  assert.deepEqual(errors, []);
});

test('group-all mode lets user inspect any member browser without leaving group-all, and legacy mention-mode resolves groupParentMemberId', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1480, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const project = 'C:/synthetic/team-all';
  const engineAg = { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full'], mcp: true } };
  const engineCx = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'], mcp: true } };
  const spaceFree = {
    id: 'team-free', name: '全员协同组', color: '#ea6e36', revision: 1, folders: [project], mode: 'free',
    members: [
      { id: 'm-ag', name: 'Antigravity', model: 'gemini-4-neon', engine: 'antigravity' },
      { id: 'm-cx', name: 'Codex', model: 'gpt-5.4', engine: 'codex' },
    ]
  };
  const spaceMention = {
    id: 'team-mention', name: '旧版提及团队', color: '#4f6ef7', revision: 1, folders: [project], mode: 'mention',
    members: [
      { id: 'm-ag', name: 'Antigravity', model: 'gemini-4-neon', engine: 'antigravity' },
      { id: 'm-cx', name: 'Codex', model: 'gpt-5.4', engine: 'codex' },
      { id: 'm-idle', name: '未建会成员', model: 'gpt-5.4', engine: 'codex' },
    ]
  };
  const sessions = {
    'grp-all': {
      id: 'grp-all', title: '全体模式查资料', spaceId: 'team-free', project,
      engine: 'antigravity', groupTargetMode: 'all', rev: 3,
      groupLanes: { 'm-ag': 'lane-all-ag', 'm-cx': 'lane-all-cx' },
      messages: [{ role: 'user', id: 'u-all', text: '大家并行查资料' }]
    },
    'lane-all-ag': {
      id: 'lane-all-ag', parentSessionId: 'grp-all', spaceId: 'team-free', project, memberId: 'm-ag',
      engine: 'antigravity', executionMode: 'full', groupLane: { parentSessionId: 'grp-all', memberId: 'm-ag' }, messages: []
    },
    'lane-all-cx': {
      id: 'lane-all-cx', parentSessionId: 'grp-all', spaceId: 'team-free', project, memberId: 'm-cx',
      engine: 'codex', executionMode: 'full', groupLane: { parentSessionId: 'grp-all', memberId: 'm-cx' }, messages: []
    },
    'grp-legacy': {
      id: 'grp-legacy', title: '旧版父会话归属', spaceId: 'team-mention', project,
      engine: 'antigravity', memberId: 'm-ag', groupParentMemberId: 'm-ag', nativeId: 'native-ag-legacy', rev: 2,
      groupLanes: { 'm-cx': 'lane-leg-cx' },
      messages: [{ role: 'user', id: 'u-leg', text: '检查旧会话归属' }]
    },
    'lane-leg-cx': {
      id: 'lane-leg-cx', parentSessionId: 'grp-legacy', spaceId: 'team-mention', project, memberId: 'm-cx',
      engine: 'codex', executionMode: 'full', groupLane: { parentSessionId: 'grp-legacy', memberId: 'm-cx' }, messages: []
    }
  };
  const brStates = {
    'lane-all-ag': {
      sessionId: 'lane-all-ag', engine: 'antigravity', nativeView: false, enabled: true, status: 'ready',
      url: 'https://docs.example.test/ag', title: 'AG 文档', generation: 'gen-all-ag', documentId: 'doc-1', revision: 1,
      aiActive: false, aiStopped: false, aiAction: null,
      capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
    },
    'lane-all-cx': {
      sessionId: 'lane-all-cx', engine: 'codex', nativeView: false, enabled: true, status: 'ready',
      url: 'https://docs.example.test/cx', title: 'Codex 文档', generation: 'gen-all-cx', documentId: 'doc-2', revision: 1,
      aiActive: false, aiStopped: false, aiAction: null,
      capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
    },
    'grp-legacy': {
      sessionId: 'grp-legacy', engine: 'antigravity', nativeView: false, enabled: true, status: 'ready',
      url: 'https://legacy.example.test/parent-ag', title: '旧版 AG 页面', generation: 'gen-leg-ag', documentId: 'doc-3', revision: 1,
      aiActive: false, aiStopped: false, aiAction: null,
      capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
    },
    'lane-leg-cx': {
      sessionId: 'lane-leg-cx', engine: 'codex', nativeView: false, enabled: true, status: 'ready',
      url: 'https://legacy.example.test/lane-cx', title: '旧版 Codex 页面', generation: 'gen-leg-cx', documentId: 'doc-4', revision: 1,
      aiActive: false, aiStopped: false, aiAction: null,
      capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
    }
  };

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: 'team-free' }));
  });
  await context.route('**/*', (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [spaceFree, spaceMention] } });
      if (sub === 'state') return route.fulfill({ json: { sessions, spaces: { [spaceFree.id]: spaceFree, [spaceMention.id]: spaceMention }, tasks: {}, workflows: {}, ui: {}, settings: {}, projects: {}, connections: { antigravity: engineAg, codex: engineCx } } });
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessions) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: [engineAg, engineCx] } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      const sMatch = /^sessions\/([^/]+)$/.exec(sub);
      if (sMatch && sessions[sMatch[1]]) return route.fulfill({ json: sessions[sMatch[1]] });
      const bMatch = /^sessions\/([^/]+)\/browser$/.exec(sub);
      if (bMatch) {
        if (bMatch[1] === 'grp-all') { errors.push('probed free-mode group parent browser'); return route.abort(); }
        return route.fulfill({ json: brStates[bMatch[1]] || {} });
      }
      if (/^sessions\/[^/]+\/browser\/frame$/.test(sub)) {
        return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') });
      }
      if (/^sessions\/[^/]+\/artifacts$/.test(sub)) return route.fulfill({ json: { artifacts: [] } });
      if (/^sessions\/[^/]+\/changes$/.test(sub)) return route.fulfill({ json: { turns: [], files: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  // 1. Group-all mode: idle shows .br-members and member selection prompt without probing parent
  await page.goto(origin + '/#/task/grp-all', { timeout: 30000 });
  await page.locator('#view .th-title').waitFor();
  await page.evaluate(() => MH.panel.open('grp-all', 'browser'));
  await page.locator('.br-members').waitFor();
  await page.locator('.pn-body [role=status]').filter({ hasText: '选择一位成员' }).waitFor();
  assert.equal(await page.evaluate(() => MH.composer.browserControl('grp-all').sessionId), null);

  // Clicking Codex pill while composer is on 全体 opens Codex's independent browser while composer stays on 全体
  await page.locator('.br-mem-pill[data-member-id="m-cx"]').click();
  await page.waitForFunction(() => document.querySelector('.br')?.dataset.browserSid === 'lane-all-cx');
  assert.equal(await page.locator('.br-url').inputValue(), 'https://docs.example.test/cx');
  assert.equal(await page.evaluate(() => MH.composer.browserControl('grp-all').sessionId), null);

  // Unpin returns to 全体 idle; then Antigravity live activity auto-follows Antigravity without changing composer target
  await page.locator('[data-action="pn-br-follow"]').click();
  await page.locator('.pn-body [role=status]').filter({ hasText: '选择一位成员' }).waitFor();
  await page.evaluate(() => {
    MH.model.browserActivity('grp-all', {
      sessionId: 'lane-all-ag', generation: 'gen-all-ag', revision: 2, at: Date.now(), op: 'clickAt'
    });
  });
  await page.waitForFunction(() => document.querySelector('.br')?.dataset.browserSid === 'lane-all-ag');
  assert.equal(await page.locator('.br-url').inputValue(), 'https://docs.example.test/ag');
  assert.equal(await page.evaluate(() => MH.composer.browserControl('grp-all').sessionId), null);

  // 2. Legacy mention-mode session: groupParentMemberId owns parent session browser, while other members stay isolated
  await page.evaluate(() => { location.hash = '#/task/grp-legacy'; });
  await page.waitForFunction(() => (document.querySelector('#view .th-title')?.textContent || '').includes('旧版父会话归属'));
  await page.evaluate(() => MH.panel.open('grp-legacy', 'browser'));
  await page.locator('.br-members').waitFor();

  await page.locator('.br-mem-pill[data-member-id="m-ag"]').click();
  await page.waitForFunction(() => document.querySelector('.br')?.dataset.browserSid === 'grp-legacy');
  assert.equal(await page.locator('.br-url').inputValue(), 'https://legacy.example.test/parent-ag');

  await page.locator('.br-mem-pill[data-member-id="m-cx"]').click();
  await page.waitForFunction(() => document.querySelector('.br')?.dataset.browserSid === 'lane-leg-cx');
  assert.equal(await page.locator('.br-url').inputValue(), 'https://legacy.example.test/lane-cx');

  await page.locator('.br-mem-pill[data-member-id="m-idle"]').click();
  await page.locator('.pn-body [role=status]').filter({ hasText: '建立成员会话' }).waitFor();

  // 3. Screenshot-stage smooth AI click coordinate following (in-place glide, pixel-to-percent mapping, right/bottom edge flip, dual ripples, brand icons, zero top banner)
  brStates['lane-all-ag'] = {
    sessionId: 'lane-all-ag', engine: 'antigravity', nativeView: false, enabled: true, status: 'ready',
    url: 'https://docs.example.test/ag', title: 'AG 文档', generation: 'gen-all-ag', documentId: 'doc-1', revision: 4,
    aiActive: true, aiStopped: false,
    aiAction: { op: 'click', actionLabel: '点击搜索框', x: 24, y: 36, at: Date.now() + 100 },
    capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
  };
  await page.evaluate(() => { location.hash = '#/task/grp-all'; });
  await page.waitForFunction(() => (document.querySelector('#view .th-title')?.textContent || '').includes('全体模式查资料'));
  await page.evaluate(() => MH.panel.open('grp-all', 'browser'));
  await page.locator('.br-mem-pill[data-member-id="m-ag"]').click();
  await page.waitForFunction(() => (document.querySelector('.br-ai-cursor-label')?.textContent || '').includes('点击搜索框'));

  const firstClick = await page.evaluate(() => {
    const cur = document.querySelector('.br-ai-cursor');
    const hud = document.querySelector('.br-ai-hud');
    window.__firstCursorEl = cur;
    return {
      livebarCount: document.querySelectorAll('.br-ai-livebar').length,
      barPillCount: document.querySelectorAll('.br-bar .br-ai-pill').length,
      hudHtml: hud?.innerHTML || '',
      hudText: hud?.textContent?.trim() || '',
      left: cur?.style.left,
      top: cur?.style.top,
      targeted: cur?.classList.contains('is-targeted'),
      flip: cur?.classList.contains('is-flip'),
      lift: cur?.classList.contains('is-lift'),
      hasReticle: Boolean(cur?.querySelector('.br-ai-cursor-reticle')),
      cursorPillHtml: cur?.querySelector('.br-ai-cursor-pill')?.innerHTML || '',
    };
  });
  assert.equal(firstClick.livebarCount, 0);
  assert.equal(firstClick.barPillCount, 0, 'screenshot mode uses floating HUD without duplicating pill in address bar');
  assert.ok(firstClick.hudHtml.includes('brand-mark-color') && firstClick.hudHtml.includes('3186FF') && firstClick.hudText.includes('点击搜索框'));
  assert.equal(firstClick.left, '24%');
  assert.equal(firstClick.top, '36%');
  assert.equal(firstClick.targeted, true);
  assert.equal(firstClick.flip, false);
  assert.equal(firstClick.lift, false);
  assert.equal(firstClick.hasReticle, true);
  assert.ok(firstClick.cursorPillHtml.includes('brand-mark-color') && firstClick.cursorPillHtml.includes('3186FF') && firstClick.cursorPillHtml.includes('点击搜索框'));

  // Second click with pixel coordinates near bottom-right corner: must reuse exact cursor DOM node for smooth glide, convert px -> %, and apply .is-flip + .is-lift
  const t2 = Date.now() + 900;
  brStates['lane-all-ag'].revision = 5;
  brStates['lane-all-ag'].aiAction = { op: 'click', actionLabel: '点击提交按钮', x: 820, y: 610, viewportWidth: 1000, viewportHeight: 700, at: t2 };
  await page.evaluate((at) => {
    MH.model.browserActivity('grp-all', {
      sessionId: 'lane-all-ag', generation: 'gen-all-ag', revision: 5,
      op: 'click', actionLabel: '点击提交按钮', x: 820, y: 610, viewportWidth: 1000, viewportHeight: 700, at
    });
  }, t2);
  await page.waitForFunction(() => document.querySelector('.br-ai-cursor')?.style.left === '82%');
  const secondClick = await page.evaluate(() => {
    const cur = document.querySelector('.br-ai-cursor');
    return {
      sameCursorNode: cur === window.__firstCursorEl,
      left: cur?.style.left,
      top: cur?.style.top,
      flip: cur?.classList.contains('is-flip'),
      lift: cur?.classList.contains('is-lift'),
      label: cur?.querySelector('.br-ai-cursor-label')?.textContent || '',
    };
  });
  assert.equal(secondClick.sameCursorNode, true, 'consecutive AI clicks must glide the existing cursor node in-place');
  assert.equal(secondClick.left, '82%');
  assert.equal(secondClick.top, '87.1%');
  assert.equal(secondClick.flip, true, 'cursor flips left near right edge');
  assert.equal(secondClick.lift, true, 'cursor lifts pill near bottom edge');
  assert.equal(secondClick.label, '点击提交按钮');

  assert.deepEqual(errors, []);
});

test('coordinate-less SSE browser:activity for consecutive same-op clicks never fires a bogus ripple at old coords or suppresses the real ripple at new coords', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  // Normal motion (NOT reduced) so click tap flash and dual ripples are actively mounted and verified
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 }, serviceWorkers: 'block' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const project = 'C:/synthetic/sse-click-ripple';
  const engineAg = { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full'], mcp: true } };
  const session = {
    id: 'solo-ag', title: '连续点击坐标与波纹回归', project, engine: 'antigravity', executionMode: 'full', rev: 4,
    messages: [{ role: 'user', id: 'u1', text: '连续点击两个按钮' }]
  };
  const t1 = Date.now();
  let brState = {
    sessionId: 'solo-ag', engine: 'antigravity', nativeView: false, enabled: true, status: 'ready',
    url: 'https://app.example.test/form', title: '测试表单',
    generation: 'gen-solo-1', documentId: 'doc-1', revision: 4,
    aiActive: true, aiStopped: false,
    aiAction: { op: 'clickAt', actionLabel: '点击第一个按钮', x: 260, y: 220, viewportWidth: 1200, viewportHeight: 760, at: t1 },
    capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
  };
  let holdNextBrowserGet = false;
  let releaseBrowserGet = null;
  let getCalledWhileHeld = null;

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ motion: 'full' }));
  });
  await context.route('**/*', async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: false } } });
      if (sub === 'state') return route.fulfill({ json: { sessions: { 'solo-ag': session }, tasks: {}, workflows: {}, ui: {}, settings: {}, projects: {}, connections: { antigravity: engineAg } } });
      if (sub === 'sessions') return route.fulfill({ json: { sessions: [session] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: [engineAg] } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'sessions/solo-ag') return route.fulfill({ json: session });
      if (sub === 'sessions/solo-ag/browser') {
        if (holdNextBrowserGet) {
          if (getCalledWhileHeld) { getCalledWhileHeld(); getCalledWhileHeld = null; }
          await new Promise((r) => { releaseBrowserGet = r; });
        }
        return route.fulfill({ json: brState });
      }
      if (sub === 'sessions/solo-ag/browser/frame') {
        return route.fulfill({
          status: 200,
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="760"><rect width="1200" height="760" fill="#fff"/></svg>'
        });
      }
      if (/^sessions\/[^/]+\/(?:artifacts|changes)$/.test(sub)) return route.fulfill({ json: { artifacts: [], turns: [], files: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/#/task/solo-ag', { timeout: 30000 });
  await page.locator('#view .th-title').waitFor();
  await page.evaluate(() => MH.panel.open('solo-ag', 'browser'));
  await page.waitForFunction(() => document.querySelector('.br-ai-cursor')?.style.left === '21.7%');

  // Clear any existing initial click ripples and record initial cursor DOM element
  await page.evaluate(() => {
    window.__cursorRef = document.querySelector('.br-ai-cursor');
    document.querySelectorAll('.br-ai-tap, .br-ai-ripple').forEach((n) => n.remove());
  });

  // Step 1: Production SSE arrives FIRST with NO x/y (just like app/lib/session-push.js emitBrowserActivity)
  const t2 = t1 + 1200;
  holdNextBrowserGet = true;
  const getStarted = new Promise((r) => { getCalledWhileHeld = r; });
  brState = {
    ...brState,
    revision: 5,
    // Even if server's aiAction.at is slightly older than SSE's fallback timestamp, authoritative coords must win
    aiAction: { op: 'clickAt', actionLabel: '点击提交按钮', x: 1060, y: 680, viewportWidth: 1200, viewportHeight: 760, at: t2 - 15 }
  };
  await page.evaluate((at) => {
    MH.model.browserActivity('solo-ag', {
      sessionId: 'solo-ag', generation: 'gen-solo-1', revision: 5, op: 'clickAt', at
    });
  }, t2);
  await getStarted;

  // Verify while GET is still in flight: cursor holds position cleanly, ZERO bogus ripples at old (21.7%, 28.9%)!
  const midSse = await page.evaluate(() => {
    const cur = document.querySelector('.br-ai-cursor');
    return {
      sameNode: cur === window.__cursorRef,
      left: cur?.style.left,
      top: cur?.style.top,
      targeted: cur?.classList.contains('is-targeted'),
      idleHover: cur?.classList.contains('is-idle-hover'),
      tapCount: document.querySelectorAll('.br-ai-tap').length,
      rippleCount: document.querySelectorAll('.br-ai-ripple').length,
    };
  });
  assert.equal(midSse.sameNode, true);
  assert.equal(midSse.left, '21.7%');
  assert.equal(midSse.top, '28.9%');
  assert.equal(midSse.targeted, true, 'cursor should stay poised without flickering into idle-hover');
  assert.equal(midSse.idleHover, false);
  assert.equal(midSse.tapCount, 0, 'coordinate-less SSE must NOT fire a bogus tap at stale old coordinates');
  assert.equal(midSse.rippleCount, 0, 'coordinate-less SSE must NOT fire bogus duplicate ripples at stale old coordinates');

  // Step 2: Release authoritative GET /browser with Click #2's real coords (1060, 680)
  holdNextBrowserGet = false;
  releaseBrowserGet();
  await page.waitForFunction(() => document.querySelector('.br-ai-cursor')?.style.left === '88.3%');

  const afterGet = await page.evaluate(() => {
    const cur = document.querySelector('.br-ai-cursor');
    const taps = [...document.querySelectorAll('.br-ai-tap')].map((n) => ({ left: n.style.left, top: n.style.top }));
    const ripples = [...document.querySelectorAll('.br-ai-ripple')].map((n) => ({ left: n.style.left, top: n.style.top }));
    return {
      sameNode: cur === window.__cursorRef,
      left: cur?.style.left,
      top: cur?.style.top,
      flip: cur?.classList.contains('is-flip'),
      lift: cur?.classList.contains('is-lift'),
      label: cur?.querySelector('.br-ai-cursor-label')?.textContent || '',
      taps,
      ripples,
    };
  });
  assert.equal(afterGet.sameNode, true, 'cursor must glide on the exact same DOM node');
  assert.equal(afterGet.left, '88.3%');
  assert.equal(afterGet.top, '89.5%');
  assert.equal(afterGet.flip, true);
  assert.equal(afterGet.lift, true);
  assert.equal(afterGet.label, '点击提交按钮');
  assert.equal(afterGet.taps.length, 1, 'real Click #2 must fire 1 tap flash at the new target');
  assert.equal(afterGet.ripples.length, 2, 'real Click #2 must fire dual click ripples at the new target');
  assert.deepEqual(afterGet.taps[0], { left: '88.3%', top: '89.5%' });
  assert.deepEqual(afterGet.ripples[0], { left: '88.3%', top: '89.5%' });
  assert.deepEqual(afterGet.ripples[1], { left: '88.3%', top: '89.5%' });
  assert.deepEqual(errors, []);
});
