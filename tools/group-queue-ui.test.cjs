'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const webRoot = path.resolve(__dirname, '../v05');

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function createBrowserRelay(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-group-queue-browser-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });

  const scanner = {
    peek: () => [],
    scanHarnessesAsync: async () => [],
    subscribe: () => () => {},
    status: () => ({ scanning: false }),
    readLocalAuthAsync: async () => { throw new Error('AUTH_FORBIDDEN'); },
    async close() {},
  };
  const vault = createMemoryVault();
  vault.get = async () => { throw new Error('CREDENTIAL_FORBIDDEN'); };

  const calls = [];
  let turnSeq = 0;
  let threadSeq = 0;
  let acpSeq = 0;

  const relay = createRelay({
    dataDir: path.join(root, 'data'),
    resolveEngines: () => [
      { id: 'codex', name: 'Codex', protocol: 'codex', found: true, enabled: true, command: 'never-run', args: [] },
      { id: 'antigravity', name: 'Antigravity', protocol: 'acp', found: true, enabled: true, command: 'never-run', args: [] },
    ],
    harnessScanner: scanner,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    libraryHome: home,
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    git: { run: async () => ({ ok: false }) },
    createCodex: () => ({
      async start() {},
      async initialize() {},
      async threadStart() { return { thread: { id: `thr-codex-${++threadSeq}` } }; },
      async threadResume(req) { return { thread: { id: (req && req.threadId) || `thr-codex-${++threadSeq}` } }; },
      async runTurn(req) {
        const idx = ++turnSeq;
        const rec = { engine: 'codex', idx, text: req.text };
        calls.push(rec);
        if (options.onTurn) return options.onTurn(rec, req);
        return { status: 'completed', completed: { status: 'completed' }, text: `codex-reply-${idx}`, turnId: `turn-c-${idx}` };
      },
      async turnInterrupt() { return { ok: true }; },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
    createGrok: (conn) => {
      const engName = conn.engineId;
      return {
        ...(engName === 'antigravity' && options.nativeAcp ? { antigravityTransport: 'native-acp' } : {}),
        initializeResult: { agentCapabilities: { promptCapabilities: { image: true }, loadSession: true } },
        async start() {},
        async initialize() {},
        async sessionNew() {
          return {
            sessionId: `acp-${engName}-${++acpSeq}`,
            models: { availableModels: [{ id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon' }], currentModelId: 'gemini-4-neon-xhigh' },
          };
        },
        async sessionLoad(req) { return { sessionId: (req && req.sessionId) || `acp-${engName}-${++acpSeq}` }; },
        async setModel() { return {}; },
        async sessionSetModel() { return {}; },
        async sessionPrompt(req) {
          const idx = ++turnSeq;
          const promptText = Array.isArray(req.prompt)
            ? req.prompt.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
            : String(req.text || '');
          const rec = { engine: engName, idx, text: promptText };
          calls.push(rec);
          if (options.onTurn) {
            const r = await options.onTurn(rec, req);
            return { stopReason: r.status === 'failed' ? 'error' : (r.status === 'interrupted' ? 'cancelled' : 'end_turn'), text: r.text || '' };
          }
          return { stopReason: 'end_turn', text: `${engName}-reply-${idx}` };
        },
        async sessionCancel() { return { ok: true }; },
        async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
      };
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false, executionMode: 'project', maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
  relay.store.state.connections.antigravity = { id: 'antigravity', name: 'Antigravity', protocol: 'acp', enabled: true, command: 'never-run' };
  relay.registry.imageCapabilities = async () => ({ image: true, executionModes: ['full', 'project'] });

  const server = createAppServer({ relay, publicDir: webRoot, port: 0 });
  const state = { root, project, relay, server, calls, browser: null, listening: false };
  t.after(async () => {
    if (options.onCleanup) options.onCleanup();
    if (state.browser) await state.browser.close().catch(() => {});
    if (state.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    relay.jobs.clear();
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return state;
}

test('group follow-ups stay visible once in chat, retain queue controls and disappear when withdrawn', {
  timeout: 30000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const gate = deferred();
  const f = createBrowserRelay(t, {
    onCleanup: () => gate.resolve(),
    onTurn: async (rec) => {
      if (rec.idx === 1) await gate.promise;
      return { status: 'completed', text: `第 ${rec.idx} 轮完成` };
    },
  });

  const sp = f.relay.createSpace({
    name: '示例开发小组',
    mode: 'free',
    folders: [f.project],
    members: [
      { id: 'm_codex', name: 'Codex', role: '后端', engine: 'codex', model: 'gpt-5', executionMode: 'project', color: '#ff375f', shape: 'circle' },
      { id: 'm_agy', name: 'Antigravity', role: '前端', engine: 'antigravity', model: 'gemini-4-neon-xhigh', executionMode: 'project', color: '#0a84ff', shape: 'squircle' },
    ],
  }).space;
  const agyId = sp.members[1].id;
  const session = f.relay.createSession({ spaceId: sp.id, project: f.project, engine: 'antigravity', executionMode: 'project' });

  // Round 1 starts and blocks on Antigravity lane
  const r1 = f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: '第一轮慢任务', allowAutoMention: false });
  const deadline = Date.now() + 4000;
  while (f.calls.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
  assert.equal(f.calls.length, 1, `expected round 1 to start; task=${JSON.stringify(f.relay.getTask(r1.id))}`);

  // Round 2 & Round 3 enqueue while Antigravity lane is busy
  const q2 = f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: '第二轮排队消息', allowAutoMention: false });
  const q3 = f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: '第三轮待删消息', allowAutoMention: false });
  const image = f.relay.addAttachment(session.id, { name: 'fixture-pixel.png', mime: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' });
  const imageInput = await f.relay.prepareImageInput(session.id, {
    memberId: agyId, groupMembers: [agyId], allowAutoMention: false, text: '带图补充', attachments: [image.id],
  });
  const imageTask = f.relay.enqueueTask({ ...imageInput, sessionId: session.id, clearDraft: true });
  assert.equal(f.relay.getTask(imageTask.id).input.attachments.length, 1);
  assert.equal(f.relay.getTask(q2.id).status, 'queued');
  assert.equal(f.relay.getTask(q3.id).status, 'queued');

  await new Promise((resolve) => f.server.listen(0, '127.0.0.1', resolve));
  f.listening = true;
  const port = f.server.address().port;
  f.browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });

  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`http://127.0.0.1:${port}/#/task/${session.id}`);

  // Both follow-ups are still waiting in the member's queue.
  const tray = page.locator('[data-cmp-queue]:not([hidden])');
  await page.locator('#view .th-list .um', { hasText: '第二轮排队消息' }).getByRole('status').filter({ hasText: '待处理' }).waitFor();
  assert.equal(await tray.count(), 0);
  await require('./open-queue-panel.cjs')(page, q2.id);
  await tray.locator('[data-cmp="queue-hide"]').click();
  assert.equal(await tray.count(), 0);
  await require('./open-queue-panel.cjs')(page, q2.id);
  await tray.locator('.cmp-queue-item', { hasText: '第二轮排队消息' }).waitFor();
  await tray.locator('.cmp-queue-item', { hasText: '第三轮待删消息' }).waitFor();

  // Left rail active pill & chat icon must stay persistent (no DOM teardown / flash) across repeated steady-state refreshes
  await page.waitForSelector('#rail .rail-active-pill.is-ready');
  const railStable = await page.evaluate(() => {
    window.MH.renderRail();
    const pill = document.querySelector('#rail .rail-active-pill');
    const chat = document.querySelector('#rail [data-rail-id="chat"]');
    window.MH.renderRail();
    window.MH.renderRail();
    return {
      samePill: document.querySelector('#rail .rail-active-pill') === pill,
      sameChat: document.querySelector('#rail [data-rail-id="chat"]') === chat,
      pillReady: !!pill && pill.classList.contains('is-ready'),
    };
  });
  assert.deepEqual(railStable, { samePill: true, sameChat: true, pillReady: true });
  const options = tray.locator('.cmp-queue-item', { hasText: '第二轮排队消息' }).locator('[data-cmp="queue-more"]');
  await options.click();
  const moreMenu = page.locator('.menu:not(.is-leaving)');
  await moreMenu.getByText('暂停改向', { exact: true }).waitFor();
  await moreMenu.locator('.menu-item', { hasText: '插队' }).waitFor();
  await page.keyboard.press('Escape');
  await tray.locator('[data-cmp="queue-cancel"]').first().waitFor();
  // Message text leads the queued row (message-centric); quiet target pill sits AFTER the message text
  const msgFirst = await page.evaluate(() => {
    const row = document.querySelector('[data-cmp-queue] .cmp-queue-item');
    const txt = row && row.querySelector('.cmp-queue-text');
    const tgt = row && row.querySelector('.cmp-queue-target');
    if (!txt || !tgt) return { ok: false };
    return {
      ok: true,
      textBeforeTarget: Boolean(txt.compareDocumentPosition(tgt) & Node.DOCUMENT_POSITION_FOLLOWING),
      textLeft: Math.round(txt.getBoundingClientRect().left),
      targetLeft: Math.round(tgt.getBoundingClientRect().left),
    };
  });
  assert.equal(msgFirst.ok, true);
  assert.equal(msgFirst.textBeforeTarget, true, 'message text must precede quiet target pill');
  assert.ok(msgFirst.textLeft < msgFirst.targetLeft, 'message text must be visually left of target pill');

  // A deferred follow-up has one ordinary user bubble even before the engine can take it.
  const followup = page.locator('#view .th-list .um', { hasText: '第二轮排队消息' });
  const withdrawn = page.locator('#view .th-list .um', { hasText: '第三轮待删消息' });
  await followup.waitFor();
  await withdrawn.waitFor();
  await followup.getByRole('status').filter({ hasText: '待处理' }).waitFor();
  assert.equal(await followup.count(), 1);
  assert.equal(await withdrawn.count(), 1);

  // A lane owns its copy of the image. The recalled draft is owned by the parent.
  const input = page.locator('.th-composer textarea').first();
  await input.fill('新草稿');
  await tray.locator('.cmp-queue-item', { hasText: '带图补充' }).locator('[data-cmp="queue-more"]').click();
  await page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: '撤回到输入框' }).click();
  await page.waitForFunction(() => {
    const composer = document.querySelector('.th-composer');
    return composer?.querySelector('textarea')?.value === '带图补充\n新草稿' &&
      composer.querySelectorAll('.cmp-file.is-image').length === 1;
  });
  assert.equal(f.relay.getTask(imageTask.id).status, 'cancelled');
  assert.deepEqual(f.relay.getSession(session.id).draftAttachments.map(a => a.id), [image.id]);
  assert.equal(f.calls.length, 1);

  // 3. Cancel Round 3 from the tray -> disappears from tray and leaves ZERO ghost bubbles in thread
  await tray.locator('.cmp-queue-item', { hasText: '第三轮待删消息' }).locator('[data-cmp="queue-cancel"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-cmp-queue]')?.textContent.includes('第三轮待删消息'));
  await withdrawn.waitFor({ state: 'detached' });

  // Once Round 2 starts its confirmed user bubble stays in the main timeline.
  gate.resolve();
  await page.locator('#view .th-list .um', { hasText: '第二轮排队消息' }).waitFor();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-cmp-queue]');
    return !el || el.hidden;
  });
  assert.equal(await followup.count(), 1);
  assert.equal(await withdrawn.count(), 0);
  await followup.getByRole('status').filter({ hasText: '待处理' }).waitFor({ state: 'detached' });

  assert.deepEqual(errors, []);
});

test('real Chrome verifies presence avatar switching routes exclusively to clicked member, stays sticky across reload, and toggles 全体 cleanly', {
  timeout: 30000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const f = createBrowserRelay(t, {
    nativeAcp: true,
    onTurn: async (rec) => {
      if (rec.engine === 'codex') {
        if (rec.idx === 1) {
          // Even if Codex mentions @Antigravity during a single-member chat, it must NOT auto-wake Antigravity
          return { status: 'completed', completed: { status: 'completed' }, text: 'Codex 单聊回复，提到 @Antigravity 也不应自动唤醒', turnId: `tc-${rec.idx}` };
        }
        return { status: 'completed', completed: { status: 'completed' }, text: `Codex 全体回复 #${rec.idx}`, turnId: `tc-${rec.idx}` };
      }
      return { status: 'completed', text: `Antigravity 回复 #${rec.idx}` };
    },
  });

  const sp = f.relay.createSpace({
    name: '示例开发小组',
    mode: 'free',
    folders: [f.project],
    members: [
      { id: 'm_codex', name: 'Codex', role: '后端', engine: 'codex', model: 'gpt-5', executionMode: 'project', color: '#ff375f', shape: 'circle' },
      { id: 'm_agy', name: 'Antigravity', role: '前端', engine: 'antigravity', model: 'gemini-4-neon-xhigh', executionMode: 'full', color: '#0a84ff', shape: 'squircle' },
    ],
  }).space;
  const codexId = sp.members[0].id;
  const agyId = sp.members[1].id;
  const session = f.relay.createSession({ spaceId: sp.id, project: f.project, engine: 'antigravity', memberId: agyId, executionMode: 'full' });

  await new Promise((resolve) => f.server.listen(0, '127.0.0.1', resolve));
  f.listening = true;
  const port = f.server.address().port;
  f.browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });

  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.addInitScript((spaceId) => {
    localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: spaceId }));
  }, sp.id);

  await page.goto(`http://127.0.0.1:${port}/#/task/${session.id}`);

  const presence = page.locator('.ws-presence.is-thread');
  await presence.waitFor();
  // Named member pills + 全体 toggle are visible
  const codexBtn = presence.locator(`[data-action="ws-switch-member"][data-id="${codexId}"]`);
  const agyBtn = presence.locator(`[data-action="ws-switch-member"][data-id="${agyId}"]`);
  const allBtn = presence.locator('[data-action="ws-switch-member"][data-id="__all__"]');
  await codexBtn.waitFor();
  await agyBtn.waitFor();
  await allBtn.waitFor();
  assert.match(await codexBtn.innerText(), /Codex/);
  assert.match(await agyBtn.innerText(), /Antigravity/);
  assert.match(await allBtn.innerText(), /全体/);
  // Initially honors session.memberId = agyId (does NOT snap back to 全体成员!)
  await page.waitForFunction((id) => document.querySelector(`.ws-presence.is-thread [data-id="${id}"]`)?.classList.contains('is-active'), agyId);

  // 1. Click Codex avatar -> switches presence AND composer to Codex, sends ONLY to Codex without group prompt wall or auto-mention wake
  await codexBtn.click();
  await page.waitForFunction((id) => document.querySelector(`.ws-presence.is-thread [data-id="${id}"]`)?.classList.contains('is-active'), codexId);
  await page.waitForFunction(() => document.querySelector('.cmp [data-cmp="target"]')?.textContent.includes('Codex'));

  const input = page.locator('.cmp-input');
  const { waitUntil } = require('../app/tests/helpers');
  const prompt = '只让 Codex 处理这条';
  await input.fill(prompt);
  await input.press('Enter');
  await page.locator('#view .th-list', { hasText: 'Codex 单聊回复' }).waitFor();
  await waitUntil(() => !session.busy && session.groupChat?.status === 'completed', 5000);

  assert.equal(f.calls.length, 1, 'switching to Codex must route ONLY to Codex and not auto-wake Antigravity');
  assert.equal(f.calls[0].engine, 'codex');
  assert.ok(f.calls[0].text.includes(prompt), 'the Codex adapter receives the single-member prompt');
  assert.doesNotMatch(f.calls[0].text, /【团队群聊协作/, 'direct single-member chat must not inject full group collaboration wall');

  // 2. Reload page -> selection stays sticky on Codex (backend persisted session.memberId = codexId + groupTargetMode = single)
  async function expectCodexSelected() {
    await page.waitForFunction((id) => document.querySelector(`.ws-presence.is-thread [data-id="${id}"]`)?.classList.contains('is-active'), codexId);
    await page.waitForFunction(() => document.querySelector('.cmp [data-cmp="target"]')?.textContent.includes('Codex'));
    assert.equal(session.memberId, codexId);
    assert.equal(session.groupTargetMode, 'single');
  }
  await page.reload();
  await expectCodexSelected();
  assert.ok(session.messages.some(m => m.role === 'user' && m.text === prompt));

  // 3. Click 全体 -> switches back to broadcast and reaches BOTH Codex and Antigravity
  await presence.locator('[data-action="ws-switch-member"][data-id="__all__"]').click();
  await page.waitForFunction(() => document.querySelector('.ws-presence.is-thread [data-id="__all__"]')?.classList.contains('is-active'));
  await page.waitForFunction(() => document.querySelector('.cmp [data-cmp="target"]')?.textContent.includes('全体成员'));
  await page.locator('.cmp-input').fill('现在请全体一起看');
  await page.locator('.cmp-input').press('Enter');
  await page.locator('#view .th-list', { hasText: 'Antigravity 回复' }).waitFor();
  await page.locator('#view .th-list', { hasText: 'Codex 全体回复' }).waitFor();
  assert.equal(f.calls.length, 3, 'broadcast after clicking 全体 must reach both members');
  assert.ok(f.calls.slice(1).some((c) => c.engine === 'codex' && /【团队群聊协作/.test(c.text)));
  assert.ok(f.calls.slice(1).some((c) => c.engine !== 'codex' && /【团队群聊协作/.test(c.text)));

  // 4. A single user message can assign separate tasks without changing the default recipient.
  await codexBtn.click();
  const split = '实现角色背景\n@Antigravity 检查交互流畅度';
  const solo = '@反重力 复核动画';
  const bubbles = page.locator('#view .th-list .um-bubble');
  async function sendAndSettle(text) {
    const before = f.calls.length;
    await input.fill(text);
    await input.press('Enter');
    await waitUntil(() => f.calls.length > before && !session.busy && session.groupChat?.status === 'completed', 5000);
    return f.calls.slice(before);
  }
  async function expectHistory(expected) {
    await expectCodexSelected();
    assert.deepEqual(session.messages.filter(m => m.role === 'user').map(m => m.text), expected);
    await bubbles.filter({ hasText: expected.at(-1) }).waitFor();
    assert.deepEqual(await bubbles.allTextContents(), expected);
    for (const text of expected.filter(value => value.includes('@'))) {
      const mention = bubbles.filter({ hasText: text }).locator(`.mh-mention[data-mention-id="${agyId}"]`);
      await mention.waitFor();
      assert.equal(await mention.textContent(), text.match(/@\S+/)[0]);
    }
  }
  const assigned = await sendAndSettle(split);
  assert.deepEqual(assigned.map(c => c.engine).sort(), ['antigravity', 'codex']);
  const codex = assigned.find(c => c.engine === 'codex').text;
  const reviewer = assigned.find(c => c.engine === 'antigravity').text;
  assert.match(codex, /实现角色背景/);
  assert.doesNotMatch(codex, /检查交互流畅度/);
  assert.match(reviewer, /检查交互流畅度/);
  assert.doesNotMatch(reviewer, /实现角色背景/);
  const history = [prompt, '现在请全体一起看', split];
  await expectHistory(history);
  await page.reload();
  await expectHistory(history);

  // 5. A leading alias addresses just that member for this message.
  const addressed = await sendAndSettle(solo);
  assert.deepEqual(addressed.map(c => c.engine), ['antigravity']);
  assert.match(addressed[0].text, /复核动画/);
  await expectHistory([...history, solo]);
  await page.reload();
  await expectHistory([...history, solo]);
  assert.equal(f.calls.length, 6, 'reloading must not redeliver either assignment');
  const next = await sendAndSettle('继续编写测试');
  assert.deepEqual(next.map(c => c.engine), ['codex']);
  assert.match(next[0].text, /继续编写测试/);
  await expectCodexSelected();

  assert.deepEqual(errors, []);
});

async function openReviewThread(f) {
  const space = f.relay.createSpace({
    name: '交叉验收', mode: 'mention', folders: [f.project],
    members: [
      { name: 'Codex', role: '总工', engine: 'codex', model: 'gpt-5', executionMode: 'project' },
      { name: 'Antigravity', role: '审美总监', engine: 'antigravity', model: 'gemini-4-neon-xhigh', executionMode: 'full' },
    ],
  }).space;
  const [writer, reviewer] = space.members;
  const session = f.relay.createSession({ spaceId: space.id, project: f.project, engine: writer.engine,
    executionMode: writer.executionMode, memberId: writer.id });
  await new Promise(resolve => f.server.listen(0, '127.0.0.1', resolve));
  f.listening = true;
  const origin = 'http://127.0.0.1:' + f.server.address().port;
  f.browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.addInitScript(id => localStorage.setItem('mh-v05-prefs', JSON.stringify({ space: id })), space.id);
  await page.goto(origin + '/#/task/' + session.id);
  const thread = page.locator('#view .th-list');
  const selected = page.locator('.ws-presence.is-thread [data-id="' + writer.id + '"].is-active');
  await selected.waitFor();
  const input = page.locator('.th-composer .cmp-input');
  return { page, thread, input, session, selected, writer, reviewer, errors };
}

test('public GPT review handoff wakes Antigravity and returns to Codex without another user send', {
  timeout: 35000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const { waitUntil } = require('../app/tests/helpers');
  const review = [
    '- [模型结构检查](reports/model-audit.json)',
    '- [改动文件清单](reports/changes.md)',
    '',
    '**@反重力（Antigravity）请验收 V23.1**，重点检查人物穿模、树冠俯视、阵营染色、道路过渡及剩余性能波动。不合格项继续打回。当前尚未获得你的复审结论。',
  ].join('\n');
  const feedback = '复审未通过，树冠遮挡人物。\n\n@GPT 请修复树冠遮挡并提交新截图。';
  const done = '树冠遮挡已修复，已补充新截图。';
  const f = createBrowserRelay(t, {
    nativeAcp: true,
    onTurn: async ({ engine, idx }) => ({
      status: 'completed', completed: { status: 'completed' }, turnId: 'review-' + idx,
      text: engine === 'antigravity' ? feedback : idx === 1 ? review : done,
    }),
  });
  const { page, thread, input, session, selected, writer, reviewer, errors } = await openReviewThread(f);
  const userText = '完成后请交给审美总监独立验收。';
  await input.fill(userText);
  await input.press('Enter');
  await thread.locator('.am-body', { hasText: '请验收 V23.1' }).waitFor();
  await waitUntil(() => !session.busy && session.groupChat?.status === 'completed', 6000);
  const expected = ['codex', 'antigravity', 'codex'];
  assert.deepEqual(f.calls.map(c => c.engine), expected, 'the two public handoffs must each launch the named member');
  assert.match(f.calls[1].text, /请验收 V23\.1/);
  assert.match(f.calls[1].text, /道路过渡及剩余性能波动/);
  assert.match(f.calls[1].text, /reports\/model-audit\.json/);
  assert.match(f.calls[2].text, /请修复树冠遮挡并提交新截图/);
  const receipts = session.messages.filter(m => m.kind === 'group_turn' && m.groupTurn?.kind === 'handoff');
  assert.deepEqual(receipts.map(m => [m.groupTurn.fromMemberId, m.groupTurn.targetMemberId]), [
    [writer.id, reviewer.id], [reviewer.id, writer.id],
  ]);
  assert.deepEqual(receipts.map(m => f.relay.getTask(m.taskId).status), ['completed', 'completed']);
  async function expectTimeline() {
    await selected.waitFor();
    await thread.locator('.am-body', { hasText: done }).waitFor();
    assert.match(await page.locator('.th-composer [data-cmp="target"]').innerText(), /Codex/);
    assert.equal(session.memberId, writer.id);
    assert.equal(session.groupTargetMode, 'single');
    assert.deepEqual(await thread.locator('.um-bubble').allTextContents(), [userText]);
    const replies = await thread.locator('.am-body').allTextContents();
    assert.equal(replies.length, 3);
    assert.match(replies[0], /@反重力（Antigravity）请验收 V23\.1/);
    assert.match(replies[1], /@GPT 请修复树冠遮挡/);
    assert.ok(replies[2].includes(done));
    const transfers = thread.locator('.is-group-handoff');
    assert.equal(await transfers.count(), 2);
    assert.deepEqual(await transfers.locator('b').allTextContents(), ['Codex', 'Antigravity', 'Antigravity', 'Codex']);
    assert.deepEqual(f.calls.map(c => c.engine), expected);
  }
  await expectTimeline();
  await page.reload();
  await expectTimeline();
  assert.deepEqual(errors, []);
});

test('Chrome hands a V24 final to the highlighted reviewer after a previous group round', {
  timeout: 35000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const { waitUntil } = require('../app/tests/helpers');
  const review = [
    '| 场景 | 三轮 P95 | 结果 |', '|---|---|---|', '| 百人同屏 | 11.63 / 9.03 / 12.12 ms | ✅ |', '',
    '### 送审材料', '- [完整复核报告](reports/v24-checks.md)', '- [模型审计](reports/v24-model-audit.json)', '',
    '存读档、寻路一致性、建筑合批、角色 LOD 和 HUD 布局检查均已通过。原始文件快照已保留，可按报告回退。', '',
    '**`@反重力`（Antigravity 审美总监）请复审 V24，重点检查骑兵密集交战时的遮挡、建筑细节、HUD 质感及性能原始记录。** 当前没有直接调用反重力的接口，送审材料已就绪，尚未获得其签收。',
  ].join('\n');
  const finish = deferred();
  const f = createBrowserRelay(t, {
    nativeAcp: true,
    onCleanup: () => finish.resolve(),
    onTurn: async ({ engine, idx }) => {
      if (idx === 2) await finish.promise;
      return {
        status: 'completed', completed: { status: 'completed' }, turnId: 'review-' + idx,
        text: engine === 'antigravity' ? 'V24 复审完成。' : idx === 1 ? 'V23 已交付。' : review,
        ...(idx === 2 ? { answer: { phase: 'final', status: 'completed', executionEnded: true } } : {}),
      };
    },
  });
  const { page, thread, input, session, selected, reviewer, errors } = await openReviewThread(f);
  await input.fill('先交付 V23。');
  await input.press('Enter');
  await thread.locator('.am-body', { hasText: 'V23 已交付' }).waitFor();
  await waitUntil(() => !session.busy && session.groupChat?.status === 'completed', 6000);
  await input.fill('完成 V24 后交给队友复审。');
  await input.press('Enter');
  await waitUntil(() => f.calls.length === 2, 6000);
  const task = f.relay.getTask(session.groupChat.triggerTaskId);
  const job = f.relay.getJob(task.sessionId);
  const wire = (method, params) => f.relay._onAdapterEvent(task.sessionId, {
    type: 'notification', method, params: { threadId: job.nativeId, ...params },
  }, job.adapter, job.engine);
  const turnId = 'review-2';
  const item = { id: 'v24-final', type: 'agentMessage', phase: 'final_answer' };
  wire('turn/started', { turn: { id: turnId } });
  wire('item/completed', { turnId, item: { id: 'progress', type: 'agentMessage', phase: 'commentary', text: '正在检查地形。' } });
  wire('item/started', { turnId, item });
  wire('item/agentMessage/delta', { turnId, itemId: item.id, delta: review });
  wire('item/completed', { turnId, item: { ...item, text: review } });
  const mention = thread.locator('.am-body [data-mention-id="' + reviewer.id + '"]');
  await mention.waitFor();
  assert.equal(await mention.textContent(), '@反重力');
  assert.equal(f.calls.length, 2, 'a final item is not a committed turn yet');
  finish.resolve();
  await waitUntil(() => !session.busy && session.groupChat?.status === 'completed', 6000);
  const expected = ['codex', 'codex', 'antigravity'];
  assert.deepEqual(f.calls.map(c => c.engine), expected, 'a highlighted name with an explicit review request must reach the reviewer');
  assert.match(f.calls[2].text, /请复审 V24，重点检查骑兵密集交战时的遮挡/);
  assert.match(f.calls[2].text, /reports\/v24-checks\.md/);
  assert.equal(session.messages.filter(m => m.kind === 'group_turn' && m.groupTurn?.sourceTaskId === task.id).length, 1);
  await page.reload();
  await selected.waitFor();
  await thread.locator('.am-body', { hasText: 'V24 复审完成' }).waitFor();
  assert.deepEqual(await thread.locator('.is-group-handoff b').allTextContents(), ['Codex', 'Antigravity']);
  assert.deepEqual(f.calls.map(c => c.engine), expected);
  assert.deepEqual(errors, []);
});

test('Chrome stashes addressed group recall separately during real in-place typing and refreshes task status immediately', {
  timeout: 35000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const { waitUntil } = require('../app/tests/helpers');
  const turn1Gate = deferred();
  const f = createBrowserRelay(t, {
    onCleanup: () => turn1Gate.resolve(),
    onTurn: async ({ idx }) => {
      if (idx === 1) await turn1Gate.promise;
      return { status: 'completed', completed: { status: 'completed' }, text: `reply-${idx}`, turnId: `turn-${idx}` };
    },
  });

  const sp = f.relay.createSpace({
    name: '撤回暂存测试群',
    mode: 'free',
    folders: [f.project],
    members: [
      { id: 'mem_cdx', name: 'Codex', role: '后端', engine: 'codex', model: 'gpt-5', executionMode: 'project', color: '#ff375f', shape: 'circle' },
      { id: 'mem_agy', name: 'Antigravity', role: '前端', engine: 'antigravity', model: 'gemini-4-neon-xhigh', executionMode: 'project', color: '#0a84ff', shape: 'squircle' },
    ],
  }).space;
  const agyId = sp.members.find((m) => m.engine === 'antigravity').id;
  const session = f.relay.createSession({
    project: f.project, engine: 'antigravity', spaceId: sp.id, memberId: agyId, executionMode: 'project', title: '群聊点名撤回实测',
  });
  f.relay.enqueueTask({ sessionId: session.id, memberId: agyId, text: '首轮占用消息', allowAutoMention: false });
  await waitUntil(() => f.calls.length === 1, 5000);

  await new Promise((resolve) => f.server.listen(0, '127.0.0.1', resolve));
  f.listening = true;
  const port = f.server.address().port;
  f.browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  const page = await f.browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`http://127.0.0.1:${port}/#/task/${session.id}`);
  const input = page.locator('.th-composer textarea').first();
  await input.waitFor();

  // Send an addressed @Antigravity follow-up via the real composer so it enters Antigravity's lane queue as addressed=true.
  const addressedText = '@Antigravity 请补充多轮性能对比表格';
  await input.fill(addressedText);
  await input.press('Enter');
  await page.locator('#view .th-list .um', { hasText: '请补充多轮性能对比表格' }).getByRole('status').filter({ hasText: '待处理' }).waitFor();
  const qAddr = Object.values(f.relay.store.state.tasks).find((x) => x.status === 'queued' && x.groupTurn?.addressed);
  assert.ok(qAddr, 'addressed group follow-up must be queued with groupTurn.addressed=true');

  await require('./open-queue-panel.cjs')(page, qAddr.id);
  const tray = page.locator('[data-cmp-queue]:not([hidden])');
  await tray.locator('.cmp-queue-item', { hasText: '请补充多轮性能对比表格' }).waitFor();

  // Hold POST /api/tasks/:id/recall in flight while real user typing triggers textOnly in-place localDrafts mutation.
  const recallEntered = deferred();
  const releaseRecall = deferred();
  await page.route(`**/api/tasks/${qAddr.id}/recall`, async (route) => {
    recallEntered.resolve();
    await releaseRecall.promise;
    await route.continue();
  });

  await tray.locator('.cmp-queue-item', { hasText: '请补充多轮性能对比表格' }).locator('[data-cmp="queue-more"]').click();
  await page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: '撤回到输入框' }).click();
  await recallEntered.promise;

  // Type an incompatible @Codex draft into the live textarea while /recall is pending.
  await input.click();
  await input.type('@Codex');
  assert.equal(await input.inputValue(), '@Codex');

  // Release /recall and verify stashed-draft branch + immediate task refresh.
  releaseRecall.resolve();
  await page.locator('.toast', { hasText: '已撤回，点名消息与新输入分开保留' }).waitFor();
  await page.waitForFunction(([sid, tid]) => {
    const M = window.MH?.model;
    return M?.task(tid)?.status === 'cancelled' && M.queueOf(sid).length === 0;
  }, [session.id, qAddr.id]);

  assert.equal(await input.inputValue(), '@Codex', 'live incompatible @Codex draft must never be overwritten or joined');
  assert.equal(await tray.count(), 0, 'queue tray must close once recalled task is cancelled');
  await page.locator('#view .th-list .um', { hasText: '请补充多轮性能对比表格' }).waitFor({ state: 'detached' });
  assert.equal(await input.inputValue(), '@Codex', 'live incompatible @Codex draft stays untouched after thread repaint');
  assert.equal(f.relay.getTask(qAddr.id).status, 'cancelled');
  assert.deepEqual(errors, []);
  turn1Gate.resolve();
});
