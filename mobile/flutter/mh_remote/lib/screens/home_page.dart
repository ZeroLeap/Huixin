// 首页：电脑状态卡、需要你处理、任务列表（搜索 + 状态筛选），下拉刷新。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import '../core/protocol.dart';
import '../state/providers.dart';
import '../ui/icons.dart';
import '../ui/tokens.dart';
import '../ui/widgets.dart';
import 'new_task_sheet.dart';
import 'session_page.dart';
import 'settings_page.dart';

enum ListFilter { all, running, waiting, failed }

class HomePage extends ConsumerStatefulWidget {
  const HomePage({super.key});
  @override
  ConsumerState<HomePage> createState() => _HomePageState();
}

class _HomePageState extends ConsumerState<HomePage> with WidgetsBindingObserver {
  final _search = TextEditingController();
  ListFilter _filter = ListFilter.all;
  String _query = '';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _search.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    ref.read(workspaceProvider.notifier).setForeground(state == AppLifecycleState.resumed);
  }

  void _open(String sessionId, String title) {
    Navigator.of(context).push(MaterialPageRoute(builder: (_) => SessionPage(sessionId: sessionId, initialTitle: title)));
  }

  List<SessionSummary> _visible(List<SessionSummary> all, ListFilter filter) {
    final q = _query.trim().toLowerCase();
    return all.where((s) {
      if (q.isNotEmpty && !('${s.title} ${s.preview} ${s.project?.label ?? ''}').toLowerCase().contains(q)) return false;
      final g = statusGroup(s.status);
      return switch (filter) {
        ListFilter.all => true,
        ListFilter.running => g == 'running' || s.status == 'queued',
        ListFilter.waiting => g == 'waiting' || s.pending.total > 0 || s.status == 'paused',
        ListFilter.failed => g == 'failed',
      };
    }).toList();
  }

  @override
  Widget build(BuildContext context) {
    final ws = ref.watch(workspaceProvider);
    final writable = ref.watch(writableProvider);
    final conn = ref.watch(connectionProvider);
    final c = context.mh;
    final now = ref.watch(clockProvider)();
    final data = ws.data;
    final sessions = data?.sessions ?? const <SessionSummary>[];
    final visible = _visible(sessions, _filter);
    int count(ListFilter f) => _visible(sessions, f).length;

    final byId = {for (final s in sessions) s.id: s};
    final attention = data?.attention ?? const <AttentionItem>[];
    final globalReceipts = ref.watch(commandProvider.select((st) => st.receipts.where((r) => r.sessionId == null).toList().reversed.take(3).toList()));

    return Scaffold(
      backgroundColor: c.chrome,
      body: SafeArea(
        bottom: false,
        child: RefreshIndicator(
          color: c.text1,
          backgroundColor: c.raised,
          onRefresh: () => ref.read(workspaceProvider.notifier).refresh(),
          child: CustomScrollView(
            physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
            slivers: [
              SliverToBoxAdapter(
                child: _TopBar(
                  onNew: () => openNewTask(context, ref),
                  onSettings: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => const SettingsPage())),
                ),
              ),
              SliverPadding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
                sliver: SliverToBoxAdapter(
                  child: DeviceCard(
                    device: data?.device,
                    loading: ws.loading && data == null,
                    networkError: ws.networkError,
                    mode: conn.mode ?? ProtocolMode.v2,
                    writable: writable,
                    running: data?.running.length ?? sessions.where((s) => statusGroup(s.status) == 'running').length,
                    queued: data?.queued ?? 0,
                    now: now,
                  ),
                ),
              ),
              // 不属于某个任务的回执（新建任务），在首页显示结果；成功后可直接打开新任务。
              if (globalReceipts.isNotEmpty)
                SliverPadding(
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
                  sliver: SliverList.separated(
                    itemCount: globalReceipts.length,
                    separatorBuilder: (_, _) => const SizedBox(height: 6),
                    itemBuilder: (context, i) {
                      final r = globalReceipts[i];
                      return ReceiptTile(
                        receipt: r,
                        onDismiss: () => ref.read(commandProvider.notifier).dismiss(r.id),
                        onOpen: r.resultSessionId == null ? null : () => _open(r.resultSessionId!, ''),
                      );
                    },
                  ),
                ),
              if (attention.isNotEmpty) ...[
                const SliverToBoxAdapter(child: SizedBox(height: 22)),
                SliverPadding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  sliver: SliverToBoxAdapter(child: SectionHeader('需要你处理', count: attention.length)),
                ),
                SliverPadding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  sliver: SliverList.separated(
                    itemCount: attention.length,
                    separatorBuilder: (_, _) => const SizedBox(height: 8),
                    itemBuilder: (context, i) {
                      final a = attention[i];
                      return Appear(
                        delay: i,
                        child: AttentionCard(
                          item: a,
                          engine: byId[a.sessionId]?.engine ?? '',
                          project: byId[a.sessionId]?.project?.label,
                          now: now,
                          onTap: () => _open(a.sessionId, a.title),
                        ),
                      );
                    },
                  ),
                ),
              ],
              const SliverToBoxAdapter(child: SizedBox(height: 22)),
              SliverPadding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                sliver: SliverToBoxAdapter(
                  child: SectionHeader(conn.mode == ProtocolMode.v1 ? '共享任务' : '任务', count: sessions.length),
                ),
              ),
              SliverPadding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                sliver: SliverToBoxAdapter(
                  child: _SearchField(controller: _search, onChanged: (v) => setState(() => _query = v)),
                ),
              ),
              const SliverToBoxAdapter(child: SizedBox(height: 10)),
              SliverPadding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                sliver: SliverToBoxAdapter(
                  child: FilterChips<ListFilter>(
                    value: _filter,
                    onChanged: (v) => setState(() => _filter = v),
                    options: [
                      (ListFilter.all, '全部', null),
                      (ListFilter.running, '运行中', count(ListFilter.running)),
                      (ListFilter.waiting, '等待', count(ListFilter.waiting)),
                      (ListFilter.failed, '失败', count(ListFilter.failed)),
                    ],
                  ),
                ),
              ),
              const SliverToBoxAdapter(child: SizedBox(height: 12)),
              if (data == null && ws.loading)
                const SliverPadding(padding: EdgeInsets.symmetric(horizontal: 16), sliver: SliverToBoxAdapter(child: _ListSkeleton()))
              else if (data == null)
                SliverToBoxAdapter(
                  child: EmptyState(
                    icon: 'cloud',
                    title: '读取失败',
                    body: ws.error ?? '暂时连不上服务器。',
                    tone: c.errText,
                    action: MhButton(label: '重试', icon: 'refresh', onTap: () => ref.read(workspaceProvider.notifier).refresh()),
                  ),
                )
              else if (visible.isEmpty)
                SliverToBoxAdapter(
                  child: sessions.isEmpty
                      ? EmptyState(
                          icon: 'message',
                          title: conn.mode == ProtocolMode.v1 ? '还没有共享任务' : '还没有任务',
                          body: conn.mode == ProtocolMode.v1
                              ? '在电脑端“设置 › 手机远控”勾选要共享的任务。'
                              : '点右上角“新任务”，或在电脑上开始一个任务。',
                        )
                      : EmptyState(
                          icon: 'search',
                          title: '没有符合条件的任务',
                          body: _query.isNotEmpty ? '换个关键词试试。' : '换个筛选条件试试。',
                          action: MhButton(
                            label: '清除筛选',
                            onTap: () => setState(() {
                              _filter = ListFilter.all;
                              _query = '';
                              _search.clear();
                            }),
                          ),
                        ),
                )
              else
                SliverPadding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  sliver: SliverToBoxAdapter(
                    child: _Group(children: [
                      for (final s in visible) SessionRow(session: s, now: now, onTap: () => _open(s.id, s.title)),
                    ]),
                  ),
                ),
              SliverToBoxAdapter(child: SizedBox(height: 32 + MediaQuery.paddingOf(context).bottom)),
            ],
          ),
        ),
      ),
    );
  }
}

class _TopBar extends StatelessWidget {
  const _TopBar({required this.onNew, required this.onSettings});
  final VoidCallback onNew;
  final VoidCallback onSettings;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 6, 8, 10),
      child: Row(children: [
        MhMark(size: 24, color: c.text1),
        const SizedBox(width: 10),
        Text('彗心随行', style: TextStyle(fontSize: MhType.fs2xl, fontWeight: FontWeight.w600, color: c.text1, height: 1.2)),
        const Spacer(),
        Pressable(
          onTap: onNew,
          semanticLabel: '新任务',
          child: Container(
            height: 36,
            padding: const EdgeInsets.symmetric(horizontal: 12),
            margin: const EdgeInsets.symmetric(vertical: 4),
            decoration: BoxDecoration(
              color: c.isDark ? c.raised : c.bg,
              borderRadius: BorderRadius.circular(999),
              border: Border.all(color: c.line, width: .8),
              boxShadow: c.shadowCard,
            ),
            child: ExcludeSemantics(
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                MhIcon('compose', size: 16, color: c.text1),
                const SizedBox(width: 6),
                Text('新任务', style: TextStyle(fontSize: MhType.fsSm, fontWeight: FontWeight.w500, color: c.text1)),
              ]),
            ),
          ),
        ),
        const SizedBox(width: 2),
        IconCircleButton(icon: 'gear', label: '设置', onTap: onSettings),
      ]),
    );
  }
}

/// 电脑状态卡。
class DeviceCard extends StatelessWidget {
  const DeviceCard({
    super.key,
    required this.device,
    required this.loading,
    required this.networkError,
    required this.mode,
    required this.writable,
    required this.running,
    required this.queued,
    required this.now,
  });
  final DeviceStatus? device;
  final bool loading;
  final bool networkError;
  final ProtocolMode mode;
  final bool writable;
  final int running;
  final int queued;
  final DateTime now;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final online = device?.online == true && !networkError;
    final last = device?.lastSyncAt ?? device?.lastSeen;
    final String title;
    final String sub;
    if (loading) {
      title = '正在连接';
      sub = '读取电脑状态…';
    } else if (networkError) {
      title = '连不上服务器';
      sub = last != null ? '最后同步 ${relativeTime(last, now)} · 现在只能查看' : '请检查手机网络';
    } else if (!online) {
      title = '电脑离线';
      sub = last != null ? '最后同步 ${relativeTime(last, now)} · 现在只能查看' : '电脑还没有连接过服务器';
    } else if (!writable) {
      title = '电脑在线';
      sub = '正在等待新数据 · 暂时只能查看';
    } else {
      title = device?.name?.isNotEmpty == true ? device!.name! : '电脑在线';
      sub = last != null ? '同步于 ${relativeTime(last, now)}' : '已连接';
    }
    final symColor = loading ? c.symGray : online ? c.symOk : networkError ? c.symErr : c.symGray;
    return MhCard(
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Stack(clipBehavior: Clip.none, children: [
            Container(
              width: 40,
              height: 40,
              alignment: Alignment.center,
              decoration: BoxDecoration(color: c.isDark ? c.sunken : c.chrome, borderRadius: BorderRadius.circular(12)),
              child: MhIcon('laptop', size: 22, color: online ? c.text1 : c.text3),
            ),
            Positioned(
              right: -3,
              bottom: -3,
              child: AnimatedContainer(
                duration: MhMotion.of(context, MhMotion.quick),
                width: 16,
                height: 16,
                alignment: Alignment.center,
                decoration: BoxDecoration(color: symColor, shape: BoxShape.circle, border: Border.all(color: c.raised, width: 2.2)),
                child: online
                    ? const StatusGlyph('ok', size: 10, color: Colors.white)
                    : networkError
                        ? const StatusGlyph('err', size: 10, color: Colors.white)
                        : const StatusGlyph('pause', size: 10, color: Colors.white),
              ),
            ),
          ]),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: MhType.fsMd, fontWeight: FontWeight.w600, color: c.text1)),
              const SizedBox(height: 2),
              Text(sub, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fsXs, color: c.text3)),
            ]),
          ),
          if (online && (running > 0 || queued > 0)) ...[
            const SizedBox(width: 8),
            Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
              if (running > 0) StatusPill('running', label: '$running 个运行中', compact: true),
              if (queued > 0) ...[const SizedBox(height: 4), StatusPill('queued', label: '$queued 个排队', compact: true)],
            ]),
          ],
        ]),
        if (!loading && (!online || !writable)) ...[
          const SizedBox(height: 12),
          NoticeBar(
            tone: networkError ? NoticeTone.err : NoticeTone.wait,
            text: networkError
                ? '手机连不上服务器，显示的是上次读取的内容。'
                : !online
                    ? '电脑离线时只能查看，不能发送、审批或新建任务。'
                    : '数据超过 15 秒没有更新，暂停写操作，等电脑同步后自动恢复。',
          ),
        ],
        if (mode == ProtocolMode.v1 && !loading) ...[
          const SizedBox(height: 10),
          Row(children: [
            Container(
              height: 20,
              padding: const EdgeInsets.symmetric(horizontal: 7),
              alignment: Alignment.center,
              decoration: BoxDecoration(color: c.fillStrong, borderRadius: BorderRadius.circular(6)),
              child: Text('兼容模式 v1', style: TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: c.text2)),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Text('只显示共享任务，服务器升级到 v2 后可新建任务和看执行过程',
                  maxLines: 2, style: TextStyle(fontSize: MhType.fs2xs, color: c.text3, height: 1.4)),
            ),
          ]),
        ],
      ]),
    );
  }
}

/// “需要你处理”卡片：引擎图块 + 状态徽标。
class AttentionCard extends StatelessWidget {
  const AttentionCard({super.key, required this.item, required this.engine, required this.now, required this.onTap, this.project});
  final AttentionItem item;
  final String engine;
  final String? project;
  final DateTime now;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final (label, badge, fg, bg) = switch (item.kind) {
      'approval' => ('等你审批', 'wait', c.waitText, c.waitSoft),
      'input' => ('等你回复', 'wait', c.waitText, c.waitSoft),
      'interaction' => ('需要补充信息', 'wait', c.waitText, c.waitSoft),
      'paused' => ('已暂停', 'pause', c.text2, c.fillStrong),
      'failed' => ('失败', 'err', c.errText, c.errSoft),
      _ => ('需要处理', 'wait', c.waitText, c.waitSoft),
    };
    return Pressable(
      onTap: onTap,
      scale: .985,
      semanticLabel: '$label：${item.title}',
      child: MhCard(
        padding: const EdgeInsets.fromLTRB(12, 12, 10, 12),
        child: Row(children: [
          EngineTile(engine, size: 36, badge: badge),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(item.title.isEmpty ? '未命名任务' : item.title,
                  maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fsMd, fontWeight: FontWeight.w500, color: c.text1)),
              const SizedBox(height: 4),
              Row(children: [
                Container(
                  height: 20,
                  padding: const EdgeInsets.symmetric(horizontal: 7),
                  alignment: Alignment.center,
                  decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
                  child: Text(label, style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: fg)),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    [if (item.detail.isNotEmpty) item.detail, ?project, engineName(engine), relativeTime(item.at, now)]
                        .where((s) => s.isNotEmpty)
                        .join(' · '),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: MhType.fs2xs, color: c.text3),
                  ),
                ),
              ]),
            ]),
          ),
          MhIcon('chevron-right', size: 18, color: c.text4),
        ]),
      ),
    );
  }
}

class _SearchField extends StatelessWidget {
  const _SearchField({required this.controller, required this.onChanged});
  final TextEditingController controller;
  final ValueChanged<String> onChanged;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Container(
      height: 44,
      padding: const EdgeInsets.only(left: 12, right: 4),
      decoration: BoxDecoration(
        color: c.isDark ? c.raised : c.bg,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.line, width: .8),
      ),
      child: Row(children: [
        MhIcon('search', size: 17, color: c.text3),
        const SizedBox(width: 8),
        Expanded(
          child: TextField(
            controller: controller,
            onChanged: onChanged,
            textInputAction: TextInputAction.search,
            style: TextStyle(fontSize: MhType.fsMd, color: c.text1),
            decoration: InputDecoration(
              isCollapsed: true,
              border: InputBorder.none,
              hintText: '搜索标题、内容或项目',
              hintStyle: TextStyle(fontSize: MhType.fsMd, color: c.text4),
            ),
          ),
        ),
        ListenableBuilder(
          listenable: controller,
          builder: (context, _) => controller.text.isEmpty
              ? const SizedBox(width: 8)
              : IconCircleButton(
                  icon: 'x',
                  label: '清除搜索',
                  size: 36,
                  iconSize: 15,
                  onTap: () {
                    controller.clear();
                    onChanged('');
                  },
                ),
        ),
      ]),
    );
  }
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
          if (i > 0) Padding(padding: const EdgeInsets.only(left: 60), child: Divider(height: .6, thickness: .6, color: c.line)),
          children[i],
        ],
      ]),
    );
  }
}

/// 任务列表一行：图块、标题、状态胶囊、项目 · 引擎、预览一行、相对时间。
class SessionRow extends StatelessWidget {
  const SessionRow({super.key, required this.session, required this.now, required this.onTap});
  final SessionSummary session;
  final DateTime now;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final s = session;
    final meta = [if (s.project != null) s.project!.label, engineName(s.engine)].join(' · ');
    return Pressable(
      onTap: onTap,
      scale: .99,
      pressedColor: c.fillPress,
      semanticLabel: '${s.title}，${statusLabel(s.status)}',
      child: ExcludeSemantics(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Padding(
              padding: const EdgeInsets.only(top: 1),
              child: EngineTile(s.engine, size: 32, badge: StatusVisual.badgeOf(s.status), dim: s.deleted),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Row(children: [
                  Expanded(
                    child: Text(s.title.isEmpty ? '未命名任务' : s.title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: MhType.fsMd, fontWeight: FontWeight.w500, color: s.deleted ? c.text3 : c.text1)),
                  ),
                  const SizedBox(width: 8),
                  Text(relativeTime(s.lastActivityAt, now),
                      style: TextStyle(fontSize: MhType.fs2xs, color: c.text4, fontFeatures: const [FontFeature.tabularFigures()])),
                ]),
                const SizedBox(height: 3),
                Row(children: [
                  Flexible(child: MetaTag(meta)),
                  if (s.deleted) ...[
                    const SizedBox(width: 6),
                    Text('电脑上已删除', style: TextStyle(fontSize: MhType.fs2xs, color: c.errText)),
                  ],
                ]),
                if (s.preview.isNotEmpty) ...[
                  const SizedBox(height: 5),
                  Text(s.preview,
                      maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fsSm, color: c.text2, height: 1.35)),
                ],
                if (statusGroup(s.status) != 'other' || s.status == 'queued' || s.status == 'paused') ...[
                  const SizedBox(height: 8),
                  Row(children: [
                    StatusPill(s.status, compact: true),
                    if (s.pending.approvals > 0) ...[
                      const SizedBox(width: 6),
                      Text('${s.pending.approvals} 个审批', style: TextStyle(fontSize: MhType.fs2xs, color: c.waitText)),
                    ],
                  ]),
                ],
              ]),
            ),
          ]),
        ),
      ),
    );
  }
}

class _ListSkeleton extends StatelessWidget {
  const _ListSkeleton();
  @override
  Widget build(BuildContext context) {
    return _Group(children: [
      for (var i = 0; i < 5; i++)
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 14, 14, 14),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Skeleton(width: 32, height: 32, radius: 10),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Skeleton(width: 140.0 + (i % 3) * 30, height: 13),
                const SizedBox(height: 8),
                const Skeleton(width: 90, height: 10),
                const SizedBox(height: 8),
                const Skeleton(height: 11),
              ]),
            ),
          ]),
        ),
    ]);
  }
}
