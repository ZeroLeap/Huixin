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

/// 彗心。深色底的单色版本隐藏彗核内点。
class MhMark extends StatelessWidget {
  const MhMark({super.key, this.size = 22, this.color, this.dot = true});
  final double size;
  final Color? color;
  final bool dot;
  @override
  Widget build(BuildContext context) {
    final c = color ?? context.mh.text1;
    final accent = dot ? context.mh.accent : c;
    return CustomPaint(
      size: Size.square(size),
      painter: _ShapePainter(kHuixinMark, c.withValues(alpha: c.a * .88), extra: [
        (kHuixinTail, accent),
        (kHuixinStar, c),
        if (dot) (kHuixinCore, accent),
      ]),
    );
  }
}

/// 智能体图块：白底细描边圆角方块，中间是引擎官方标识（v05 .tile）。
class EngineTile extends StatelessWidget {
  const EngineTile(this.engine, {super.key, this.size = 28, this.badge, this.dim = false});
  final String engine;
  final double size;

  /// 右下角状态徽标：wait / err / pause / ok / queue / run。
  final String? badge;
  final bool dim;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final mark = kBrandMarks[_engineMark[engine] ?? engine];
    final glyphSize = size * (engine == 'gemini' ? .7 : .62);
    Widget inner;
    if (engine == 'mh') {
      inner = MhMark(size: glyphSize, color: c.onPrimary, dot: false);
    } else if (mark != null) {
      inner = CustomPaint(
        size: Size.square(glyphSize),
        painter: _ShapePainter(mark, engine == 'claude' ? const Color(0xFFD97757) : c.text1),
      );
    } else {
      inner = MhIcon('terminal', size: glyphSize, color: c.text2, weight: 1.15);
    }
    Widget tile = Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: engine == 'mh' ? c.primary : c.tileBg,
        borderRadius: BorderRadius.circular(size * .3),
        border: engine == 'mh' ? null : Border.all(color: c.tileLine, width: 1),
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
