'use strict';
// Real pinned Pi SDK -> actual owned read tools -> Relay SSE -> real UI renderer.
// Provider streams and clock are synthetic; no CLI, model, external HTTP, ambient
// configuration, credentials or user history may be touched.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), fsSync = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const {createHash} = require('node:crypto');
const child = require('node:child_process');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[name] = () => {throw Error('PI_ACTIVITY_NO_PROCESS:' + name);};
globalThis.fetch = () => {throw Error('PI_ACTIVITY_NO_EXTERNAL_FETCH');};
const {createRelay} = require('../lib/relay'), {createMemoryVault} = require('../lib/model-sources');
const {PiSdkAdapter, detectPiRuntime} = require('../../probes/adapters/pi-sdk');
const runtimePath = path.resolve(__dirname, '../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
const MODEL = 'synthetic-pi-activity', A = 'THOUGHT_FIRST_A', B = 'COMMENTARY_FIRST_A', C = 'THOUGHT_MIDDLE_B', D = 'COMMENTARY_MIDDLE_B', E = 'THOUGHT_LATEST_C', FINAL = 'FINAL_ANSWER_C', PARTIAL = 'PARTIAL_REAL_C';
const delta = value => ({id: 'synthetic-activity-response', choices: [{index: 0, delta: value, finish_reason: null}]});
const end = reason => ({id: 'synthetic-activity-response', choices: [{index: 0, delta: {}, finish_reason: reason}],
  usage: {prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: {cached_tokens: 0, cache_write_tokens: 0}}});
const encoded = value => new TextEncoder().encode('data: ' + JSON.stringify(value) + '\n\n');
function toolResponse(thought, text, id, file) {
  const rows = [delta({reasoning_content: thought}), delta({content: text}), delta({tool_calls: [{index: 0, id, type: 'function', function: {name: 'mh_read_file', arguments: JSON.stringify({path: file})}}]}), end('tool_calls')];
  return new Response(rows.map(row => 'data: ' + JSON.stringify(row) + '\n\n').join('') + 'data: [DONE]\n\n', {headers: {'content-type': 'text/event-stream'}});
}
async function until(check) {
  for (let i = 0; i < 1200; i++) {if (check()) return; await new Promise(resolve => setTimeout(resolve, 5));}
  assert.ok(check(), 'actual Pi/Relay chain reaches its bounded synthetic checkpoint');
}
function render(session, message, relay, {defaultDensity = false} = {}) {
  const noop = () => '', MH = {esc: value => String(value ?? ''), rich: value => String(value ?? ''), icon: noop, tile: noop, sym: noop,
    engineName: String, effortLabel: String, modeLabel: String, tokens: String, promptTokens: usage => usage?.inputTokens ?? null, basename: value => path.basename(String(value)), duration: ms => Math.round(ms / 1000) + ' 秒',
    model: {settings: {autoCollapse: defaultDensity}, task: id => id ? relay.getTask(id) : null, modelInfo: () => null, modelSource: () => null}};
  const context = vm.createContext({window: {MH}, document: {addEventListener() {}}});
  for (const name of ['icons.js', 'agent-view.js']) vm.runInContext(fsSync.readFileSync(path.resolve(__dirname, '../../v05/js/' + name), 'utf8'), context);
  const ui = defaultDensity ? {} : {[message.id + ':thoughts']: true, [message.id + ':process']: true};
  if (!defaultDensity) for (const item of message.execution?.items || []) ui[message.id + ':it:' + item.id] = true;
  return MH.msg.agentHtml(message, {session, ui, streamActive: message.status === 'streaming'});
}
async function exportPreviews(previews) {
  if (process.env.MH_ACTIVITY_EXPORT !== '1') return;
  const projectRoot = path.resolve(__dirname, '../..'), directory = path.join(projectRoot, '.artifacts/mh-activity-20261115');
  assert.equal(path.dirname(directory), path.join(projectRoot, '.artifacts')); await fs.mkdir(directory, {recursive: true});
  const cssRoot = path.join(projectRoot, 'v05/css'), fontsRoot = path.join(projectRoot, 'v05/fonts'), sources = {};
  const css = ['tokens.css', 'base.css', 'components.css', 'motion.css', 'content.css', 'thread.css'].map(name => {
    let source = fsSync.readFileSync(path.join(cssRoot, name), 'utf8'); sources[name] = createHash('sha256').update(source).digest('hex');
    source = source.replace(/url\(["']?(\.\.\/fonts\/[^"')]+)["']?\)/g, (_match, relative) => {
      const file = path.resolve(cssRoot, relative); assert.equal(path.dirname(file), fontsRoot);
      return 'url("data:font/woff2;base64,' + fsSync.readFileSync(file).toString('base64') + '")';
    });
    assert.doesNotMatch(source, /@import|url\(["']?https?:/i, 'standalone previews never fetch external styles or fonts');
    return source;
  }).join('\n');
  for (const [name, html] of Object.entries(previews)) {
    await fs.writeFile(path.join(directory, name + '.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Pi synthetic activity · ' + name + '</title><style>' + css + '\nbody{overflow:auto}.thread{padding:32px 0}.th-list{display:flex;flex-direction:column;gap:24px}header{margin:0 0 24px;color:var(--text-2)}</style>' +
      '<main class="thread"><section class="th-col"><header>合成 Pi 活动验收 · ' + name + ' · 非真实任务</header><div class="th-list">' + html + '</div></section></main></html>', 'utf8');
  }
  sources['agent-view.js'] = createHash('sha256').update(fsSync.readFileSync(path.join(projectRoot, 'v05/js/agent-view.js'))).digest('hex');
  await fs.writeFile(path.join(directory, 'sources.json'), JSON.stringify({syntheticOnly: true, realBrowserExecuted: false, sources}, null, 2));
}
function inOrder(html, markers) {
  let previous = -1;
  for (const marker of markers) {
    const index = html.indexOf(marker); assert.ok(index >= 0, 'rendered activity includes ' + marker);
    assert.ok(index > previous, 'actual rendered activity stays chronological at ' + marker); previous = index;
  }
}
async function fixture(t, outcome = 'completed') {
  assert.equal(detectPiRuntime(runtimePath).compatible, true, 'requires pinned local SDK; no skip can masquerade as a pass');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mh-pi-chronology-')), project = path.join(root, 'project'), home = path.join(root, 'empty-home');
  await fs.mkdir(project); await fs.writeFile(path.join(project, 'activity-a.txt'), 'Synthetic first read result.'); await fs.writeFile(path.join(project, 'activity-b.txt'), 'Synthetic second read result.');
  const source = {id: 'synthetic-activity-source', revision: 1, api: 'openai-completions', baseUrl: 'https://synthetic.invalid/v1',
    models: [{id: MODEL, input: ['text'], reasoning: {mode: 'disabled'}, outputBudget: {mode: 'explicit', maxTokens: 1024}}]};
  const sources = {get: id => id === source.id ? source : null, resolve: async () => ({...source, apiKey: 'SYNTHETIC_ACTIVITY_KEY'}), getModels: async () => source.models, list: async () => []};
  const vault = createMemoryVault(); vault.get = async () => {throw Error('PI_ACTIVITY_NO_CREDENTIAL_READ');};
  const scanner = {peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {}, status: () => ({scanning: false}), readLocalAuthAsync: async () => ({status: 'unknown'}), async close() {}};
  const frames = [], nativeEvents = [], requests = [], adapters = [];
  let now = Date.now() - 3600000, controller, pendingSend, unsubscribe, relay, finalStarted = false, streamClosed = false;
  const release = mode => {
    if (!controller || streamClosed) return; streamClosed = true;
    if (mode === 'failed') {controller.error(Error('SYNTHETIC_PROVIDER_STREAM_FAILURE')); return;}
    if (mode === 'cancelled') {controller.error(Object.assign(Error('SYNTHETIC_CANCELLED'), {name: 'AbortError'})); return;}
    if (mode !== 'empty') controller.enqueue(encoded(delta({content: FINAL})));
    controller.enqueue(encoded(end('stop'))); controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close();
  };
  const relayOptions = {dataDir: path.join(root, 'data'), now: () => now, artifactTimer: false, schedules: {timer: false}, projectMenu: {timer: false},
    skillRoots: [], mcpSources: [], integrationEnv: {}, libraryHome: home, modelSourceVault: vault, modelSources: sources, resolveEngines: () => [], harnessScanner: scanner,
    nativeHistory: {home, roots: {codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: []}},
    managedBrowserOptions: {profileRoot: path.join(root, 'browser-profile')}, git: {run: async () => ({ok: false, stderr: 'synthetic'})},
    createCodex() {throw Error('PI_ACTIVITY_NO_NATIVE_ADAPTER');}, createGrok() {throw Error('PI_ACTIVITY_NO_NATIVE_ADAPTER');},
    createPi(options) {
      const adapter = new PiSdkAdapter({...options, runtimePath, onEvent(event) {now += 1000; nativeEvents.push(event); options.onEvent(event);}, recoveryTransport: {fetch: async (url, init) => {
        assert.equal(new URL(url).hostname, 'synthetic.invalid'); const payload = JSON.parse(init.body); requests.push(payload);
        assert.ok(requests.length <= 6, 'no unbounded synthetic provider loop');
        if (requests.length === 1) return toolResponse(A, B, 'chronology-read-a', 'activity-a.txt');
        if (requests.length === 2) return toolResponse(C, D, 'chronology-read-b', 'activity-b.txt');
        return new Response(new ReadableStream({start(value) {
          controller = value; finalStarted = true; value.enqueue(encoded(delta({reasoning_content: E})));
          if (['failed', 'cancelled'].includes(outcome)) value.enqueue(encoded(delta({content: PARTIAL})));
          init.signal?.addEventListener('abort', () => release('cancelled'), {once: true});
        }, cancel() {streamClosed = true;}}), {headers: {'content-type': 'text/event-stream'}});
      }}});
      adapters.push(adapter); return adapter;
    }};
  relay = createRelay(relayOptions);
  relay.patchSettings({autoCollectArtifacts: false, maxConcurrentTasks: 1, maxConcurrentPerEngine: 1});
  const session = relay.createSession({engine: 'pi', project, model: MODEL, sourceConnectionId: source.id, sourceConnectionRevision: 1, executionMode: 'read-only'});
  unsubscribe = relay.subscribe(session.id, {write(frame) {frames.push(String(frame));}});
  t.after(async () => {
    release('cancelled'); if (pendingSend) await pendingSend.catch(() => {}); unsubscribe?.(); await relay.close();
    const absolute = await fs.realpath(root), temporary = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(absolute), temporary); assert.match(path.basename(absolute), /^mh-pi-chronology-/); await fs.rm(absolute, {recursive: true, force: true});
  });
  const last = () => relay.getSession(session.id).messages.filter(message => message.role === 'agent').at(-1);
  return {get relay() {return relay;}, get session() {return relay.getSession(session.id);}, frames, nativeEvents, requests, adapters, last, release,
    async start() {
      pendingSend = relay.send(session.id, 'Read A, then its named B, and explain the result.');
      await until(() => finalStarted && last()?.execution?.thoughts?.some(thought => thought.text.includes(E)));
      await until(() => frames.some(frame => frame.includes(E)));
      return last();
    }, async finish() {if (outcome === 'cancelled') await relay.stop(session.id); else release(outcome); await pendingSend; return last();},
    async reopen() {
      assert.equal(relay.jobs.size, 0, 'persisted re-open begins only after the original turn is settled');
      unsubscribe?.(); unsubscribe = null; await relay.close();
      relay = createRelay(relayOptions);
      return last();
    }};
}

test('one real Pi turn renders interleaved thinking, commentary and actual tools in observed order and keeps the latest thought live', {timeout: 20000}, async t => {
  const f = await fixture(t), live = await f.start();
  assert.equal(live.status, 'streaming');
  assert.equal(live.execution.thoughts.at(-1).text, E, 'latest thought comes from actual model reasoning, not session timestamp churn');
  const liveHtml = render(f.session, live, f.relay);
  const liveDefaultHtml = render(f.session, live, f.relay, {defaultDensity: true});
  inOrder(liveHtml, [A, B, 'activity-a.txt', C, D, 'activity-b.txt', E]);
  assert.ok(Array.isArray(live.execution.activity), 'Relay SSE exposes the ordered activity contract');
  assert.equal((liveHtml.match(/class="pr-row/g) || []).length, 2, 'ordered activity does not duplicate grouped tool rows');
  const ended = await f.finish(); assert.equal(ended.status, 'completed'); assert.equal(ended.finalText, FINAL); assert.equal(ended.execution.finalText, FINAL);
  const endedHtml = render(f.session, ended, f.relay);
  const endedDefaultHtml = render(f.session, ended, f.relay, {defaultDensity: true});
  inOrder(endedHtml, [A, B, 'activity-a.txt', C, D, 'activity-b.txt', E, FINAL]);
  assert.equal(f.nativeEvents.filter(event => event.params?.normalized?.kind === 'tool_start').length, 2);
  assert.ok(f.frames.some(frame => frame.startsWith('event: session') && frame.includes(FINAL)));
  const persisted = JSON.parse(JSON.stringify({activity: ended.execution.activity, finalText: ended.finalText, executionFinalText: ended.execution.finalText}));
  const adapterCount = f.adapters.length, requestCount = f.requests.length;
  const restored = await f.reopen();
  assert.deepEqual(restored.execution.activity, persisted.activity, 'normal close and a new store writer retain exact activity order and phases');
  assert.equal(restored.finalText, persisted.finalText); assert.equal(restored.execution.finalText, persisted.executionFinalText);
  assert.equal(f.adapters.length, adapterCount); assert.equal(f.requests.length, requestCount, 'reading persisted activity must not start another engine/model request');
  inOrder(render(f.session, restored, f.relay), [A, B, 'activity-a.txt', C, D, 'activity-b.txt', E, FINAL]);
  await exportPreviews({running: liveHtml, completed: endedHtml, 'running-default': liveDefaultHtml, 'completed-default': endedDefaultHtml});
});

test('an explicit empty final remains empty while earlier tool commentary stays visibly non-final', {timeout: 20000}, async t => {
  const f = await fixture(t, 'empty'); await f.start(); const ended = await f.finish();
  assert.equal(ended.status, 'completed'); assert.equal(ended.finalText, ''); assert.equal(ended.execution.finalText, '');
  assert.ok(Array.isArray(ended.execution.activity), 'authoritative empty final must retain typed commentary activity');
  const textRows = ended.execution.activity.filter(row => row.type === 'text');
  assert.ok(textRows.some(row => row.text.includes(B) && row.phase === 'commentary'));
  assert.ok(textRows.some(row => row.text.includes(D) && row.phase === 'commentary'));
  assert.equal(textRows.some(row => row.phase === 'final' && (row.text.includes(B) || row.text.includes(D))), false);
  const html = render(f.session, ended, f.relay); inOrder(html, [A, B, 'activity-a.txt', C, D, 'activity-b.txt', E]);
});

for (const outcome of ['failed', 'cancelled']) test(`a ${outcome} Pi turn retains actual partial thought/text without promoting early commentary or replaying tools`, {timeout: 20000}, async t => {
  const f = await fixture(t, outcome); await f.start(); const ended = await f.finish();
  assert.equal(ended.status, outcome === 'cancelled' ? 'interrupted' : 'failed'); assert.equal(ended.executionEnded, true);
  assert.ok(ended.text.includes(PARTIAL), 'the actual partial final-message text remains visible');
  assert.ok(Array.isArray(ended.execution.activity), 'failure keeps ordered activity rather than flattening stale commentary');
  assert.ok(ended.execution.activity.some(row => row.type === 'text' && row.text.includes(PARTIAL) && row.phase === 'partial'));
  assert.equal(ended.execution.activity.some(row => row.type === 'text' && row.phase === 'final' && row.text.includes(B)), false);
  const html = render(f.session, ended, f.relay); inOrder(html, [A, B, 'activity-a.txt', C, D, 'activity-b.txt', E, PARTIAL]);
  assert.equal(f.nativeEvents.filter(event => event.params?.normalized?.kind === 'tool_start').length, 2);
});
