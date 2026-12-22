// 本地联调：起真实的 remote/server.cjs（随机端口、INSECURE_LOCAL_TEST、临时数据目录），
// 由 tool/integration_server.cjs 扮演电脑上传数据并完成指令，然后用产品代码里的 V1Client / V2Client 走完整流程。
// 不调用任何模型，不访问真实数据，不访问外网。
//
// 运行：flutter test test/integration/live_server_test.dart
// 需要 node（>=24）。remote 目录默认取 ../../../remote（相对本包），也可用环境变量 MH_REMOTE_DIR 指定。
@Tags(['live'])
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:mh_remote/core/models.dart';
import 'package:mh_remote/core/protocol.dart';
import 'package:mh_remote/core/remote_client.dart';
import 'package:mh_remote/core/v1_client.dart';
import 'package:mh_remote/core/v2_client.dart';

class Fixture {
  Fixture(this.process, this.origin, this.control);
  final Process process;
  final Uri origin;
  final Uri control;
  final _http = http.Client();

  Future<Map<String, dynamic>> post(String path) async {
    final r = await _http.post(control.replace(path: path));
    if (r.statusCode != 200) throw StateError('control $path ${r.statusCode} ${r.body}');
    return jsonDecode(r.body) as Map<String, dynamic>;
  }

  Future<String> pairingCode() async => (await post('/pairing'))['code'] as String;
  Future<Map<String, dynamic>?> complete() async => (await post('/complete'))['command'] as Map<String, dynamic>?;

  Future<void> stop() async {
    try {
      await post('/quit');
    } on Object {
      process.kill();
    }
    await process.exitCode.timeout(const Duration(seconds: 5), onTimeout: () {
      process.kill(ProcessSignal.sigkill);
      return -1;
    });
    _http.close();
  }
}

String? _remoteDir() {
  final env = Platform.environment['MH_REMOTE_DIR'];
  final candidates = [?env, '${Directory.current.path}/../../../remote'];
  for (final c in candidates) {
    if (File('$c/server.cjs').existsSync()) return Directory(c).absolute.path;
  }
  return null;
}

Future<Fixture> startFixture(String remoteDir) async {
  final p = await Process.start('node', ['tool/integration_server.cjs', remoteDir, '--exit-on-stdin-close'],
      workingDirectory: Directory.current.path);
  final lines = p.stdout.transform(utf8.decoder).transform(const LineSplitter());
  final err = StringBuffer();
  p.stderr.transform(utf8.decoder).listen(err.write);
  final first = await lines.first.timeout(const Duration(seconds: 20), onTimeout: () => throw StateError('fixture 未启动：$err'));
  final info = jsonDecode(first) as Map<String, dynamic>;
  final origin = Uri.parse(info['origin'] as String);
  for (final port in [8787, 8793, 8796, 8798, 8799]) {
    expect(origin.port, isNot(port));
  }
  return Fixture(p, origin, Uri.parse(info['control'] as String));
}

Future<CommandReceipt> waitTerminal(RemoteClient c, String id) async {
  for (var i = 0; i < 40; i++) {
    final r = await c.fetchReceipt(id);
    if (r.status.terminal) return r;
    await Future<void>.delayed(const Duration(milliseconds: 100));
  }
  throw StateError('回执一直没有结束');
}

void main() {
  final remoteDir = _remoteDir();
  late Fixture f;

  setUpAll(() async {
    if (remoteDir == null) return;
    f = await startFixture(remoteDir);
  });
  tearDownAll(() async {
    if (remoteDir != null) await f.stop();
  });

  final skip = remoteDir == null ? '找不到 remote/server.cjs，请设置 MH_REMOTE_DIR' : null;

  test('探测：新服务器判为 v2', () async {
    expect(await probeProtocol(f.origin), ProtocolMode.v2);
  }, skip: skip);

  test('V1Client：配对 → 读快照 → 发送指令 → 收到回执', () async {
    final code = await f.pairingCode();
    final client = await V1Client.pair(f.origin, code.toLowerCase());
    addTearDown(client.close);

    final ws = await client.loadWorkspace();
    expect(ws.mode, ProtocolMode.v1);
    expect(ws.device.online, isTrue);
    expect(ws.freshFor! > Duration.zero, isTrue, reason: '刚上传的快照应当新鲜');
    final s = ws.sessions.single;
    expect(s.id, 's_auth');
    expect(s.status, 'waiting');
    final detail = await client.loadSession('s_auth');
    final approval = detail.messages.last.approvals.single;
    expect(approval.decisions, ['allow_once', 'reject']);
    expect(ws.attention.single.kind, 'approval');

    // 发送消息：只发一次，靠回执确认。
    final req = CommandRequest(clientRequestId: 'itest-v1-send', type: 'send', sessionId: s.id, generation: s.generation, payload: const {'text': '来自手机'});
    final receipt = await client.sendCommand(req);
    expect(receipt.status, ReceiptStatus.queued);
    // 同一 clientRequestId + 同一内容返回同一回执（服务器幂等）。
    expect((await client.sendCommand(req)).id, receipt.id);
    final done = await f.complete();
    expect(done!['type'], 'send');
    expect((await waitTerminal(client, receipt.id)).status, ReceiptStatus.succeeded);

    // 审批。
    final ap = await client.sendCommand(CommandRequest(
        clientRequestId: 'itest-v1-approve', type: 'respondApproval', sessionId: s.id, generation: s.generation,
        payload: {'requestId': approval.id, 'decision': 'allow_once'}));
    await f.complete();
    expect((await waitTerminal(client, ap.id)).status, ReceiptStatus.succeeded);

    // 内容变了却复用编号：服务器 409，客户端如实报错。
    await expectLater(
      client.sendCommand(CommandRequest(clientRequestId: 'itest-v1-send', type: 'send', sessionId: s.id, generation: s.generation, payload: const {'text': '改了'})),
      throwsA(isA<RemoteException>().having((e) => e.code, 'code', 'idempotency_conflict')),
    );

    await client.signOut();
  }, skip: skip);

  test('V2Client：配对 → overview → sessions → 详情（执行过程、分页）→ 长轮询 → 新建任务回执', () async {
    final code = await f.pairingCode();
    final paired = await V2Client.pair(f.origin, code, deviceName: '联调手机');
    final client = paired.client;
    addTearDown(client.close);
    expect(isAppToken(paired.result.appToken), isTrue);

    final ws = await client.loadWorkspace();
    expect(ws.mode, ProtocolMode.v2);
    expect(ws.device.online, isTrue);
    expect(ws.sessions.map((s) => s.id), containsAll(['s_auth', 's_other']));
    expect(ws.attention.any((a) => a.kind == 'failed' && a.sessionId == 's_other'), isTrue);

    final d = await client.loadSession('s_auth');
    expect(d.messages.length, 40);
    expect(d.hasMore, isTrue);
    expect(d.executionMode, 'project');
    final ex = d.messages.last.execution!;
    expect(ex.plan.single.status, 'completed');
    final cmd = ex.items.firstWhere((i) => i.type == 'commandExecution');
    expect(cmd.command, 'npm test');
    expect(cmd.exitCode, 0);
    final file = ex.items.firstWhere((i) => i.type == 'fileChange').files.single;
    expect(file.path, 'src/a.js');
    expect((file.added, file.removed), (2, 1));

    final older = await client.loadSession('s_auth', before: d.messages.first.id);
    expect(older.messages.length, 6);
    expect(older.hasMore, isFalse);

    // 长轮询：先取当前游标，再挂起等待；电脑更新详情后应收到 session 变更。
    final start = await client.waitChanges(0, waitSeconds: 0);
    final pending = client.waitChanges(start.cursor, waitSeconds: 10);
    await Future<void>.delayed(const Duration(milliseconds: 300));
    await f.post('/touch');
    // 一次返回可能只带先到的 index 变更；像 App 一样继续用新游标轮询，直到看到 session 变更。
    var batch = await pending.timeout(const Duration(seconds: 12));
    final seen = <({String kind, String id})>[...batch.changes];
    for (var i = 0; i < 5 && !seen.any((c) => c.kind == 'session' && c.id == 's_auth'); i++) {
      expect(batch.reset, isFalse);
      batch = await client.waitChanges(batch.cursor, waitSeconds: 5);
      seen.addAll(batch.changes);
    }
    expect(seen.any((c) => c.kind == 'index'), isTrue);
    expect(seen.any((c) => c.kind == 'session' && c.id == 's_auth'), isTrue);
    expect((await client.loadSession('s_auth')).messages.last.text, contains('rev 2'));

    // 新建任务：meta → createSession → 电脑完成 → 回执带新会话 id。
    final meta = (await client.loadMeta())!;
    expect(meta.projects.single.id, 'p_web');
    expect(meta.engines.single.models.first.efforts, ['low', 'high']);
    expect(meta.spaces.single.id, 'sp_fullstack');
    expect(meta.spaces.single.members.single.id, 'm_back002');

    // 验证真实运行状态、contextUsage 与 interrupted 工具项。
    final lastAgent = d.messages.last;
    expect(lastAgent.contextUsage, isNotNull);
    expect(lastAgent.contextUsage!.usedTokens, 24500);
    expect(lastAgent.contextUsage!.capacityVerified, isTrue);
    expect(lastAgent.execution!.items.any((i) => i.id == 'j_int' && i.interrupted), isTrue);

    // 验证 v2.1 setMemberModel 指令全链路。
    final teamDetail = await client.loadSession('s_team_grp');
    expect(teamDetail.summary.spaceId, 'sp_fullstack');
    expect(teamDetail.memberModels['m_back002']?.model, 'gpt-5.5');
    final setMm = await client.sendCommand(CommandRequest(
      clientRequestId: 'itest-v21-member-model',
      type: 'setMemberModel',
      sessionId: teamDetail.summary.id,
      generation: teamDetail.summary.generation,
      payload: {
        'spaceId': 'sp_fullstack',
        'spaceRevision': meta.spaces.single.revision,
        'expectedRev': teamDetail.summary.rev,
        'memberId': 'm_back002',
        'model': 'gpt-5.5-mini',
        'effort': 'low',
      },
    ));
    expect((await f.complete())!['type'], 'setMemberModel');
    expect((await waitTerminal(client, setMm.id)).status, ReceiptStatus.succeeded);

    // 验证 v2.2 只读工作台投影。
    final wb = (await client.loadWorkbench())!;
    expect(wb.available, isTrue);
    expect(wb.quota!.accounts.single.engine, 'codex');
    expect(wb.schedules!.single.enabled, isTrue);
    expect(wb.memory!.pendingCount, 2);
    expect(wb.skills!.total, 12);
    expect(wb.mcp!.enabled, 4);

    final create = CommandRequest(clientRequestId: 'itest-v2-create', type: 'createSession', payload: {
      'projectId': 'p_web',
      'engine': 'codex',
      'model': 'gpt-5.5',
      'effort': 'high',
      'executionMode': 'read-only',
      'text': '联调任务',
    });
    final receipt = await client.sendCommand(create);
    expect(receipt.status, ReceiptStatus.queued);
    expect((await client.sendCommand(create)).id, receipt.id);
    expect((await f.complete())!['type'], 'createSession');
    final done = await waitTerminal(client, receipt.id);
    expect(done.status, ReceiptStatus.succeeded);
    expect(done.resultSessionId, 's_created');

    // 服务器拒绝完全访问。
    await expectLater(
      client.sendCommand(CommandRequest(clientRequestId: 'itest-v2-full', type: 'createSession', payload: const {
        'projectId': 'p_web', 'engine': 'codex', 'executionMode': 'full', 'text': 'x',
      })),
      throwsA(isA<RemoteException>().having((e) => e.code, 'code', 'full_access_desktop_only')),
    );

    // 运行中插话走 steer 类型。
    final s = ws.sessions.firstWhere((x) => x.id == 's_auth');
    final steer = await client.sendCommand(CommandRequest(clientRequestId: 'itest-v2-steer', type: 'steer', sessionId: s.id, generation: s.generation, payload: const {'text': '顺便看看日志'}));
    expect((await f.complete())!['type'], 'steer');
    expect((await waitTerminal(client, steer.id)).status, ReceiptStatus.succeeded);

    // 错误令牌：401 app_revoked。
    final bad = V2Client(f.origin, 'mha_${'Z' * 43}');
    addTearDown(bad.close);
    await expectLater(bad.loadWorkspace(), throwsA(isA<RemoteException>().having((e) => e.authLost, 'authLost', isTrue)));
  }, skip: skip, timeout: const Timeout(Duration(seconds: 60)));

  test('局域网直连 HTTPS：扫码指纹绑定放行匹配证书，错误指纹在握手阶段即拒绝', () async {
    final info = await f.post('/lan-pairing');
    final qrJson = jsonEncode(info['qr']);
    final qr = parsePairingQr(qrJson, allowInsecureLocal: true);
    expect(qr.isLanPinned, isTrue);
    expect(qr.url.scheme, 'https');
    expect(isValidFingerprint256(qr.fingerprint256), isTrue);

    // 错误指纹必须在 TLS 握手阶段直接拒绝，配对码不会被消耗！
    final wrongFp = List.filled(32, '00').join(':');
    await expectLater(
      V2Client.pair(qr.url, qr.code, fingerprint256: wrongFp),
      throwsA(isA<RemoteException>().having((e) => e.tlsError, 'tlsError', isTrue)),
    );

    // 正确指纹配对成功，且后续请求继续校验指纹。
    final paired = await V2Client.pair(qr.url, qr.code, fingerprint256: qr.fingerprint256);
    addTearDown(paired.client.close);
    expect(isAppToken(paired.result.appToken), isTrue);
    final ws = await paired.client.loadWorkspace();
    expect(ws.device.online, isTrue);
    expect(ws.sessions.single.id, 's_lan');

    // 使用旧令牌但错误指纹重建客户端，同样在握手阶段拒绝。
    final tampered = V2Client(qr.url, paired.result.appToken!, fingerprint256: wrongFp);
    addTearDown(tampered.close);
    await expectLater(
      tampered.loadWorkspace(),
      throwsA(isA<RemoteException>().having((e) => e.tlsError, 'tlsError', isTrue)),
    );
  }, skip: skip, timeout: const Timeout(Duration(seconds: 30)));

  test('电脑离线：App 仍能读镜像，指令被拒绝且不重发', () async {
    final code = await f.pairingCode();
    final client = (await V2Client.pair(f.origin, code)).client;
    addTearDown(client.close);
    final s = (await client.loadWorkspace()).sessions.firstWhere((x) => x.id == 's_auth');
    await f.post('/offline');
    final ws = await client.loadWorkspace();
    expect(ws.device.online, isFalse);
    expect(ws.sessions, isNotEmpty);
    expect((await client.loadSession('s_auth')).messages, isNotEmpty);
    await expectLater(
      client.sendCommand(CommandRequest(clientRequestId: 'itest-offline', type: 'stop', sessionId: s.id, generation: s.generation)),
      throwsA(isA<RemoteException>().having((e) => e.code, 'code', 'device_offline')),
    );
  }, skip: skip);
}
