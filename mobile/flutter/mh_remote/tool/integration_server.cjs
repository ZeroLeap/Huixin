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
    execution: {plan: [{step: '修改常量', status: 'completed'}],
      items: [{id: 'j1', type: 'commandExecution', status: 'completed', command: 'npm test', exitCode: 0, output: 'ok'},
        {id: 'j2', type: 'fileChange', status: 'completed', files: [{path: 'src/a.js', kind: 'update', diff}]}],
      thoughts: '只改一行'}});
  return {...summary('s_auth', {title: '登录接口补超时测试', rev}), executionMode: 'project', effort: 'high', messages};
}
const meta = {projects: [{id: 'p_web', label: 'huixin-web'}],
  engines: [{id: 'codex', name: 'Codex', available: true, models: [{id: 'gpt-5.5', name: 'GPT-5.5', efforts: ['low', 'high']}]}],
  defaults: {engine: 'codex', model: 'gpt-5.5', effort: 'high', executionMode: 'read-only'}, teams: []};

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
  async function device(route, body, method = 'POST') {
    const r = await fetch(origin + '/remote/device/' + route, {method, headers: {Authorization: 'Bearer ' + deviceToken, ...(body !== undefined ? {'Content-Type': 'application/json'} : {})}, ...(body !== undefined ? {body: JSON.stringify(body)} : {})});
    const data = await r.json();
    if (!r.ok) throw Error(route + ' ' + r.status + ' ' + JSON.stringify(data));
    return data;
  }
  async function snapshot() { await device('snapshot', {capturedAt: stamp(), sessions: [v1Session()]}); }
  async function mirror() {
    await device('index', {capturedAt: stamp(), sessions: [summary('s_auth', {title: '登录接口补超时测试'}), summary('s_other', {status: 'failed'})]});
    await device('sessions/s_auth', {capturedAt: stamp(), session: detail()});
  }
  await snapshot();
  await device('meta', meta);
  await mirror();
  let alive = true;
  const beat = setInterval(() => { if (alive) snapshot().catch(e => console.error('heartbeat', e.message)); }, 3000);

  const control = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const reply = (status, body) => { res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(body)); };
    try {
      if (req.method !== 'POST') return reply(405, {});
      if (url.pathname === '/pairing') { await snapshot(); return reply(200, {code: (await device('pairing', {})).code}); }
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
    server.closeAllConnections(); control.closeAllConnections();
    server.close(); control.close();
    try { fs.rmSync(dataDir, {recursive: true, force: true}); } catch {}
    setTimeout(() => process.exit(0), 50);
  }
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  if (process.argv.includes('--exit-on-stdin-close')) { process.stdin.on('end', shutdown); process.stdin.resume(); }
  console.log(JSON.stringify({origin, control: 'http://127.0.0.1:' + control.address().port}));
}
main().catch(e => { console.error(e); try { fs.rmSync(dataDir, {recursive: true, force: true}); } catch {} process.exit(1); });
