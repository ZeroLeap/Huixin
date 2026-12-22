// 审批卡与 MCP 表单卡。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import '../core/protocol.dart';
import '../core/remote_client.dart';
import '../state/providers.dart';
import '../ui/icons.dart';
import '../ui/tokens.dart';
import '../ui/widgets.dart';

class _RequestShell extends StatelessWidget {
  const _RequestShell({required this.title, required this.child, required this.pending, this.subtitle, this.statusText});
  final String title;
  final String? subtitle;
  final Widget child;
  final bool pending;
  final String? statusText;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Container(
      decoration: BoxDecoration(
        color: c.raised,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: pending ? c.wait.withValues(alpha: .45) : c.line, width: pending ? 1 : .6),
        boxShadow: c.shadowCard,
      ),
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Container(
            width: 26,
            height: 26,
            alignment: Alignment.center,
            decoration: BoxDecoration(color: pending ? c.symWait : c.symGray, borderRadius: BorderRadius.circular(8)),
            child: StatusGlyph(pending ? 'wait' : 'ok', size: 15, color: Colors.white),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(title, style: TextStyle(fontSize: MhType.fsMd, fontWeight: FontWeight.w600, color: c.text1)),
              if (subtitle != null)
                Text(subtitle!, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fs2xs, color: c.text3)),
            ]),
          ),
          if (statusText != null)
            Container(
              height: 22,
              padding: const EdgeInsets.symmetric(horizontal: 8),
              alignment: Alignment.center,
              decoration: BoxDecoration(color: c.fillStrong, borderRadius: BorderRadius.circular(999)),
              child: Text(statusText!, style: TextStyle(fontSize: MhType.fs2xs, color: c.text2)),
            ),
        ]),
        const SizedBox(height: 12),
        child,
      ]),
    );
  }
}

class _DesktopOnly extends StatelessWidget {
  const _DesktopOnly(this.text);
  final String text;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(color: c.fillHover, borderRadius: BorderRadius.circular(12)),
      child: Row(children: [
        Container(
          width: 30,
          height: 30,
          alignment: Alignment.center,
          decoration: BoxDecoration(color: c.isDark ? c.sunken : c.bg, borderRadius: BorderRadius.circular(9), border: Border.all(color: c.line)),
          child: MhIcon('laptop', size: 17, color: c.text2),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('请回电脑处理', style: TextStyle(fontSize: MhType.fsSm, fontWeight: FontWeight.w600, color: c.text1)),
            const SizedBox(height: 2),
            Text(text, style: TextStyle(fontSize: MhType.fs2xs, color: c.text3, height: 1.4)),
          ]),
        ),
      ]),
    );
  }
}

/// 审批卡：nativeOptions 优先，否则 decisions；requiresDesktop 时只显示“请回电脑处理”。
class ApprovalCardView extends ConsumerWidget {
  const ApprovalCardView({super.key, required this.card, required this.session, required this.writable});
  final ApprovalCard card;
  final SessionSummary session;
  final bool writable;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.mh;
    final key = 'approval:${card.id}';
    final busy = ref.watch(commandProvider.select((s) => s.submitting.contains(key)));
    final now = ref.watch(clockProvider)();
    final waitElapsed = card.pending ? formatElapsed(card.approvalRequestedAt, now) : null;
    final detail = card.command.isNotEmpty ? card.command : card.reason;
    Widget body;
    if (!card.pending) {
      body = Text('请求已结束', style: TextStyle(fontSize: MhType.fsXs, color: c.text3));
    } else if (card.requiresDesktop) {
      body = const _DesktopOnly('这是高权限或需要在电脑上确认的操作，手机不能代为批准或拒绝。');
    } else {
      final options = <(String label, Map<String, Object?> payload, ButtonTone tone)>[];
      if (card.nativeOptions.isNotEmpty) {
        for (final o in card.nativeOptions) {
          final reject = o.kind.contains('reject') || o.kind.contains('deny');
          options.add((o.name.isEmpty ? o.optionId : o.name, {'requestId': card.id, 'optionId': o.optionId}, reject ? ButtonTone.secondary : ButtonTone.primary));
        }
      } else {
        for (final d in card.decisions) {
          options.add((decisionLabels[d] ?? d, {'requestId': card.id, 'decision': d}, d == 'allow_once' ? ButtonTone.primary : ButtonTone.secondary));
        }
      }
      if (options.isEmpty) {
        body = const _DesktopOnly('这个智能体没有提供手机端可用的选项。');
      } else {
        body = Wrap(spacing: 8, runSpacing: 8, children: [
          for (final (label, payload, tone) in options)
            MhButton(
              label: label,
              tone: tone,
              height: 40,
              busy: busy && tone == ButtonTone.primary,
              onTap: writable && !busy
                  ? () => submitCommand(context, ref, key, 'respondApproval', session, payload)
                  : null,
            ),
        ]);
      }
    }
    final subParts = [
      if (card.action.isNotEmpty) card.action,
      if (waitElapsed != null) '已等待 $waitElapsed',
    ];
    return _RequestShell(
      title: '需要你的审批',
      subtitle: subParts.isNotEmpty ? subParts.join(' · ') : null,
      pending: card.pending,
      statusText: card.pending ? null : statusLabel(card.status),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (detail.isNotEmpty) ...[
          Container(
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
            decoration: BoxDecoration(color: c.isDark ? c.inset : c.sunken, borderRadius: BorderRadius.circular(10)),
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Text(detail,
                  style: TextStyle(fontFamily: MhType.mono, fontFamilyFallback: MhType.monoFallback, fontSize: 13, color: c.text1, height: 1.5)),
            ),
          ),
          if (card.command.isNotEmpty && card.reason.isNotEmpty) ...[
            const SizedBox(height: 8),
            Text(card.reason, style: TextStyle(fontSize: MhType.fsXs, color: c.text2, height: 1.5)),
          ],
          const SizedBox(height: 12),
        ],
        body,
        if (card.pending && !card.requiresDesktop && !writable) ...[
          const SizedBox(height: 8),
          Text('电脑离线或数据未更新，暂时不能操作。', style: TextStyle(fontSize: MhType.fs2xs, color: c.text3)),
        ],
      ]),
    );
  }
}

/// MCP 表单卡：只支持 CONTRACT 定义的子集；其他情况提示回电脑。
class InteractionCardView extends ConsumerStatefulWidget {
  const InteractionCardView({super.key, required this.card, required this.session, required this.writable});
  final InteractionCard card;
  final SessionSummary session;
  final bool writable;
  @override
  ConsumerState<InteractionCardView> createState() => _InteractionCardViewState();
}

class _InteractionCardViewState extends ConsumerState<InteractionCardView> {
  final _values = <String, Object?>{};
  final _errors = <String, String>{};
  final _text = <String, TextEditingController>{};

  @override
  void dispose() {
    for (final t in _text.values) {
      t.dispose();
    }
    super.dispose();
  }

  Map<String, dynamic> get _schema => widget.card.requestedSchema ?? const {};
  Map<String, dynamic> get _props => (_schema['properties'] as Map? ?? const {}).cast<String, dynamic>();
  List<String> get _required => (_schema['required'] as List? ?? const []).whereType<String>().toList();

  bool _validate() {
    _errors.clear();
    for (final e in _props.entries) {
      final p = (e.value as Map).cast<String, dynamic>();
      Object? v = _values[e.key];
      if (p['type'] == 'number' || p['type'] == 'integer') {
        final raw = _text[e.key]?.text.trim() ?? '';
        if (raw.isEmpty) {
          v = null;
        } else {
          final n = num.tryParse(raw);
          if (n == null) {
            _errors[e.key] = '请输入数字';
            continue;
          }
          v = p['type'] == 'integer' && n == n.roundToDouble() ? n.toInt() : n;
        }
        _values[e.key] = v;
      } else if (p['type'] == 'string' && p['enum'] == null) {
        v = _text[e.key]?.text ?? '';
        _values[e.key] = v;
      }
      final err = validateFormValue(p, v, required: _required.contains(e.key));
      if (err != null) _errors[e.key] = err;
    }
    setState(() {});
    return _errors.isEmpty;
  }

  Map<String, Object?> _content() {
    final out = <String, Object?>{};
    for (final e in _props.entries) {
      final v = _values[e.key];
      if (v == null || (v is String && v.isEmpty) || (v is List && v.isEmpty)) continue;
      out[e.key] = v;
    }
    return out;
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final card = widget.card;
    final key = 'interaction:${card.id}';
    final busy = ref.watch(commandProvider.select((s) => s.submitting.contains(key)));
    final title = card.serverName.isNotEmpty ? '${card.serverName} 需要信息' : '需要你补充信息';
    Widget body;
    if (!card.pending) {
      body = Text('请求已结束', style: TextStyle(fontSize: MhType.fsXs, color: c.text3));
    } else if (!interactionAnswerable(card)) {
      body = _DesktopOnly(card.kind == 'mcpForm'
          ? '这个表单包含手机不支持的字段规则，手机不会代填。'
          : '这类请求（如打开链接、授权）需要在电脑上完成。');
    } else {
      final enabled = widget.writable && !busy;
      body = Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        for (final e in _props.entries) ...[
          _field(e.key, (e.value as Map).cast<String, dynamic>(), enabled),
          const SizedBox(height: 12),
        ],
        Row(children: [
          Expanded(
            child: MhButton(
              label: '提交',
              tone: ButtonTone.primary,
              height: 42,
              expand: true,
              busy: busy,
              onTap: enabled
                  ? () {
                      if (!_validate()) return;
                      submitCommand(context, ref, key, 'respondInteraction', widget.session,
                          {'requestId': card.id, 'action': 'accept', 'content': _content()});
                    }
                  : null,
            ),
          ),
          const SizedBox(width: 8),
          MhButton(
            label: '拒绝',
            height: 42,
            onTap: enabled
                ? () => submitCommand(context, ref, key, 'respondInteraction', widget.session, {'requestId': card.id, 'action': 'decline'})
                : null,
          ),
          const SizedBox(width: 8),
          MhButton(
            label: '取消',
            tone: ButtonTone.ghost,
            height: 42,
            onTap: enabled
                ? () => submitCommand(context, ref, key, 'respondInteraction', widget.session, {'requestId': card.id, 'action': 'cancel'})
                : null,
          ),
        ]),
      ]);
    }
    return _RequestShell(
      title: title,
      pending: card.pending,
      statusText: card.pending ? null : statusLabel(card.status),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (card.message.isNotEmpty) ...[
          Text(card.message, style: TextStyle(fontSize: MhType.fsSm, color: c.text1, height: 1.55)),
          const SizedBox(height: 12),
        ],
        body,
      ]),
    );
  }

  Widget _label(String name, Map<String, dynamic> p) {
    final c = context.mh;
    final req = _required.contains(name);
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Text.rich(TextSpan(children: [
        TextSpan(text: (p['title'] as String?) ?? name, style: TextStyle(fontSize: MhType.fsXs, fontWeight: FontWeight.w500, color: c.text1)),
        if (req) TextSpan(text: '  必填', style: TextStyle(fontSize: MhType.fs2xs, color: c.text3)),
      ])),
    );
  }

  Widget _help(String name, Map<String, dynamic> p) {
    final c = context.mh;
    final err = _errors[name];
    final desc = p['description'] as String?;
    if (err == null && desc == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 5),
      child: Text(err ?? desc!, style: TextStyle(fontSize: MhType.fs2xs, color: err != null ? c.errText : c.text3, height: 1.4)),
    );
  }

  Widget _choice(String label, bool selected, VoidCallback? onTap, {bool multi = false}) {
    final c = context.mh;
    return Pressable(
      onTap: onTap,
      semanticLabel: '$label${selected ? '，已选' : ''}',
      child: AnimatedContainer(
        duration: MhMotion.of(context, MhMotion.press),
        constraints: const BoxConstraints(minHeight: 40),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        decoration: BoxDecoration(
          color: selected ? c.accentSoft : (c.isDark ? c.sunken : c.bg),
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: selected ? c.accent : c.lineInput, width: selected ? 1.2 : .8),
        ),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          if (multi || selected) ...[
            MhIcon(selected ? 'check' : 'plus', size: 14, color: selected ? c.accentText : c.text3),
            const SizedBox(width: 6),
          ],
          Flexible(child: Text(label, style: TextStyle(fontSize: MhType.fsSm, color: selected ? c.accentText : c.text1))),
        ]),
      ),
    );
  }

  Widget _field(String name, Map<String, dynamic> p, bool enabled) {
    final c = context.mh;
    final type = p['type'];
    Widget control;
    if (type == 'boolean') {
      final v = _values[name] as bool?;
      control = Wrap(spacing: 8, children: [
        _choice('是', v == true, enabled ? () => setState(() => _values[name] = v == true ? null : true) : null),
        _choice('否', v == false, enabled ? () => setState(() => _values[name] = v == false ? null : false) : null),
      ]);
    } else if (type == 'string' && p['enum'] is List) {
      final options = (p['enum'] as List).cast<String>();
      final names = (p['enumNames'] as List?)?.cast<String>();
      control = Wrap(spacing: 8, runSpacing: 8, children: [
        for (var i = 0; i < options.length; i++)
          _choice(names?[i] ?? options[i], _values[name] == options[i],
              enabled ? () => setState(() => _values[name] = _values[name] == options[i] ? null : options[i]) : null),
      ]);
    } else if (type == 'array') {
      final options = ((p['items'] as Map)['enum'] as List).cast<String>();
      final selected = (_values[name] as List<String>?) ?? const <String>[];
      control = Wrap(spacing: 8, runSpacing: 8, children: [
        for (final o in options)
          _choice(o, selected.contains(o), enabled
              ? () => setState(() {
                    final next = [...selected];
                    next.contains(o) ? next.remove(o) : next.add(o);
                    _values[name] = next;
                  })
              : null, multi: true),
      ]);
    } else {
      final ctl = _text.putIfAbsent(name, TextEditingController.new);
      final numeric = type == 'number' || type == 'integer';
      final hint = numeric
          ? [if (p['minimum'] != null) '≥ ${p['minimum']}', if (p['maximum'] != null) '≤ ${p['maximum']}'].join('，')
          : p['format'] == 'email'
              ? 'name@example.com'
              : p['format'] == 'date'
                  ? '2026-10-24'
                  : '';
      control = Container(
        constraints: const BoxConstraints(minHeight: 44),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        decoration: BoxDecoration(
          color: c.isDark ? c.sunken : c.bg,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: _errors.containsKey(name) ? c.err : c.lineInput, width: .9),
        ),
        child: TextField(
          controller: ctl,
          enabled: enabled,
          maxLength: (p['maxLength'] as num?)?.toInt(),
          keyboardType: numeric
              ? TextInputType.numberWithOptions(decimal: type == 'number', signed: true)
              : p['format'] == 'email'
                  ? TextInputType.emailAddress
                  : p['format'] == 'uri'
                      ? TextInputType.url
                      : TextInputType.text,
          minLines: 1,
          maxLines: numeric ? 1 : 4,
          style: TextStyle(fontSize: MhType.fsMd, color: c.text1),
          decoration: InputDecoration(
            isCollapsed: true,
            border: InputBorder.none,
            counterText: '',
            hintText: hint.isEmpty ? null : hint,
            hintStyle: TextStyle(color: c.text4, fontSize: MhType.fsMd),
          ),
        ),
      );
    }
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [_label(name, p), control, _help(name, p)]);
  }
}

/// 统一的指令发送入口：生成 UUID、只发一次、按结果提示。
Future<SendOutcome> submitCommand(
  BuildContext context,
  WidgetRef ref,
  String key,
  String type,
  SessionSummary session,
  Map<String, Object?> payload,
) async {
  final ctl = ref.read(commandProvider.notifier);
  final outcome = await ctl.submit(
    key,
    CommandRequest(
      clientRequestId: ctl.newRequestId(),
      type: type,
      sessionId: session.id,
      generation: session.generation,
      payload: payload,
    ),
  );
  if (!context.mounted) return outcome;
  if (outcome.unknown) {
    showToast(context, unknownResultMessage);
  } else if (outcome.error != null) {
    showToast(context, outcome.error!);
  }
  return outcome;
}
