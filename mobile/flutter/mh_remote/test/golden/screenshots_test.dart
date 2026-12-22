// 黄金截图：用假客户端渲染彗心 Android 全套界面（浅色 / 深色，390x844 @3x），输出至 previews/flutter/。
@Tags(['golden'])
library;

import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mh_remote/core/models.dart';
import 'package:mh_remote/screens/session_page.dart';

import '../support/fake_client.dart';
import '../support/fixtures.dart';
import '../support/harness.dart';

String get outDir {
  final env = Platform.environment['MH_SHOTS_DIR'];
  if (env != null) return env;
  return '${Directory.current.path}/../../../previews/flutter';
}

Future<void> shoot(WidgetTester tester, String name) async {
  await tester.pump(const Duration(milliseconds: 60));
  final boundary = shotKey.currentContext!.findRenderObject()! as RenderRepaintBoundary;
  await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: tester.view.devicePixelRatio);
    final data = await image.toByteData(format: ui.ImageByteFormat.png);
    image.dispose();
    final dir = Directory(outDir)..createSync(recursive: true);
    File('${dir.path}/$name.png').writeAsBytesSync(data!.buffer.asUint8List());
  });
}

void main() {
  final skip = realFontsAvailable ? null : '缺少 C:/Windows/Fonts 下的中文与等宽字体';

  setUpAll(loadRealFonts);

  for (final dark in [false, true]) {
    final theme = dark ? 'dark' : 'light';

    testWidgets('连接页 · 扫码与地址入口 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark, startAt: StartAt.connectServer);
      await shoot(tester, 'connect-server-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('连接页 · 配对码 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark, startAt: StartAt.connectCode);
      await tester.enterText(find.byKey(const Key('pairing-code-field')), 'k7mq-4xrt');
      await settle(tester, const Duration(milliseconds: 600));
      await shoot(tester, 'connect-code-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('新对话 Tab · 极简主页 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await shoot(tester, 'compose-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('新对话 Tab · 左右级联模型与折叠强度 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.byKey(const Key('compose-agent-trigger')));
      await settle(tester, const Duration(milliseconds: 400));
      await tester.tap(find.byKey(const Key('cas-ag-antigravity')));
      await settle(tester, const Duration(milliseconds: 400));
      await tester.tap(find.byKey(const Key('cas-ef-toggle-gemini-carbon')));
      await settle(tester, const Duration(milliseconds: 400));
      await shoot(tester, 'cascade-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('会话 Tab · 项目分组列表 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.byKey(const Key('tab-1')));
      await settle(tester, const Duration(milliseconds: 500));
      await shoot(tester, 'sessions-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('团队 Tab · v2.1 成员列表 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.byKey(const Key('tab-2')));
      await settle(tester, const Duration(milliseconds: 400));
      await tester.tap(find.text('成员 3'));
      await settle(tester, const Duration(milliseconds: 400));
      await shoot(tester, 'team-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('详情 · 团队群聊成员模型条 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.byKey(const Key('tab-2')));
      await settle(tester, const Duration(milliseconds: 400));
      await tester.tap(find.text('移动端双端联调攻坚').first);
      await settle(tester);
      await shoot(tester, 'detail-team-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('工作台 Tab · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.byKey(const Key('tab-3')));
      await settle(tester, const Duration(milliseconds: 400));
      await shoot(tester, 'hub-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('详情 · 自然对话与审批卡 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.byKey(const Key('tab-1')));
      await settle(tester, const Duration(milliseconds: 400));
      await tester.tap(find.text('登录接口补超时测试').first);
      await settle(tester);
      expect(find.byType(SessionPage), findsOneWidget);
      await shoot(tester, 'detail-approval-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('详情 · 运行中插话态 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.byKey(const Key('tab-1')));
      await settle(tester, const Duration(milliseconds: 400));
      await tester.tap(find.text('整理部署文档的中文版').first);
      await settle(tester);
      await shoot(tester, 'detail-running-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('离线态 · $theme', (tester) async {
      usePhone(tester);
      final client = FakeClient(workspace: fixtureWorkspace(ProtocolMode.v2, online: false));
      await pumpApp(tester, dark: dark, client: client);
      await shoot(tester, 'offline-$theme');
      await teardownApp(tester);
    }, skip: skip != null);
  }
}
