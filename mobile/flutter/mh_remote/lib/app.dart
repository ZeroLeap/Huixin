import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'screens/connect_page.dart';
import 'screens/home_page.dart';
import 'state/providers.dart';
import 'ui/icons.dart';
import 'ui/tokens.dart';

class MhApp extends ConsumerWidget {
  const MhApp({super.key, this.fontFamily});
  final String? fontFamily;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final mode = ref.watch(themeModeProvider);
    return MaterialApp(
      title: '彗心随行',
      debugShowCheckedModeBanner: false,
      themeMode: mode,
      theme: buildTheme(MhColors.light, fontFamily: fontFamily),
      darkTheme: buildTheme(MhColors.dark, fontFamily: fontFamily),
      locale: const Locale('zh', 'CN'),
      builder: (context, child) {
        final c = context.mh;
        return AnnotatedRegion<SystemUiOverlayStyle>(
          value: (c.isDark ? SystemUiOverlayStyle.light : SystemUiOverlayStyle.dark).copyWith(
            statusBarColor: Colors.transparent,
            systemNavigationBarColor: Colors.transparent,
            systemNavigationBarContrastEnforced: false,
          ),
          child: child!,
        );
      },
      home: const RootGate(),
    );
  }
}

/// 根据连接状态切换：启动中 → 连接页 → 首页。
class RootGate extends ConsumerWidget {
  const RootGate({super.key});
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final phase = ref.watch(connectionProvider.select((s) => s.phase));
    final Widget child = switch (phase) {
      ConnPhase.starting => const _Splash(),
      ConnPhase.connected => const HomePage(),
      _ => const ConnectPage(),
    };
    return AnimatedSwitcher(
      duration: MhMotion.of(context, const Duration(milliseconds: 320)),
      switchInCurve: MhMotion.springSmooth,
      child: KeyedSubtree(key: ValueKey(phase == ConnPhase.connected), child: child),
    );
  }
}

class _Splash extends StatelessWidget {
  const _Splash();
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Scaffold(
      backgroundColor: c.isDark ? c.chrome : c.bg,
      body: Center(
        child: Container(
          width: 64,
          height: 64,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: const Color(0xFF141413),
            borderRadius: BorderRadius.circular(16),
            border: c.isDark ? Border.all(color: c.lineStrong, width: 1) : null,
          ),
          child: const MhMark(size: 38, color: Colors.white),
        ),
      ),
    );
  }
}
