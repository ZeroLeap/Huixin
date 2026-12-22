// 可折叠的“执行过程”：计划步骤、命令（退出码 + 输出）、文件改动（+N −M 与 diff 着色）、思考摘要。

import 'package:flutter/material.dart';

import '../core/models.dart';
import '../ui/icons.dart';
import '../ui/tokens.dart';
import '../ui/widgets.dart';

class ExecutionView extends StatefulWidget {
  const ExecutionView({super.key, required this.execution, this.initiallyExpanded = false});
  final Execution execution;
  final bool initiallyExpanded;
  @override
  State<ExecutionView> createState() => _ExecutionViewState();
}

class _ExecutionViewState extends State<ExecutionView> {
  late bool _open = widget.initiallyExpanded;

  String _summary() {
    final ex = widget.execution;
    final cmds = ex.items.where((i) => i.type == 'commandExecution').length;
    final interrupted = ex.items.where((i) => i.interrupted).length;
    final files = ex.items.expand((i) => i.files).toList();
    final added = files.fold<int>(0, (a, f) => a + f.added), removed = files.fold<int>(0, (a, f) => a + f.removed);
    final parts = <String>[
      if (ex.plan.isNotEmpty) '计划 ${ex.plan.where((p) => p.status == 'completed').length}/${ex.plan.length}',
      if (cmds > 0) '$cmds 条命令',
      if (files.isNotEmpty) '${files.length} 个文件 +$added −$removed',
      if (interrupted > 0) '$interrupted 项已中断',
    ];
    return parts.isEmpty ? '思考摘要' : parts.join(' · ');
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final ex = widget.execution;
    final running = ex.items.any((i) => i.status == 'inProgress') || ex.plan.any((p) => p.status == 'in_progress');
    final failed = ex.items.any((i) => i.status == 'failed' && !i.interrupted);
    final interrupted = !failed && ex.items.any((i) => i.interrupted);
    return Container(
      decoration: BoxDecoration(
        color: c.isDark ? c.raised : c.inset,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: c.line, width: .6),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Pressable(
          onTap: () => setState(() => _open = !_open),
          scale: .99,
          semanticLabel: '执行过程，${_open ? '已展开' : '已折叠'}',
          child: Container(
            constraints: const BoxConstraints(minHeight: 46),
            padding: const EdgeInsets.fromLTRB(12, 8, 10, 8),
            child: Row(children: [
              Container(
                width: 24,
                height: 24,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: failed
                      ? c.symErr
                      : interrupted
                          ? c.symWait
                          : running
                              ? c.symRun
                              : c.isDark
                                  ? c.sunken
                                  : c.bg,
                  borderRadius: BorderRadius.circular(7),
                  border: failed || interrupted || running ? null : Border.all(color: c.line),
                ),
                child: failed
                    ? const StatusGlyph('err', size: 13, color: Colors.white)
                    : interrupted
                        ? const StatusGlyph('pause', size: 12, color: Colors.white)
                        : running
                            ? const SizedBox.square(dimension: 11, child: CircularProgressIndicator(strokeWidth: 1.6, color: Colors.white))
                            : MhIcon('layers', size: 14, color: c.text2),
              ),
              const SizedBox(width: 10),
              Text('执行过程', style: TextStyle(fontSize: MhType.fsSm, fontWeight: FontWeight.w600, color: c.text1)),
              const SizedBox(width: 8),
              Expanded(
                child: Text(_summary(), maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: MhType.fs2xs, color: c.text3)),
              ),
              AnimatedRotation(
                turns: _open ? .5 : 0,
                duration: MhMotion.of(context, MhMotion.quick),
                curve: MhMotion.springSnappy,
                child: MhIcon('chevron-down', size: 16, color: c.text3),
              ),
            ]),
          ),
        ),
        AnimatedSize(
          duration: MhMotion.of(context, MhMotion.smooth),
          curve: MhMotion.springSmooth,
          alignment: Alignment.topCenter,
          child: _open
              ? Padding(
                  padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    Divider(height: 1, color: c.line),
                    const SizedBox(height: 10),
                    if (ex.plan.isNotEmpty) ...[_Plan(ex.plan), const SizedBox(height: 10)],
                    for (final item in ex.items) ...[_Item(item), const SizedBox(height: 8)],
                    if (ex.itemsTruncated)
                      Text('更早的步骤太多，已省略。', style: TextStyle(fontSize: MhType.fs2xs, color: c.text3)),
                    if (ex.thoughts.isNotEmpty) ...[
                      const SizedBox(height: 4),
                      Text('思考摘要', style: TextStyle(fontSize: MhType.fs2xs, fontWeight: FontWeight.w600, color: c.text3)),
                      const SizedBox(height: 4),
                      Text(ex.thoughts, style: TextStyle(fontSize: MhType.fsXs, color: c.text2, height: 1.55)),
                    ],
                  ]),
                )
              : const SizedBox(width: double.infinity),
        ),
      ]),
    );
  }
}

class _Plan extends StatelessWidget {
  const _Plan(this.plan);
  final List<PlanStep> plan;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Text('计划', style: TextStyle(fontSize: MhType.fs2xs, fontWeight: FontWeight.w600, color: c.text3)),
      const SizedBox(height: 6),
      for (final p in plan)
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 3),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: Container(
                width: 16,
                height: 16,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: p.status == 'completed' ? c.symOk : Colors.transparent,
                  shape: BoxShape.circle,
                  border: p.status == 'completed'
                      ? null
                      : Border.all(color: p.status == 'in_progress' ? c.run : c.lineStrong, width: 1.4),
                ),
                child: p.status == 'completed'
                    ? const StatusGlyph('ok', size: 10, color: Colors.white)
                    : p.status == 'in_progress'
                        ? Container(width: 6, height: 6, decoration: BoxDecoration(color: c.run, shape: BoxShape.circle))
                        : null,
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Text(p.step,
                  style: TextStyle(
                    fontSize: MhType.fsXs,
                    height: 1.5,
                    color: p.status == 'completed' ? c.text3 : c.text1,
                    fontWeight: p.status == 'in_progress' ? FontWeight.w500 : FontWeight.w400,
                  )),
            ),
          ]),
        ),
    ]);
  }
}

class _Item extends StatefulWidget {
  const _Item(this.item);
  final ExecutionItem item;
  @override
  State<_Item> createState() => _ItemState();
}

class _ItemState extends State<_Item> {
  bool _open = false;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final i = widget.item;
    final icon = switch (i.type) {
      'commandExecution' => 'terminal',
      'fileChange' => 'file',
      'mcpToolCall' => 'zap',
      'webSearch' => 'globe',
      'reasoning' => 'sparkles',
      _ => 'layers',
    };
    final title = i.type == 'commandExecution' && i.command.isNotEmpty
        ? i.command
        : i.title.isNotEmpty
            ? i.title
            : i.files.isNotEmpty
                ? i.files.map((f) => f.path.split('/').last).join('、')
                : '步骤';
    final hasBody = i.output.isNotEmpty || i.files.isNotEmpty;
    final added = i.files.fold<int>(0, (a, f) => a + f.added), removed = i.files.fold<int>(0, (a, f) => a + f.removed);
    return Container(
      decoration: BoxDecoration(color: c.isDark ? c.sunken : c.bg, borderRadius: BorderRadius.circular(10), border: Border.all(color: c.line, width: .6)),
      clipBehavior: Clip.antiAlias,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Pressable(
          onTap: hasBody ? () => setState(() => _open = !_open) : null,
          scale: .99,
          semanticLabel: title,
          child: Container(
            constraints: const BoxConstraints(minHeight: 44),
            padding: const EdgeInsets.fromLTRB(10, 8, 8, 8),
            child: Row(children: [
              MhIcon(icon, size: 15, color: c.text3),
              const SizedBox(width: 8),
              Expanded(
                child: Text(title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12.5,
                      color: c.text1,
                      fontFamily: i.type == 'commandExecution' ? MhType.mono : null,
                      fontFamilyFallback: i.type == 'commandExecution' ? MhType.monoFallback : null,
                    )),
              ),
              const SizedBox(width: 6),
              if (i.files.isNotEmpty) ...[
                Text('+$added', style: TextStyle(fontSize: MhType.fs2xs, color: c.okText, fontWeight: FontWeight.w500)),
                const SizedBox(width: 4),
                Text('−$removed', style: TextStyle(fontSize: MhType.fs2xs, color: c.errText, fontWeight: FontWeight.w500)),
                const SizedBox(width: 6),
              ],
              _ItemStatus(i),
              if (hasBody) ...[
                const SizedBox(width: 2),
                AnimatedRotation(
                  turns: _open ? .25 : 0,
                  duration: MhMotion.of(context, MhMotion.quick),
                  child: MhIcon('chevron-right', size: 14, color: c.text4),
                ),
              ],
            ]),
          ),
        ),
        AnimatedSize(
          duration: MhMotion.of(context, MhMotion.quick),
          curve: MhMotion.springSmooth,
          alignment: Alignment.topCenter,
          child: !_open
              ? const SizedBox(width: double.infinity)
              : Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  if (i.output.isNotEmpty) _Output(i.output, truncated: i.outputTruncated),
                  for (final f in i.files) DiffView(file: f),
                ]),
        ),
      ]),
    );
  }
}

class _ItemStatus extends StatelessWidget {
  const _ItemStatus(this.i);
  final ExecutionItem i;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    if (i.interrupted) {
      return Container(
        height: 20,
        padding: const EdgeInsets.symmetric(horizontal: 6),
        alignment: Alignment.center,
        decoration: BoxDecoration(color: c.waitSoft, borderRadius: BorderRadius.circular(6)),
        child: Text('已中断', style: TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: c.waitText)),
      );
    }
    if (i.status == 'inProgress') {
      return SizedBox.square(dimension: 12, child: CircularProgressIndicator(strokeWidth: 1.5, color: c.run));
    }
    if (i.exitCode != null) {
      final ok = i.exitCode == 0;
      return Container(
        height: 20,
        padding: const EdgeInsets.symmetric(horizontal: 6),
        alignment: Alignment.center,
        decoration: BoxDecoration(color: ok ? c.okSoft : c.errSoft, borderRadius: BorderRadius.circular(6)),
        child: Text('退出 ${i.exitCode}',
            style: TextStyle(fontSize: 11, fontWeight: FontWeight.w500, color: ok ? c.okText : c.errText, fontFeatures: const [FontFeature.tabularFigures()])),
      );
    }
    return StatusGlyph(i.status == 'failed' ? 'err' : 'ok', size: 13, color: i.status == 'failed' ? c.errText : c.okText);
  }
}

class _Output extends StatelessWidget {
  const _Output(this.text, {required this.truncated});
  final String text;
  final bool truncated;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Container(
      color: c.isDark ? c.inset : c.sunken.withValues(alpha: .6),
      constraints: const BoxConstraints(maxHeight: 240),
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          if (truncated) Text('… 只显示末尾部分', style: TextStyle(fontSize: 11, color: c.text4)),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: SelectableText(text,
                style: TextStyle(fontFamily: MhType.mono, fontFamilyFallback: MhType.monoFallback, fontSize: 12, height: 1.5, color: c.text2)),
          ),
        ]),
      ),
    );
  }
}

/// 统一 diff：+ 行绿底、− 行红底、@@ 行灰底；横向滚动。
class DiffView extends StatelessWidget {
  const DiffView({super.key, required this.file});
  final FileChange file;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final kindLabel = switch (file.kind) { 'add' => '新增', 'delete' => '删除', _ => '修改' };
    final lines = file.diff.split('\n').where((l) => !l.startsWith('+++') && !l.startsWith('---') && !l.startsWith('diff --git') && !l.startsWith('index ')).toList();
    final mono = TextStyle(fontFamily: MhType.mono, fontFamilyFallback: MhType.monoFallback, fontSize: 12, height: 1.55, color: c.text1);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Container(
        padding: const EdgeInsets.fromLTRB(10, 7, 10, 7),
        decoration: BoxDecoration(border: Border(top: BorderSide(color: c.line, width: .6))),
        child: Row(children: [
          Container(
            height: 18,
            padding: const EdgeInsets.symmetric(horizontal: 5),
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: file.kind == 'add' ? c.okSoft : file.kind == 'delete' ? c.errSoft : c.fillStrong,
              borderRadius: BorderRadius.circular(5),
            ),
            child: Text(kindLabel,
                style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w500, color: file.kind == 'add' ? c.okText : file.kind == 'delete' ? c.errText : c.text2)),
          ),
          const SizedBox(width: 6),
          Expanded(
            child: Text(file.path, maxLines: 1, overflow: TextOverflow.ellipsis, style: mono.copyWith(fontSize: 11.5, color: c.text2)),
          ),
          Text('+${file.added}', style: TextStyle(fontSize: 11, color: c.okText)),
          const SizedBox(width: 4),
          Text('−${file.removed}', style: TextStyle(fontSize: 11, color: c.errText)),
        ]),
      ),
      if (lines.where((l) => l.isNotEmpty).isNotEmpty)
        Container(
          constraints: const BoxConstraints(maxHeight: 320),
          color: c.isDark ? c.inset : c.bg,
          child: SingleChildScrollView(
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                for (final l in lines)
                  Container(
                    constraints: const BoxConstraints(minWidth: 340),
                    color: l.startsWith('+')
                        ? c.diffAdd
                        : l.startsWith('-')
                            ? c.diffDel
                            : l.startsWith('@@')
                                ? c.diffHunk
                                : null,
                    padding: const EdgeInsets.symmetric(horizontal: 10),
                    child: Text(l.isEmpty ? ' ' : l,
                        style: mono.copyWith(color: l.startsWith('@@') ? c.text3 : c.text1)),
                  ),
                if (file.diffTruncated)
                  Padding(
                    padding: const EdgeInsets.all(10),
                    child: Text('diff 过长，只显示前面部分。完整内容请在电脑上查看。', style: TextStyle(fontSize: 11, color: c.text3)),
                  ),
              ]),
            ),
          ),
        ),
    ]);
  }
}
