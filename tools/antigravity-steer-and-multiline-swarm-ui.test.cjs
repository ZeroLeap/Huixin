'use strict';

// Real-backend (createRelay + createAppServer + synthetic native-acp adapter) +
// real-Chrome Playwright E2E verification for:
// 1. Native Antigravity continuous mid-turn follow-up steering (text + PNG image, zero session/cancel)
// 2. Multi-member group chat + multi-line /swarm (idle, mid-turn running, invalid targets, board)
// 3. False-positive guards (code fences, blockquote, indent, inline code, inline prose)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createMemoryVault } = require('../app/lib/model-sources');
const { createEngineRegistry } = require('../app/lib/engines');
const { parseWritten, waitUntil } = require('../app/tests/helpers');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'v05');
const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

const CHROME = [
  process.env.MH_CHROME_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && fs.existsSync(p));

const browserOpts = { timeout: 60000, skip: !CHROME && 'Chrome unavailable' };

function createHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-agy-steer-swarm-ui-'));
  const binDir = path.join(root, 'bin');
  const project = path.join(root, 'project');
  const home = path.join(root, 'empty-home');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  // Placeholder executables so commandLooksPresent() and isAgyBinary() succeed
  // while every adapter runs strictly in-memory with fake:true (never spawned).
  const agyBin = path.join(binDir, 'agy.exe');
  const codexBin = path.join(binDir, 'codex.exe');
  fs.writeFileSync(agyBin, '', 'utf8');
  fs.writeFileSync(codexBin, '', 'utf8');

  const agyConn = { id: 'antigravity', name: 'Antigravity', enabled: true, protocol: 'acp', command: agyBin, args: [] };
  const codexConn = { id: 'codex', name: 'Codex', enabled: true, protocol: 'codex', command: codexBin, args: [] };
  const scanner = {
    peek: () => [],
    subscribe: () => () => {},
    status: () => ({ scanning: false }),
    async close() {},
  };

  let nextNativeSeq = 0;
  let liveAdapter = null;
  let liveNativeId = null;
  const allAdapters = [];
  const codexTurns = [];

  function wrapNativeAcp(opts) {
    const nativeId = 'synthetic-agy-' + (++nextNativeSeq);
    const adapter = createEngineRegistry({
      getConnections: () => ({ antigravity: agyConn, codex: codexConn }),
      harnessScanner: scanner,
      engineScanner: scanner,
    }).create('antigravity', { ...opts, fake: true, env: {} });
    allAdapters.push(adapter);
    if (!opts?.metadataOnly) {
      liveAdapter = adapter;
      liveNativeId = nativeId;
    }
    const origStart = adapter.start.bind(adapter);
    adapter.start = async (...args) => {
      const res = await origStart(...args);
      if (adapter.client && !adapter._autoHooked) {
        adapter._autoHooked = true;
        const origPush = adapter.client.written.push.bind(adapter.client.written);
        adapter.client.written.push = (...lines) => {
          const out = origPush(...lines);
          for (const line of lines) {
            let msg;
            try { msg = JSON.parse(line); } catch (_) { continue; }
            if (!msg || msg.id == null) continue;
            if (msg.method === 'initialize') {
              setImmediate(() => {
                if (adapter.client?.closed) return;
                adapter.client.ingestLine(JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
                  },
                }));
              });
            } else if (msg.method === 'session/new' || msg.method === 'session/load') {
              const sid = msg.method === 'session/load' ? (msg.params?.sessionId || nativeId) : nativeId;
              setImmediate(() => {
                if (adapter.client?.closed) return;
                adapter.client.ingestLine(JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    sessionId: sid,
                    models: {
                      currentModelId: 'gemini-pro',
                      availableModels: [{ modelId: 'gemini-pro', name: 'Gemini Pro' }],
                    },
                  },
                }));
                adapter.client.ingestLine(JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: {
                      sessionUpdate: 'available_commands_update',
                      availableCommands: [{ name: 'swarm', description: 'Start swarm collaboration' }],
                    },
                  },
                }));
              });
            }
          }
          return out;
        };
      }
      return res;
    };
    return adapter;
  }

  const relay = createRelay({
    dataDir: path.join(root, 'data'),
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    antigravityPrewarmLimit: 0,
    modelSourceVault: createMemoryVault(),
    antigravityAccountVault: createMemoryVault(),
    skillRoots: [],
    mcpSources: [],
    libraryHome: home,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], antigravity: [] } },
    integrationEnv: {},
    git: { run: async () => ({ ok: false }) },
    harnessScanner: scanner,
    createGrok: wrapNativeAcp,
    createCodex: () => ({
      async start() {},
      async initialize() {},
      async threadStart() { return { thread: { id: 'synthetic-codex-thread' } }; },
      async threadResume() { return { thread: { id: 'synthetic-codex-thread' } }; },
      async runTurn(params) {
        codexTurns.push(params);
        return {
          status: 'completed',
          completed: { status: 'completed' },
          text: 'Codex 已收到并完成检查',
          turnId: 'synthetic-codex-turn-' + codexTurns.length,
        };
      },
      async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
    }),
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.store.state.connections.antigravity = { ...agyConn };
  relay.store.state.connections.codex = { ...codexConn };
  relay.store.state.projects.p_syn = { id: 'p_syn', path: project, label: 'SyntheticProj' };

  const server = createAppServer({ relay, publicDir: WEB, port: 0 });
  let browser = null;

  t.after(async () => {
    if (browser) await browser.close().catch(() => {});
    for (const ad of allAdapters) {
      for (const id of [...(ad?.client?.pending?.keys() || [])]) {
        try { ad.client.ingestLine(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })); } catch (_) {}
      }
    }
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    const real = fs.realpathSync(root);
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(real), /^mh-agy-steer-swarm-ui-/);
    fs.rmSync(real, { recursive: true, force: true });
  });

  const adapterPrompts = () => (liveAdapter ? parseWritten(liveAdapter).map((r) => r.msg).filter((m) => m.method === 'session/prompt') : []);
  const adapterCancels = () => (liveAdapter ? parseWritten(liveAdapter).map((r) => r.msg).filter((m) => m.method === 'session/cancel') : []);
  const ingest = (body) => {
    assert.ok(liveAdapter?.client, 'expected live native-acp adapter');
    liveAdapter.client.ingestLine(JSON.stringify({ jsonrpc: '2.0', ...body }));
  };
  const chunk = (text) => ingest({
    method: 'session/update',
    params: { sessionId: liveNativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
  const finish = (index) => {
    const prompt = adapterPrompts()[index];
    assert.ok(prompt, `missing prompt #${index}`);
    ingest({ id: prompt.id, result: { stopReason: 'end_turn' } });
  };

  async function launch() {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    browser = await chromium.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check'],
    });
    const page = await browser.newPage({
      viewport: { width: 1440, height: 920 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(10000);
    const errors = [];
    const apiPosts = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (req) => {
      if (req.method() !== 'POST') return;
      const u = new URL(req.url());
      if (u.pathname.startsWith('/api/')) {
        let json = null;
        try { json = req.postDataJSON(); } catch (_) {}
        apiPosts.push({ path: u.pathname, body: json });
      }
    });
    return { origin: `http://127.0.0.1:${port}`, page, errors, apiPosts };
  }

  const waitFor = async (fn, ms, label) => {
    try {
      await waitUntil(fn, ms);
    } catch (_) {
      const taskSummary = Object.values(relay.store.state.tasks || {}).map((tk) => ({
        id: tk.id, status: tk.status, engine: tk.engine, memberId: tk.memberId, err: tk.error,
      }));
      throw new Error(`waitUntil timeout (${label}): prompts=${adapterPrompts().length}, codexTurns=${codexTurns.length}, tasks=${JSON.stringify(taskSummary)}`);
    }
  };
  return {
    relay, project, launch, codexTurns, waitFor,
    getAdapter: () => liveAdapter,
    prompts: adapterPrompts,
    cancels: adapterCancels,
    chunk,
    finish,
  };
}

test('Real Chrome + real Relay: native Antigravity continuous mid-turn follow-up steers text and PNG image without session/cancel', browserOpts, async (t) => {
  const h = createHarness(t);
  const { origin, page, errors, apiPosts } = await h.launch();
  const session = h.relay.createSession({ project: h.project, engine: 'antigravity', executionMode: 'full', title: 'AGy 连续插话验收' });

  await page.goto(`${origin}/#/task/${session.id}`, { waitUntil: 'domcontentloaded' });
  const input = page.locator('.th-composer textarea.cmp-input').first();
  const sendBtn = page.locator('.th-composer [data-cmp="send"]');
  await input.waitFor();

  // Verify frontend sees native Antigravity capabilities.canSteer === true
  await page.waitForFunction(() => MH.model.connection('antigravity')?.capabilities?.canSteer === true);

  // Start initial turn
  await input.fill('请先分析当前模块结构');
  await sendBtn.click();
  await h.waitFor(() => h.prompts().length === 1, 5000, 'group swarm prompt #1');
  h.chunk('第一段输出 ');

  // Wait until UI reflects live streaming Antigravity turn with active turnId
  await page.waitForFunction((sid) => {
    const s = MH.model.session(sid);
    const live = s?.messages?.findLast((m) => m.role === 'agent' && m.status === 'streaming');
    return Boolean(live && live.turnId && MH.model.activeMessageTarget(s, null, 'antigravity'));
  }, session.id);
  await page.locator('.am').getByText('第一段输出').waitFor();

  // Follow-up #1 (plain text while running) -> must hit /steer, NOT /tasks, ZERO session/cancel
  const beforeSteer1 = apiPosts.length;
  await input.fill('中途文本追问：补充边界条件');
  assert.doesNotMatch(await sendBtn.getAttribute('data-tip'), /本轮完成后发送/);
  const steer1Resp = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/sessions/${session.id}/steer`));
  await sendBtn.click();
  await waitUntil(() => h.prompts().length === 2, 5000);
  assert.equal(h.cancels().length, 0, 'steer #1 must not send session/cancel');
  assert.match(h.prompts()[1].params.prompt[0].text, /中途文本追问：补充边界条件/);

  // Complete predecessor prompt #1 with end_turn receipt -> UI renders accepted steer bubble & keeps streaming alive
  h.finish(0);
  const res1 = await steer1Resp;
  assert.equal(res1.status(), 200);
  await page.waitForFunction(() => !MH.model.submissionInFlight(MH.state.route?.params?.id));
  const steer1Posts = apiPosts.slice(beforeSteer1);
  assert.ok(steer1Posts.some((p) => p.path === `/api/sessions/${session.id}/steer`), JSON.stringify(steer1Posts));
  assert.equal(steer1Posts.some((p) => p.path === `/api/sessions/${session.id}/tasks`), false, 'follow-up #1 must not queue via /tasks');

  await page.locator('.um').filter({ hasText: '中途文本追问：补充边界条件' }).waitFor();
  h.chunk('第二段输出 ');
  // view-thread visually splits the streaming reply around accepted steer bubbles, while model reply.text interleaves all chunks
  await page.locator('.am').filter({ hasText: '第二段输出' }).first().waitFor();
  assert.deepEqual(await page.evaluate((sid) => {
    const s = MH.model.session(sid);
    const live = s?.messages?.findLast((m) => m.role === 'agent');
    return { status: live?.status, text: live?.text };
  }, session.id), { status: 'streaming', text: '第一段输出 第二段输出 ' });

  // Follow-up #2 (PNG image attachment + text while still running) -> upload + /steer with ACP image content block
  const beforeSteer2 = apiPosts.length;
  await page.locator('.th-composer input.cmp-file-input').setInputFiles({
    name: 'steer-check.png',
    mimeType: 'image/png',
    buffer: Buffer.from(PIXEL_PNG, 'base64'),
  });
  await page.locator('.th-composer .cmp-file').filter({ hasText: 'steer-check.png' }).waitFor();
  await input.fill('结合这张截图给出最终结论');
  assert.doesNotMatch(await sendBtn.getAttribute('data-tip'), /本轮完成后发送/);

  const steer2Resp = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/sessions/${session.id}/steer`));
  await sendBtn.click();
  await waitUntil(() => h.prompts().length === 3, 5000);
  assert.equal(h.cancels().length, 0, 'steer #2 with PNG must not send session/cancel');
  const prompt3Blocks = h.prompts()[2].params.prompt;
  assert.match(prompt3Blocks[0].text, /结合这张截图给出最终结论/);
  assert.deepEqual(
    prompt3Blocks.find((b) => b.type === 'image'),
    { type: 'image', mimeType: 'image/png', data: PIXEL_PNG },
    'ACP steer prompt #3 must include PNG image content block'
  );

  // Finish predecessor prompt #2, emit final chunk, finish final prompt #3
  h.finish(1);
  const res2 = await steer2Resp;
  assert.equal(res2.status(), 200);
  const steer2Posts = apiPosts.slice(beforeSteer2);
  assert.ok(steer2Posts.some((p) => p.path === `/api/sessions/${session.id}/attachments`), 'image must upload via attachments endpoint');
  assert.ok(steer2Posts.some((p) => p.path === `/api/sessions/${session.id}/steer`), 'image follow-up must route via /steer');
  assert.equal(steer2Posts.some((p) => p.path === `/api/sessions/${session.id}/tasks`), false, 'image follow-up must not queue via /tasks');

  h.chunk('第三段看图结论');
  h.finish(2);

  await page.locator('.am').filter({ hasText: '第三段看图结论' }).first().waitFor();
  await page.waitForFunction((sid) => {
    const s = MH.model.session(sid);
    const last = s?.messages?.findLast((m) => m.role === 'agent');
    return Boolean(s && !s.busy && last?.status === 'completed');
  }, session.id);
  assert.equal(await page.evaluate((sid) => {
    const s = MH.model.session(sid);
    return s?.messages?.findLast((m) => m.role === 'agent')?.text;
  }, session.id), '第一段输出 第二段输出 第三段看图结论');

  assert.equal(h.cancels().length, 0, 'entire continuous mid-turn steering flow must emit zero session/cancel');
  assert.deepEqual(errors, []);
});

test('Real Chrome + real Relay: 2-member free group multiline /swarm (idle, running queue, invalid targets, board, false positives)', browserOpts, async (t) => {
  const h = createHarness(t);
  const { origin, page, errors, apiPosts } = await h.launch();

  const created = h.relay.createSpace({
    name: '多行蜂群协作组',
    mode: 'free',
    folders: [h.project],
    members: [
      { id: 'm_codex', name: 'Codex', role: '后端', engine: 'codex', model: 'gpt-5', executionMode: 'full' },
      { id: 'm_agy', name: 'Antigravity', role: '前端', engine: 'antigravity', model: 'gemini-pro', executionMode: 'full' },
    ],
  });
  const space = created.space;
  const agyMember = space.members.find((m) => m.engine === 'antigravity');
  const codexMember = space.members.find((m) => m.engine === 'codex');
  assert.ok(agyMember && codexMember);

  const groupSession = h.relay.createSession({
    project: h.project,
    spaceId: space.id,
    memberId: agyMember.id,
    engine: 'antigravity',
    executionMode: 'full',
    title: '群聊多行 Swarm 验收',
  });

  // First check home/space composer footer (.cmp-foot) with multiline /swarm never claims multi-member split/broadcast
  await page.goto(`${origin}/#/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction((spId) => Boolean(MH.spaces?.byId?.(spId)), space.id);
  await page.evaluate((spId) => { MH.spaces.selectSpace(spId); }, space.id);
  const homeInput = page.locator('.home-composer textarea.cmp-input, textarea.cmp-input').first();
  await homeInput.waitFor();
  const homeTarget = page.locator('[data-cmp="target"]').first();
  await homeTarget.click();
  await page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: 'Antigravity' }).first().click();
  await homeInput.fill('分析 @Codex 的输出\n/swarm\n按顺序检查');
  const homeFoot = page.locator('.cmp-foot').first();
  await homeFoot.waitFor();
  const footText = await homeFoot.innerText();
  assert.doesNotMatch(footText, /分段发给|同时发给|自由群聊/, `unexpected group split/broadcast footer: ${footText}`);
  assert.match(footText, /蜂群模式/, `expected Swarm footer note: ${footText}`);
  await homeInput.fill('');

  // Open the 2-member group chat thread
  await page.goto(`${origin}/#/task/${groupSession.id}`, { waitUntil: 'domcontentloaded' });
  const input = page.locator('.th-composer textarea.cmp-input').first();
  const sendBtn = page.locator('.th-composer [data-cmp="send"]');
  const targetBtn = page.locator('.th-composer [data-cmp="target"]');
  const errEl = page.locator('.th-composer .cmp-error');
  await input.waitFor();

  async function selectTarget(label) {
    await targetBtn.click();
    await page.locator('.menu:not(.is-leaving) .menu-item').filter({ hasText: label }).first().click();
  }

  await selectTarget('Antigravity');

  // 1. Idle multiline /swarm with inline @Codex -> single Antigravity Swarm task, NO @ split, NO broadcast
  const swarmDraft = '分析 @Codex 的输出\n/swarm\n按顺序检查';
  await input.fill(swarmDraft);
  assert.equal(await sendBtn.getAttribute('aria-label'), '发送给 Antigravity');
  assert.doesNotMatch(await sendBtn.getAttribute('data-tip'), /分段发送给|Codex/);

  const beforeSwarm1 = apiPosts.length;
  await sendBtn.click();
  await h.waitFor(() => h.prompts().length === 1, 5000, 'group swarm prompt #1');
  await page.waitForFunction(() => !MH.model.submissionInFlight(MH.state.route?.params?.id));

  const swarm1Post = apiPosts.slice(beforeSwarm1).find((p) => p.path === `/api/sessions/${groupSession.id}/tasks`);
  assert.ok(swarm1Post, 'multiline /swarm must post to /tasks');
  assert.equal(swarm1Post.body.memberId, agyMember.id);
  assert.equal(swarm1Post.body.engine, 'antigravity');
  assert.equal(swarm1Post.body.groupBroadcast, undefined);
  assert.equal(swarm1Post.body.groupMembers, undefined);
  assert.equal(h.codexTurns.length, 0, 'inline @Codex inside multiline /swarm must not create a Codex task');

  // Verify ACP wire starts with `/swarm 分析 @Codex 的输出\n按顺序检查`
  const acpPrompt1 = h.prompts()[0].params.prompt[0].text;
  assert.ok(
    acpPrompt1.startsWith('/swarm 分析 @Codex 的输出\n按顺序检查'),
    `expected ACP prompt to move /swarm marker to front, got: ${JSON.stringify(acpPrompt1)}`
  );

  // Verify chat bubble preserves original multi-line text intact and MH.swarm.hasSwarmHint detects it immediately
  await page.locator('.um .um-bubble').filter({ hasText: '分析 @Codex 的输出' }).first().waitFor();
  const userBubbleCheck = await page.evaluate((sid) => {
    const s = MH.model.session(sid);
    const u = s?.messages?.find((m) => m.role === 'user');
    return {
      text: u?.text || '',
      hasSwarmHint: MH.swarm.hasSwarmHint(s),
    };
  }, groupSession.id);
  assert.equal(userBubbleCheck.text, swarmDraft);
  assert.equal(userBubbleCheck.hasSwarmHint, true, 'MH.swarm.hasSwarmHint must detect multiline /swarm user message');

  // Emit streaming output so Antigravity turn #1 is live & steerable (canSteer: true)
  h.chunk('蜂群巡检中… ');
  await page.waitForFunction(({ sid, mid }) => {
    const s = MH.model.session(sid);
    return Boolean(s && MH.model.activeMessageTarget(s, mid, 'antigravity'));
  }, { sid: groupSession.id, mid: agyMember.id });

  // 2. While Antigravity is mid-turn running (canSteer: true), multiline /swarm shows queueing tooltip and queues via /tasks (NOT /steer!)
  const queuedSwarmDraft = '补充任务\n/swarm\n并行执行';
  await input.fill(queuedSwarmDraft);
  assert.match(await sendBtn.getAttribute('data-tip'), /本轮完成后发送/, 'running multiline /swarm must indicate queueing rather than steering');

  const beforeQueuedSwarm = apiPosts.length;
  const queuedTaskResp = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/sessions/${groupSession.id}/tasks`));
  await sendBtn.click();
  const qRes = await queuedTaskResp;
  assert.ok([200, 202].includes(qRes.status()), `expected 200/202 for queued /tasks, got ${qRes.status()}`);
  await page.waitForFunction(() => !MH.model.submissionInFlight(MH.state.route?.params?.id));

  const queuedPosts = apiPosts.slice(beforeQueuedSwarm);
  assert.equal(queuedPosts.some((p) => p.path.endsWith('/steer')), false, 'multiline /swarm must never hit /steer while running');
  assert.equal(await errEl.isVisible(), false, 'queued multiline /swarm must not fail with COMMAND_STEER_UNSUPPORTED');
  assert.equal(h.prompts().length, 1, 'queued multiline /swarm must wait for turn #1 to finish');

  // 3. False-positive guards while Antigravity is STILL mid-turn running (canSteer: true)
  const falsePositiveSteerDrafts = [
    '示例\n```\n/swarm\n```',
    '示例\n~~~\n/swarm\n~~~',
    '示例\n> /swarm',
    '示例\n    /swarm',
    '示例\n\t/swarm',
    '示例\n`/swarm`',
    '讨论 /swarm 方案',
  ];
  for (const fp of falsePositiveSteerDrafts) {
    await input.fill(fp);
    assert.doesNotMatch(
      await sendBtn.getAttribute('data-tip'),
      /本轮完成后发送/,
      `false positive must remain steerable (not queued): ${JSON.stringify(fp)}`
    );
  }
  // Inline prose with @Codex does not trigger Swarm: group-address runs normally instead of being suppressed by /swarm
  await input.fill('正文\n/swarm @Codex');
  assert.equal(await sendBtn.getAttribute('aria-label'), '请在 @成员 后填写要发送的内容');
  await input.fill('正文\n/swarm @Codex 复核接口');
  assert.equal(await sendBtn.getAttribute('aria-label'), '分段发送给 Antigravity、Codex');

  // Actually steer two representative false positives (fenced code block & inline prose) into the live running turn!
  for (const [idx, fp] of [[1, '说明\n```\n/swarm\n```'], [2, '讨论 /swarm 方案']]) {
    const beforeFp = apiPosts.length;
    await input.fill(fp);
    const steerFpResp = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/sessions/${groupSession.id}/steer`));
    await sendBtn.click();
    await h.waitFor(() => h.prompts().length === idx + 1, 5000, 'false positive steer #' + idx);
    assert.match(h.prompts()[idx].params.prompt[0].text, /swarm/);
    // Displace previous prompt so steer is accepted while keeping the turn live
    h.finish(idx - 1);
    const fpRes = await steerFpResp;
    assert.equal(fpRes.status(), 200);
    await page.waitForFunction(() => !MH.model.submissionInFlight(MH.state.route?.params?.id));
    assert.equal(apiPosts.slice(beforeFp).some((p) => p.path.endsWith('/tasks')), false, `false positive ${fp} must steer, not queue`);
  }

  // Finish the active prompt of turn #1 -> queued multiline /swarm ("补充任务\n/swarm\n并行执行") automatically runs as turn #2!
  h.chunk('第一轮完成');
  h.finish(2);
  await h.waitFor(() => h.prompts().length === 4, 6000, 'queued multiline swarm prompt #4');
  const acpPromptQueued = h.prompts()[3].params.prompt[0].text;
  assert.ok(
    acpPromptQueued.startsWith('/swarm 补充任务\n并行执行'),
    `expected queued multiline /swarm to execute next on ACP wire, got: ${JSON.stringify(acpPromptQueued)}`
  );
  h.chunk('第二轮蜂群完成');
  h.finish(3);
  await page.waitForFunction((sid) => !MH.model.session(sid)?.busy, groupSession.id);

  // 4. Invalid targets: groupAll and Codex reject multiline /swarm and retain draft
  const invalidDraft = '分析 @Codex\n/swarm\n检查';
  await selectTarget('全体成员（自由群聊）');
  await input.fill(invalidDraft);
  assert.equal(await sendBtn.getAttribute('aria-label'), '发送', 'groupAll with multiline /swarm must not claim broadcast');
  const beforeInvalid = apiPosts.length;
  await sendBtn.click();
  await errEl.filter({ hasText: '请在 /swarm 菜单选择一位 Antigravity 成员；草稿和附件已保留' }).waitFor();
  assert.equal(await input.inputValue(), invalidDraft);

  await selectTarget('Codex');
  await input.fill(invalidDraft);
  await sendBtn.click();
  await errEl.filter({ hasText: '请在 /swarm 菜单选择一位 Antigravity 成员；草稿和附件已保留' }).waitFor();
  assert.equal(await input.inputValue(), invalidDraft);

  // 5. Multiline "board\n/swarm" validation retains draft
  await selectTarget('Antigravity');
  await input.fill('board\n/swarm');
  await sendBtn.click();
  await errEl.filter({ hasText: '请在启动蜂群的 Antigravity CLI 终端查看 /swarm board' }).waitFor();
  assert.equal(await input.inputValue(), 'board\n/swarm');
  assert.equal(apiPosts.length, beforeInvalid, 'client-validated /swarm rejections must not dispatch HTTP requests');

  // 6. Non-standalone "@Codex /swarm 检查" preserves existing draftAddress error
  await input.fill('@Codex /swarm 检查');
  assert.match(await sendBtn.getAttribute('aria-label'), /请单独选择 Antigravity 并从行首发送 \/swarm/);
  await sendBtn.click();
  await errEl.filter({ hasText: '请单独选择 Antigravity 并从行首发送 /swarm' }).waitFor();

  // 7. False-positive fenced /swarm + @Codex in group chat still routes @Codex normally!
  const fpGroupDraft = '看这段示例\n```\n/swarm\n```\n@Codex 检查接口';
  await input.fill(fpGroupDraft);
  assert.equal(await sendBtn.getAttribute('aria-label'), '分段发送给 Antigravity、Codex');
  const beforeFpGroup = apiPosts.length;
  await sendBtn.click();
  await h.waitFor(() => h.codexTurns.length === 1 && h.prompts().length === 5, 6000, 'false positive @Codex split turn');
  const fpGroupPost = apiPosts.slice(beforeFpGroup).find((p) => p.path === `/api/sessions/${groupSession.id}/tasks`);
  assert.ok(fpGroupPost && Array.isArray(fpGroupPost.body.groupMembers) && fpGroupPost.body.groupMembers.length === 2);
  h.chunk('Antigravity 已看示例');
  h.finish(4);
  await page.waitForFunction((sid) => !MH.model.session(sid)?.busy, groupSession.id);

  assert.equal(h.cancels().length, 0);
  assert.deepEqual(errors, []);
});
