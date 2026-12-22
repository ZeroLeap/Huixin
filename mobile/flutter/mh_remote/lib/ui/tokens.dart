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
    bg: Color(0xFFFAF9F6),
    chrome: Color(0xFFFAF9F6),
    raised: Color(0xFFFFFFFF),
    sunken: Color(0xFFF2F0EC),
    inset: Color(0xFFF5F3EE),
    fillHover: Color(0x0A1A1917),
    fillPress: Color(0x141A1917),
    fillStrong: Color(0x1A1A1917),
    line: Color(0x101A1917),
    lineStrong: Color(0x1D1A1917),
    lineInput: Color(0x1C1A1917),
    text1: Color(0xFF1A1917),
    text2: Color(0xFF66635D),
    text3: Color(0xFF9B978F),
    text4: Color(0xFFCFCBC3),
    primary: Color(0xFF1A1917),
    onPrimary: Color(0xFFFAF9F6),
    accent: Color(0xFFB84A27),
    accentText: Color(0xFFB84A27),
    accentSoft: Color(0x17B84A27),
    run: Color(0xFFB84A27),
    runText: Color(0xFFB84A27),
    runSoft: Color(0x17B84A27),
    wait: Color(0xFFB57619),
    waitText: Color(0xFF9A6211),
    waitSoft: Color(0x1AB57619),
    ok: Color(0xFF2B7E56),
    okText: Color(0xFF1E6341),
    okSoft: Color(0x172B7E56),
    err: Color(0xFFB84A27),
    errText: Color(0xFF9E381B),
    errSoft: Color(0x17B84A27),
    symWait: Color(0xFFB57619),
    symErr: Color(0xFFB84A27),
    symOk: Color(0xFF2B7E56),
    symRun: Color(0xFFB84A27),
    symGray: Color(0xFF9B978F),
    diffAdd: Color(0xFFE7F3EC),
    diffAddStrong: Color(0x332B7E56),
    diffDel: Color(0xFFFAE9E4),
    diffDelStrong: Color(0x2EB84A27),
    diffHunk: Color(0xFFF2F0EC),
    tileBg: Color(0xFFF2F0EC),
    tileLine: Color(0x0F1A1917),
    overlay: Color(0x33141413),
    shadowCard: [
      BoxShadow(color: Color(0x081A1917), blurRadius: 2, offset: Offset(0, 1)),
      BoxShadow(color: Color(0x0D1A1917), blurRadius: 14, spreadRadius: -4, offset: Offset(0, 3)),
    ],
    shadowComposer: [
      BoxShadow(color: Color(0x0A1A1917), blurRadius: 3, offset: Offset(0, 1)),
      BoxShadow(color: Color(0x141A1917), blurRadius: 28, spreadRadius: -8, offset: Offset(0, 6)),
    ],
    shadowPop: [
      BoxShadow(color: Color(0x2E1A1917), blurRadius: 44, spreadRadius: -12, offset: Offset(0, 18)),
      BoxShadow(color: Color(0x121A1917), blurRadius: 1, spreadRadius: 0, offset: Offset(0, 0)),
    ],
  );

  static const dark = MhColors(
    brightness: Brightness.dark,
    bg: Color(0xFF131312),
    chrome: Color(0xFF131312),
    raised: Color(0xFF1B1B19),
    sunken: Color(0xFF232320),
    inset: Color(0xFF181816),
    fillHover: Color(0x0DFFFFFF),
    fillPress: Color(0x17FFFFFF),
    fillStrong: Color(0x1FFFFFFF),
    line: Color(0x10FFFFFF),
    lineStrong: Color(0x1DFFFFFF),
    lineInput: Color(0x1CFFFFFF),
    text1: Color(0xFFF2F0EC),
    text2: Color(0xFFA3A099),
    text3: Color(0xFF6E6B65),
    text4: Color(0xFF42403C),
    primary: Color(0xFFF2F0EC),
    onPrimary: Color(0xFF131312),
    accent: Color(0xFFE0633E),
    accentText: Color(0xFFE0633E),
    accentSoft: Color(0x24E0633E),
    run: Color(0xFFE0633E),
    runText: Color(0xFFE0633E),
    runSoft: Color(0x24E0633E),
    wait: Color(0xFFDF9F3A),
    waitText: Color(0xFFE5AE54),
    waitSoft: Color(0x21DF9F3A),
    ok: Color(0xFF4BB380),
    okText: Color(0xFF8ADBB2),
    okSoft: Color(0x214BB380),
    err: Color(0xFFE0633E),
    errText: Color(0xFFF2A188),
    errSoft: Color(0x21E0633E),
    symWait: Color(0xFFDF9F3A),
    symErr: Color(0xFFE0633E),
    symOk: Color(0xFF4BB380),
    symRun: Color(0xFFE0633E),
    symGray: Color(0xFF6E6B65),
    diffAdd: Color(0x214BB380),
    diffAddStrong: Color(0x3D4BB380),
    diffDel: Color(0x21E0633E),
    diffDelStrong: Color(0x3DE0633E),
    diffHunk: Color(0xFF1E1E1B),
    tileBg: Color(0xFF232320),
    tileLine: Color(0x10FFFFFF),
    overlay: Color(0x66000000),
    shadowCard: [
      BoxShadow(color: Color(0x73000000), blurRadius: 18, spreadRadius: -8, offset: Offset(0, 4)),
    ],
    shadowComposer: [
      BoxShadow(color: Color(0x8C000000), blurRadius: 30, spreadRadius: -10, offset: Offset(0, 10)),
    ],
    shadowPop: [
      BoxShadow(color: Color(0xB8000000), blurRadius: 54, spreadRadius: -12, offset: Offset(0, 24)),
      BoxShadow(color: Color(0x17FFFFFF), blurRadius: 1, spreadRadius: 0, offset: Offset(0, 0)),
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
