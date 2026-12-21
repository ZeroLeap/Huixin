'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createAntigravityAccounts } = require('../app/lib/antigravity-accounts');
const { createMemoryVault } = require('../app/lib/model-sources');

const repo = path.resolve(__dirname, '..');
const web = path.join(repo, 'v05');
const origin = 'http://huixin.invalid';
const chrome = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function createAgyVm() {
  const store = new Map();
  const events = [];
  const toasts = [];
  const MH = {
    esc: (s) => String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    icon: (name, cls) => `<svg class="ic ${cls || ''}" data-ic="${name}"></svg>`,
    clockTime: () => '12:00',
    emit: (ev, payload) => events.push({ ev, payload }),
    on: () => () => {},
    toast: (msg, opts) => toasts.push({ msg, opts }),
    api: {
      get: async () => ({ accounts: [] }),
      post: async () => ({}),
      patch: async () => ({}),
      del: async () => ({}),
    },
  };
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const sandbox = {
    window: { MH },
    MH,
    localStorage,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(fs.readFileSync(path.join(web, 'js/antigravity-accounts-ui.js'), 'utf8'), sandbox);
  return { MH, store, events, toasts };
}

test('MH.planBadge resolves all 7 canonical tiers, honors multiplier & label hint, and persists localStorage overrides', () => {
  const { MH, store } = createAgyVm();
  const pb = MH.planBadge;
  assert.ok(pb && typeof pb.resolve === 'function' && typeof pb.render === 'function');

  // 1. Ultra 20x / Heavy / multiplier 20
  assert.equal(pb.resolve({ tierLabel: 'Google AI Ultra 20x' }).key, 'ultra-20x');
  assert.equal(pb.resolve({ planLabel: 'Heavy' }).key, 'ultra-20x');
  assert.equal(pb.resolve({ tierLabel: 'Ultra', quotaMultiplier: 20 }).key, 'ultra-20x');
  const html20 = pb.render({ tierLabel: 'Max 20x' });
  assert.match(html20, /is-tier-ultra-20x/);
  assert.match(html20, /mh-tier-crown/);
  assert.match(html20, /Ultra 20x/);

  // 2. Ultra 5x / multiplier 5
  assert.equal(pb.resolve({ planLabel: 'Max 5x' }).key, 'ultra-5x');
  assert.equal(pb.resolve({ tier: 'ultra', quotaMultiplier: 5 }).key, 'ultra-5x');
  assert.match(pb.render({ planLabel: 'Ultra 5x' }), /is-tier-ultra-5x/);

  // 3. Generic Ultra + remark label refinement
  assert.equal(pb.resolve({ tierLabel: 'Google AI Ultra' }).key, 'ultra');
  assert.equal(pb.resolve({ tierLabel: 'Google AI Ultra', label: '主力 20x' }).key, 'ultra-20x');
  assert.equal(pb.resolve({ tierLabel: 'Google AI Ultra', label: '5x 常用' }).key, 'ultra-5x');

  // 4. Pro
  assert.equal(pb.resolve({ planLabel: 'Google AI Pro' }).key, 'pro');
  assert.equal(pb.resolve({ planLabel: 'SuperGrok Pro' }).key, 'pro');
  assert.match(pb.render({ planLabel: 'Pro' }), /is-tier-pro/);

  // 5. Team / Plus / Enterprise
  const plus = pb.resolve({ planLabel: 'Plus' });
  assert.equal(plus.key, 'plus');
  assert.equal(plus.cls, 'is-tier-team');
  assert.equal(plus.label, 'Plus');
  const ent = pb.resolve({ planLabel: 'Enterprise' });
  assert.equal(ent.key, 'team');
  assert.equal(ent.label, 'Enterprise');
  assert.equal(pb.resolve({ planLabel: 'Business Team' }).label, 'Team');

  // 6. Free / Standard
  assert.equal(pb.resolve({ planLabel: 'Free' }).key, 'free');
  assert.equal(pb.resolve({ planLabel: 'Standard' }).key, 'free');

  // 7. Unknown: hidden by default, clickable when requested
  assert.equal(pb.resolve({}).isUnknown, true);
  assert.equal(pb.render({}), '');
  const unknownBtn = pb.render({ id: 'acc_u' }, { showUnknown: true, clickableId: 'acc_u' });
  assert.match(unknownBtn, /<button[^>]*is-tier-unknown[^>]*is-clickable/);
  assert.match(unknownBtn, /待识别套餐/);

  // 8. Local override takes precedence by id AND email and clears cleanly
  pb.setOverride({ id: 'acc_1', email: 'User@Gmail.com' }, 'ultra-20x');
  assert.ok(store.has('mh_agy_tier_overrides_v1'));
  assert.equal(pb.resolve({ id: 'acc_1', tierLabel: 'Pro' }).key, 'ultra-20x');
  assert.equal(pb.resolve({ id: 'acc_1', tierLabel: 'Pro' }).isOverride, true);
  assert.equal(pb.resolve({ email: 'user@gmail.com', planLabel: 'Free' }).key, 'ultra-20x');
  assert.equal(pb.resolve({ id: 'acc_1', tierLabel: 'Pro' }, { ignoreOverride: true }).key, 'pro');

  pb.setOverride({ id: 'acc_1', email: 'User@Gmail.com' }, '');
  assert.equal(pb.resolve({ id: 'acc_1', tierLabel: 'Pro' }).key, 'pro');
});

test('formatSwitchError enforces exact backend error-code semantics & deduplicates repeated errors; humanizeStatusMessage & validateManualCallbackInput work cleanly', () => {
  const { MH } = createAgyVm();
  const agy = MH.agyAccounts;

  const dupErr = new Error(
    '本机 CLI 未确认切换。\nError: saved credentials are expired or revoked\nError: saved credentials are expired or revoked'
  );
  dupErr.code = 'CLI_KEYRING_SYNC_FAILED';
  const parsed = agy.formatSwitchError(dupErr, { email: 'oauth@gmail.com', hasRefreshToken: true, hasCliSnapshot: false });
  assert.equal(parsed.needsCliBind, true);
  assert.equal(parsed.needsReauth, false);
  assert.match(parsed.summary, /oauth@gmail\.com/);
  assert.match(parsed.summary, /已自动回滚原登录态/);
  const occurrences = (parsed.detail.match(/saved credentials are expired or revoked/gi) || []).length;
  assert.equal(occurrences, 1, 'duplicate error sentence should be collapsed to a single occurrence');

  // Exact contract semantics: NEVER falsely say 已回滚 on these codes!
  const rollbackFailed = agy.formatSwitchError({ code: 'CLI_ROLLBACK_FAILED', message: 'rollback failed' }, { email: 'a@b.com' });
  assert.equal(rollbackFailed.clearActive, true);
  assert.equal(/已回滚/.test(rollbackFailed.summary), false, 'CLI_ROLLBACK_FAILED must never claim 已回滚');
  assert.equal(/已回滚/.test(rollbackFailed.toastText), false, 'CLI_ROLLBACK_FAILED toast must never claim 已回滚');
  assert.match(rollbackFailed.summary, /无法确认原 CLI 凭据已恢复/);

  const bindReq = agy.formatSwitchError({ code: 'CLI_BINDING_REQUIRED', message: 'missing binding' }, { email: 'a@b.com' });
  assert.equal(bindReq.needsCliBind, true);
  assert.match(bindReq.guidance, /未改动/);
  assert.equal(/已回滚/.test(bindReq.summary + bindReq.guidance + bindReq.toastText), false, 'CLI_BINDING_REQUIRED must never say 已回滚');

  const mismatch = agy.formatSwitchError({ code: 'CLI_ACCOUNT_MISMATCH', message: 'mismatch' }, { email: 'a@b.com' });
  assert.equal(mismatch.needsCliBind, true);
  assert.match(mismatch.summary, /不一致/);
  assert.match(mismatch.guidance, /核对/);
  assert.equal(/已回滚/.test(mismatch.summary + mismatch.toastText), false);

  const busy = agy.formatSwitchError({ code: 'ANTIGRAVITY_SWITCH_BUSY', message: 'busy' }, { email: 'a@b.com' });
  assert.equal(busy.needsCliBind, false);
  assert.equal(busy.needsReauth, false);
  assert.match(busy.summary, /正忙/);
  assert.match(busy.guidance, /未改动/);
  assert.equal(/已回滚/.test(busy.summary + busy.guidance + busy.toastText), false, 'ANTIGRAVITY_SWITCH_BUSY must never say 已回滚');

  const timeoutErr = agy.formatSwitchError({ code: 'CLI_LOGIN_TIMEOUT', message: 'timeout' }, { email: 'a@b.com' });
  assert.equal(timeoutErr.needsCliBind, true);
  assert.match(timeoutErr.summary, /超时/);
  const cancelErr = agy.formatSwitchError({ code: 'CLI_LOGIN_CANCELLED', message: 'cancelled' }, { email: 'a@b.com' });
  assert.equal(cancelErr.needsCliBind, true);
  assert.match(cancelErr.summary, /已取消/);

  const expired = agy.formatSwitchError({ code: 'AUTH_EXPIRED', message: 'invalid_grant' }, { email: 'a@b.com' });
  assert.equal(expired.needsReauth, true);

  // Humanized network/timeout errors
  assert.equal(
    agy.humanizeStatusMessage('Client network socket disconnected before secure TLS connection was established', 'error'),
    '代理或 TLS 连接中断，未能拉取额度'
  );
  assert.equal(
    agy.humanizeStatusMessage('request timed out after 15000ms (ETIMEDOUT)', 'error'),
    '查询额度超时，请检查本机代理后重试'
  );

  // Manual callback input validation
  const badAuthUrl = agy.validateManualCallbackInput('https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&response_type=code');
  assert.equal(badAuthUrl.ok, false);
  assert.equal(badAuthUrl.reason, 'auth_entry_url');
  assert.match(badAuthUrl.message, /授权入口链接/);

  const goodCallback = agy.validateManualCallbackInput('http://localhost:51234/oauth-callback?code=4/0AeaYSH&state=ok');
  assert.equal(goodCallback.ok, true);
});

test('applyListResponse via load() syncs external oauthExperimentalEnabled changes back into MH.model.settings', async () => {
  const { MH } = createAgyVm();
  MH.model = { settings: { antigravityOAuthExperimentalEnabled: false } };
  let serverFlag = true;
  MH.api.get = async () => ({
    accounts: [],
    activeAccountId: null,
    oauthExperimentalEnabled: serverFlag,
  });

  assert.equal(MH.agyAccounts.isOAuthExperimentalEnabled(), false);
  await MH.agyAccounts.load({ force: true });
  assert.equal(MH.agyAccounts.isOAuthExperimentalEnabled(), true);
  assert.equal(MH.model.settings.antigravityOAuthExperimentalEnabled, true);

  serverFlag = false;
  await MH.agyAccounts.load({ force: true });
  assert.equal(MH.agyAccounts.isOAuthExperimentalEnabled(), false);
  assert.equal(MH.model.settings.antigravityOAuthExperimentalEnabled, false);
});

test('Chrome E2E (Light & Dark): multi-line toast, unified tier badges across Settings/Thread/Usage, quick switcher inline recovery, and redesigned Add Account modal', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1366, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const nowIso = new Date().toISOString();
  let accounts = [
    {
      id: 'acc_20x',
      email: 'boss@gmail.com',
      name: 'Boss',
      label: '主力大号',
      isActive: true,
      tier: 'ultra-20x',
      tierLabel: 'Ultra 20x',
      quotaMultiplier: 20,
      cliReady: true,
      hasCliSnapshot: true,
      hasRefreshToken: true,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: {
        windows: [
          { name: 'Gemini Pro', windowDurationMins: 10080, remainingPercent: 88, resetsIn: '5 天后重置' },
          { name: 'Claude / 3P', windowDurationMins: 10080, remainingPercent: 72, resetsIn: '5 天后重置' },
        ],
      },
    },
    {
      id: 'acc_5x',
      email: 'team5x@gmail.com',
      name: 'Team 5x',
      label: '主力 5x',
      isActive: false,
      tierLabel: 'Google AI Ultra',
      cliReady: false,
      hasCliSnapshot: false,
      hasRefreshToken: true,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: {
        windows: [
          { name: 'Gemini Pro', windowDurationMins: 10080, remainingPercent: 64, resetsIn: '4 天后重置' },
          { name: 'Claude / 3P', windowDurationMins: 10080, remainingPercent: 41, resetsIn: '4 天后重置' },
        ],
      },
    },
    {
      id: 'acc_pro',
      email: 'dev.pro@gmail.com',
      name: 'Dev Pro',
      label: '',
      isActive: false,
      planLabel: 'Pro',
      cliReady: true,
      hasCliSnapshot: true,
      hasRefreshToken: true,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: {
        windows: [
          { name: 'Gemini Pro', windowDurationMins: 10080, remainingPercent: 12, resetsIn: '2 天后重置' },
          { name: 'Claude / 3P', windowDurationMins: 10080, remainingPercent: 0, reached: true, resetsIn: '2 天后重置' },
        ],
      },
    },
    {
      id: 'acc_unk',
      email: 'mystery@gmail.com',
      name: 'Mystery',
      label: '',
      isActive: false,
      cliReady: false,
      hasCliSnapshot: false,
      hasRefreshToken: true,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: { windows: [] },
    },
  ];
  let activeAccountId = 'acc_20x';
  let activeCli = { signedIn: true, email: 'boss@gmail.com' };
  const patchCalls = [];
  const oauthCompleteCalls = [];
  const oauthCancelCalls = [];
  let cliLoginCalls = 0;
  let captureCalls = 0;

  const harnesses = [
    {
      id: 'antigravity', name: 'Antigravity', provider: 'Google', found: true, enabled: true, state: 'ok',
      version: '1.8.0', protocol: 'antigravity', loginCmd: 'agy login',
      auth: { detail: 'boss@gmail.com · Google OAuth' },
    },
    {
      id: 'codex', name: 'Codex', provider: 'OpenAI', found: true, enabled: true, state: 'ok',
      version: '0.32.0', protocol: 'codex', loginCmd: 'codex login',
      auth: { detail: 'coder@openai.test · ChatGPT' },
    },
  ];
  const quotaPayload = {
    fetchedAt: nowIso,
    accounts: [
      {
        engine: 'antigravity', available: true, email: 'boss@gmail.com', planLabel: 'Ultra 20x', quotaMultiplier: 20, auth: 'google', fetchedAt: nowIso,
        windows: [
          { name: 'Gemini Pro', windowDurationMins: 10080, remainingPercent: 88, resetsIn: '5 天后重置' },
          { name: 'Claude / 3P', windowDurationMins: 10080, remainingPercent: 72, resetsIn: '5 天后重置' },
        ],
      },
      {
        engine: 'codex', available: true, email: 'coder@openai.test', planLabel: 'Plus', auth: 'chatgpt', fetchedAt: nowIso,
        windows: [{ name: '每周限额', windowDurationMins: 10080, remainingPercent: 65, resetsIn: '3 天后重置' }],
      },
    ],
  };
  const sessionsMap = {
    s_agy: {
      id: 's_agy', title: 'Antigravity 账号测试会话', project: 'D:/Proj', engine: 'antigravity',
      rev: 1, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
      messages: [
        { id: 'u1', role: 'user', text: '测试顶部切换', createdAt: nowIso },
        { id: 'a1', role: 'agent', engine: 'antigravity', status: 'completed', text: '准备就绪', createdAt: nowIso },
      ],
    },
  };
  const projects = { p1: { id: 'p1', path: 'D:/Proj', label: '彗心' } };

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      const method = req.method();
      if (sub === 'health') return route.fulfill({ json: { ok: true, bootId: 'boot_agy_ux', noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: [] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: sessionsMap, spaces: {}, tasks: {}, workflows: {},
            ui: { seen: {}, dismissed: {} },
            settings: { defaultEngine: 'antigravity', defaultProject: 'D:/Proj', antigravityOAuthExperimentalEnabled: true },
            projects,
            connections: Object.fromEntries(harnesses.map((h) => [h.id, h])),
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessionsMap) } });
      if (sub === 'sessions/s_agy') return route.fulfill({ json: sessionsMap.s_agy });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: harnesses } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(projects) } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      if (sub === 'settings' && method === 'PATCH') {
        const patch = req.postDataJSON() || {};
        return route.fulfill({ json: { defaultEngine: 'antigravity', defaultProject: 'D:/Proj', ...patch } });
      }
      if (sub === 'usage/quota' || sub === 'quota') return route.fulfill({ json: quotaPayload });
      if (sub === 'usage' || sub.startsWith('usage/')) {
        return route.fulfill({ json: { ok: true, totals: { input: 0, output: 0, total: 0, turns: 0 }, daily: [], byEngine: [], byModel: [], requests: [] } });
      }
      if (sub === 'antigravity/accounts' && method === 'GET') {
        return route.fulfill({ json: { accounts, activeAccountId, activeCli, oauthExperimentalEnabled: true } });
      }
      if (sub === 'antigravity/accounts/acc_5x/switch' && method === 'POST') {
        return route.fulfill({
          status: 400,
          json: {
            errorCode: 'CLI_KEYRING_SYNC_FAILED',
            message: '本机 CLI 未确认切换。\nError: saved credentials are expired or revoked\nError: saved credentials are expired or revoked',
          },
        });
      }
      if (sub === 'antigravity/accounts/oauth/start' && method === 'POST') {
        return route.fulfill({
          json: {
            flowId: 'flow_test_1',
            authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Foauth-callback',
          },
        });
      }
      if (sub === 'antigravity/accounts/oauth/flow_test_1' && method === 'GET') {
        return route.fulfill({ json: { status: 'pending' } });
      }
      if (sub === 'antigravity/accounts/oauth/flow_test_1/complete' && method === 'POST') {
        oauthCompleteCalls.push(req.postDataJSON());
        return route.fulfill({ json: { status: 'completed', account: accounts[0] } });
      }
      if (sub === 'antigravity/accounts/oauth/flow_test_1/cancel' && method === 'POST') {
        oauthCancelCalls.push(true);
        return route.fulfill({ json: { ok: true } });
      }
      if (sub === 'antigravity/accounts/cli-login' && method === 'POST') {
        cliLoginCalls++;
        return route.fulfill({ status: 404, json: { error: 'Not Found' } });
      }
      if (sub === 'antigravity/accounts/capture-current' && method === 'POST') {
        captureCalls++;
        return route.fulfill({ json: { account: accounts[0], accounts, activeAccountId, activeCli } });
      }
      const pm = /^antigravity\/accounts\/([^/]+)$/.exec(sub);
      if (pm && method === 'PATCH') {
        const id = pm[1];
        const body = req.postDataJSON();
        patchCalls.push({ id, body });
        accounts = accounts.map((a) => (a.id === id ? { ...a, label: body.label != null ? body.label : a.label } : a));
        return route.fulfill({ json: { accounts, activeAccountId, activeCli } });
      }
      return route.fulfill({ json: {} });
    }
    const f = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return f.startsWith(web + path.sep) && fs.existsSync(f) ? route.fulfill({ path: f }) : route.abort();
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: null }));
  });

  // --- 1. Settings -> Antigravity accounts page (Light theme) ---
  await page.goto(origin + '/#/settings/agents/antigravity', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-agy-row="acc_20x"]').waitFor({ state: 'visible' });

  // Part A: Short single-line toast keeps 999px pill; long-lived short toast adds close button; multi-line toast switches to 14px rounded card + working close button
  const toastChecks = await page.evaluate(() => {
    window.MH.toast('已复制');
    const shortEl = document.querySelector('.toast-region .toast');
    const shortInfo = {
      isMulti: shortEl.classList.contains('is-multiline'),
      hasClose: !!shortEl.querySelector('.toast-close'),
      radius: getComputedStyle(shortEl).borderRadius,
    };
    shortEl.remove();

    window.MH.toast(
      '这是一条很长的多行错误提示信息，用来验证超过四十二个字符或折行时不会变成巨大的椭圆气球，而是紧凑卡片并带关闭按钮。',
      { tone: 'err', duration: 15000 }
    );
    const longEl = document.querySelector('.toast-region .toast');
    const longInfo = {
      isMulti: longEl.classList.contains('is-multiline'),
      hasClose: !!longEl.querySelector('.toast-close'),
      radius: getComputedStyle(longEl).borderRadius,
    };
    return { shortInfo, longInfo };
  });
  assert.equal(toastChecks.shortInfo.isMulti, false);
  assert.equal(toastChecks.shortInfo.hasClose, false);
  assert.equal(toastChecks.shortInfo.radius, '999px');
  assert.equal(toastChecks.longInfo.isMulti, true);
  assert.equal(toastChecks.longInfo.hasClose, true);
  assert.equal(toastChecks.longInfo.radius, '14px', 'multi-line toast must NOT use 999px oval border-radius');

  await page.locator('.toast-region .toast .toast-close').click();
  await page.waitForFunction(() => document.querySelectorAll('.toast-region .toast').length === 0);

  // Part B: Tier badges & distinct colors + CLI readiness tags + tier filter bar
  const badgeCheckLight = await page.evaluate(() => {
    const get = (rowId) => {
      const row = document.querySelector(`[data-agy-row="${rowId}"]`);
      const el = row?.querySelector('.mh-tier-badge');
      const st = el ? getComputedStyle(el) : null;
      const readyPill = row?.querySelector('.agy-ready-tag');
      const readyInline = row?.querySelector('.agy-meta-ok');
      const statusPills = Array.from(row?.querySelectorAll('.agy-pill') || []).map((p) => p.textContent.trim());
      return {
        tier: el?.dataset.tier,
        text: el?.textContent?.trim(),
        color: st?.color,
        bg: st?.backgroundColor,
        readyText: readyPill?.textContent?.trim() || readyInline?.textContent?.trim() || '',
        readyCliInline: Boolean(readyInline),
        readyOAuth: readyPill?.classList.contains('is-oauth') || false,
        statusPills,
      };
    };
    return {
      u20: get('acc_20x'),
      u5: get('acc_5x'),
      pro: get('acc_pro'),
      unk: get('acc_unk'),
      filterCount: document.querySelectorAll('.agy-tier-filters .agy-filter-chip').length,
    };
  });
  assert.equal(badgeCheckLight.u20.tier, 'ultra-20x');
  assert.equal(badgeCheckLight.u20.readyCliInline, true, 'CLI 就绪 renders as quiet inline metadata, not pill soup');
  assert.match(badgeCheckLight.u20.readyText, /CLI 就绪/);
  assert.equal(badgeCheckLight.u20.statusPills.includes('正常'), false, 'healthy rows must NOT render noisy 正常 pill');
  assert.equal(badgeCheckLight.u5.tier, 'ultra-5x');
  assert.equal(badgeCheckLight.u5.readyOAuth, true);
  assert.equal(badgeCheckLight.u5.readyText, '仅 OAuth');
  assert.equal(badgeCheckLight.pro.tier, 'pro');
  assert.equal(badgeCheckLight.unk.tier, 'unknown');
  assert.equal(badgeCheckLight.unk.text, '待识别套餐');
  assert.notEqual(badgeCheckLight.u20.color, badgeCheckLight.u5.color, 'Ultra 20x and Ultra 5x must have distinct colors');
  assert.notEqual(badgeCheckLight.u5.color, badgeCheckLight.pro.color, 'Ultra 5x and Pro must have distinct colors');
  assert.ok(badgeCheckLight.filterCount >= 4, 'tier filter bar renders when >=3 accounts & >=2 tiers');

  // Filter by Pro -> only 1 row visible, then reset to All
  await page.locator('.agy-tier-filters [data-tier="pro"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-agy-row]').length === 1);
  assert.equal(await page.locator('[data-agy-row="acc_pro"]').count(), 1);
  await page.locator('.agy-tier-filters [data-tier="all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-agy-row]').length === 4);

  // Edit unknown account via clickable 待识别套餐 badge -> save remark + Ultra 5x override
  await page.locator('[data-agy-row="acc_unk"] .mh-tier-badge.is-clickable').click();
  await page.locator('[data-agy-label]').waitFor({ state: 'visible' });
  await page.locator('[data-agy-label]').fill('测试备用号');
  await page.locator('.agy-tier-picker [data-tier-pick="ultra-5x"]').click();
  await page.locator('[data-agy-save-label]').click();
  await page.waitForFunction(() => document.querySelector('[data-agy-row="acc_unk"] .mh-tier-badge')?.dataset.tier === 'ultra-5x');
  assert.equal(patchCalls.length, 1);
  assert.equal(patchCalls[0].body.label, '测试备用号');
  const storedOv = await page.evaluate(() => JSON.parse(localStorage.getItem('mh_agy_tier_overrides_v1') || '{}'));
  assert.equal(storedOv.acc_unk, 'ultra-5x');

  // Part C (Settings row): Switch failure shows short toast + deduplicated inline recovery alert
  await page.locator('[data-agy-row="acc_5x"] [data-agy-act="switch"]').click();
  const inlineAlert = page.locator('[data-agy-row="acc_5x"] [data-agy-switch-alert="acc_5x"]');
  await inlineAlert.waitFor({ state: 'visible' });
  const errCheck = await page.evaluate(() => {
    const toasts = Array.from(document.querySelectorAll('.toast-region .toast'));
    const toast = toasts[toasts.length - 1] || null;
    const detailCode = document.querySelector('[data-agy-row="acc_5x"] .agy-switch-err-detail code')?.textContent || '';
    return {
      toastText: toast?.textContent || '',
      toastMulti: toast?.classList.contains('is-multiline') || false,
      detailMatches: (detailCode.match(/saved credentials are expired or revoked/gi) || []).length,
    };
  });
  assert.match(errCheck.toastText, /未能切换到 team5x@gmail\.com/);
  assert.equal(errCheck.toastMulti, false, 'switch failure toast stays short & single-line');
  assert.equal(errCheck.detailMatches, 1, 'inline alert technical detail deduplicates repeated CLI errors');

  // Part D: Clicking CLI 绑定指引 opens Add Account modal directly on CLI Bind tab
  await inlineAlert.locator('[data-agy-act="open-cli-bind"]').click();
  await page.locator('.agy-add-modal').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.agy-mode-tab[data-add-tab="cli"]').getAttribute('aria-selected'), 'true');
  assert.match(await page.locator('.agy-cli-target').textContent(), /team5x@gmail\.com/);

  // CLI tab: launch gracefully falls back on 404 + capture works
  await page.locator('[data-cli-launch]').click();
  await page.locator('[data-cli-status]').waitFor({ state: 'visible' });
  assert.equal(cliLoginCalls, 1);
  assert.match(await page.locator('[data-cli-status]').textContent(), /agy login/);
  await page.locator('[data-cli-capture]').click();
  await page.waitForFunction(() => document.querySelector('[data-cli-status]')?.classList.contains('is-ok'));
  assert.equal(captureCalls, 1);

  // Switch to Google OAuth tab: start -> waiting acts replace idle acts -> manual fold collapsed -> blocks auth-entry URL
  await page.locator('.agy-mode-tab[data-add-tab="oauth"]').click();
  await page.locator('[data-oa-start]').click();
  await page.locator('[data-oa-wait-acts]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-oa-idle-acts]').isHidden(), true, 'idle buttons hidden while waiting');
  assert.equal(await page.locator('[data-oa-reopen]').isDisabled(), false, 'reopen button is active (never dead disabled)');
  const foldOpen = await page.evaluate(() => document.querySelector('[data-oa-manual]').open);
  assert.equal(foldOpen, false, 'manual callback section is collapsed by default');

  await page.locator('[data-oa-manual] summary').click();
  await page.locator('[data-oa-code]').fill('https://accounts.google.com/o/oauth2/v2/auth?client_id=test&response_type=code');
  await page.locator('[data-oa-warn]').waitFor({ state: 'visible' });
  await page.locator('[data-oa-submit]').click();
  assert.equal(oauthCompleteCalls.length, 0, 'must NOT POST /complete for Google auth-entry URL');

  await page.locator('[data-oa-code]').fill('http://localhost:54321/oauth-callback?code=valid_code_123');
  assert.equal(await page.locator('[data-oa-warn]').isHidden(), true);

  await page.locator('[data-oa-cancel]').click();
  await page.locator('[data-oa-idle-acts]').waitFor({ state: 'visible' });
  assert.ok(oauthCancelCalls.length >= 1);
  await page.locator('.agy-add-modal [data-close]').first().click();

  // --- 2. Thread Top-Bar Quick Switcher (.th-cred-pop) ---
  await page.evaluate(() => window.MH.go('#/task/s_agy'));
  const credBtn = page.locator('[data-action="th-agent-cred"][data-engine="antigravity"]').first();
  await credBtn.waitFor({ state: 'visible' });
  await credBtn.click();
  const credPop = page.locator('.th-cred-pop');
  await credPop.waitFor({ state: 'visible' });
  await credPop.locator('.agy-pop-list').waitFor({ state: 'visible' });

  const popMetrics = await page.evaluate(() => {
    const pop = document.querySelector('.th-cred-pop');
    return {
      hasTopChipTier: !!pop.querySelector('.th-cp-chips .mh-tier-badge.is-tier-ultra-20x'),
      rowCount: pop.querySelectorAll('.agy-pop-row').length,
      miniBars: pop.querySelectorAll('.agy-pop-row .agy-mq').length,
      overflowX: pop.scrollWidth - pop.clientWidth,
    };
  });
  assert.equal(popMetrics.hasTopChipTier, true, 'Thread agent popover header chips display colored tier badge');
  assert.equal(popMetrics.rowCount, 4);
  assert.ok(popMetrics.miniBars >= 4, 'top-bar quick switcher renders inline mini quota bars');
  assert.ok(popMetrics.overflowX <= 1, `no horizontal overflow inside .th-cred-pop (got ${popMetrics.overflowX}px)`);

  // Dismiss any prior alert then click row background of acc_5x -> inline compact alert renders inside open popover!
  const dismissBtn = credPop.locator('[data-agy-act="dismiss-switch-err"]');
  if (await dismissBtn.count()) await dismissBtn.click();
  await credPop.locator('[data-agy-row-switch="acc_5x"] .agy-pop-email').click();
  await credPop.locator('.agy-switch-alert.is-compact').waitFor({ state: 'visible' });
  assert.equal(await credPop.isVisible(), true, 'popover stays open to show inline recovery alert');

  // --- 3. Cross-view wiring: Usage (agents & overview) + Settings agents overview ---
  await page.evaluate(() => window.MH.go('#/usage/agents'));
  await page.locator('.us-acct-head .mh-tier-badge.is-tier-ultra-20x').waitFor({ state: 'visible' });
  await page.locator('.us-acct-head .mh-tier-badge.is-tier-team').waitFor({ state: 'visible' });

  await page.evaluate(() => window.MH.go('#/usage'));
  await page.locator('.us-qmini-head .mh-tier-badge.is-tier-ultra-20x').waitFor({ state: 'visible' });

  await page.evaluate(() => window.MH.go('#/settings/agents'));
  await page.locator('.st-agent-qchip .mh-tier-badge.is-tier-ultra-20x').waitFor({ state: 'visible' });

  // --- 4. Dark theme color, multi-line toast & overflow verification ---
  await page.evaluate(() => {
    window.MH.setTheme('dark');
    window.MH.go('#/settings/agents/antigravity');
  });
  await page.locator('[data-agy-row="acc_20x"]').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  const darkCheck = await page.evaluate(() => {
    document.querySelectorAll('.toast-region .toast').forEach((el) => el.remove());
    window.MH.toast('深色模式下多行提示同样应该保持优雅的圆角卡片与清晰关闭按钮，不会拉成椭圆气球。', { tone: 'err', duration: 10000 });
    const toastEl = document.querySelector('.toast-region .toast');
    const toastRadius = toastEl ? getComputedStyle(toastEl).borderRadius : '';
    const toastMulti = toastEl ? toastEl.classList.contains('is-multiline') : false;
    if (toastEl) toastEl.remove();

    const theme = document.documentElement.dataset.theme;
    const c20 = getComputedStyle(document.querySelector('[data-agy-row="acc_20x"] .mh-tier-badge')).color;
    const c5 = getComputedStyle(document.querySelector('[data-agy-row="acc_5x"] .mh-tier-badge')).color;
    const cPro = getComputedStyle(document.querySelector('[data-agy-row="acc_pro"] .mh-tier-badge')).color;
    const overflowX = document.documentElement.scrollWidth - window.innerWidth;
    return { theme, c20, c5, cPro, overflowX, toastRadius, toastMulti };
  });
  assert.equal(darkCheck.theme, 'dark');
  assert.equal(darkCheck.toastMulti, true);
  assert.equal(darkCheck.toastRadius, '14px');
  assert.notEqual(darkCheck.c20, badgeCheckLight.u20.color, 'Dark theme applies distinct warm-gold palette for Ultra 20x');
  assert.notEqual(darkCheck.c5, badgeCheckLight.u5.color, 'Dark theme applies distinct lavender palette for Ultra 5x');
  assert.notEqual(darkCheck.cPro, badgeCheckLight.pro.color, 'Dark theme applies distinct ice-blue palette for Pro');
  assert.ok(darkCheck.overflowX <= 1, `no page horizontal overflow in dark theme (got ${darkCheck.overflowX}px)`);

  assert.deepEqual(pageErrors, [], 'zero uncaught page errors across Light & Dark E2E');
});

test('Verifier regressions (#179): real cli-login 200 state sync, cliReady=false rebind tag, backend manual tier preservation, exact-email tier matching, and neutral toast close icon', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1366, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const nowIso = new Date().toISOString();
  let accounts = [
    {
      id: 'acc_boss',
      email: 'boss@gmail.com',
      label: '大号',
      isActive: true,
      tier: 'ultra-20x',
      tierLabel: 'Google AI Ultra 20x',
      tierSource: 'manual',
      tierOverride: { tier: 'ultra-20x', tierLabel: 'Google AI Ultra 20x' },
      cliReady: true,
      hasCliSnapshot: true,
      hasRefreshToken: true,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: { windows: [] },
    },
    {
      id: 'acc_stale',
      email: 'stale@gmail.com',
      label: '待重绑',
      isActive: false,
      tier: 'pro',
      tierLabel: 'Google AI Pro',
      tierSource: 'auto',
      tierOverride: null,
      // Real backend invalidation shape: hasCliSnapshot: true BUT cliReady: false!
      cliReady: false,
      hasCliSnapshot: true,
      hasRefreshToken: true,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: { windows: [] },
    },
  ];
  let activeAccountId = 'acc_boss';
  let activeCli = { signedIn: true, email: 'boss@gmail.com' };
  const patchCalls = [];
  const cliLoginBodies = [];

  const harnesses = [
    {
      id: 'antigravity', name: 'Antigravity', provider: 'Google', found: true, enabled: true, state: 'ok',
      version: '1.8.0', protocol: 'antigravity', loginCmd: 'agy login',
      // Deliberately a DIFFERENT email than isActive ('boss@gmail.com') to verify NO tier borrowing!
      auth: { detail: 'other-pro@gmail.com · Google OAuth' },
    },
  ];
  const quotaPayload = {
    fetchedAt: nowIso,
    accounts: [
      {
        engine: 'antigravity', available: true, email: 'other-pro@gmail.com', planLabel: 'Google AI Pro', auth: 'google', fetchedAt: nowIso,
        windows: [{ name: 'Gemini Pro', windowDurationMins: 10080, remainingPercent: 80, resetsIn: '5 天后重置' }],
      },
    ],
  };
  const sessionsMap = {
    s_other: {
      id: 's_other', title: '不同邮箱校验', project: 'D:/Proj', engine: 'antigravity',
      rev: 1, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
      messages: [{ id: 'u1', role: 'user', text: 'check', createdAt: nowIso }],
    },
  };
  const projects = { p1: { id: 'p1', path: 'D:/Proj', label: '彗心' } };

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      const method = req.method();
      if (sub === 'health') return route.fulfill({ json: { ok: true, bootId: 'boot_reg179', noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: [] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: sessionsMap, spaces: {}, tasks: {}, workflows: {},
            ui: { seen: {}, dismissed: {} },
            settings: { defaultEngine: 'antigravity', defaultProject: 'D:/Proj', antigravityOAuthExperimentalEnabled: true },
            projects,
            connections: Object.fromEntries(harnesses.map((h) => [h.id, h])),
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessionsMap) } });
      if (sub === 'sessions/s_other') return route.fulfill({ json: sessionsMap.s_other });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: harnesses } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(projects) } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      if (sub === 'usage/quota' || sub === 'quota') return route.fulfill({ json: quotaPayload });
      if (sub === 'usage' || sub.startsWith('usage/')) {
        return route.fulfill({ json: { ok: true, totals: { input: 0, output: 0, total: 0, turns: 0 }, daily: [], byEngine: [], byModel: [], requests: [] } });
      }
      if (sub === 'antigravity/accounts' && method === 'GET') {
        return route.fulfill({ json: { accounts, activeAccountId, activeCli, oauthExperimentalEnabled: true } });
      }
      if (sub === 'antigravity/accounts/acc_stale/switch' && method === 'POST') {
        return route.fulfill({ status: 400, json: { errorCode: 'CLI_BINDING_REQUIRED', message: '本机 CLI 绑定已失效，请重新绑定。' } });
      }
      if (sub === 'antigravity/accounts/cli-login' && method === 'POST') {
        const body = req.postDataJSON() || {};
        cliLoginBodies.push(body);
        accounts = accounts.map((a) => ({
          ...a,
          isActive: a.id === 'acc_stale',
          cliReady: a.id === 'acc_stale' ? true : a.cliReady,
          hasCliSnapshot: a.id === 'acc_stale' ? true : a.hasCliSnapshot,
        }));
        activeAccountId = 'acc_stale';
        activeCli = { signedIn: true, email: 'stale@gmail.com' };
        return route.fulfill({
          json: {
            ok: true,
            captured: true,
            account: accounts.find((a) => a.id === 'acc_stale'),
            accounts,
            activeAccountId,
            activeCli,
            message: '已核验本机 CLI 登录并收录账号。',
          },
        });
      }
      const pm = /^antigravity\/accounts\/([^/]+)$/.exec(sub);
      if (pm && method === 'PATCH') {
        const id = pm[1];
        const body = req.postDataJSON();
        patchCalls.push({ id, body });
        accounts = accounts.map((a) => (a.id === id ? { ...a, label: body.label != null ? body.label : a.label } : a));
        return route.fulfill({ json: { accounts, activeAccountId, activeCli } });
      }
      return route.fulfill({ json: {} });
    }
    const f = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return f.startsWith(web + path.sep) && fs.existsSync(f) ? route.fulfill({ path: f }) : route.abort();
  });

  // Fresh browser: EMPTY mh_agy_tier_overrides_v1 in localStorage!
  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: null }));
    localStorage.removeItem('mh_agy_tier_overrides_v1');
  });

  await page.goto(origin + '/#/settings/agents/antigravity', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-agy-row="acc_stale"]').waitFor({ state: 'visible' });

  // Regression #5: .toast.is-err close '×' icon stays neutral (NOT tinted bright error red!)
  const closeIconColors = await page.evaluate(() => {
    document.querySelectorAll('.toast-region .toast').forEach((e) => e.remove());
    window.MH.toast('这是一条较长的错误提示消息，用来校验右上角关闭图标保持中性灰色而不是亮红色。', { tone: 'err', duration: 15000 });
    const toast = document.querySelector('.toast-region .toast');
    const leadIcon = toast.querySelector(':scope > .ic');
    const closeBtn = toast.querySelector('.toast-close');
    const closeIcon = toast.querySelector('.toast-close .ic');
    const res = {
      leadColor: getComputedStyle(leadIcon).color,
      closeBtnColor: getComputedStyle(closeBtn).color,
      closeIconColor: getComputedStyle(closeIcon).color,
    };
    toast.remove();
    return res;
  });
  assert.notEqual(closeIconColors.closeIconColor, closeIconColors.leadColor, 'close icon on error toast must stay neutral, not error red');
  assert.equal(closeIconColors.closeIconColor, closeIconColors.closeBtnColor, 'close icon inherits neutral button color');

  // Regression #2: cliReady: false with hasCliSnapshot: true shows amber 'CLI 需重绑', NOT green 'CLI 就绪'
  const staleTag = await page.evaluate(() => {
    const el = document.querySelector('[data-agy-row="acc_stale"] .agy-ready-tag');
    return { text: el?.textContent?.trim(), isCli: el?.classList.contains('is-cli'), isOAuth: el?.classList.contains('is-oauth') };
  });
  assert.equal(staleTag.text, 'CLI 需重绑');
  assert.equal(staleTag.isCli, false);
  assert.equal(staleTag.isOAuth, true);

  // Regression #3: editLabel preserves backend tierSource:'manual' & tierOverride when localStorage is empty
  await page.locator('[data-agy-row="acc_boss"] [data-agy-act="label"]').click();
  await page.locator('[data-agy-label]').waitFor({ state: 'visible' });
  const editInit = await page.evaluate(() => ({
    hint: document.querySelector('.agy-field-hint')?.textContent || '',
    pressed20x: document.querySelector('.agy-tier-picker [data-tier-pick="ultra-20x"]')?.getAttribute('aria-pressed'),
  }));
  assert.match(editInit.hint, /当前手动标注：Ultra 20x/);
  assert.equal(editInit.pressed20x, 'true');
  await page.locator('[data-agy-label]').fill('更新备注但保留手动套餐');
  await page.locator('[data-agy-save-label]').click();
  await page.waitForFunction(() => !document.querySelector('[data-agy-save-label]'));
  assert.equal(patchCalls.length, 1);
  assert.equal(patchCalls[0].body.label, '更新备注但保留手动套餐');
  assert.equal(patchCalls[0].body.tier, 'ultra-20x', 'must NOT wipe backend manual tier with null when only editing remark');
  assert.equal(patchCalls[0].body.tierLabel, 'Ultra 20x');

  // Regression #4: exact-email matching — Usage, Settings & Thread popover show 'Pro' for other-pro@gmail.com, NEVER borrowing isActive boss@gmail.com's 'Ultra 20x'
  await page.evaluate(() => window.MH.go('#/usage/agents'));
  await page.locator('.us-acct-head .mh-tier-badge.is-tier-pro').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.us-acct-head .mh-tier-badge.is-tier-ultra-20x').count(), 0, 'Usage agents must not borrow unrelated isActive tier');

  await page.evaluate(() => window.MH.go('#/usage'));
  await page.locator('.us-qmini-head .mh-tier-badge.is-tier-pro').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.us-qmini-head .mh-tier-badge.is-tier-ultra-20x').count(), 0, 'Usage overview strip must not borrow unrelated isActive tier');

  await page.evaluate(() => window.MH.go('#/settings/agents'));
  await page.locator('.st-agent-qchip .mh-tier-badge.is-tier-pro').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.st-agent-qchip .mh-tier-badge.is-tier-ultra-20x').count(), 0, 'Settings agent chip must not borrow unrelated isActive tier');

  await page.evaluate(() => window.MH.go('#/task/s_other'));
  await page.locator('[data-action="th-agent-cred"][data-engine="antigravity"]').first().click();
  await page.locator('.th-cred-pop .th-cp-chips .mh-tier-badge.is-tier-pro').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.th-cred-pop .th-cp-chips .mh-tier-badge.is-tier-ultra-20x').count(), 0, 'Thread popover must not borrow unrelated isActive tier');

  // Regression #1: real backend POST /api/antigravity/accounts/cli-login 200 sends exact { accountId }, applies response, clears alert, updates active row & CLI badge!
  await page.evaluate(() => window.MH.go('#/settings/agents/antigravity'));
  await page.locator('[data-agy-row="acc_stale"] [data-agy-act="switch"]').click();
  await page.locator('[data-agy-switch-alert="acc_stale"]').waitFor({ state: 'visible' });
  await page.locator('[data-agy-switch-alert="acc_stale"] [data-agy-act="open-cli-bind"]').click();
  await page.locator('.agy-add-modal [data-cli-launch]').click();
  await page.waitForFunction(() => document.querySelector('[data-cli-email]')?.textContent?.trim() === 'stale@gmail.com');
  assert.deepEqual(cliLoginBodies, [{ accountId: 'acc_stale' }]);
  await page.locator('.agy-add-modal [data-close]').first().click();
  await page.waitForFunction(() =>
    document.querySelector('[data-agy-row="acc_stale"]')?.classList.contains('is-active')
    && /CLI 就绪/.test(document.querySelector('[data-agy-row="acc_stale"] .agy-meta-ok')?.textContent || '')
    && !document.querySelector('[data-agy-switch-alert="acc_stale"]')
  );

  assert.deepEqual(pageErrors, [], 'zero uncaught page errors in #179 regression test');
});

test('Wave 15 Chrome E2E: bulletproof avatars fallback/fade-in, humanized TLS error + inline retry, CLI_ROLLBACK_FAILED active clear, cli-login 180s timeout + modal-close abort, and strict conflict quota isolation', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1366, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const nowIso = new Date().toISOString();
  const validSvgDataUrl = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#4f46e5"/></svg>').toString('base64');

  let accounts = [
    {
      id: 'acc_broken_pic',
      email: 'broken.pic@gmail.com',
      name: 'Broken Pic',
      picture: 'http://huixin.invalid/blocked-google-avatar.jpg',
      isActive: true,
      tier: 'ultra-20x',
      tierLabel: 'Google AI Ultra 20x',
      cliReady: true,
      hasCliSnapshot: true,
      hasRefreshToken: true,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: { windows: [{ name: 'Gemini Pro', windowDurationMins: 10080, remainingPercent: 95, resetsIn: '5 天后重置' }] },
    },
    {
      id: 'acc_good_pic',
      email: 'good.pic@gmail.com',
      name: 'Good Pic',
      avatarUrl: validSvgDataUrl,
      isActive: false,
      tier: 'pro',
      tierLabel: 'Google AI Pro',
      cliReady: true,
      hasCliSnapshot: true,
      hasRefreshToken: true,
      status: 'error',
      statusMessage: 'Client network socket disconnected before secure TLS connection was established',
      lastCheckedAt: nowIso,
      quota: { windows: [] },
    },
  ];
  let activeAccountId = 'acc_broken_pic';
  let activeCli = { signedIn: false, email: '' };
  let refreshCount = 0;
  let listGetCount = 0;

  const harnesses = [
    {
      id: 'antigravity', name: 'Antigravity', provider: 'Google', found: true, enabled: true, state: 'ok',
      version: '1.8.0', protocol: 'antigravity', loginCmd: 'agy login',
      auth: { detail: 'Google CLI' }, // NO email on conflict!
    },
  ];
  // Conflict payload per docs/MH-Antigravity多账号与套餐.md line 32: BOTH accountId and email omitted!
  const conflictQuotaPayload = {
    fetchedAt: nowIso,
    accounts: [
      {
        engine: 'antigravity', available: true, auth: 'google', fetchedAt: nowIso,
        windows: [{ name: 'Gemini Pro', windowDurationMins: 10080, remainingPercent: 50, resetsIn: '3 天后重置' }],
      },
    ],
  };
  const sessionsMap = {
    s_conflict: {
      id: 's_conflict', title: '冲突不借套餐验证', project: 'D:/Proj', engine: 'antigravity',
      rev: 1, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
      messages: [{ id: 'u1', role: 'user', text: 'test', createdAt: nowIso }],
    },
  };
  const projects = { p1: { id: 'p1', path: 'D:/Proj', label: '彗心' } };

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/blocked-google-avatar.jpg') return route.abort('failed');
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      const method = req.method();
      if (sub === 'health') return route.fulfill({ json: { ok: true, bootId: 'boot_w15', noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: [] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: sessionsMap, spaces: {}, tasks: {}, workflows: {},
            ui: { seen: {}, dismissed: {} },
            settings: { defaultEngine: 'antigravity', defaultProject: 'D:/Proj', antigravityOAuthExperimentalEnabled: true },
            projects,
            connections: Object.fromEntries(harnesses.map((h) => [h.id, h])),
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: Object.values(sessionsMap) } });
      if (sub === 'sessions/s_conflict') return route.fulfill({ json: sessionsMap.s_conflict });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: harnesses } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses } });
      if (sub === 'projects') return route.fulfill({ json: { projects: Object.values(projects) } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      if (sub === 'usage/quota' || sub === 'quota') return route.fulfill({ json: conflictQuotaPayload });
      if (sub === 'usage' || sub.startsWith('usage/')) {
        return route.fulfill({ json: { ok: true, totals: { input: 0, output: 0, total: 0, turns: 0 }, daily: [], byEngine: [], byModel: [], requests: [] } });
      }
      if (sub === 'antigravity/accounts' && method === 'GET') {
        listGetCount++;
        return route.fulfill({ json: { accounts, activeAccountId, activeCli } });
      }
      if (sub === 'antigravity/accounts/acc_good_pic/refresh' && method === 'POST') {
        refreshCount++;
        accounts = accounts.map((a) => (a.id === 'acc_good_pic' ? { ...a, status: 'ok', statusMessage: null } : a));
        return route.fulfill({ json: { accounts, activeAccountId, activeCli } });
      }
      if (sub === 'antigravity/accounts/acc_good_pic/switch' && method === 'POST') {
        accounts = accounts.map((a) => ({ ...a, isActive: false }));
        activeAccountId = null;
        return route.fulfill({ status: 500, json: { code: 'CLI_ROLLBACK_FAILED', error: '原凭据恢复失败' } });
      }
      return route.fulfill({ json: {} });
    }
    const f = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return f.startsWith(web + path.sep) && fs.existsSync(f) ? route.fulfill({ path: f }) : route.abort();
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: null }));
    localStorage.removeItem('mh_agy_tier_overrides_v1');
  });

  await page.goto(origin + '/#/settings/agents/antigravity', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-agy-row="acc_broken_pic"]').waitFor({ state: 'visible' });

  // 1. Bulletproof avatars: broken image removed (monogram visible!), valid data/proxy image fades in (.is-loaded), ZERO inline onload/onerror!
  await page.waitForFunction(() =>
    !document.querySelector('[data-agy-row="acc_broken_pic"] img.agy-av-img')
    && document.querySelector('[data-agy-row="acc_good_pic"] img.agy-av-img.is-loaded')
  );
  const avatarCheck = await page.evaluate(() => {
    const brokenRow = document.querySelector('[data-agy-row="acc_broken_pic"]');
    const goodRow = document.querySelector('[data-agy-row="acc_good_pic"]');
    const html = document.querySelector('[data-g="agy-accounts"]')?.innerHTML || '';
    return {
      brokenMono: brokenRow.querySelector('.agy-av-mono')?.textContent?.trim(),
      brokenHasTone: /\bagy-av-tone-[0-7]\b/.test(brokenRow.querySelector('.agy-av')?.className || ''),
      brokenHasRing: brokenRow.querySelector('.agy-av')?.classList.contains('is-ring-ultra-20x'),
      brokenHasDot: !!brokenRow.querySelector('.agy-av-dot'),
      goodImgLoaded: goodRow.querySelector('img.agy-av-img')?.classList.contains('is-loaded'),
      hasInlineHandler: /\bon(?:load|error)\s*=/i.test(html),
    };
  });
  assert.equal(avatarCheck.brokenMono, 'B');
  assert.equal(avatarCheck.brokenHasTone, true);
  assert.equal(avatarCheck.brokenHasRing, true);
  assert.equal(avatarCheck.brokenHasDot, true);
  assert.equal(avatarCheck.goodImgLoaded, true);
  assert.equal(avatarCheck.hasInlineHandler, false, 'CSP-safe: zero inline onload/onerror strings');

  // 2. Humanized TLS error + inline retry button + NO noisy 正常 pill on healthy row
  const errUi = await page.evaluate(() => {
    const errEl = document.querySelector('[data-agy-row="acc_good_pic"] .agy-acct-err');
    const healthyPills = Array.from(document.querySelectorAll('[data-agy-row="acc_broken_pic"] .agy-pill')).map((p) => p.textContent.trim());
    return {
      errText: errEl?.querySelector('.agy-acct-err-main')?.textContent?.trim() || '',
      errTitle: errEl?.getAttribute('title') || '',
      hasRetryBtn: !!errEl?.querySelector('[data-agy-act="refresh"]'),
      healthyPills,
    };
  });
  assert.equal(errUi.errText, '代理或 TLS 连接中断，未能拉取额度');
  assert.match(errUi.errTitle, /Client network socket disconnected/);
  assert.equal(errUi.hasRetryBtn, true);
  assert.equal(errUi.healthyPills.includes('正常'), false);

  // Clicking inline 重试 refreshes & clears error strip
  await page.locator('[data-agy-row="acc_good_pic"] .agy-acct-err [data-agy-act="refresh"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-agy-row="acc_good_pic"] .agy-acct-err'));
  assert.equal(refreshCount, 1);

  // 3. Strict quota conflict isolation: Usage, Settings & Thread popover NEVER borrow isActive Ultra 20x when quota omits accountId & email!
  await page.evaluate(() => window.MH.go('#/usage/agents'));
  await page.locator('.us-acct').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('.us-acct-head .mh-tier-badge.is-tier-ultra-20x').count(), 0, 'Usage agents must NOT borrow isActive tier on conflict');

  await page.evaluate(() => window.MH.go('#/usage'));
  await page.locator('.us-qmini-acct').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('.us-qmini-head .mh-tier-badge.is-tier-ultra-20x').count(), 0, 'Usage overview must NOT borrow isActive tier on conflict');

  await page.evaluate(() => window.MH.go('#/settings/agents'));
  await page.locator('.st-agent-qchip').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('.st-agent-qchip .mh-tier-badge.is-tier-ultra-20x').count(), 0, 'Settings agent chip must NOT borrow isActive tier on conflict');

  await page.evaluate(() => window.MH.go('#/task/s_conflict'));
  await page.locator('[data-action="th-agent-cred"][data-engine="antigravity"]').first().click();
  await page.locator('.th-cred-pop').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.th-cred-pop .th-cp-chips .mh-tier-badge.is-tier-ultra-20x').count(), 0, 'Thread popover must NOT borrow isActive tier on conflict');

  // 4. CLI_ROLLBACK_FAILED clears active state, reloads accounts, and NEVER claims 已回滚
  await page.evaluate(() => window.MH.go('#/settings/agents/antigravity'));
  await page.locator('[data-agy-row="acc_good_pic"]').waitFor({ state: 'visible' });
  const getsBefore = listGetCount;
  await page.locator('[data-agy-row="acc_good_pic"] [data-agy-act="switch"]').click();
  await page.locator('[data-agy-switch-alert="acc_good_pic"]').waitFor({ state: 'visible' });
  const rbCheck = await page.evaluate(() => {
    const snap = window.MH.agyAccounts.snapshot();
    const alertText = document.querySelector('[data-agy-switch-alert="acc_good_pic"]')?.textContent || '';
    const toasts = Array.from(document.querySelectorAll('.toast-region .toast'));
    const toastText = toasts.length ? toasts[toasts.length - 1].textContent : '';
    return { activeId: snap.activeAccountId, anyActive: snap.accounts.some((a) => a.isActive), alertText, toastText };
  });
  assert.equal(rbCheck.activeId, null, 'CLI_ROLLBACK_FAILED clears activeAccountId');
  assert.equal(rbCheck.anyActive, false, 'CLI_ROLLBACK_FAILED clears active account flags');
  assert.equal(/已回滚/.test(rbCheck.alertText), false, 'CLI_ROLLBACK_FAILED alert never says 已回滚');
  assert.equal(/已回滚/.test(rbCheck.toastText), false, 'CLI_ROLLBACK_FAILED toast never says 已回滚');
  assert.ok(listGetCount > getsBefore, 'CLI_ROLLBACK_FAILED triggers forced account reload');

  // 5. POST /api/antigravity/accounts/cli-login passes timeoutMs: 180000 and aborts signal cleanly on modal close!
  await page.evaluate(() => {
    const origPost = window.MH.api.post;
    window.__cliLoginSpy = [];
    window.MH.api.post = function (p, body, opts) {
      if (p === '/api/antigravity/accounts/cli-login') {
        const rec = { timeoutMs: opts && opts.timeoutMs, hasSignal: Boolean(opts && opts.signal), aborted: false };
        window.__cliLoginSpy.push(rec);
        return new Promise((_, reject) => {
          if (opts && opts.signal) {
            opts.signal.addEventListener('abort', () => {
              rec.aborted = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          }
        });
      }
      return origPost.apply(this, arguments);
    };
  });
  await page.locator('[data-agy-act="open-cli-bind"]').first().click();
  await page.locator('.agy-add-modal [data-cli-launch]').waitFor({ state: 'visible' });
  await page.locator('.agy-add-modal [data-cli-launch]').click();
  await page.locator('.agy-add-modal [data-cli-cancel]').waitFor({ state: 'visible' });
  const beforeCloseSpy = await page.evaluate(() => window.__cliLoginSpy[0]);
  assert.equal(beforeCloseSpy.timeoutMs, 180000, 'cli-login request uses 180000ms timeout');
  assert.equal(beforeCloseSpy.hasSignal, true, 'cli-login passes AbortSignal');
  assert.equal(beforeCloseSpy.aborted, false);
  await page.locator('.agy-add-modal [data-close]').first().click();
  const afterCloseSpy = await page.evaluate(() => window.__cliLoginSpy[0]);
  assert.equal(afterCloseSpy.aborted, true, 'closing CLI Bind modal aborts pending cli-login request');

  assert.deepEqual(pageErrors, [], 'zero uncaught page errors in Wave 15 E2E');
});

test('Wave 15.1 contract alignment (#187): Plus tier PATCH round-trip, exact { accountId } vs {} payloads on cli-login & capture-current, and CLI_ACCOUNT_MISMATCH display', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1366, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const nowIso = new Date().toISOString();
  let accounts = [
    {
      id: 'acc_plus',
      email: 'plus.user@gmail.com',
      label: '初始备注',
      isActive: true,
      tier: 'plus',
      tierLabel: 'Google AI Plus',
      tierSource: 'manual',
      tierOverride: { tier: 'plus', tierLabel: 'Google AI Plus' },
      cliReady: true,
      hasCliSnapshot: true,
      hasRefreshToken: true,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: { windows: [] },
    },
    {
      id: 'acc_bind',
      email: 'bind.target@gmail.com',
      label: '',
      isActive: false,
      tier: 'pro',
      tierLabel: 'Google AI Pro',
      cliReady: false,
      hasCliSnapshot: false,
      hasRefreshToken: true,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: { windows: [] },
    },
  ];
  const patchCalls = [];
  const cliLoginBodies = [];
  const captureBodies = [];
  let failNextCaptureMismatch = false;

  const harnesses = [
    { id: 'antigravity', name: 'Antigravity', provider: 'Google', found: true, enabled: true, state: 'ok', version: '1.8.0', protocol: 'antigravity', loginCmd: 'agy login' },
  ];

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      const method = req.method();
      if (sub === 'health') return route.fulfill({ json: { ok: true, bootId: 'boot_w151', noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: [] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: {}, spaces: {}, tasks: {}, workflows: {},
            ui: { seen: {}, dismissed: {} },
            settings: { defaultEngine: 'antigravity' },
            projects: {},
            connections: { antigravity: harnesses[0] },
          },
        });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: [] } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: harnesses } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses } });
      if (sub === 'projects') return route.fulfill({ json: { projects: [] } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      if (sub === 'antigravity/accounts' && method === 'GET') {
        return route.fulfill({ json: { accounts, activeAccountId: 'acc_plus', activeCli: { signedIn: true, email: 'plus.user@gmail.com' } } });
      }
      if (sub === 'antigravity/accounts/acc_bind/switch' && method === 'POST') {
        return route.fulfill({ status: 400, json: { code: 'CLI_BINDING_REQUIRED', message: '缺少本机绑定' } });
      }
      if (sub === 'antigravity/accounts/cli-login' && method === 'POST') {
        cliLoginBodies.push(req.postDataJSON() || {});
        return route.fulfill({ json: { ok: true, captured: true, account: accounts[1], accounts, activeAccountId: 'acc_plus', activeCli: { signedIn: true, email: 'plus.user@gmail.com' }, message: 'ok' } });
      }
      if (sub === 'antigravity/accounts/capture-current' && method === 'POST') {
        captureBodies.push(req.postDataJSON() || {});
        if (failNextCaptureMismatch) {
          failNextCaptureMismatch = false;
          return route.fulfill({ status: 400, json: { code: 'CLI_ACCOUNT_MISMATCH', message: '当前 CLI 登录邮箱与目标账号不一致' } });
        }
        return route.fulfill({ json: { ok: true, account: accounts[0], accounts, activeAccountId: 'acc_plus', activeCli: { signedIn: true, email: 'plus.user@gmail.com' } } });
      }
      const pm = /^antigravity\/accounts\/([^/]+)$/.exec(sub);
      if (pm && method === 'PATCH') {
        const id = pm[1];
        const body = req.postDataJSON();
        patchCalls.push({ id, body });
        accounts = accounts.map((a) => (a.id === id ? {
          ...a,
          label: body.label != null ? body.label : a.label,
          tier: body.tier !== undefined ? body.tier : a.tier,
          tierLabel: body.tierLabel !== undefined ? body.tierLabel : a.tierLabel,
          tierSource: body.tier ? 'manual' : null,
          tierOverride: body.tier ? { tier: body.tier, tierLabel: body.tierLabel } : null,
        } : a));
        return route.fulfill({ json: { accounts, activeAccountId: 'acc_plus', activeCli: { signedIn: true, email: 'plus.user@gmail.com' } } });
      }
      return route.fulfill({ json: {} });
    }
    const f = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return f.startsWith(web + path.sep) && fs.existsSync(f) ? route.fulfill({ path: f }) : route.abort();
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: null }));
    localStorage.removeItem('mh_agy_tier_overrides_v1');
  });

  await page.goto(origin + '/#/settings/agents/antigravity', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-agy-row="acc_plus"]').waitFor({ state: 'visible' });

  // 1. Plus tier PATCH round-trip: remark-only edit preserves plus (never overwrites to team), and selecting Plus on another row sends { tier: 'plus', tierLabel: 'Plus' }
  await page.locator('[data-agy-row="acc_plus"] [data-agy-act="label"]').click();
  await page.locator('[data-agy-label]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.agy-tier-picker [data-tier-pick="plus"]').getAttribute('aria-pressed'), 'true', 'Plus chip must be pre-selected');
  await page.locator('[data-agy-label]').fill('保留 Plus 备注');
  await page.locator('[data-agy-save-label]').click();
  await page.waitForFunction(() => !document.querySelector('[data-agy-save-label]'));
  assert.deepEqual(patchCalls[0], { id: 'acc_plus', body: { label: '保留 Plus 备注', tier: 'plus', tierLabel: 'Plus' } });

  await page.locator('[data-agy-row="acc_bind"] [data-agy-act="label"]').click();
  await page.locator('.agy-tier-picker [data-tier-pick="plus"]').click();
  await page.locator('[data-agy-save-label]').click();
  await page.waitForFunction(() => document.querySelector('[data-agy-row="acc_bind"] .mh-tier-badge')?.dataset.tier === 'plus');
  assert.equal(patchCalls[1].body.tier, 'plus');
  assert.equal(patchCalls[1].body.tierLabel, 'Plus');

  // 2. Targeted CLI Bind modal (from row alert) sends exact { accountId } on cli-login & capture-current, and surfaces CLI_ACCOUNT_MISMATCH clearly!
  await page.locator('[data-agy-row="acc_bind"] [data-agy-act="switch"]').click();
  await page.locator('[data-agy-switch-alert="acc_bind"] [data-agy-act="open-cli-bind"]').click();
  await page.locator('.agy-add-modal [data-cli-launch]').waitFor({ state: 'visible' });
  await page.locator('.agy-add-modal [data-cli-launch]').click();
  await page.waitForFunction(() => document.querySelector('[data-cli-status]')?.classList.contains('is-ok'));

  failNextCaptureMismatch = true;
  await page.locator('.agy-add-modal [data-cli-capture]').click();
  await page.waitForFunction(() => document.querySelector('[data-cli-status]')?.classList.contains('is-err'));
  const mismatchStatus = await page.locator('[data-cli-status]').textContent();
  assert.match(mismatchStatus, /本机 CLI 登录邮箱与目标账号不一致/, 'capture-current surfaces humanized CLI_ACCOUNT_MISMATCH');
  assert.match(mismatchStatus, /核对/);
  await page.locator('.agy-add-modal [data-close]').first().click();

  // 3. New-account CLI Bind modal (from toolbar, no targetId) sends exact {} on BOTH cli-login & capture-current!
  await page.locator('.agy-acct-bar [data-agy-act="open-cli-bind"]').click();
  await page.locator('.agy-add-modal [data-cli-launch]').waitFor({ state: 'visible' });
  await page.locator('.agy-add-modal [data-cli-launch]').click();
  await page.waitForFunction(() => document.querySelector('[data-cli-status]')?.classList.contains('is-ok'));
  await page.locator('.agy-add-modal [data-cli-capture]').click();
  await page.waitForFunction(() => document.querySelector('[data-cli-status]')?.textContent?.includes('已成功绑定'));

  assert.deepEqual(cliLoginBodies, [{ accountId: 'acc_bind' }, {}], 'cli-login sends exact { accountId } for target and {} for new account');
  assert.deepEqual(captureBodies, [{ accountId: 'acc_bind' }, {}], 'capture-current sends exact { accountId } for target and {} for new account');
  assert.deepEqual(pageErrors, [], 'zero uncaught page errors in Wave 15.1 E2E');
});

test('Wave 16 unit (#190): strict avatarUrl precedence blocks external picture leak, strips /avatar query, and updates data-av-rev within the same minute', () => {
  const { MH } = createAgyVm();
  const agy = MH.agyAccounts;

  // Explicit avatarUrl: null / '' MUST NOT fall back to acc.picture (zero external leak!)
  const noAvatarHtml = agy.renderAvatar({
    id: 'ag_leak1', email: 'leak@example.test',
    avatarUrl: null, picture: 'https://lh3.googleusercontent.com/a/should-not-leak',
  });
  assert.doesNotMatch(noAvatarHtml, /<img/, 'avatarUrl: null must not leak external picture');
  assert.doesNotMatch(noAvatarHtml, /googleusercontent/);
  assert.match(noAvatarHtml, /agy-av-mono">L</);

  const emptyAvatarHtml = agy.renderAvatar({
    id: 'ag_leak2', email: 'leak2@example.test',
    avatarUrl: '', picture: 'https://lh3.googleusercontent.com/a/should-not-leak',
  });
  assert.doesNotMatch(emptyAvatarHtml, /<img/, 'empty avatarUrl must not leak external picture');

  // Legacy mock without avatarUrl key still works with acc.picture
  const legacyHtml = agy.renderAvatar({
    id: 'ag_legacy', email: 'old@example.test',
    picture: 'https://lh3.googleusercontent.com/a/legacy',
  });
  assert.match(legacyHtml, /src="https:\/\/lh3\.googleusercontent\.com\/a\/legacy"/);

  // /avatar query string stripped + data-av-rev changes when lastCheckedAt updates within the same minute!
  const rev1 = agy.renderAvatar({
    id: 'ag_proxy', email: 'proxy@example.test',
    avatarUrl: '/api/antigravity/accounts/ag_proxy/avatar?bad=1',
    updatedAt: '2026-12-17T10:00:01.000Z',
    lastCheckedAt: '2026-12-17T10:00:05.000Z',
  });
  const rev2 = agy.renderAvatar({
    id: 'ag_proxy', email: 'proxy@example.test',
    avatarUrl: '/api/antigravity/accounts/ag_proxy/avatar',
    updatedAt: '2026-12-17T10:00:01.000Z',
    lastCheckedAt: '2026-12-17T10:00:25.000Z',
  });
  assert.match(rev1, /src="\/api\/antigravity\/accounts\/ag_proxy\/avatar"/, 'strips any query string from /avatar src');
  assert.doesNotMatch(rev1, /bad=1/);
  assert.match(rev1, /data-av-rev="2026-12-17T10:00:01\.000Z\|2026-12-17T10:00:05\.000Z"/);
  assert.notEqual(rev1, rev2, 'same-minute retry changes data-av-rev so DOM remounts <img> without touching src URL');
});

test('Wave 16 real-server joint Chrome E2E (#190): same-origin /avatar proxy PNG display, 502 monogram fallback, live account switch + memory cache reuse, and real server restart + disk cache reuse (Light & Dark)', {
  timeout: 60000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-w16-avatar-joint-'));
  const dataDir = path.join(root, 'data');
  const accountsDir = path.join(dataDir, 'antigravity-accounts');
  const home = path.join(root, 'home');
  const project = path.join(root, 'proj');
  fs.mkdirSync(accountsDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });

  const idA = 'ag_alpha1111111111';
  const idB = 'ag_beta2222222222';
  const emailA = 'alpha@example.test';
  const emailB = 'beta@example.test';
  const picA = 'https://lh3.googleusercontent.com/a/alpha-photo';
  const picB = 'https://lh3.googleusercontent.com/a/beta-fail';
  // Real valid 1x1 PNG bytes
  const alphaPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z88PAAMuAR4H/mxtAAAAAElFTkSuQmCC', 'base64');

  const primarySlot = 'gemini:antigravity-unified';
  const blobs = new Map([
    [emailA, Buffer.from([0xff, 0, 6, 7, 1, 0x81, 0x80, 8]).toString('base64')],
    [emailB, Buffer.from([0xff, 0, 6, 7, 2, 0x81, 0x80, 8]).toString('base64')],
  ]);
  const slots = new Map([
    [primarySlot, { target: primarySlot, userName: 'slot-' + primarySlot, persist: 2, blobBase64: blobs.get(emailA) }],
  ]);
  const keyring = {
    async readGenericCredential(target) {
      const hit = slots.get(target);
      return { ok: true, found: !!hit, target, ...hit };
    },
    async writeGenericCredential({ targetName, userName, persist, blobBase64 }) {
      slots.set(targetName, { target: targetName, userName, persist, blobBase64 });
      return { ok: true, target: targetName };
    },
    async deleteGenericCredential(target) {
      return { ok: true, target, deleted: slots.delete(target) };
    },
  };

  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(accountsDir, 'accounts.json'), JSON.stringify({
    version: 1,
    activeAccountId: idA,
    accounts: [
      {
        id: idA, email: emailA, name: 'Alpha', label: '主力大号',
        picture: picA, tier: 'ultra-20x', tierLabel: 'Google AI Ultra 20x',
        hasCliSnapshot: true, hasRefreshToken: true, status: 'ok',
        createdAt: nowIso, updatedAt: nowIso, lastCheckedAt: nowIso,
        quota: { windows: [{ name: 'Gemini Pro', windowDurationMins: 10080, remainingPercent: 90, resetsIn: '5 天后重置' }] },
      },
      {
        id: idB, email: emailB, name: 'Beta', label: '备用 Pro',
        picture: picB, tier: 'pro', tierLabel: 'Google AI Pro',
        hasCliSnapshot: true, hasRefreshToken: true, status: 'ok',
        createdAt: nowIso, updatedAt: nowIso, lastCheckedAt: nowIso,
        quota: { windows: [{ name: 'Gemini Pro', windowDurationMins: 10080, remainingPercent: 70, resetsIn: '4 天后重置' }] },
      },
    ],
  }, null, 2));

  // Shared in-memory vault seeded with CLI keyring snapshots so real POST /:id/switch succeeds across Server #1 and Server #2
  const sharedAccountVault = createMemoryVault();
  await sharedAccountVault.set(idA, JSON.stringify({
    cliKeyring: { targetName: primarySlot, userName: 'slot-' + primarySlot, persist: 2, blobBase64: blobs.get(emailA) },
  }));
  await sharedAccountVault.set(idB, JSON.stringify({
    cliKeyring: { targetName: primarySlot, userName: 'slot-' + primarySlot, persist: 2, blobBase64: blobs.get(emailB) },
  }));

  const agyHarness = {
    id: 'antigravity', name: 'Antigravity', provider: 'Google',
    protocol: 'antigravity', found: true, enabled: true, state: 'ok',
    version: '1.9.0', command: 'never-run', args: [], loginCmd: 'agy login',
  };

  async function bootServer(httpRequestImpl) {
    const accounts = createAntigravityAccounts({
      dataDir: accountsDir,
      keyring,
      vault: sharedAccountVault,
      openBrowser: () => false,
      httpRequest: httpRequestImpl,
      async runAgy(args) {
        const cmd = args.join(' ');
        if (cmd === 'login --status') {
          const cur = slots.get(primarySlot);
          const em = [...blobs].find(([, b]) => b === cur?.blobBase64)?.[0];
          return { stdout: em ? `Signed in as ${em} (Google OAuth).` : 'Not signed in.', stderr: '' };
        }
        if (cmd === 'usage --json') {
          return { stdout: JSON.stringify({ groups: [] }), stderr: '' };
        }
        throw new Error('unexpected agy cmd: ' + cmd);
      },
    });
    const scanner = {
      peek: () => [agyHarness],
      scanHarnessesAsync: async () => [agyHarness],
      subscribe: () => () => {},
      status: () => ({ scanning: false }),
      readLocalAuthAsync: async () => ({}),
      async close() {},
    };
    const relay = createRelay({
      dataDir,
      resolveEngines: () => [agyHarness],
      harnessScanner: scanner,
      antigravityAccounts: accounts,
      artifactTimer: false,
      schedules: { timer: false },
      projectMenu: { timer: false },
      libraryHome: home,
      skillRoots: [],
      mcpSources: [],
      integrationEnv: {},
      modelSourceVault: createMemoryVault(),
      nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
      git: { run: async () => ({ ok: false }) },
      noModelCalls: true,
    });
    // Prevent fake CLI command ('never-run') from spawning a real model-discovery process during E2E
    if (relay.registry) {
      relay.registry.models = async () => ({ engine: 'antigravity', models: [], source: 'test' });
    }
    // Seed a real Antigravity session for top-bar popover checks
    if (!relay.store.state.sessions.s_joint) {
      relay.store.state.sessions.s_joint = {
        id: 's_joint', title: 'Wave 16 真服务联调会话', project, engine: 'antigravity',
        rev: 1, busy: false, createdAt: nowIso, updatedAt: nowIso, lastActivityAt: nowIso,
        messages: [
          { id: 'u1', role: 'user', text: '测试同源头像代理', createdAt: nowIso },
          { id: 'a1', role: 'agent', engine: 'antigravity', status: 'completed', text: '准备就绪', createdAt: nowIso },
        ],
      };
      relay.saveNow();
    }
    const server = createAppServer({ relay, publicDir: web, port: 0, noModelCalls: true });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const baseUrl = 'http://127.0.0.1:' + server.address().port;
    const stop = async () => {
      await server.closeRemoteControl?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      relay.jobs?.clear?.();
      await relay.close?.({ discardWrites: true });
    };
    return { server, relay, accounts, baseUrl, stop };
  }

  let s1 = null;
  let s2 = null;
  t.after(async () => {
    if (s1) await s1.stop();
    if (s2) await s2.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // --- Boot Server #1 ---
  let upstreamCallsA_s1 = 0;
  let upstreamCallsB_s1 = 0;
  s1 = await bootServer(async (req) => {
    if (req.url === picA) {
      upstreamCallsA_s1++;
      return { status: 200, headers: { 'content-type': 'image/png' }, data: alphaPng };
    }
    if (req.url === picB) {
      upstreamCallsB_s1++;
      throw new Error('ECONNRESET simulated upstream avatar failure');
    }
    return { status: 200, headers: { 'content-type': 'application/json' }, data: {} };
  });

  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  const externalGoogleHits = [];
  const avatarResponses = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('request', (req) => {
    if (/googleusercontent\.com/i.test(req.url())) externalGoogleHits.push(req.url());
  });
  page.on('response', (res) => {
    if (/\/api\/antigravity\/accounts\/[^/]+\/avatar/.test(res.url())) {
      avatarResponses.push({
        url: res.url(),
        status: res.status(),
        contentType: res.headers()['content-type'] || '',
        corp: res.headers()['cross-origin-resource-policy'] || '',
      });
    }
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: null }));
  });

  // (a) Real Image Display via Same-Origin avatarUrl + (b) 502 Monogram Fallback
  await page.goto(s1.baseUrl + '/#/settings/agents/antigravity', { waitUntil: 'domcontentloaded' });
  await page.locator(`[data-agy-row="${idA}"]`).waitFor({ state: 'visible' });
  await page.waitForFunction(({ a, b }) => {
    const imgA = document.querySelector(`[data-agy-row="${a}"] img.agy-av-img.is-loaded`);
    const imgB = document.querySelector(`[data-agy-row="${b}"] img.agy-av-img`);
    return Boolean(imgA && imgA.naturalWidth > 0 && !imgB);
  }, { a: idA, b: idB });

  const stepAB = await page.evaluate(({ a, b }) => {
    const rowA = document.querySelector(`[data-agy-row="${a}"]`);
    const rowB = document.querySelector(`[data-agy-row="${b}"]`);
    const imgA = rowA.querySelector('img.agy-av-img');
    return {
      srcA: imgA?.getAttribute('src') || '',
      naturalWidthA: imgA?.naturalWidth || 0,
      hasLoadedA: imgA?.classList.contains('is-loaded') || false,
      hasDotA: !!rowA.querySelector('.agy-av-dot'),
      imgCountB: rowB.querySelectorAll('img.agy-av-img').length,
      monoB: rowB.querySelector('.agy-av-mono')?.textContent?.trim() || '',
      hasToneB: /\bagy-av-tone-[0-7]\b/.test(rowB.querySelector('.agy-av')?.className || ''),
    };
  }, { a: idA, b: idB });

  assert.equal(stepAB.srcA, `/api/antigravity/accounts/${idA}/avatar`, 'img src uses clean same-origin /avatar path without query string');
  assert.ok(stepAB.naturalWidthA > 0, 'Account A real PNG loaded');
  assert.equal(stepAB.hasLoadedA, true);
  assert.equal(stepAB.hasDotA, true);
  assert.equal(stepAB.imgCountB, 0, '502 failed Account B avatar removes <img> cleanly');
  assert.equal(stepAB.monoB, 'B', 'Account B shows crisp monogram B');
  assert.equal(stepAB.hasToneB, true);
  assert.deepEqual(externalGoogleHits, [], 'ZERO browser requests sent directly to googleusercontent.com');

  const respA = avatarResponses.find((r) => r.url.endsWith(`/api/antigravity/accounts/${idA}/avatar`));
  const respB = avatarResponses.find((r) => r.url.endsWith(`/api/antigravity/accounts/${idB}/avatar`));
  assert.ok(respA, 'observed same-origin /avatar response for Account A');
  assert.equal(respA.status, 200);
  assert.equal(respA.contentType, 'image/png');
  assert.equal(respA.corp, 'same-origin');
  assert.ok(respB && respB.status === 502, 'Account B /avatar returned 502 on upstream failure');
  assert.equal(upstreamCallsA_s1, 1, 'Account A upstream fetched exactly once on Server #1');
  assert.ok(upstreamCallsB_s1 >= 1);

  // (c) Live Account Switch (A -> B) + Memory Cache Reuse on Popover
  await page.locator(`[data-agy-row="${idB}"] [data-agy-act="switch"]`).click();
  await page.waitForFunction(({ a, b }) => {
    const rowA = document.querySelector(`[data-agy-row="${a}"]`);
    const rowB = document.querySelector(`[data-agy-row="${b}"]`);
    const cliText = document.querySelector('.agy-acct-cli-note')?.textContent || '';
    return Boolean(
      rowB?.classList.contains('is-active')
      && rowB?.querySelector('.agy-av-dot')
      && !rowA?.classList.contains('is-active')
      && !rowA?.querySelector('.agy-av-dot')
      && cliText.includes('beta@example.test')
    );
  }, { a: idA, b: idB });

  // Open Thread Top-Bar popover on Server #1 -> Account A re-renders from backend memory cache (upstreamCallsA_s1 stays 1!)
  await page.evaluate(() => window.MH.go('#/task/s_joint'));
  await page.locator('[data-action="th-agent-cred"][data-engine="antigravity"]').first().click();
  await page.locator('.th-cred-pop .agy-pop-list').waitFor({ state: 'visible' });
  await page.waitForFunction(({ a, b }) => {
    const imgA = document.querySelector(`.th-cred-pop img.agy-av-img.is-loaded[src="/api/antigravity/accounts/${a}/avatar"]`);
    const imgB = document.querySelector(`.th-cred-pop img.agy-av-img[src*="${b}"]`);
    return Boolean(imgA && imgA.naturalWidth > 0 && !imgB);
  }, { a: idA, b: idB });
  const popS1 = await page.evaluate((b) => {
    const pop = document.querySelector('.th-cred-pop');
    const activeRow = pop.querySelector('.agy-pop-row.is-active');
    return {
      activeEmail: activeRow?.querySelector('.agy-pop-email')?.textContent?.trim() || '',
      hasActiveDot: !!activeRow?.querySelector('.agy-av-dot'),
      bImgs: pop.querySelectorAll(`img.agy-av-img[src*="${b}"]`).length,
    };
  }, idB);
  assert.equal(popS1.activeEmail, emailB, 'Top-bar popover reflects switched active Account B');
  assert.equal(popS1.hasActiveDot, true);
  assert.equal(popS1.bImgs, 0);
  assert.equal(upstreamCallsA_s1, 1, 'Memory cache served Account A across switch & popover with ZERO extra upstream fetches');

  // Verify disk cache file was actually written before restarting Server #1 -> Server #2
  const diskAvatarFiles = fs.readdirSync(path.join(accountsDir, 'avatars')).filter((f) => f.endsWith('.bin'));
  assert.equal(diskAvatarFiles.length, 1, 'Account A avatar persisted to avatars/*.bin disk cache');

  // (d) Real Server Restart + Disk Cache Reuse in Dark Theme (ZERO upstream fetches for Account A on Server #2!)
  await context.close();
  await s1.stop();
  s1 = null;

  let upstreamCallsA_s2 = 0;
  s2 = await bootServer(async (req) => {
    if (req.url === picA) {
      upstreamCallsA_s2++;
      throw new Error('Server #2 must serve Account A from disk cache without hitting upstream!');
    }
    if (req.url === picB) {
      throw new Error('ECONNRESET still failing on Server #2');
    }
    return { status: 200, headers: { 'content-type': 'application/json' }, data: {} };
  });

  const darkContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => darkContext.close());
  const darkPage = await darkContext.newPage();
  darkPage.setDefaultTimeout(12000);
  darkPage.on('pageerror', (err) => pageErrors.push(err.message));
  darkPage.on('request', (req) => {
    if (/googleusercontent\.com/i.test(req.url())) externalGoogleHits.push(req.url());
  });
  await darkPage.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'dark', space: null }));
  });

  await darkPage.goto(s2.baseUrl + '/#/settings/agents/antigravity', { waitUntil: 'domcontentloaded' });
  await darkPage.locator(`[data-agy-row="${idA}"]`).waitFor({ state: 'visible' });
  await darkPage.evaluate(() => window.MH.setTheme('dark'));
  await darkPage.waitForFunction(({ a, b }) => {
    const imgA = document.querySelector(`[data-agy-row="${a}"] img.agy-av-img.is-loaded`);
    const imgB = document.querySelector(`[data-agy-row="${b}"] img.agy-av-img`);
    return Boolean(document.documentElement.dataset.theme === 'dark' && imgA && imgA.naturalWidth > 0 && !imgB);
  }, { a: idA, b: idB });

  // Also verify Top-Bar popover on Server #2 in Dark theme serves Account A from disk cache!
  await darkPage.evaluate(() => window.MH.go('#/task/s_joint'));
  await darkPage.locator('[data-action="th-agent-cred"][data-engine="antigravity"]').first().click();
  await darkPage.waitForFunction(({ a, b }) => {
    const imgA = document.querySelector(`.th-cred-pop img.agy-av-img.is-loaded[src="/api/antigravity/accounts/${a}/avatar"]`);
    const imgB = document.querySelector(`.th-cred-pop img.agy-av-img[src*="${b}"]`);
    return Boolean(imgA && imgA.naturalWidth > 0 && !imgB);
  }, { a: idA, b: idB });

  assert.equal(upstreamCallsA_s2, 0, 'Server #2 served Account A PNG purely from persisted disk cache with 0 upstream fetches');
  assert.deepEqual(externalGoogleHits, [], 'ZERO external googleusercontent.com requests across both servers & themes');
  assert.deepEqual(pageErrors, [], 'ZERO uncaught page errors across full Wave 16 real-server joint Chrome E2E');
});

test('Commercial opt-in risk switch Chrome E2E (Light & Dark): defaults OFF, CLI-first Add modal, checkbox-gated risk disclosure, live unlock/relock, and backdrop-click protection during active cli-login', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1366, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const nowIso = new Date().toISOString();
  let oauthExperimentalEnabled = false;
  const settingsPatches = [];
  const accounts = [
    {
      id: 'acc_cli',
      email: 'cli.safe@gmail.com',
      name: 'CLI Safe',
      isActive: true,
      tier: 'pro',
      tierLabel: 'Google AI Pro',
      cliReady: true,
      hasCliSnapshot: true,
      hasRefreshToken: false,
      status: 'ok',
      lastCheckedAt: nowIso,
      quota: { windows: [{ name: 'Gemini Models', windowDurationMins: 10080, remainingPercent: 85 }] },
    },
  ];
  const harnesses = [
    {
      id: 'antigravity', name: 'Antigravity', provider: 'Google', found: true, enabled: true, state: 'ok',
      version: '1.6.1', protocol: 'acp', loginCmd: 'agy login',
      auth: { detail: 'cli.safe@gmail.com · Google OAuth' },
    },
  ];

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(5);
      const method = req.method();
      if (sub === 'health') return route.fulfill({ json: { ok: true, bootId: 'boot_optin', noModelCalls: false } });
      if (sub === 'capabilities') return route.fulfill({ json: { spaces: { supported: true, enforced: [] } } });
      if (sub === 'spaces') return route.fulfill({ json: { spaces: [] } });
      if (sub === 'state') {
        return route.fulfill({
          json: {
            sessions: {}, spaces: {}, tasks: {}, workflows: {},
            ui: { seen: {}, dismissed: {} },
            settings: { defaultEngine: 'antigravity', antigravityOAuthExperimentalEnabled: oauthExperimentalEnabled },
            projects: {},
            connections: { antigravity: harnesses[0] },
          },
        });
      }
      if (sub === 'settings' && method === 'PATCH') {
        const body = req.postDataJSON() || {};
        settingsPatches.push(body);
        if (typeof body.antigravityOAuthExperimentalEnabled === 'boolean') {
          oauthExperimentalEnabled = body.antigravityOAuthExperimentalEnabled;
        }
        return route.fulfill({ json: { defaultEngine: 'antigravity', antigravityOAuthExperimentalEnabled: oauthExperimentalEnabled } });
      }
      if (sub === 'sessions') return route.fulfill({ json: { sessions: [] } });
      if (sub === 'tasks') return route.fulfill({ json: { tasks: [] } });
      if (sub === 'workflows') return route.fulfill({ json: { workflows: [] } });
      if (sub === 'connections') return route.fulfill({ json: { connections: harnesses } });
      if (sub === 'harnesses') return route.fulfill({ json: { harnesses } });
      if (sub === 'projects') return route.fulfill({ json: { projects: [] } });
      if (sub === 'prompts') return route.fulfill({ json: { prompts: [] } });
      if (sub === 'schedules') return route.fulfill({ json: { schedules: [] } });
      if (sub === 'antigravity/accounts' && method === 'GET') {
        return route.fulfill({
          json: {
            accounts,
            activeAccountId: 'acc_cli',
            activeCli: { signedIn: true, email: 'cli.safe@gmail.com' },
            oauthExperimentalEnabled,
          },
        });
      }
      return route.fulfill({ json: {} });
    }
    const f = path.resolve(web, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return f.startsWith(web + path.sep) && fs.existsSync(f) ? route.fulfill({ path: f }) : route.abort();
  });

  await page.addInitScript(() => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ theme: 'light', space: null }));
  });

  await page.goto(origin + '/#/settings/agents/antigravity', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-agy-row="acc_cli"]').waitFor({ state: 'visible' });

  // 1. Default OFF state: switch unchecked, RT import/export hidden, locked cue visible, CLI login primary
  const offUi = await page.evaluate(() => ({
    switchChecked: document.querySelector('[data-agy-exp-strip] [role="switch"]')?.getAttribute('aria-checked'),
    tagText: document.querySelector('[data-agy-exp-strip] .agy-exp-tag')?.textContent?.trim(),
    importCount: document.querySelectorAll('.agy-acct-bar [data-agy-act="import"]').length,
    exportCount: document.querySelectorAll('.agy-acct-bar [data-agy-act="export"]').length,
    lockedCueCount: document.querySelectorAll('.agy-acct-bar .agy-exp-locked-btn').length,
  }));
  assert.equal(offUi.switchChecked, 'false');
  assert.match(offUi.tagText, /待启用.*自行评估风险/);
  assert.equal(offUi.importCount, 0);
  assert.equal(offUi.exportCount, 0);
  assert.equal(offUi.lockedCueCount, 1);

  // 2. Opening Add Account modal defaults to CLI tab; OAuth tab shows locked risk-gate panel
  await page.locator('.agy-acct-bar [data-agy-act="oauth"]').click();
  await page.locator('.agy-add-modal').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.agy-mode-tab[data-add-tab="cli"]').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('.agy-mode-tab[data-add-tab="oauth"]').getAttribute('aria-selected'), 'false');

  await page.locator('.agy-mode-tab[data-add-tab="oauth"]').click();
  await page.locator('[data-oa-locked-gate]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-oa-unlocked-body]').isHidden(), true);

  // 3. Risk disclosure modal requires explicit checkbox before enabling
  await page.locator('[data-oa-enable-exp]').click();
  await page.locator('.agy-risk-modal').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-agy-risk-confirm]').isDisabled(), true);
  const riskCopy = await page.locator('.agy-risk-box').textContent();
  assert.match(riskCopy, /403/);
  assert.match(riskCopy, /服务条款/);
  await page.locator('[data-agy-risk-ack]').check();
  assert.equal(await page.locator('[data-agy-risk-confirm]').isDisabled(), false);
  await page.locator('[data-agy-risk-confirm]').click();
  await page.waitForFunction(() => !document.querySelector('.agy-risk-modal'));

  // 4. OAuth pane unlocks live in-place & settings patched to true
  await page.locator('[data-oa-unlocked-body]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-oa-locked-gate]').isHidden(), true);
  assert.deepEqual(settingsPatches[0], { antigravityOAuthExperimentalEnabled: true });

  // 5. While cli-login is running, accidental dimmed backdrop click does NOT close/abort, while [data-close] DOES abort
  await page.locator('.agy-mode-tab[data-add-tab="cli"]').click();
  await page.evaluate(() => {
    window.__backdropCliSpy = { aborted: false };
    window.MH.api.post = function (p, body, opts) {
      if (p === '/api/antigravity/accounts/cli-login') {
        return new Promise((_, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            window.__backdropCliSpy.aborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
      return Promise.resolve({});
    };
  });
  await page.locator('[data-cli-launch]').click();
  await page.locator('[data-cli-cancel]').waitFor({ state: 'visible' });
  // Click top-left corner of the dimmed backdrop outside the centered modal
  await page.mouse.click(8, 8);
  assert.equal(await page.locator('.agy-add-modal').isVisible(), true, 'stray backdrop click must not close modal during active cli-login');
  assert.equal(await page.evaluate(() => window.__backdropCliSpy.aborted), false);
  // Explicit close button cancels & closes
  await page.locator('.agy-add-modal [data-close]').first().click();
  await page.waitForFunction(() => !document.querySelector('.agy-add-modal'));
  assert.equal(await page.evaluate(() => window.__backdropCliSpy.aborted), true);

  // 6. Toolbar now shows Import/Export RT, and dark theme renders cleanly; clicking switch turns it immediately OFF
  await page.evaluate(() => window.MH.setTheme('dark'));
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.equal(await page.locator('.agy-acct-bar [data-agy-act="import"]').count(), 1);
  assert.equal(await page.locator('.agy-acct-bar [data-agy-act="export"]').count(), 1);
  assert.equal(await page.locator('[data-agy-exp-strip] [role="switch"]').getAttribute('aria-checked'), 'true');

  await page.locator('[data-agy-exp-strip] [role="switch"]').click();
  await page.waitForFunction(() => document.querySelector('[data-agy-exp-strip] [role="switch"]')?.getAttribute('aria-checked') === 'false');
  const togglePatches = settingsPatches.filter((p) => Object.prototype.hasOwnProperty.call(p, 'antigravityOAuthExperimentalEnabled'));
  assert.deepEqual(togglePatches, [
    { antigravityOAuthExperimentalEnabled: true },
    { antigravityOAuthExperimentalEnabled: false },
  ]);
  assert.equal(await page.locator('.agy-acct-bar [data-agy-act="import"]').count(), 0);
  assert.equal(await page.locator('.agy-acct-bar .agy-exp-locked-btn').count(), 1);

  assert.deepEqual(pageErrors, [], 'zero uncaught page errors in commercial opt-in switch E2E');
});
