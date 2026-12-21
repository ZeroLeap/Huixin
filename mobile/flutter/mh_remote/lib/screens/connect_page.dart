// 连接页：服务器地址 → 配对码（10 位分段输入）。

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import '../core/protocol.dart';
import '../state/providers.dart';
import '../ui/icons.dart';
import '../ui/tokens.dart';
import '../ui/widgets.dart';

class ConnectPage extends ConsumerWidget {
  const ConnectPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final s = ref.watch(connectionProvider);
    final c = context.mh;
    final step = s.phase == ConnPhase.needCode ? 1 : 0;
    return Scaffold(
      backgroundColor: c.isDark ? c.chrome : c.bg,
      body: SafeArea(
        child: LayoutBuilder(
          builder: (context, box) => SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(24, 0, 24, 24),
            child: ConstrainedBox(
              constraints: BoxConstraints(minHeight: box.maxHeight - 24),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                SizedBox(height: box.maxHeight > 700 ? 72 : 36),
                const _Brand(),
                const SizedBox(height: 40),
                AnimatedSwitcher(
                  duration: MhMotion.of(context, const Duration(milliseconds: 380)),
                  switchInCurve: MhMotion.springSmooth,
                  switchOutCurve: Curves.easeIn,
                  transitionBuilder: (child, a) => FadeTransition(
                    opacity: a,
                    child: SlideTransition(position: Tween(begin: const Offset(.04, 0), end: Offset.zero).animate(a), child: child),
                  ),
                  child: step == 0 ? const _ServerStep(key: ValueKey('server')) : const _CodeStep(key: ValueKey('code')),
                ),
              ]),
            ),
          ),
        ),
      ),
    );
  }
}

class _Brand extends StatelessWidget {
  const _Brand();
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Container(
        width: 52,
        height: 52,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: const Color(0xFF141413),
          borderRadius: BorderRadius.circular(14),
          border: c.isDark ? Border.all(color: c.lineStrong, width: 1) : null,
          boxShadow: c.shadowCard,
        ),
        child: const MhMark(size: 32, color: Colors.white),
      ),
      const SizedBox(height: 20),
      Text('彗心随行', style: TextStyle(fontSize: MhType.fs3xl, fontWeight: FontWeight.w600, color: c.text1, height: 1.2)),
      const SizedBox(height: 6),
      Text('在手机上查看电脑里的智能体任务，处理审批。', style: TextStyle(fontSize: MhType.fsMd, color: c.text3, height: 1.5)),
    ]);
  }
}

class _StepLabel extends StatelessWidget {
  const _StepLabel(this.index, this.text);
  final int index;
  final String text;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Row(children: [
      Text('$index / 2', style: TextStyle(fontSize: MhType.fs2xs, color: c.text4, fontFeatures: const [FontFeature.tabularFigures()])),
      const SizedBox(width: 8),
      Text(text, style: TextStyle(fontSize: MhType.fsSm, fontWeight: FontWeight.w600, color: c.text2)),
    ]);
  }
}

class _ServerStep extends ConsumerStatefulWidget {
  const _ServerStep({super.key});
  @override
  ConsumerState<_ServerStep> createState() => _ServerStepState();
}

class _ServerStepState extends ConsumerState<_ServerStep> {
  late final TextEditingController _ctl = TextEditingController(text: ref.read(connectionProvider).server?.toString() ?? '');

  @override
  void dispose() {
    _ctl.dispose();
    super.dispose();
  }

  void _submit() => ref.read(connectionProvider.notifier).submitServer(_ctl.text);

  @override
  Widget build(BuildContext context) {
    final s = ref.watch(connectionProvider);
    final c = context.mh;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      const _StepLabel(1, '服务器地址'),
      const SizedBox(height: 12),
      _Field(
        controller: _ctl,
        hint: 'relay.example.com',
        prefix: 'https://',
        error: s.error != null,
        keyboardType: TextInputType.url,
        onSubmitted: (_) => _submit(),
        onChanged: (_) {
          if (s.error != null) ref.read(connectionProvider.notifier).clearError();
        },
      ),
      const SizedBox(height: 8),
      AnimatedSize(
        duration: MhMotion.of(context, MhMotion.quick),
        curve: MhMotion.springSmooth,
        child: s.error == null
            ? Text('电脑端“设置 › 手机远控”里能看到这个地址。', style: TextStyle(fontSize: MhType.fsXs, color: c.text3, height: 1.5))
            : Text(s.error!, style: TextStyle(fontSize: MhType.fsXs, color: c.errText, height: 1.5)),
      ),
      const SizedBox(height: 24),
      MhButton(label: '下一步', tone: ButtonTone.primary, expand: true, height: 50, busy: s.busy, onTap: _submit),
    ]);
  }
}

class _Field extends StatelessWidget {
  const _Field({required this.controller, required this.hint, this.prefix, this.error = false, this.onSubmitted, this.onChanged, this.keyboardType});
  final TextEditingController controller;
  final String hint;
  final String? prefix;
  final bool error;
  final ValueChanged<String>? onSubmitted;
  final ValueChanged<String>? onChanged;
  final TextInputType? keyboardType;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Container(
      height: 52,
      padding: const EdgeInsets.symmetric(horizontal: 14),
      decoration: BoxDecoration(
        color: c.isDark ? c.raised : c.bg,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: error ? c.err : c.lineInput, width: error ? 1.2 : .9),
      ),
      child: Row(children: [
        if (prefix != null) Text(prefix!, style: TextStyle(fontSize: MhType.fsLg, color: c.text4)),
        Expanded(
          child: TextField(
            controller: controller,
            autocorrect: false,
            enableSuggestions: false,
            keyboardType: keyboardType,
            textInputAction: TextInputAction.go,
            onSubmitted: onSubmitted,
            onChanged: onChanged,
            style: TextStyle(fontSize: MhType.fsLg, color: c.text1),
            decoration: InputDecoration(
              isCollapsed: true,
              border: InputBorder.none,
              hintText: hint,
              hintStyle: TextStyle(color: c.text4, fontSize: MhType.fsLg),
            ),
          ),
        ),
      ]),
    );
  }
}

class _CodeStep extends ConsumerStatefulWidget {
  const _CodeStep({super.key});
  @override
  ConsumerState<_CodeStep> createState() => _CodeStepState();
}

class _CodeStepState extends ConsumerState<_CodeStep> {
  String _code = '';

  Future<void> _submit() async {
    if (_code.length != pairingLength) return;
    await ref.read(connectionProvider.notifier).submitCode(_code);
  }

  @override
  Widget build(BuildContext context) {
    final s = ref.watch(connectionProvider);
    final c = context.mh;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      const _StepLabel(2, '配对码'),
      const SizedBox(height: 6),
      Row(children: [
        Expanded(
          child: Text(s.server?.host ?? '',
              maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fsSm, color: c.text3)),
        ),
        const SizedBox(width: 8),
        _ModeTag(mode: s.mode),
        Pressable(
          onTap: s.busy ? null : () => ref.read(connectionProvider.notifier).editServer(),
          semanticLabel: '更改服务器地址',
          child: Container(
            height: 44,
            padding: const EdgeInsets.only(left: 12),
            alignment: Alignment.center,
            child: Text('更改', style: TextStyle(fontSize: MhType.fsSm, color: c.accentText, fontWeight: FontWeight.w500)),
          ),
        ),
      ]),
      if (s.notice != null) ...[const SizedBox(height: 8), NoticeBar(text: s.notice!, tone: NoticeTone.wait)],
      const SizedBox(height: 14),
      PairingCodeInput(
        enabled: !s.busy,
        error: s.error != null,
        onChanged: (v) {
          setState(() => _code = v);
          if (s.error != null) ref.read(connectionProvider.notifier).clearError();
        },
        onCompleted: (_) => _submit(),
      ),
      const SizedBox(height: 10),
      AnimatedSize(
        duration: MhMotion.of(context, MhMotion.quick),
        curve: MhMotion.springSmooth,
        child: s.error == null
            ? Text('在电脑端“设置 › 手机远控”点“生成配对码”，5 分钟内有效。',
                style: TextStyle(fontSize: MhType.fsXs, color: c.text3, height: 1.5))
            : Text(s.error!, style: TextStyle(fontSize: MhType.fsXs, color: c.errText, height: 1.5)),
      ),
      const SizedBox(height: 24),
      MhButton(
        label: '配对',
        tone: ButtonTone.primary,
        expand: true,
        height: 50,
        busy: s.busy,
        onTap: _code.length == pairingLength ? _submit : null,
      ),
      if (s.mode == ProtocolMode.v1) ...[
        const SizedBox(height: 14),
        Text('这台服务器还是 v1，App 以兼容模式运行：只能查看共享任务和处理审批，登录 8 小时后需要重新配对。',
            style: TextStyle(fontSize: MhType.fsXs, color: c.text3, height: 1.55)),
      ],
    ]);
  }
}

class _ModeTag extends StatelessWidget {
  const _ModeTag({this.mode});
  final ProtocolMode? mode;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    if (mode == null) return const SizedBox.shrink();
    final v1 = mode == ProtocolMode.v1;
    return Container(
      height: 22,
      padding: const EdgeInsets.symmetric(horizontal: 8),
      alignment: Alignment.center,
      decoration: BoxDecoration(color: v1 ? c.waitSoft : c.okSoft, borderRadius: BorderRadius.circular(999)),
      child: Text(v1 ? '兼容模式 v1' : 'v2', style: TextStyle(fontSize: MhType.fs2xs, fontWeight: FontWeight.w500, color: v1 ? c.waitText : c.okText)),
    );
  }
}

/// 10 位配对码输入：一个隐藏的输入框 + 两组各 5 格的大号显示。
/// 自动大写；粘贴整段（含空格、连字符）会被识别并只保留配对码字符；常显“粘贴”按钮。
class PairingCodeInput extends StatefulWidget {
  const PairingCodeInput({super.key, required this.onChanged, this.onCompleted, this.enabled = true, this.error = false});
  final ValueChanged<String> onChanged;
  final ValueChanged<String>? onCompleted;
  final bool enabled;
  final bool error;
  @override
  State<PairingCodeInput> createState() => PairingCodeInputState();
}

class PairingCodeInputState extends State<PairingCodeInput> {
  final controller = TextEditingController();
  final focus = FocusNode();

  @override
  void initState() {
    super.initState();
    focus.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    controller.dispose();
    focus.dispose();
    super.dispose();
  }

  void setCode(String raw) {
    final v = normalizePairingInput(raw);
    controller.value = TextEditingValue(text: v, selection: TextSelection.collapsed(offset: v.length));
    _changed(v);
  }

  void _changed(String v) {
    widget.onChanged(v);
    setState(() {});
    if (v.length == pairingLength) {
      HapticFeedback.lightImpact();
      widget.onCompleted?.call(v);
    }
  }

  Future<void> _paste() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    if (data?.text != null) setCode(data!.text!);
    focus.requestFocus();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final text = controller.text;
    Widget cell(int i) {
      final ch = i < text.length ? text[i] : '';
      final active = focus.hasFocus && (i == text.length || (i == pairingLength - 1 && text.length == pairingLength));
      return Expanded(
        child: AnimatedContainer(
          duration: MhMotion.of(context, MhMotion.press),
          height: 54,
          margin: const EdgeInsets.symmetric(horizontal: 2.5),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: c.isDark ? c.raised : c.bg,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: widget.error ? c.err : active ? c.accent : (ch.isEmpty ? c.lineInput : c.lineStrong),
              width: active || widget.error ? 1.4 : .9,
            ),
            boxShadow: active ? [BoxShadow(color: c.accentSoft, blurRadius: 0, spreadRadius: 3)] : null,
          ),
          child: AnimatedSwitcher(
            duration: MhMotion.of(context, const Duration(milliseconds: 260)),
            transitionBuilder: (child, a) => ScaleTransition(scale: Tween(begin: .6, end: 1.0).animate(CurvedAnimation(parent: a, curve: MhMotion.springBouncy)), child: FadeTransition(opacity: a, child: child)),
            child: Text(
              ch,
              key: ValueKey('$i$ch'),
              style: TextStyle(
                fontSize: 22,
                fontWeight: FontWeight.w600,
                color: c.text1,
                fontFamily: MhType.mono,
                fontFamilyFallback: MhType.monoFallback,
              ),
            ),
          ),
        ),
      );
    }

    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Semantics(
        label: '配对码，已输入 ${text.length} 位，共 10 位',
        textField: true,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: widget.enabled ? () => focus.requestFocus() : null,
          child: Stack(children: [
            // 隐藏的真实输入框：承担键盘、粘贴、删除。
            Positioned.fill(
              child: Opacity(
                opacity: 0,
                child: TextField(
                  key: const Key('pairing-code-field'),
                  controller: controller,
                  focusNode: focus,
                  enabled: widget.enabled,
                  autofocus: true,
                  showCursor: false,
                  enableInteractiveSelection: false,
                  autocorrect: false,
                  enableSuggestions: false,
                  keyboardType: TextInputType.visiblePassword,
                  textCapitalization: TextCapitalization.characters,
                  inputFormatters: [PairingCodeFormatter()],
                  onChanged: _changed,
                ),
              ),
            ),
            IgnorePointer(
              child: Row(children: [
                for (var i = 0; i < 5; i++) cell(i),
                Container(width: 10, height: 2, margin: const EdgeInsets.symmetric(horizontal: 3), color: c.text4),
                for (var i = 5; i < 10; i++) cell(i),
              ]),
            ),
          ]),
        ),
      ),
      const SizedBox(height: 4),
      Row(mainAxisAlignment: MainAxisAlignment.end, children: [
        if (text.isNotEmpty)
          MhButton(label: '清空', tone: ButtonTone.ghost, height: 40, onTap: widget.enabled ? () => setCode('') : null),
        MhButton(label: '粘贴', icon: 'copy', tone: ButtonTone.ghost, height: 40, onTap: widget.enabled ? _paste : null),
      ]),
    ]);
  }
}

class PairingCodeFormatter extends TextInputFormatter {
  @override
  TextEditingValue formatEditUpdate(TextEditingValue oldValue, TextEditingValue newValue) {
    final v = normalizePairingInput(newValue.text);
    return TextEditingValue(text: v, selection: TextSelection.collapsed(offset: v.length));
  }
}
