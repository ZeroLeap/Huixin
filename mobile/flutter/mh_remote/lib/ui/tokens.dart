// 设计令牌：取自 v05/css/tokens.css（视觉规范 v2）。页面里不写死色值，全部从 MhColors 取。

import 'package:flutter/cupertino.dart' show CupertinoPageTransitionsBuilder;
import 'package:flutter/material.dart';

@immutable
class MhColors extends ThemeExtension<MhColors> {
  const MhColors({
    required this.brightness,
    required this.bg,
    required this.chrome,
    required this.raised,
    required this.sunken,
    required this.inset,
    required this.fillHover,
    required this.fillPress,
    required this.fillStrong,
    required this.line,
    required this.lineStrong,
    required this.lineInput,
    required this.text1,
    required this.text2,
    required this.text3,
    required this.text4,
    required this.primary,
    required this.onPrimary,
    required this.accent,
    required this.accentText,
    required this.accentSoft,
    required this.run,
    required this.runText,
    required this.runSoft,
    required this.wait,
    required this.waitText,
    required this.waitSoft,
    required this.ok,
    required this.okText,
    required this.okSoft,
    required this.err,
    required this.errText,
    required this.errSoft,
    required this.symWait,
    required this.symErr,
    required this.symOk,
    required this.symRun,
    required this.symGray,
    required this.diffAdd,
    required this.diffAddStrong,
    required this.diffDel,
    required this.diffDelStrong,
    required this.diffHunk,
    required this.tileBg,
    required this.tileLine,
    required this.overlay,
    required this.shadowCard,
    required this.shadowComposer,
    required this.shadowPop,
  });

  final Brightness brightness;
  final Color bg, chrome, raised, sunken, inset;
  final Color fillHover, fillPress, fillStrong;
  final Color line, lineStrong, lineInput;
  final Color text1, text2, text3, text4;
  final Color primary, onPrimary;
  final Color accent, accentText, accentSoft;
  final Color run, runText, runSoft, wait, waitText, waitSoft, ok, okText, okSoft, err, errText, errSoft;
  final Color symWait, symErr, symOk, symRun, symGray;
  final Color diffAdd, diffAddStrong, diffDel, diffDelStrong, diffHunk;
  final Color tileBg, tileLine, overlay;
  final List<BoxShadow> shadowCard, shadowComposer, shadowPop;

  bool get isDark => brightness == Brightness.dark;

  static const light = MhColors(
    brightness: Brightness.light,
    bg: Color(0xFFFFFFFF),
    chrome: Color(0xFFF5F5F2),
    raised: Color(0xFFFFFFFF),
    sunken: Color(0xFFF3F3EF),
    inset: Color(0xFFFAFAF8),
    fillHover: Color(0x0B14140F),
    fillPress: Color(0x1614140F),
    fillStrong: Color(0x1A14140F),
    line: Color(0x1614140F),
    lineStrong: Color(0x2414140F),
    lineInput: Color(0x2114140F),
    text1: Color(0xFF141413),
    text2: Color(0xFF4A4945),
    text3: Color(0xFF6F6E69),
    text4: Color(0xFFA3A19B),
    primary: Color(0xFF141413),
    onPrimary: Color(0xFFFFFFFF),
    accent: Color(0xFF2A78D6),
    accentText: Color(0xFF1F68C1),
    accentSoft: Color(0x1A2A78D6),
    run: Color(0xFF2A78D6),
    runText: Color(0xFF1F68C1),
    runSoft: Color(0x1A2A78D6),
    wait: Color(0xFFE8860C),
    waitText: Color(0xFFB05D00),
    waitSoft: Color(0x1FE8860C),
    ok: Color(0xFF2F9E57),
    okText: Color(0xFF1D7A3E),
    okSoft: Color(0x1C2F9E57),
    err: Color(0xFFDC4A47),
    errText: Color(0xFFBC3330),
    errSoft: Color(0x1ADC4A47),
    symWait: Color(0xFFF57C00),
    symErr: Color(0xFFE5484D),
    symOk: Color(0xFF22A55A),
    symRun: Color(0xFF0071E3),
    symGray: Color(0xFF8E8E93),
    diffAdd: Color(0x1A22A55A),
    diffAddStrong: Color(0x3322A55A),
    diffDel: Color(0x16E5484D),
    diffDelStrong: Color(0x2EE5484D),
    diffHunk: Color(0xFFF3F5F8),
    tileBg: Color(0xFFFFFFFF),
    tileLine: Color(0x1A14140F),
    overlay: Color(0x4D0E0E0C),
    shadowCard: [
      BoxShadow(color: Color(0x0A14140F), blurRadius: 2, offset: Offset(0, 1)),
      BoxShadow(color: Color(0x1414140F), blurRadius: 18, spreadRadius: -8, offset: Offset(0, 6)),
    ],
    shadowComposer: [
      BoxShadow(color: Color(0x0814140F), blurRadius: 6, offset: Offset(0, 1)),
      BoxShadow(color: Color(0x0F14140F), blurRadius: 28, spreadRadius: -6, offset: Offset(0, 8)),
    ],
    shadowPop: [
      BoxShadow(color: Color(0x2E14140F), blurRadius: 34, spreadRadius: -8, offset: Offset(0, 12)),
      BoxShadow(color: Color(0x0D14140F), blurRadius: 6, offset: Offset(0, 2)),
    ],
  );

  static const dark = MhColors(
    brightness: Brightness.dark,
    bg: Color(0xFF21211F),
    chrome: Color(0xFF171716),
    raised: Color(0xFF2A2A28),
    sunken: Color(0xFF2E2E2B),
    inset: Color(0xFF1D1D1B),
    fillHover: Color(0x0EFFFFFA),
    fillPress: Color(0x1AFFFFFA),
    fillStrong: Color(0x1FFFFFFA),
    line: Color(0x16FFFFFA),
    lineStrong: Color(0x26FFFFFA),
    lineInput: Color(0x21FFFFFA),
    text1: Color(0xFFF0EFEB),
    text2: Color(0xFFC0BEB7),
    text3: Color(0xFF93918A),
    text4: Color(0xFF67655F),
    primary: Color(0xFFF0EFEB),
    onPrimary: Color(0xFF141413),
    accent: Color(0xFF4592EF),
    accentText: Color(0xFF72ADF6),
    accentSoft: Color(0x2B4592EF),
    run: Color(0xFF4592EF),
    runText: Color(0xFF72ADF6),
    runSoft: Color(0x2B4592EF),
    wait: Color(0xFFF5A524),
    waitText: Color(0xFFF7B955),
    waitSoft: Color(0x24F5A524),
    ok: Color(0xFF3FB96F),
    okText: Color(0xFF5FD08B),
    okSoft: Color(0x243FB96F),
    err: Color(0xFFF0645F),
    errText: Color(0xFFFF8A85),
    errSoft: Color(0x24F0645F),
    symWait: Color(0xFFFF9F0A),
    symErr: Color(0xFFFF453A),
    symOk: Color(0xFF30D158),
    symRun: Color(0xFF0A84FF),
    symGray: Color(0xFF636366),
    diffAdd: Color(0x213FB96F),
    diffAddStrong: Color(0x423FB96F),
    diffDel: Color(0x1FF0645F),
    diffDelStrong: Color(0x3DF0645F),
    diffHunk: Color(0xFF26282C),
    tileBg: Color(0xFF2E2E2C),
    tileLine: Color(0x1AFFFFFA),
    overlay: Color(0x8C000000),
    shadowCard: [
      BoxShadow(color: Color(0x4D000000), blurRadius: 2, offset: Offset(0, 1)),
    ],
    shadowComposer: [
      BoxShadow(color: Color(0xB3000000), blurRadius: 40, spreadRadius: -10, offset: Offset(0, 10)),
    ],
    shadowPop: [
      BoxShadow(color: Color(0xB3000000), blurRadius: 40, spreadRadius: -8, offset: Offset(0, 16)),
      BoxShadow(color: Color(0x59000000), blurRadius: 8, offset: Offset(0, 2)),
    ],
  );

  @override
  MhColors copyWith() => this;

  @override
  MhColors lerp(ThemeExtension<MhColors>? other, double t) {
    if (other is! MhColors) return this;
    return t < 0.5 ? this : other;
  }
}

/// 字号档位（v05 舒适密度）：阅读 16，界面 15，辅助 13，小标签 12。
abstract final class MhType {
  static const fs2xs = 12.0;
  static const fsXs = 13.0;
  static const fsSm = 14.0;
  static const fsMd = 15.0;
  static const fsLg = 16.0;
  static const fsXl = 18.0;
  static const fs2xl = 22.0;
  static const fs3xl = 26.0;

  /// 等宽字体族。Android 上是系统等宽（Droid Sans Mono / Roboto Mono），黄金测试里替换为 Consolas。
  static const mono = 'monospace';
  static const monoFallback = ['Consolas', 'Menlo', 'Roboto Mono'];
}

abstract final class MhRadius {
  static const xs = 4.0, sm = 6.0, md = 8.0, lg = 12.0, xl = 16.0, x2l = 20.0, card = 14.0;
}

/// 动效：弹簧参数取自 v05 tokens（smooth 无回弹、snappy 约 0.5%、bouncy 约 5%）。
abstract final class MhMotion {
  static const press = Duration(milliseconds: 100);
  static const quick = Duration(milliseconds: 240);
  static const smooth = Duration(milliseconds: 320);
  static const springSmooth = Cubic(.22, 1, .36, 1);
  static const springSnappy = Cubic(.2, .9, .3, 1.01);
  static const springBouncy = Cubic(.34, 1.36, .64, 1);

  /// 系统“减少动效 / 移除动画”打开时返回 0 时长。
  static Duration of(BuildContext context, Duration d) =>
      MediaQuery.maybeDisableAnimationsOf(context) == true ? Duration.zero : d;
  static bool reduced(BuildContext context) => MediaQuery.maybeDisableAnimationsOf(context) == true;
}

extension MhThemeX on BuildContext {
  MhColors get mh => Theme.of(this).extension<MhColors>()!;
}

ThemeData buildTheme(MhColors c, {String? fontFamily}) {
  final base = ThemeData(
    useMaterial3: true,
    brightness: c.brightness,
    fontFamily: fontFamily,
    colorScheme: ColorScheme(
      brightness: c.brightness,
      primary: c.primary,
      onPrimary: c.onPrimary,
      secondary: c.accent,
      onSecondary: Colors.white,
      error: c.err,
      onError: Colors.white,
      surface: c.bg,
      onSurface: c.text1,
      surfaceContainerHighest: c.sunken,
      outline: c.lineStrong,
      outlineVariant: c.line,
    ),
    scaffoldBackgroundColor: c.chrome,
    splashFactory: NoSplash.splashFactory,
    highlightColor: Colors.transparent,
    hoverColor: c.fillHover,
    dividerColor: c.line,
    extensions: [c],
  );
  final t = base.textTheme.apply(bodyColor: c.text1, displayColor: c.text1);
  return base.copyWith(
    textTheme: t.copyWith(
      bodyLarge: t.bodyLarge?.copyWith(fontSize: MhType.fsLg, height: 1.6),
      bodyMedium: t.bodyMedium?.copyWith(fontSize: MhType.fsMd, height: 1.45),
      bodySmall: t.bodySmall?.copyWith(fontSize: MhType.fsXs, color: c.text3, height: 1.4),
    ),
    textSelectionTheme: TextSelectionThemeData(
      cursorColor: c.accent,
      selectionColor: c.accentSoft,
      selectionHandleColor: c.accent,
    ),
    pageTransitionsTheme: const PageTransitionsTheme(builders: {
      TargetPlatform.android: CupertinoPageTransitionsBuilder(),
      TargetPlatform.iOS: CupertinoPageTransitionsBuilder(),
    }),
    bottomSheetTheme: BottomSheetThemeData(
      backgroundColor: c.isDark ? c.raised : c.bg,
      modalBarrierColor: c.overlay,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      showDragHandle: false,
      elevation: 0,
    ),
    dialogTheme: DialogThemeData(
      backgroundColor: c.isDark ? c.raised : c.bg,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
      elevation: 0,
    ),
  );
}
