'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');
const { createNativeAgentActivity } = require('../app/lib/native-agent-activity');

const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const webRoot = path.resolve(__dirname, '../v05');

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

test('real Chrome verifies Codex live context, directional popover & details expand/collapse motion, and subagent thinking/tool trace', {
  timeout: 30000,
  skip: !fs.existsSync(chrome) && 'Chrome unavailable',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-ux-browser-'));
  const codexRoot = path.join(root, '.codex', 'sessions');
  const parentNativeId = '01a2395f-86ca-77b2-a756-b9de74398fa8';
  const childNativeId = '01a2395f-f30e-7d21-ae2c-ae89bb692c5a';
  writeJsonl(path.join(codexRoot, '2026', '12', '03', `rollout-2026-12-03T09-00-00-${childNativeId}.jsonl`), [
    { timestamp: '2026-12-03T01:00:00Z', type: 'session_meta', payload: { id: childNativeId, parent_thread_id: parentNativeId, model: 'gpt-6.2-astra' } },
    { timestamp: '2026-12-03T01:00:01Z', type: 'response_item', payload: { type: 'agent_message', author: '/root', recipient: '/root/context', content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/context' }] } },
    { timestamp: '2026-12-03T01:00:02Z', type: 'response_item', payload: { type: 'reasoning', id: 'rs_live', summary: [{ type: 'summary_text', text: '**Verifying context occupancy pipeline**' }] } },
    { timestamp: '2026-12-03T01:00:03Z', type: 'response_item', payload: { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_1', name: 'exec', status: 'completed', input: 'tools.exec_command({cmd:"node --test app/tests/context-usage.test.js"})' } },
    { timestamp: '2026-12-03T01:00:04Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'pass 14 fail 0' }] } },
    { timestamp: '2026-12-03T01:00:05Z', type: 'response_item', payload: { type: 'message', id: 'm_fin', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Codex 上下文占用已通过末次调用快照核验，全部 14 项通过。' }] } },
    { timestamp: '2026-12-03T01:00:06Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 117478 }, total_token_usage: { total_tokens: 2502200, cached_input_tokens: 2490000 }, model_context_window: 258400 } } },
  ]);

  const relay = createRelay({
    dataDir: path.join(root, 'data'),
    noModelCalls: true,
    resolveEngines: () => [],
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] }, home: path.join(root, 'home') },
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
  });
  relay.nativeAgentActivity = createNativeAgentActivity({ codexRoots: [codexRoot], antigravityRoots: [] });

  const session = relay.createSession({ engine: 'codex', project: root, model: 'gpt-6.2-astra' });
  session.nativeId = parentNativeId;
  session.nativeIds = { codex: parentNativeId };
  session.accountConnectionId = 'local-native';
  session.messages.push({
    id: 'msg-codex-1', role: 'agent', engine: 'codex', model: 'gpt-6.2-astra', turnId: 'turn-1',
    status: 'completed', text: '已完成上下文排查并委派子智能体核验。',
    contextUsage: {
      engine: 'codex', nativeSessionId: parentNativeId, turnId: 'turn-1', model: 'gpt-6.2-astra',
      project: root, accountConnectionId: 'local-native',
      usedTokens: 117478, capacityTokens: 258400, source: 'codex_last_usage',
      estimated: false, capacitySource: 'engine_reported', observedAt: '2026-12-03T01:00:06.000Z',
    },
    usage: { inputTokens: 2500000, outputTokens: 2200, totalTokens: 2502200, cachedInputTokens: 2490000, cacheWriteInputTokens: 0, reasoningOutputTokens: 204 },
    execution: {
      items: [{
        id: 'sub-1', type: 'subAgentActivity', status: 'completed',
        collaboration: {
          source: 'codex-native', threadId: parentNativeId, turnId: 'turn-1',
          tool: 'completed', receiverThreadIds: [childNativeId],
          agentsStates: { [childNativeId]: { status: 'completed', message: null } },
          agentPath: '/root/context', model: 'gpt-6.2-astra', observedOrder: 1,
        },
      }],
    },
  });

  const server = createAppServer({ relay, publicDir: webRoot, port: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Full motion (NOT reduced!) so directional animations and WAAPI <details> run for real.
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`http://127.0.0.1:${port}/#/task/${session.id}`);
  const meter = page.locator('.cmp-context-meter');
  await meter.waitFor();
  assert.equal(await meter.innerText(), '45');

  // 1. Open context popover: verify directional CSS vars + zero Pi-only unknown rows
  await meter.click();
  const card = page.locator('.cm-card[role="dialog"]');
  await card.waitFor();
  const popMeta = await card.evaluate((el) => ({
    side: el.dataset.side,
    origin: el.style.getPropertyValue('--origin').trim(),
    popY: el.style.getPropertyValue('--pop-y').trim(),
    anim: getComputedStyle(el).animationName,
    text: el.innerText,
  }));
  assert.equal(popMeta.side, 'top');
  assert.match(popMeta.origin, /px 100%/);
  assert.equal(popMeta.popY, '8px');
  assert.match(popMeta.anim, /mh-pop/);
  assert.match(popMeta.text, /117\.5k \/ 258\.4k \(45%\)/);
  assert.doesNotMatch(popMeta.text, /配置压缩缓冲区|自动压缩触发点/);

  // 2. Expand & collapse <details class="cm-details"> smoothly with WAAPI
  const summary = card.locator('.cm-details > summary');
  await summary.click();
  const openingAnim = await card.locator('.cm-details').evaluate((el) => ({ open: el.open, anim: el.dataset.anim || '' }));
  assert.equal(openingAnim.open, true);
  assert.equal(openingAnim.anim, 'opening');
  await page.waitForTimeout(300);
  assert.match(await card.innerText(), /Codex 引擎报告（末次调用）/);
  assert.match(await card.innerText(), /剩余空间\s*140\.9k/);

  await summary.click();
  const closingAnim = await card.locator('.cm-details').evaluate((el) => ({ open: el.open, anim: el.dataset.anim || '' }));
  assert.equal(closingAnim.anim, 'closing');
  await page.waitForTimeout(260);
  assert.equal(await card.locator('.cm-details').evaluate((el) => el.open), false);

  // 3. Close popover: verify smooth directional exit (.is-leaving) before removal
  await page.keyboard.press('Escape');
  const leavingCount = await page.locator('.cm-card.is-leaving').count();
  assert.equal(leavingCount, 1);
  await page.waitForTimeout(220);
  assert.equal(await page.locator('.cm-card').count(), 0);

  // 4. Open native subagent detail via real agents list click: verify thinking, tool call, output, final conclusion & stats
  await page.evaluate((sid) => MH.panel.open(sid, 'agents'), session.id);
  const subRow = page.locator('.pn-body .ag-row').filter({ hasText: '/root/context' });
  await subRow.waitFor();
  await subRow.click();
  const body = page.locator('.ag-native-body');
  await body.getByText('思考与干活过程').waitFor();
  await body.locator('.ag-step-title', { hasText: 'Verifying context occupancy pipeline' }).waitFor();
  await body.getByText(/Codex 上下文占用已通过末次调用快照核验/).waitFor();
  assert.match(await body.innerText(), /1 段思考/);
  assert.match(await body.innerText(), /1 次调用/);
  assert.match(await body.innerText(), /上下文 117\.5k \/ 258\.4k \(45%\)/);

  // Expand tool step to see output
  const toolSummary = body.locator('details.ag-step.is-tool > summary').first();
  await toolSummary.click();
  await page.waitForTimeout(280);
  assert.match(await body.locator('details.ag-step.is-tool .ag-step-pre.is-out').innerText(), /pass 14 fail 0/);

  // Receipts collapsed cleanly when rich trace is available and no error messages
  assert.equal(await body.locator('details.ag-native-receipts').evaluate((el) => el.open), false);
  assert.equal(await page.locator('.pn-body textarea').count(), 0);
  assert.deepEqual(errors, []);
});
