'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://mh.invalid';

function longLines(prefix, count) {
  return Array.from({ length: count }, (_, i) => `${prefix} 第 ${i + 1} 段详细分析内容，用于模拟真实多轮长回复场景。`).join('\n\n');
}

test('multi-agent team thread provides live member rail, off-screen running jump pill, member focus filter, parallel lanes, and same-thread presence activity', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1480, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const project = 'C:/synthetic/team-ux';
  const engineAg = { id: 'antigravity', found: true, enabled: true, protocol: 'antigravity', capabilities: { executionModes: ['full'], mcp: true } };
  const engineCx = { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['full'], mcp: true } };
  const space = {
    id: 'team-ux', name: '示例开发小组', color: '#ea6e36', revision: 1, folders: [project], mode: 'free',
    members: [
      { id: 'm-ag', name: 'Antigravity', role: '前端 · 统筹', model: 'gemini-4-neon', engine: 'antigravity', color: '#3b82f6' },
      { id: 'm-cx', name: 'Codex', role: '后端 · 审查', model: 'gpt-5.4', engine: 'codex', color: '#ec4899' },
    ]
  };
  const now = Date.now();
  const sessions = {
    'grp-multi': {
      id: 'grp-multi', title: '你们两个帮我同时调研并实现方案', spaceId: 'team-ux', project,
      memberId: 'm-cx', engine: 'codex', groupTargetMode: 'single', busy: true, rev: 10,
      groupLanes: { 'm-ag': 'lane-ag', 'm-cx': 'lane-cx' },
      messages: [
        {
          id: 'u1', role: 'user', text: '你们两个一起帮我查资料并给出实现方案',
          groupTargetMode: 'all', groupRoundId: 'r1', createdAt: now - 300000
        },
        {
          id: 'a-ag-1', role: 'agent', engine: 'antigravity', memberId: 'm-ag', laneSessionId: 'lane-ag',
          memberSnapshot: { memberId: 'm-ag', name: 'Antigravity', engine: 'antigravity', role: '前端 · 统筹' },
          groupTurn: { roundId: 'r1', triggerUserMessageId: 'u1', targetMemberId: 'm-ag' },
          status: 'streaming', startedAt: now - 240000, createdAt: now - 240000,
          text: longLines('Antigravity 首轮实时输出', 24),
          execution: {
            items: [
              { id: 'it1', type: 'read', title: '读取 panel.js', status: 'completed' },
              { id: 'it2', type: 'read', title: '读取 thread.css', status: 'completed' },
              { id: 'it3', type: 'commandExecution', command: 'npm run check', status: 'completed' },
              { id: 'it4', type: 'commandExecution', command: 'node audit_plan.js', status: 'running' },
            ]
          }
        },
        {
          id: 'a-cx-1', role: 'agent', engine: 'codex', memberId: 'm-cx', laneSessionId: 'lane-cx',
          memberSnapshot: { memberId: 'm-cx', name: 'Codex', engine: 'codex', role: '后端 · 审查' },
          groupTurn: { roundId: 'r1', triggerUserMessageId: 'u1', targetMemberId: 'm-cx' },
          status: 'completed', startedAt: now - 230000, finishedAt: now - 160000, createdAt: now - 230000,
          text: longLines('Codex 首轮完整结论', 16)
        },
        {
          id: 'u2-cx', role: 'user', text: '@Codex 顺便帮我核对后端接口边界和并发安全',
          memberId: 'm-cx', mentionedMemberIds: ['m-cx'], groupTargetMode: 'single', groupRoundId: 'r2', createdAt: now - 120000
        },
        {
          id: 'a-cx-2', role: 'agent', engine: 'codex', memberId: 'm-cx', laneSessionId: 'lane-cx',
          memberSnapshot: { memberId: 'm-cx', name: 'Codex', engine: 'codex', role: '后端 · 审查' },
          groupTurn: { roundId: 'r2', triggerUserMessageId: 'u2-cx', targetMemberId: 'm-cx' },
          status: 'streaming', startedAt: now - 110000, createdAt: now - 110000,
          text: longLines('Codex 第二轮持续审查中', 14),
          execution: {
            items: [
              { id: 'cx1', type: 'read', title: '读取 relay.js', status: 'completed' }
            ]
          }
        }
      ]
    },
    'lane-ag': {
      id: 'lane-ag', parentSessionId: 'grp-multi', spaceId: 'team-ux', project, memberId: 'm-ag',
      engine: 'antigravity', busy: true, groupLane: { parentSessionId: 'grp-multi', memberId: 'm-ag' }, messages: []
    },
    'lane-cx': {
      id: 'lane-cx', parentSessionId: 'grp-multi', spaceId: 'team-ux', project, memberId: 'm-cx',
      engine: 'codex', busy: true, groupLane: { parentSessionId: 'grp-multi', memberId: 'm-cx' }, messages: []
    },
    'solo-1': {
      id: 'solo-1', title: '普通单聊任务', project, engine: 'codex', rev: 1,
      messages: [
        { id: 'su1', role: 'user', text: '单聊测试' },
        { id: 'sa1', role: 'agent', engine: 'codex', status: 'completed', text: '单聊回复' }
      ]
    }
  };

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: 'team-ux' }));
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
      if (/^sessions\/[^/]+\/artifacts$/.test(sub)) return route.fulfill({ json: { artifacts: [] } });
      if (/^sessions\/[^/]+\/changes$/.test(sub)) return route.fulfill({ json: { turns: [], files: [] } });
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.goto(origin + '/#/task/grp-multi', { timeout: 30000 });
  await page.locator('.th-mrail:not([hidden])').waitFor();

  // 1. Sticky member rail shows real live activity instead of generic/blank labels
  const railText = await page.locator('.th-mrail').textContent();
  assert.ok(railText.includes('全部'));
  assert.ok(railText.includes('Antigravity') && railText.includes('运行命令 · 4步'));
  assert.ok(railText.includes('Codex') && railText.includes('输出回复中'));

  // 2. Bottom presence bar shows real live activity (NOT repeated truncated thread title) and jumps in-thread
  await page.locator('.ws-presence.is-thread .wsp-who').first().waitFor();
  const presenceText = await page.locator('.ws-presence.is-thread .wsp-text').textContent();
  assert.ok(!presenceText.includes('正在做「你们两个'), 'same-thread presence must show live action instead of repeated title');
  assert.ok(presenceText.includes('运行命令 · 4步') || presenceText.includes('输出回复中'));
  assert.equal(await page.locator('.ws-presence.is-thread .wsp-who[data-action="ws-jump-member"]').count(), 2);

  // 3. When scrolled to bottom (Codex), off-screen running Antigravity surfaces in .th-live-float with jump & focus
  await page.evaluate(() => {
    const sc = document.querySelector('.th-scroll');
    sc.scrollTop = sc.scrollHeight;
    sc.dispatchEvent(new Event('scroll'));
  });
  await page.locator('.th-live-float:not([hidden]) .th-lf-pill').waitFor();
  const floatText = await page.locator('.th-live-float').textContent();
  assert.ok(floatText.includes('Antigravity') && floatText.includes('运行命令 · 4步'));

  // Clicking the jump button scrolls directly to Antigravity's LATEST active tail (not top!) and clears Antigravity from the off-screen pill
  await page.locator('.th-live-float .th-lf-jump[data-mid="a-ag-1"]').click();
  await page.waitForFunction(() => {
    const body = document.querySelector('.th-list [data-block="a-ag-1"] .am-body');
    const sr = document.querySelector('.th-scroll').getBoundingClientRect();
    const r = body.getBoundingClientRect();
    return r.top < sr.top && r.bottom > sr.top + 36 && r.bottom <= sr.bottom + 2;
  });
  await page.waitForFunction(() => !document.querySelector('.th-live-float [data-mid="a-ag-1"]') && !!document.querySelector('.th-live-float [data-mid="a-cx-2"]'));

  // Scrolling to the very TOP of Antigravity's multi-screen reply still flags its active tail as off-screen below (down)
  await page.evaluate(() => {
    const sc = document.querySelector('.th-scroll');
    sc.scrollTop = 0;
    sc.dispatchEvent(new Event('scroll'));
  });
  await page.locator('.th-live-float [data-mid="a-ag-1"]').waitFor();
  await page.locator('.th-live-float [data-mid="a-ag-1"]').click();
  await page.waitForFunction(() => {
    const body = document.querySelector('.th-list [data-block="a-ag-1"] .am-body');
    const sr = document.querySelector('.th-scroll').getBoundingClientRect();
    const r = body.getBoundingClientRect();
    return r.bottom > sr.top + 36 && r.bottom <= sr.bottom + 2;
  });

  // Historical completed reply jump preserves original top ('start') positioning
  await page.evaluate(() => MH.actions['th-steer-reply']({ dataset: { mid: 'a-cx-1' } }));
  await page.waitForFunction(() => {
    const el = document.querySelector('.th-list [data-block="a-cx-1"]');
    const sr = document.querySelector('.th-scroll').getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return Math.abs(r.top - (sr.top + 16)) <= 4;
  });

  // Clicking Codex's off-screen pill jumps back to Codex's latest progress at the bottom
  await page.locator('.th-live-float [data-mid="a-cx-2"]').waitFor();
  await page.locator('.th-live-float [data-mid="a-cx-2"]').click();
  await page.waitForFunction(() => {
    const body = document.querySelector('.th-list [data-block="a-cx-2"] .am-body');
    const sr = document.querySelector('.th-scroll').getBoundingClientRect();
    const r = body.getBoundingClientRect();
    return r.bottom > sr.top + 36 && r.bottom <= sr.bottom + 2;
  });

  // 4. Member Focus Mode: clicking Antigravity filters strictly to Antigravity + shared prompts (hiding Codex-only prompt & replies)
  await page.locator('.th-mr-tab[data-member="m-ag"]').click();
  await page.waitForFunction(() => document.querySelector('.thread')?.classList.contains('is-member-focus'));
  assert.equal(await page.locator('.th-list [data-block="a-ag-1"]').count(), 1);
  assert.equal(await page.locator('.th-list [data-block="u1"]').count(), 1);
  assert.equal(await page.locator('.th-list [data-block="u2-cx"]').count(), 0);
  assert.equal(await page.locator('.th-list [data-block="a-cx-1"]').count(), 0);
  assert.equal(await page.locator('.th-list [data-block="a-cx-2"]').count(), 0);
  // Composer recipient stays untouched on Codex
  assert.ok((await page.locator('.th-composer textarea').first().getAttribute('placeholder') || '').includes('Codex'));

  // When Codex finishes while user is focused on Antigravity, Codex pill shows fresh completion badge
  await page.evaluate(() => {
    const s = MH.model.session('grp-multi');
    const next = JSON.parse(JSON.stringify(s));
    next.rev += 1;
    const msg = next.messages.find((m) => m.id === 'a-cx-2');
    msg.status = 'completed';
    msg.finishedAt = Date.now();
    MH.model.sessions.splice(MH.model.sessions.findIndex((x) => x.id === 'grp-multi'), 1, next);
    MH.emit('session', next);
  });
  await page.locator('.th-mr-tab.is-fresh[data-member="m-cx"]').waitFor();
  assert.ok((await page.locator('.th-mr-tab[data-member="m-cx"]').textContent() || '').includes('刚完成'));

  // Clicking Codex switches focus to Codex (showing shared u1 + Codex-only u2-cx + Codex replies) and clears fresh badge
  await page.locator('.th-mr-tab[data-member="m-cx"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.th-list [data-block="a-cx-2"]').length === 1);
  assert.equal(await page.locator('.th-list [data-block="u1"]').count(), 1);
  assert.equal(await page.locator('.th-list [data-block="u2-cx"]').count(), 1);
  assert.equal(await page.locator('.th-list [data-block="a-ag-1"]').count(), 0);
  assert.equal(await page.locator('.th-mr-tab.is-fresh[data-member="m-cx"]').count(), 0);

  // 5. Parallel Side-by-Side Lanes Mode: both Antigravity and Codex visible concurrently in independent columns
  await page.locator('.th-mr-mode[data-action="th-layout-mode"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();
  assert.equal(await page.locator('.th-lanes .th-lane').count(), 2);
  assert.equal(await page.locator('.th-lane[data-lane-member="m-ag"] [data-block="a-ag-1"]').count(), 1);
  assert.equal(await page.locator('.th-lane[data-lane-member="m-ag"] [data-block="a-cx-2"]').count(), 0);
  assert.equal(await page.locator('.th-lane[data-lane-member="m-cx"] [data-block="a-cx-2"]').count(), 1);
  assert.equal(await page.locator('.th-lane[data-lane-member="m-cx"] [data-block="a-ag-1"]').count(), 0);

  // Clicking 专注 on Antigravity's lane header expands cleanly into Antigravity focus view
  await page.locator('.th-lane[data-lane-member="m-ag"] .th-lane-expand').click();
  await page.waitForFunction(() => document.querySelector('.th-lanes')?.hidden === true && document.querySelector('.thread')?.classList.contains('is-member-focus'));
  assert.equal(await page.locator('.th-list [data-block="a-ag-1"]').count(), 1);

  // Returning to lanes and narrowing viewport below 740px gracefully falls back to single column
  await page.locator('.th-mr-mode[data-action="th-layout-mode"]').click();
  await page.locator('.th-lanes:not([hidden])').waitFor();
  await page.setViewportSize({ width: 680, height: 860 });
  await page.waitForFunction(() => document.querySelector('.th-lanes')?.hidden === true && document.querySelector('.th-scroll')?.hidden === false);

  // 6. Personal 1-on-1 chat hides member rail, off-screen pill, and lanes completely
  await page.setViewportSize({ width: 1480, height: 860 });
  await page.evaluate(() => { location.hash = '#/task/solo-1'; });
  await page.locator('.th-list [data-block="sa1"]').waitFor();
  assert.equal(await page.locator('.th-mrail').evaluate((el) => el.hidden), true);
  assert.equal(await page.locator('.th-live-float').evaluate((el) => el.hidden), true);
  assert.equal(await page.locator('.th-lanes').evaluate((el) => el.hidden), true);

  assert.deepEqual(errors, []);
});
