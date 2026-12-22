'use strict';
// 本地联调夹具：在随机端口起彗心远控服务器（remote/server.cjs，INSECURE_LOCAL_TEST），
// 并扮演“电脑”：用设备 Bearer 上传 v1 快照、v2 索引/详情/meta，按需生成配对码、领取并完成指令。
// 不调用任何模型，不连接日常彗心实例，不读真实数据；数据目录是临时目录，退出时删除。
//
// 用法：node tool/integration_server.cjs [remote 目录]
// 启动后在 stdout 打印一行 JSON：{"origin":"http://127.0.0.1:P","control":"http://127.0.0.1:Q"}
// 控制接口（只监听 127.0.0.1）：
//   POST /pairing            → {code}
//   POST /complete           → 领取下一条指令并回报 succeeded；createSession 回带 sessionId；→ {command|null}
//   POST /touch?id=s_auth    → 重新上传该会话详情（rev+1），触发 changes
//   POST /offline            → 停止心跳并调用 /remote/device/disconnect
//   POST /quit               → 退出
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const remoteDir = path.resolve(process.argv.slice(2).find(a => !a.startsWith('--')) || path.join(__dirname, '../../../../remote'));
const {createRemoteServer} = require(path.join(remoteDir, 'server.cjs'));
const {createBridge} = require(path.join(remoteDir, 'bridge.cjs'));
const {createLanControl} = require(path.join(remoteDir, '../app/lib/remote-lan.js'));

const deviceToken = 'itest_device_' + 'D'.repeat(48);
const mobileToken = 'itest_mobile_' + 'M'.repeat(48);
const stamp = () => new Date().toISOString();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-flutter-itest-'));

let rev = 1;
const diff = '@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;';
function v1Session() {
  return {
    id: 's_auth', title: '登录接口补超时测试', engine: 'codex', status: 'waiting', generation: 'generation_s_auth',
    messages: [
      {id: 'u1', role: 'user', text: '补上超时测试', createdAt: stamp()},
      {id: 'a1', role: 'agent', status: 'waiting', engine: 'codex', text: '需要运行测试。', createdAt: stamp(),
        approvals: [{id: 'ap1', status: 'pending', command: 'npm test', decisions: ['allow_once', 'reject']}]},
    ],
  };
}
function summary(id, extra = {}) {
  return {id, title: '任务 ' + id, engine: 'codex', model: 'gpt-5.5', status: 'idle', project: {id: 'p_web', label: 'huixin-web'},
    rev, lastActivityAt: stamp(), updatedAt: stamp(), generation: 'generation_' + id, preview: '最后一条回复',
    pending: {approvals: 0, inputs: 0, interactions: 0}, ...extra};
}
function detail() {
  const messages = [];
  for (let i = 0; i < 45; i++) messages.push({id: 'm' + i, role: i % 2 ? 'agent' : 'user', engine: 'codex', status: 'completed', text: '消息 ' + i, createdAt: stamp()});
  messages.push({id: 'a_exec', role: 'agent', engine: 'codex', status: 'completed', text: '改好了，rev ' + rev, createdAt: stamp(),
    startedAt: new Date(Date.now() - 95000).toISOString(),
    contextUsage: {usedTokens: 24500, capacityTokens: 200000, source: 'codex_last_usage', estimated: false, capacitySource: 'engine_reported', capacityVerified: true, unavailable: false},
    execution: {plan: [{step: '修改常量', status: 'completed'}],
      items: [{id: 'j1', type: 'commandExecution', status: 'completed', command: 'npm test', exitCode: 0, output: 'ok'},
        {id: 'j_int', type: 'commandExecution', status: 'failed', interrupted: true, command: 'npm run lint'},
        {id: 'j2', type: 'fileChange', status: 'completed', files: [{path: 'src/a.js', kind: 'update', diff}]}],
      thoughts: '只改一行'}});
  return {...summary('s_auth', {title: '登录接口补超时测试', rev, runStartedAt: new Date(Date.now() - 95000).toISOString()}), executionMode: 'project', effort: 'high', messages};
}
function teamGroupDetail() {
  return {
    ...summary('s_team_grp', {title: '双端联调群聊', rev, spaceId: 'sp_fullstack', sessionKind: 'group', engine: 'codex'}),
    memberModels: {m_back002: {model: 'gpt-5.5', effort: 'high'}},
    executionMode: 'project',
    effort: 'high',
    messages: [{id: 'tm1', role: 'user', text: '准备联调', createdAt: stamp()}],
  };
}
const meta = {
  projects: [{id: 'p_web', label: 'huixin-web'}],
  engines: [{id: 'codex', name: 'Codex', available: true, models: [
    {id: 'gpt-5.5', name: 'GPT-5.5', efforts: ['low', 'high']},
    {id: 'gpt-5.5-mini', name: 'GPT-5.5 mini', efforts: ['low']},
  ]}],
  spaces: [{
    id: 'sp_fullstack', name: '全栈攻坚小组', color: '#B84A27', mode: 'relay', revision: 3,
    members: [{id: 'm_back002', name: 'Codex', duty: '后端排障审查', engine: 'codex', model: 'gpt-5.5', effort: 'high', status: 'idle'}],
  }],
  defaults: {engine: 'codex', model: 'gpt-5.5', effort: 'high', executionMode: 'read-only'},
  teams: [],
};
const workbenchPayload = {
  quota: {
    fetchedAt: stamp(),
    accounts: [{engine: 'codex', available: true, fetchedAt: stamp(), windows: [{kind: 'primary', usedPercent: 30, remainingPercent: 70, windowDurationMins: 300}]}],
  },
  schedules: [{id: 'sch_itest001_a1b2c3', enabled: true, schedule: {kind: 'daily', time: '09:00'}, nextRunAt: stamp(), lastRun: {at: stamp(), status: 'completed'}}],
  memory: {pendingCount: 2, approvedCount: 7},
  skills: {total: 12, enabled: 10, missing: 0, blocked: 0, conflicts: 0},
  mcp: {total: 4, enabled: 4, missing: 0, blocked: 0, conflicts: 0},
};

// 不使用工作台占用的端口。
const reserved = new Set([8787, 8793, 8796, 8798, 8799]);
async function listenSafe(s) {
  for (;;) {
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    if (!reserved.has(s.address().port)) return;
    await new Promise(r => s.close(r));
  }
}
async function main() {
  const server = createRemoteServer({deviceToken, mobileToken, publicOrigin: 'http://127.0.0.1:0', insecureLocalTest: true, dataDir: path.join(dataDir, 'server')});
  await listenSafe(server);
  const origin = server.remote.publicOrigin;
  async function device(route, body, method = 'POST', extraHeaders = {}) {
    const r = await fetch(origin + '/remote/device/' + route, {method, headers: {Authorization: 'Bearer ' + deviceToken, ...extraHeaders, ...(body !== undefined ? {'Content-Type': 'application/json'} : {})}, ...(body !== undefined ? {body: JSON.stringify(body)} : {})});
    const data = await r.json();
    if (!r.ok) throw Error(route + ' ' + r.status + ' ' + JSON.stringify(data));
    return data;
  }
  async function snapshot() { await device('snapshot', {capturedAt: stamp(), sessions: [v1Session()]}, 'POST', {'X-Huixin-Workbench': '1'}); }
  async function mirror() {
    await device('index', {capturedAt: stamp(), sessions: [
      summary('s_auth', {title: '登录接口补超时测试', runStartedAt: new Date(Date.now() - 95000).toISOString()}),
      summary('s_other', {status: 'failed'}),
      summary('s_team_grp', {title: '双端联调群聊', spaceId: 'sp_fullstack', sessionKind: 'group'}),
    ]}, 'POST', {'X-Huixin-Share-Mode': 'all'});
    await device('sessions/s_auth', {capturedAt: stamp(), session: detail()});
    await device('sessions/s_team_grp', {capturedAt: stamp(), session: teamGroupDetail()});
  }
  await snapshot();
  await mirror();
  await device('meta', {meta, workbenchEnabled: true});
  await device('workbench', {capturedAt: stamp(), shareMode: 'all', workbench: workbenchPayload});

  // 同时启动一个真实的局域网直连 HTTPS（createLanControl，自签证书 + 指纹），用于验证 Flutter TLS 指纹绑定。
  const lanSession = {id: 's_lan', title: '局域网直连任务', engine: 'codex', rev: 1, messages: [{id: 'lu1', role: 'user', text: '局域网直连测试', createdAt: stamp()}]};
  const lanLocal = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    res.setHeader('Content-Type', 'application/json');
    if (p === '/api/sessions') return res.end(JSON.stringify({sessions: [lanSession]}));
    if (p === '/api/sessions/s_lan') return res.end(JSON.stringify(lanSession));
    res.statusCode = 404; res.end('{}');
  });
  await listenSafe(lanLocal);
  const lanManager = createLanControl({
    dataDir: path.join(dataDir, 'lan'),
    insecureLocalTest: true,
    localUrl: () => 'http://127.0.0.1:' + lanLocal.address().port,
    getSession(id) { if (id !== 's_lan') throw Error('not_found'); return lanSession; },
    createBridge,
    pollMs: 60000,
  });
  await lanManager.connect({host: '127.0.0.1', port: 0, shareMode: 'selected', sessionIds: ['s_lan']});

  let alive = true;
  const beat = setInterval(() => { if (alive) snapshot().catch(e => console.error('heartbeat', e.message)); }, 3000);

  const control = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const reply = (status, body) => { res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(body)); };
    try {
      if (req.method !== 'POST') return reply(405, {});
      if (url.pathname === '/pairing') { await snapshot(); return reply(200, {code: (await device('pairing', {})).code}); }
      if (url.pathname === '/lan-pairing') { return reply(200, await lanManager.pairing()); }
      if (url.pathname === '/complete') {
        const leased = (await device('commands', undefined, 'GET')).commands[0];
        if (!leased) return reply(200, {command: null});
        const result = leased.type === 'createSession' ? {sessionId: 's_created', httpStatus: 202} : {httpStatus: 202};
        await device('results', {id: leased.id, leaseId: leased.leaseId, status: 'succeeded', result});
        return reply(200, {command: {id: leased.id, type: leased.type, clientRequestId: leased.clientRequestId}});
      }
      if (url.pathname === '/touch') { rev += 1; await mirror(); return reply(200, {rev}); }
      if (url.pathname === '/offline') { alive = false; await device('disconnect', {}); return reply(200, {ok: true}); }
      if (url.pathname === '/quit') { reply(200, {ok: true}); return shutdown(); }
      reply(404, {});
    } catch (e) { reply(500, {error: e.message}); }
  });
  await listenSafe(control);
  let closing = false;
  function shutdown() {
    if (closing) return; closing = true;
    clearInterval(beat);
    Promise.resolve(lanManager.close()).catch(() => {}).finally(() => {
      lanLocal.closeAllConnections(); lanLocal.close();
      server.closeAllConnections(); control.closeAllConnections();
      server.close(); control.close();
      try { fs.rmSync(dataDir, {recursive: true, force: true}); } catch {}
      setTimeout(() => process.exit(0), 50);
    });
  }
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  if (process.argv.includes('--exit-on-stdin-close')) { process.stdin.on('end', shutdown); process.stdin.resume(); }
  console.log(JSON.stringify({origin, control: 'http://127.0.0.1:' + control.address().port}));
}
main().catch(e => { console.error(e); try { fs.rmSync(dataDir, {recursive: true, force: true}); } catch {} process.exit(1); });
