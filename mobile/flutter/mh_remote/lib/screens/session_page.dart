// 任务详情：自然对话流、单行折叠执行过程、原生审批与表单、插话回执、单一智能体左右级联输入舱。

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import '../core/protocol.dart';
import '../core/remote_client.dart';
import '../state/agent_prefs_provider.dart';
import '../state/providers.dart';
import '../ui/cascade_picker.dart';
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
  Timer? _tick;

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_onScroll);
  }

  @override
  void dispose() {
    _tick?.cancel();
    _scroll.dispose();
    super.dispose();
  }

  void _syncTicker(bool needTick) {
    if (needTick && _tick == null) {
      _tick = Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
      });
    } else if (!needTick && _tick != null) {
      _tick?.cancel();
      _tick = null;
    }
  }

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
    final title = d?.summary.title.isNotEmpty == true ? d!.summary.title : (widget.initialTitle.isEmpty ? '对话' : widget.initialTitle);
    final receipts = ref.watch(commandProvider.select((s) => s.receipts.where((r) => r.sessionId == widget.sessionId).toList()));
    final now = ref.watch(clockProvider)();
    final isLiveRunning = d != null && statusGroup(d.summary.status) == 'running' && d.summary.runStartedAt != null;
    final hasPendingApprovalTime = d != null && d.messages.any((m) => m.approvals.any((a) => a.pending && a.approvalRequestedAt != null));
    _syncTicker(isLiveRunning || hasPendingApprovalTime);

    Widget body;
    if (d == null && st.loading) {
      body = const _DetailSkeleton();
    } else if (d == null) {
      body = Center(
        child: EmptyState(
          icon: 'info',
          title: '打不开这个对话',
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
              child: Center(child: EmptyState(icon: 'message', title: '这个对话还没有消息', body: mode == ProtocolMode.v2 ? '在下方直接发送任务说明。' : null)),
            ),
          SliverPadding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            sliver: SliverList.builder(
              itemCount: messages.length,
              itemBuilder: (context, i) {
                final m = messages[i];
                final prev = i + 1 < messages.length ? messages[i + 1] : null;
                return Padding(
                  padding: EdgeInsets.only(top: prev == null ? 8 : (prev.isUser != m.isUser ? 20 : 12)),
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
                          child: Text(
                            mode == ProtocolMode.v1
                                ? '兼容模式只显示最近 80 条消息'
                                : d.messagesTruncated
                                    ? '更早的消息超出同步上限，完整记录请在电脑端查看'
                                    : '已经是最早的消息',
                            style: TextStyle(fontSize: MhType.fs2xs, color: c.text4),
                          ),
                        ),
            ),
          ),
        ],
      );
    }

    final meta = mode == ProtocolMode.v2 ? ref.watch(metaProvider).asData?.value : null;
    final space = (d?.summary.spaceId != null && meta != null)
        ? meta.spaces.where((sp) => sp.id == d!.summary.spaceId).firstOrNull
        : null;
    final showMemberStrip = d != null &&
        mode == ProtocolMode.v2 &&
        space != null &&
        d.summary.parentSessionId == null &&
        d.summary.workflowId == null &&
        (d.summary.sessionKind == 'group' || d.summary.sessionKind == 'member');

    return Scaffold(
      backgroundColor: c.bg,
      appBar: _SessionBar(title: title, summary: d?.summary, writable: writable, mode: mode, now: now),
      body: Column(children: [
        if (!writable) _OfflineStrip(mode: mode),
        if (showMemberStrip)
          _TeamMemberStrip(
            detail: d,
            space: space,
            meta: meta!,
            writable: writable && !d.summary.deleted,
          ),
        Expanded(
          child: Stack(children: [
            Positioned.fill(child: body),
            if (d != null)
              Positioned(
                left: 0,
                right: 0,
                bottom: 0,
                height: 16,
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

class _SessionBar extends ConsumerWidget implements PreferredSizeWidget {
  const _SessionBar({required this.title, this.summary, required this.writable, required this.mode, required this.now});
  final String title;
  final SessionSummary? summary;
  final bool writable;
  final ProtocolMode mode;
  final DateTime now;

  @override
  Size get preferredSize => const Size.fromHeight(56);

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.mh;
    final s = summary;
    final moreKey = GlobalKey();
    final runElapsed = s != null && statusGroup(s.status) == 'running' ? formatElapsed(s.runStartedAt, now) : null;
    final waitElapsed = s != null && s.pending.approvals > 0 ? formatElapsed(s.approvalRequestedAt, now) : null;
    final meta = [
      if (runElapsed != null) '已运行 $runElapsed',
      if (runElapsed == null && waitElapsed != null) '等审批 $waitElapsed',
      if (s != null) engineName(s.engine),
      if (s?.model.isNotEmpty == true) s!.model,
      if (s?.project != null) s!.project!.label,
    ].join(' · ');

    return Material(
      color: c.bg,
      child: SafeArea(
        bottom: false,
        child: Container(
          height: 56,
          decoration: BoxDecoration(border: Border(bottom: BorderSide(color: c.line, width: .6))),
          padding: const EdgeInsets.only(left: 4, right: 8),
          child: Row(children: [
            IconCircleButton(icon: 'chevron-left', label: '返回', iconSize: 21, color: c.text1, onTap: () => Navigator.of(context).maybePop()),
            Expanded(
              child: Column(mainAxisAlignment: MainAxisAlignment.center, crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(title,
                    maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fsMd, fontWeight: FontWeight.w600, color: c.text1)),
                if (meta.isNotEmpty)
                  Text(meta, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 11.5, color: c.text3)),
              ]),
            ),
            if (s != null && (statusGroup(s.status) == 'running' || statusGroup(s.status) == 'waiting' || statusGroup(s.status) == 'failed')) ...[
              const SizedBox(width: 6),
              StatusPill(s.status, compact: true),
            ],
            if (s != null)
              IconCircleButton(
                key: moreKey,
                icon: 'more',
                label: '会话操作',
                iconSize: 19,
                color: c.text2,
                onTap: () async {
                  final act = await showAnchoredMenu<String>(
                    context,
                    anchorKey: moreKey,
                    title: '会话操作',
                    items: [
                      const AnchoredMenuItem(value: 'copyId', label: '复制会话 ID', icon: 'copy'),
                      if (mode == ProtocolMode.v2 && writable && !s.deleted) ...[
                        AnchoredMenuItem(value: 'pin', label: s.pinned ? '取消置顶' : '置顶会话', icon: 'pin'),
                        const AnchoredMenuItem(value: 'archive', label: '归档会话', icon: 'archive', danger: true),
                      ],
                    ],
                  );
                  if (!context.mounted || act == null) return;
                  if (act == 'copyId') {
                    await Clipboard.setData(ClipboardData(text: s.id));
                    if (context.mounted) showToast(context, '已复制会话 ID');
                  } else if (act == 'pin') {
                    await submitCommand(context, ref, 'setSession:${s.id}', 'setSession', s, {'pinned': !s.pinned});
                  } else if (act == 'archive') {
                    final out = await submitCommand(context, ref, 'setSession:${s.id}', 'setSession', s, {'archived': true});
                    if (out.accepted && context.mounted) Navigator.of(context).maybePop();
                  }
                },
              ),
          ]),
        ),
      ),
    );
  }
}

class _OfflineStrip extends ConsumerWidget {
  const _OfflineStrip({required this.mode});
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
            ? '连不上服务器，当前仅可浏览历史。'
            : !online
                ? '电脑离线，当前仅可浏览历史。'
                : '数据未更新，暂停发送操作。',
      ),
    );
  }
}

/// 一条消息：用户靠右均匀圆角温润气泡（无半弧异形角）；智能体全宽无框直铺。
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
            padding: const EdgeInsets.fromLTRB(15, 10, 15, 10),
            decoration: BoxDecoration(
              color: c.sunken,
              borderRadius: BorderRadius.circular(20),
            ),
            child: SelectableText(m.text, style: TextStyle(fontSize: MhType.fsMd, height: 1.55, color: c.text1)),
          ),
        ),
      );
    }
    final engine = m.engine.isNotEmpty ? m.engine : session.engine;
    final running = statusGroup(m.status) == 'running';
    final failed = statusGroup(m.status) == 'failed';
    final stamp = m.startedAt ?? m.createdAt;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Row(children: [
        EngineTile(engine, size: 22),
        const SizedBox(width: 7),
        Text(engineName(engine), style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: c.text1)),
        if (stamp != null) ...[
          const SizedBox(width: 6),
          Text(clockTime(stamp), style: TextStyle(fontSize: 11.5, color: c.text3)),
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
      if (m.contextUsage != null) ...[
        const SizedBox(height: 8),
        _ContextUsagePill(usage: m.contextUsage!),
      ],
      for (final a in m.approvals) ...[const SizedBox(height: 12), ApprovalCardView(card: a, session: session, writable: writable)],
      for (final f in m.interactions) ...[const SizedBox(height: 12), InteractionCardView(card: f, session: session, writable: writable)],
    ]);
  }
}

/// 真实上下文用量胶囊：严格区分已核实容量、容量未核实、估算与暂不可用，不虚构压缩阈值。
class _ContextUsagePill extends StatelessWidget {
  const _ContextUsagePill({required this.usage});
  final ContextUsage usage;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final u = usage;
    String label;
    if (u.unavailable) {
      label = '上下文暂不可用';
    } else {
      final used = u.usedTokens;
      final cap = u.capacityTokens;
      final parts = <String>[];
      if (used != null && cap != null && cap > 0) {
        final pct = ((used / cap) * 100).clamp(0, 999).round();
        parts.add('${u.estimated ? '约 ' : ''}${formatTokens(used)} / ${formatTokens(cap)}（$pct%）');
      } else if (used != null) {
        parts.add('${u.estimated ? '约 ' : ''}${formatTokens(used)} tokens');
      } else if (cap != null) {
        parts.add('容量 ${formatTokens(cap)}');
      }
      final flags = <String>[
        if (u.estimated) '估算',
        if (cap != null && !u.capacityVerified) '容量未核实',
      ];
      label = '上下文 ${parts.join(' ')}${flags.isNotEmpty ? ' · ${flags.join(' · ')}' : ''}';
    }
    return Align(
      alignment: Alignment.centerLeft,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
        decoration: BoxDecoration(
          color: c.sunken,
          borderRadius: BorderRadius.circular(8),
          border: Border.all(color: c.line, width: .6),
        ),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          MhIcon('layers', size: 12, color: c.text3),
          const SizedBox(width: 5),
          Flexible(
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 11, color: c.text3, fontFeatures: const [FontFeature.tabularFigures()]),
            ),
          ),
        ]),
      ),
    );
  }
}

/// 团队会话顶部成员模型条（v2.1 `setMemberModel`）：点击成员卡片按该成员可用引擎独立切换模型与思考强度。
class _TeamMemberStrip extends ConsumerWidget {
  const _TeamMemberStrip({
    required this.detail,
    required this.space,
    required this.meta,
    required this.writable,
  });
  final SessionDetail detail;
  final RemoteSpace space;
  final RemoteMeta meta;
  final bool writable;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.mh;
    final s = detail.summary;
    final members = s.sessionKind == 'member' && s.memberId != null
        ? space.members.where((m) => m.id == s.memberId).toList()
        : space.members;
    if (members.isEmpty) return const SizedBox.shrink();
    final submitting = ref.watch(commandProvider.select((st) => st.submitting));

    return Container(
      decoration: BoxDecoration(
        color: c.bg,
        border: Border(bottom: BorderSide(color: c.line, width: .6)),
      ),
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 14),
        child: Row(children: [
          for (var i = 0; i < members.length; i++) ...[
            if (i > 0) const SizedBox(width: 8),
            _MemberModelCard(
              member: members[i],
              overrideModel: detail.memberModels[members[i].id],
              engineOpt: meta.engines.where((e) => e.id == members[i].engine).firstOrNull,
              busy: submitting.contains('setMemberModel:${s.id}:${members[i].id}'),
              writable: writable && space.revision != null,
              onPick: (picked) async {
                final out = await submitCommand(
                  context,
                  ref,
                  'setMemberModel:${s.id}:${members[i].id}',
                  'setMemberModel',
                  s,
                  {
                    'spaceId': space.id,
                    'spaceRevision': space.revision,
                    'expectedRev': s.rev,
                    'memberId': members[i].id,
                    'model': picked.model,
                    'effort': picked.effort,
                  },
                );
                if (!out.accepted) {
                  ref.invalidate(metaProvider);
                  ref.read(sessionProvider(s.id).notifier).reload();
                } else if (context.mounted) {
                  showToast(context, '已提交 ${members[i].name} 模型调整');
                }
              },
            ),
          ],
        ]),
      ),
    );
  }
}

class _MemberModelCard extends StatefulWidget {
  const _MemberModelCard({
    required this.member,
    required this.overrideModel,
    required this.engineOpt,
    required this.busy,
    required this.writable,
    required this.onPick,
  });
  final RemoteSpaceMember member;
  final MemberModelOverride? overrideModel;
  final EngineOption? engineOpt;
  final bool busy;
  final bool writable;
  final Future<void> Function(({String model, String? effort}) picked) onPick;

  @override
  State<_MemberModelCard> createState() => _MemberModelCardState();
}

class _MemberModelCardState extends State<_MemberModelCard> {
  final _key = GlobalKey();

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final m = widget.member;
    final effModel = widget.overrideModel?.model ?? m.model;
    final effEffort = widget.overrideModel?.model != null ? widget.overrideModel?.effort : m.effort;
    final modelLabel = widget.engineOpt?.models.where((x) => x.id == effModel).firstOrNull?.name ?? effModel ?? '默认模型';
    final canEdit = widget.writable && !widget.busy && widget.engineOpt != null && widget.engineOpt!.available && widget.engineOpt!.models.isNotEmpty;
    final statusColor = switch (m.status) {
      'running' => c.accent,
      'waiting' => c.wait,
      'idle' => c.ok,
      'offline' => c.text4,
      _ => null,
    };

    return Pressable(
      key: _key,
      onTap: canEdit
          ? () async {
              final picked = await showMemberModelPicker(
                context,
                anchorKey: _key,
                engine: widget.engineOpt!,
                memberName: m.name,
                memberDuty: m.duty,
                currentModel: effModel,
                currentEffort: effEffort,
              );
              if (picked != null) await widget.onPick(picked);
            }
          : null,
      scale: .97,
      semanticLabel: '${m.name}，模型 $modelLabel${canEdit ? '，点击切换模型' : ''}',
      child: Container(
        key: Key('member-card-${m.id}'),
        constraints: const BoxConstraints(minWidth: 132, maxWidth: 196),
        padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
        decoration: BoxDecoration(
          color: c.raised,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: c.line, width: .7),
          boxShadow: c.shadowCard,
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
          Row(mainAxisSize: MainAxisSize.min, children: [
            EngineTile(m.engine, size: 18),
            const SizedBox(width: 6),
            Flexible(
              child: Text(m.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: c.text1)),
            ),
            if (statusColor != null) ...[
              const SizedBox(width: 6),
              Container(width: 6, height: 6, decoration: BoxDecoration(color: statusColor, shape: BoxShape.circle)),
            ],
          ]),
          const SizedBox(height: 4),
          Row(mainAxisSize: MainAxisSize.min, children: [
            Flexible(
              child: Text(
                effEffort != null ? '$modelLabel · ${effortLabel(effEffort)}' : modelLabel,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 11, color: c.text3),
              ),
            ),
            if (widget.busy) ...[
              const SizedBox(width: 4),
              SizedBox.square(dimension: 10, child: CircularProgressIndicator(strokeWidth: 1.4, color: c.text3)),
            ] else if (canEdit) ...[
              const SizedBox(width: 3),
              MhIcon('chevron-down', size: 10.5, color: c.text4),
            ],
          ]),
        ]),
      ),
    );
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
  final VoidCallback? onOpen;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final steer = receipt.type == 'steer';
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
        color: s == ReceiptStatus.unknown ? c.waitSoft : c.sunken,
        borderRadius: BorderRadius.circular(14),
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

/// 底部极简温润输入舱：底栏仅保留单一智能体入口（点击右侧级联选模型与折叠强度），运行中支持插话与停止。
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
  final _agentKey = GlobalKey();
  AgentModelChoice? _turnOverride;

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
    final payload = <String, Object?>{'text': text};
    if (type == 'send' && widget.mode == ProtocolMode.v2 && _turnOverride != null) {
      payload['engine'] = _turnOverride!.engine;
      if (!_turnOverride!.useDefault && _turnOverride!.model != null && _turnOverride!.model!.isNotEmpty) {
        payload['model'] = _turnOverride!.model;
      }
      if (!_turnOverride!.useDefault && _turnOverride!.effort != null && _turnOverride!.effort!.isNotEmpty) {
        payload['effort'] = _turnOverride!.effort;
      }
    }
    final sent = _ctl.text;
    final outcome = await submitCommand(context, ref, '$type:${widget.session.id}', type, widget.session, payload);
    if (outcome.accepted && _ctl.text == sent) _ctl.clear();
  }

  Future<void> _stop() => submitCommand(context, ref, 'stop:${widget.session.id}', 'stop', widget.session, const {});

  Future<void> _openCascade(RemoteMeta meta) async {
    final curEng = _turnOverride?.engine ?? widget.session.engine;
    final curMod = _turnOverride != null ? _turnOverride!.model : (widget.session.model.isNotEmpty ? widget.session.model : null);
    final prefs = ref.read(agentPrefsProvider);
    final picked = await showAgentModelCascade(
      context,
      anchorKey: _agentKey,
      engines: meta.engines,
      currentEngine: curEng,
      currentModel: curMod,
      currentEffort: _turnOverride?.effort,
      useDefault: _turnOverride?.useDefault ?? false,
      perAgent: prefs.perAgent,
      onEngineSwitched: (id) => setState(() {
        final saved = prefs.perAgent[id];
        _turnOverride = saved ?? AgentModelChoice(engine: id);
      }),
    );
    if (picked != null && mounted) {
      setState(() => _turnOverride = picked);
      ref.read(agentPrefsProvider.notifier).setChoice(picked);
      final modName = picked.useDefault ? '默认配置' : (picked.model ?? '');
      showToast(context, '${engineName(picked.engine)}${modName.isNotEmpty ? ' · $modName' : ''}');
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final submitting = ref.watch(commandProvider.select((s) => s.submitting));
    final meta = widget.mode == ProtocolMode.v2 ? ref.watch(metaProvider).asData?.value : null;
    final id = widget.session.id;
    final sending = submitting.contains('send:$id') || submitting.contains('steer:$id');
    final stopping = submitting.contains('stop:$id');
    final enabled = widget.writable && !widget.session.deleted;
    final hasText = _ctl.text.trim().isNotEmpty;
    final running = _running;
    final canSteer = widget.mode == ProtocolMode.v2;
    final activeEngine = _turnOverride?.engine ?? widget.session.engine;
    final hint = widget.session.deleted
        ? '电脑上已删除，当前仅可浏览'
        : !enabled
            ? '当前仅可浏览'
            : running
                ? (canSteer ? '补充说明（确认后显示已受理）…' : '运行中，可停止后再发送')
                : '继续发消息…';
    final sendAllowed = enabled && hasText && !sending && (!running || canSteer);
    final canSwitchModel = enabled && !running && widget.mode == ProtocolMode.v2 && meta != null && meta.engines.isNotEmpty;

    return Container(
      color: c.bg,
      padding: EdgeInsets.fromLTRB(12, 4, 12, 10 + MediaQuery.paddingOf(context).bottom),
      child: AnimatedContainer(
        duration: MhMotion.of(context, MhMotion.quick),
        decoration: BoxDecoration(
          color: c.raised,
          borderRadius: BorderRadius.circular(22),
          border: Border.all(color: _focus.hasFocus ? c.lineStrong : c.lineInput, width: .9),
          boxShadow: c.shadowComposer,
        ),
        padding: const EdgeInsets.fromLTRB(10, 4, 8, 8),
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
            style: TextStyle(fontSize: MhType.fsMd, color: c.text1, height: 1.5),
            decoration: InputDecoration(
              border: InputBorder.none,
              counterText: '',
              contentPadding: const EdgeInsets.fromLTRB(6, 8, 6, 6),
              hintText: hint,
              hintStyle: TextStyle(fontSize: MhType.fsMd, color: c.text3),
            ),
          ),
          Row(children: [
            if (running && canSteer)
              Container(
                height: 26,
                padding: const EdgeInsets.symmetric(horizontal: 10),
                decoration: BoxDecoration(color: c.accentSoft, borderRadius: BorderRadius.circular(999)),
                alignment: Alignment.center,
                child: Text('运行中插话', style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: c.accentText)),
              )
            else
              // 单一智能体入口（点击右侧级联弹出模型与折叠强度，右侧绝不再塞模型按钮）
              Pressable(
                key: _agentKey,
                onTap: canSwitchModel ? () => _openCascade(meta) : null,
                scale: .96,
                semanticLabel: '切换智能体与模型，当前 ${engineName(activeEngine)}',
                child: Container(
                  key: const Key('chat-agent-trigger'),
                  height: 32,
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  decoration: BoxDecoration(borderRadius: BorderRadius.circular(9)),
                  child: Row(mainAxisSize: MainAxisSize.min, children: [
                    EngineTile(activeEngine, size: 20),
                    const SizedBox(width: 6),
                    Text(
                      engineName(activeEngine),
                      style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500, color: c.text1),
                    ),
                    if (canSwitchModel) ...[
                      const SizedBox(width: 3),
                      MhIcon('chevron-down', size: 11.5, color: c.text3),
                    ],
                  ]),
                ),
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
              const SizedBox(width: 4),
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
    final bg = filled ? (active ? c.primary : c.sunken) : c.sunken;
    final fg = filled ? (active ? c.onPrimary : c.text3) : c.text1;
    return Pressable(
      onTap: onTap,
      scale: .9,
      haptic: true,
      semanticLabel: label,
      child: Tooltip(
        message: label,
        excludeFromSemantics: true,
        child: SizedBox(
          width: 40,
          height: 40,
          child: Center(
            child: AnimatedContainer(
              duration: MhMotion.of(context, MhMotion.quick),
              width: 34,
              height: 34,
              alignment: Alignment.center,
              decoration: BoxDecoration(color: bg, shape: BoxShape.circle),
              child: busy
                  ? SizedBox.square(dimension: 14, child: CircularProgressIndicator(strokeWidth: 1.8, color: fg))
                  : MhIcon(icon, size: icon == 'stop' ? 18 : 16.5, color: fg, weight: 1.25),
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
      Row(children: [Skeleton(width: 22, height: 22, radius: 11), SizedBox(width: 8), Skeleton(width: 80, height: 11)]),
      SizedBox(height: 12),
      Skeleton(height: 12),
      SizedBox(height: 8),
      Skeleton(height: 12),
      SizedBox(height: 8),
      Skeleton(width: 200, height: 12),
      SizedBox(height: 16),
      Skeleton(height: 86, radius: 14),
    ]);
  }
}
