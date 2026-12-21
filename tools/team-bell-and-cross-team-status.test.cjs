'use strict';
// Verifies unified Team & Personal Notification Bell, cross-mode/cross-team status indicators,
// team child-lane unread tracking, 4-tab notification popover with 全部已读 & 1-click jump,
// mode switcher badges/dropdown counts, and subtle non-disruptive background toasts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');

const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const web = path.resolve(__dirname, '../v05');
const origin = 'http://huixin.invalid';
const readV05 = (rel) => fs.readFileSync(path.join(web, rel), 'utf8');

test('model.js M.activityAt, M.isUnread, M.sessionStatus and M.markAllSeen track team group child lanes accurately', () => {
  const seenPatches = [];
  const emitted = [];
  let flushTimer = null;
  const MH = {
    esc: String,
    rich: String,
    icon: () => '',
    tile: () => '',
    sym: () => '',
    engineName: String,
    effortLabel: String,
    modeLabel: String,
    duration: String,
    tokens: String,
    promptTokens: () => 0,
    basename: String,
    emit: (evt, data) => emitted.push([evt, data]),
    on: () => () => {},
    state: { space: 'sp_a' },
    api: {
      get: async () => ({}),
      post: async () => ({}),
      patch: async (url, body) => { seenPatches.push({ url, body }); return {}; },
      del: async () => ({}),
      qs: () => '',
    },
  };
  const ctx = {
    window: { MH },
    MH,
    document: { hidden: false, addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    URL: { createObjectURL: () => '', revokeObjectURL: () => {} },
    Number, Date, Set, Map, WeakMap, Math, Object, Array, String, Boolean, JSON, Promise, RegExp, Error,
    setTimeout: (fn) => { flushTimer = fn; return 1; },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    performance: { now: () => 1000 },
    console,
  };
  vm.runInNewContext(readV05('js/model.js'), ctx);
  const M = MH.model;
  M.kick = () => {};

  const t1 = '2026-12-16T04:00:00.000Z';
  const t2 = '2026-12-16T05:00:00.000Z';
  const t3 = '2026-12-16T05:05:00.000Z';

  // Team group parent whose own messages only have the user prompt, while child lane completed at t2
  const parentTeam = {
    id: 's_team_grp',
    spaceId: 'sp_video',
    title: '并行字幕核对',
    lastActivityAt: t1,
    groupLanes: { m_a: 'lane_a' },
    messages: [{ id: 'u1', role: 'user', text: '@全体 核对字幕' }],
  };
  const childLane = {
    id: 'lane_a',
    parentSessionId: 's_team_grp',
    spaceId: 'sp_video',
    lastActivityAt: t2,
    messages: [{ id: 'a1', role: 'agent', status: 'completed', engine: 'codex', text: '核对完成' }],
  };
  // Team parent with own failed latest message must NOT falsely claim unread completion from an older child
  const parentFailed = {
    id: 's_team_fail',
    spaceId: 'sp_news',
    title: '失败团队任务',
    lastActivityAt: t3,
    messages: [{ id: 'a2', role: 'agent', status: 'failed', engine: 'claude', error: '500' }],
  };
  const oldDoneChild = {
    id: 'lane_old_done',
    parentSessionId: 's_team_fail',
    spaceId: 'sp_news',
    lastActivityAt: t1,
    messages: [{ id: 'a0', role: 'agent', status: 'completed', engine: 'codex', text: 'old' }],
  };
  const personalDone = {
    id: 's_p_done',
    spaceId: null,
    title: '个人完成任务',
    lastActivityAt: t2,
    messages: [{ id: 'ap1', role: 'agent', status: 'completed', engine: 'antigravity', text: 'done' }],
  };

  M.sessions = [parentTeam, parentFailed, personalDone];
  M.children.set(childLane.id, childLane);
  M.children.set(oldDoneChild.id, oldDoneChild);
  M.ui = { seen: { s_team_grp: t1 }, dismissed: {} };

  assert.equal(M.activityAt(parentTeam), t2, 'parent activityAt must advance to latest child lane activity');
  assert.equal(M.sessionStatus(parentTeam).key, 'done', 'parent with completed child lane reports done');
  assert.equal(M.isUnread(parentTeam), true, 'parent becomes unread when child lane completes after seenAt');
  assert.equal(M.isUnread(parentFailed), false, 'failed parent must not be misclassified as unread completion');
  assert.equal(M.isUnread(personalDone), true);

  emitted.length = 0;
  const count = M.markAllSeen(['s_team_grp', 's_p_done']);
  assert.ok(count >= 2);
  assert.equal(M.isUnread(parentTeam), false, 'markAllSeen clears team child-lane unread');
  assert.equal(M.isUnread(personalDone), false, 'markAllSeen clears personal unread');
  assert.equal(emitted.filter(([e]) => e === 'seen').length, 1, 'markAllSeen emits a single batched seen event');

  // Flush debounced PATCH /api/ui
  assert.equal(typeof flushTimer, 'function');
  flushTimer();
  assert.equal(seenPatches.length, 1);
  assert.equal(seenPatches[0].url, '/api/ui');
  assert.ok(seenPatches[0].body.seen.s_team_grp >= t2, 'root team session stamped >= latest child activity');
  assert.ok(seenPatches[0].body.seen.lane_a >= t2, 'child lane also stamped seen when clearing root');
  assert.ok(seenPatches[0].body.seen.s_p_done >= t2, 'personal session stamped >= activity');

  // Clock-skew guard: when server activityAt is ahead of client clock, markSeen stamps >= futureAct
  const futureAct = new Date(Date.now() + 120_000).toISOString();
  const skewed = {
    id: 's_skew_fail', title: '时钟超前失败', spaceId: null, project: 'D:/synthetic/Huixin',
    engine: 'codex', updatedAt: futureAct, lastActivityAt: futureAct,
    messages: [{ id: 'a_sk', role: 'agent', engine: 'codex', status: 'failed', error: 'skew' }],
  };
  M.sessions.push(skewed);
  M.markSeen('s_skew_fail');
  assert.ok(M.ui.seen.s_skew_fail >= futureAct, 'markSeen stamps max(now, activityAt) to prevent clock-skew ghost');
});

function createBrowserWorld() {
  const now = Date.now();
  const isoAgo = (mins) => new Date(now - mins * 60_000).toISOString();
  const staleNov02 = '2026-11-02T00:25:21.000Z';

  const engines = [
    { id: 'codex', found: true, enabled: true, protocol: 'codex', capabilities: { executionModes: ['project', 'full'] } },
    { id: 'antigravity', found: true, enabled: true, protocol: 'acp', capabilities: { executionModes: ['project', 'full'] } },
    { id: 'claude', found: true, enabled: true, protocol: 'claude', capabilities: { executionModes: ['project', 'full'] } },
  ];
  const projects = {
    p_huixin: { id: 'p_huixin', path: 'D:/synthetic/Huixin', label: '彗心工作台' },
    p_video: { id: 'p_video', path: 'D:/synthetic/MediaDemo', label: '示例创作' },
    p_game: { id: 'p_game', path: 'D:/synthetic/GameDemo', label: '示例游戏' },
    p_news: { id: 'p_news', path: 'D:/synthetic/NewsDemo', label: '示例资讯' },
  };
  const spaces = {
    sp_fullstack: {
      id: 'sp_fullstack', name: '示例开发小组', color: '#3B74B8', revision: 1, order: 0,
      folders: ['D:/synthetic/Huixin'], primaryFolder: 'D:/synthetic/Huixin', mode: 'free',
      members: [
        { id: 'm_fs_cx', name: 'Codex', engine: 'codex', model: 'gpt-5', color: '#2D9676', shape: 'circle' },
        { id: 'm_fs_ag', name: 'Antigravity', engine: 'antigravity', model: 'gemini-4', color: '#5B6AD0', shape: 'squircle' },
      ],
    },
    sp_video: {
      id: 'sp_video', name: '示例创作', color: '#C57B2E', revision: 1, order: 1,
      folders: ['D:/synthetic/MediaDemo'], primaryFolder: 'D:/synthetic/MediaDemo', mode: 'free',
      members: [
        { id: 'm_vd_cx', name: '剪辑师', engine: 'codex', model: 'gpt-5', color: '#2D9676', shape: 'circle' },
        { id: 'm_vd_cl', name: '编剧', engine: 'claude', model: 'claude-4', color: '#D16B47', shape: 'pill' },
      ],
    },
    sp_game: {
      id: 'sp_game', name: '示例游戏小组--示例游戏', color: '#3D8B68', revision: 1, order: 2,
      folders: ['D:/synthetic/GameDemo'], primaryFolder: 'D:/synthetic/GameDemo', mode: 'mention',
      members: [
        { id: 'm_gm_ag', name: '主美', engine: 'antigravity', model: 'gemini-4', color: '#5B6AD0', shape: 'squircle' },
      ],
    },
    sp_news: {
      id: 'sp_news', name: '示例资讯', color: '#835BB0', revision: 1, order: 3,
      folders: ['D:/synthetic/NewsDemo'], primaryFolder: 'D:/synthetic/NewsDemo', mode: 'mention',
      members: [
        { id: 'm_nw_cl', name: '编辑', engine: 'claude', model: 'claude-4', color: '#D16B47', shape: 'circle' },
      ],
    },
  };

  const sessions = {
    // Active Team A conversation (seen, idle/done)
    s_fs_active: {
      id: 's_fs_active', title: '架构重构方案', spaceId: 'sp_fullstack', project: 'D:/synthetic/Huixin',
      memberId: 'm_fs_cx', engine: 'codex', rev: 2, busy: false,
      updatedAt: isoAgo(15), lastActivityAt: isoAgo(15),
      messages: [
        { id: 'u_fs1', role: 'user', text: '梳理重构清单' },
        { id: 'a_fs1', role: 'agent', engine: 'codex', memberId: 'm_fs_cx', status: 'completed', text: '重构清单已整理完毕' },
      ],
    },
    // Team B (示例创作): 1 pending approval
    s_video_wait: {
      id: 's_video_wait', title: '导出4K成片权限确认', spaceId: 'sp_video', project: 'D:/synthetic/MediaDemo',
      memberId: 'm_vd_cx', engine: 'codex', rev: 4, busy: true,
      updatedAt: isoAgo(1), lastActivityAt: isoAgo(1),
      messages: [
        { id: 'u_vw1', role: 'user', text: '渲染导出4K视频' },
        {
          id: 'a_vw1', role: 'agent', engine: 'codex', memberId: 'm_vd_cx', status: 'streaming', text: '准备执行 ffmpeg 渲染',
          approvals: [{ id: 'ap_ffmpeg_1', status: 'pending', command: 'ffmpeg -i cut.mp4 final_4k.mp4' }],
        },
      ],
    },
    // Team B (示例创作): 1 running session
    s_video_run: {
      id: 's_video_run', title: '字幕核对', spaceId: 'sp_video', project: 'D:/synthetic/MediaDemo',
      memberId: 'm_vd_cl', engine: 'claude', rev: 3, busy: true,
      updatedAt: isoAgo(2), lastActivityAt: isoAgo(2),
      messages: [
        { id: 'u_vr1', role: 'user', text: '核对中英字幕时间轴' },
        { id: 'a_vr1', role: 'agent', engine: 'claude', memberId: 'm_vd_cl', status: 'streaming', text: '正在校对第 12 段字幕…' },
      ],
    },
    // Team B (示例创作): 1 unread completed via child lane!
    s_video_lane_done: {
      id: 's_video_lane_done', title: '片头分镜并行审稿', spaceId: 'sp_video', project: 'D:/synthetic/MediaDemo',
      memberId: 'm_vd_cx', engine: 'codex', rev: 5, busy: false,
      groupLanes: { m_vd_cx: 'lane_vd_done' },
      updatedAt: isoAgo(20), lastActivityAt: isoAgo(20),
      messages: [{ id: 'u_vld1', role: 'user', text: '@全体 审一下片头分镜' }],
    },
    lane_vd_done: {
      id: 'lane_vd_done', parentSessionId: 's_video_lane_done', spaceId: 'sp_video', project: 'D:/synthetic/MediaDemo',
      memberId: 'm_vd_cx', engine: 'codex', rev: 6, busy: false,
      updatedAt: isoAgo(3), lastActivityAt: isoAgo(3),
      messages: [{ id: 'a_vld1', role: 'agent', engine: 'codex', memberId: 'm_vd_cx', status: 'completed', text: '片头分镜审核完成' }],
    },
    // Team C (示例游戏小组--示例游戏): 1 unread completed
    s_game_done: {
      id: 's_game_done', title: '战争迷雾着色器优化', spaceId: 'sp_game', project: 'D:/synthetic/GameDemo',
      memberId: 'm_gm_ag', engine: 'antigravity', rev: 3, busy: false,
      updatedAt: isoAgo(4), lastActivityAt: isoAgo(4),
      messages: [
        { id: 'u_gd1', role: 'user', text: '优化迷雾渲染帧率' },
        { id: 'a_gd1', role: 'agent', engine: 'antigravity', memberId: 'm_gm_ag', status: 'completed', text: '帧率已提升至 120 FPS' },
      ],
    },
    // Team D (示例资讯): 1 unseen failed
    s_news_fail: {
      id: 's_news_fail', title: '晚报抓取脚本排查', spaceId: 'sp_news', project: 'D:/synthetic/NewsDemo',
      memberId: 'm_nw_cl', engine: 'claude', rev: 3, busy: false,
      updatedAt: isoAgo(5), lastActivityAt: isoAgo(5),
      messages: [
        { id: 'u_nf1', role: 'user', text: '跑一遍今日抓取' },
        { id: 'a_nf1', role: 'agent', engine: 'claude', memberId: 'm_nw_cl', status: 'failed', error: 'timeout' },
      ],
    },
    // Personal: 1 unread completed
    s_personal_done: {
      id: 's_personal_done', title: '性能优化总结', spaceId: null, project: 'D:/synthetic/Huixin',
      engine: 'antigravity', rev: 2, busy: false,
      updatedAt: isoAgo(6), lastActivityAt: isoAgo(6),
      messages: [
        { id: 'u_pd1', role: 'user', text: '总结首屏优化结果' },
        { id: 'a_pd1', role: 'agent', engine: 'antigravity', status: 'completed', text: '首屏渲染耗时下降 62%' },
      ],
    },
    // Personal: 1 running
    s_personal_run: {
      id: 's_personal_run', title: '接口联调排查', spaceId: null, project: 'D:/synthetic/Huixin',
      engine: 'codex', rev: 2, busy: true,
      updatedAt: isoAgo(7), lastActivityAt: isoAgo(7),
      messages: [
        { id: 'u_pr1', role: 'user', text: '检查鉴权头' },
        { id: 'a_pr1', role: 'agent', engine: 'codex', status: 'streaming', text: '正在检查网关日志…' },
      ],
    },
    // Personal: ancient Nov 02 completed session (must NOT pollute bell or counts!)
    s_personal_stale: {
      id: 's_personal_stale', title: '历史旧会话 2026-11-02', spaceId: null, project: 'D:/synthetic/Huixin',
      engine: 'codex', rev: 1, busy: false,
      updatedAt: staleNov02, lastActivityAt: staleNov02,
      messages: [
        { id: 'u_ps1', role: 'user', text: 'old' },
        { id: 'a_ps1', role: 'agent', engine: 'codex', status: 'completed', text: 'old reply' },
      ],
    },
  };

  const tasks = [
    { id: 'tk_video_run', sessionId: 's_video_run', status: 'running', engine: 'claude', createdAt: isoAgo(2), startedAt: isoAgo(2) },
    { id: 'tk_personal_run', sessionId: 's_personal_run', status: 'running', engine: 'codex', createdAt: isoAgo(7), startedAt: isoAgo(7) },
  ];

  const ui = {
    seen: {
      s_fs_active: isoAgo(10),
      s_video_lane_done: isoAgo(18),
    },
    dismissed: {},
  };

  return { engines, projects, spaces, sessions, tasks, ui, isoAgo };
}

async function mountWorld(page, world, initSpace = 'sp_fullstack', initPrefsExtra = null) {
  const uiPatches = [];
  const sessionPatches = [];
  const settingsPatches = [];
  const modelRefreshes = [];
  await page.route('**/*', (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      if (sub === 'health') return route.fulfill({ json: { ok: true, noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: ['folders'] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: Object.values(world.spaces) } });
      if (sub === 'state') {
        const taskDict = Object.fromEntries(world.tasks.map((t) => [t.id, t]));
        return route.fulfill({
          json: {
            sessions: world.stateSessions || world.sessions,
            spaces: world.spaces,
            tasks: taskDict,
            workflows: {},
            ui: world.ui,
            settings: world.settings || { defaultEngine: 'codex' },
            projects: world.projects,
            teams: world.relayTeams || {},
            connections: Object.fromEntries(world.engines.map((e) => [e.id, e])),
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(world.sessions) } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: world.tasks } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: world.engines } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses: world.engines } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(world.projects) } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      if (sub === 'settings' && req.method() === 'PATCH') {
        const body = req.postDataJSON();
        settingsPatches.push(body);
        world.settings = Object.assign({}, world.settings || { defaultEngine: 'codex' }, body);
        return route.fulfill({ json: world.settings });
      }
      if (sub === 'ui' && req.method() === 'PATCH') {
        const body = req.postDataJSON();
        uiPatches.push(body);
        if (body && body.seen) Object.assign(world.ui.seen, body.seen);
        return route.fulfill({ json: { ok: true } });
      }
      const mRefresh = /^engines\/([^/]+)\/models\/refresh$/.exec(sub);
      if (mRefresh && req.method() === 'POST') {
        const body = req.postDataJSON();
        modelRefreshes.push({ engine: mRefresh[1], body });
        return route.fulfill({ json: { engine: mRefresh[1], status: 'ready', models: [] } });
      }
      const mSwitch = /^antigravity\/accounts\/([^/]+)\/switch$/.exec(sub);
      if (mSwitch && req.method() === 'POST') {
        return route.fulfill({ json: { ok: true, activeId: mSwitch[1], verifiedEmail: 'pro@example.com', accounts: [{ id: mSwitch[1], email: 'pro@example.com', active: true }] } });
      }
      const m = /^sessions\/([^/]+)$/.exec(sub);
      if (m && world.sessions[m[1]]) {
        if (req.method() === 'PATCH') {
          const body = req.postDataJSON();
          sessionPatches.push({ id: m[1], body });
          world.sessions[m[1]] = Object.assign({}, world.sessions[m[1]], body);
        }
        return route.fulfill({ json: world.sessions[m[1]] });
      }
      return route.fulfill({ json: {} });
    }
    const file = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(web + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  await page.addInitScript(({ sp, extra }) => {
    if (!localStorage.getItem('mh-v05-prefs')) {
      localStorage.setItem('mh-v05-prefs', JSON.stringify(Object.assign({ theme: 'light', space: sp, lastSpace: sp }, extra || {})));
    }
  }, { sp: initSpace, extra: initPrefsExtra });

  return { uiPatches, sessionPatches, settingsPatches, modelRefreshes };
}

test('Team mode bell header, live team row badges, mode switcher counts, 4-tab popover, 全部已读 and 1-click cross-team/cross-mode jump', {
  timeout: 90000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const world = createBrowserWorld();
  await mountWorld(page, world, 'sp_fullstack');
  await page.goto(origin + '/#/task/s_fs_active', { waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar .sp-head .sb-notify-btn').waitFor();

  // 1. Team mode header has sleek minimalist [🔔•] bell right beside [🔍] (single 7px dot, ZERO noisy numeric badge)
  const bell = page.locator('#sidebar .sp-head .sb-notify-btn');
  assert.equal(await bell.isVisible(), true);
  assert.equal(await bell.getAttribute('data-notify-count'), '5');
  assert.equal(await bell.locator('.sb-msg-dot.is-wait').count(), 1, 'bell displays single subtle amber dot when pending approval exists');
  assert.equal(await bell.locator('.sb-notify-count').count(), 0, 'bell never renders chunky numeric red sticker');
  // Bell sits right to the left of Search inside .sb-head-acts with identical dimensions
  const headerGeom = await page.evaluate(() => {
    const b = document.querySelector('#sidebar .sp-head .sb-notify-btn').getBoundingClientRect();
    const s = document.querySelector('#sidebar .sp-head [data-action="open-palette"]').getBoundingClientRect();
    return { bellRight: b.right, searchLeft: s.left, sameRow: Math.abs(b.top - s.top) < 2, sameH: Math.abs(b.height - s.height) < 2, sameW: Math.abs(b.width - s.width) < 2 };
  });
  assert.ok(headerGeom.bellRight <= headerGeom.searchLeft + 1, 'bell sits directly beside search');
  assert.equal(headerGeom.sameRow, true);
  assert.equal(headerGeom.sameH, true);
  assert.equal(headerGeom.sameW, true);

  // 2. Team list rows show AT MOST ONE whisper-quiet status cue per inactive team (zero capsule badges!)
  const videoRow = page.locator('#sidebar .sp-team[data-id="sp_video"]');
  assert.equal(await videoRow.locator('.sp-team-badge').count(), 0, 'no chunky pill badges on team rows');
  assert.equal(await videoRow.locator('.sp-team-cue').count(), 1, 'exactly one right-aligned cue on Video team row');
  assert.equal(await videoRow.locator('.sp-team-cue.is-run .spinner').count(), 1, 'running team row prioritizes subtle spinner');
  assert.equal(await videoRow.getAttribute('data-team-wait'), '1');
  assert.equal(await videoRow.getAttribute('data-team-running'), '1');
  assert.equal(await videoRow.getAttribute('data-team-unread'), '1');

  const gameRow = page.locator('#sidebar .sp-team[data-id="sp_game"]');
  assert.equal(await gameRow.locator('.sp-team-cue.is-unread').count(), 1, 'unread completed team shows single warm-copper dot');
  assert.equal(await gameRow.getAttribute('data-team-unread'), '1');

  const newsRow = page.locator('#sidebar .sp-team[data-id="sp_news"]');
  assert.equal(await newsRow.locator('.sp-team-cue.is-err').count(), 1, 'recent failed team shows single muted rose dot');
  assert.equal(await newsRow.getAttribute('data-team-failed'), '1');

  // 3. Mode switcher button (`团队 v`) shows compact dot only (no numeric badge, no bright red) and sleek 256px dropdown
  const switcherBtn = page.locator('#sidebar [data-action="space-switcher"]');
  assert.equal(await switcherBtn.locator('.ws-title-dot.is-unread').count(), 1, 'switcher button signals Personal unread activity');
  assert.equal(await switcherBtn.locator('.ws-title-n').count(), 0, 'no bulky number badge next to mode title');
  await switcherBtn.click();
  await page.locator('.ws-menu').waitFor();
  const menuInfo = await page.locator('.ws-menu').evaluate((el) => ({
    width: Math.round(el.getBoundingClientRect().width),
    text: el.textContent,
    pills: el.querySelectorAll('.ws-mi-pill, .ws-mi-wait').length,
    cues: el.querySelectorAll('.ws-mi-cue').length,
  }));
  assert.ok(menuInfo.width <= 264, `mode switcher dropdown stays compact (${menuInfo.width}px)`);
  assert.equal(menuInfo.pills, 0, 'zero capsule soup inside mode switcher dropdown');
  assert.equal(menuInfo.cues, 1, 'inactive mode gets at most one quiet cue while active mode shows only checkmark');
  assert.doesNotMatch(menuInfo.text, /对话 · |团队 · /, 'never duplicates mode name inside description');
  assert.match(menuInfo.text, /1 项运行中 · 1 条未读/);
  assert.match(menuInfo.text, /1 项待审批 · 1 项运行中/);
  assert.match(menuInfo.text, /管理团队/);
  await page.keyboard.press('Escape');

  // 4. Open Notification Bell Popover in Team mode -> verify Linear editorial layout, priority order, 4 underline tabs
  await bell.click();
  const pop = page.locator('#notify-pop');
  await pop.waitFor();
  const popBounds = await pop.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: Math.round(r.width), vw: window.innerWidth, vh: window.innerHeight };
  });
  assert.ok(popBounds.left >= 0 && popBounds.right <= popBounds.vw && popBounds.bottom <= popBounds.vh, 'popover fits inside viewport');
  assert.ok(popBounds.width <= 384, `popover stays compact (${popBounds.width}px)`);
  assert.equal((await pop.locator('.np-head-title').textContent()).trim(), '通知');
  assert.equal(await pop.locator('.np-head-sub').count(), 0, 'no cluttered header subtitle');
  assert.equal(await pop.locator('.np-badge').count(), 0, 'no bordered status pills');

  // Verify exact priority ordering: 1. waiting -> 2. failed -> 3. unread done -> 4. running
  const rowOrder = await pop.locator('.np-row').evaluateAll((els) => els.map((e) => ({
    session: e.dataset.session,
    kind: e.dataset.kind,
    status: e.querySelector('.np-status')?.textContent?.trim(),
    source: e.querySelector('.np-source')?.textContent?.trim(),
    hasTile: !!e.querySelector('.np-tile .tile'),
    hasTime: !!e.querySelector('.np-time')?.textContent?.trim(),
  })));
  assert.equal(rowOrder.length, 7, 'stale Nov 02 session excluded; all 7 active/unread/actionable sessions included');
  assert.equal(rowOrder[0].session, 's_video_wait');
  assert.equal(rowOrder[0].status, '待审批');
  assert.equal(rowOrder[0].source, '示例创作');
  assert.equal(rowOrder[1].session, 's_news_fail');
  assert.equal(rowOrder[1].status, '失败');
  assert.equal(rowOrder[1].source, '示例资讯');
  const doneSlice = rowOrder.slice(2, 5);
  assert.ok(doneSlice.every((r) => r.kind === 'done' && r.status === '已完成'));
  assert.deepEqual(doneSlice.map((r) => r.session).sort(), ['s_game_done', 's_personal_done', 's_video_lane_done']);
  const runSlice = rowOrder.slice(5, 7);
  assert.ok(runSlice.every((r) => r.kind === 'running' && r.status === '进行中'));
  assert.ok(rowOrder.every((r) => r.hasTile && r.hasTime), 'every row renders agent icon and relative time');

  // Verify tab counts: 全部 7 | 待处理 2 | 团队 5 | 个人 2
  assert.equal((await pop.locator('[data-notify-tab="all"] .np-tab-n').textContent()).trim(), '7');
  assert.equal((await pop.locator('[data-notify-tab="action"] .np-tab-n').textContent()).trim(), '2');
  assert.equal((await pop.locator('[data-notify-tab="team"] .np-tab-n').textContent()).trim(), '5');
  assert.equal((await pop.locator('[data-notify-tab="personal"] .np-tab-n').textContent()).trim(), '2');

  // Test filtering across all 4 tabs
  await pop.locator('[data-notify-tab="action"]').click();
  assert.deepEqual(await pop.locator('.np-row').evaluateAll((els) => els.map((e) => e.dataset.session)), ['s_video_wait', 's_news_fail']);
  await pop.locator('[data-notify-tab="team"]').click();
  assert.equal(await pop.locator('.np-row').count(), 5);
  await pop.locator('[data-notify-tab="personal"]').click();
  assert.deepEqual(await pop.locator('.np-row').evaluateAll((els) => els.map((e) => e.dataset.session)), ['s_personal_done', 's_personal_run']);
  assert.match(await pop.locator('.np-row[data-session="s_personal_done"] .np-source').textContent(), /个人 · 彗心工作台/);
  await pop.locator('[data-notify-tab="all"]').click();
  assert.equal(await pop.locator('.np-row').count(), 7);

  // 5. Single-row hover dismiss (`✓`) clears one notification WITHOUT navigating away or closing popover!
  const gameNotifyRow = pop.locator('.np-row[data-session="s_game_done"]');
  await gameNotifyRow.hover();
  await gameNotifyRow.locator('[data-action="notify-dismiss"]').click();
  assert.equal(await pop.isVisible(), true, 'single-row dismiss keeps popover open');
  assert.equal(new URL(page.url()).hash, '#/task/s_fs_active', 'single-row dismiss does not navigate away');
  assert.equal(await pop.locator('.np-row[data-session="s_game_done"]').count(), 0, 'dismissed row removed immediately');
  assert.equal(await gameRow.locator('.sp-team-cue').count(), 0, 'Game team row unread dot cleared immediately');

  // 6. Click `全部已读` -> clears ALL remaining dismissable items (completed AND failed!) while preserving live approval & running
  const readAllBtn = pop.locator('[data-action="notify-mark-all-read"]');
  assert.equal(await readAllBtn.isDisabled(), false);
  await readAllBtn.click();
  assert.equal(await readAllBtn.isDisabled(), true, '全部已读 disables once all dismissable items (done + failed) are cleared');
  assert.equal(await pop.locator('.np-row[data-kind="done"]').count(), 0, 'all unread completions cleared');
  assert.equal(await pop.locator('.np-row[data-kind="failed"]').count(), 0, 'failed item cleared by 全部已读');
  assert.equal(await pop.locator('.np-row').count(), 3, 'live approval and 2 running items remain');
  assert.equal(await bell.getAttribute('data-notify-count'), '1', 'bell attention count drops cleanly to 1 (live approval only)');
  assert.equal(await newsRow.locator('.sp-team-cue').count(), 0, 'News team row failed dot cleared by 全部已读');
  assert.equal(await videoRow.getAttribute('data-team-unread'), null, 'Video team unread cleared by 全部已读');

  // 7. 1-click cross-team jump (示例开发小组 -> 示例创作 approval thread)
  await pop.locator('.np-row[data-session="s_video_wait"]').click();
  await page.locator('#notify-pop').waitFor({ state: 'detached' });
  assert.equal(new URL(page.url()).hash, '#/task/s_video_wait');
  assert.equal(await page.locator('#sidebar .sp-team[data-id="sp_video"] .sp-team-btn').getAttribute('aria-current'), 'true');
  await page.locator('#view .th-title', { hasText: '导出4K成片权限确认' }).waitFor();

  // 8. 1-click cross-mode jump (Team -> Personal running thread)
  await page.locator('#sidebar .sb-notify-btn').click();
  await page.locator('#notify-pop').waitFor();
  await page.locator('#notify-pop [data-notify-tab="personal"]').click();
  await page.locator('#notify-pop .np-row[data-session="s_personal_run"]').click();
  await page.locator('#notify-pop').waitFor({ state: 'detached' });
  assert.equal(new URL(page.url()).hash, '#/task/s_personal_run');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ws || ''), '', 'switched cleanly to Personal mode');
  assert.equal((await page.locator('#sidebar [data-action="space-switcher"] b').textContent()).trim(), '对话');
  assert.equal(await page.locator('#sidebar [data-action="space-switcher"] .ws-title-dot.is-wait').count(), 1, 'Personal switcher displays subtle amber dot for Team pending approval');
  assert.equal(await page.locator('#sidebar [data-action="space-switcher"]').getAttribute('data-other-wait'), '1');

  // 9. 1-click cross-mode jump (Personal -> Team running thread) + verify Dark theme renders cleanly
  await page.locator('#sidebar .sb-notify-btn').click();
  await page.locator('#notify-pop').waitFor();
  await page.evaluate(() => window.MH.setTheme('dark'));
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await page.locator('#notify-pop .np-row[data-session="s_video_run"]').click();
  await page.locator('#notify-pop').waitFor({ state: 'detached' });
  assert.equal(new URL(page.url()).hash, '#/task/s_video_run');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ws), 'team');
  assert.equal(await page.locator('#sidebar .sp-team[data-id="sp_video"] .sp-team-btn').getAttribute('aria-current'), 'true');

  assert.deepEqual(errors, []);
});

test('Background completion/approval/failure toasts fire only for non-active team/mode, deduplicate, suppress during cold boot/typing/hidden, and jump on [查看]', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const world = createBrowserWorld();
  await mountWorld(page, world, 'sp_fullstack');
  await page.goto(origin + '/#/task/s_fs_active', { waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar .sp-head .sb-notify-btn').waitFor();
  await page.waitForTimeout(200);

  // 1. Cold boot MUST NOT fire any background completion/approval toast
  assert.equal(await page.locator('.toast-region.is-top .toast[data-toast-key^="bg-notify:"]').count(), 0, 'cold boot must never fire background toast');

  // 2. While user is in Team A (示例开发小组), Team B (示例创作 · 字幕核对) finishes!
  const doneAt = new Date().toISOString();
  world.tasks[0] = { ...world.tasks[0], status: 'completed', finishedAt: doneAt };
  world.sessions.s_video_run = {
    ...world.sessions.s_video_run,
    rev: 9,
    busy: false,
    updatedAt: doneAt,
    lastActivityAt: doneAt,
    messages: [
      { id: 'u_vr1', role: 'user', text: '核对中英字幕时间轴' },
      { id: 'a_vr1', role: 'agent', engine: 'claude', memberId: 'm_vd_cl', status: 'completed', text: '全部字幕核对无误' },
    ],
  };
  await page.evaluate(async () => {
    await window.MH.model.refreshTasks();
    await window.MH.model.refreshSessions();
    await window.MH.model.refreshSessions();
  });

  const bgToast = page.locator('.toast-region.is-top .toast[data-toast-key="bg-notify:s_video_run"]');
  await bgToast.waitFor();
  assert.equal(await page.locator('.toast-region.is-top .toast[data-toast-key="bg-notify:s_video_run"]').count(), 1, 'deduplicated to a single toast');
  assert.match(await bgToast.locator('.toast-msg').textContent(), /「示例创作 · 字幕核对」已完成/);
  assert.equal((await bgToast.locator('.toast-action').textContent()).trim(), '查看');

  // 3. Suppressed while actively typing / IME composing!
  const donePersonalAt = new Date(Date.now() + 1000).toISOString();
  world.tasks[1] = { ...world.tasks[1], status: 'completed', finishedAt: donePersonalAt };
  world.sessions.s_personal_run = {
    ...world.sessions.s_personal_run,
    rev: 9,
    busy: false,
    updatedAt: donePersonalAt,
    lastActivityAt: donePersonalAt,
    messages: [
      { id: 'u_pr1', role: 'user', text: '检查鉴权头' },
      { id: 'a_pr1', role: 'agent', engine: 'codex', status: 'completed', text: '鉴权头已修复' },
    ],
  };
  await page.evaluate(async () => {
    window.MH.setComposing(true);
    try {
      await window.MH.model.refreshTasks();
      await window.MH.model.refreshSessions();
    } finally {
      window.MH.clearTyping();
    }
  });
  assert.equal(await page.locator('.toast-region.is-top .toast[data-toast-key="bg-notify:s_personal_run"]').count(), 0, 'background toast suppressed during IME/typing');

  // 4. Clicking [查看] on the Video team toast seamlessly jumps to 示例创作 · 字幕核对!
  await bgToast.locator('.toast-action').click();
  assert.equal(new URL(page.url()).hash, '#/task/s_video_run');
  assert.equal(await page.locator('#sidebar .sp-team[data-id="sp_video"] .sp-team-btn').getAttribute('aria-current'), 'true');
  await page.locator('#view .th-title', { hasText: '字幕核对' }).waitFor();

  // 5. While in Team B (示例创作), an approval arrives on Team A (示例开发小组) -> fires warning toast!
  await page.evaluate(() => {
    const s = window.MH.model.session('s_fs_active');
    window.MH.emit('approval:new', {
      session: s,
      message: { id: 'm_ap_new', role: 'agent', engine: 'codex', status: 'streaming' },
      approval: { id: 'ap_fs_99', status: 'pending', command: 'npm run build' },
    });
  });
  const apToast = page.locator('.toast-region.is-top .toast[data-toast-key="bg-notify:s_fs_active"]');
  await apToast.waitFor();
  assert.match(await apToast.locator('.toast-msg').textContent(), /「示例开发小组 · 架构重构方案」需要审批/);

  assert.deepEqual(errors, []);
});

test('Team member global permission, Ctrl+K leak filter & team escape, collapsible team archive, team-mode compose sync, and Antigravity account refresh', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const world = createBrowserWorld();
  world.settings = {
    defaultEngine: 'codex',
    executionMode: 'full',
    defaultProject: 'D:/synthetic/Huixin',
    teams: [{ id: 't_relay_1', name: '接力评审队', desc: '先实现再审查', steps: [{ engine: 'codex' }, { engine: 'claude' }] }],
  };
  // Add an archived team conversation, a side-chat, and a child sub-lane to test leaks + team archive
  world.sessions.s_fs_archived = {
    id: 's_fs_archived', title: '已归档的历史方案', spaceId: 'sp_fullstack', project: 'D:/synthetic/Huixin',
    memberId: 'm_fs_ag', engine: 'antigravity', rev: 2, busy: false, archived: true,
    updatedAt: world.isoAgo(20), lastActivityAt: world.isoAgo(20),
    messages: [{ id: 'u_ar1', role: 'user', text: '旧需求' }, { id: 'a_ar1', role: 'agent', engine: 'antigravity', status: 'completed', text: '旧方案' }],
  };
  world.sessions.lane_vd_done.title = '片头分镜并行审稿子轨';
  world.sessions.s_side_leak = {
    id: 's_side_leak', title: '侧边栏私密辅助对话', spaceId: null, project: 'D:/synthetic/Huixin',
    panelSideChatOf: 's_personal_done', engine: 'codex', rev: 2, busy: false,
    updatedAt: world.isoAgo(1), lastActivityAt: world.isoAgo(1),
    messages: [{ id: 'u_sl1', role: 'user', text: '侧聊' }, { id: 'a_sl1', role: 'agent', engine: 'codex', status: 'completed', text: '答复' }],
  };

  const { sessionPatches, settingsPatches, modelRefreshes } = await mountWorld(page, world, 'sp_fullstack', {
    compose: {
      project: 'D:/synthetic/MediaDemo',
      spaces: { sp_fullstack: { groupAll: false, member: 'm_fs_ag' } },
    },
  });

  await page.goto(origin + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar .sp-head .sb-notify-btn').waitFor();

  // 1. team-mode.js reads MH.state.compose.spaces (fixed typo from MH.state.composer.spaces)
  await page.locator('.wsp-face.is-active').waitFor();
  const activeBarMember = await page.evaluate(() => ({
    hasSavedCompose: !!(window.MH.state.compose && window.MH.state.compose.spaces && window.MH.state.compose.spaces.sp_fullstack),
    activeFaceId: document.querySelector('.wsp-face.is-active')?.dataset?.id || null,
  }));
  assert.equal(activeBarMember.hasSavedCompose, true);
  assert.equal(activeBarMember.activeFaceId, 'm_fs_ag', 'team-mode cold render honors saved MH.state.compose.spaces single-member target');

  // 2. Collapsible Team Sidebar Archived section (replaces dead .sb-hint) + 1-click restore
  assert.equal(await page.locator('#sidebar .sp-threads .sb-hint', { hasText: '已归档对话' }).count(), 0, 'no unclickable archived sb-hint in team sidebar');
  const archToggle = page.locator('#sidebar .sb-archived.is-space .sb-arch-toggle');
  await archToggle.waitFor();
  assert.equal(await archToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#sidebar .sb-archived.is-space [data-session="s_fs_archived"]').count(), 0);
  await archToggle.click();
  assert.equal(await archToggle.getAttribute('aria-expanded'), 'true');
  const archRow = page.locator('#sidebar .sb-archived.is-space [data-session="s_fs_archived"]');
  await archRow.waitFor();
  await archRow.hover();
  await archRow.locator('[data-action="session-unarchive"]').click();
  await page.locator('#sidebar .sp-threads [data-session="s_fs_archived"]').waitFor();
  assert.equal(sessionPatches.some((p) => p.id === 's_fs_archived' && p.body.archived === false), true, 'clicking restore unarchives team chat');

  // 3. New team quick-add Antigravity inherits global settings.executionMode = 'full' (not hardcoded 'project')
  await page.locator('#sidebar [data-action="space-new"]').click();
  const modal = page.locator('.sp-modal');
  await modal.waitFor();
  await modal.locator('[data-quick-agent="antigravity"]').click();
  const memLine = (await modal.locator('.sp-mem .sp-mem-line').first().textContent()).trim();
  assert.match(memLine, /完全访问/, 'quick-added Antigravity member inherits global executionMode=full');
  await modal.locator('[data-close]').first().click();
  await modal.waitFor({ state: 'detached' });

  // 4. Ctrl+K filters out side-chat & group child lane, shows team space name, and exits Team Mode when picking a personal Project
  await page.locator('#sidebar [data-action="open-palette"]').click();
  const pal = page.locator('.palette-layer');
  await pal.waitFor();
  const palInput = pal.locator('.pal-input');
  await palInput.fill('侧边栏私密辅助对话');
  assert.equal(await pal.locator('.pal-item', { hasText: '侧边栏私密辅助对话' }).count(), 0, 'side chat never leaks into Ctrl+K');
  await palInput.fill('片头分镜并行审稿');
  const teamHit = pal.locator('.pal-item', { hasText: '片头分镜并行审稿' });
  assert.equal(await teamHit.count(), 1, 'only root group session appears (no child sub-lane duplicate)');
  assert.equal(await pal.locator('.pal-item', { hasText: '片头分镜并行审稿子轨' }).count(), 0, 'child sub-lane never leaks into Ctrl+K');
  assert.match(await teamHit.locator('.pal-sub').textContent(), /团队 · 示例创作/, 'team row shows team space name in Ctrl+K');
  await palInput.fill('示例游戏');
  const projItem = pal.locator('.pal-item', { hasText: 'D:/synthetic/GameDemo' });
  await projItem.waitFor();
  await projItem.click();
  await pal.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.MH.state.space), null, 'picking a personal project in Ctrl+K exits Team Mode');
  assert.equal(await page.evaluate(() => window.MH.state.compose.project), 'D:/synthetic/GameDemo');

  // 4b. Re-enter Team Mode and pick a relay 协作团队 from Ctrl+K -> also exits Team Mode cleanly
  await page.evaluate(() => window.MH.spaces.enter('sp_fullstack'));
  assert.equal(await page.evaluate(() => window.MH.state.space), 'sp_fullstack');
  await page.locator('#sidebar [data-action="open-palette"]').click();
  await pal.waitFor();
  await pal.locator('.pal-input').fill('接力评审队');
  await pal.locator('.pal-item', { hasText: '接力评审队' }).click();
  await pal.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.MH.state.space), null, 'picking a relay team in Ctrl+K exits Team Mode');

  // 5. Sidebar 设为默认项目 clears stale MH.state.compose.project and emits prefs:global-defaults
  await page.evaluate(() => {
    window.__globalDefEvents = [];
    window.MH.on('prefs:global-defaults', (p) => window.__globalDefEvents.push(p));
    window.MH.state.compose.project = 'D:/synthetic/MediaDemo';
  });
  const projRow = page.locator('#sidebar .sb-proj').first();
  await projRow.hover();
  const projMore = projRow.locator('.proj-more');
  await projMore.click();
  await page.locator('.menu .menu-item', { hasText: /设为默认项目|取消默认项目/ }).click();
  await page.waitForFunction(() => Array.isArray(window.__globalDefEvents) && window.__globalDefEvents.length > 0);
  const defResult = await page.evaluate(() => ({
    composeProject: window.MH.state.compose.project,
    events: window.__globalDefEvents,
  }));
  assert.equal(defResult.composeProject, undefined, 'sidebar defaultProject clears stale compose.project');
  assert.equal(defResult.events[0].field, 'defaultProject');
  assert.equal(settingsPatches.length >= 1, true);

  // 6. Antigravity multi-account switch passes defaultProject string (NEVER { force: true }) to M.refreshModels
  await page.evaluate(async () => {
    window.MH.model.settings.defaultProject = 'D:/synthetic/Huixin';
    await window.MH.agyAccounts.switchAccount('acc_pro_1');
  });
  await page.waitForTimeout(100);
  const agyRefresh = modelRefreshes.find((r) => r.engine === 'antigravity');
  assert.ok(agyRefresh, 'switching Antigravity account calls refreshModels');
  assert.equal(agyRefresh.body.project, 'D:/synthetic/Huixin', 'passes defaultProject string, NEVER { force: true }');

  assert.deepEqual(errors, []);
});

test('Slim /api/state?sessionSummary=1 cold boot suppresses pre-existing pending-approval toast while subsequent live approvals still toast', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const world = createBrowserWorld();
  // Simulate slim /api/state?sessionSummary=1: s_video_wait has _summary=true, messages=[], _pending={ approvals: 1 }
  world.stateSessions = Object.fromEntries(Object.entries(world.sessions).map(([id, s]) => {
    if (id !== 's_video_wait') return [id, s];
    return [id, {
      id: s.id, title: s.title, spaceId: s.spaceId, project: s.project,
      memberId: s.memberId, engine: s.engine, rev: s.rev, busy: true,
      updatedAt: s.updatedAt, lastActivityAt: s.lastActivityAt,
      _summary: true,
      messages: [],
      _pending: { approvals: 1, blockingInteractions: 0, blockingInputs: 0 },
    }];
  }));

  await mountWorld(page, world, 'sp_fullstack');
  await page.goto(origin + '/#/task/s_fs_active', { waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar .sp-head .sb-notify-btn').waitFor();

  // Trigger full /api/sessions hydration (the exact background call startBootBackground makes ~1s after cold boot)
  await page.evaluate(async () => {
    await window.MH.model.refreshSessions();
  });
  await page.waitForTimeout(150);

  assert.equal(
    await page.locator('.toast-region.is-top .toast[data-toast-key="bg-notify:s_video_wait"]').count(),
    0,
    'hydrating a pre-existing cold-boot pending approval must NOT fire a false toast'
  );

  // Now a brand-new genuine approval arrives on s_video_wait -> MUST toast!
  await page.evaluate(() => {
    const s = window.MH.model.session('s_video_wait');
    window.MH.emit('approval:new', {
      session: s,
      message: { id: 'a_vw2', role: 'agent', engine: 'codex', status: 'streaming' },
      approval: { id: 'ap_vid_live_2', status: 'pending', command: 'ffmpeg -i cut.mp4 out_hdr.mp4' },
    });
  });
  const liveApToast = page.locator('.toast-region.is-top .toast[data-toast-key="bg-notify:s_video_wait"]');
  await liveApToast.waitFor();
  assert.match(await liveApToast.locator('.toast-msg').textContent(), /「示例创作 · 导出4K成片权限确认」需要审批/);

  assert.deepEqual(errors, []);
});

test('Stale >48h failed/interrupted/completed ghosts (even with older seenAt) never flood Bell, Mode Switcher, or Team rows; 全部已读 clears all recent failures/interruptions', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const world = createBrowserWorld();
  const daysAgo = (d) => new Date(Date.now() - d * 24 * 60 * 60 * 1000).toISOString();
  const hoursAgo = (h) => new Date(Date.now() - h * 60 * 60 * 1000).toISOString();

  // Replace sessions with: stale >48h ghosts (WITH and WITHOUT older seenAt) + 2 recent dismissable (interrupted + failed) + 1 old live waiting approval
  world.tasks = [];
  world.sessions = {
    s_fs_active: world.sessions.s_fs_active,
    // Stale 14-day-old failure WITH seenAt from 15 days ago (the exact production bug that bypassed recency!)
    s_stale_fail_with_seen: {
      id: 's_stale_fail_with_seen', title: '12月2日失败幽灵', spaceId: 'sp_video', project: 'D:/synthetic/MediaDemo',
      memberId: 'm_vd_cx', engine: 'codex', rev: 2, busy: false,
      updatedAt: daysAgo(14), lastActivityAt: daysAgo(14),
      messages: [{ id: 'a_sf1', role: 'agent', engine: 'codex', status: 'failed', error: 'old timeout' }],
    },
    // Stale 10-day-old interrupted WITH seenAt from 11 days ago
    s_stale_int_with_seen: {
      id: 's_stale_int_with_seen', title: '12月5日中断幽灵', spaceId: 'sp_video', project: 'D:/synthetic/MediaDemo',
      memberId: 'm_vd_cx', engine: 'claude', rev: 2, busy: false,
      updatedAt: daysAgo(10), lastActivityAt: daysAgo(10),
      messages: [{ id: 'a_si1', role: 'agent', engine: 'claude', status: 'interrupted', text: '' }],
    },
    // Stale 30-day-old completed WITH seenAt from 31 days ago (11月14日 bug!)
    s_stale_done_with_seen: {
      id: 's_stale_done_with_seen', title: '11月14日完成幽灵', spaceId: null, project: 'D:/synthetic/Huixin',
      engine: 'codex', rev: 2, busy: false,
      updatedAt: daysAgo(30), lastActivityAt: daysAgo(30),
      messages: [{ id: 'a_sd1', role: 'agent', engine: 'codex', status: 'completed', text: 'old done' }],
    },
    // Stale 3-day-old failure WITHOUT any seenAt (>48h legacy session)
    s_stale_fail_no_seen: {
      id: 's_stale_fail_no_seen', title: '3天前无记录失败', spaceId: 'sp_news', project: 'D:/synthetic/NewsDemo',
      memberId: 'm_nw_cl', engine: 'claude', rev: 2, busy: false,
      updatedAt: hoursAgo(60), lastActivityAt: hoursAgo(60),
      messages: [{ id: 'a_sfn1', role: 'agent', engine: 'claude', status: 'failed', error: 'legacy' }],
    },
    // Recent (4h ago) interrupted team session -> SHOULD appear and clear on 全部已读
    s_recent_int: {
      id: 's_recent_int', title: '4小时前已中断任务', spaceId: 'sp_game', project: 'D:/synthetic/GameDemo',
      memberId: 'm_gm_ag', engine: 'antigravity', rev: 2, busy: false,
      updatedAt: hoursAgo(4), lastActivityAt: hoursAgo(4),
      messages: [{ id: 'a_ri1', role: 'agent', engine: 'antigravity', status: 'interrupted', text: '' }],
    },
    // Recent (2h ago) failed personal session -> SHOULD appear and clear on 全部已读
    s_recent_fail: {
      id: 's_recent_fail', title: '2小时前失败任务', spaceId: null, project: 'D:/synthetic/Huixin',
      engine: 'codex', rev: 2, busy: false,
      updatedAt: hoursAgo(2), lastActivityAt: hoursAgo(2),
      messages: [{ id: 'a_rf1', role: 'agent', engine: 'codex', status: 'failed', error: 'net err' }],
    },
  };
  world.ui = {
    seen: {
      s_fs_active: world.isoAgo(10),
      s_stale_fail_with_seen: daysAgo(15),
      s_stale_int_with_seen: daysAgo(11),
      s_stale_done_with_seen: daysAgo(31),
    },
    dismissed: {},
  };

  await mountWorld(page, world, 'sp_fullstack');
  await page.goto(origin + '/#/task/s_fs_active', { waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar .sp-head .sb-notify-btn').waitFor();

  const bell = page.locator('#sidebar .sp-head .sb-notify-btn');
  // ONLY the 2 recent (<48h) items count; all 4 stale >48h ghosts are completely suppressed!
  assert.equal(await bell.getAttribute('data-notify-count'), '2');
  assert.equal(await bell.locator('.sb-msg-dot.is-new').count(), 1, 'uses restrained copper dot (never bright red)');
  assert.equal(await page.locator('#sidebar .sp-team[data-id="sp_video"] .sp-team-cue').count(), 0, 'Video team has zero ghosts');
  assert.equal(await page.locator('#sidebar .sp-team[data-id="sp_news"] .sp-team-cue').count(), 0, 'News team >48h legacy failure suppressed');
  assert.equal(await page.locator('#sidebar .sp-team[data-id="sp_game"] .sp-team-cue.is-err').count(), 1, 'Game team recent interruption shows single quiet dot');

  await bell.click();
  const pop = page.locator('#notify-pop');
  await pop.waitFor();
  const visibleIds = await pop.locator('.np-row').evaluateAll((els) => els.map((e) => e.dataset.session));
  assert.deepEqual(visibleIds, ['s_recent_fail', 's_recent_int']);

  // Clicking 全部已读 clears BOTH the recent failure AND recent interruption completely!
  const readAll = pop.locator('[data-action="notify-mark-all-read"]');
  assert.equal(await readAll.isDisabled(), false);
  await readAll.click();
  assert.equal(await pop.locator('.np-row').count(), 0, 'inbox completely clean after 全部已读');
  assert.equal(await readAll.isDisabled(), true);
  assert.equal(await bell.getAttribute('data-notify-count'), '0');
  assert.equal(await bell.locator('.sb-msg-dot').count(), 0, 'bell dot completely disappears once all read');
  assert.equal(await page.locator('#sidebar [data-action="space-switcher"] .ws-title-dot').count(), 0, 'mode switcher dot disappears once all read');
  assert.equal(await page.locator('#sidebar .sp-team[data-id="sp_game"] .sp-team-cue').count(), 0, 'team row dot disappears once all read');

  assert.deepEqual(errors, []);
});

test('Unified clear button extinguishes sidebar treeMeta red dots, rowMeta 失败/已中断 tags, team/switcher/bell dots across Personal & Teams, persists across reload, and re-lights on new failure', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const world = createBrowserWorld();
  const daysAgo = (d) => new Date(Date.now() - d * 24 * 60 * 60 * 1000).toISOString();
  const minsAgo = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();
  world.tasks = [
    { id: 'tk_run_keep', sessionId: 's_team_running', status: 'running', engine: 'codex', createdAt: minsAgo(2), startedAt: minsAgo(2) },
  ];
  world.sessions = {
    s_fs_active: world.sessions.s_fs_active,
    // Current team: 1 fresh failed + 1 old (>48h!) interrupted + 1 live running (must stay!)
    s_fs_fail_fresh: {
      id: 's_fs_fail_fresh', title: '刚刚失败的团队任务', spaceId: 'sp_fullstack', project: 'D:/synthetic/Huixin',
      memberId: 'm_fs_cx', engine: 'codex', rev: 2, busy: false,
      updatedAt: minsAgo(5), lastActivityAt: minsAgo(5),
      messages: [{ id: 'a_ff1', role: 'agent', engine: 'codex', status: 'failed', error: 'timeout' }],
    },
    s_fs_int_old: {
      id: 's_fs_int_old', title: '上周已中断的团队任务', spaceId: 'sp_fullstack', project: 'D:/synthetic/Huixin',
      memberId: 'm_fs_ag', engine: 'antigravity', rev: 2, busy: false,
      updatedAt: daysAgo(6), lastActivityAt: daysAgo(6),
      messages: [{ id: 'a_fi1', role: 'agent', engine: 'antigravity', status: 'interrupted', text: '' }],
    },
    s_team_running: {
      id: 's_team_running', title: '正在运行的团队任务', spaceId: 'sp_fullstack', project: 'D:/synthetic/Huixin',
      memberId: 'm_fs_cx', engine: 'codex', rev: 2, busy: true,
      updatedAt: minsAgo(2), lastActivityAt: minsAgo(2),
      messages: [{ id: 'a_tr1', role: 'agent', engine: 'codex', status: 'streaming', text: 'working' }],
    },
    // Other team: 1 fresh failed
    s_video_fail: {
      id: 's_video_fail', title: '视频导出失败', spaceId: 'sp_video', project: 'D:/synthetic/MediaDemo',
      memberId: 'm_vd_cx', engine: 'codex', rev: 2, busy: false,
      updatedAt: minsAgo(8), lastActivityAt: minsAgo(8),
      messages: [{ id: 'a_vf1', role: 'agent', engine: 'codex', status: 'failed', error: 'codec' }],
    },
    // Personal project tree: 1 stale (>48h!) unacknowledged failed + 1 fresh failed + 1 unread completed
    s_p_fail_stale: {
      id: 's_p_fail_stale', title: '旧失败一直亮红点', spaceId: null, project: 'D:/synthetic/Huixin',
      engine: 'codex', rev: 2, busy: false,
      updatedAt: daysAgo(7), lastActivityAt: daysAgo(7),
      messages: [{ id: 'a_pfs1', role: 'agent', engine: 'codex', status: 'failed', error: 'old' }],
    },
    s_p_fail_fresh: {
      id: 's_p_fail_fresh', title: '新失败任务', spaceId: null, project: 'D:/synthetic/Huixin',
      engine: 'codex', rev: 2, busy: false,
      updatedAt: minsAgo(4), lastActivityAt: minsAgo(4),
      messages: [{ id: 'a_pff1', role: 'agent', engine: 'codex', status: 'failed', error: 'boom' }],
    },
    s_p_done_unread: {
      id: 's_p_done_unread', title: '未读完成任务', spaceId: null, project: 'D:/synthetic/Huixin',
      engine: 'codex', rev: 2, busy: false,
      updatedAt: minsAgo(3), lastActivityAt: minsAgo(3),
      messages: [{ id: 'a_pdu1', role: 'agent', engine: 'codex', status: 'completed', text: 'ok' }],
    },
  };
  world.ui = { seen: { s_fs_active: minsAgo(10) }, dismissed: {} };

  const { uiPatches } = await mountWorld(page, world, 'sp_fullstack', {
    projOpen: { 'd:/synthetic/huixin': true, '__ag:d:/synthetic/huixin:codex': true },
  });
  await page.goto(origin + '/#/task/s_fs_active', { waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar .sp-head .sb-notify-btn').waitFor();

  // 1. Before clear: Team sidebar rows show glowing 失败 & 已中断 tags; Video team row shows dot; switcher shows dot
  assert.equal(await page.locator('#sidebar [data-session="s_fs_fail_fresh"] .tag-err').count(), 1);
  assert.equal(await page.locator('#sidebar [data-session="s_fs_int_old"] .sb-st-pill.is-interrupted').count(), 1);
  assert.equal(await page.locator('#sidebar [data-session="s_team_running"] .spinner').count(), 1);
  assert.equal(await page.locator('#sidebar .sp-team[data-id="sp_video"] .sp-team-cue.is-err').count(), 1);

  // 2. Clicking a single failed session immediately clears its glowing 失败 tag!
  await page.locator('#sidebar [data-session="s_fs_fail_fresh"]').click();
  await page.locator('#view .th-title', { hasText: '刚刚失败的团队任务' }).waitFor();
  assert.equal(await page.locator('#sidebar [data-session="s_fs_fail_fresh"] .tag-err').count(), 0, 'opening failed session clears its sidebar 失败 tag immediately');

  // 3. Open Bell popover -> click unified `全部已读` -> clears ALL remaining failures/interruptions/unread (even >48h stale!)
  await page.locator('#sidebar .sb-notify-btn').click();
  const pop = page.locator('#notify-pop');
  await pop.waitFor();
  const readAll = pop.locator('[data-action="notify-mark-all-read"]');
  assert.equal(await readAll.isDisabled(), false);
  await readAll.click();
  assert.equal(await readAll.isDisabled(), true, 'button disables once all abnormal/unread reminders are swept');

  // Team sidebar: old >48h 已中断 tag gone, Video team dot gone, switcher dot gone, live running spinner preserved!
  assert.equal(await page.locator('#sidebar [data-session="s_fs_int_old"] .sb-st-pill.is-interrupted').count(), 0, 'stale >48h team 已中断 tag cleared by unified button');
  assert.equal(await page.locator('#sidebar [data-session="s_team_running"] .spinner').count(), 1, 'live running spinner preserved');
  assert.equal(await page.locator('#sidebar .sp-team[data-id="sp_video"] .sp-team-cue').count(), 0, 'other team failed dot cleared');
  assert.equal(await page.locator('#sidebar [data-action="space-switcher"] .ws-title-dot').count(), 0, 'mode switcher dot cleared');
  assert.equal(await page.locator('#sidebar .sb-notify-btn').getAttribute('data-notify-count'), '0');

  // 4. Switch to Personal mode -> verify project treeMeta red dots (.sb-dot.is-err) & unread dot (.sb-dot.is-new) are ALL gone (even stale 7-day-old failure!)
  await page.evaluate(() => window.MH.spaces.enter(null));
  await page.locator('#sidebar .sb-projects').waitFor();
  assert.equal(await page.locator('#sidebar [data-session="s_p_fail_stale"] .sb-dot.is-err').count(), 0, 'stale 7d Personal project tree red dot cleared');
  assert.equal(await page.locator('#sidebar [data-session="s_p_fail_fresh"] .sb-dot.is-err').count(), 0, 'fresh Personal project tree red dot cleared');
  assert.equal(await page.locator('#sidebar [data-session="s_p_done_unread"] .sb-dot.is-new').count(), 0, 'Personal project tree unread dot cleared');

  // Wait for debounced PATCH /api/ui (200ms) so server world.ui.seen is persisted, then reload!
  await page.waitForTimeout(350);
  assert.ok(uiPatches.length >= 1, 'persisted seen batch to /api/ui');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#sidebar .sb-notify-btn').waitFor();
  assert.equal(await page.locator('#sidebar .sb-dot.is-err').count(), 0, 'zero red failure dots survive page reload');
  assert.equal(await page.locator('#sidebar .sb-dot.is-new').count(), 0, 'zero unread dots survive page reload');
  assert.equal(await page.locator('#sidebar .sb-notify-btn').getAttribute('data-notify-count'), '0');

  // 5. A NEW failure arrives later (newActivityAt > seenAt) -> red dot & bell count reappear cleanly!
  const newerFailAt = new Date(Date.now() + 5000).toISOString();
  world.sessions.s_p_fail_fresh = {
    ...world.sessions.s_p_fail_fresh,
    rev: 5,
    updatedAt: newerFailAt,
    lastActivityAt: newerFailAt,
    messages: [{ id: 'a_pff2', role: 'agent', engine: 'codex', status: 'failed', error: 'new failure' }],
  };
  await page.evaluate(async () => { await window.MH.model.refreshSessions(); });
  await page.locator('#sidebar [data-session="s_p_fail_fresh"] .sb-dot.is-err').waitFor();
  assert.equal(await page.locator('#sidebar .sb-notify-btn').getAttribute('data-notify-count'), '1');

  assert.deepEqual(errors, []);
});
