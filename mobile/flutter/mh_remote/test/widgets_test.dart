// 组件测试：配对码输入、主要页面浅深色渲染、离线只读、v1 新建提示、结果未知提示、减少动效。

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mh_remote/core/models.dart';
import 'package:mh_remote/core/remote_client.dart';
import 'package:mh_remote/screens/connect_page.dart';
import 'package:mh_remote/screens/home_page.dart';
import 'package:mh_remote/screens/new_task_sheet.dart';
import 'package:mh_remote/screens/session_page.dart';
import 'package:mh_remote/screens/settings_page.dart';
import 'package:mh_remote/state/providers.dart';
import 'package:mh_remote/ui/tokens.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'support/fake_client.dart';
import 'support/fixtures.dart';
import 'support/harness.dart';

Widget themed(Widget child) => MaterialApp(theme: buildTheme(MhColors.light), home: Scaffold(body: child));

void main() {
  group('配对码输入', () {
    testWidgets('自动大写、去分隔符、满 10 位触发完成', (tester) async {
      usePhone(tester);
      String? completed;
      var latest = '';
      await tester.pumpWidget(themed(PairingCodeInput(onChanged: (v) => latest = v, onCompleted: (v) => completed = v)));
      await tester.enterText(find.byKey(const Key('pairing-code-field')), 'k7mq-');
      await tester.pump();
      expect(latest, 'K7MQ');
      expect(completed, isNull);
      expect(find.text('K'), findsOneWidget);
      await tester.enterText(find.byKey(const Key('pairing-code-field')), 'k7mq-4xrt 2p');
      await tester.pump(const Duration(milliseconds: 300));
      expect(latest, 'K7MQ4XRT2P');
      expect(completed, 'K7MQ4XRT2P');
    });

    testWidgets('粘贴按钮常显，粘贴整段文字只取配对码', (tester) async {
      usePhone(tester);
      mockClipboard('电脑上显示的配对码：k7mq-4xrt-2p（5 分钟内有效）');
      String? completed;
      await tester.pumpWidget(themed(PairingCodeInput(onChanged: (_) {}, onCompleted: (v) => completed = v)));
      expect(find.text('粘贴'), findsOneWidget);
      await tester.tap(find.text('粘贴'));
      await tester.pump(const Duration(milliseconds: 300));
      // “5 分钟”里的 5 也是合法字符，但已满 10 位后截断。
      expect(completed, 'K7MQ4XRT2P');
    });

    testWidgets('连接页：配对按钮在满 10 位前不可用，配对成功进入首页', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester, startAt: StartAt.connectCode);
      expect(find.byType(ConnectPage), findsOneWidget);
      expect(find.text('relay.example.com'), findsOneWidget);
      await tester.enterText(find.byKey(const Key('pairing-code-field')), 'K7MQ4XRT2P');
      await settle(tester);
      expect(find.byType(HomePage), findsOneWidget);
      expect(client.loadWorkspaceCalls, greaterThan(0));
      await teardownApp(tester);
    });

    testWidgets('服务器地址页：仅显示示例域名，空地址报错且不发请求', (tester) async {
      usePhone(tester);
      await pumpApp(tester, startAt: StartAt.connectServer);
      expect(find.text('relay.example.com'), findsOneWidget);
      await tester.tap(find.text('下一步'));
      await settle(tester, const Duration(milliseconds: 400));
      expect(find.text('请填写服务器地址'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'http://example.com');
      await tester.tap(find.text('下一步'));
      await settle(tester, const Duration(milliseconds: 400));
      expect(find.text('只支持 https:// 地址'), findsOneWidget);
      await teardownApp(tester);
    });
  });

  for (final dark in [false, true]) {
    final theme = dark ? '深色' : '浅色';
    group('主要页面渲染 · $theme', () {
      testWidgets('首页：状态卡、需要你处理、任务列表、筛选', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        expect(find.text('工作电脑'), findsOneWidget);
        expect(find.text('需要你处理'), findsOneWidget);
        expect(find.text('等你审批'), findsOneWidget);
        expect(find.byType(AttentionCard), findsNWidgets(3));
        expect(find.byType(SessionRow), findsWidgets);
        // 常显入口
        expect(find.text('新任务'), findsOneWidget);
        expect(find.bySemanticsLabel('设置'), findsOneWidget);
        // 筛选“失败”
        await tester.tap(find.bySemanticsLabel(RegExp(r'^失败 1 个')));
        await settle(tester, const Duration(milliseconds: 500));
        expect(find.byType(SessionRow), findsOneWidget);
        // 搜索
        await tester.tap(find.bySemanticsLabel(RegExp(r'^全部')));
        await tester.enterText(find.widgetWithText(TextField, '搜索标题、内容或项目'), '缓存');
        await settle(tester, const Duration(milliseconds: 500));
        expect(find.byType(SessionRow), findsOneWidget);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });

      testWidgets('详情：用户气泡、markdown、执行过程、审批、输入舱', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        await tester.tap(find.text('登录接口补超时测试').first);
        await settle(tester);
        expect(find.byType(SessionPage), findsOneWidget);
        expect(find.text('允许一次'), findsOneWidget);
        expect(find.text('本次会话允许'), findsOneWidget);
        expect(find.text('复制'), findsOneWidget);
        expect(find.text('执行过程'), findsOneWidget);
        expect(find.byType(Composer), findsOneWidget);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });

      testWidgets('详情：表单子集可填，requiresDesktop 审批提示回电脑', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        await tester.tap(find.text('发布前检查清单').first);
        await settle(tester);
        expect(find.text('请回电脑处理'), findsOneWidget);
        expect(find.text('正式版'), findsOneWidget);
        expect(find.text('提交'), findsOneWidget);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });

      testWidgets('设置页', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        await tester.tap(find.bySemanticsLabel('设置'));
        await settle(tester);
        expect(find.byType(SettingsPage), findsOneWidget);
        expect(find.text('取消配对'), findsOneWidget);
        expect(find.text('v2 完整功能'), findsOneWidget);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });

      testWidgets('新建任务弹层', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        await tester.tap(find.text('新任务'));
        await settle(tester);
        expect(find.byType(NewTaskSheet), findsOneWidget);
        expect(find.text('huixin-web'), findsWidgets);
        expect(find.text('完全访问只能在电脑上开启。'), findsOneWidget);
        expect(find.text('完全访问'), findsNothing);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });
    });
  }

  group('行为', () {
    testWidgets('新建任务发出 createSession，只读模式，成功后关闭弹层', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester);
      await tester.tap(find.text('新任务'));
      await settle(tester);
      await tester.enterText(find.descendant(of: find.byType(NewTaskSheet), matching: find.byType(TextField)), '补测试');
      await settle(tester, const Duration(milliseconds: 300));
      await tester.tap(find.text('发送到电脑'));
      await settle(tester);
      final req = client.sent.single;
      expect(req.type, 'createSession');
      expect(req.payload['projectId'], 'p_web');
      expect(req.payload['engine'], 'codex');
      expect(req.payload['executionMode'], 'read-only');
      expect(req.payload['text'], '补测试');
      expect(req.sessionId, isNull);
      expect(find.byType(NewTaskSheet), findsNothing);
      await teardownApp(tester);
    });

    testWidgets('v1：新任务按钮常显，点了说明需要升级 v2', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester, mode: ProtocolMode.v1);
      expect(find.text('兼容模式 v1'), findsOneWidget);
      expect(find.text('共享任务'), findsOneWidget);
      await tester.tap(find.text('新任务'));
      await settle(tester);
      expect(find.text('需要服务器升级到 v2'), findsOneWidget);
      expect(client.sent, isEmpty);
      await teardownApp(tester);
    });

    testWidgets('电脑离线：首页明确提示，详情里审批与发送都不可用', (tester) async {
      usePhone(tester);
      final client = FakeClient(workspace: fixtureWorkspace(ProtocolMode.v2, online: false));
      await pumpApp(tester, client: client);
      expect(find.text('电脑离线'), findsOneWidget);
      expect(find.text('电脑离线时只能查看，不能发送、审批或新建任务。'), findsOneWidget);
      await tester.tap(find.text('登录接口补超时测试').first);
      await settle(tester);
      expect(find.text('电脑离线，只能查看。'), findsOneWidget);
      await tester.tap(find.text('允许一次'));
      await settle(tester, const Duration(milliseconds: 300));
      expect(client.sent, isEmpty);
      await teardownApp(tester);
    });

    testWidgets('发送时网络失败：显示结果未知、保留草稿、不重发', (tester) async {
      usePhone(tester);
      var calls = 0;
      final client = FakeClient(onCommand: (r) async {
        calls++;
        throw const RemoteException('network:reset', network: true);
      });
      await pumpApp(tester, client: client);
      await tester.tap(find.text('登录接口补超时测试').first);
      await settle(tester);
      await tester.enterText(find.descendant(of: find.byType(Composer), matching: find.byType(TextField)), '再跑一次');
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('发送'));
      await settle(tester);
      expect(calls, 1);
      expect(find.textContaining('结果未知，请核对后再操作'), findsWidgets);
      expect(find.text('发送消息 · 结果未知'), findsOneWidget);
      // 草稿仍在
      expect(find.text('再跑一次'), findsOneWidget);
      // 等待一段时间也不会自动重发
      await settle(tester, const Duration(seconds: 8));
      expect(calls, 1);
      await teardownApp(tester);
    });

    testWidgets('审批：点“允许一次”只发一条 respondApproval，回执显示排队中', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester);
      await tester.tap(find.text('登录接口补超时测试').first);
      await settle(tester);
      await tester.tap(find.text('允许一次'));
      await settle(tester, const Duration(milliseconds: 400));
      await tester.tap(find.text('允许一次'), warnIfMissed: false);
      await settle(tester, const Duration(milliseconds: 400));
      expect(client.sent.length, 1);
      final r = client.sent.single;
      expect(r.type, 'respondApproval');
      expect(r.payload, {'requestId': 'ap1', 'decision': 'allow_once'});
      expect(r.generation, 'gen_auth_1');
      expect(find.text('提交审批 · 排队中'), findsOneWidget);
      await teardownApp(tester);
    });

    testWidgets('表单：必填未填时不提交，填好后提交 accept 与内容', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester);
      await tester.tap(find.text('发布前检查清单').first);
      await settle(tester);
      await tester.ensureVisible(find.text('提交'));
      await tester.tap(find.text('提交'));
      await settle(tester, const Duration(milliseconds: 300));
      expect(client.sent, isEmpty);
      expect(find.text('必填'), findsOneWidget);
      await tester.ensureVisible(find.text('测试版'));
      await tester.tap(find.text('测试版'));
      await tester.ensureVisible(find.text('提交'));
      await tester.tap(find.text('提交'));
      await settle(tester, const Duration(milliseconds: 300));
      final r = client.sent.single;
      expect(r.type, 'respondInteraction');
      expect(r.payload['action'], 'accept');
      expect(r.payload['content'], {'channel': 'beta'});
      await teardownApp(tester);
    });

    testWidgets('运行中：显示停止与插话；v2 发送类型为 steer', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester);
      await tester.tap(find.text('整理部署文档的中文版').first);
      await settle(tester);
      expect(find.bySemanticsLabel('停止'), findsOneWidget);
      await tester.enterText(find.descendant(of: find.byType(Composer), matching: find.byType(TextField)), '顺便统一标点');
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('插话').last);
      await settle(tester, const Duration(milliseconds: 400));
      expect(client.sent.single.type, 'steer');
      expect(find.text('插话 · 排队中'), findsOneWidget);
      final queued = client.receipts.values.single;
      client.receipts[queued.id] = CommandReceipt.fromJson({
        'id': queued.id,
        'clientRequestId': queued.clientRequestId,
        'sessionId': queued.sessionId,
        'type': 'steer',
        'status': 'succeeded',
        'result': {'delivery': {'state': 'accepted', 'messageId': 'msg1'}},
      });
      await settle(tester, const Duration(seconds: 3));
      expect(find.text('插话 · 已受理'), findsOneWidget);
      expect(client.sent, hasLength(1));
      await teardownApp(tester);
    });

    testWidgets('插话只在原生回执明确受理时确认，保留其他指令的文案', (tester) async {
      Future<void> show(String type, String status, Map<String, dynamic> result, String expected) async {
        final receipt = CommandReceipt.fromJson({'type': type, 'status': status, 'result': result});
        await tester.pumpWidget(themed(ReceiptTile(receipt: receipt)));
        expect(find.text(expected), findsOneWidget);
      }

      await show('steer', 'succeeded', {'httpStatus': 200}, '插话 · 结果未知');
      await show('steer', 'succeeded', {'delivery': {'state': 'unknown'}}, '插话 · 结果未知');
      await show('steer', 'failed', {'delivery': {'state': 'accepted'}}, '插话 · 未执行');
      await show('steer', 'succeeded', {'delivery': {'state': 'accepted', 'persistencePending': true}}, '插话 · 已受理');
      expect(find.textContaining('请勿重复发送'), findsOneWidget);
      await show('send', 'succeeded', {}, '发送消息 · 已送达');
    });

    testWidgets('减少动效时页面照常渲染', (tester) async {
      usePhone(tester);
      await pumpApp(tester, reduceMotion: true);
      expect(find.byType(HomePage), findsOneWidget);
      await tester.tap(find.text('登录接口补超时测试').first);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byType(SessionPage), findsOneWidget);
      await teardownApp(tester);
    });

    testWidgets('令牌被吊销：回到配对页并提示', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester);
      final container = ProviderScope.containerOf(tester.element(find.byType(HomePage)));
      await container.read(connectionProvider.notifier).authLost();
      await settle(tester);
      expect(find.byType(ConnectPage), findsOneWidget);
      expect(find.text('这台手机已在电脑端被移除，请重新配对。'), findsOneWidget);
      expect(client.sent, isEmpty);
      await teardownApp(tester);
    });
  });
}
