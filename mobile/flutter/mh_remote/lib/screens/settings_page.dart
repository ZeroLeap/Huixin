// 设置：服务器地址、连接模式、取消配对、主题、关于。

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import '../core/protocol.dart';
import '../state/providers.dart';
import '../ui/icons.dart';
import '../ui/tokens.dart';
import '../ui/widgets.dart';
import 'connect_page.dart';

const appVersion = '1.0.0';

class SettingsPage extends ConsumerWidget {
  const SettingsPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.mh;
    final conn = ref.watch(connectionProvider);
    final theme = ref.watch(themeModeProvider);
    final v1 = conn.mode == ProtocolMode.v1;
    return Scaffold(
      backgroundColor: c.chrome,
      body: SafeArea(
        child: ListView(padding: const EdgeInsets.fromLTRB(16, 0, 16, 32), children: [
          Padding(
            padding: const EdgeInsets.only(left: 0, top: 4, bottom: 8),
            child: Row(children: [
              IconCircleButton(icon: 'chevron-left', label: '返回', iconSize: 22, color: c.text1, onTap: () => Navigator.of(context).maybePop()),
              Text('设置', style: TextStyle(fontSize: MhType.fs2xl, fontWeight: FontWeight.w600, color: c.text1)),
            ]),
          ),
          _GroupTitle('连接'),
          _Group(children: [
            _Row(
              icon: conn.isLanPinned ? 'laptop' : 'server',
              title: '连接方式',
              value: conn.isLanPinned ? '局域网直连（指纹锁定）' : '云端中继',
            ),
            _Row(
              icon: 'globe',
              title: '地址',
              value: conn.server == null
                  ? '未设置'
                  : (conn.server!.hasPort ? '${conn.server!.host}:${conn.server!.port}' : conn.server!.host),
            ),
            if (conn.isLanPinned)
              _Row(
                icon: 'shield',
                title: '证书指纹',
                value: shortFingerprint(conn.fingerprint256!),
                onTap: () async {
                  await Clipboard.setData(ClipboardData(text: conn.fingerprint256!));
                  if (context.mounted) showToast(context, '已复制证书 SHA-256 指纹');
                },
              ),
            _Row(
              icon: 'link',
              title: '连接模式',
              valueWidget: Container(
                padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
                decoration: BoxDecoration(color: v1 ? c.waitSoft : c.okSoft, borderRadius: BorderRadius.circular(999)),
                child: Text(v1 ? '兼容模式 v1' : 'v2 完整功能',
                    style: TextStyle(fontSize: MhType.fs2xs, fontWeight: FontWeight.w500, color: v1 ? c.waitText : c.okText)),
              ),
            ),
            _Row(
              icon: 'refresh',
              title: '重新检测服务器版本',
              chevron: true,
              onTap: () async {
                final m = await ref.read(connectionProvider.notifier).redetect();
                if (!context.mounted) return;
                showToast(context, m == null ? '检测失败，请检查网络' : m == conn.mode ? '服务器版本没有变化（${m.id}）' : '已切换到 ${m.id}，请重新配对');
              },
            ),
            _Row(
              icon: 'link',
              title: '扫码配对 / 切换电脑',
              chevron: true,
              onTap: () => scanAndSwitchByQr(context, ref, popOnSuccess: true),
            ),
          ]),
          if (v1)
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 8, 4, 0),
              child: Text('兼容模式：登录 8 小时后过期，App 重启后需要重新配对；不能新建任务，也看不到执行过程。服务器升级到 v2 后点“重新检测”。',
                  style: TextStyle(fontSize: MhType.fs2xs, color: c.text3, height: 1.5)),
            ),
          const SizedBox(height: 22),
          _GroupTitle('外观'),
          _Group(children: [
            Padding(
              padding: const EdgeInsets.all(6),
              child: _Segmented(
                value: theme,
                onChanged: (m) => ref.read(themeModeProvider.notifier).set(m),
                options: const [(ThemeMode.system, '跟随系统', 'monitor'), (ThemeMode.light, '浅色', 'sun'), (ThemeMode.dark, '深色', 'moon')],
              ),
            ),
          ]),
          const SizedBox(height: 22),
          _GroupTitle('这台手机'),
          _Group(children: [
            _Row(
              icon: 'unlock',
              title: '取消配对',
              danger: true,
              onTap: () => _confirmUnpair(context, ref, v1),
            ),
          ]),
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 8, 4, 0),
            child: Text(
                v1 ? '退出当前登录。之后需要在电脑上重新生成配对码。' : '删除这台手机保存的令牌。要让服务器彻底作废它，请在电脑端“设置 › 手机远控 › 已配对的手机”里移除。',
                style: TextStyle(fontSize: MhType.fs2xs, color: c.text3, height: 1.5)),
          ),
          const SizedBox(height: 22),
          _GroupTitle('关于'),
          _Group(children: [
            _Row(
              iconWidget: Container(
                width: 28,
                height: 28,
                alignment: Alignment.center,
                decoration: BoxDecoration(color: const Color(0xFF1C1B1E), borderRadius: BorderRadius.circular(8)),
                child: const MhMark(size: 18, color: Colors.white),
              ),
              title: '彗心',
              value: '版本 $appVersion',
            ),
            const _Row(icon: 'shield', title: '数据', value: '任务在电脑上执行'),
          ]),
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 8, 4, 0),
            child: Text('手机只显示电脑共享的内容。令牌保存在系统安全存储里，消息内容不会存到手机。',
                style: TextStyle(fontSize: MhType.fs2xs, color: c.text3, height: 1.5)),
          ),
        ]),
      ),
    );
  }

  Future<void> _confirmUnpair(BuildContext context, WidgetRef ref, bool v1) async {
    final c = context.mh;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('取消配对？', style: TextStyle(fontSize: MhType.fsXl, fontWeight: FontWeight.w600, color: c.text1)),
        content: Text(v1 ? '会退出当前登录。' : '会删除这台手机上的令牌，下次需要重新输入配对码。',
            style: TextStyle(fontSize: MhType.fsSm, color: c.text2, height: 1.5)),
        actionsPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
        actions: [
          MhButton(label: '保留', tone: ButtonTone.ghost, onTap: () => Navigator.of(ctx).pop(false)),
          MhButton(label: '取消配对', tone: ButtonTone.danger, onTap: () => Navigator.of(ctx).pop(true)),
        ],
      ),
    );
    if (ok != true || !context.mounted) return;
    Navigator.of(context).popUntil((r) => r.isFirst);
    await ref.read(connectionProvider.notifier).unpair();
  }
}

class _GroupTitle extends StatelessWidget {
  const _GroupTitle(this.text);
  final String text;
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
        child: Text(text, style: TextStyle(fontSize: MhType.fsXs, fontWeight: FontWeight.w600, color: context.mh.text3)),
      );
}

class _Group extends StatelessWidget {
  const _Group({required this.children});
  final List<Widget> children;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Container(
      decoration: BoxDecoration(
        color: c.raised,
        borderRadius: BorderRadius.circular(MhRadius.card),
        border: Border.all(color: c.line, width: .6),
        boxShadow: c.shadowCard,
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(children: [
        for (var i = 0; i < children.length; i++) ...[
          if (i > 0) Padding(padding: const EdgeInsets.only(left: 54), child: Divider(height: .6, thickness: .6, color: c.line)),
          children[i],
        ],
      ]),
    );
  }
}

class _Row extends StatelessWidget {
  const _Row({this.icon, this.iconWidget, required this.title, this.value, this.valueWidget, this.onTap, this.chevron = false, this.danger = false});
  final String? icon;
  final Widget? iconWidget;
  final String title;
  final String? value;
  final Widget? valueWidget;
  final VoidCallback? onTap;
  final bool chevron;
  final bool danger;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final row = Container(
      constraints: const BoxConstraints(minHeight: 52),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      child: Row(children: [
        iconWidget ??
            Container(
              width: 28,
              height: 28,
              alignment: Alignment.center,
              decoration: BoxDecoration(color: danger ? c.errSoft : (c.isDark ? c.sunken : c.chrome), borderRadius: BorderRadius.circular(8)),
              child: MhIcon(icon ?? 'info', size: 16, color: danger ? c.errText : c.text2),
            ),
        const SizedBox(width: 12),
        Text(title, style: TextStyle(fontSize: MhType.fsMd, color: danger ? c.errText : c.text1)),
        const SizedBox(width: 16),
        Expanded(
          child: value != null
              ? Text(value!, maxLines: 1, overflow: TextOverflow.ellipsis, textAlign: TextAlign.right, style: TextStyle(fontSize: MhType.fsSm, color: c.text3))
              : Align(alignment: Alignment.centerRight, child: valueWidget ?? const SizedBox.shrink()),
        ),
        if (chevron) ...[const SizedBox(width: 4), MhIcon('chevron-right', size: 16, color: c.text4)],
      ]),
    );
    if (onTap == null) return Semantics(label: '$title ${value ?? ''}', child: ExcludeSemantics(child: row));
    return Pressable(onTap: onTap, scale: .99, pressedColor: c.fillPress, semanticLabel: title, child: row);
  }
}

class _Segmented<T> extends StatelessWidget {
  const _Segmented({required this.value, required this.onChanged, required this.options});
  final T value;
  final ValueChanged<T> onChanged;
  final List<(T, String, String)> options;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final index = options.indexWhere((o) => o.$1 == value).clamp(0, options.length - 1);
    return Container(
      height: 44,
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(color: c.isDark ? c.inset : c.sunken, borderRadius: BorderRadius.circular(11)),
      child: LayoutBuilder(builder: (context, box) {
        final w = box.maxWidth / options.length;
        return Stack(children: [
          AnimatedPositioned(
            duration: MhMotion.of(context, const Duration(milliseconds: 420)),
            curve: MhMotion.springSnappy,
            left: w * index,
            top: 0,
            bottom: 0,
            width: w,
            child: Container(
              decoration: BoxDecoration(
                color: c.isDark ? c.sunken : c.bg,
                borderRadius: BorderRadius.circular(8),
                boxShadow: c.shadowCard,
                border: Border.all(color: c.line, width: .5),
              ),
            ),
          ),
          Row(children: [
            for (final (v, label, icon) in options)
              Expanded(
                child: Pressable(
                  onTap: () => onChanged(v),
                  haptic: true,
                  semanticLabel: '$label${v == value ? '，已选中' : ''}',
                  child: ExcludeSemantics(
                    child: Center(
                      child: Row(mainAxisSize: MainAxisSize.min, children: [
                        MhIcon(icon, size: 15, color: v == value ? c.text1 : c.text3),
                        const SizedBox(width: 6),
                        Text(label,
                            style: TextStyle(fontSize: MhType.fsSm, fontWeight: v == value ? FontWeight.w600 : FontWeight.w400, color: v == value ? c.text1 : c.text3)),
                      ]),
                    ),
                  ),
                ),
              ),
          ]),
        ]);
      }),
    );
  }
}
