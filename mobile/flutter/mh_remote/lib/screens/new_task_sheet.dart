// 新建任务弹层（保留供快捷入口与 v1 提示复用；移除只读选项，改用单一智能体左右级联选模型）。

import 'package:flutter/material.dart';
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

Future<void> openNewTask(BuildContext context, WidgetRef ref) async {
  final client = ref.read(connectionProvider).client;
  if (client == null || !client.supportsCreate) {
    await showMhSheet<void>(context, builder: (_) => const NeedsV2Sheet());
    return;
  }
  await showMhSheet<void>(context, builder: (_) => const NewTaskSheet());
}

class NeedsV2Sheet extends StatelessWidget {
  const NeedsV2Sheet({super.key});
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return SheetFrame(
      title: '新建任务',
      child: Padding(
        padding: EdgeInsets.fromLTRB(20, 8, 20, 20 + MediaQuery.paddingOf(context).bottom),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Container(
              width: 40,
              height: 40,
              alignment: Alignment.center,
              decoration: BoxDecoration(color: c.isDark ? c.sunken : c.inset, borderRadius: BorderRadius.circular(12)),
              child: MhIcon('server', size: 20, color: c.text2),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('需要服务器升级到 v2', style: TextStyle(fontSize: MhType.fsMd, fontWeight: FontWeight.w600, color: c.text1)),
                const SizedBox(height: 4),
                Text('当前服务器是兼容模式（v1），只能查看共享任务、发送消息和处理审批。升级远控服务器后，手机就能直接新建任务。',
                    style: TextStyle(fontSize: MhType.fsSm, color: c.text2, height: 1.55)),
              ]),
            ),
          ]),
          const SizedBox(height: 20),
          MhButton(label: '知道了', tone: ButtonTone.primary, expand: true, height: 48, onTap: () => Navigator.of(context).pop()),
        ]),
      ),
    );
  }
}

class NewTaskSheet extends ConsumerStatefulWidget {
  const NewTaskSheet({super.key});
  @override
  ConsumerState<NewTaskSheet> createState() => _NewTaskSheetState();
}

class _NewTaskSheetState extends ConsumerState<NewTaskSheet> {
  final _text = TextEditingController();
  final _projectKey = GlobalKey();
  final _agentKey = GlobalKey();
  String? _requestId;
  String? _error;

  @override
  void initState() {
    super.initState();
    _text.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _submit(RemoteMeta meta, AgentPrefsState prefs) async {
    final text = _text.text.trim();
    final r = prefs.resolve(meta);
    if (text.isEmpty || r.projectId == null || r.engine == null) return;
    _requestId ??= ref.read(commandProvider.notifier).newRequestId();
    final ctl = ref.read(commandProvider.notifier);
    final outcome = await ctl.submit(
      'createSession',
      CommandRequest(clientRequestId: _requestId!, type: 'createSession', payload: {
        'projectId': r.projectId,
        'engine': r.engine,
        if (!r.useDefault && r.model != null && r.model!.isNotEmpty) 'model': r.model,
        if (!r.useDefault && r.effort != null && r.effort!.isNotEmpty) 'effort': r.effort,
        'executionMode': 'project',
        'text': text,
      }),
    );
    if (!mounted) return;
    if (outcome.unknown) {
      setState(() => _error = '$unknownResultMessage。电脑可能已经开始这个任务，请先回会话列表查看。');
      return;
    }
    if (outcome.error != null) {
      setState(() {
        _error = outcome.error;
        _requestId = null;
      });
      return;
    }
    Navigator.of(context).pop();
    showToast(context, '已发给电脑，任务出现后会同步到列表');
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final metaAsync = ref.watch(metaProvider);
    final prefs = ref.watch(agentPrefsProvider);
    final writable = ref.watch(writableProvider);
    final busy = ref.watch(commandProvider.select((s) => s.submitting.contains('createSession')));
    return SheetFrame(
      title: '新对话',
      subtitle: '在电脑上执行，手机端实时跟进',
      child: metaAsync.when(
        loading: () => const Padding(
          padding: EdgeInsets.fromLTRB(20, 12, 20, 40),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Skeleton(height: 44, radius: 12),
            SizedBox(height: 12),
            Skeleton(height: 120, radius: 16),
          ]),
        ),
        error: (e, _) => EmptyState(
          icon: 'info',
          title: '读不到项目和智能体',
          body: e is RemoteException ? e.message : '请稍后再试。',
          action: MhButton(label: '重试', icon: 'refresh', onTap: () => ref.invalidate(metaProvider)),
        ),
        data: (meta) {
          if (meta == null) return const NeedsV2Sheet();
          if (meta.projects.isEmpty || meta.engines.isEmpty) {
            return const EmptyState(icon: 'folder', title: '电脑还没有上传项目列表', body: '在电脑端打开彗心并保持远控连接后再试。');
          }
          final resolved = prefs.resolve(meta);
          final proj = meta.projects.where((p) => p.id == resolved.projectId).firstOrNull ?? meta.projects.first;
          final engId = resolved.engine ?? meta.engines.first.id;
          final ready = writable && _text.text.trim().isNotEmpty && resolved.projectId != null && resolved.engine != null && !busy;

          return SingleChildScrollView(
            padding: EdgeInsets.fromLTRB(16, 8, 16, 16 + MediaQuery.viewInsetsOf(context).bottom + MediaQuery.paddingOf(context).bottom),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              Container(
                decoration: BoxDecoration(
                  color: c.raised,
                  borderRadius: BorderRadius.circular(22),
                  border: Border.all(color: c.lineStrong, width: .9),
                  boxShadow: c.shadowComposer,
                ),
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
                    child: Row(children: [
                      Flexible(
                        child: Pressable(
                          key: _projectKey,
                          onTap: () async {
                            final picked = await showAnchoredMenu<String>(
                              context,
                              anchorKey: _projectKey,
                              title: '工作文件夹',
                              items: [
                                for (final p in meta.projects)
                                  AnchoredMenuItem(value: p.id, label: p.label, icon: 'folder', selected: p.id == proj.id),
                              ],
                            );
                            if (picked != null) {
                              ref.read(agentPrefsProvider.notifier).setProject(picked);
                              setState(() => _requestId = null);
                            }
                          },
                          semanticLabel: '选择项目 ${proj.label}',
                          child: Row(mainAxisSize: MainAxisSize.min, children: [
                            MhIcon('folder', size: 13.5, color: c.text3),
                            const SizedBox(width: 5),
                            Flexible(
                              child: Text(proj.label, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: c.text2)),
                            ),
                            const SizedBox(width: 2),
                            MhIcon('chevron-down', size: 12, color: c.text3),
                          ]),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Row(mainAxisSize: MainAxisSize.min, children: [
                        MhIcon('shield', size: 13, color: c.text3),
                        const SizedBox(width: 4),
                        Text('请求批准', style: TextStyle(fontSize: 12, color: c.text3)),
                      ]),
                    ]),
                  ),
                  TextField(
                    controller: _text,
                    minLines: 3,
                    maxLines: 8,
                    maxLength: 16000,
                    onChanged: (_) {
                      _requestId = null;
                      if (_error != null) setState(() => _error = null);
                    },
                    style: TextStyle(fontSize: MhType.fsLg, color: c.text1, height: 1.55),
                    decoration: InputDecoration(
                      border: InputBorder.none,
                      counterText: '',
                      contentPadding: const EdgeInsets.fromLTRB(14, 10, 14, 8),
                      hintText: '输入任务或问题…',
                      hintStyle: TextStyle(fontSize: MhType.fsLg, color: c.text3),
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(8, 2, 8, 8),
                    child: Row(children: [
                      Pressable(
                        key: _agentKey,
                        onTap: () async {
                          final picked = await showAgentModelCascade(
                            context,
                            anchorKey: _agentKey,
                            engines: meta.engines,
                            currentEngine: engId,
                            currentModel: resolved.model,
                            currentEffort: resolved.effort,
                            useDefault: resolved.useDefault,
                            perAgent: prefs.perAgent,
                            onEngineSwitched: (id) => ref.read(agentPrefsProvider.notifier).setActiveEngine(id),
                          );
                          if (picked != null) {
                            ref.read(agentPrefsProvider.notifier).setChoice(picked);
                            setState(() => _requestId = null);
                          }
                        },
                        semanticLabel: '选择智能体与模型，当前 ${engineName(engId)}',
                        child: Container(
                          height: 34,
                          padding: const EdgeInsets.symmetric(horizontal: 8),
                          decoration: BoxDecoration(borderRadius: BorderRadius.circular(10)),
                          child: Row(mainAxisSize: MainAxisSize.min, children: [
                            EngineTile(engId, size: 20),
                            const SizedBox(width: 6),
                            Text(engineName(engId), style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500, color: c.text1)),
                            const SizedBox(width: 3),
                            MhIcon('chevron-down', size: 12, color: c.text3),
                          ]),
                        ),
                      ),
                      const Spacer(),
                      MhButton(
                        label: '发送到电脑',
                        tone: ButtonTone.primary,
                        height: 36,
                        busy: busy,
                        onTap: ready ? () => _submit(meta, prefs) : null,
                      ),
                    ]),
                  ),
                ]),
              ),
              const SizedBox(height: 8),
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 4),
                child: Text('默认按「请求批准」执行，完全访问只能在电脑上开启。', style: TextStyle(fontSize: MhType.fs2xs, color: c.text3)),
              ),
              if (_error != null) ...[
                const SizedBox(height: 10),
                NoticeBar(text: _error!, tone: NoticeTone.wait),
              ],
            ]),
          );
        },
      ),
    );
  }
}
