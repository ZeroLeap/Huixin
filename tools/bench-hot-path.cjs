'use strict';
/*
 * 流式热路径基准（合成数据，不调用模型、不读真实数据、不占用固定端口）。
 *
 * 量的是三件事：
 *   1. 引擎每来一个事件，后端处理要多久（_onAdapterEvent）；
 *   2. 这期间往一个 SSE 订阅者写了多少字节、写了多少次；
 *   3. 状态文件保存了多少次、每次多久。
 * 另外量一次会话列表接口的载荷大小。
 *
 * 用法：
 *   node tools/bench-hot-path.cjs                      默认 2000 个事件、5MB 历史
 *   node tools/bench-hot-path.cjs --events=4000 --history-mb=10
 *   node tools/bench-hot-path.cjs --legacy             订阅者不声明支持增量（模拟旧前端）
 *   node tools/bench-hot-path.cjs --json               只输出一行 JSON
 *   node tools/bench-hot-path.cjs --context            只测压缩后的跨引擎交接，输出 JSON
 *   node tools/bench-hot-path.cjs --startup            只测首页本地静态文件的首次传输和缓存重验
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true];
}));
const EVENTS = Number(args.events || 2000);
const HISTORY_MB = Number(args['history-mb'] || 5);
const LEGACY = Boolean(args.legacy);
const NO_DELTA = Boolean(args['no-delta']);

function benchmarkContext() {
  const { planTransfer } = require('../app/lib/context');
  const { createHash } = require('node:crypto');
  const messages = Array.from({ length: 12000 }, (_, i) => ({
    id: 'm-' + i, role: i % 2 ? 'agent' : 'user', engine: i % 2 ? 'grok' : undefined, text: 'synthetic ' + i,
  }));
  messages.at(-1).execution = { items: [{ type: 'execute', id: 'check', status: 'completed', output: 'synthetic result' }] };
  const compact = { summary: 'Previous work.', throughMessageId: messages[5999].id };
  const maxChars = 64000, warmups = 2, samples = 7;
  const session = { id: 'synthetic', messages };
  const results = {};
  for (const [name, unseen] of [['firstHandoff', messages], ['incremental', messages.slice(-2)]]) {
    const input = { engine: 'codex', currentText: 'Continue.', compactReceiver: 'codex', compact, session, maxChars, unseen };
    for (let i = 0; i < warmups; i++) planTransfer(input);
    const timings = [];
    let plan;
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      plan = planTransfer(input);
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    results[name] = { unseen: unseen.length, medianMs: pct(timings, 0.5), chars: plan.text.length,
      included: plan.included.length, omitted: plan.omitted, evidence: plan.coverage.executionEvidence.includedToolCalls,
      textSha256: createHash('sha256').update(plan.text).digest('hex') };
  }
  console.log(JSON.stringify({ node: process.version, messages: messages.length, compactThrough: compact.throughMessageId, maxChars, warmups, samples, results }));
}

async function benchmarkStaticAssets() {
  const http = require('node:http');
  const { once } = require('node:events');
  const { createAppServer } = require('../app/lib/http');
  const publicDir = path.resolve(__dirname, '../v05');
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const paths = ['/', ...new Set(Array.from(html.matchAll(/(?:src|href)="((?:js|css)\/[^"]+)"/g), m => '/' + m[1]))];
  const server = createAppServer({ publicDir, port: 0, noModelCalls: true });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
  const etags = new Map();
  async function load(revalidate) {
    let bodyBytes = 0, responses304 = 0;
    const start = performance.now();
    await Promise.all(paths.map(urlPath => new Promise((resolve, reject) => {
      const headers = { 'Accept-Encoding': 'gzip' };
      if (revalidate && etags.has(urlPath)) headers['If-None-Match'] = etags.get(urlPath);
      const req = http.get({ hostname: '127.0.0.1', port: server.address().port, path: urlPath, agent, headers }, res => {
        if (res.headers.etag) etags.set(urlPath, res.headers.etag);
        if (res.statusCode === 304) responses304++;
        res.on('data', bytes => { bodyBytes += bytes.length; });
        res.once('error', reject);
        res.once('end', () => {
          if (res.statusCode === 200 || res.statusCode === 304) resolve();
          else reject(new Error(urlPath + ' HTTP ' + res.statusCode));
        });
      });
      req.once('error', reject);
    })));
    return { ms: round(performance.now() - start), bodyBytes, responses304 };
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const first = await load(false), repeats = [];
    for (let i = 0; i < 7; i++) repeats.push(await load(true));
    repeats.sort((a, b) => a.ms - b.ms);
    console.log(JSON.stringify({ node: process.version, files: paths.length, concurrency: 6, first,
      warmSamples: repeats.length, warmMedian: repeats[3] }));
  } finally {
    agent.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}

function fakeEngine(kind) {
  return {
    kind, onEvent: null, n: 0,
    async start() {}, async initialize() {}, async close() {},
    pickAuthMethod() { return null; },
    async threadStart() { return { thread: { id: `${kind}_thr` } }; },
    async threadResume() {},
    async sessionNew() { return { sessionId: `${kind}_sess` }; },
    async sessionLoad() {},
    async runTurn() { return { status: 'completed', completed: { status: 'completed' }, text: 'ok', turnId: 'u1' }; },
    async sessionPrompt() { return { stopReason: 'end_turn', text: 'ok' }; },
  };
}

function seedHistory(session, targetBytes) {
  // 形状照日常数据：少量消息，每条带几十个工具项，工具输出占绝大部分体积。
  const chunk = 'x'.repeat(8000);
  let bytes = 0, i = 0;
  while (bytes < targetBytes) {
    const items = [];
    const tools = [];
    for (let k = 0; k < 30 && bytes < targetBytes; k++) {
      const id = `seed_${i}_${k}`;
      items.push({ id, type: 'commandExecution', title: `cmd ${k}`, status: 'done', output: chunk, detail: chunk });
      tools.push({ id, kind: 'commandExecution', summary: `cmd ${k}`, status: 'done', detail: chunk });
      bytes += chunk.length * 3;
    }
    session.messages.push({ id: `seed_user_${i}`, role: 'user', text: `历史问题 ${i}`, createdAt: new Date(2026, 0, 1, 0, i).toISOString() });
    session.messages.push({
      id: `seed_agent_${i}`, role: 'agent', engine: 'grok', status: 'completed', text: `历史回答 ${i} ` + 'y'.repeat(2000),
      execution: { items, counts: { tools: items.length } }, tools,
      createdAt: new Date(2026, 0, 1, 0, i).toISOString(), finishedAt: new Date(2026, 0, 1, 0, i, 30).toISOString(),
    });
    i++;
  }
}

function pct(sorted, p) { return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0; }
const round = (n) => Math.round(n * 100) / 100;

async function main() {
  if (args.context) return benchmarkContext();
  if (args.startup) return benchmarkStaticAssets();
  const { createRelay } = require(path.resolve(__dirname, '../app/lib/relay'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-bench-'));
  const grok = fakeEngine('grok');
  const codex = fakeEngine('codex');
  const relay = createRelay({
    dataDir,
    resolveEngines: () => [{ id: 'codex', name: 'Codex', found: true }, { id: 'grok', name: 'Grok', found: true }],
    createCodex: (o) => { codex.onEvent = o.onEvent; return codex; },
    createGrok: (o) => { grok.onEvent = o.onEvent; return grok; },
    artifactTimer: false, schedules: { timer: false }, skillRoots: [], mcpSources: [],
  });
  const result = { events: EVENTS, historyMb: HISTORY_MB, mode: LEGACY ? 'legacy' : NO_DELTA ? 'patch' : 'delta' };
  try {
    const session = relay.createSession({ project: path.join(dataDir, 'proj'), engine: 'grok' });
    seedHistory(session, HISTORY_MB * 1024 * 1024);
    relay.saveNow();
    result.stateFileMb = round(fs.statSync(path.join(dataDir, 'state.json')).size / 1048576);

    // 一个假的 SSE 订阅者，只数字节。
    const sse = { bytes: 0, writes: 0, full: 0, patch: 0 };
    const res = { write(chunk) {
      sse.bytes += Buffer.byteLength(chunk); sse.writes++;
      if (chunk.startsWith('event: session-patch')) sse.patch++; else if (chunk.startsWith('event: session\n')) sse.full++;
      return true;
    } };
    const unsub = relay.subscribe(session.id, res, LEGACY ? undefined : { patch: true, delta: !NO_DELTA });

    // 给保存计时。
    const saves = [];
    const realSave = relay.store.save.bind(relay.store);
    relay.store.save = () => { const t = performance.now(); realSave(); saves.push(performance.now() - t); };

    const handler = [];
    grok.sessionPrompt = async () => {
      const sessionId = 'grok_sess';
      const emit = (update) => {
        const t = performance.now();
        grok.onEvent({ type: 'notification', method: 'session/update', params: { sessionId, update } });
        handler.push(performance.now() - t);
      };
      for (let i = 0; i < EVENTS; i++) {
        if (i % 100 === 50) {
          const toolCallId = `tool_${i}`;
          emit({ sessionUpdate: 'tool_call', toolCallId, title: `读取文件 ${i}`, kind: 'read', status: 'in_progress' });
          emit({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'z'.repeat(6000) } }] });
        } else {
          emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `词${i} ` } });
        }
        // 约每秒 500 个事件，让定时器（保存、推送合并）有机会运行。
        if (i % 5 === 4) await new Promise((r) => setTimeout(r, 10));
      }
      return { stopReason: 'end_turn' };
    };

    const loop = monitorEventLoopDelay({ resolution: 5 });
    loop.enable();
    const wallStart = performance.now();
    await relay.send(session.id, '基准：请输出一长段内容');
    result.wallMs = Math.round(performance.now() - wallStart);
    loop.disable();
    unsub();

    const last = relay.getSession(session.id).messages.at(-1);
    result.finalTextChars = (last.text || '').length;
    result.finalStatus = last.status;
    handler.sort((a, b) => a - b);
    result.handler = { totalMs: Math.round(handler.reduce((a, b) => a + b, 0)), p50: round(pct(handler, 0.5)), p95: round(pct(handler, 0.95)), maxMs: round(handler.at(-1) || 0) };
    result.sse = { mb: round(sse.bytes / 1048576), writes: sse.writes, full: sse.full, patch: sse.patch };
    result.saves = { count: saves.length, totalMs: Math.round(saves.reduce((a, b) => a + b, 0)), maxMs: round(Math.max(0, ...saves)) };
    result.eventLoop = { p99Ms: round(loop.percentile(99) / 1e6), maxMs: round(loop.max / 1e6) };

    const t = performance.now();
    const listBytes = Buffer.byteLength(JSON.stringify(relay.listSessions(new URLSearchParams('includeChildren=1'))));
    result.list = { mb: round(listBytes / 1048576), stringifyMs: round(performance.now() - t) };
    // What the page's poll receives once it holds the sessions (light=1).
    const t2 = performance.now();
    const light = relay.listSessions(new URLSearchParams('includeChildren=1')).sessions.map((s) => ({ id: s.id, light: true, rev: s.rev, updatedAt: s.updatedAt, parentSessionId: s.parentSessionId || null }));
    result.sync = { kb: round(Buffer.byteLength(JSON.stringify({ sessions: light })) / 1024), stringifyMs: round(performance.now() - t2) };
  } finally {
    await relay.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  if (args.json) { console.log(JSON.stringify(result)); return; }
  console.log(`事件 ${result.events} 个，历史约 ${result.historyMb}MB（状态文件 ${result.stateFileMb}MB），订阅方式 ${result.mode}`);
  console.log(`  回合耗时        ${result.wallMs} ms，最终文本 ${result.finalTextChars} 字，状态 ${result.finalStatus}`);
  console.log(`  事件处理        合计 ${result.handler.totalMs} ms，中位 ${result.handler.p50} ms，95 分位 ${result.handler.p95} ms，最大 ${result.handler.maxMs} ms`);
  console.log(`  推送            ${result.sse.mb} MB，${result.sse.writes} 次写入（整份 ${result.sse.full}，增量 ${result.sse.patch}）`);
  console.log(`  保存            ${result.saves.count} 次，合计 ${result.saves.totalMs} ms，最大 ${result.saves.maxMs} ms`);
  console.log(`  事件循环延迟    99 分位 ${result.eventLoop.p99Ms} ms，最大 ${result.eventLoop.maxMs} ms`);
  console.log(`  会话列表        ${result.list.mb} MB，序列化 ${result.list.stringifyMs} ms` + (result.sync ? `；增量同步 ${result.sync.kb} KB，序列化 ${result.sync.stringifyMs} ms` : ''));
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
