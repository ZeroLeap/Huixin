// 通用组件：按压反馈、按钮、状态胶囊、卡片、骨架、空态、提示条、筛选胶囊。

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../core/protocol.dart';
import 'icons.dart';
import 'tokens.dart';

/// 按压缩放（弹簧回弹，尊重减少动效）。所有可点区域都用它，最小触控 44。
class Pressable extends StatefulWidget {
  const Pressable({
    super.key,
    required this.child,
    this.onTap,
    this.scale = .97,
    this.semanticLabel,
    this.haptic = false,
    this.borderRadius,
    this.pressedColor,
  });
  final Widget child;
  final VoidCallback? onTap;
  final double scale;
  final String? semanticLabel;
  final bool haptic;
  final BorderRadius? borderRadius;
  final Color? pressedColor;

  @override
  State<Pressable> createState() => _PressableState();
}

class _PressableState extends State<Pressable> {
  bool _down = false;
  void _set(bool v) {
    if (_down != v) setState(() => _down = v);
  }

  @override
  Widget build(BuildContext context) {
    final enabled = widget.onTap != null;
    final reduced = MhMotion.reduced(context);
    Widget child = widget.child;
    if (widget.pressedColor != null) {
      child = AnimatedContainer(
        duration: MhMotion.of(context, MhMotion.press),
        decoration: BoxDecoration(
          color: _down ? widget.pressedColor : widget.pressedColor!.withValues(alpha: 0),
          borderRadius: widget.borderRadius,
        ),
        child: child,
      );
    }
    return Semantics(
      button: true,
      enabled: enabled,
      label: widget.semanticLabel,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTapDown: enabled ? (_) => _set(true) : null,
        onTapUp: enabled ? (_) => _set(false) : null,
        onTapCancel: enabled ? () => _set(false) : null,
        onTap: enabled
            ? () {
                if (widget.haptic) HapticFeedback.selectionClick();
                widget.onTap!();
              }
            : null,
        child: AnimatedScale(
          scale: _down && !reduced ? widget.scale : 1,
          duration: _down ? MhMotion.press : MhMotion.of(context, const Duration(milliseconds: 420)),
          curve: _down ? Curves.easeOut : MhMotion.springSnappy,
          child: child,
        ),
      ),
    );
  }
}

enum ButtonTone { primary, secondary, ghost, danger }

class MhButton extends StatelessWidget {
  const MhButton({
    super.key,
    required this.label,
    this.onTap,
    this.tone = ButtonTone.secondary,
    this.icon,
    this.busy = false,
    this.expand = false,
    this.height = 44,
    this.semanticLabel,
  });
  final String label;
  final VoidCallback? onTap;
  final ButtonTone tone;
  final String? icon;
  final bool busy;
  final bool expand;
  final double height;
  final String? semanticLabel;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final enabled = onTap != null && !busy;
    final (bg, fg, border) = switch (tone) {
      ButtonTone.primary => (c.primary, c.onPrimary, null),
      ButtonTone.secondary => (c.isDark ? c.sunken : c.raised, c.text1, c.lineStrong),
      ButtonTone.ghost => (Colors.transparent, c.text2, null),
      ButtonTone.danger => (c.errSoft, c.errText, null),
    };
    final content = Row(
      mainAxisSize: expand ? MainAxisSize.max : MainAxisSize.min,
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        if (busy)
          Padding(
            padding: const EdgeInsets.only(right: 8),
            child: SizedBox.square(dimension: 14, child: CircularProgressIndicator(strokeWidth: 1.8, color: fg)),
          )
        else if (icon != null)
          Padding(padding: const EdgeInsets.only(right: 6), child: MhIcon(icon!, size: 17, color: fg)),
        Flexible(
          child: Text(label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: MhType.fsMd, fontWeight: FontWeight.w500, color: fg, height: 1.2)),
        ),
      ],
    );
    return Opacity(
      opacity: enabled || busy ? 1 : .42,
      child: Pressable(
        onTap: enabled ? onTap : null,
        semanticLabel: semanticLabel ?? label,
        child: Container(
          height: height,
          constraints: const BoxConstraints(minWidth: 44),
          padding: const EdgeInsets.symmetric(horizontal: 16),
          decoration: BoxDecoration(
            color: bg,
            borderRadius: BorderRadius.circular(height / 2),
            border: border == null ? null : Border.all(color: border, width: .8),
          ),
          child: ExcludeSemantics(child: content),
        ),
      ),
    );
  }
}

/// 圆形图标按钮（44 触控区）。
class IconCircleButton extends StatelessWidget {
  const IconCircleButton({super.key, required this.icon, required this.label, this.onTap, this.filled = false, this.size = 44, this.iconSize = 20, this.color});
  final String icon;
  final String label;
  final VoidCallback? onTap;
  final bool filled;
  final double size;
  final double iconSize;
  final Color? color;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Opacity(
      opacity: onTap == null ? .4 : 1,
      child: Pressable(
        onTap: onTap,
        semanticLabel: label,
        scale: .92,
        child: Tooltip(
          message: label,
          excludeFromSemantics: true,
          child: Container(
            width: size,
            height: size,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: filled ? (c.isDark ? c.sunken : c.raised) : Colors.transparent,
              shape: BoxShape.circle,
              border: filled ? Border.all(color: c.line, width: .8) : null,
            ),
            child: MhIcon(icon, size: iconSize, color: color ?? c.text2),
          ),
        ),
      ),
    );
  }
}

/// 状态的视觉：颜色 + 形状不同的符号，不只靠颜色区分。
class StatusVisual {
  const StatusVisual(this.label, this.fg, this.bg, this.glyph);
  final String label;
  final Color fg;
  final Color bg;
  final String? glyph; // null = 运行中的点
  static StatusVisual of(BuildContext context, String status) {
    final c = context.mh;
    final label = statusLabel(status);
    return switch (statusGroup(status)) {
      'running' => StatusVisual(label, c.runText, c.runSoft, null),
      'waiting' => StatusVisual(label, c.waitText, c.waitSoft, 'wait'),
      'failed' => StatusVisual(label, c.errText, c.errSoft, 'err'),
      _ => switch (status) {
          'queued' => StatusVisual(label, c.text2, c.fillStrong, 'queue'),
          'paused' || 'stopped' || 'cancelled' || 'canceled' => StatusVisual(label, c.text2, c.fillStrong, 'pause'),
          'completed' || 'succeeded' => StatusVisual(label, c.okText, c.okSoft, 'ok'),
          _ => StatusVisual(label, c.text3, c.fillHover, null),
        },
    };
  }

  /// 映射到图块徽标。
  static String? badgeOf(String status) => switch (statusGroup(status)) {
        'running' => 'run',
        'waiting' => 'wait',
        'failed' => 'err',
        _ => status == 'queued' ? 'queue' : status == 'paused' ? 'pause' : null,
      };
}

/// 着色胶囊。
class StatusPill extends StatelessWidget {
  const StatusPill(this.status, {super.key, this.label, this.compact = false});
  final String status;
  final String? label;
  final bool compact;
  @override
  Widget build(BuildContext context) {
    final v = StatusVisual.of(context, status);
    final running = statusGroup(status) == 'running';
    return Container(
      height: compact ? 22 : 24,
      padding: EdgeInsets.symmetric(horizontal: compact ? 7 : 9),
      decoration: BoxDecoration(color: v.bg, borderRadius: BorderRadius.circular(999)),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        if (running)
          _PulseDot(color: v.fg)
        else if (v.glyph != null)
          StatusGlyph(v.glyph!, size: 11, color: v.fg)
        else
          Container(width: 6, height: 6, decoration: BoxDecoration(color: v.fg.withValues(alpha: .7), shape: BoxShape.circle)),
        const SizedBox(width: 5),
        Text(label ?? v.label,
            style: TextStyle(fontSize: MhType.fs2xs, fontWeight: FontWeight.w500, color: v.fg, height: 1.1)),
      ]),
    );
  }
}

class _PulseDot extends StatefulWidget {
  const _PulseDot({required this.color});
  final Color color;
  @override
  State<_PulseDot> createState() => _PulseDotState();
}

class _PulseDotState extends State<_PulseDot> with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(vsync: this, duration: const Duration(milliseconds: 1400));
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MhMotion.reduced(context) || TickerMode.valuesOf(context).enabled == false) {
      _c.stop();
    } else if (!_c.isAnimating) {
      _c.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FadeTransition(
        opacity: Tween(begin: 1.0, end: .35).animate(CurvedAnimation(parent: _c, curve: Curves.easeInOut)),
        child: Container(width: 6, height: 6, decoration: BoxDecoration(color: widget.color, shape: BoxShape.circle)),
      );
}

/// 小标签：引擎名、项目名、模式。
class MetaTag extends StatelessWidget {
  const MetaTag(this.text, {super.key, this.icon});
  final String text;
  final String? icon;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Row(mainAxisSize: MainAxisSize.min, children: [
      if (icon != null) ...[MhIcon(icon!, size: 13, color: c.text3), const SizedBox(width: 4)],
      Flexible(
        child: Text(text,
            maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fs2xs, color: c.text3, height: 1.2)),
      ),
    ]);
  }
}

/// 浮起卡片（白底 + 0.5 描边 + 分层柔光）。
class MhCard extends StatelessWidget {
  const MhCard({super.key, required this.child, this.padding = const EdgeInsets.all(16), this.radius = MhRadius.card, this.color});
  final Widget child;
  final EdgeInsetsGeometry padding;
  final double radius;
  final Color? color;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Container(
      padding: padding,
      decoration: BoxDecoration(
        color: color ?? c.raised,
        borderRadius: BorderRadius.circular(radius),
        border: Border.all(color: c.line, width: .6),
        boxShadow: c.shadowCard,
      ),
      child: child,
    );
  }
}

class SectionHeader extends StatelessWidget {
  const SectionHeader(this.title, {super.key, this.trailing, this.count});
  final String title;
  final Widget? trailing;
  final int? count;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 0, 4, 10),
      child: Row(children: [
        Text(title, style: TextStyle(fontSize: MhType.fsSm, fontWeight: FontWeight.w600, color: c.text2)),
        if (count != null) ...[
          const SizedBox(width: 6),
          Text('$count', style: TextStyle(fontSize: MhType.fsSm, color: c.text4, fontFeatures: const [FontFeature.tabularFigures()])),
        ],
        const Spacer(),
        ?trailing,
      ]),
    );
  }
}

/// 加载骨架：缓慢明暗呼吸；减少动效时静止。
class Skeleton extends StatefulWidget {
  const Skeleton({super.key, this.width, this.height = 12, this.radius = 6});
  final double? width;
  final double height;
  final double radius;
  @override
  State<Skeleton> createState() => _SkeletonState();
}

class _SkeletonState extends State<Skeleton> with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(vsync: this, duration: const Duration(milliseconds: 1100));
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MhMotion.reduced(context) || TickerMode.valuesOf(context).enabled == false) {
      _c.stop();
    } else if (!_c.isAnimating) {
      _c.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return FadeTransition(
      opacity: Tween(begin: 1.0, end: .55).animate(_c),
      child: Container(
        width: widget.width,
        height: widget.height,
        decoration: BoxDecoration(color: c.fillStrong, borderRadius: BorderRadius.circular(widget.radius)),
      ),
    );
  }
}

/// 空态 / 错误态。
class EmptyState extends StatelessWidget {
  const EmptyState({super.key, required this.icon, required this.title, this.body, this.action, this.tone});
  final String icon;
  final String title;
  final String? body;
  final Widget? action;
  final Color? tone;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 32, vertical: 28),
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        Container(
          width: 48,
          height: 48,
          alignment: Alignment.center,
          decoration: BoxDecoration(color: c.isDark ? c.sunken : c.raised, borderRadius: BorderRadius.circular(14), border: Border.all(color: c.line)),
          child: MhIcon(icon, size: 22, color: tone ?? c.text3),
        ),
        const SizedBox(height: 14),
        Text(title, textAlign: TextAlign.center, style: TextStyle(fontSize: MhType.fsLg, fontWeight: FontWeight.w600, color: c.text1)),
        if (body != null) ...[
          const SizedBox(height: 6),
          Text(body!, textAlign: TextAlign.center, style: TextStyle(fontSize: MhType.fsSm, color: c.text3, height: 1.5)),
        ],
        if (action != null) ...[const SizedBox(height: 16), action!],
      ]),
    );
  }
}

enum NoticeTone { info, wait, err, ok }

/// 提示条：符号块 + 文字（不用侧边色条）。
class NoticeBar extends StatelessWidget {
  const NoticeBar({super.key, required this.text, this.tone = NoticeTone.info, this.action, this.onClose});
  final String text;
  final NoticeTone tone;
  final Widget? action;
  final VoidCallback? onClose;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final (fg, bg, sym, glyph) = switch (tone) {
      NoticeTone.info => (c.text2, c.fillHover, c.symGray, 'info'),
      NoticeTone.wait => (c.waitText, c.waitSoft, c.symWait, 'wait'),
      NoticeTone.err => (c.errText, c.errSoft, c.symErr, 'err'),
      NoticeTone.ok => (c.okText, c.okSoft, c.symOk, 'ok'),
    };
    return Semantics(
      liveRegion: true,
      child: Container(
        padding: const EdgeInsets.fromLTRB(10, 10, 12, 10),
        decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(12)),
        child: Row(crossAxisAlignment: CrossAxisAlignment.center, children: [
          Container(
            width: 22,
            height: 22,
            alignment: Alignment.center,
            decoration: BoxDecoration(color: sym, borderRadius: BorderRadius.circular(7)),
            child: glyph == 'info'
                ? const MhIcon('info', size: 15, color: Colors.white, weight: 1.2)
                : StatusGlyph(glyph, size: 13, color: Colors.white),
          ),
          const SizedBox(width: 10),
          Expanded(child: Text(text, style: TextStyle(fontSize: MhType.fsSm, color: fg, height: 1.4))),
          if (action != null) ...[const SizedBox(width: 8), action!],
          if (onClose != null)
            IconCircleButton(icon: 'x', label: '关闭提示', onTap: onClose, size: 32, iconSize: 15, color: fg),
        ]),
      ),
    );
  }
}

/// 筛选胶囊组。选中态是浮起的白色胶囊，弹簧滑动。
class FilterChips<T> extends StatelessWidget {
  const FilterChips({super.key, required this.options, required this.value, required this.onChanged});
  final List<(T, String, int?)> options;
  final T value;
  final ValueChanged<T> onChanged;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(children: [
        for (final (v, label, count) in options)
          Padding(
            padding: const EdgeInsets.only(right: 6),
            child: Pressable(
              onTap: () => onChanged(v),
              haptic: true,
              semanticLabel: '$label${count != null ? ' $count 个' : ''}${v == value ? '，已选中' : ''}',
              child: AnimatedContainer(
                duration: MhMotion.of(context, MhMotion.quick),
                curve: MhMotion.springSnappy,
                height: 34,
                padding: const EdgeInsets.symmetric(horizontal: 13),
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: v == value ? c.primary : (c.isDark ? c.raised : c.bg),
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(color: v == value ? c.primary : c.line, width: .8),
                ),
                child: ExcludeSemantics(
                  child: Row(mainAxisSize: MainAxisSize.min, children: [
                    Text(label,
                        style: TextStyle(
                            fontSize: MhType.fsSm,
                            fontWeight: FontWeight.w500,
                            color: v == value ? c.onPrimary : c.text2)),
                    if (count != null && count > 0) ...[
                      const SizedBox(width: 5),
                      Text('$count',
                          style: TextStyle(
                              fontSize: MhType.fs2xs,
                              color: v == value ? c.onPrimary.withValues(alpha: .7) : c.text4,
                              fontFeatures: const [FontFeature.tabularFigures()])),
                    ],
                  ]),
                ),
              ),
            ),
          ),
      ]),
    );
  }
}

/// 进场动画：淡入 + 轻微上移，弹簧曲线；减少动效时直接显示。
class Appear extends StatelessWidget {
  const Appear({super.key, required this.child, this.delay = 0});
  final Widget child;
  final int delay;
  @override
  Widget build(BuildContext context) {
    if (MhMotion.reduced(context)) return child;
    return TweenAnimationBuilder<double>(
      tween: Tween(begin: 0, end: 1),
      duration: Duration(milliseconds: 420 + delay * 40),
      curve: Interval((delay * 40) / (420 + delay * 40), 1, curve: MhMotion.springSmooth),
      builder: (context, t, child) => Opacity(
        opacity: t,
        child: Transform.translate(offset: Offset(0, (1 - t) * 8), child: child),
      ),
      child: child,
    );
  }
}

/// 底部弹层的标准外壳：抓手 + 标题 + 内容。
Future<T?> showMhSheet<T>(BuildContext context, {required WidgetBuilder builder}) {
  return showModalBottomSheet<T>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    sheetAnimationStyle: MhMotion.reduced(context)
        ? AnimationStyle.noAnimation
        : const AnimationStyle(duration: Duration(milliseconds: 420), curve: MhMotion.springSmooth, reverseDuration: Duration(milliseconds: 240)),
    builder: builder,
  );
}

class SheetFrame extends StatelessWidget {
  const SheetFrame({super.key, required this.title, required this.child, this.trailing, this.subtitle});
  final String title;
  final String? subtitle;
  final Widget child;
  final Widget? trailing;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      const SizedBox(height: 8),
      Center(child: Container(width: 36, height: 5, decoration: BoxDecoration(color: c.fillStrong, borderRadius: BorderRadius.circular(3)))),
      Padding(
        padding: const EdgeInsets.fromLTRB(20, 10, 8, 4),
        child: Row(children: [
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(title, style: TextStyle(fontSize: MhType.fsXl, fontWeight: FontWeight.w600, color: c.text1)),
              if (subtitle != null)
                Padding(padding: const EdgeInsets.only(top: 2), child: Text(subtitle!, style: TextStyle(fontSize: MhType.fsXs, color: c.text3))),
            ]),
          ),
          trailing ?? IconCircleButton(icon: 'x', label: '关闭', onTap: () => Navigator.of(context).maybePop()),
        ]),
      ),
      Flexible(child: child),
    ]);
  }
}

void showToast(BuildContext context, String text) {
  final messenger = ScaffoldMessenger.maybeOf(context);
  if (messenger == null) return;
  final c = context.mh;
  messenger
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(
      behavior: SnackBarBehavior.floating,
      elevation: 0,
      backgroundColor: c.isDark ? c.sunken : c.primary,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
      margin: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      duration: const Duration(seconds: 3),
      content: Text(text, style: TextStyle(color: c.isDark ? c.text1 : c.onPrimary, fontSize: MhType.fsSm)),
    ));
}
