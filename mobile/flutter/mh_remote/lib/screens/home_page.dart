// 彗心主壳：全宽四栏底栏（新对话 / 会话 / 团队 / 工作台），对齐温润极简设计基线。

import 'dart:ui' show ImageFilter;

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
import '../ui/tokens.dart';
import '../ui/widgets.dart';
import 'connect_page.dart';
import 'new_task_sheet.dart';
import 'request_cards.dart';
import 'session_page.dart';
import 'settings_page.dart';

enum ListFilter { all, running, waiting, failed }

class HomePage extends ConsumerStatefulWidget {
  const HomePage({super.key});
  @override
  ConsumerState<HomePage> createState() => _HomePageState();
}

class _HomePageState extends ConsumerState<HomePage> with WidgetsBindingObserver {
  int _tab = 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    ref.read(workspaceProvider.notifier).setForeground(state == AppLifecycleState.resumed);
  }

  void _openSession(String sessionId, String title) {
    Navigator.of(context).push(
      MaterialPageRoute(builder: (_) => SessionPage(sessionId: sessionId, initialTitle: title)),
    );
  }

  void _goTab(int index) {
    if (_tab == index) return;
    HapticFeedback.selectionClick();
    FocusScope.of(context).unfocus();
    setState(() => _tab = index);
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final ws = ref.watch(workspaceProvider);
    final attentionCount = ws.data?.attention.length ?? 0;
    final keyboardOpen = MediaQuery.viewInsetsOf(context).bottom > 100;

    return Scaffold(
      backgroundColor: c.bg,
      body: IndexedStack(
        index: _tab,
        children: [
          _ComposeTab(onOpenSession: _openSession, onGoTab: _goTab),
          _SessionsTab(onOpenSession: _openSession, onGoCompose: () => _goTab(0)),
          _TeamTab(onOpenSession: _openSession, onGoCompose: () => _goTab(0)),
          const _HubTab(),
        ],
      ),
      bottomNavigationBar: keyboardOpen
          ? null
          : _BottomTabBar(
              current: _tab,
              sessionsBadge: attentionCount > 0,
              onSelect: _goTab,
            ),
    );
  }
}

class _BottomTabBar extends StatelessWidget {
  const _BottomTabBar({required this.current, required this.sessionsBadge, required this.onSelect});
  final int current;
  final bool sessionsBadge;
  final ValueChanged<int> onSelect;

  static const _tabs = [
    ('compose', '新对话'),
    ('message', '会话'),
    ('team', '团队'),
    ('layers', '工作台'),
  ];

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final bottomPad = MediaQuery.paddingOf(context).bottom;
    return ClipRect(
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 18, sigmaY: 18),
        child: Container(
          decoration: BoxDecoration(
            color: c.bg.withValues(alpha: .88),
            border: Border(top: BorderSide(color: c.line, width: .6)),
          ),
          padding: EdgeInsets.fromLTRB(8, 4, 8, bottomPad > 0 ? bottomPad : 8),
          child: Row(children: [
            for (var i = 0; i < _tabs.length; i++)
              Expanded(
                child: Pressable(
                  key: Key('tab-$i'),
                  onTap: () => onSelect(i),
                  scale: .93,
                  semanticLabel: '${_tabs[i].$2}${i == current ? '，当前页' : ''}',
                  child: SizedBox(
                    height: 46,
                    child: Stack(alignment: Alignment.center, children: [
                      Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                        MhIcon(
                          _tabs[i].$1,
                          size: 20,
                          color: i == current ? c.text1 : c.text3,
                          weight: i == current ? 1.12 : 0.95,
                        ),
                        const SizedBox(height: 2),
                        Text(
                          _tabs[i].$2,
                          style: TextStyle(
                            fontSize: 10.5,
                            fontWeight: i == current ? FontWeight.w600 : FontWeight.w500,
                            color: i == current ? c.text1 : c.text3,
                          ),
                        ),
                      ]),
                      if (i == 1 && sessionsBadge)
                        Positioned(
                          top: 5,
                          right: 26,
                          child: Container(
                            width: 7,
                            height: 7,
                            decoration: BoxDecoration(color: c.accent, shape: BoxShape.circle),
                          ),
                        ),
                    ]),
                  ),
                ),
              ),
          ]),
        ),
      ),
    );
  }
}

// ─────────────────────── Tab 0: 新对话（极简留白 + 单一智能体左右级联选模型） ───────────────────────

class _ComposeTab extends ConsumerStatefulWidget {
  const _ComposeTab({required this.onOpenSession, required this.onGoTab});
  final void Function(String sessionId, String title) onOpenSession;
  final ValueChanged<int> onGoTab;

  @override
  ConsumerState<_ComposeTab> createState() => _ComposeTabState();
}

class _ComposeTabState extends ConsumerState<_ComposeTab> {
  final _text = TextEditingController();
  final _focus = FocusNode();
  final _projectKey = GlobalKey();
  final _permKey = GlobalKey();
  final _agentKey = GlobalKey();
  final _attachKey = GlobalKey();
  String? _requestId;

  @override
  void initState() {
    super.initState();
    _text.addListener(() => setState(() {}));
    _focus.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _text.dispose();
    _focus.dispose();
    super.dispose();
  }

  String _greeting(DateTime now) {
    final h = now.hour;
    if (h < 6) return '夜深了';
    if (h < 11) return '上午好';
    if (h < 14) return '中午好';
    if (h < 18) return '下午好';
    return '晚上好';
  }

  Future<void> _submit(RemoteMeta? meta, AgentPrefsState prefs, bool supportsCreate) async {
    if (!supportsCreate) {
      await showMhSheet<void>(context, builder: (_) => const NeedsV2Sheet());
      return;
    }
    final text = _text.text.trim();
    if (text.isEmpty) return;
    if (meta == null) {
      showToast(context, '正在同步电脑端项目与智能体列表，请稍候');
      ref.invalidate(metaProvider);
      return;
    }
    final resolved = prefs.resolve(meta);
    if (resolved.projectId == null || resolved.engine == null) {
      showToast(context, '请先在电脑端配置可用项目与智能体');
      return;
    }
    _requestId ??= ref.read(commandProvider.notifier).newRequestId();
    final sent = _text.text;
    final outcome = await ref.read(commandProvider.notifier).submit(
      'createSession',
      CommandRequest(
        clientRequestId: _requestId!,
        type: 'createSession',
        payload: {
          'projectId': resolved.projectId,
          'engine': resolved.engine,
          if (!resolved.useDefault && resolved.model != null && resolved.model!.isNotEmpty) 'model': resolved.model,
          if (!resolved.useDefault && resolved.effort != null && resolved.effort!.isNotEmpty) 'effort': resolved.effort,
          'executionMode': 'project',
          'text': text,
        },
      ),
    );
    if (!mounted) return;
    if (outcome.accepted) {
      if (_text.text == sent) _text.clear();
      _requestId = null;
      showToast(context, '已发给电脑，任务出现后会同步到会话');
    } else if (outcome.unknown) {
      showToast(context, '$unknownResultMessage，请先在会话列表核对');
    } else if (outcome.error != null) {
      _requestId = null;
      showToast(context, outcome.error!);
    }
  }

  void _fillQuick(String text) {
    HapticFeedback.selectionClick();
    _text.text = text;
    _text.selection = TextSelection.collapsed(offset: text.length);
    _requestId = null;
    _focus.requestFocus();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final ws = ref.watch(workspaceProvider);
    final writable = ref.watch(writableProvider);
    final conn = ref.watch(connectionProvider);
    final now = ref.watch(clockProvider)();
    final metaAsync = conn.mode == ProtocolMode.v2 ? ref.watch(metaProvider) : const AsyncData<RemoteMeta?>(null);
    final meta = metaAsync.asData?.value;
    final prefs = ref.watch(agentPrefsProvider);
    final resolved = prefs.resolve(meta);
    final data = ws.data;
    final sessions = data?.sessions ?? const <SessionSummary>[];
    final byId = {for (final s in sessions) s.id: s};
    final attention = data?.attention ?? const <AttentionItem>[];
    final running = data?.running ?? const <RunningItem>[];
    final globalReceipts = ref.watch(commandProvider.select(
      (st) => st.receipts.where((r) => r.sessionId == null).toList().reversed.take(2).toList(),
    ));
    final busyCreate = ref.watch(commandProvider.select((st) => st.submitting.contains('createSession')));
    final supportsCreate = conn.client?.supportsCreate == true;
    final online = data?.device.online == true && !ws.networkError;

    // 合并顶部的轻量动态卡：先待处理，再运行中（去重），最多展示 3 条不占满视野。
    final liveIds = <String>{};
    final liveRows = <Widget>[];
    for (final a in attention.take(2)) {
      liveIds.add(a.sessionId);
      final s = byId[a.sessionId];
      final waitDur = a.kind == 'approval' ? formatElapsed(a.at ?? s?.approvalRequestedAt, now) : null;
      final baseSub = a.detail.isNotEmpty ? a.detail : _attentionFallback(a.kind);
      liveRows.add(_LiveRow(
        engine: s?.engine ?? 'codex',
        title: a.title.isNotEmpty ? a.title : (s?.title ?? '需要处理'),
        subtitle: waitDur != null ? '$baseSub · 已等待 $waitDur' : baseSub,
        waiting: true,
        onTap: () => widget.onOpenSession(a.sessionId, a.title),
      ));
    }
    for (final r in running) {
      if (liveRows.length >= 3 || liveIds.contains(r.sessionId)) continue;
      final s = byId[r.sessionId];
      final runDur = formatElapsed(r.startedAt ?? s?.runStartedAt, now);
      final baseSub = s?.preview.isNotEmpty == true ? s!.preview : '正在电脑端执行…';
      liveRows.add(_LiveRow(
        engine: r.engine.isNotEmpty ? r.engine : (s?.engine ?? 'codex'),
        title: s?.title ?? '运行中任务',
        subtitle: runDur != null ? '已运行 $runDur · $baseSub' : baseSub,
        waiting: false,
        onTap: () => widget.onOpenSession(r.sessionId, s?.title ?? ''),
      ));
    }

    final projLabel = meta?.projects.where((p) => p.id == resolved.projectId).firstOrNull?.label ??
        meta?.projects.firstOrNull?.label ??
        (conn.mode == ProtocolMode.v1 ? '兼容模式 v1' : (meta == null ? '同步项目…' : '未配置项目'));
    final engId = resolved.engine ?? meta?.engines.firstOrNull?.id ?? 'codex';
    final hasText = _text.text.trim().isNotEmpty;
    final canSend = writable && hasText && !busyCreate;

    return SafeArea(
      bottom: false,
      child: Column(children: [
        // 顶栏：原版彗心徽标 + 彗心 + 右侧安静主机在线点
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 6),
          child: Row(children: [
            Container(
              width: 26,
              height: 26,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: const Color(0xFF1C1B1E),
                borderRadius: BorderRadius.circular(7),
                border: c.isDark ? Border.all(color: c.lineStrong, width: .6) : null,
              ),
              child: const MhMark(size: 17, color: Colors.white),
            ),
            const SizedBox(width: 9),
            Text('彗心', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: c.text1, letterSpacing: -.3)),
            const Spacer(),
            Pressable(
              onTap: () => widget.onGoTab(3),
              semanticLabel: online ? '工作电脑在线，查看连接状态' : '工作电脑离线，查看连接状态',
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 6),
                child: Row(mainAxisSize: MainAxisSize.min, children: [
                  Container(
                    width: 6.5,
                    height: 6.5,
                    decoration: BoxDecoration(
                      color: ws.networkError ? c.err : online ? c.ok : c.text4,
                      shape: BoxShape.circle,
                    ),
                  ),
                  const SizedBox(width: 6),
                  Text(
                    ws.networkError
                        ? '网络异常'
                        : online
                            ? (data?.device.name ?? '工作电脑')
                            : '电脑离线',
                    style: TextStyle(fontSize: 12, color: c.text3),
                  ),
                ]),
              ),
            ),
          ]),
        ),

        // 中部留白与轻量进行中卡
        Expanded(
          child: RefreshIndicator(
            color: c.text1,
            backgroundColor: c.raised,
            onRefresh: () async {
              await ref.read(workspaceProvider.notifier).refresh();
              if (conn.mode == ProtocolMode.v2) ref.invalidate(metaProvider);
            },
            child: LayoutBuilder(
              builder: (context, constraints) => SingleChildScrollView(
                physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
                child: ConstrainedBox(
                  constraints: BoxConstraints(minHeight: (constraints.maxHeight - 16).clamp(0, double.infinity)),
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      // 上部：离线提示 / 轻量动态卡 / 全局回执
                      Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                        if (data != null && !writable) ...[
                          NoticeBar(
                            tone: ws.networkError ? NoticeTone.err : NoticeTone.wait,
                            text: ws.networkError
                                ? '暂时连不上服务器，请下拉刷新重试。'
                                : '电脑离线时只能查看，不能发送、审批或新建任务。',
                          ),
                          const SizedBox(height: 10),
                        ],
                        if (liveRows.isNotEmpty)
                          Container(
                            decoration: BoxDecoration(
                              color: c.raised,
                              borderRadius: BorderRadius.circular(18),
                              border: Border.all(color: c.line, width: .6),
                              boxShadow: c.shadowCard,
                            ),
                            clipBehavior: Clip.antiAlias,
                            child: Column(children: [
                              for (var i = 0; i < liveRows.length; i++) ...[
                                if (i > 0) Divider(height: .6, thickness: .6, color: c.line),
                                liveRows[i],
                              ],
                            ]),
                          ),
                        if (globalReceipts.isNotEmpty) ...[
                          const SizedBox(height: 10),
                          for (final r in globalReceipts)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 6),
                              child: ReceiptTile(
                                receipt: r,
                                onDismiss: () => ref.read(commandProvider.notifier).dismiss(r.id),
                                onOpen: r.resultSessionId == null ? null : () => widget.onOpenSession(r.resultSessionId!, ''),
                              ),
                            ),
                        ],
                      ]),

                      // 下部迎候与轻量快捷指令条（大量呼吸留白）
                      Padding(
                        padding: const EdgeInsets.only(top: 24),
                        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                          Text(
                            _greeting(now),
                            style: TextStyle(fontSize: 22, fontWeight: FontWeight.w500, color: c.text1, height: 1.32, letterSpacing: -.4),
                          ),
                          Text(
                            '想交给智能体处理什么？',
                            style: TextStyle(fontSize: 22, fontWeight: FontWeight.w400, color: c.text3, height: 1.35, letterSpacing: -.3),
                          ),
                          const SizedBox(height: 14),
                          SingleChildScrollView(
                            scrollDirection: Axis.horizontal,
                            child: Row(children: [
                              _QuickPill(icon: 'sparkles', label: '审查改动', onTap: () => _fillQuick('审查当前未提交的代码改动，列出潜在风险')),
                              const SizedBox(width: 7),
                              _QuickPill(icon: 'layers', label: '梳理方案', onTap: () => _fillQuick('先梳理实现方案与影响范围，确认后再动手')),
                              const SizedBox(width: 7),
                              _QuickPill(icon: 'terminal', label: '补齐测试', onTap: () => _fillQuick('为最近修改的模块补齐回归测试并汇报结果')),
                            ]),
                          ),
                        ]),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),

        // 底部极简温润输入舱（仅单一智能体入口，右侧绝不塞模型选择）
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 2, 12, 10),
          child: AnimatedContainer(
            duration: MhMotion.of(context, MhMotion.quick),
            decoration: BoxDecoration(
              color: c.raised,
              borderRadius: BorderRadius.circular(22),
              border: Border.all(color: _focus.hasFocus ? c.lineStrong : c.lineInput, width: .9),
              boxShadow: c.shadowComposer,
            ),
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              // 顶部安静上下文行：项目 + 权限（绝无只读选项）
              Padding(
                padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
                child: Row(children: [
                  Expanded(
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: Pressable(
                        key: _projectKey,
                        onTap: meta != null && meta.projects.isNotEmpty
                            ? () async {
                                final picked = await showAnchoredMenu<String>(
                                  context,
                                  anchorKey: _projectKey,
                                  title: '工作文件夹',
                                  items: [
                                    for (final p in meta.projects)
                                      AnchoredMenuItem(value: p.id, label: p.label, icon: 'folder', selected: p.id == resolved.projectId),
                                  ],
                                );
                                if (picked != null) {
                                  ref.read(agentPrefsProvider.notifier).setProject(picked);
                                  _requestId = null;
                                }
                              }
                            : null,
                        semanticLabel: '选择工作项目，$projLabel',
                        child: Row(mainAxisSize: MainAxisSize.min, children: [
                          MhIcon('folder', size: 13, color: c.text3),
                          const SizedBox(width: 5),
                          Flexible(
                            child: Text(projLabel, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: c.text3)),
                          ),
                          if (meta != null && meta.projects.isNotEmpty) ...[
                            const SizedBox(width: 2),
                            MhIcon('chevron-down', size: 11.5, color: c.text3),
                          ],
                        ]),
                      ),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Pressable(
                    key: _permKey,
                    onTap: () => showAnchoredMenu<String>(
                      context,
                      anchorKey: _permKey,
                      title: '执行权限',
                      items: const [
                        AnchoredMenuItem(
                          value: 'project',
                          label: '请求批准',
                          subtitle: '默认 · 可修改项目，高风险命令前确认',
                          icon: 'shield',
                          selected: true,
                        ),
                      ],
                      footerNote: '完全访问涉及无确认执行，当前由安全边界锁定仅可在电脑端开启。',
                    ),
                    semanticLabel: '执行权限，请求批准',
                    child: Row(mainAxisSize: MainAxisSize.min, children: [
                      MhIcon('shield', size: 13, color: c.text3),
                      const SizedBox(width: 4),
                      Text('请求批准', style: TextStyle(fontSize: 12, color: c.text3)),
                    ]),
                  ),
                ]),
              ),
              TextField(
                key: const Key('compose-input'),
                controller: _text,
                focusNode: _focus,
                minLines: 1,
                maxLines: 5,
                maxLength: 16000,
                textInputAction: TextInputAction.newline,
                keyboardType: TextInputType.multiline,
                onChanged: (_) => _requestId = null,
                style: TextStyle(fontSize: MhType.fsMd, color: c.text1, height: 1.5),
                decoration: InputDecoration(
                  border: InputBorder.none,
                  counterText: '',
                  contentPadding: const EdgeInsets.fromLTRB(14, 8, 14, 6),
                  hintText: supportsCreate ? '输入任务或问题…' : '升级服务器至 v2 后即可手机发起新对话…',
                  hintStyle: TextStyle(fontSize: MhType.fsMd, color: c.text3),
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(7, 0, 8, 8),
                child: Row(children: [
                  Pressable(
                    key: _attachKey,
                    onTap: () async {
                      final prompt = await showAnchoredMenu<String>(
                        context,
                        anchorKey: _attachKey,
                        title: '常用任务模板',
                        items: const [
                          AnchoredMenuItem(value: '审查当前改动并总结风险点', label: '代码改动审查', icon: 'sparkles'),
                          AnchoredMenuItem(value: '先给出分步改造计划，确认后再改代码', label: '先出方案再执行', icon: 'plan'),
                          AnchoredMenuItem(value: '运行核心回归测试并整理失败原因', label: '跑回归并排查', icon: 'terminal'),
                        ],
                      );
                      if (prompt != null) _fillQuick(prompt);
                    },
                    scale: .9,
                    semanticLabel: '常用任务模板',
                    child: SizedBox(width: 32, height: 32, child: Center(child: MhIcon('plus', size: 17, color: c.text2))),
                  ),
                  const SizedBox(width: 2),
                  // 单一智能体触发器：点击弹出左侧智能体 + 右侧级联模型与折叠强度选框
                  Pressable(
                    key: _agentKey,
                    onTap: () async {
                      if (!supportsCreate) {
                        await showMhSheet<void>(context, builder: (_) => const NeedsV2Sheet());
                        return;
                      }
                      if (meta == null || meta.engines.isEmpty) {
                        showToast(context, '等待电脑同步智能体目录');
                        ref.invalidate(metaProvider);
                        return;
                      }
                      final picked = await showAgentModelCascade(
                        context,
                        anchorKey: _agentKey,
                        engines: meta.engines,
                        currentEngine: engId,
                        currentModel: resolved.model,
                        currentEffort: resolved.effort,
                        useDefault: resolved.useDefault,
                        perAgent: prefs.perAgent,
                        onEngineSwitched: (id) {
                          ref.read(agentPrefsProvider.notifier).setActiveEngine(id);
                          _requestId = null;
                        },
                      );
                      if (picked != null && context.mounted) {
                        ref.read(agentPrefsProvider.notifier).setChoice(picked);
                        _requestId = null;
                        final eng = meta.engines.where((e) => e.id == picked.engine).firstOrNull;
                        final modName = picked.useDefault
                            ? '默认配置'
                            : (eng?.models.where((m) => m.id == picked.model).firstOrNull?.name ?? picked.model ?? '');
                        final efText = !picked.useDefault && picked.effort != null ? ' · ${effortLabel(picked.effort!)}' : '';
                        showToast(context, '${engineName(picked.engine)}${modName.isNotEmpty ? ' · $modName' : ''}$efText');
                      }
                    },
                    scale: .96,
                    semanticLabel: '选择智能体与模型，当前 ${engineName(engId)}',
                    child: Container(
                      key: const Key('compose-agent-trigger'),
                      height: 32,
                      padding: const EdgeInsets.symmetric(horizontal: 6),
                      decoration: BoxDecoration(borderRadius: BorderRadius.circular(9)),
                      child: Row(mainAxisSize: MainAxisSize.min, children: [
                        EngineTile(engId, size: 20),
                        const SizedBox(width: 6),
                        Text(
                          engineName(engId),
                          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: c.text1),
                        ),
                        const SizedBox(width: 3),
                        MhIcon('chevron-down', size: 11.5, color: c.text3),
                      ]),
                    ),
                  ),
                  const Spacer(),
                  Pressable(
                    key: const Key('compose-send-btn'),
                    onTap: (!supportsCreate || canSend) ? () => _submit(meta, prefs, supportsCreate) : null,
                    scale: .88,
                    haptic: true,
                    semanticLabel: '发送新对话',
                    child: AnimatedContainer(
                      duration: MhMotion.of(context, MhMotion.quick),
                      width: 32,
                      height: 32,
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: (supportsCreate ? canSend : true) ? c.primary : c.sunken,
                        shape: BoxShape.circle,
                      ),
                      child: busyCreate
                          ? SizedBox.square(dimension: 14, child: CircularProgressIndicator(strokeWidth: 1.8, color: c.onPrimary))
                          : MhIcon('arrow-up', size: 16, color: (supportsCreate ? canSend : true) ? c.onPrimary : c.text3, weight: 1.25),
                    ),
                  ),
                ]),
              ),
            ]),
          ),
        ),
      ]),
    );
  }
}

class _LiveRow extends StatelessWidget {
  const _LiveRow({
    required this.engine,
    required this.title,
    required this.subtitle,
    required this.waiting,
    required this.onTap,
  });

  final String engine;
  final String title;
  final String subtitle;
  final bool waiting;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Pressable(
      onTap: onTap,
      scale: .99,
      pressedColor: c.fillPress,
      semanticLabel: '$title，$subtitle',
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 11),
        child: Row(children: [
          EngineTile(engine, size: 28),
          const SizedBox(width: 11),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(title, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: c.text1)),
              const SizedBox(height: 1),
              Text(
                subtitle,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 12, color: waiting ? c.waitText : c.text3),
              ),
            ]),
          ),
          const SizedBox(width: 10),
          if (waiting)
            Container(
              height: 28,
              padding: const EdgeInsets.symmetric(horizontal: 12),
              alignment: Alignment.center,
              decoration: BoxDecoration(color: c.primary, borderRadius: BorderRadius.circular(14)),
              child: Text('处理', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w500, color: c.onPrimary)),
            )
          else
            SizedBox.square(dimension: 14, child: CircularProgressIndicator(strokeWidth: 1.6, color: c.text3)),
        ]),
      ),
    );
  }
}

class _QuickPill extends StatelessWidget {
  const _QuickPill({required this.icon, required this.label, required this.onTap});
  final String icon;
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Pressable(
      onTap: onTap,
      scale: .96,
      semanticLabel: label,
      child: Container(
        height: 32,
        padding: const EdgeInsets.symmetric(horizontal: 13),
        decoration: BoxDecoration(
          color: c.raised,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: c.line, width: .8),
          boxShadow: const [BoxShadow(color: Color(0x06000000), blurRadius: 3, offset: Offset(0, 1))],
        ),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          MhIcon(icon, size: 13.5, color: c.text3),
          const SizedBox(width: 6),
          Text(label, style: TextStyle(fontSize: 12.5, color: c.text2)),
        ]),
      ),
    );
  }
}

// ─────────────────────── Tab 1: 会话列表（项目分组 + 搜索 + 筛选 + 左滑置顶/归档） ───────────────────────

class _SessionsTab extends ConsumerStatefulWidget {
  const _SessionsTab({required this.onOpenSession, required this.onGoCompose});
  final void Function(String sessionId, String title) onOpenSession;
  final VoidCallback onGoCompose;

  @override
  ConsumerState<_SessionsTab> createState() => _SessionsTabState();
}

class _SessionsTabState extends ConsumerState<_SessionsTab> {
  final _search = TextEditingController();
  final _projFilterKey = GlobalKey();
  ListFilter _filter = ListFilter.all;
  String? _projectFilter;
  String _query = '';

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  List<SessionSummary> _visible(List<SessionSummary> all, ListFilter filter) {
    final q = _query.trim().toLowerCase();
    return all.where((s) {
      if (_projectFilter != null && s.project?.id != _projectFilter) return false;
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
    final c = context.mh;
    final ws = ref.watch(workspaceProvider);
    final writable = ref.watch(writableProvider);
    final conn = ref.watch(connectionProvider);
    final now = ref.watch(clockProvider)();
    final data = ws.data;
    final sessions = data?.sessions ?? const <SessionSummary>[];
    final visible = _visible(sessions, _filter);
    int count(ListFilter f) => _visible(sessions, f).length;

    // 收集可用项目用于顶部项目筛选
    final projects = <String, String>{};
    for (final s in sessions) {
      if (s.project != null) projects[s.project!.id] = s.project!.label;
    }

    // 按项目分组，组内置顶优先
    final groups = <String, List<SessionSummary>>{};
    for (final s in visible) {
      final label = s.project?.label ?? '未分组';
      (groups[label] ??= []).add(s);
    }
    for (final list in groups.values) {
      list.sort((a, b) {
        if (a.pinned != b.pinned) return a.pinned ? -1 : 1;
        return (b.lastActivityAt ?? DateTime(0)).compareTo(a.lastActivityAt ?? DateTime(0));
      });
    }

    final currentProjLabel = _projectFilter == null ? '全部项目' : (projects[_projectFilter] ?? '全部项目');

    return SafeArea(
      bottom: false,
      child: RefreshIndicator(
        color: c.text1,
        backgroundColor: c.raised,
        onRefresh: () => ref.read(workspaceProvider.notifier).refresh(),
        child: CustomScrollView(
          physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
          slivers: [
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(18, 8, 10, 6),
                child: Row(children: [
                  Text(conn.mode == ProtocolMode.v1 ? '共享会话' : '会话',
                      style: TextStyle(fontSize: 20, fontWeight: FontWeight.w600, color: c.text1, letterSpacing: -.3)),
                  const Spacer(),
                  if (projects.isNotEmpty)
                    Pressable(
                      key: _projFilterKey,
                      onTap: () async {
                        final picked = await showAnchoredMenu<String>(
                          context,
                          anchorKey: _projFilterKey,
                          title: '按项目筛选',
                          items: [
                            AnchoredMenuItem(value: '__all__', label: '全部项目', icon: 'folder', selected: _projectFilter == null),
                            for (final e in projects.entries)
                              AnchoredMenuItem(value: e.key, label: e.value, icon: 'folder', selected: _projectFilter == e.key),
                          ],
                        );
                        if (picked != null) setState(() => _projectFilter = picked == '__all__' ? null : picked);
                      },
                      semanticLabel: '按项目筛选，当前 $currentProjLabel',
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                        child: Row(mainAxisSize: MainAxisSize.min, children: [
                          MhIcon('folder', size: 13.5, color: c.text2),
                          const SizedBox(width: 4),
                          Text(currentProjLabel, style: TextStyle(fontSize: 12.5, color: c.text2)),
                          const SizedBox(width: 2),
                          MhIcon('chevron-down', size: 11.5, color: c.text3),
                        ]),
                      ),
                    ),
                  IconCircleButton(icon: 'plus', label: '新建对话', iconSize: 19, color: c.text1, onTap: widget.onGoCompose),
                ]),
              ),
            ),
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(16, 2, 16, 8),
              sliver: SliverToBoxAdapter(
                child: _SearchField(controller: _search, onChanged: (v) => setState(() => _query = v)),
              ),
            ),
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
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
            if (data == null && ws.loading)
              const SliverPadding(padding: EdgeInsets.symmetric(horizontal: 16), sliver: SliverToBoxAdapter(child: _ListSkeleton()))
            else if (data == null)
              SliverToBoxAdapter(
                child: EmptyState(
                  icon: 'server',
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
                        title: conn.mode == ProtocolMode.v1 ? '还没有共享会话' : '还没有会话',
                        body: conn.mode == ProtocolMode.v1 ? '在电脑端“设置 › 手机远控”勾选要共享的会话。' : '切换到「新对话」发一条任务，或在电脑上开始。',
                      )
                    : EmptyState(
                        icon: 'search',
                        title: '没有匹配的会话',
                        body: _query.isNotEmpty ? '换个关键词试试。' : '换个筛选条件试试。',
                        action: MhButton(
                          label: '清除筛选',
                          onTap: () => setState(() {
                            _filter = ListFilter.all;
                            _projectFilter = null;
                            _query = '';
                            _search.clear();
                          }),
                        ),
                      ),
              )
            else
              for (final entry in groups.entries) ...[
                SliverToBoxAdapter(
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(20, 10, 20, 6),
                    child: Text(entry.key, style: TextStyle(fontSize: 12, color: c.text3, fontWeight: FontWeight.w500)),
                  ),
                ),
                SliverPadding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  sliver: SliverToBoxAdapter(
                    child: _Group(children: [
                      for (final s in entry.value)
                        _SwipeableSessionRow(
                          session: s,
                          now: now,
                          canMutate: conn.mode == ProtocolMode.v2 && writable && !s.deleted,
                          onTap: () => widget.onOpenSession(s.id, s.title),
                          onPin: () => submitCommand(context, ref, 'setSession:${s.id}', 'setSession', s, {'pinned': !s.pinned}),
                          onArchive: () => submitCommand(context, ref, 'setSession:${s.id}', 'setSession', s, {'archived': true}),
                        ),
                    ]),
                  ),
                ),
              ],
            const SliverToBoxAdapter(child: SizedBox(height: 24)),
          ],
        ),
      ),
    );
  }
}

class _SwipeableSessionRow extends StatelessWidget {
  const _SwipeableSessionRow({
    required this.session,
    required this.now,
    required this.canMutate,
    required this.onTap,
    required this.onPin,
    required this.onArchive,
  });

  final SessionSummary session;
  final DateTime now;
  final bool canMutate;
  final VoidCallback onTap;
  final VoidCallback onPin;
  final VoidCallback onArchive;

  @override
  Widget build(BuildContext context) {
    final row = SessionRow(session: session, now: now, onTap: onTap);
    if (!canMutate) return row;
    final c = context.mh;
    return Dismissible(
      key: ValueKey('swipe-${session.id}'),
      direction: DismissDirection.horizontal,
      confirmDismiss: (dir) async {
        HapticFeedback.lightImpact();
        if (dir == DismissDirection.startToEnd) {
          onPin();
        } else {
          onArchive();
        }
        return false; // 等服务器回执刷新列表，避免本地假删
      },
      background: Container(
        color: c.text2,
        alignment: Alignment.centerLeft,
        padding: const EdgeInsets.only(left: 20),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          const MhIcon('pin', size: 16, color: Colors.white),
          const SizedBox(width: 6),
          Text(session.pinned ? '取消置顶' : '置顶', style: const TextStyle(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w500)),
        ]),
      ),
      secondaryBackground: Container(
        color: c.accent,
        alignment: Alignment.centerRight,
        padding: const EdgeInsets.only(right: 20),
        child: const Row(mainAxisSize: MainAxisSize.min, children: [
          Text('归档', style: TextStyle(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w500)),
          SizedBox(width: 6),
          MhIcon('archive', size: 16, color: Colors.white),
        ]),
      ),
      child: row,
    );
  }
}

// ─────────────────────── Tab 2: 团队（v2.1 团队空间、成员状态与按会话独立成员模型切换） ───────────────────────

class _TeamTab extends ConsumerStatefulWidget {
  const _TeamTab({required this.onOpenSession, required this.onGoCompose});
  final void Function(String sessionId, String title) onOpenSession;
  final VoidCallback onGoCompose;

  @override
  ConsumerState<_TeamTab> createState() => _TeamTabState();
}

class _TeamTabState extends ConsumerState<_TeamTab> {
  int _subTab = 0; // 0: 会话, 1: 成员
  String? _selectedSpaceId;

  Color? _parseHex(String? hex) {
    if (hex == null || hex.length != 7 || !hex.startsWith('#')) return null;
    final v = int.tryParse(hex.substring(1), radix: 16);
    return v == null ? null : Color(0xFF000000 | v);
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final ws = ref.watch(workspaceProvider);
    final conn = ref.watch(connectionProvider);
    final writable = ref.watch(writableProvider);
    final now = ref.watch(clockProvider)();
    final meta = conn.mode == ProtocolMode.v2 ? ref.watch(metaProvider).asData?.value : null;
    final allSessions = ws.data?.sessions ?? const <SessionSummary>[];
    final spaces = meta?.spaces ?? const <RemoteSpace>[];
    final teams = meta?.teams ?? const <RemoteTeam>[];

    final activeSpace = spaces.isEmpty
        ? null
        : spaces.where((sp) => sp.id == _selectedSpaceId).firstOrNull ?? spaces.first;

    final List<SessionSummary> teamSessions;
    if (activeSpace != null) {
      teamSessions = allSessions.where((s) => s.spaceId == activeSpace.id).toList();
    } else {
      teamSessions = allSessions.where((s) => s.isTeamSession).toList();
    }

    // 优先找到该空间下可直接调整成员模型的父级群聊会话
    final targetGroupSession = activeSpace == null
        ? null
        : teamSessions
            .where((s) => s.sessionKind == 'group' && s.parentSessionId == null && s.workflowId == null && !s.deleted)
            .firstOrNull;

    final memberCount = activeSpace != null ? activeSpace.members.length : teams.fold<int>(0, (sum, t) => sum + t.steps.length);

    return SafeArea(
      bottom: false,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(18, 8, 10, 6),
          child: Row(children: [
            Text('团队', style: TextStyle(fontSize: 20, fontWeight: FontWeight.w600, color: c.text1, letterSpacing: -.3)),
            const Spacer(),
            IconCircleButton(icon: 'plus', label: '新建协作任务', iconSize: 19, color: c.text1, onTap: widget.onGoCompose),
          ]),
        ),
        if (spaces.isNotEmpty) ...[
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: Row(children: [
              for (var i = 0; i < spaces.length; i++) ...[
                if (i > 0) const SizedBox(width: 8),
                _SpaceChip(
                  space: spaces[i],
                  colorDot: _parseHex(spaces[i].color) ?? c.accent,
                  selected: spaces[i].id == activeSpace?.id,
                  onTap: () {
                    HapticFeedback.selectionClick();
                    setState(() => _selectedSpaceId = spaces[i].id);
                  },
                ),
              ],
            ]),
          ),
        ],
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
          child: Row(children: [
            SizedBox(
              width: 196,
              child: _PillSegmented(
                value: _subTab,
                onChanged: (v) => setState(() => _subTab = v),
                options: [(0, '会话 ${teamSessions.length}'), (1, '成员 $memberCount')],
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Text(
                activeSpace != null
                    ? spaceModeLabel(activeSpace.mode)
                    : teams.isNotEmpty
                        ? '${teams.length} 个团队编排'
                        : '与电脑端实时同步',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                textAlign: TextAlign.right,
                style: TextStyle(fontSize: 12, color: c.text3),
              ),
            ),
          ]),
        ),
        if (meta?.spacesTruncated == true)
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: NoticeBar(tone: NoticeTone.wait, text: '团队数量超过上限，仅同步前部分完整团队目录。'),
          ),
        Expanded(
          child: RefreshIndicator(
            color: c.text1,
            backgroundColor: c.raised,
            onRefresh: () async {
              await ref.read(workspaceProvider.notifier).refresh();
              if (conn.mode == ProtocolMode.v2) ref.invalidate(metaProvider);
            },
            child: _subTab == 0
                ? _buildTeamSessions(c, teamSessions, now)
                : activeSpace != null
                    ? _buildSpaceMembers(c, activeSpace, meta!, teamSessions, targetGroupSession, writable)
                    : _buildLegacyTeamMembers(c, teams),
          ),
        ),
      ]),
    );
  }

  Widget _buildTeamSessions(MhColors c, List<SessionSummary> teamSessions, DateTime now) {
    if (teamSessions.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
        children: [
          const SizedBox(height: 52),
          EmptyState(
            icon: 'team',
            title: '暂无进行中的团队会话',
            body: '在电脑端发起多智能体群聊或工作流协同后，团队群聊、成员单聊与分轨进度会自动同步到这里。',
            action: MhButton(label: '去发起新对话', tone: ButtonTone.secondary, onTap: widget.onGoCompose),
          ),
        ],
      );
    }
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
      children: [
        _Group(children: [
          for (final s in teamSessions) SessionRow(session: s, now: now, onTap: () => widget.onOpenSession(s.id, s.title)),
        ]),
      ],
    );
  }

  Widget _buildSpaceMembers(
    MhColors c,
    RemoteSpace space,
    RemoteMeta meta,
    List<SessionSummary> spaceSessions,
    SessionSummary? groupSession,
    bool writable,
  ) {
    if (space.members.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
        children: const [
          SizedBox(height: 52),
          EmptyState(icon: 'users', title: '该团队暂无成员', body: '在电脑端添加团队成员后会自动同步。'),
        ],
      );
    }
    final submitting = ref.watch(commandProvider.select((st) => st.submitting));
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
      children: [
        if (groupSession != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 0, 4, 10),
            child: Text(
              '点击成员可为「${groupSession.title.isNotEmpty ? groupSession.title : '团队群聊'}」调整该成员模型与思考强度。',
              style: TextStyle(fontSize: 12, color: c.text3, height: 1.45),
            ),
          )
        else
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 0, 4, 10),
            child: Text(
              '在电脑端创建或共享该团队的群聊/成员会话后，可按会话独立切换成员模型。',
              style: TextStyle(fontSize: 12, color: c.text3, height: 1.45),
            ),
          ),
        for (final m in space.members) ...[
          Builder(builder: (context) {
            final targetSession = groupSession ??
                spaceSessions
                    .where((s) => s.sessionKind == 'member' && s.memberId == m.id && s.parentSessionId == null && s.workflowId == null && !s.deleted)
                    .firstOrNull;
            final engineOpt = meta.engines.where((e) => e.id == m.engine).firstOrNull;
            final detail = targetSession != null ? ref.watch(sessionProvider(targetSession.id)).detail : null;
            final override = detail?.memberModels[m.id];
            final effModel = override?.model ?? m.model;
            final effEffort = override?.model != null ? override?.effort : m.effort;
            final modelLabel = engineOpt?.models.where((x) => x.id == effModel).firstOrNull?.name ?? effModel ?? '默认配置';
            final cmdKey = targetSession != null ? 'setMemberModel:${targetSession.id}:${m.id}' : '';
            final busy = cmdKey.isNotEmpty && submitting.contains(cmdKey);
            final canSwitch = writable && targetSession != null && space.revision != null && engineOpt != null && engineOpt.available && engineOpt.models.isNotEmpty;
            final memberKey = GlobalKey();
            final (stLabel, stBg, stFg) = switch (m.status) {
              'running' => ('运行中', c.accentSoft, c.accentText),
              'waiting' => ('等待处理', c.waitSoft, c.waitText),
              'idle' => ('待命', c.okSoft, c.okText),
              'offline' => ('离线', c.sunken, c.text3),
              _ => (null, null, null),
            };
            return Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: Pressable(
                key: memberKey,
                onTap: canSwitch && !busy
                    ? () async {
                        final picked = await showMemberModelPicker(
                          context,
                          anchorKey: memberKey,
                          engine: engineOpt,
                          memberName: m.name,
                          memberDuty: m.duty,
                          currentModel: effModel,
                          currentEffort: effEffort,
                        );
                        if (picked == null || !context.mounted) return;
                        final out = await submitCommand(
                          context,
                          ref,
                          cmdKey,
                          'setMemberModel',
                          targetSession,
                          {
                            'spaceId': space.id,
                            'spaceRevision': space.revision,
                            'expectedRev': targetSession.rev,
                            'memberId': m.id,
                            'model': picked.model,
                            'effort': picked.effort,
                          },
                        );
                        if (!out.accepted) {
                          ref.invalidate(metaProvider);
                          ref.read(workspaceProvider.notifier).refresh();
                        } else if (context.mounted) {
                          showToast(context, '已提交 ${m.name} 模型调整');
                        }
                      }
                    : null,
                scale: .99,
                semanticLabel: '${m.name}，${m.duty}，${engineName(m.engine)}，$modelLabel',
                child: MhCard(
                  key: Key('space-member-${m.id}'),
                  padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
                  radius: 18,
                  child: Row(children: [
                    EngineTile(m.engine, size: 36),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Row(children: [
                          Flexible(
                            child: Text(m.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: c.text1)),
                          ),
                          if (stLabel != null) ...[
                            const SizedBox(width: 7),
                            Container(
                              height: 19,
                              padding: const EdgeInsets.symmetric(horizontal: 7),
                              alignment: Alignment.center,
                              decoration: BoxDecoration(color: stBg, borderRadius: BorderRadius.circular(999)),
                              child: Text(stLabel, style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w500, color: stFg)),
                            ),
                          ],
                        ]),
                        const SizedBox(height: 3),
                        Text(
                          [if (m.duty.isNotEmpty) m.duty, engineName(m.engine)].join(' · '),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 12, color: c.text3),
                        ),
                        const SizedBox(height: 6),
                        Row(children: [
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                            decoration: BoxDecoration(color: c.sunken, borderRadius: BorderRadius.circular(8)),
                            child: Row(mainAxisSize: MainAxisSize.min, children: [
                              Text(
                                effEffort != null ? '$modelLabel · ${effortLabel(effEffort)}' : modelLabel,
                                style: TextStyle(fontSize: 11.5, color: c.text2, fontWeight: FontWeight.w500),
                              ),
                              if (busy) ...[
                                const SizedBox(width: 6),
                                SizedBox.square(dimension: 10, child: CircularProgressIndicator(strokeWidth: 1.4, color: c.text3)),
                              ] else if (canSwitch) ...[
                                const SizedBox(width: 4),
                                MhIcon('chevron-down', size: 11, color: c.text3),
                              ],
                            ]),
                          ),
                        ]),
                      ]),
                    ),
                  ]),
                ),
              ),
            );
          }),
        ],
      ],
    );
  }

  Widget _buildLegacyTeamMembers(MhColors c, List<RemoteTeam> teams) {
    if (teams.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
        children: const [
          SizedBox(height: 52),
          EmptyState(
            icon: 'users',
            title: '电脑端暂未同步团队成员',
            body: '在电脑端创建团队空间并开启同步后，这里将展示成员分工、实时状态与独立模型配置。',
          ),
        ],
      );
    }
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
      children: [
        for (final t in teams) ...[
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 4, 4, 8),
            child: Text(t.name, style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: c.text2)),
          ),
          for (final step in t.steps)
            Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: MhCard(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
                radius: 18,
                child: Row(children: [
                  EngineTile(step.engine, size: 36),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text(step.role.isNotEmpty ? step.role : engineName(step.engine),
                          style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: c.text1)),
                      const SizedBox(height: 2),
                      Text(engineName(step.engine), style: TextStyle(fontSize: 12, color: c.text3)),
                    ]),
                  ),
                ]),
              ),
            ),
          const SizedBox(height: 8),
        ],
      ],
    );
  }
}

class _SpaceChip extends StatelessWidget {
  const _SpaceChip({required this.space, required this.colorDot, required this.selected, required this.onTap});
  final RemoteSpace space;
  final Color colorDot;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Pressable(
      onTap: onTap,
      scale: .96,
      semanticLabel: '${space.name}${selected ? '，已选中' : ''}',
      child: AnimatedContainer(
        duration: MhMotion.of(context, MhMotion.quick),
        height: 32,
        padding: const EdgeInsets.symmetric(horizontal: 11),
        decoration: BoxDecoration(
          color: selected ? c.primary : c.raised,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: selected ? c.primary : c.line, width: .8),
        ),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          Container(
            width: 7,
            height: 7,
            decoration: BoxDecoration(color: selected ? c.onPrimary : colorDot, shape: BoxShape.circle),
          ),
          const SizedBox(width: 6),
          Text(
            space.name,
            style: TextStyle(fontSize: 12.5, fontWeight: selected ? FontWeight.w600 : FontWeight.w500, color: selected ? c.onPrimary : c.text2),
          ),
        ]),
      ),
    );
  }
}

class _PillSegmented extends StatelessWidget {
  const _PillSegmented({required this.value, required this.onChanged, required this.options});
  final int value;
  final ValueChanged<int> onChanged;
  final List<(int, String)> options;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final idx = options.indexWhere((o) => o.$1 == value).clamp(0, options.length - 1);
    return Container(
      height: 34,
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(color: c.sunken, borderRadius: BorderRadius.circular(11)),
      child: LayoutBuilder(builder: (context, box) {
        final w = box.maxWidth / options.length;
        return Stack(children: [
          AnimatedPositioned(
            duration: MhMotion.of(context, MhMotion.smooth),
            curve: MhMotion.springSnappy,
            left: w * idx,
            top: 0,
            bottom: 0,
            width: w,
            child: Container(
              decoration: BoxDecoration(
                color: c.raised,
                borderRadius: BorderRadius.circular(8),
                boxShadow: c.shadowCard,
              ),
            ),
          ),
          Row(children: [
            for (final (v, label) in options)
              Expanded(
                child: Pressable(
                  onTap: () => onChanged(v),
                  haptic: true,
                  semanticLabel: label,
                  child: Center(
                    child: Text(
                      label,
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: v == value ? FontWeight.w600 : FontWeight.w500,
                        color: v == value ? c.text1 : c.text2,
                      ),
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

// ─────────────────────── Tab 3: 工作台（设备连接、v2.2 只读工作台摘要、外观与取消配对） ───────────────────────

class _HubTab extends ConsumerWidget {
  const _HubTab();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final c = context.mh;
    final conn = ref.watch(connectionProvider);
    final ws = ref.watch(workspaceProvider);
    final writable = ref.watch(writableProvider);
    final now = ref.watch(clockProvider)();
    final theme = ref.watch(themeModeProvider);
    final v1 = conn.mode == ProtocolMode.v1;
    final data = ws.data;
    final wbAsync = v1 ? const AsyncData<RemoteWorkbench?>(null) : ref.watch(workbenchProvider);
    final wb = wbAsync.asData?.value;

    return SafeArea(
      bottom: false,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(18, 8, 10, 6),
          child: Row(children: [
            Text('工作台', style: TextStyle(fontSize: 20, fontWeight: FontWeight.w600, color: c.text1, letterSpacing: -.3)),
            const Spacer(),
            IconCircleButton(
              key: const Key('hub-settings-btn'),
              icon: 'gear',
              label: '设置',
              iconSize: 19,
              color: c.text2,
              onTap: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => const SettingsPage())),
            ),
          ]),
        ),
        Expanded(
          child: RefreshIndicator(
            color: c.text1,
            backgroundColor: c.raised,
            onRefresh: () async {
              await ref.read(workspaceProvider.notifier).refresh();
              if (!v1) ref.invalidate(workbenchProvider);
            },
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(parent: BouncingScrollPhysics()),
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 28),
              children: [
                DeviceCard(
                  device: data?.device,
                  loading: ws.loading && data == null,
                  networkError: ws.networkError,
                  mode: conn.mode ?? ProtocolMode.v2,
                  writable: writable,
                  running: data?.running.length ?? 0,
                  queued: data?.queued ?? 0,
                  now: now,
                ),
                const SizedBox(height: 18),
                _HubTitle('连接与同步'),
                _HubBox(children: [
                  _HubRow(
                    icon: conn.isLanPinned ? 'laptop' : 'server',
                    title: '连接方式',
                    trailing: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
                      decoration: BoxDecoration(color: conn.isLanPinned ? c.accentSoft : c.sunken, borderRadius: BorderRadius.circular(999)),
                      child: Text(
                        conn.isLanPinned ? '局域网直连' : '云端中继',
                        style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: conn.isLanPinned ? c.accentText : c.text2),
                      ),
                    ),
                  ),
                  _HubRow(
                    icon: 'globe',
                    title: '地址',
                    value: conn.server == null
                        ? '未设置'
                        : (conn.server!.hasPort ? '${conn.server!.host}:${conn.server!.port}' : conn.server!.host),
                  ),
                  if (conn.isLanPinned)
                    _HubRow(
                      icon: 'shield',
                      title: '证书指纹',
                      value: shortFingerprint(conn.fingerprint256!),
                      onTap: () async {
                        await Clipboard.setData(ClipboardData(text: conn.fingerprint256!));
                        if (context.mounted) showToast(context, '已复制证书 SHA-256 指纹');
                      },
                    ),
                  _HubRow(
                    icon: 'link',
                    title: '协议版本',
                    trailing: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
                      decoration: BoxDecoration(color: v1 ? c.waitSoft : c.okSoft, borderRadius: BorderRadius.circular(999)),
                      child: Text(v1 ? '兼容模式 v1' : 'v2 完整功能',
                          style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: v1 ? c.waitText : c.okText)),
                    ),
                  ),
                  _HubRow(
                    icon: 'refresh',
                    title: '重新检测服务器版本',
                    chevron: true,
                    onTap: () async {
                      final m = await ref.read(connectionProvider.notifier).redetect();
                      if (!context.mounted) return;
                      showToast(context, m == null ? '检测失败，请检查网络' : m == conn.mode ? '当前已是 ${m.id}' : '已切换到 ${m.id}，请重新配对');
                    },
                  ),
                  _HubRow(
                    icon: 'link',
                    title: '扫码配对 / 切换电脑',
                    chevron: true,
                    onTap: () => scanAndSwitchByQr(context, ref),
                  ),
                ]),
                const SizedBox(height: 18),
                Row(children: [
                  const _HubTitle('电脑端工作台摘要'),
                  const Spacer(),
                  if (wb?.available == true && wb?.capturedAt != null)
                    Padding(
                      padding: const EdgeInsets.only(right: 4, bottom: 7),
                      child: Text('更新于 ${relativeTime(wb!.capturedAt, now)}', style: TextStyle(fontSize: 11, color: c.text4)),
                    ),
                ]),
                if (v1)
                  const _HubBox(children: [
                    _HubRow(icon: 'layers', title: '工作台摘要', value: '升级至 v2 后可用'),
                  ])
                else if (wbAsync.isLoading && wb == null)
                  const MhCard(
                    radius: 18,
                    padding: EdgeInsets.all(14),
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Skeleton(width: 120, height: 13),
                      SizedBox(height: 10),
                      Skeleton(height: 11),
                      SizedBox(height: 8),
                      Skeleton(width: 180, height: 11),
                    ]),
                  )
                else if (wb == null || !wb.available)
                  MhCard(
                    key: const Key('workbench-unavailable'),
                    radius: 18,
                    padding: const EdgeInsets.all(14),
                    child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Container(
                        width: 28,
                        height: 28,
                        alignment: Alignment.center,
                        decoration: BoxDecoration(color: c.sunken, borderRadius: BorderRadius.circular(8)),
                        child: MhIcon('layers', size: 15, color: c.text3),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                          Text('工作台摘要未开启', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: c.text1)),
                          const SizedBox(height: 3),
                          Text(
                            '在电脑端“设置 › 手机远控”选择“全部任务”并开启“共享工作台只读摘要”，即可在此查看额度、定时任务、记忆与技能概况（只读）。',
                            style: TextStyle(fontSize: 12, color: c.text3, height: 1.5),
                          ),
                        ]),
                      ),
                    ]),
                  )
                else
                  _WorkbenchSections(workbench: wb, now: now),
                const SizedBox(height: 18),
                const _HubTitle('外观'),
                _HubBox(children: [
                  Padding(
                    padding: const EdgeInsets.all(6),
                    child: _ThemeSegmented(
                      value: theme,
                      onChanged: (m) => ref.read(themeModeProvider.notifier).set(m),
                    ),
                  ),
                ]),
                const SizedBox(height: 18),
                const _HubTitle('这台手机'),
                _HubBox(children: [
                  _HubRow(
                    icon: 'unlock',
                    title: '取消配对',
                    danger: true,
                    onTap: () => _confirmUnpair(context, ref, v1),
                  ),
                ]),
                const SizedBox(height: 18),
                const _HubTitle('关于'),
                _HubBox(children: [
                  _HubRow(
                    leading: Container(
                      width: 28,
                      height: 28,
                      alignment: Alignment.center,
                      decoration: BoxDecoration(color: const Color(0xFF1C1B1E), borderRadius: BorderRadius.circular(8)),
                      child: const MhMark(size: 18, color: Colors.white),
                    ),
                    title: '彗心',
                    value: '版本 $appVersion',
                  ),
                  const _HubRow(icon: 'shield', title: '执行边界', value: '任务始终在工作电脑本机执行'),
                ]),
              ],
            ),
          ),
        ),
      ]),
    );
  }

  Future<void> _confirmUnpair(BuildContext context, WidgetRef ref, bool v1) async {
    final c = context.mh;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('取消配对？', style: TextStyle(fontSize: MhType.fsXl, fontWeight: FontWeight.w600, color: c.text1)),
        content: Text(v1 ? '会退出当前登录。' : '会删除这台手机上的长期令牌，下次需要重新输入配对码。',
            style: TextStyle(fontSize: MhType.fsSm, color: c.text2, height: 1.5)),
        actionsPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
        actions: [
          MhButton(label: '保留', tone: ButtonTone.ghost, onTap: () => Navigator.of(ctx).pop(false)),
          MhButton(label: '取消配对', tone: ButtonTone.danger, onTap: () => Navigator.of(ctx).pop(true)),
        ],
      ),
    );
    if (ok != true || !context.mounted) return;
    await ref.read(connectionProvider.notifier).unpair();
  }
}

class _HubTitle extends StatelessWidget {
  const _HubTitle(this.text);
  final String text;
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.fromLTRB(4, 0, 4, 7),
        child: Text(text, style: TextStyle(fontSize: 12, color: context.mh.text3, fontWeight: FontWeight.w500)),
      );
}

class _HubBox extends StatelessWidget {
  const _HubBox({required this.children});
  final List<Widget> children;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Container(
      decoration: BoxDecoration(
        color: c.raised,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: c.line, width: .6),
        boxShadow: c.shadowCard,
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(children: [
        for (var i = 0; i < children.length; i++) ...[
          if (i > 0) Padding(padding: const EdgeInsets.only(left: 52), child: Divider(height: .6, thickness: .6, color: c.line)),
          children[i],
        ],
      ]),
    );
  }
}

class _HubRow extends StatelessWidget {
  const _HubRow({this.icon, this.leading, required this.title, this.value, this.trailing, this.onTap, this.chevron = false, this.danger = false});
  final String? icon;
  final Widget? leading;
  final String title;
  final String? value;
  final Widget? trailing;
  final VoidCallback? onTap;
  final bool chevron;
  final bool danger;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final row = Container(
      constraints: const BoxConstraints(minHeight: 50),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
      child: Row(children: [
        leading ??
            Container(
              width: 28,
              height: 28,
              alignment: Alignment.center,
              decoration: BoxDecoration(color: danger ? c.errSoft : c.sunken, borderRadius: BorderRadius.circular(8)),
              child: MhIcon(icon ?? 'info', size: 15.5, color: danger ? c.errText : c.text2),
            ),
        const SizedBox(width: 12),
        Text(title, style: TextStyle(fontSize: 14.5, color: danger ? c.errText : c.text1)),
        const SizedBox(width: 12),
        Expanded(
          child: value != null
              ? Text(value!, maxLines: 1, overflow: TextOverflow.ellipsis, textAlign: TextAlign.right, style: TextStyle(fontSize: 13, color: c.text3))
              : Align(alignment: Alignment.centerRight, child: trailing ?? const SizedBox.shrink()),
        ),
        if (chevron) ...[const SizedBox(width: 4), MhIcon('chevron-right', size: 15, color: c.text4)],
      ]),
    );
    if (onTap == null) return row;
    return Pressable(onTap: onTap, scale: .99, pressedColor: c.fillPress, semanticLabel: title, child: row);
  }
}

class _ThemeSegmented extends StatelessWidget {
  const _ThemeSegmented({required this.value, required this.onChanged});
  final ThemeMode value;
  final ValueChanged<ThemeMode> onChanged;

  static const _options = [
    (ThemeMode.light, '浅色', 'sun'),
    (ThemeMode.dark, '深色', 'moon'),
    (ThemeMode.system, '跟随系统', 'monitor'),
  ];

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final index = _options.indexWhere((o) => o.$1 == value).clamp(0, _options.length - 1);
    return Container(
      height: 40,
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(color: c.sunken, borderRadius: BorderRadius.circular(11)),
      child: LayoutBuilder(builder: (context, box) {
        final w = box.maxWidth / _options.length;
        return Stack(children: [
          AnimatedPositioned(
            duration: MhMotion.of(context, MhMotion.smooth),
            curve: MhMotion.springSnappy,
            left: w * index,
            top: 0,
            bottom: 0,
            width: w,
            child: Container(
              decoration: BoxDecoration(
                color: c.raised,
                borderRadius: BorderRadius.circular(8),
                boxShadow: c.shadowCard,
              ),
            ),
          ),
          Row(children: [
            for (final (v, label, icon) in _options)
              Expanded(
                child: Pressable(
                  onTap: () => onChanged(v),
                  haptic: true,
                  semanticLabel: '$label${v == value ? '，已选中' : ''}',
                  child: Center(
                    child: Row(mainAxisSize: MainAxisSize.min, children: [
                      MhIcon(icon, size: 14, color: v == value ? c.text1 : c.text3),
                      const SizedBox(width: 5),
                      Text(label,
                          style: TextStyle(fontSize: 13, fontWeight: v == value ? FontWeight.w600 : FontWeight.w400, color: v == value ? c.text1 : c.text3)),
                    ]),
                  ),
                ),
              ),
          ]),
        ]);
      }),
    );
  }
}

// ─────────────────────── 复用组件（DeviceCard / AttentionCard / SessionRow） ───────────────────────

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
    if (loading) {
      return const MhCard(
        radius: 18,
        child: Row(children: [
          Skeleton(width: 40, height: 40, radius: 12),
          SizedBox(width: 12),
          Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [Skeleton(width: 110, height: 14), SizedBox(height: 8), Skeleton(width: 170, height: 11)])),
        ]),
      );
    }
    final online = device?.online == true && !networkError;
    final title = device?.name ?? '工作电脑';
    final sub = networkError
        ? '暂时连不上服务器'
        : online
            ? [
                if (running > 0) '$running 个运行中',
                if (queued > 0) '$queued 个排队',
                if (running == 0 && queued == 0) '待命',
                if (device?.lastSyncAt != null) '同步于 ${relativeTime(device!.lastSyncAt, now)}',
              ].join(' · ')
            : device?.lastSeen != null
                ? '离线 · 上次在线 ${relativeTime(device!.lastSeen, now)}'
                : '电脑未在线';

    return MhCard(
      radius: 18,
      padding: const EdgeInsets.all(14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Container(
            width: 40,
            height: 40,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: online ? c.okSoft : c.sunken,
              borderRadius: BorderRadius.circular(12),
            ),
            child: MhIcon('laptop', size: 20, color: online ? c.okText : c.text3),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                Flexible(
                  child: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: c.text1)),
                ),
                const SizedBox(width: 8),
                Container(
                  height: 20,
                  padding: const EdgeInsets.symmetric(horizontal: 7),
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: networkError ? c.errSoft : online ? c.okSoft : c.sunken,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    networkError ? '网络异常' : online ? '在线' : '电脑离线',
                    style: TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: networkError ? c.errText : online ? c.okText : c.text3),
                  ),
                ),
              ]),
              const SizedBox(height: 2),
              Text(sub, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: c.text3)),
            ]),
          ),
        ]),
        if (!writable && device != null) ...[
          const SizedBox(height: 10),
          NoticeBar(
            tone: networkError ? NoticeTone.err : NoticeTone.wait,
            text: networkError ? '连不上服务器，请稍后刷新。' : '电脑离线时只能查看，不能发送、审批或新建任务。',
          ),
        ],
      ]),
    );
  }
}

class AttentionCard extends StatelessWidget {
  const AttentionCard({super.key, required this.item, required this.engine, this.project, required this.now, required this.onTap});
  final AttentionItem item;
  final String engine;
  final String? project;
  final DateTime now;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final failed = item.kind == 'failed';
    return Pressable(
      onTap: onTap,
      scale: .985,
      semanticLabel: '${item.title}，${_attentionFallback(item.kind)}',
      child: MhCard(
        radius: 16,
        padding: const EdgeInsets.all(14),
        child: Row(children: [
          EngineTile(engine, size: 32, badge: failed ? 'err' : 'wait'),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(item.title, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: c.text1)),
              const SizedBox(height: 2),
              Text(
                item.detail.isNotEmpty ? item.detail : _attentionFallback(item.kind),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 12.5, color: failed ? c.errText : c.waitText),
              ),
            ]),
          ),
          MhIcon('chevron-right', size: 15, color: c.text4),
        ]),
      ),
    );
  }
}

class SessionRow extends StatelessWidget {
  const SessionRow({super.key, required this.session, required this.now, required this.onTap});
  final SessionSummary session;
  final DateTime now;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final s = session;
    final running = statusGroup(s.status) == 'running';
    final waiting = statusGroup(s.status) == 'waiting' || s.pending.total > 0;
    final badge = StatusVisual.badgeOf(s.status);
    final runElapsed = running ? formatElapsed(s.runStartedAt, now) : null;
    final waitElapsed = s.pending.approvals > 0 ? formatElapsed(s.approvalRequestedAt, now) : null;
    final kindTag = switch (s.sessionKind) {
      'group' => '群聊',
      'lane' => '分轨',
      'member' => '成员',
      _ => null,
    };
    return Pressable(
      onTap: onTap,
      scale: .99,
      pressedColor: c.fillPress,
      semanticLabel: '${s.title}，${engineName(s.engine)}，${statusLabel(s.status)}',
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        child: Row(children: [
          EngineTile(s.engine, size: 36, badge: badge, dim: s.deleted),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                if (s.pinned) ...[
                  MhIcon('pin', size: 12, color: c.accentText),
                  const SizedBox(width: 4),
                ],
                Expanded(
                  child: Text(
                    s.title.isNotEmpty ? s.title : '未命名会话',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 15, fontWeight: FontWeight.w500, color: s.deleted ? c.text3 : c.text1),
                  ),
                ),
                if (kindTag != null) ...[
                  const SizedBox(width: 6),
                  Container(
                    height: 18,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                    alignment: Alignment.center,
                    decoration: BoxDecoration(color: c.sunken, borderRadius: BorderRadius.circular(5)),
                    child: Text(kindTag, style: TextStyle(fontSize: 10, color: c.text3, fontWeight: FontWeight.w500)),
                  ),
                ],
                const SizedBox(width: 8),
                if (waiting)
                  Text(waitElapsed != null ? '待处理 $waitElapsed' : '待处理',
                      style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: c.waitText, fontFeatures: const [FontFeature.tabularFigures()]))
                else if (running)
                  Row(mainAxisSize: MainAxisSize.min, children: [
                    if (runElapsed != null) ...[
                      Text(runElapsed, style: TextStyle(fontSize: 11.5, color: c.accentText, fontFeatures: const [FontFeature.tabularFigures()])),
                      const SizedBox(width: 5),
                    ],
                    SizedBox.square(dimension: 12, child: CircularProgressIndicator(strokeWidth: 1.5, color: c.accent)),
                  ])
                else
                  Text(relativeTime(s.lastActivityAt, now), style: TextStyle(fontSize: 11.5, color: c.text3)),
              ]),
              const SizedBox(height: 3),
              Text(
                s.deleted ? '电脑上已删除' : (s.preview.isNotEmpty ? s.preview : '${engineName(s.engine)} · ${statusLabel(s.status)}'),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 13, color: c.text3),
              ),
            ]),
          ),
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
      height: 38,
      padding: const EdgeInsets.symmetric(horizontal: 12),
      decoration: BoxDecoration(color: c.sunken, borderRadius: BorderRadius.circular(13)),
      child: Row(children: [
        MhIcon('search', size: 15, color: c.text3),
        const SizedBox(width: 8),
        Expanded(
          child: TextField(
            controller: controller,
            onChanged: onChanged,
            style: TextStyle(fontSize: 14, color: c.text1),
            decoration: InputDecoration(
              isCollapsed: true,
              border: InputBorder.none,
              hintText: '搜索标题、内容或项目',
              hintStyle: TextStyle(fontSize: 14, color: c.text3),
            ),
          ),
        ),
        if (controller.text.isNotEmpty)
          Pressable(
            onTap: () {
              controller.clear();
              onChanged('');
            },
            semanticLabel: '清空搜索',
            child: Padding(padding: const EdgeInsets.all(4), child: MhIcon('x', size: 14, color: c.text3)),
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
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: c.line, width: .6),
        boxShadow: c.shadowCard,
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(children: [
        for (var i = 0; i < children.length; i++) ...[
          if (i > 0) Padding(padding: const EdgeInsets.only(left: 62), child: Divider(height: .6, thickness: .6, color: c.line)),
          children[i],
        ],
      ]),
    );
  }
}

class _ListSkeleton extends StatelessWidget {
  const _ListSkeleton();
  @override
  Widget build(BuildContext context) {
    return _Group(children: [
      for (var i = 0; i < 4; i++)
        const Padding(
          padding: EdgeInsets.symmetric(horizontal: 14, vertical: 14),
          child: Row(children: [
            Skeleton(width: 36, height: 36, radius: 18),
            SizedBox(width: 12),
            Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [Skeleton(width: 160, height: 13), SizedBox(height: 8), Skeleton(height: 11)])),
          ]),
        ),
    ]);
  }
}

String _attentionFallback(String kind) => switch (kind) {
      'approval' => '等你审批',
      'input' => '等待补充输入',
      'interaction' => '等待确认表单',
      'paused' => '工作流已暂停',
      'failed' => '执行失败，点击查看',
      _ => '需要处理',
    };

// ─────────────────────── v2.2 只读工作台组件（额度缓存 / 定时任务 / 主动记忆 / 技能与 MCP） ───────────────────────

class _WorkbenchSections extends StatefulWidget {
  const _WorkbenchSections({required this.workbench, required this.now});
  final RemoteWorkbench workbench;
  final DateTime now;

  @override
  State<_WorkbenchSections> createState() => _WorkbenchSectionsState();
}

class _WorkbenchSectionsState extends State<_WorkbenchSections> {
  bool _showAllSchedules = false;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final wb = widget.workbench;
    final now = widget.now;

    return Column(key: const Key('workbench-sections'), crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      // 1. 账号额度（桌面缓存 · 只读）
      _WorkbenchQuotaCard(quota: wb.quota, now: now),
      const SizedBox(height: 12),

      // 2. 主动记忆 + 技能/MCP 紧凑只读卡片
      _HubBox(children: [
        _HubRow(
          icon: 'layers',
          title: '主动记忆',
          value: wb.memory == null
              ? '暂不可用'
              : '待审核 ${wb.memory!.pendingCount ?? '—'} · 已通过 ${wb.memory!.approvedCount ?? '—'}',
        ),
        _HubRow(
          icon: 'sparkles',
          title: '技能库',
          trailing: _ResourceCountBadge(counts: wb.skills),
        ),
        _HubRow(
          icon: 'zap',
          title: 'MCP 服务',
          trailing: _ResourceCountBadge(counts: wb.mcp),
        ),
      ]),
      const SizedBox(height: 12),

      // 3. 定时任务（只读）
      _WorkbenchSchedulesCard(
        schedules: wb.schedules,
        now: now,
        expanded: _showAllSchedules,
        onToggleExpand: () => setState(() => _showAllSchedules = !_showAllSchedules),
      ),
      Padding(
        padding: const EdgeInsets.fromLTRB(4, 6, 4, 0),
        child: Text('工作台数据来自电脑端最近缓存，仅支持只读查看。修改配置或审核记忆请在电脑端操作。', style: TextStyle(fontSize: 11.5, color: c.text4, height: 1.45)),
      ),
    ]);
  }
}

class _WorkbenchQuotaCard extends StatelessWidget {
  const _WorkbenchQuotaCard({required this.quota, required this.now});
  final WorkbenchQuota? quota;
  final DateTime now;

  String _windowLabel(WorkbenchQuotaWindow w) {
    if (w.windowDurationMins != null && w.windowDurationMins! > 0) {
      final mins = w.windowDurationMins!;
      if (mins >= 1440 && mins % 1440 == 0) return '${mins ~/ 1440} 天窗口';
      if (mins >= 60 && mins % 60 == 0) return '${mins ~/ 60} 小时窗口';
      return '$mins 分钟窗口';
    }
    return switch (w.kind) {
      'primary' => '主额度窗口',
      'secondary' => '周期窗口',
      'period' => '计费周期',
      _ => '用量窗口',
    };
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final q = quota;
    return MhCard(
      radius: 18,
      padding: const EdgeInsets.fromLTRB(14, 13, 14, 14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Container(
            width: 26,
            height: 26,
            alignment: Alignment.center,
            decoration: BoxDecoration(color: c.sunken, borderRadius: BorderRadius.circular(8)),
            child: MhIcon('history', size: 14.5, color: c.text2),
          ),
          const SizedBox(width: 10),
          Text('账号额度（只读缓存）', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: c.text1)),
          const Spacer(),
          if (q?.fetchedAt != null)
            Text(relativeTime(q!.fetchedAt, now), style: TextStyle(fontSize: 11, color: c.text4)),
        ]),
        if (q == null || q.accounts.isEmpty) ...[
          const SizedBox(height: 10),
          Text('桌面端暂无已缓存的额度读数', style: TextStyle(fontSize: 12.5, color: c.text3)),
        ] else ...[
          const SizedBox(height: 10),
          for (var i = 0; i < q.accounts.length; i++) ...[
            if (i > 0) Padding(padding: const EdgeInsets.symmetric(vertical: 8), child: Divider(height: .6, thickness: .6, color: c.line)),
            _QuotaAccountRow(account: q.accounts[i], windowLabel: _windowLabel, now: now),
          ],
        ],
      ]),
    );
  }
}

class _QuotaAccountRow extends StatelessWidget {
  const _QuotaAccountRow({required this.account, required this.windowLabel, required this.now});
  final WorkbenchQuotaAccount account;
  final String Function(WorkbenchQuotaWindow) windowLabel;
  final DateTime now;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final a = account;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Row(children: [
        EngineTile(a.engine, size: 20),
        const SizedBox(width: 7),
        Text(engineName(a.engine), style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: c.text1)),
        const Spacer(),
        Text(
          a.available ? (a.windows.isEmpty ? '已连接' : '${a.windows.length} 个窗口') : '暂不可用',
          style: TextStyle(fontSize: 11.5, color: a.available ? c.text3 : c.text4),
        ),
      ]),
      if (a.available && a.windows.isNotEmpty) ...[
        const SizedBox(height: 8),
        for (final w in a.windows.take(3)) ...[
          Builder(builder: (context) {
            final rem = w.remainingPercent ?? (w.usedPercent != null ? (100 - w.usedPercent!).clamp(0, 100) : null);
            final low = rem != null && rem <= 15;
            final pct = rem == null ? 0.0 : (rem / 100).clamp(0.0, 1.0);
            final reset = w.resetsAt != null ? '重置 ${clockTime(w.resetsAt!)}' : null;
            return Padding(
              padding: const EdgeInsets.only(bottom: 7),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                Row(children: [
                  Expanded(
                    child: Text(
                      [windowLabel(w), ?reset].join(' · '),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 11.5, color: c.text3),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Text(
                    rem != null ? '剩余 ${rem.round()}%' : '—',
                    style: TextStyle(
                      fontSize: 11.5,
                      fontWeight: FontWeight.w600,
                      color: low ? c.errText : c.text2,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ]),
                const SizedBox(height: 4),
                ClipRRect(
                  borderRadius: BorderRadius.circular(3),
                  child: Container(
                    height: 4,
                    color: c.sunken,
                    alignment: Alignment.centerLeft,
                    child: FractionallySizedBox(
                      widthFactor: pct,
                      child: Container(color: low ? c.err : c.accent),
                    ),
                  ),
                ),
              ]),
            );
          }),
        ],
      ],
    ]);
  }
}

class _ResourceCountBadge extends StatelessWidget {
  const _ResourceCountBadge({required this.counts});
  final WorkbenchResourceCounts? counts;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final r = counts;
    if (r == null) return Text('暂不可用', style: TextStyle(fontSize: 13, color: c.text3));
    final alerts = (r.missing ?? 0) + (r.blocked ?? 0) + (r.conflicts ?? 0);
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Text(
        '${r.enabled ?? '—'} / ${r.total ?? '—'} 启用',
        style: TextStyle(fontSize: 13, color: c.text3, fontFeatures: const [FontFeature.tabularFigures()]),
      ),
      if (alerts > 0) ...[
        const SizedBox(width: 6),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
          decoration: BoxDecoration(color: c.waitSoft, borderRadius: BorderRadius.circular(999)),
          child: Text('$alerts 异常', style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w500, color: c.waitText)),
        ),
      ],
    ]);
  }
}

class _WorkbenchSchedulesCard extends StatelessWidget {
  const _WorkbenchSchedulesCard({
    required this.schedules,
    required this.now,
    required this.expanded,
    required this.onToggleExpand,
  });
  final List<WorkbenchSchedule>? schedules;
  final DateTime now;
  final bool expanded;
  final VoidCallback onToggleExpand;

  static const _dayNames = ['日', '一', '二', '三', '四', '五', '六'];

  String _specLabel(WorkbenchScheduleSpec? spec) {
    if (spec == null) return '周期任务';
    return switch (spec.kind) {
      'daily' => '每天 ${spec.time ?? ''}'.trim(),
      'weekdays' => '工作日 ${spec.time ?? ''}'.trim(),
      'weekly' => '每周${spec.days.map((d) => d >= 0 && d <= 6 ? _dayNames[d] : '').join('、')} ${spec.time ?? ''}'.trim(),
      'interval' => spec.everyMinutes != null ? '每 ${spec.everyMinutes} 分钟' : '定时轮询',
      _ => '周期任务',
    };
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final list = schedules;
    final enabledCount = list?.where((s) => s.enabled).length ?? 0;
    final shown = list == null ? const <WorkbenchSchedule>[] : (expanded ? list : list.take(3).toList());
    return MhCard(
      radius: 18,
      padding: const EdgeInsets.fromLTRB(14, 13, 14, 12),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Container(
            width: 26,
            height: 26,
            alignment: Alignment.center,
            decoration: BoxDecoration(color: c.sunken, borderRadius: BorderRadius.circular(8)),
            child: MhIcon('clock', size: 14.5, color: c.text2),
          ),
          const SizedBox(width: 10),
          Text('定时任务（只读）', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: c.text1)),
          const Spacer(),
          Text(
            list == null ? '暂不可用' : '$enabledCount / ${list.length} 启用',
            style: TextStyle(fontSize: 12, color: c.text3, fontFeatures: const [FontFeature.tabularFigures()]),
          ),
        ]),
        if (list == null) ...[
          const SizedBox(height: 8),
          Text('桌面端定时任务摘要暂不可用', style: TextStyle(fontSize: 12.5, color: c.text3)),
        ] else if (list.isEmpty) ...[
          const SizedBox(height: 8),
          Text('还没有配置定时任务', style: TextStyle(fontSize: 12.5, color: c.text3)),
        ] else ...[
          const SizedBox(height: 8),
          for (var i = 0; i < shown.length; i++) ...[
            if (i > 0) Divider(height: 12, thickness: .6, color: c.line),
            Row(children: [
              Container(
                width: 6.5,
                height: 6.5,
                decoration: BoxDecoration(color: shown[i].enabled ? c.ok : c.text4, shape: BoxShape.circle),
              ),
              const SizedBox(width: 9),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(_specLabel(shown[i].schedule), style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: c.text1)),
                  if (shown[i].nextRunAt != null)
                    Text('下次 ${clockTime(shown[i].nextRunAt!)}', style: TextStyle(fontSize: 11.5, color: c.text3)),
                ]),
              ),
              if (shown[i].lastRun?.status != null) StatusPill(shown[i].lastRun!.status!, compact: true),
            ]),
          ],
          if (list.length > 3) ...[
            const SizedBox(height: 8),
            Pressable(
              onTap: onToggleExpand,
              semanticLabel: expanded ? '收起定时任务' : '展开全部定时任务',
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Text(
                  expanded ? '收起' : '查看全部 ${list.length} 条',
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 12, color: c.accentText, fontWeight: FontWeight.w500),
                ),
              ),
            ),
          ],
        ],
      ]),
    );
  }
}
