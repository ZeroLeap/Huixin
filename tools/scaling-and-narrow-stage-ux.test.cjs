'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve(__dirname, '..');
const web = path.join(root, 'v05');
const origin = 'http://huixin-scale-ux.invalid';

const sampleMd = '# 香江，今夜不打烊\n\n门里是金牙哥的地盘，滑轮边的铁卷门拉下来一半。\n\n陆家荣反手按住阿弟的肩膀，心头一沉。\n';

test('Real Chrome: original 3-column proportions preserved and narrow composer stays crisp with zero deformation or overflow', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const projectA = 'C:/synthetic/novel-project';
  const engineCodex = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full', 'project'] }, auth: { status: 'ok' } };
  const engineAg = { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full', 'project'] }, auth: { status: 'ok' } };
  const modelsAg = [{ id: 'gemini-4-carbon-high', name: 'Gemini Carbon', supportedEfforts: ['low', 'high'], defaultEffort: 'high' }];
  const space = {
    id: 'team-novel', name: '小说创作', color: '#c9784e', revision: 2, order: 0,
    folders: [projectA], primaryFolder: projectA, mode: 'free', allowedModels: [],
    members: [
      { id: 'm-codex', name: 'Codex', model: 'gpt-5.4', engine: 'codex', color: '#39a385', shape: 'circle', role: '大纲' },
      { id: 'm-ag', name: 'Antigravity', model: 'gemini-4-carbon-high', engine: 'antigravity', color: '#4d7cfe', shape: 'squircle', role: '正文' },
    ],
  };
  const now = Date.now();
  const iso = (m) => new Date(now - m * 60000).toISOString();
  const messages = [];
  for (let i = 1; i <= 10; i++) {
    messages.push({ role: 'user', id: 'u' + i, text: '第 ' + i + ' 轮精修请求', createdAt: iso(20 - i) });
    messages.push({ role: 'agent', id: 'a' + i, engine: i % 2 ? 'codex' : 'antigravity', memberId: i % 2 ? 'm-codex' : 'm-ag', status: 'done', text: '第 ' + i + ' 轮回复正文内容。', createdAt: iso(20 - i) });
  }
  const session = {
    id: 's-novel', title: 'C · 成员群聊精修第一章', spaceId: 'team-novel', project: projectA,
    memberId: 'm-ag', engine: 'antigravity', model: 'gemini-4-carbon-high', effort: 'high',
    groupTargetMode: 'single', rev: 8, groupLanes: { 'm-codex': 'lane-c', 'm-ag': 'lane-a' },
    updatedAt: iso(1), lastActivityAt: iso(1), messages,
  };
  const laneC = { id: 'lane-c', parentSessionId: 's-novel', spaceId: 'team-novel', project: projectA, memberId: 'm-codex', engine: 'codex', messages: [] };
  const laneA = { id: 'lane-a', parentSessionId: 's-novel', spaceId: 'team-novel', project: projectA, memberId: 'm-ag', engine: 'antigravity', model: 'gemini-4-carbon-high', effort: 'high', messages: [] };
  const projects = { 'p-novel': { id: 'p-novel', path: projectA, label: '小说' } };

  await context.route('**/*', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [space] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: { 's-novel': session, 'lane-c': laneC, 'lane-a': laneA },
            spaces: { 'team-novel': space }, tasks: {}, workflows: {}, ui: {}, settings: { theme: 'light' }, projects,
            connections: { codex: engineCodex, antigravity: engineAg },
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: [session, laneC, laneA] } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(projects) } });
      if (sub === 'connections') return route.fulfill({ json: { connections: [engineCodex, engineAg] } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses: [engineCodex, engineAg] } });
      if (sub === 'models' || sub.startsWith('models/')) {
        return route.fulfill({ json: { status: 'ready', models: modelsAg, currentModel: 'gemini-4-carbon-high', currentEffort: 'high' } });
      }
      if (sub === 'sessions/s-novel') return route.fulfill({ json: session });
      if (sub === 'sessions/lane-c') return route.fulfill({ json: laneC });
      if (sub === 'sessions/lane-a') return route.fulfill({ json: laneA });
      if (sub === 'sessions/s-novel/files') return route.fulfill({ json: { path: '', items: [{ name: 'ch1.md', path: '小说/ch1.md', kind: 'file' }] } });
      if (sub === 'sessions/s-novel/file') return route.fulfill({ json: { path: '小说/ch1.md', kind: 'text', text: sampleMd, size: Buffer.byteLength(sampleMd), revision: 'abcd12340000' } });
      if (/artifacts$/.test(sub)) return route.fulfill({ json: { artifacts: [] } });
      if (/changes$/.test(sub)) return route.fulfill({ json: { turns: [], files: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', surface: 'cupertino', space: 'team-novel' }));
    localStorage.setItem('mh-v05-panel', JSON.stringify({ treeAsideOpen: false }));
  });

  await page.goto(origin + '/#/task/s-novel', { waitUntil: 'domcontentloaded' });
  await page.locator('.th-composer textarea').first().waitFor();
  await page.evaluate(() => {
    MH.panel.openFile({ ownerSessionId: 's-novel', path: '小说/ch1.md', source: 'workspace' }, { panelSessionId: 's-novel' });
  });
  await page.locator('.pv-stage.is-doc .art-md').waitFor();

  async function measure(label) {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
    const m = await page.evaluate(() => {
      const rect = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) };
      };
      const head = rect('.th-head');
      const headMain = rect('.th-head-main');
      const headActs = rect('.th-actions');
      const cmpCard = rect('.cmp-card');
      const cmpItems = [...document.querySelectorAll('.cmp-bar button, .cmp-bar .cmp-pill, .cmp-bar .cmp-context-meter, .cmp-bar .cmp-voice-btn, .cmp-bar .cmp-send')]
        .filter((el) => el.getBoundingClientRect().width > 0)
        .map((el) => { const b = el.getBoundingClientRect(); return { cls: el.className, cmp: el.dataset.cmp || '', l: Math.round(b.left), r: Math.round(b.right), w: Math.round(b.width) }; });
      const facesEl = document.querySelector('.wsp-faces');
      const cmpLeft = rect('.cmp-left');
      const cmpRight = rect('.cmp-right');
      return {
        fit: document.querySelector('.cmp')?.dataset.fit || '',
        sb: rect('#sidebar'),
        stage: rect('#stage'),
        panel: rect('#panel-slot'),
        cmpCard,
        cmpLeft,
        cmpRight,
        cmpSend: rect('.cmp-submit-slot'),
        sameRow: !!(cmpLeft && cmpRight && Math.abs((cmpLeft.t + cmpLeft.h / 2) - (cmpRight.t + cmpRight.h / 2)) <= 6),
        leftSendSameRow: !!(cmpLeft && rect('.cmp-submit-slot') && Math.abs((cmpLeft.t + cmpLeft.h / 2) - (rect('.cmp-submit-slot').t + rect('.cmp-submit-slot').h / 2)) <= 6),
        modelPillW: Math.round(document.querySelector('.cmp-pill[data-cmp="model"]')?.getBoundingClientRect().width || 0),
        headOverlap: !!(headMain && headActs && headMain.r > headActs.l + 1),
        headOutRight: !!(head && headActs && headActs.r > head.r + 1),
        cmpOvL: cmpCard ? cmpItems.filter((it) => it.l < cmpCard.l - 1) : [],
        cmpOvR: cmpCard ? cmpItems.filter((it) => it.r > cmpCard.r + 1) : [],
        facesScroll: facesEl ? facesEl.scrollLeft : 0,
        facesOverflow: facesEl ? Math.max(0, facesEl.scrollWidth - facesEl.clientWidth) : 0,
        presenceW: rect('.ws-presence')?.w || 0,
        presenceR: document.querySelector('.ws-presence') ? getComputedStyle(document.querySelector('.ws-presence')).borderTopLeftRadius : '',
        cardR: document.querySelector('.cmp-card') ? getComputedStyle(document.querySelector('.cmp-card')).borderTopLeftRadius : '',
      };
    });
    assert.equal(m.headOverlap, false, `${label}: .th-head-main must not overlap .th-actions`);
    assert.equal(m.headOutRight, false, `${label}: .th-actions must stay inside .th-head`);
    assert.equal(m.cmpOvL.length, 0, `${label}: composer controls must not overflow left edge (fit=${m.fit} card=${JSON.stringify(m.cmpCard)} ov=${JSON.stringify(m.cmpOvL)})`);
    assert.equal(m.cmpOvR.length, 0, `${label}: composer controls must not overflow right edge (fit=${m.fit} card=${JSON.stringify(m.cmpCard)} ov=${JSON.stringify(m.cmpOvR)})`);
    if (m.presenceW > 0 && m.cmpCard) {
      assert.equal(m.presenceR, m.cardR, `${label}: .ws-presence top radius (${m.presenceR}) must match .cmp-card (${m.cardR})`);
    }
    assert.equal(m.leftSendSameRow, true, `${label}: + button and send/stop button must stay aligned on the bottom action row`);
    if (m.cmpCard && m.cmpSend) {
      assert.ok(m.cmpCard.r - m.cmpSend.r <= 20, `${label}: send/stop button must anchor on right edge (${m.cmpSend.r} vs card right ${m.cmpCard.r})`);
    }
    return m;
  }

  // 1. Original 3-column proportions untouched at 1440px (sidebar 304px, default panel 520px)
  const m1440 = await measure('default-1440');
  assert.equal(m1440.sb.w, 304, `1440 default sidebar should stay original 304px, got ${m1440.sb.w}`);
  assert.equal(m1440.panel.w, 520, `1440 default panel should stay original 520px, got ${m1440.panel.w}`);
  assert.equal(m1440.sameRow, true, `default stage (${m1440.stage.w}px) keeps composer on ONE clean row`);
  assert.equal(m1440.facesOverflow, 0, 'Presence faces must not clip at default width');

  // 2. Narrow-medium stage (~350px, e.g. dragging right panel wider while keeping 3 columns):
  //    Composer MUST stay on ONE crisp single row (zero premature 2-row deformation!)
  const dragPanel = async (dx) => {
    const box = await page.locator('.panel-resizer').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + dx, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(120);
  };
  await dragPanel(-134); // stage ~350px
  const m350 = await measure('narrow-350');
  assert.ok(m350.stage.w >= 330 && m350.stage.w <= 375, `expected ~350px stage, got ${m350.stage.w}`);
  assert.equal(m350.sameRow, true, `350px stage must keep composer on ONE clean row (fit=${m350.fit}, left=${JSON.stringify(m350.cmpLeft)}, right=${JSON.stringify(m350.cmpRight)})`);
  assert.ok(m350.modelPillW >= 76, `350px stage model pill must stay readable >= 76px, got ${m350.modelPillW}`);
  assert.equal(m350.facesOverflow, 0, '350px stage presence bar must have zero clipping');

  // 3. Tighter narrow stage (~288px): cleanly transitions to balanced left-aligned 2-row toolbar with full readable model
  await dragPanel(-40);
  const m288 = await measure('narrow-288');
  assert.ok(m288.modelPillW >= 100, `288px stage structured 2-row layout must keep full readable model pill >= 100px, got ${m288.modelPillW}`);
  assert.equal(m288.facesOverflow, 0, '288px stage presence bar must have zero clipping');
  assert.ok(m288.cmpRight.l <= m288.cmpLeft.l + 4, `288px stage model row must left-align cleanly with + button (${m288.cmpRight.l} vs ${m288.cmpLeft.l})`);

  // 4. Extreme 272px floor (including multi-line text & active voice loading pill):
  //    Clean balanced 2-row layout (fit=5), left-aligned selector row, ZERO border bleeding or clipped faces
  await dragPanel(-260);
  await page.locator('.th-composer textarea').fill('陆家荣刚松了半口气，主动迎上去：“这位大哥，酒是我砸的，没带钱，劳驾把我们哥俩扣下慢慢谈……”');
  const mFloor = await measure('extreme-272-floor');
  assert.equal(mFloor.facesScroll, 0, 'Presence faces must not left-slice inactive members at 272px floor');
  assert.equal(mFloor.facesOverflow, 0, `Presence faces must not clip right icon at 272px floor (overflow=${mFloor.facesOverflow})`);
  if (mFloor.fit === '5') {
    assert.ok(mFloor.cmpRight.l <= mFloor.cmpLeft.l + 4, `fit=5 model row must left-align cleanly with + button (${mFloor.cmpRight.l} vs ${mFloor.cmpLeft.l})`);
  }

  await page.evaluate(() => {
    const btn = document.querySelector('.cmp-voice-btn');
    if (btn) {
      btn.className = 'cmp-voice-btn is-active is-connecting';
      btn.innerHTML = '<span class="cmp-voice-wave"><i></i><i></i><i></i><i></i></span><span class="cmp-voice-status">加载中…</span>';
      window.dispatchEvent(new Event('resize'));
    }
  });
  await measure('extreme-272-voice-loading');
  assert.deepEqual(errors, []);
});
