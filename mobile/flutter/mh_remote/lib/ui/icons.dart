// 图标绘制：v05 的 24 网格线性图标、状态符号、各引擎标识和彗心图形。

import 'package:flutter/material.dart';
import 'package:path_drawing/path_drawing.dart';

import 'icon_data.dart';
import 'tokens.dart';

final _pathCache = <String, Path>{};
Path _path(String d) => _pathCache.putIfAbsent(d, () => parseSvgPathData(d));

class _ShapePainter extends CustomPainter {
  _ShapePainter(this.shape, this.color, {this.strokeScale = 1, this.extra = const []});
  final IconShape shape;
  final Color color;
  final double strokeScale;
  final List<(IconPart, Color)> extra;

  @override
  void paint(Canvas canvas, Size size) {
    final s = size.shortestSide / shape.viewBox;
    canvas.save();
    canvas.translate((size.width - shape.viewBox * s) / 2, (size.height - shape.viewBox * s) / 2);
    canvas.scale(s);
    void draw(IconPart p, Color c) {
      final path = _path(p.d);
      if (p.fill) canvas.drawPath(path, Paint()..color = p.color ?? c..isAntiAlias = true);
      if (p.stroke) {
        canvas.drawPath(
          path,
          Paint()
            ..color = p.color ?? c
            ..style = PaintingStyle.stroke
            ..strokeWidth = p.strokeWidth * strokeScale
            ..strokeCap = StrokeCap.round
            ..strokeJoin = StrokeJoin.round
            ..isAntiAlias = true,
        );
      }
    }

    for (final p in shape.parts) {
      draw(p, color);
    }
    for (final (p, c) in extra) {
      draw(p, c);
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_ShapePainter old) => old.shape != shape || old.color != color || old.strokeScale != strokeScale || old.extra != extra;
}

/// 线性图标。name 取自 v05 icons.js。
class MhIcon extends StatelessWidget {
  const MhIcon(this.name, {super.key, this.size = 20, this.color, this.weight = 1});
  final String name;
  final double size;
  final Color? color;
  final double weight;

  @override
  Widget build(BuildContext context) {
    final shape = kIcons[name] ?? kIcons['info']!;
    final c = color ?? IconTheme.of(context).color ?? context.mh.text2;
    return ExcludeSemantics(
      child: CustomPaint(size: Size.square(size), painter: _ShapePainter(shape, c, strokeScale: weight)),
    );
  }
}

/// 状态符号：wait 盾牌、err 感叹号、pause 双竖线、ok 对勾、queue 时钟。
class StatusGlyph extends StatelessWidget {
  const StatusGlyph(this.kind, {super.key, this.size = 12, required this.color});
  final String kind;
  final double size;
  final Color color;
  @override
  Widget build(BuildContext context) {
    final shape = kStatusGlyphs[kind];
    if (shape == null) return SizedBox.square(dimension: size);
    return CustomPaint(size: Size.square(size), painter: _ShapePainter(shape, color));
  }
}

const _engineMark = {
  'codex': 'chatgpt', 'claude': 'claude', 'grok': 'grok', 'gemini': 'gemini', 'antigravity': 'antigravity',
  'copilot': 'copilot', 'qwen': 'qwen', 'kimi': 'kimi', 'opencode': 'opencode', 'deepseek': 'deepseek', 'luban': 'luban',
};

/// 彗心原版星尾徽标（对齐 desktop/icon.png 暖朱砂彗尾与彗核）。
class MhMark extends StatelessWidget {
  const MhMark({super.key, this.size = 22, this.color, this.dot = true});
  final double size;
  final Color? color;
  final bool dot;
  @override
  Widget build(BuildContext context) {
    final c = color ?? context.mh.text1;
    final accent = dot ? const Color(0xFFE05A2B) : c;
    return CustomPaint(
      size: Size.square(size),
      painter: _ShapePainter(kHuixinMark, c.withValues(alpha: c.a * .9), extra: [
        (kHuixinTail, accent),
        (kHuixinStar, c),
        if (dot) (kHuixinCore, accent),
      ]),
    );
  }
}

/// 柔和温润的智能体徽标（圆润柔底 + 品牌官方矢量标识）。
class EngineTile extends StatelessWidget {
  const EngineTile(this.engine, {super.key, this.size = 28, this.badge, this.dim = false});
  final String engine;
  final double size;

  /// 右下角状态徽标：wait / err / pause / ok / queue / run。
  final String? badge;
  final bool dim;

  static (Color bgLight, Color fgLight, Color bgDark, Color fgDark) _tint(String engine) => switch (engine) {
        'antigravity' => (const Color(0x1F2D705C), const Color(0xFF266954), const Color(0x2952B896), const Color(0xFF7CD6B8)),
        'codex' => (const Color(0x1A2D323E), const Color(0xFF2F3440), const Color(0x21DCE0EB), const Color(0xFFE0E3EC)),
        'claude' => (const Color(0x21BA5C36), const Color(0xFFB0522D), const Color(0x2BE8825A), const Color(0xFFF09A78)),
        'pi' => (const Color(0x2182683C), const Color(0xFF7A5F32), const Color(0x29D4B072), const Color(0xFFDFC089)),
        'kimi' => (const Color(0x1F385482), const Color(0xFF355382), const Color(0x2B749CE0), const Color(0xFF98BAEE)),
        'deepseek' => (const Color(0x1F8C3E44), const Color(0xFF8A3940), const Color(0x29E0747C), const Color(0xFFEA989E)),
        'gemini' => (const Color(0x1F2B6B7F), const Color(0xFF235D70), const Color(0x2969B8D0), const Color(0xFF8FD0E3)),
        _ => (const Color(0x141A1917), const Color(0xFF57544E), const Color(0x1EFFFFFF), const Color(0xFFC4C1B8)),
      };

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final mark = kBrandMarks[_engineMark[engine] ?? engine];
    final (bgL, fgL, bgD, fgD) = _tint(engine);
    final bg = c.isDark ? bgD : bgL;
    final fg = c.isDark ? fgD : fgL;
    final glyphSize = size * (engine == 'gemini' ? .64 : .56);
    Widget inner;
    if (engine == 'mh') {
      inner = MhMark(size: glyphSize, color: Colors.white, dot: true);
    } else if (mark != null) {
      inner = CustomPaint(
        size: Size.square(glyphSize),
        painter: _ShapePainter(mark, fg),
      );
    } else {
      inner = MhIcon('terminal', size: glyphSize, color: fg, weight: 1.15);
    }
    Widget tile = Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: engine == 'mh' ? const Color(0xFF1C1B1E) : bg,
        borderRadius: BorderRadius.circular(size * .5),
      ),
      child: inner,
    );
    if (dim) tile = Opacity(opacity: .45, child: tile);
    if (badge == null) return tile;
    final b = (size * .5).clamp(12.0, 18.0);
    final color = switch (badge) {
      'wait' => c.symWait,
      'err' => c.symErr,
      'ok' => c.symOk,
      'run' => c.symRun,
      _ => c.symGray,
    };
    return SizedBox(
      width: size + b * .3,
      height: size + b * .3,
      child: Stack(clipBehavior: Clip.none, children: [
        tile,
        Positioned(
          right: 0,
          bottom: 0,
          child: Container(
            width: b,
            height: b,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: color,
              shape: BoxShape.circle,
              border: Border.all(color: c.isDark ? c.raised : c.bg, width: 2),
            ),
            child: badge == 'run'
                ? Container(width: b * .32, height: b * .32, decoration: const BoxDecoration(color: Colors.white, shape: BoxShape.circle))
                : StatusGlyph(badge!, size: b * .62, color: Colors.white),
          ),
        ),
      ]),
    );
  }
}
