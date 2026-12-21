// 新建任务（仅 v2）：底部弹层选项目、引擎、模型、强度、执行模式，输入要求，发送。

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import '../core/protocol.dart';
import '../core/remote_client.dart';
import '../state/providers.dart';
import '../ui/icons.dart';
import '../ui/tokens.dart';
import '../ui/widgets.dart';

Future<void> openNewTask(BuildContext context, WidgetRef ref) async {
  final client = ref.read(connectionProvider).client;
  if (client == null || !client.supportsCreate) {
    await showMhSheet<void>(context, builder: (_) => const _NeedsV2Sheet());
    return;
  }
  // 新任务由电脑异步创建；回执成功后会出现在任务列表里（shareMode=all 时自动共享）。
  await showMhSheet<void>(context, builder: (_) => const NewTaskSheet());
}

class _NeedsV2Sheet extends StatelessWidget {
  const _NeedsV2Sheet();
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
              decoration: BoxDecoration(color: c.isDark ? c.sunken : c.chrome, borderRadius: BorderRadius.circular(12)),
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

final metaProvider = FutureProvider.autoDispose<RemoteMeta?>((ref) async {
  final client = ref.watch(connectionProvider.select((s) => s.client));
  // 电脑上传了新的项目或引擎列表时重新读取。
  final sub = ref.read(workspaceProvider.notifier).events.listen((e) {
    if (e.kind == 'meta' || e.kind == 'reset') ref.invalidateSelf();
  });
  ref.onDispose(sub.cancel);
  return client?.loadMeta();
});

class NewTaskSheet extends ConsumerStatefulWidget {
  const NewTaskSheet({super.key});
  @override
  ConsumerState<NewTaskSheet> createState() => _NewTaskSheetState();
}

class _NewTaskSheetState extends ConsumerState<NewTaskSheet> {
  final _text = TextEditingController();
  String? _project, _engine, _model, _effort;
  String _mode = 'read-only';
  bool _initialized = false;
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

  void _init(RemoteMeta meta) {
    if (_initialized) return;
    _initialized = true;
    _project = meta.projects.firstOrNull?.id;
    final avail = meta.engines.where((e) => e.available).toList();
    _engine = avail.any((e) => e.id == meta.defaults.engine) ? meta.defaults.engine : avail.firstOrNull?.id;
    final engine = meta.engines.where((e) => e.id == _engine).firstOrNull;
    _model = engine?.models.any((m) => m.id == meta.defaults.model) == true ? meta.defaults.model : engine?.models.firstOrNull?.id;
    final model = engine?.models.where((m) => m.id == _model).firstOrNull;
    _effort = model?.efforts.contains(meta.defaults.effort) == true ? meta.defaults.effort : null;
    _mode = meta.defaults.executionMode == 'project' ? 'project' : 'read-only';
  }

  Future<void> _submit(RemoteMeta meta) async {
    final text = _text.text.trim();
    if (text.isEmpty || _project == null || _engine == null) return;
    // 同一份填写内容只生成一次请求编号；改了内容才换新编号。
    _requestId ??= ref.read(commandProvider.notifier).newRequestId();
    final ctl = ref.read(commandProvider.notifier);
    final outcome = await ctl.submit(
      'createSession',
      CommandRequest(clientRequestId: _requestId!, type: 'createSession', payload: {
        'projectId': _project,
        'engine': _engine,
        if (_model != null && _model!.isNotEmpty) 'model': _model,
        if (_effort != null && _effort!.isNotEmpty) 'effort': _effort,
        'executionMode': _mode,
        'text': text,
      }),
    );
    if (!mounted) return;
    if (outcome.unknown) {
      setState(() => _error = '$unknownResultMessage。电脑可能已经开始这个任务，请先回首页查看。');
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
    showToast(context, '已发给电脑，任务出现后会显示在列表里');
  }

  void _changed(VoidCallback f) => setState(() {
        f();
        _requestId = null;
        _error = null;
      });

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final metaAsync = ref.watch(metaProvider);
    final writable = ref.watch(writableProvider);
    final busy = ref.watch(commandProvider.select((s) => s.submitting.contains('createSession')));
    return SheetFrame(
      title: '新建任务',
      subtitle: '在电脑上开始，手机上跟进',
      child: metaAsync.when(
        loading: () => const Padding(
          padding: EdgeInsets.fromLTRB(20, 12, 20, 40),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Skeleton(height: 44, radius: 12),
            SizedBox(height: 12),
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
          if (meta == null) return const _NeedsV2Sheet();
          _init(meta);
          if (meta.projects.isEmpty || meta.engines.isEmpty) {
            return const EmptyState(icon: 'folder', title: '电脑还没有上传项目列表', body: '在电脑端打开彗心并保持远控连接后再试。');
          }
          final engine = meta.engines.where((e) => e.id == _engine).firstOrNull;
          final model = engine?.models.where((m) => m.id == _model).firstOrNull;
          final ready = writable && _text.text.trim().isNotEmpty && _project != null && _engine != null && !busy;
          return SingleChildScrollView(
            padding: EdgeInsets.fromLTRB(20, 8, 20, 16 + MediaQuery.viewInsetsOf(context).bottom + MediaQuery.paddingOf(context).bottom),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              _Label('项目'),
              _OptionRow(
                options: [for (final p in meta.projects) (p.id, p.label, null)],
                value: _project,
                icon: 'folder',
                onChanged: (v) => _changed(() => _project = v),
              ),
              const SizedBox(height: 16),
              _Label('智能体'),
              _OptionRow(
                options: [for (final e in meta.engines) (e.id, e.name, e.available ? null : '不可用')],
                value: _engine,
                engineTiles: true,
                onChanged: (v) => _changed(() {
                  _engine = v;
                  final e = meta.engines.firstWhere((x) => x.id == v);
                  _model = e.models.firstOrNull?.id;
                  _effort = null;
                }),
              ),
              if (engine != null && engine.models.isNotEmpty) ...[
                const SizedBox(height: 16),
                _Label('模型'),
                _OptionRow(
                  options: [for (final m in engine.models) (m.id, m.name, null)],
                  value: _model,
                  onChanged: (v) => _changed(() {
                    _model = v;
                    _effort = null;
                  }),
                ),
              ],
              if (model != null && model.efforts.isNotEmpty) ...[
                const SizedBox(height: 16),
                _Label('思考强度'),
                _OptionRow(
                  options: [(null, '默认', null), for (final e in model.efforts) (e, effortLabel(e), null)],
                  value: _effort,
                  onChanged: (v) => _changed(() => _effort = v),
                ),
              ],
              const SizedBox(height: 16),
              _Label('权限'),
              Row(children: [
                Expanded(child: _ModeCard(title: '只读', body: '只读取文件，不修改项目', icon: 'eye', selected: _mode == 'read-only', onTap: () => _changed(() => _mode = 'read-only'))),
                const SizedBox(width: 8),
                Expanded(child: _ModeCard(title: '可修改项目', body: '可以改文件，需要时请你审批', icon: 'pencil', selected: _mode == 'project', onTap: () => _changed(() => _mode = 'project'))),
              ]),
              const SizedBox(height: 6),
              Text('完全访问只能在电脑上开启。', style: TextStyle(fontSize: MhType.fs2xs, color: c.text4)),
              const SizedBox(height: 16),
              _Label('要做什么'),
              Container(
                padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
                decoration: BoxDecoration(
                  color: c.isDark ? c.sunken : c.bg,
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(color: c.lineInput, width: .9),
                ),
                child: TextField(
                  controller: _text,
                  minLines: 4,
                  maxLines: 10,
                  maxLength: 16000,
                  onChanged: (_) {
                    _requestId = null;
                    _error = null;
                  },
                  style: TextStyle(fontSize: MhType.fsLg, color: c.text1, height: 1.55),
                  decoration: InputDecoration(
                    isCollapsed: true,
                    border: InputBorder.none,
                    counterText: '',
                    hintText: '例如：给登录接口补上超时测试，跑一遍并汇报结果',
                    hintStyle: TextStyle(fontSize: MhType.fsMd, color: c.text4, height: 1.55),
                  ),
                ),
              ),
              if (_error != null) ...[const SizedBox(height: 12), NoticeBar(text: _error!, tone: NoticeTone.wait)],
              if (!writable) ...[
                const SizedBox(height: 12),
                const NoticeBar(text: '电脑离线，现在不能新建任务。', tone: NoticeTone.wait),
              ],
              const SizedBox(height: 16),
              MhButton(
                label: '发送到电脑',
                icon: 'arrow-up',
                tone: ButtonTone.primary,
                expand: true,
                height: 50,
                busy: busy,
                onTap: ready ? () => _submit(meta) : null,
              ),
            ]),
          );
        },
      ),
    );
  }
}

class _Label extends StatelessWidget {
  const _Label(this.text);
  final String text;
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Text(text, style: TextStyle(fontSize: MhType.fsXs, fontWeight: FontWeight.w600, color: context.mh.text2)),
      );
}

class _OptionRow extends StatelessWidget {
  const _OptionRow({required this.options, required this.value, required this.onChanged, this.icon, this.engineTiles = false});
  final List<(String?, String, String?)> options;
  final String? value;
  final ValueChanged<String?> onChanged;
  final String? icon;
  final bool engineTiles;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      clipBehavior: Clip.none,
      child: Row(children: [
        for (final (id, label, note) in options)
          Padding(
            padding: const EdgeInsets.only(right: 8),
            child: Pressable(
              onTap: note == null ? () => onChanged(id) : null,
              haptic: true,
              semanticLabel: '$label${note != null ? '，$note' : ''}${id == value ? '，已选中' : ''}',
              child: Opacity(
                opacity: note == null ? 1 : .45,
                child: AnimatedContainer(
                  duration: MhMotion.of(context, MhMotion.quick),
                  curve: MhMotion.springSnappy,
                  height: 44,
                  padding: EdgeInsets.only(left: engineTiles ? 6 : 14, right: 14),
                  decoration: BoxDecoration(
                    color: id == value ? c.accentSoft : (c.isDark ? c.sunken : c.bg),
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(color: id == value ? c.accent : c.lineInput, width: id == value ? 1.3 : .8),
                  ),
                  child: ExcludeSemantics(
                    child: Row(mainAxisSize: MainAxisSize.min, children: [
                      if (engineTiles && id != null) ...[EngineTile(id, size: 28), const SizedBox(width: 8)],
                      if (icon != null) ...[MhIcon(icon!, size: 15, color: id == value ? c.accentText : c.text3), const SizedBox(width: 6)],
                      Text(label, style: TextStyle(fontSize: MhType.fsSm, fontWeight: FontWeight.w500, color: id == value ? c.accentText : c.text1)),
                      if (note != null) ...[const SizedBox(width: 6), Text(note, style: TextStyle(fontSize: MhType.fs2xs, color: c.text3))],
                    ]),
                  ),
                ),
              ),
            ),
          ),
      ]),
    );
  }
}

class _ModeCard extends StatelessWidget {
  const _ModeCard({required this.title, required this.body, required this.icon, required this.selected, required this.onTap});
  final String title, body, icon;
  final bool selected;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Pressable(
      onTap: onTap,
      haptic: true,
      semanticLabel: '$title，$body${selected ? '，已选中' : ''}',
      child: AnimatedContainer(
        duration: MhMotion.of(context, MhMotion.quick),
        curve: MhMotion.springSnappy,
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: selected ? c.accentSoft : (c.isDark ? c.sunken : c.bg),
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: selected ? c.accent : c.lineInput, width: selected ? 1.3 : .8),
        ),
        child: ExcludeSemantics(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              MhIcon(icon, size: 16, color: selected ? c.accentText : c.text2),
              const Spacer(),
              AnimatedContainer(
                duration: MhMotion.of(context, MhMotion.quick),
                width: 18,
                height: 18,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: selected ? c.accent : Colors.transparent,
                  shape: BoxShape.circle,
                  border: selected ? null : Border.all(color: c.lineStrong, width: 1.3),
                ),
                child: selected ? const MhIcon('check', size: 12, color: Colors.white, weight: 1.4) : null,
              ),
            ]),
            const SizedBox(height: 8),
            Text(title, style: TextStyle(fontSize: MhType.fsSm, fontWeight: FontWeight.w600, color: selected ? c.accentText : c.text1)),
            const SizedBox(height: 2),
            Text(body, style: TextStyle(fontSize: MhType.fs2xs, color: c.text3, height: 1.4)),
          ]),
        ),
      ),
    );
  }
}
