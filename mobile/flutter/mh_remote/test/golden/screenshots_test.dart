// 截图：用 test/ 里的假客户端渲染各页面，浅色 / 深色各一张，390x844 逻辑尺寸、3 倍像素，
// 加载微软雅黑与 Consolas 避免方块字，PNG 输出到 previews/flutter/。
//
// 运行：flutter test test/golden/screenshots_test.dart
// 输出目录可用环境变量 MH_SHOTS_DIR 覆盖。找不到系统字体时整组跳过。
@Tags(['golden'])
library;

import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mh_remote/core/models.dart';
import 'package:mh_remote/screens/new_task_sheet.dart';
import 'package:mh_remote/screens/session_page.dart';

import '../support/fake_client.dart';
import '../support/fixtures.dart';
import '../support/harness.dart';

String get outDir {
  final env = Platform.environment['MH_SHOTS_DIR'];
  if (env != null) return env;
  // 本包在 mobile/flutter/mh_remote，截图目录在仓库根的 previews/flutter。
  return '${Directory.current.path}/../../../previews/flutter';
}

Future<void> shoot(WidgetTester tester, String name) async {
  await tester.pump(const Duration(milliseconds: 50));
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

    testWidgets('连接页 · 服务器地址 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark, startAt: StartAt.connectServer);
      await shoot(tester, 'connect-server-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('连接页 · 配对码 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark, startAt: StartAt.connectCode);
      await tester.enterText(find.byKey(const Key('pairing-code-field')), 'k7mq-4xrt');
      await settle(tester, const Duration(milliseconds: 800));
      await shoot(tester, 'connect-code-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('首页 · v2 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await shoot(tester, 'home-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('首页 · v1 兼容模式 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark, mode: ProtocolMode.v1);
      await shoot(tester, 'home-v1-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('首页 · 电脑离线 · $theme', (tester) async {
      usePhone(tester);
      final client = FakeClient(workspace: fixtureWorkspace(ProtocolMode.v2, online: false));
      await pumpApp(tester, dark: dark, client: client);
      await shoot(tester, 'home-offline-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('首页 · 空态 · $theme', (tester) async {
      usePhone(tester);
      final client = FakeClient(
          workspace: WorkspaceData(
              mode: ProtocolMode.v2,
              device: DeviceStatus(online: true, lastSyncAt: ago(const Duration(seconds: 3)), name: '工作电脑'),
              sessions: const []));
      await pumpApp(tester, dark: dark, client: client);
      await shoot(tester, 'home-empty-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('详情 · 消息流与执行过程 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.text('登录接口补超时测试').last);
      await settle(tester);
      // 展开执行过程，滚到代码块。
      await tester.tap(find.text('执行过程'));
      await settle(tester, const Duration(milliseconds: 800));
      await tester.tap(find.textContaining('修改 2 个文件').first);
      await settle(tester, const Duration(milliseconds: 600));
      await tester.drag(find.byType(CustomScrollView).last, const Offset(0, 900));
      await settle(tester, const Duration(milliseconds: 800));
      await shoot(tester, 'detail-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('详情 · 审批卡 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.text('登录接口补超时测试').last);
      await settle(tester);
      await shoot(tester, 'approval-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('详情 · MCP 表单与需回电脑的审批 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.text('发布前检查清单').first);
      await settle(tester);
      await tester.tap(find.text('正式版'));
      await settle(tester, const Duration(milliseconds: 400));
      await tester.drag(find.byType(CustomScrollView).last, const Offset(0, 260));
      await settle(tester, const Duration(milliseconds: 600));
      await shoot(tester, 'form-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('新建任务 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.text('新任务'));
      await settle(tester);
      await tester.enterText(find.descendant(of: find.byType(NewTaskSheet), matching: find.byType(TextField)), '给登录接口补上超时测试，跑一遍并汇报结果');
      await settle(tester, const Duration(milliseconds: 400));
      await shoot(tester, 'new-task-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('新建任务 · v1 提示 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark, mode: ProtocolMode.v1);
      await tester.tap(find.text('新任务'));
      await settle(tester);
      await shoot(tester, 'new-task-v1-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('设置 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.bySemanticsLabel('设置'));
      await settle(tester);
      await shoot(tester, 'settings-$theme');
      await teardownApp(tester);
    }, skip: skip != null);

    testWidgets('详情 · 运行中输入舱 · $theme', (tester) async {
      usePhone(tester);
      await pumpApp(tester, dark: dark);
      await tester.tap(find.text('整理部署文档的中文版').last);
      await settle(tester);
      expect(find.byType(SessionPage), findsOneWidget);
      await shoot(tester, 'detail-running-$theme');
      await teardownApp(tester);
    }, skip: skip != null);
  }
}
