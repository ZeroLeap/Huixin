// 组件测试与黄金截图的公共工具：加载真实中文字体、固定 390x844 逻辑尺寸、搭建带覆盖项的 App。

import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mh_remote/app.dart';
import 'package:mh_remote/core/models.dart';
import 'package:mh_remote/state/providers.dart';
import 'package:mh_remote/state/storage.dart';

import 'fake_client.dart';
import 'fixtures.dart';

const sansFamily = 'Huixin Sans';

/// Windows 自带的微软雅黑（常规 + 粗体）与 Consolas。其他系统上找不到时返回 false，黄金截图跳过。
const _fontDir = 'C:/Windows/Fonts';
bool get realFontsAvailable => File('$_fontDir/msyh.ttc').existsSync() && File('$_fontDir/consola.ttf').existsSync();

bool _fontsLoaded = false;
Future<void> loadRealFonts() async {
  if (_fontsLoaded || !realFontsAvailable) return;
  ByteData bytes(String name) => ByteData.sublistView(Uint8List.fromList(File('$_fontDir/$name').readAsBytesSync()));
  final sans = FontLoader(sansFamily)..addFont(Future.value(bytes('msyh.ttc')));
  if (File('$_fontDir/msyhbd.ttc').existsSync()) sans.addFont(Future.value(bytes('msyhbd.ttc')));
  await sans.load();
  // 等宽：拉丁字符用 Consolas；代码里的中文落到后备字体，后备也指向雅黑，避免方块字。
  await (FontLoader('monospace')..addFont(Future.value(bytes('consola.ttf')))).load();
  for (final fallback in ['Consolas', 'Menlo', 'Roboto Mono']) {
    await (FontLoader(fallback)..addFont(Future.value(bytes('msyh.ttc')))).load();
  }
  _fontsLoaded = true;
}

const phoneSize = Size(390, 844);
final shotKey = GlobalKey(debugLabel: 'screenshot');

void usePhone(WidgetTester tester, {double dpr = 3}) {
  tester.view.physicalSize = phoneSize * dpr;
  tester.view.devicePixelRatio = dpr;
  tester.view.padding = FakeViewPadding(top: 47 * dpr, bottom: 34 * dpr);
  tester.view.viewPadding = FakeViewPadding(top: 47 * dpr, bottom: 34 * dpr);
  addTearDown(tester.view.reset);
}

enum StartAt { connectServer, connectCode, home }

/// 搭建完整 App（MhApp + RootGate），按 startAt 预置存储。
Future<FakeClient> pumpApp(
  WidgetTester tester, {
  ProtocolMode mode = ProtocolMode.v2,
  bool dark = false,
  StartAt startAt = StartAt.home,
  FakeClient? client,
  bool reduceMotion = false,
}) async {
  final c = client ?? FakeClient(mode: mode);
  final prefs = MemoryStore({
    StoreKeys.theme: dark ? 'dark' : 'light',
    if (startAt != StartAt.connectServer) StoreKeys.server: 'https://relay.example.com',
    if (startAt != StartAt.connectServer) StoreKeys.mode: c.mode.id,
  });
  final secure = MemoryStore({if (startAt == StartAt.home && c.mode == ProtocolMode.v2) StoreKeys.appToken: storedToken('https://relay.example.com')});
  final overrides = [
    prefsStoreProvider.overrideWithValue(prefs),
    secureStoreProvider.overrideWithValue(secure),
    gatewayProvider.overrideWithValue(FakeGateway(c)),
    clockProvider.overrideWithValue(() => fixtureNow),
    allowInsecureLocalProvider.overrideWithValue(false),
  ];
  // v1 Cookie 不落盘：要进入首页，先停在配对页，再用假网关完成一次配对。
  await tester.pumpWidget(
    RepaintBoundary(
      key: shotKey,
      child: ProviderScope(
      overrides: overrides,
      child: MediaQuery.withNoTextScaling(
        child: Builder(
          builder: (context) => MediaQuery(
            data: MediaQuery.of(context).copyWith(disableAnimations: reduceMotion),
            child: MhApp(fontFamily: realFontsAvailable ? sansFamily : null),
          ),
        ),
      ),
    ),
    ),
  );
  await settle(tester);
  if (startAt == StartAt.home && c.mode == ProtocolMode.v1) {
    final container = ProviderScope.containerOf(tester.element(find.byType(MhApp)));
    await container.read(connectionProvider.notifier).submitCode('K7MQ4XRT2P');
    await settle(tester);
  }
  return c;
}

/// 有无限循环动画（运行点、骨架）时 pumpAndSettle 不会结束，这里按固定时长推进。
Future<void> settle(WidgetTester tester, [Duration total = const Duration(milliseconds: 1400)]) async {
  const step = Duration(milliseconds: 100);
  for (var t = Duration.zero; t < total; t += step) {
    await tester.pump(step);
  }
}

/// 结束时拆掉组件树，让轮询计时器随 Provider 一起释放。
Future<void> teardownApp(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox());
  await tester.pump(const Duration(milliseconds: 50));
}

/// 关掉系统剪贴板等平台通道的噪音。
void mockClipboard(String text) {
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
    if (call.method == 'Clipboard.getData') return {'text': text};
    return null;
  });
}
