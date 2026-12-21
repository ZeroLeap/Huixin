// 任务详情：消息流、执行过程、审批与表单、回执、底部输入舱。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import '../core/protocol.dart';
import '../core/remote_client.dart';
import '../state/providers.dart';
import '../ui/icons.dart';
import '../ui/markdown_view.dart';
import '../ui/tokens.dart';
import '../ui/widgets.dart';
import 'execution_view.dart';
import 'request_cards.dart';

class SessionPage extends ConsumerStatefulWidget {
  const SessionPage({super.key, required this.sessionId, this.initialTitle = ''});
  final String sessionId;
  final String initialTitle;
  @override
  ConsumerState<SessionPage> createState() => _SessionPageState();
}

class _SessionPageState extends ConsumerState<SessionPage> {
  final _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_onScroll);
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  // 列表是反向的（最新在底部，offset 0）。滚到顶部附近时加载更早消息。
  void _onScroll() {
    if (_scroll.position.pixels > _scroll.position.maxScrollExtent - 400) {
      ref.read(sessionProvider(widget.sessionId).notifier).loadOlder();
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final st = ref.watch(sessionProvider(widget.sessionId));
    final writable = ref.watch(writableProvider);
    final mode = ref.watch(connectionProvider.select((s) => s.mode)) ?? ProtocolMode.v2;
    final d = st.detail;
    final title = d?.summary.title.isNotEmpty == true ? d!.summary.title : (widget.initialTitle.isEmpty ? '任务' : widget.initialTitle);
    final receipts = ref.watch(commandProvider.select((s) => s.receipts.where((r) => r.sessionId == widget.sessionId).toList()));

    Widget body;
    if (d == null && st.loading) {
      body = const _DetailSkeleton();
    } else if (d == null) {
      body = Center(
        child: EmptyState(
          icon: 'info',
          title: '打不开这个任务',
          body: st.error ?? '请稍后再试。',
          tone: c.errText,
          action: MhButton(label: '重试', icon: 'refresh', onTap: () => ref.read(sessionProvider(widget.sessionId).notifier).reload()),
        ),
      );
    } else {
      final messages = d.messages.reversed.toList();
      body = CustomScrollView(
        controller: _scroll,
        reverse: true,
        physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
        slivers: [
          const SliverToBoxAdapter(child: SizedBox(height: 12)),
          if (receipts.isNotEmpty)
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
              sliver: SliverToBoxAdapter(child: _Receipts(receipts.reversed.take(3).toList())),
            ),
          if (messages.isEmpty)
            SliverFillRemaining(
              hasScrollBody: false,
              child: Center(child: EmptyState(icon: 'message', title: '这个任务还没有消息', body: mode == ProtocolMode.v2 ? '在下面写下要做的事。' : null)),
            ),
          SliverPadding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            sliver: SliverList.builder(
              itemCount: messages.length,
              itemBuilder: (context, i) {
                final m = messages[i];
                final prev = i + 1 < messages.length ? messages[i + 1] : null;
                return Padding(
                  padding: EdgeInsets.only(top: prev == null ? 8 : (prev.isUser != m.isUser ? 22 : 12)),
                  child: MessageView(message: m, session: d.summary, writable: writable, isLast: i == 0),
                );
              },
            ),
          ),
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 16, 16, 8),
              child: d.hasMore
                  ? Center(
                      child: st.loadingOlder
                          ? SizedBox.square(dimension: 18, child: CircularProgressIndicator(strokeWidth: 1.8, color: c.text3))
                          : MhButton(label: '加载更早的消息', tone: ButtonTone.ghost, height: 40, onTap: () => ref.read(sessionProvider(widget.sessionId).notifier).loadOlder()),
                    )
                  : messages.isEmpty
                      ? const SizedBox.shrink()
                      : Center(
                          child: Text(mode == ProtocolMode.v1 ? '兼容模式只显示最近 80 条消息' : '已经是最早的消息',
                              style: TextStyle(fontSize: MhType.fs2xs, color: c.text4)),
                        ),
            ),
          ),
        ],
      );
    }

    return Scaffold(
      backgroundColor: c.isDark ? c.bg : c.bg,
      appBar: _SessionBar(title: title, summary: d?.summary, executionMode: d?.executionMode ?? ''),
      body: Column(children: [
        if (!writable) _ReadOnlyStrip(mode: mode),
        Expanded(
          child: Stack(children: [
            Positioned.fill(child: body),
            // 输入舱上沿的渐隐，避免消息被硬切。
            if (d != null)
              Positioned(
                left: 0,
                right: 0,
                bottom: 0,
                height: 18,
                child: IgnorePointer(
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      gradient: LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: [c.bg.withValues(alpha: 0), c.bg],
                      ),
                    ),
                  ),
                ),
              ),
          ]),
        ),
        if (d != null) Composer(session: d.summary, writable: writable, mode: mode),
      ]),
    );
  }
}

class _SessionBar extends StatelessWidget implements PreferredSizeWidget {
  const _SessionBar({required this.title, this.summary, this.executionMode = ''});
  final String title;
  final SessionSummary? summary;
  final String executionMode;
  @override
  Size get preferredSize => const Size.fromHeight(60);
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final s = summary;
    final meta = [
      if (s?.project != null) s!.project!.label,
      if (s != null) engineName(s.engine),
      if (s?.model.isNotEmpty == true) s!.model,
      if (executionMode == 'read-only') '只读' else if (executionMode == 'project') '可修改项目' else if (executionMode == 'full') '完全访问',
    ].join(' · ');
    return Material(
      color: c.isDark ? c.bg : c.bg,
      child: SafeArea(
        bottom: false,
        child: Container(
          height: 60,
          decoration: BoxDecoration(border: Border(bottom: BorderSide(color: c.line, width: .6))),
          padding: const EdgeInsets.only(left: 4, right: 16),
          child: Row(children: [
            IconCircleButton(icon: 'chevron-left', label: '返回', iconSize: 22, color: c.text1, onTap: () => Navigator.of(context).maybePop()),
            if (s != null) ...[EngineTile(s.engine, size: 28), const SizedBox(width: 10)],
            Expanded(
              child: Column(mainAxisAlignment: MainAxisAlignment.center, crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(title,
                    maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fsMd, fontWeight: FontWeight.w600, color: c.text1)),
                if (meta.isNotEmpty)
                  Text(meta, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fs2xs, color: c.text3)),
              ]),
            ),
            if (s != null) ...[const SizedBox(width: 8), StatusPill(s.status, compact: true)],
          ]),
        ),
      ),
    );
  }
}

class _ReadOnlyStrip extends ConsumerWidget {
  const _ReadOnlyStrip({required this.mode});
  final ProtocolMode mode;
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final ws = ref.watch(workspaceProvider);
    final online = ws.data?.device.online == true && !ws.networkError;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
      child: NoticeBar(
        tone: ws.networkError ? NoticeTone.err : NoticeTone.wait,
        text: ws.networkError
            ? '连不上服务器，只能查看。'
            : !online
                ? '电脑离线，只能查看。'
                : '数据未更新，暂停写操作。',
      ),
    );
  }
}

/// 一条消息：用户靠右浅底气泡；智能体全宽 markdown。
class MessageView extends StatelessWidget {
  const MessageView({super.key, required this.message, required this.session, required this.writable, this.isLast = false});
  final ChatMessage message;
  final SessionSummary session;
  final bool writable;
  final bool isLast;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final m = message;
    if (m.isUser) {
      return Align(
        alignment: Alignment.centerRight,
        child: ConstrainedBox(
          constraints: BoxConstraints(maxWidth: MediaQuery.sizeOf(context).width * .82),
          child: Container(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
            decoration: BoxDecoration(
              color: c.isDark ? c.sunken : c.chrome,
              borderRadius: const BorderRadius.only(
                topLeft: Radius.circular(20),
                topRight: Radius.circular(20),
                bottomLeft: Radius.circular(20),
                bottomRight: Radius.circular(6),
              ),
            ),
            child: SelectableText(m.text, style: TextStyle(fontSize: MhType.fsLg, height: 1.6, color: c.text1)),
          ),
        ),
      );
    }
    final engine = m.engine.isNotEmpty ? m.engine : session.engine;
    final running = statusGroup(m.status) == 'running';
    final failed = statusGroup(m.status) == 'failed';
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Row(children: [
        EngineTile(engine, size: 22),
        const SizedBox(width: 8),
        Text(engineName(engine), style: TextStyle(fontSize: MhType.fsXs, fontWeight: FontWeight.w600, color: c.text2)),
        if (m.createdAt != null) ...[
          const SizedBox(width: 6),
          Text(clockTime(m.createdAt!), style: TextStyle(fontSize: MhType.fs2xs, color: c.text4)),
        ],
        const Spacer(),
        if (running || failed || m.status == 'interrupted' || m.status == 'stopped') StatusPill(m.status, compact: true),
      ]),
      const SizedBox(height: 8),
      if (m.execution != null) ...[
        ExecutionView(execution: m.execution!, initiallyExpanded: running && isLast),
        const SizedBox(height: 10),
      ],
      if (m.text.isNotEmpty)
        MarkdownView(m.text)
      else if (running)
        Row(children: [
          SizedBox.square(dimension: 12, child: CircularProgressIndicator(strokeWidth: 1.5, color: c.text3)),
          const SizedBox(width: 8),
          Text('正在处理…', style: TextStyle(fontSize: MhType.fsSm, color: c.text3)),
        ]),
      for (final a in m.approvals) ...[const SizedBox(height: 12), ApprovalCardView(card: a, session: session, writable: writable)],
      for (final f in m.interactions) ...[const SizedBox(height: 12), InteractionCardView(card: f, session: session, writable: writable)],
    ]);
  }
}

class _Receipts extends ConsumerWidget {
  const _Receipts(this.receipts);
  final List<CommandReceipt> receipts;
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return Column(children: [
      for (final r in receipts)
        Padding(padding: const EdgeInsets.only(bottom: 6), child: ReceiptTile(receipt: r, onDismiss: () => ref.read(commandProvider.notifier).dismiss(r.id))),
    ]);
  }
}

/// 一条回执：符号块 + 操作名 + 中文状态 + 说明。
class ReceiptTile extends StatelessWidget {
  const ReceiptTile({super.key, required this.receipt, this.onDismiss, this.onOpen});
  final CommandReceipt receipt;
  final VoidCallback? onDismiss;

  /// 新建任务成功（或结果未知但已知会话 id）时“打开”新任务。
  final VoidCallback? onOpen;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final steer = receipt.type == 'steer';
    // 旧中继的 succeeded 只能确认接口调用，不能证明智能体已受理插话。
    final s = steer && receipt.status == ReceiptStatus.succeeded && !receipt.deliveryAccepted
        ? ReceiptStatus.unknown
        : receipt.status;
    final accepted = steer && s == ReceiptStatus.succeeded;
    final (sym, glyph) = switch (s) {
      ReceiptStatus.queued => (c.symGray, 'queue'),
      ReceiptStatus.leased => (c.symRun, null),
      ReceiptStatus.succeeded => (c.symOk, 'ok'),
      ReceiptStatus.failed => (c.symErr, 'err'),
      ReceiptStatus.expired => (c.symGray, 'pause'),
      ReceiptStatus.unknown => (c.symWait, 'err'),
    };
    final code = receipt.resultCode;
    var hint = s == ReceiptStatus.failed && code != null && commandErrors[code] != null ? commandErrors[code]! : s.hint;
    if (accepted) {
      hint = receipt.persistencePending ? '本轮已受理，记录尚未保存，请勿重复发送。' : '智能体已接受本轮补充说明。';
    } else if (steer && s == ReceiptStatus.unknown) {
      hint = commandErrors['steer_delivery_unknown']!;
    }
    if (receipt.type == 'createSession' && receipt.resultSessionId != null && s == ReceiptStatus.unknown) {
      hint = '任务可能已经建好，请打开核对，不要重复新建。';
    }
    return Container(
      padding: const EdgeInsets.fromLTRB(10, 8, 4, 8),
      decoration: BoxDecoration(
        color: s == ReceiptStatus.unknown ? c.waitSoft : c.fillHover,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(children: [
        Container(
          width: 22,
          height: 22,
          alignment: Alignment.center,
          decoration: BoxDecoration(color: sym, borderRadius: BorderRadius.circular(7)),
          child: glyph == null
              ? const SizedBox.square(dimension: 10, child: CircularProgressIndicator(strokeWidth: 1.5, color: Colors.white))
              : StatusGlyph(glyph, size: 12, color: Colors.white),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('${commandTypeLabels[receipt.type] ?? '操作'} · ${accepted ? '已受理' : s.label}',
                style: TextStyle(fontSize: MhType.fsXs, fontWeight: FontWeight.w600, color: s == ReceiptStatus.unknown ? c.waitText : c.text1)),
            Text(hint, style: TextStyle(fontSize: MhType.fs2xs, color: c.text3, height: 1.4)),
          ]),
        ),
        if (onOpen != null) MhButton(label: '打开', tone: ButtonTone.ghost, height: 36, onTap: onOpen),
        if (s.terminal && onDismiss != null) IconCircleButton(icon: 'x', label: '移除回执', size: 36, iconSize: 14, onTap: onDismiss),
      ]),
    );
  }
}

/// 底部输入舱：多行输入、发送；运行中显示停止，v2 运行中可插话。
class Composer extends ConsumerStatefulWidget {
  const Composer({super.key, required this.session, required this.writable, required this.mode});
  final SessionSummary session;
  final bool writable;
  final ProtocolMode mode;
  @override
  ConsumerState<Composer> createState() => _ComposerState();
}

class _ComposerState extends ConsumerState<Composer> {
  final _ctl = TextEditingController();
  final _focus = FocusNode();

  @override
  void initState() {
    super.initState();
    _ctl.addListener(() => setState(() {}));
    _focus.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _ctl.dispose();
    _focus.dispose();
    super.dispose();
  }

  bool get _running => statusGroup(widget.session.status) == 'running';

  Future<void> _send() async {
    final text = _ctl.text.trim();
    if (text.isEmpty) return;
    final type = _running && widget.mode == ProtocolMode.v2 ? 'steer' : 'send';
    final sent = _ctl.text;
    final outcome = await submitCommand(context, ref, '$type:${widget.session.id}', type, widget.session, {'text': text});
    // 只有服务器明确收下时才清空；结果未知时保留原文，让用户自己核对。
    if (outcome.accepted && _ctl.text == sent) _ctl.clear();
  }

  Future<void> _stop() => submitCommand(context, ref, 'stop:${widget.session.id}', 'stop', widget.session, const {});

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final submitting = ref.watch(commandProvider.select((s) => s.submitting));
    final id = widget.session.id;
    final sending = submitting.contains('send:$id') || submitting.contains('steer:$id');
    final stopping = submitting.contains('stop:$id');
    // 电脑上已删除的任务只能查看。
    final enabled = widget.writable && !widget.session.deleted;
    final hasText = _ctl.text.trim().isNotEmpty;
    final running = _running;
    final canSteer = widget.mode == ProtocolMode.v2;
    final hint = widget.session.deleted
        ? '电脑上已删除，只能查看'
        : !enabled
        ? '现在只能查看'
        : running
            ? (canSteer ? '运行中，可以插话补充要求' : '运行中，可以停止后再发送')
            : '继续给 ${engineName(widget.session.engine)} 发消息';
    final sendAllowed = enabled && hasText && !sending && (!running || canSteer);
    return Container(
      color: c.bg,
      padding: EdgeInsets.fromLTRB(12, 6, 12, 10 + MediaQuery.paddingOf(context).bottom),
      child: AnimatedContainer(
        duration: MhMotion.of(context, MhMotion.quick),
        decoration: BoxDecoration(
          color: c.isDark ? c.raised : c.bg,
          borderRadius: BorderRadius.circular(24),
          border: Border.all(color: _focus.hasFocus ? c.lineStrong : c.line, width: .9),
          boxShadow: c.shadowComposer,
        ),
        padding: const EdgeInsets.fromLTRB(16, 4, 6, 6),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          TextField(
            controller: _ctl,
            focusNode: _focus,
            enabled: enabled,
            minLines: 1,
            maxLines: 6,
            maxLength: 16000,
            textInputAction: TextInputAction.newline,
            keyboardType: TextInputType.multiline,
            style: TextStyle(fontSize: MhType.fsLg, color: c.text1, height: 1.5),
            decoration: InputDecoration(
              border: InputBorder.none,
              counterText: '',
              contentPadding: const EdgeInsets.only(top: 10, bottom: 4),
              hintText: hint,
              hintStyle: TextStyle(fontSize: MhType.fsLg, color: c.text4),
            ),
          ),
          Row(children: [
            if (running && canSteer)
              Container(
                height: 24,
                padding: const EdgeInsets.symmetric(horizontal: 8),
                decoration: BoxDecoration(color: c.runSoft, borderRadius: BorderRadius.circular(999)),
                alignment: Alignment.center,
                child: Text('插话', style: TextStyle(fontSize: MhType.fs2xs, fontWeight: FontWeight.w500, color: c.runText)),
              ),
            const Spacer(),
            if (running) ...[
              _RoundAction(
                label: '停止',
                icon: 'stop',
                busy: stopping,
                filled: false,
                onTap: enabled && !stopping ? _stop : null,
              ),
              const SizedBox(width: 6),
            ],
            _RoundAction(
              label: running && canSteer ? '插话' : '发送',
              icon: 'arrow-up',
              busy: sending,
              filled: true,
              onTap: sendAllowed ? _send : null,
            ),
          ]),
        ]),
      ),
    );
  }
}

class _RoundAction extends StatelessWidget {
  const _RoundAction({required this.label, required this.icon, required this.filled, this.onTap, this.busy = false});
  final String label;
  final String icon;
  final bool filled;
  final bool busy;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final active = onTap != null;
    final bg = filled ? (active ? c.primary : c.fillStrong) : (c.isDark ? c.sunken : c.chrome);
    final fg = filled ? (active ? c.onPrimary : c.text4) : c.text1;
    return Pressable(
      onTap: onTap,
      scale: .9,
      haptic: true,
      semanticLabel: label,
      child: Tooltip(
        message: label,
        excludeFromSemantics: true,
        child: SizedBox(
          width: 44,
          height: 44,
          child: Center(
            child: AnimatedContainer(
              duration: MhMotion.of(context, MhMotion.quick),
              width: 36,
              height: 36,
              alignment: Alignment.center,
              decoration: BoxDecoration(color: bg, shape: BoxShape.circle),
              child: busy
                  ? SizedBox.square(dimension: 14, child: CircularProgressIndicator(strokeWidth: 1.8, color: fg))
                  : MhIcon(icon, size: icon == 'stop' ? 22 : 18, color: fg, weight: 1.25),
            ),
          ),
        ),
      ),
    );
  }
}

class _DetailSkeleton extends StatelessWidget {
  const _DetailSkeleton();
  @override
  Widget build(BuildContext context) {
    return ListView(padding: const EdgeInsets.all(16), physics: const NeverScrollableScrollPhysics(), children: const [
      Align(alignment: Alignment.centerRight, child: Skeleton(width: 220, height: 40, radius: 18)),
      SizedBox(height: 24),
      Row(children: [Skeleton(width: 22, height: 22, radius: 7), SizedBox(width: 8), Skeleton(width: 80, height: 11)]),
      SizedBox(height: 12),
      Skeleton(height: 12),
      SizedBox(height: 8),
      Skeleton(height: 12),
      SizedBox(height: 8),
      Skeleton(width: 200, height: 12),
      SizedBox(height: 16),
      Skeleton(height: 90, radius: 12),
    ]);
  }
}
