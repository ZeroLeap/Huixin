// 客户端与指令控制器：请求头、探测、只发一次、网络失败记为结果未知。

import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mh_remote/core/models.dart';
import 'package:mh_remote/core/protocol.dart';
import 'package:mh_remote/core/remote_client.dart';
import 'package:mh_remote/core/v1_client.dart';
import 'package:mh_remote/core/v2_client.dart';
import 'package:mh_remote/state/providers.dart';
import 'package:mh_remote/state/storage.dart';

import 'support/fake_client.dart';
import 'support/fixtures.dart';

final server = Uri.parse('https://remote.example.com');
http.Response json(int status, Object body, [Map<String, String> headers = const {}]) =>
    http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json', ...headers});

void main() {
  group('探测', () {
    test('v1 服务器（未登录 401 字符串错误）', () async {
      final mode = await probeProtocol(server, httpClient: MockClient((r) async => json(401, {'error': 'unauthorized'})));
      expect(mode, ProtocolMode.v1);
    });
    test('v2 服务器（401 对象错误）', () async {
      final mode = await probeProtocol(server, httpClient: MockClient((r) async => json(401, {'error': {'code': 'app_revoked'}})));
      expect(mode, ProtocolMode.v2);
    });
    test('404 → v1', () async {
      expect(await probeProtocol(server, httpClient: MockClient((r) async => json(404, {'error': 'not_found'}))), ProtocolMode.v1);
    });
    test('不带令牌', () async {
      late http.BaseRequest seen;
      await probeProtocol(server, httpClient: MockClient((r) async {
        seen = r;
        return json(404, {});
      }));
      expect(seen.url.path, '/remote/app/overview');
      expect(seen.headers.containsKey('Authorization'), isFalse);
    });
  });

  group('V1Client', () {
    test('配对：带 Origin，取回 Cookie 与 CSRF；写请求带 Origin + Cookie + CSRF', () async {
      final seen = <http.BaseRequest>[];
      final mock = MockClient((r) async {
        seen.add(r);
        if (r.url.path == '/remote/pairing/redeem') {
          expect(jsonDecode(r.body), {'code': 'K7MQ4XRT2P'});
          return json(200, {'authenticated': true, 'csrf': 'csrf123'}, {'set-cookie': 'mh_remote=abcdef0123; Path=/remote; HttpOnly; SameSite=Strict'});
        }
        if (r.url.path == '/remote/commands') {
          return json(202, {'command': {'id': 'c1', 'clientRequestId': 'r1', 'type': 'send', 'status': 'queued', 'sessionId': 's'}});
        }
        return json(404, {'error': 'not_found'});
      });
      final client = await V1Client.pair(server, 'K7MQ4XRT2P', httpClient: mock);
      expect(seen.first.headers['Origin'], 'https://remote.example.com');
      final receipt = await client.sendCommand(const CommandRequest(clientRequestId: 'r1', type: 'send', sessionId: 's', generation: 'g', payload: {'text': 'hi'}));
      expect(receipt.status, ReceiptStatus.queued);
      final post = seen.last;
      expect(post.headers['Origin'], 'https://remote.example.com');
      expect(post.headers['Cookie'], 'mh_remote=abcdef0123');
      expect(post.headers['X-CSRF-Token'], 'csrf123');
    });

    test('快照新鲜度按服务器 Date 头计算', () async {
      final received = DateTime.utc(2026, 10, 24, 7, 0, 0);
      final mock = MockClient((r) async => json(200, {
            'capturedAt': received.toIso8601String(),
            'receivedAt': received.toIso8601String(),
            'device': {'online': true, 'lastSeen': received.toIso8601String()},
            'sessions': [
              {
                'id': 's1', 'title': 'T', 'engine': 'codex', 'status': 'idle', 'generation': 'g1',
                'messages': [
                  {'id': 'm1', 'role': 'agent', 'text': '**hi** there', 'approvals': [{'id': 'a', 'status': 'pending', 'decisions': ['allow_once'], 'nativeOptions': [], 'requiresDesktop': false}], 'interactionRequests': []},
                ],
              },
            ],
          }, {'date': 'Sat, 24 Oct 2026 07:00:05 GMT'}));
      final client = V1Client.withCredentials(server, const V1Credentials('mh_remote=ab', 'x'), httpClient: mock);
      final ws = await client.loadWorkspace();
      expect(ws.freshFor, const Duration(seconds: 10));
      expect(ws.device.online, isTrue);
      expect(ws.sessions.single.status, 'waiting');
      expect(ws.sessions.single.preview, 'hi there');
      expect(ws.attention.single.kind, 'approval');
    });

    test('v1 不支持新建任务', () async {
      final client = V1Client.withCredentials(server, const V1Credentials('mh_remote=ab', 'x'), httpClient: MockClient((r) async => json(500, {})));
      expect(client.supportsCreate, isFalse);
      expect(() => client.sendCommand(const CommandRequest(clientRequestId: 'r', type: 'createSession')), throwsA(isA<RemoteException>()));
    });
  });

  group('V2Client', () {
    final token = 'mha_${'b' * 43}';
    test('配对不带 Origin；之后带 Bearer', () async {
      final seen = <http.BaseRequest>[];
      final mock = MockClient((r) async {
        seen.add(r);
        if (r.url.path == '/remote/app/pair') return json(200, {'appToken': token, 'app': {'id': 'a_1'}, 'device': {'name': '工作电脑', 'online': true}});
        if (r.url.path == '/remote/app/meta') return json(200, {'projects': [{'id': 'p', 'label': 'P'}], 'engines': [], 'defaults': {}});
        return json(404, {'error': {'code': 'not_found'}});
      });
      final r = await V2Client.pair(server, 'K7MQ4XRT2P', httpClient: mock);
      expect(seen.first.headers.containsKey('Origin'), isFalse);
      expect(jsonDecode((seen.first as http.Request).body)['platform'], 'android');
      final meta = await r.client.loadMeta();
      expect(meta!.projects.single.label, 'P');
      expect(seen.last.headers['Authorization'], 'Bearer $token');
    });
    test('拒绝格式不对的令牌', () async {
      final mock = MockClient((r) async => json(200, {'appToken': 'nope'}));
      expect(() => V2Client.pair(server, 'K7MQ4XRT2P', httpClient: mock), throwsA(isA<RemoteException>()));
    });
    test('401 app_revoked 标记为 authLost', () async {
      final c = V2Client(server, token, httpClient: MockClient((r) async => json(401, {'error': {'code': 'app_revoked'}})));
      try {
        await c.loadWorkspace();
        fail('应当抛出');
      } on RemoteException catch (e) {
        expect(e.code, 'app_revoked');
        expect(e.authLost, isTrue);
      }
    });
    test('网络错误是 ambiguous，不重试', () async {
      var calls = 0;
      final c = V2Client(server, token, httpClient: MockClient((r) async {
        calls++;
        throw http.ClientException('reset');
      }));
      try {
        await c.sendCommand(const CommandRequest(clientRequestId: 'r', type: 'stop', sessionId: 's', generation: 'g'));
        fail('应当抛出');
      } on RemoteException catch (e) {
        expect(e.network, isTrue);
        expect(e.ambiguous, isTrue);
      }
      expect(calls, 1);
    });
  });

  group('指令控制器', () {
    late FakeClient client;
    late ProviderContainer container;
    setUp(() async {
      client = FakeClient();
      container = containerFor(client);
      // 等连接恢复完成。
      container.read(connectionProvider);
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(container.read(connectionProvider).phase, ConnPhase.connected);
      // 等首页读完（电脑在线），写操作才被允许。
      container.read(workspaceProvider);
      for (var i = 0; i < 10 && container.read(workspaceProvider).data == null; i++) {
        await Future<void>.delayed(Duration.zero);
      }
      expect(container.read(writableProvider), isTrue);
    });
    tearDown(() => container.dispose());

    CommandRequest req(String id) => CommandRequest(clientRequestId: id, type: 'send', sessionId: 's_auth', generation: 'gen_auth_1', payload: const {'text': 'hi'});

    test('clientRequestId 是 UUID v4', () {
      final id = container.read(commandProvider.notifier).newRequestId();
      expect(RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$').hasMatch(id), isTrue);
    });

    test('网络失败：记为结果未知，只发一次，不自动重发', () async {
      var calls = 0;
      client.onCommand = (r) async {
        calls++;
        throw const RemoteException('network:reset', network: true);
      };
      final ctl = container.read(commandProvider.notifier);
      final outcome = await ctl.submit('send', req('r1'));
      expect(outcome.unknown, isTrue);
      expect(outcome.error, unknownResultMessage);
      expect(calls, 1);
      final st = container.read(commandProvider);
      expect(st.receipts.single.status, ReceiptStatus.unknown);
      expect(st.receipts.single.localOnly, isTrue);
      expect(st.submitting, isEmpty);
      // 回执刷新不会对本地未知回执发起任何请求，更不会重发。
      await ctl.refreshReceipts();
      expect(calls, 1);
      expect(client.sent.length, 1);
    });

    test('非 RemoteException 的异常（响应格式错误）也记为结果未知，按键不会卡住', () async {
      client.onCommand = (r) async => throw const FormatException('bad body');
      final outcome = await container.read(commandProvider.notifier).submit('send', req('r7'));
      expect(outcome.unknown, isTrue);
      expect(container.read(commandProvider).submitting, isEmpty);
    });

    test('离线时 submit 本身就拒绝，不发请求', () async {
      client.workspace = fixtureWorkspace(ProtocolMode.v2, online: false);
      await container.read(workspaceProvider.notifier).refresh();
      final outcome = await container.read(commandProvider.notifier).submit('send', req('r8'));
      expect(outcome.error, isNotNull);
      expect(client.sent, isEmpty);
    });

    test('502 网关错误同样视为结果未知', () async {
      client.onCommand = (r) async => throw const RemoteException('http_502', status: 502);
      final outcome = await container.read(commandProvider.notifier).submit('send', req('r2'));
      expect(outcome.unknown, isTrue);
    });

    test('明确拒绝（409）显示原因，不生成回执', () async {
      client.onCommand = (r) async => throw const RemoteException('stale_generation', status: 409);
      final outcome = await container.read(commandProvider.notifier).submit('send', req('r3'));
      expect(outcome.unknown, isFalse);
      expect(outcome.error, commandErrors['stale_generation']);
      expect(container.read(commandProvider).receipts, isEmpty);
    });

    test('同一按键在回执结束前不能再次提交', () async {
      final ctl = container.read(commandProvider.notifier);
      final first = await ctl.submit('send', req('r4'));
      expect(first.receipt!.status, ReceiptStatus.queued);
      expect(container.read(commandProvider).submitting, contains('send'));
      final second = await ctl.submit('send', req('r5'));
      expect(second.error, isNotNull);
      expect(client.sent.length, 1);
      // 回执进入终态后按键释放。
      client.receipts['cmd_1'] = CommandReceipt(id: 'cmd_1', clientRequestId: 'r4', type: 'send', status: ReceiptStatus.succeeded, sessionId: 's_auth');
      await ctl.refreshReceipts();
      expect(container.read(commandProvider).receipts.single.status, ReceiptStatus.succeeded);
      expect(container.read(commandProvider).submitting, isEmpty);
    });

    test('回执 404 视为结果未知', () async {
      final ctl = container.read(commandProvider.notifier);
      await ctl.submit('stop', CommandRequest(clientRequestId: 'r6', type: 'stop', sessionId: 's_auth', generation: 'g'));
      client.receipts.clear();
      await ctl.refreshReceipts();
      expect(container.read(commandProvider).receipts.single.status, ReceiptStatus.unknown);
    });
  });

  group('令牌与服务器绑定', () {
    Future<ProviderContainer> boot(Map<String, String> secure, String server) async {
      final client = FakeClient();
      final c = ProviderContainer(overrides: [
        prefsStoreProvider.overrideWithValue(MemoryStore({StoreKeys.server: server, StoreKeys.mode: 'v2'})),
        secureStoreProvider.overrideWithValue(MemoryStore(secure)),
        gatewayProvider.overrideWithValue(FakeGateway(client)),
        clockProvider.overrideWithValue(() => fixtureNow),
        allowInsecureLocalProvider.overrideWithValue(false),
      ]);
      c.read(connectionProvider);
      for (var i = 0; i < 5; i++) {
        await Future<void>.delayed(Duration.zero);
      }
      return c;
    }

    test('令牌属于当前服务器时恢复连接', () async {
      final c = await boot({StoreKeys.appToken: storedToken('https://a.example.com')}, 'https://a.example.com');
      addTearDown(c.dispose);
      expect(c.read(connectionProvider).phase, ConnPhase.connected);
    });
    test('令牌属于别的服务器时不发送，要求重新配对', () async {
      final c = await boot({StoreKeys.appToken: storedToken('https://a.example.com')}, 'https://b.example.com');
      addTearDown(c.dispose);
      expect(c.read(connectionProvider).phase, ConnPhase.needCode);
    });
    test('旧格式（裸令牌）不恢复', () async {
      final c = await boot({StoreKeys.appToken: 'mha_${'A' * 43}'}, 'https://a.example.com');
      addTearDown(c.dispose);
      expect(c.read(connectionProvider).phase, ConnPhase.needCode);
    });
    test('换服务器地址时清掉旧令牌', () async {
      final secure = MemoryStore({StoreKeys.appToken: storedToken('https://a.example.com')});
      final c = ProviderContainer(overrides: [
        prefsStoreProvider.overrideWithValue(MemoryStore({StoreKeys.server: 'https://a.example.com', StoreKeys.mode: 'v1'})),
        secureStoreProvider.overrideWithValue(secure),
        gatewayProvider.overrideWithValue(FakeGateway(FakeClient(mode: ProtocolMode.v1))),
        allowInsecureLocalProvider.overrideWithValue(false),
      ]);
      addTearDown(c.dispose);
      c.read(connectionProvider);
      await Future<void>.delayed(Duration.zero);
      await c.read(connectionProvider.notifier).submitServer('b.example.com');
      expect(secure.values.containsKey(StoreKeys.appToken), isFalse);
    });

    test('扫码局域网配对：传递并按 origin 持久化证书指纹，切换端点绝不串用令牌', () async {
      final fp = List.filled(32, 'CD').join(':');
      final secure = MemoryStore();
      final prefs = MemoryStore();
      final gw = FakeGateway(FakeClient());
      final c = ProviderContainer(overrides: [
        prefsStoreProvider.overrideWithValue(prefs),
        secureStoreProvider.overrideWithValue(secure),
        gatewayProvider.overrideWithValue(gw),
        allowInsecureLocalProvider.overrideWithValue(false),
      ]);
      addTearDown(c.dispose);
      c.read(connectionProvider);
      await Future<void>.delayed(Duration.zero);
      final ok = await c.read(connectionProvider.notifier).submitQr(
        '{"v":2,"url":"https://192.168.1.50:8791","code":"K7MQ4XRT2P","fingerprint256":"$fp"}',
      );
      expect(ok, isTrue);
      expect(gw.pairedFingerprints.single, fp);
      expect(c.read(connectionProvider).fingerprint256, fp);
      expect(c.read(connectionProvider).phase, ConnPhase.connected);
      // 模拟重启恢复同一 LAN 地址：带出持久化指纹
      final c2 = ProviderContainer(overrides: [
        prefsStoreProvider.overrideWithValue(prefs),
        secureStoreProvider.overrideWithValue(secure),
        gatewayProvider.overrideWithValue(gw),
        allowInsecureLocalProvider.overrideWithValue(false),
      ]);
      addTearDown(c2.dispose);
      c2.read(connectionProvider);
      for (var i = 0; i < 6; i++) {
        await Future<void>.delayed(Duration.zero);
      }
      expect(c2.read(connectionProvider).phase, ConnPhase.connected);
      expect(gw.restoredFingerprints.last, fp);
    });

    test('已连接态扫码切换：成功时原子切换到新端点并持久化指纹，失败时保留原连接', () async {
      final fp1 = List.filled(32, 'AA').join(':');
      final fp2 = List.filled(32, 'BB').join(':');
      final secure = MemoryStore();
      final prefs = MemoryStore();
      final gw = FakeGateway(FakeClient());
      final c = ProviderContainer(overrides: [
        prefsStoreProvider.overrideWithValue(prefs),
        secureStoreProvider.overrideWithValue(secure),
        gatewayProvider.overrideWithValue(gw),
        allowInsecureLocalProvider.overrideWithValue(false),
      ]);
      addTearDown(c.dispose);
      c.read(connectionProvider);
      await Future<void>.delayed(Duration.zero);
      expect(
        await c.read(connectionProvider.notifier).submitQr(
          '{"v":2,"url":"https://192.168.1.10:8791","code":"K7MQ4XRT2P","fingerprint256":"$fp1"}',
        ),
        isTrue,
      );
      // 扫码内容无效：返回中文报错，不破坏当前连接
      final badErr = await c.read(connectionProvider.notifier).switchByQr('not-a-qr');
      expect(badErr, isNotNull);
      expect(c.read(connectionProvider).phase, ConnPhase.connected);
      expect(c.read(connectionProvider).server.toString(), 'https://192.168.1.10:8791');
      expect(c.read(connectionProvider).fingerprint256, fp1);

      // 扫到新电脑局域网二维码：成功原子切换
      final okErr = await c.read(connectionProvider.notifier).switchByQr(
        '{"v":2,"url":"https://192.168.1.20:8791","code":"W3NP8YKV4M","fingerprint256":"$fp2"}',
      );
      expect(okErr, isNull);
      expect(c.read(connectionProvider).phase, ConnPhase.connected);
      expect(c.read(connectionProvider).server.toString(), 'https://192.168.1.20:8791');
      expect(c.read(connectionProvider).fingerprint256, fp2);
    });

    test('V2Client.loadWorkbench：404 降级为不可用，200 正常解析', () async {
      final token = 'mha_${'c' * 43}';
      final c404 = V2Client(server, token, httpClient: MockClient((r) async => json(404, {'error': {'code': 'not_found'}})));
      expect((await c404.loadWorkbench())!.available, isFalse);

      final c200 = V2Client(
        server,
        token,
        httpClient: MockClient((r) async => json(200, {
              'available': true,
              'capturedAt': '2026-10-24T07:30:00Z',
              'memory': {'pendingCount': 4, 'approvedCount': 12},
            })),
      );
      final wb = await c200.loadWorkbench();
      expect(wb!.available, isTrue);
      expect(wb.memory!.pendingCount, 4);
    });
  });

  group('“说不清”的失败', () {
    test('分类', () {
      expect(const RemoteException('x', network: true).ambiguous, isTrue);
      expect(const RemoteException('http_524', status: 524, fromServer: false).ambiguous, isTrue);
      expect(const RemoteException('http_408', status: 408, fromServer: false).ambiguous, isTrue);
      expect(const RemoteException('internal_error', status: 500).ambiguous, isTrue);
      expect(const RemoteException('ledger_full', status: 507).ambiguous, isFalse);
      expect(const RemoteException('stale_generation', status: 409).ambiguous, isFalse);
      expect(const RemoteException('http_401', status: 401, fromServer: false).authLost, isFalse);
    });
    test('2xx 但响应体不是 JSON：V2Client 抛出说不清的异常', () async {
      final c = V2Client(server, 'mha_${'b' * 43}', httpClient: MockClient((r) async => http.Response('<html>ok</html>', 202)));
      await expectLater(
        c.sendCommand(const CommandRequest(clientRequestId: 'r', type: 'stop', sessionId: 's', generation: 'g')),
        throwsA(isA<RemoteException>().having((e) => e.ambiguous, 'ambiguous', isTrue)),
      );
    });
    test('代理返回 HTML 的 502：说不清', () async {
      final c = V2Client(server, 'mha_${'b' * 43}', httpClient: MockClient((r) async => http.Response('<html>Bad gateway</html>', 502)));
      await expectLater(
        c.sendCommand(const CommandRequest(clientRequestId: 'r', type: 'stop', sessionId: 's', generation: 'g')),
        throwsA(isA<RemoteException>().having((e) => e.ambiguous, 'ambiguous', isTrue)),
      );
    });
  });

  test('fixtures 合法', () {
    expect(fixtureSummaries().length, 7);
    expect(fixtureSessions()['s_auth']!.messages.last.execution, isNotNull);
  });
}
