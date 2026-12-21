'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { GrokAcpAdapter } = require('../probes/adapters/grok-acp');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');

const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));
const browserOpts = { timeout: 60000, skip: !CHROME && 'Chrome unavailable' };

function notifyCommands(adapter, sessionId, commands) {
  adapter._record({
    type: 'notification',
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'available_commands_update', availableCommands: commands },
    },
  });
}

async function waitForRequest(requests, predicate, label = 'expected request') {
  const until = Date.now() + 8000;
  while (!requests.some(predicate)) {
    if (Date.now() >= until) {
      throw new Error(
        `Timed out waiting for ${label}. Observed: ${requests.map((r) => `${r.method} ${r.key}`).join(', ')}`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return requests.find(predicate);
}

async function createColdAntigravityFixture(t, opts = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mh-slash-notice-swarm-'));
  const relay = createRelay({
    dataDir: path.join(root, 'data'),
    resolveEngines: () => [],
    libraryHome: root,
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    nativeHistory: { home: root, roots: {} },
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    createGrok(options) {
      const adapter = new GrokAcpAdapter({ ...options, fake: true });
      adapter.antigravityTransport = 'native-acp';
      adapter.start = async () => {};
      adapter.close = async () => ({ exited: true, processExitConfirmed: true });
      adapter.client = {
        refreshRequestTimeouts() {},
        async request(method, params) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
          }
          if (method === 'session/new' || method === 'session/load') {
            notifyCommands(adapter, 'native-cold-ag', [{ name: 'swarm' }]);
            return {
              sessionId: 'native-cold-ag',
              models: {
                currentModelId: 'vendor-default',
                _meta: { reasoningEffort: 'medium' },
                availableModels: [],
              },
            };
          }
          if (method === 'session/prompt') {
            adapter._record({
              type: 'notification',
              method: 'session/update',
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'initial turn complete' },
                },
              },
            });
            return { stopReason: 'end_turn' };
          }
          return {};
        },
      };
      return adapter;
    },
  });

  t.after(async () => {
    await relay.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  relay.store.state.connections.antigravity = {
    id: 'antigravity',
    name: 'Antigravity',
    protocol: 'acp',
    enabled: true,
    found: true,
    available: true,
    command: 'synthetic-agy',
    capabilities: { executionModes: ['read-only', 'project', 'full'], skills: true, mcp: true },
  };

  const session = relay.createSession({ engine: 'antigravity', project: root });
  await relay.send(session.id, '建立已有会话', { executionMode: 'full', autoCollectArtifacts: false });
  assert.equal(session.messages.at(-1).status, 'completed', session.messages.at(-1).error);
  const currentCatalog = structuredClone(session.nativeCommandCatalog.antigravity);
  assert.ok(currentCatalog?.identity, 'expected saved antigravity command catalog identity');

  // Close live runtime to reproduce an existing cold Antigravity conversation (e.g. restart / idle eviction).
  await relay._closeRuntime(session.id);
  assert.equal(relay.runtimes.has(session.id), false, 'runtime must be closed for cold session test');

  if (typeof opts.configureColdSession === 'function') {
    opts.configureColdSession(session, currentCatalog);
  } else {
    // Default: stale saved identity (simulating CLI version update / restart)
    session.nativeCommandCatalog.antigravity.identity = 'stale-cli-identity';
  }

  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
  });
  t.after(() => browser.close());

  const context = await browser.newContext({
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 820 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);

  const pageErrors = [];
  const external = [];
  const requests = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const origin = 'http://127.0.0.1:48411';
  const project = { id: 'p_cold_ag', path: root, label: 'ColdAntigravityDemo' };
  const connection = {
    id: 'antigravity',
    name: 'Antigravity',
    found: true,
    enabled: true,
    available: true,
    protocol: 'acp',
    capabilities: { executionModes: ['read-only', 'project', 'full'], skills: true, mcp: true },
  };
  const skill = {
    name: 'mhcap_skill_' + 'a'.repeat(32),
    displayName: 'fixture-inspect',
    description: '检视示例资料',
    enabled: true,
    available: true,
    source: 'antigravity',
    sourceLabel: 'Antigravity 技能',
  };
  const mcpServer = {
    name: 'fixture-mcp',
    displayName: 'fixture-mcp',
    description: '示例 MCP 服务',
    enabled: true,
    available: true,
    source: 'antigravity',
    sourceLabel: '项目配置',
  };

  const catalogOverride = opts.catalog || { partial: true, engineScopedPartial: false };

  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      external.push(url.origin);
      return route.abort();
    }
    if (!url.pathname.startsWith('/api/')) {
      const filename = path.resolve(WEB, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      if (!filename.startsWith(WEB + path.sep) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) {
        return route.fulfill({ status: 404 });
      }
      return route.fulfill({ path: filename });
    }
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });

    const key = url.pathname;
    const method = req.method();
    const body = method === 'POST' || method === 'PATCH' ? (req.postDataJSON() || {}) : {};
    requests.push({ key, method, body, query: Object.fromEntries(url.searchParams) });
    const json = (value) => route.fulfill({ json: value });

    if (key === '/api/state') {
      return json({
        projects: [project],
        connections: [connection],
        sessions: [session],
        settings: {
          defaultProject: root,
          defaultEngine: 'antigravity',
          defaultExecutionMode: 'full',
          teams: [],
        },
        prompts: [],
      });
    }
    if (key === '/api/health') return json({ noModelCalls: false });
    if (key === '/api/capabilities') return json({ spaces: { supported: false }, bots: { supported: false } });
    if (key === '/api/connections') return json({ connections: [connection] });
    if (key === '/api/projects') return json({ projects: [project] });
    if (key === '/api/harnesses') return json({ harnesses: [] });
    if (key === '/api/prompts') return json({ prompts: [] });
    if (key === '/api/resource-profiles') return json({ roles: [], prompts: [] });
    if (key === '/api/schedules') return json({ schedules: [] });
    if (key === '/api/tasks') return json({ tasks: [] });
    if (key === '/api/workflows') return json({ workflows: [] });
    if (key === '/api/spaces') return json({ spaces: [] });
    if (key === '/api/teams') return json({ teams: [] });
    if (key === '/api/native-sessions') return json({ sessions: [] });
    if (key === '/api/sessions' && method === 'GET') return json({ sessions: [session] });
    if (key === '/api/sessions/' + session.id && method === 'GET') return json(session);
    if (key === '/api/models') {
      return json({
        engine: 'antigravity',
        status: 'ready',
        currentModel: 'vendor-default',
        models: [{ id: 'vendor-default', name: 'Vendor Default', supportedEfforts: ['medium', 'high'] }],
      });
    }
    if (key === '/api/commands') {
      return json(relay.listNativeCommands(Object.fromEntries(url.searchParams)));
    }
    if (key === '/api/capability-catalog' || key === '/api/capability-catalog/prepare') {
      const engine = url.searchParams.get('engine') || body.engine || 'antigravity';
      // Intentionally omit partialSources to match production app/lib/capability-catalog.js response shape.
      return json({
        engine,
        project: root,
        status: 'ready',
        revision: 'synthetic-rev',
        skills: [skill],
        mcp: [mcpServer],
        ...catalogOverride,
      });
    }
    return json({});
  });

  await page.goto(origin + '/#/task/' + session.id);
  const input = page.locator('.th-composer textarea').first();
  await input.waitFor({ state: 'visible' });
  await waitForRequest(
    requests,
    (entry) => entry.key === '/api/capability-catalog/prepare' && entry.body.engine === 'antigravity',
    'capability-catalog/prepare'
  );
  await waitForRequest(
    requests,
    (entry) => entry.key === '/api/commands' && entry.query.sessionId === session.id,
    '/api/commands'
  );

  const assertClean = () => {
    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
    assert.deepEqual(external, [], 'no external network requests');
  };

  return { page, input, requests, session, assertClean };
}

test(
  'cold Antigravity session with engineScopedPartial=false hides false-alarm banner on / and keeps /swarm enabled',
  browserOpts,
  async (t) => {
    const { page, input, assertClean } = await createColdAntigravityFixture(t, {
      catalog: { partial: true, engineScopedPartial: false },
    });

    const menu = page.locator('.menu:not(.is-leaving)');
    const notice = menu.locator('.cmp-menu-notice');
    const swarmRow = menu.locator('.menu-item').filter({ hasText: '/swarm · Antigravity' });

    // 1. Type "/" on default "全部" tab: ZERO false-alarm notice, and /swarm · Antigravity is ENABLED.
    await input.fill('/');
    await swarmRow.waitFor({ state: 'visible' });
    assert.equal(await notice.count(), 0, 'opening / on 全部 tab with engineScopedPartial=false must show no banner');
    const allMenuText = await menu.innerText();
    assert.doesNotMatch(allMenuText, /部分扩展目录读取异常/);
    assert.doesNotMatch(allMenuText, /扩展目录仅部分读取/);

    assert.equal(
      await swarmRow.getAttribute('aria-disabled'),
      null,
      '/swarm · Antigravity must remain enabled on a cold Antigravity session with stale catalog identity'
    );
    const swarmText = await swarmRow.innerText();
    assert.match(swarmText, /蜂群协作/);
    assert.doesNotMatch(swarmText, /不可用/);
    assert.doesNotMatch(swarmText, /尚未声明蜂群命令/);

    // 2. Switching to Skill tab shows the calm other-engine notice without blaming Antigravity,
    //    and returning to 全部 tab hides it again.
    await menu.locator('.cmp-slash-tab[data-tab="skills"]').click();
    await notice.waitFor({ state: 'visible' });
    const skillNoticeText = await notice.innerText();
    assert.match(skillNoticeText, /其他引擎的扩展目录仅部分读取，当前智能体目录完整/);
    assert.doesNotMatch(skillNoticeText, /Antigravity/);
    assert.doesNotMatch(skillNoticeText, /部分扩展目录读取异常/);

    await menu.locator('.cmp-slash-tab[data-tab="all"]').click();
    await swarmRow.waitFor({ state: 'visible' });
    assert.equal(await notice.count(), 0, 'returning to 全部 tab with empty query hides other-engine notice');

    // 3. Type "/fixture" (non-empty query): accurately notes only other engines are partial.
    await input.fill('/fixture');
    await menu.locator('.menu-item').filter({ hasText: 'fixture-inspect' }).waitFor({ state: 'visible' });
    await notice.waitFor({ state: 'visible' });
    const searchNoticeText = await notice.innerText();
    assert.match(searchNoticeText, /其他引擎的扩展目录仅部分读取/);
    assert.doesNotMatch(searchNoticeText, /Antigravity.*(部分扩展目录读取异常|扩展目录仅部分读取|目录仅部分读取)/);
    assert.doesNotMatch(await menu.innerText(), /Antigravity 部分扩展目录读取异常/);

    // 4. Dismiss button hides the notice cleanly.
    await notice.locator('[data-cmp-dismiss-notice]').click();
    assert.equal(await notice.count(), 0, 'dismissing notice hides banner');

    assertClean();
  }
);

test(
  'Antigravity catalog with engineScopedPartial=true shows accurate Antigravity partial notice on /',
  browserOpts,
  async (t) => {
    const { page, input, assertClean } = await createColdAntigravityFixture(t, {
      catalog: { partial: true, engineScopedPartial: true },
    });

    const menu = page.locator('.menu:not(.is-leaving)');
    const notice = menu.locator('.cmp-menu-notice');
    const swarmRow = menu.locator('.menu-item').filter({ hasText: '/swarm · Antigravity' });

    await input.fill('/');
    await swarmRow.waitFor({ state: 'visible' });
    await notice.waitFor({ state: 'visible' });

    const noticeText = await notice.innerText();
    assert.match(noticeText, /Antigravity 扩展目录仅部分读取/);
    assert.match(noticeText, /目录仅部分读取/);
    assert.match(noticeText, /可在扩展页重试同步/);
    assert.equal(await notice.locator('[data-cmp-nav="#/integrations"]').count(), 1);
    assert.equal(await notice.locator('[data-cmp-dismiss-notice]').count(), 1);

    // /swarm · Antigravity is still enabled on this cold session.
    assert.equal(await swarmRow.getAttribute('aria-disabled'), null);
    assert.match(await swarmRow.innerText(), /蜂群协作/);
    assert.doesNotMatch(await swarmRow.innerText(), /不可用/);

    assertClean();
  }
);

test(
  'cold Antigravity session whose current-identity catalog explicitly omits swarm still disables /swarm in UI',
  browserOpts,
  async (t) => {
    const { page, input, assertClean } = await createColdAntigravityFixture(t, {
      catalog: { partial: true, engineScopedPartial: false },
      configureColdSession(session, currentCatalog) {
        session.nativeCommandCatalog.antigravity = {
          binding: currentCatalog.binding,
          identity: currentCatalog.identity,
          commands: [{ name: 'compact' }],
        };
      },
    });

    const menu = page.locator('.menu:not(.is-leaving)');
    const notice = menu.locator('.cmp-menu-notice');
    const swarmRow = menu.locator('.menu-item').filter({ hasText: '/swarm · Antigravity' });

    await input.fill('/');
    await swarmRow.waitFor({ state: 'visible' });

    assert.equal(await notice.count(), 0, 'still no false-alarm extension notice on /');
    assert.equal(await swarmRow.getAttribute('aria-disabled'), 'true');
    const swarmText = await swarmRow.innerText();
    assert.match(swarmText, /不可用/);
    assert.match(swarmText, /当前 Antigravity 会话尚未声明蜂群命令/);

    assertClean();
  }
);
