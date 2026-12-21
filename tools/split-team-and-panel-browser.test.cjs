'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://mh.invalid';

async function setupTeamSplitApp(context, page) {
  const projectA = 'C:/synthetic/video-studio';
  const projectB = 'C:/synthetic/fullstack-lab';
  const engine = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'], mcp: true } };
  const engineAg = { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full'], mcp: true } };

  const spaces = {
    'team-video': {
      id: 'team-video', name: '示例创作', color: '#c9784e', revision: 1, folders: [projectA], mode: 'free',
      members: [
        { id: 'm-codex', name: 'Codex', model: 'gpt-5.4', engine: 'codex' },
        { id: 'm-ag', name: 'Antigravity', model: 'gemini-3-pro', engine: 'antigravity' }
      ]
    },
    'team-dev': {
      id: 'team-dev', name: '示例实验小组', color: '#4d7cfe', revision: 1, folders: [projectB], mode: 'free',
      members: [
        { id: 'd-codex', name: 'Codex', model: 'gpt-5.4', engine: 'codex' },
        { id: 'd-ag', name: 'Antigravity', model: 'gemini-3-pro', engine: 'antigravity' }
      ]
    },
    'team-empty': {
      id: 'team-empty', name: '示例资讯', color: '#3a9b72', revision: 1, folders: [projectB], mode: 'free',
      members: [{ id: 'e-codex', name: 'Codex', model: 'gpt-5.4', engine: 'codex' }]
    }
  };

  const sessions = {
    'vid-main': {
      id: 'vid-main', title: '继续迭代优化软件与插件中心', spaceId: 'team-video', project: projectA,
      memberId: 'm-codex', engine: 'codex', groupTargetMode: 'single', rev: 4,
      groupLanes: { 'm-codex': 'lane-vid-main-codex', 'm-ag': 'lane-vid-main-ag' },
      updatedAt: '2026-12-13T12:50:00Z',
      messages: [
        { role: 'user', id: 'u-vm-1', text: '继续迭代优化软件前端体验' },
        { role: 'agent', id: 'a-vm-1', engine: 'codex', memberId: 'm-codex', status: 'done', text: '已完成插件中心与主题对齐。' }
      ]
    },
    'lane-vid-main-codex': {
      id: 'lane-vid-main-codex', parentSessionId: 'vid-main', spaceId: 'team-video', project: projectA,
      memberId: 'm-codex', engine: 'codex', executionMode: 'full', groupLane: { parentSessionId: 'vid-main', memberId: 'm-codex' }, messages: []
    },
    'lane-vid-main-ag': {
      id: 'lane-vid-main-ag', parentSessionId: 'vid-main', spaceId: 'team-video', project: projectA,
      memberId: 'm-ag', engine: 'antigravity', executionMode: 'full', groupLane: { parentSessionId: 'vid-main', memberId: 'm-ag' }, messages: []
    },
    'vid-review': {
      id: 'vid-review', title: '示例视频样片验收', spaceId: 'team-video', project: projectA,
      memberId: 'm-ag', engine: 'antigravity', groupTargetMode: 'single', rev: 5,
      groupLanes: { 'm-ag': 'lane-vid-review-ag', 'm-codex': 'lane-vid-review-codex' },
      updatedAt: '2026-12-13T12:48:00Z',
      messages: [
        { role: 'user', id: 'u-vr-1', text: '审查示例短片 V3 样片并给出预览入口' },
        {
          role: 'agent', id: 'a-vr-1', engine: 'antigravity', memberId: 'm-ag', laneSessionId: 'lane-vid-review-ag', status: 'done',
          text: '审片入口：\n- [直接播放 16 秒样片（离线播放页）](preview/player.html)\n- [审片说明](notes/review.md)'
        }
      ]
    },
    'lane-vid-review-ag': {
      id: 'lane-vid-review-ag', parentSessionId: 'vid-review', spaceId: 'team-video', project: projectA,
      memberId: 'm-ag', engine: 'antigravity', executionMode: 'full', groupLane: { parentSessionId: 'vid-review', memberId: 'm-ag' }, messages: []
    },
    'lane-vid-review-codex': {
      id: 'lane-vid-review-codex', parentSessionId: 'vid-review', spaceId: 'team-video', project: projectA,
      memberId: 'm-codex', engine: 'codex', executionMode: 'full', groupLane: { parentSessionId: 'vid-review', memberId: 'm-codex' }, messages: []
    },
    'dev-a': {
      id: 'dev-a', title: '前端分屏与交互打磨', spaceId: 'team-dev', project: projectB,
      memberId: 'd-ag', engine: 'antigravity', groupTargetMode: 'single', rev: 3,
      groupLanes: { 'd-ag': 'lane-dev-a-ag' },
      updatedAt: '2026-12-13T12:45:00Z',
      messages: [{ role: 'user', id: 'u-da-1', text: '优化示例实验小组前端交互正文' }]
    },
    'lane-dev-a-ag': {
      id: 'lane-dev-a-ag', parentSessionId: 'dev-a', spaceId: 'team-dev', project: projectB,
      memberId: 'd-ag', engine: 'antigravity', executionMode: 'full', groupLane: { parentSessionId: 'dev-a', memberId: 'd-ag' }, messages: []
    },
    'dev-b': {
      id: 'dev-b', title: '后端排障审查清单', spaceId: 'team-dev', project: projectB,
      memberId: 'd-codex', engine: 'codex', groupTargetMode: 'single', rev: 3,
      groupLanes: { 'd-codex': 'lane-dev-b-codex' },
      updatedAt: '2026-12-13T12:40:00Z',
      messages: [{ role: 'user', id: 'u-db-1', text: '检查后端原子写入与超时重试' }]
    },
    'lane-dev-b-codex': {
      id: 'lane-dev-b-codex', parentSessionId: 'dev-b', spaceId: 'team-dev', project: projectB,
      memberId: 'd-codex', engine: 'codex', executionMode: 'full', groupLane: { parentSessionId: 'dev-b', memberId: 'd-codex' }, messages: []
    }
  };

  const browserStates = {
    'lane-vid-main-codex': {
      sessionId: 'lane-vid-main-codex', engine: 'codex', enabled: false, status: 'idle', url: '', title: '',
      generation: 'gen-vm-1', revision: 1, capabilities: { mcp: true, turnAccess: true, modelConfigured: false, modelConnected: false }
    },
    'lane-vid-review-ag': {
      sessionId: 'lane-vid-review-ag', engine: 'antigravity', enabled: true, status: 'ready',
      url: 'https://preview.huixin.local/demo-v3', title: '示例短片 V3 样片',
      generation: 'gen-vr-ag-1', revision: 2,
      capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
    },
    'lane-vid-review-codex': {
      sessionId: 'lane-vid-review-codex', engine: 'codex', enabled: true, status: 'ready',
      url: 'https://codex.huixin.local/diff-check', title: 'Codex 审查页',
      generation: 'gen-vr-cx-1', revision: 2,
      capabilities: { mcp: true, turnAccess: true, modelConfigured: true, modelConnected: true }
    }
  };

  const files = {
    'preview/player.html': {
      path: 'preview/player.html', name: 'player.html', size: 140, binary: false,
      text: '<!doctype html><html><body><h1>示例短片 V3 · 16 秒离线样片</h1></body></html>\n'
    },
    'notes/review.md': {
      path: 'notes/review.md', name: 'review.md', size: 92, binary: false,
      text: '# 示例短片 V3 审片记录\n\n全帧无闪烁。\n'
    }
  };

  const mcpCatalog = {
    mcp: [{ name: 'mh_browser', title: '彗心浏览器', engines: ['codex', 'antigravity'], disabled: false }],
    skills: []
  };

  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: Object.values(spaces) } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions, spaces, tasks: {}, workflows: {}, ui: {}, settings: {}, projects: {},
            connections: { codex: engine, antigravity: engineAg }
          }
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessions) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: [engine, engineAg] } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'capability-catalog' || sub === 'capability-catalog/prepare') {
        const binding = req.method() === 'POST' ? req.postDataJSON() : Object.fromEntries(url.searchParams);
        return route.fulfill({ json: { ...mcpCatalog, ...binding, status: 'ready' } });
      }
      if (sub.startsWith('extensions') || sub.startsWith('catalog')) return route.fulfill({ json: mcpCatalog });
      const sessMatch = /^sessions\/([^/]+)$/.exec(sub);
      if (sessMatch && sessions[sessMatch[1]]) return route.fulfill({ json: sessions[sessMatch[1]] });
      const brMatch = /^sessions\/([^/]+)\/browser$/.exec(sub);
      if (brMatch) {
        return route.fulfill({
          json: browserStates[brMatch[1]] || {
            sessionId: brMatch[1], engine: 'codex', enabled: false, status: 'idle', url: '',
            generation: 'gen-default', revision: 1, capabilities: { mcp: true, turnAccess: true }
          }
        });
      }
      const brActionMatch = /^sessions\/([^/]+)\/browser\/action$/.exec(sub);
      if (brActionMatch) {
        return route.fulfill({
          json: {
            ok: true,
            state: browserStates[brActionMatch[1]] || {
              sessionId: brActionMatch[1], engine: 'codex', enabled: true, status: 'ready', url: '',
              generation: 'gen-default', revision: 1, capabilities: { mcp: true, turnAccess: true }
            }
          }
        });
      }
      if (/^sessions\/([^/]+)\/browser\/(frame|screenshot)/.test(sub)) {
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        return route.fulfill({ status: 200, contentType: 'image/png', body: png });
      }
      if (/^sessions\/([^/]+)\/file$/.test(sub)) {
        const p = (url.searchParams.get('path') || '').replace(/^\/+/, '');
        const f = files[p];
        if (f) return route.fulfill({ json: { ok: true, kind: 'text', revision: 'rev-1', ...f } });
        return route.fulfill({ status: 404, json: { error: 'not found' } });
      }
      if (/^sessions\/([^/]+)\/files$/.test(sub)) {
        return route.fulfill({ json: { path: '', items: [{ name: 'preview', path: 'preview', kind: 'dir' }] } });
      }
      if (/^sessions\/[^/]+\/artifacts$/.test(sub)) return route.fulfill({ json: { artifacts: [] } });
      if (/^sessions\/[^/]+\/changes$/.test(sub)) return route.fulfill({ json: { turns: [], files: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file)
      ? route.fulfill({ path: file })
      : route.abort();
  });

  await page.addInitScript(() => {
    if (window === window.top) {
      localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: 'team-video' }));
    }
  });
  await page.goto(origin + '/#/task/vid-main', { timeout: 30000 });
  await page.locator('#view .th-title').waitFor();
}

test('typing in either split pane coalesces peer stream paints without losing revisions or draft text', {
  timeout: 45000, skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1520, height: 920 }, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.setDefaultTimeout(6000);
  await page.addInitScript(() => {
    window.streams = new Map();
    window.EventSource = class extends EventTarget {
      constructor(url) { super(); this.path = new URL(url, location.href).pathname; window.streams.set(this.path, this); }
      close() { if (window.streams.get(this.path) === this) window.streams.delete(this.path); }
    };
  });
  await setupTeamSplitApp(context, page);
  await page.evaluate(() => MH.split.openRight('#/task/vid-review'));
  const main = page.locator('#view .th-composer textarea').first();
  const side = page.frameLocator('#stage .split-pane iframe').locator('.th-composer textarea').first();
  await side.waitFor();
  // Keep the typing interval fixed even if six real frames take longer
  // than the idle threshold on a loaded CI machine.
  let now = Date.now();
  for (const [input, peer, id] of [[side, main, 'vid-main'], [main, side, 'vid-review']]) {
    await page.clock.setFixedTime(now);
    await input.fill('中文草稿 ' + id);
    const result = await peer.evaluate(async (_, id) => {
      const stream = window.streams.get('/api/sessions/' + id + '/events');
      const start = MH.model.session(id).rev;
      const seen = [];
      const off = MH.on('session', s => { if (s.id === id) seen.push(s.rev); });
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame();
      for (let i = 0; i < 6; i++) {
        const { messages, ...head } = MH.model.session(id);
        const rev = head.rev + 1;
        const data = JSON.stringify({ id, baseRev: head.rev, rev, session: { ...head, rev },
          messageCount: messages.length, messageIndex: messages.length - 1, messages: [],
          deltas: [{ id: messages.at(-1).id, textAppend: '。' }] });
        stream.dispatchEvent(new MessageEvent('session-patch', { data }));
        await frame();
      }
      const during = seen.length, applied = MH.model.session(id).rev - start;
      window.peerPaints = new Promise(resolve => MH.afterTyping(async () => {
        await frame();
        off();
        resolve(seen.map(rev => rev - start));
      }));
      return { during, applied };
    }, id);
    now += 1000;
    await page.clock.setFixedTime(now);
    result.paints = await peer.evaluate(() => window.peerPaints);
    t.diagnostic(JSON.stringify({ id, ...result }));
    assert.deepEqual(result, { during: 0, applied: 6, paints: [6] });
    assert.equal(await input.inputValue(), '中文草稿 ' + id);
  }
  // A new approval must paint during peer typing, even without a settings
  // or model-catalog event forcing a full thread rebuild.
  const savedDraft = page.waitForRequest(r => r.method() === 'PATCH' &&
    new URL(r.url()).pathname === '/api/sessions/vid-review' && r.postDataJSON()?.draft === '继续组词');
  await side.fill('继续组词');
  await page.waitForFunction(() => MH.typingActive());
  await page.evaluate(() => {
    const current = MH.model.session('vid-main');
    const reply = { role: 'agent', id: 'needs-action', engine: 'codex', memberId: 'm-codex',
      status: 'streaming', text: '等待授权', approvals: [{ id: 'peer-approval', status: 'pending', action: '测试审批' }] };
    const session = { ...current, rev: current.rev + 1, busy: true, messages: current.messages.concat(reply) };
    window.streams.get('/api/sessions/vid-main/events').dispatchEvent(new MessageEvent('session', {
      data: JSON.stringify({ session }),
    }));
  });
  await page.locator('#ap-peer-approval').waitFor({ state: 'attached', timeout: 2500 });
  assert.equal(await page.evaluate(() => MH.typingActive()), true);
  assert.equal(await side.inputValue(), '继续组词');
  // Move focus before the secondary draft timer fires. Peer typing should
  // delay a repaint, never the other pane's local draft write.
  await main.fill('主窗正在输入');
  await savedDraft;
  assert.equal(await side.evaluate(() => MH.typingActive()), true);
  await page.evaluate(() => {
    const session = structuredClone(MH.model.session('vid-main'));
    session.rev++;
    session.messages.at(-1).approvals = [];
    window.streams.get('/api/sessions/vid-main/events').dispatchEvent(new MessageEvent('session', {
      data: JSON.stringify({ session }),
    }));
  });
  await page.locator('#ap-peer-approval').waitFor({ state: 'detached', timeout: 2500 });
  assert.equal(await page.evaluate(() => MH.typingActive()), true);
  assert.equal(await main.inputValue(), '主窗正在输入');
  assert.deepEqual(errors, []);
});

test('secondary split pane drives right panel and team switching isolates split layouts per workspace', {
  timeout: 90000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1520, height: 920 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await setupTeamSplitApp(context, page);

  // Open right panel on Browser tab for Pane 0, then open Pane 1 (vid-review)
  await page.evaluate(() => MH.panel.open('vid-main', 'browser'));
  await page.locator('#panel-slot .br-url').waitFor();
  await page.evaluate(() => MH.split.openRight('#/task/vid-review'));
  const pane1 = page.frameLocator('#stage .split-pane iframe');
  await pane1.locator('.th-title').waitFor();

  // 1) Secondary split pane browser tab must stay open, resolve Antigravity's browser, and follow live member switch
  await page.waitForFunction(() => {
    const input = document.querySelector('#panel-slot .br-url');
    return input && input.value === 'https://preview.huixin.local/demo-v3';
  });
  assert.equal(await page.locator('#app').getAttribute('data-panel'), 'open');
  assert.ok(!(await page.locator('#panel-slot').textContent()).includes('请先选择一位成员'));
  assert.ok((await page.locator('#panel-slot [data-pn-title]').textContent()).includes('示例视频'));
  assert.equal(await page.locator('#stage .split-pane > .split-pane-dock').evaluate((el) => el.classList.contains('is-on')), true);

  // Switch active member inside Pane 1 from Antigravity -> Codex: right panel browser must live-follow!
  await pane1.locator('.wsp-face').filter({ hasText: 'Codex' }).first().click();
  await page.waitForFunction(() => {
    const input = document.querySelector('#panel-slot .br-url');
    return input && input.value === 'https://codex.huixin.local/diff-check';
  });

  // 2) Close panel, then click a file link inside Pane 1 -> right panel opens and renders file bytes
  await page.evaluate(() => MH.panel.close());
  assert.equal(await page.locator('#app').getAttribute('data-panel'), 'closed');
  await pane1.locator('[data-action="th-open-file"]').first().click();
  await page.locator('#panel-slot').getByText('示例短片 V3 · 16 秒离线样片').waitFor();
  assert.equal(await page.locator('#app').getAttribute('data-panel'), 'open');

  // 3) Switching focus between Pane 0 and Pane 1 while open keeps panel open and moves active dock highlight
  await page.locator('#view .th-composer textarea').first().click();
  await page.waitForFunction(() => (document.querySelector('#panel-slot [data-pn-title]')?.textContent || '').includes('继续迭代'));
  assert.equal(await page.locator('#app').getAttribute('data-panel'), 'open');
  assert.equal(await page.locator('#view > .split-pane-dock').evaluate((el) => el.classList.contains('is-on')), true);
  assert.equal(await page.locator('#stage .split-pane > .split-pane-dock').evaluate((el) => el.classList.contains('is-on')), false);

  // Clicking Pane 1 dock button switches binding (does not close); second click closes; third click reopens
  await page.locator('#stage .split-pane > .split-pane-dock').click();
  await page.waitForFunction(() => (document.querySelector('#panel-slot [data-pn-title]')?.textContent || '').includes('示例视频'));
  assert.equal(await page.locator('#app').getAttribute('data-panel'), 'open');
  await page.locator('#stage .split-pane > .split-pane-dock').click();
  assert.equal(await page.locator('#app').getAttribute('data-panel'), 'closed');
  await page.locator('#stage .split-pane > .split-pane-dock').click();
  assert.equal(await page.locator('#app').getAttribute('data-panel'), 'open');

  // 4) Zero header overlap and narrow split composer send button stays visible inside card
  const geom = await page.evaluate(() => {
    const a = document.querySelector('#view .th-actions').getBoundingClientRect();
    const d = document.querySelector('#view > .split-pane-dock').getBoundingClientRect();
    const card = document.querySelector('#view .cmp-card').getBoundingClientRect();
    const send = document.querySelector('#view .cmp-send').getBoundingClientRect();
    return { actionsRight: a.right, dockLeft: d.left, cardBottom: card.bottom, sendBottom: send.bottom };
  });
  assert.ok(geom.actionsRight <= geom.dockLeft + 1, 'Pane 0 .th-actions must not overlap .split-pane-dock');
  assert.ok(geom.sendBottom <= geom.cardBottom + 1, 'Narrow split composer send button must not clip below .cmp-card');

  // 5) Team switching isolates split layouts per workspace and never corrupts localStorage.space
  const team = (id) => page.locator('#sidebar [data-action="space-open"][data-id="' + id + '"]');
  await team('team-dev').click();
  await page.locator('#view').getByText('优化示例实验小组前端交互正文').waitFor();
  assert.equal(await page.evaluate(() => MH.split.count()), 1);
  assert.equal(await page.locator('#stage .split-pane').count(), 0);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('mh-v05-prefs') || '{}').space), 'team-dev');

  // Team Dev creates its own split [dev-a | dev-b]; clicking dev-b in sidebar focuses Pane 1 without duplicating
  await page.evaluate(() => MH.split.openRight('#/task/dev-b'));
  await page.frameLocator('#stage .split-pane iframe').locator('.th-title').waitFor();
  assert.equal(await page.evaluate(() => MH.split.count()), 2);
  await page.locator('#sidebar .sb-row[data-session="dev-b"]').click();
  assert.equal(new URL(page.url()).hash, '#/task/dev-a');
  assert.equal(await page.evaluate(() => MH.split.focused()), 1);

  // Switch Team Dev -> Team Empty (#/home) -> Team Video -> Team Dev
  await team('team-empty').click();
  await page.locator('#view').getByText('示例资讯').first().waitFor();
  assert.equal(await page.locator('#stage .split-pane').count(), 0);

  await team('team-video').click();
  await page.locator('#view .th-title').waitFor();
  assert.equal(await page.evaluate(() => MH.split.count()), 2);
  assert.equal(await page.locator('#stage .split-pane iframe').getAttribute('data-hash'), '#/task/vid-review');

  await team('team-dev').click();
  await page.locator('#view .th-title').waitFor();
  assert.equal(await page.evaluate(() => MH.split.count()), 2);
  assert.equal(await page.locator('#stage .split-pane iframe').getAttribute('data-hash'), '#/task/dev-b');

  assert.deepEqual(errors, []);
});

test('secondary split pane forwards only its own SSE browser activity and rejects a stale member connection', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1520, height: 920 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [], connections = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (req.method() !== 'POST' || !pathname.endsWith('/browser/action')) return;
    const { op, expectedGeneration } = req.postDataJSON();
    if (op === 'enable') connections.push({ pathname, expectedGeneration });
  });
  await setupTeamSplitApp(context, page);

  // Hold the iframe's actual EventSource until both event observers are listening.
  const activity = { sessionId: 'lane-vid-review-ag', op: 'clickAt', generation: 'gen-vr-ag-1', revision: 2, at: Date.now() };
  const foreign = { ...activity, sessionId: 'lane-vid-main-codex', generation: 'gen-vm-1' };
  const release = Promise.withResolvers();
  await page.route(url => url.origin === origin && url.pathname === '/api/sessions/vid-review/events', async route => {
    assert.equal(route.request().resourceType(), 'eventsource');
    await release.promise;
    const messages = [foreign, { ...activity, text: 'private', url: 'https://example.invalid/path' }];
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'retry: 60000\n\n' + messages.map(msg => 'event: browser-activity\ndata: ' + JSON.stringify(msg) + '\n\n').join('')
    });
  }, { times: 1 });
  await page.evaluate(() => {
    window.receivedActivity = [];
    MH.on('browser:activity', data => window.receivedActivity.push(data));
    MH.split.openRight('#/task/vid-review');
  });
  const pane = page.frameLocator('#stage .split-pane iframe');
  const title = pane.locator('.th-title');
  await title.waitFor();
  const waitForControl = sessionId => page.waitForFunction(id => {
    const control = MH.split.remoteBrowserControl('vid-review');
    return control?.sessionId === id && control.reason === '';
  }, sessionId);
  await waitForControl('lane-vid-review-ag');
  await page.evaluate(() => { window.savedControl = MH.split.remoteBrowserControl('vid-review'); });
  await title.evaluate((_, { activity, foreign }) => {
    window.receivedActivity = [];
    MH.on('browser:activity', data => window.receivedActivity.push(data));
    // Even a message from the actual iframe must match its pane, parent and lane.
    const send = (sid, parentSessionId, data) => parent.postMessage({
      mhPane: 1, t: 'browserActivity', sid, data: { ...data, parentSessionId }
    }, location.origin);
    send('vid-main', 'vid-main', foreign);
    send('vid-review', 'vid-main', { ...activity, op: 'snapshot' });
    send('vid-review', 'vid-review', foreign);
  }, { activity, foreign });
  release.resolve();
  await page.waitForFunction(() => window.receivedActivity.some(data => data.sessionId === 'lane-vid-review-ag' && data.op === 'clickAt'));
  const expected = [{ ...activity, parentSessionId: 'vid-review' }];
  assert.deepEqual(await title.evaluate(() => window.receivedActivity), expected);
  assert.deepEqual(await page.evaluate(() => window.receivedActivity), expected);

  await pane.locator('.wsp-face').filter({ hasText: 'Codex' }).first().click();
  await waitForControl('lane-vid-review-codex');
  await assert.rejects(page.evaluate(() => window.savedControl.enable('gen-vr-ag-1')), /会话已变化|重新选择成员/);
  assert.deepEqual(connections, []);
  const result = await page.evaluate(() => MH.split.remoteBrowserControl('vid-review').enable('gen-vr-cx-1'));
  assert.equal(result.state.sessionId, 'lane-vid-review-codex');
  assert.deepEqual(connections, [{ pathname: '/api/sessions/lane-vid-review-codex/browser/action', expectedGeneration: 'gen-vr-cx-1' }]);
  assert.deepEqual(errors, []);
});
