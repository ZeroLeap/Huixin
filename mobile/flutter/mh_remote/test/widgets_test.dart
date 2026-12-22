// 组件测试：配对码、四栏主壳、单一智能体左右级联选框、自然对话流、离线态、插话回执、审批与表单、减少动效。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mh_remote/core/models.dart';
import 'package:mh_remote/core/remote_client.dart';
import 'package:mh_remote/screens/connect_page.dart';
import 'package:mh_remote/screens/home_page.dart';
import 'package:mh_remote/screens/session_page.dart';
import 'package:mh_remote/screens/settings_page.dart';
import 'package:mh_remote/state/providers.dart';
import 'package:mh_remote/ui/tokens.dart';

import 'support/fake_client.dart';
import 'support/fixtures.dart';
import 'support/harness.dart';

Widget themed(Widget child) => MaterialApp(theme: buildTheme(MhColors.light), home: Scaffold(body: child));

Future<void> openSessionsTab(WidgetTester tester) async {
  await tester.tap(find.byKey(const Key('tab-1')));
  await settle(tester, const Duration(milliseconds: 500));
}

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
      expect(completed, 'K7MQ4XRT2P');
    });

    testWidgets('连接页：配对成功进入四栏首页', (tester) async {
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

    testWidgets('服务器地址页：空地址与 http 非本地地址报错且不发请求；支持扫码数据粘贴', (tester) async {
      usePhone(tester);
      await pumpApp(tester, startAt: StartAt.connectServer);
      expect(find.byKey(const Key('scan-qr-btn')), findsOneWidget);
      expect(find.byKey(const Key('paste-qr-btn')), findsOneWidget);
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
    group('四栏主界面与对话页 · $theme', () {
      testWidgets('新对话页：轻量进行中卡、极简单一智能体输入栏、无只读字样', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        expect(find.text('彗心'), findsOneWidget);
        expect(find.text('想交给智能体处理什么？'), findsOneWidget);
        expect(find.byKey(const Key('compose-agent-trigger')), findsOneWidget);
        expect(find.text('请求批准'), findsOneWidget);
        expect(find.text('只读'), findsNothing);
        expect(find.text('处理'), findsWidgets);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });

      testWidgets('点击单一智能体按钮 → 弹出左智能体 + 右级联模型与折叠思考强度选框', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        await tester.tap(find.byKey(const Key('compose-agent-trigger')));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.byKey(const Key('cascade-agents')), findsOneWidget);
        expect(find.text('GPT-5.5'), findsOneWidget);
        // 切换左侧智能体为 Antigravity，右侧联动切换为 Antigravity 模型列表
        await tester.tap(find.byKey(const Key('cas-ag-antigravity')));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.text('Gemini Carbon'), findsOneWidget);
        // 展开行内折叠思考强度并点选「极高」
        await tester.tap(find.byKey(const Key('cas-ef-toggle-gemini-carbon')));
        await settle(tester, const Duration(milliseconds: 400));
        await tester.tap(find.byKey(const Key('cas-ef-gemini-carbon-max')));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.byKey(const Key('cascade-agents')), findsNothing);
        expect(find.descendant(of: find.byKey(const Key('compose-agent-trigger')), matching: find.text('Antigravity')), findsOneWidget);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });

      testWidgets('会话 Tab：项目分组、筛选与搜索', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        await openSessionsTab(tester);
        expect(find.byType(SessionRow), findsWidgets);
        // 筛选「失败」
        await tester.tap(find.bySemanticsLabel(RegExp(r'^失败 1 个')));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.byType(SessionRow), findsOneWidget);
        // 搜索
        await tester.tap(find.bySemanticsLabel(RegExp(r'^全部')));
        await tester.enterText(find.widgetWithText(TextField, '搜索标题、内容或项目'), '缓存');
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.byType(SessionRow), findsOneWidget);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });

      testWidgets('团队 Tab（v2.1 空间与成员模型切换）与工作台 Tab（v2.2 只读摘要）正常渲染', (tester) async {
        usePhone(tester);
        final client = await pumpApp(tester, dark: dark);
        await tester.tap(find.byKey(const Key('tab-2')));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.text('全栈攻坚小组'), findsOneWidget);
        expect(find.text('移动端双端联调攻坚'), findsOneWidget);
        await tester.tap(find.text('成员 3'));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.textContaining('前端统筹兜底'), findsOneWidget);
        expect(find.textContaining('后端排障审查'), findsOneWidget);
        // 点击成员卡打开单引擎模型选框并提交 setMemberModel
        await tester.tap(find.byKey(const Key('space-member-m_back002')));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.byKey(const Key('member-model-picker')), findsOneWidget);
        await tester.tap(find.text('GPT-5.5 mini'));
        await settle(tester, const Duration(milliseconds: 400));
        expect(client.sent.any((r) => r.type == 'setMemberModel' && r.payload['memberId'] == 'm_back002' && r.payload['model'] == 'gpt-5.5-mini'), isTrue);

        await tester.tap(find.byKey(const Key('tab-3')));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.text('工作电脑'), findsOneWidget);
        expect(find.text('v2 完整功能'), findsOneWidget);
        expect(find.byKey(const Key('workbench-sections')), findsOneWidget);
        expect(find.text('账号额度（只读缓存）'), findsOneWidget);
        expect(find.textContaining('待审核 3'), findsOneWidget);
        await tester.tap(find.bySemanticsLabel('设置'));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.byType(SettingsPage), findsOneWidget);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });

      testWidgets('团队群聊详情页：顶部成员模型条可按会话切换成员模型', (tester) async {
        usePhone(tester);
        final client = await pumpApp(tester, dark: dark);
        await tester.tap(find.byKey(const Key('tab-2')));
        await settle(tester, const Duration(milliseconds: 400));
        await tester.tap(find.text('移动端双端联调攻坚').first);
        await settle(tester);
        expect(find.byKey(const Key('member-card-m_front01')), findsOneWidget);
        await tester.tap(find.byKey(const Key('member-card-m_front01')));
        await settle(tester, const Duration(milliseconds: 400));
        expect(find.byKey(const Key('member-model-picker')), findsOneWidget);
        await tester.tap(find.text('Gemini Neon'));
        await settle(tester, const Duration(milliseconds: 400));
        final cmd = client.sent.single;
        expect(cmd.type, 'setMemberModel');
        expect(cmd.payload['spaceId'], 'sp_fullstack');
        expect(cmd.payload['spaceRevision'], 3);
        expect(cmd.payload['expectedRev'], 14);
        expect(cmd.payload['memberId'], 'm_front01');
        expect(cmd.payload['model'], 'gemini-neon');
        await teardownApp(tester);
      });

      testWidgets('详情页：自然对话、执行过程、原生审批、真实等待时长、上下文用量与单一智能体输入舱', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        await openSessionsTab(tester);
        await tester.tap(find.text('登录接口补超时测试').first);
        await settle(tester);
        expect(find.byType(SessionPage), findsOneWidget);
        expect(find.text('允许一次'), findsOneWidget);
        expect(find.text('本次会话允许'), findsOneWidget);
        expect(find.textContaining('已等待 3 分 10 秒'), findsOneWidget);
        expect(find.textContaining('上下文 42.0K / 200K（21%）'), findsOneWidget);
        expect(find.text('复制'), findsOneWidget);
        expect(find.text('执行过程'), findsOneWidget);
        expect(find.byType(Composer), findsOneWidget);
        expect(find.byKey(const Key('chat-agent-trigger')), findsOneWidget);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });

      testWidgets('详情页：运行中真实耗时、估算未核实上下文、中断工具清晰标记已中断', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        await openSessionsTab(tester);
        await tester.tap(find.text('整理部署文档的中文版').first);
        await settle(tester);
        expect(find.textContaining('已运行 6 分 18 秒'), findsOneWidget);
        expect(find.textContaining('估算'), findsOneWidget);
        expect(find.textContaining('容量未核实'), findsOneWidget);
        expect(find.text('已中断'), findsOneWidget);
        await teardownApp(tester);
      });

      testWidgets('详情页：MCP 表单可填，requiresDesktop 审批提示回电脑', (tester) async {
        usePhone(tester);
        await pumpApp(tester, dark: dark);
        await openSessionsTab(tester);
        await tester.tap(find.text('发布前检查清单').first);
        await settle(tester);
        expect(find.text('请回电脑处理'), findsOneWidget);
        expect(find.text('正式版'), findsOneWidget);
        expect(find.text('提交'), findsOneWidget);
        expect(tester.takeException(), isNull);
        await teardownApp(tester);
      });
    });
  }

  group('核心协议与安全行为', () {
    testWidgets('新对话 Tab 发出 createSession，默认 project（请求批准），无只读', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester);
      await tester.enterText(find.byKey(const Key('compose-input')), '补测试');
      await settle(tester, const Duration(milliseconds: 300));
      await tester.tap(find.byKey(const Key('compose-send-btn')));
      await settle(tester);
      final req = client.sent.single;
      expect(req.type, 'createSession');
      expect(req.payload['projectId'], 'p_web');
      expect(req.payload['engine'], 'codex');
      expect(req.payload['executionMode'], 'project');
      expect(req.payload['text'], '补测试');
      expect(req.sessionId, isNull);
      await teardownApp(tester);
    });

    testWidgets('v1 兼容模式：点击新对话智能体或发送按钮提示需升级 v2', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester, mode: ProtocolMode.v1);
      await tester.tap(find.byKey(const Key('compose-agent-trigger')));
      await settle(tester);
      expect(find.text('需要服务器升级到 v2'), findsOneWidget);
      expect(client.sent, isEmpty);
      await teardownApp(tester);
    });

    testWidgets('电脑离线：首页明确提示，详情里审批与发送均不可用', (tester) async {
      usePhone(tester);
      final client = FakeClient(workspace: fixtureWorkspace(ProtocolMode.v2, online: false));
      await pumpApp(tester, client: client);
      expect(find.text('电脑离线'), findsOneWidget);
      expect(find.text('电脑离线时只能查看，不能发送、审批或新建任务。'), findsOneWidget);
      await openSessionsTab(tester);
      await tester.tap(find.text('登录接口补超时测试').first);
      await settle(tester);
      expect(find.text('电脑离线，当前仅可浏览历史。'), findsOneWidget);
      await tester.tap(find.text('允许一次'));
      await settle(tester, const Duration(milliseconds: 300));
      expect(client.sent, isEmpty);
      await teardownApp(tester);
    });

    testWidgets('发送时网络失败：显示结果未知、保留草稿、绝不重发', (tester) async {
      usePhone(tester);
      var calls = 0;
      final client = FakeClient(onCommand: (r) async {
        calls++;
        throw const RemoteException('network:reset', network: true);
      });
      await pumpApp(tester, client: client);
      await openSessionsTab(tester);
      await tester.tap(find.text('登录接口补超时测试').first);
      await settle(tester);
      await tester.enterText(find.descendant(of: find.byType(Composer), matching: find.byType(TextField)), '再跑一次');
      await tester.pump();
      await tester.tap(find.bySemanticsLabel('发送'));
      await settle(tester);
      expect(calls, 1);
      expect(find.textContaining('结果未知，请核对后再操作'), findsWidgets);
      expect(find.text('发送消息 · 结果未知'), findsOneWidget);
      expect(find.text('再跑一次'), findsOneWidget);
      await settle(tester, const Duration(seconds: 8));
      expect(calls, 1);
      await teardownApp(tester);
    });

    testWidgets('审批：点“允许一次”只发一条 respondApproval，回执显示排队中', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester);
      await openSessionsTab(tester);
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
      await openSessionsTab(tester);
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

    testWidgets('运行中：显示停止与插话；v2 发送类型为 steer 且按原生回执显示已受理', (tester) async {
      usePhone(tester);
      final client = await pumpApp(tester);
      await openSessionsTab(tester);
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
      await openSessionsTab(tester);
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
