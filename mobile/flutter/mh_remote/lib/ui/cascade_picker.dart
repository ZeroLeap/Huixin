// 左右级联智能体与模型选框（左框智能体 + 右侧级联弹出模型目录与行内折叠思考强度）及就近锚定轻菜单。

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../core/models.dart';
import '../core/protocol.dart';
import '../state/agent_prefs_provider.dart';
import 'icons.dart';
import 'tokens.dart';
import 'widgets.dart';

/// 单引擎成员模型与折叠思考强度选择器（用于 v2.1 `setMemberModel`，模型严格限定于该成员的可用引擎目录）。
Future<({String model, String? effort})?> showMemberModelPicker(
  BuildContext context, {
  required GlobalKey anchorKey,
  required EngineOption engine,
  required String memberName,
  String? memberDuty,
  String? currentModel,
  String? currentEffort,
}) {
  final box = anchorKey.currentContext?.findRenderObject() as RenderBox?;
  final screen = MediaQuery.of(context).size;
  final anchorRect = (box != null && box.hasSize)
      ? box.localToGlobal(Offset.zero) & box.size
      : Rect.fromLTWH(16, 120, 180, 44);
  return showGeneralDialog<({String model, String? effort})>(
    context: context,
    barrierDismissible: true,
    barrierLabel: '关闭成员模型选择',
    barrierColor: context.mh.overlay,
    transitionDuration: MhMotion.of(context, const Duration(milliseconds: 200)),
    transitionBuilder: (ctx, anim, _, child) => FadeTransition(
      opacity: CurvedAnimation(parent: anim, curve: MhMotion.springSmooth),
      child: child,
    ),
    pageBuilder: (ctx, _, _) => _MemberModelDialog(
      anchorRect: anchorRect,
      screen: screen,
      engine: engine,
      memberName: memberName,
      memberDuty: memberDuty,
      currentModel: currentModel,
      currentEffort: currentEffort,
    ),
  );
}

class _MemberModelDialog extends StatefulWidget {
  const _MemberModelDialog({
    required this.anchorRect,
    required this.screen,
    required this.engine,
    required this.memberName,
    this.memberDuty,
    this.currentModel,
    this.currentEffort,
  });
  final Rect anchorRect;
  final Size screen;
  final EngineOption engine;
  final String memberName;
  final String? memberDuty;
  final String? currentModel;
  final String? currentEffort;

  @override
  State<_MemberModelDialog> createState() => _MemberModelDialogState();
}

class _MemberModelDialogState extends State<_MemberModelDialog> {
  final _searchCtl = TextEditingController();
  String _query = '';
  String? _expandedModelId;

  @override
  void dispose() {
    _searchCtl.dispose();
    super.dispose();
  }

  void _pick(String model, String? effort) {
    HapticFeedback.selectionClick();
    Navigator.of(context).pop((model: model, effort: effort));
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final media = MediaQuery.of(context);
    final size = media.size;
    final safeTop = media.padding.top + 12;
    final safeBottom = media.padding.bottom + media.viewInsets.bottom + 12;
    final upperHalf = widget.anchorRect.center.dy < size.height * 0.55;
    final double? topPos = upperHalf ? (widget.anchorRect.bottom + 8).clamp(safeTop, size.height - 220) : null;
    final double? bottomPos = upperHalf ? null : (size.height - widget.anchorRect.top + 8).clamp(safeBottom, size.height - 220);
    final maxH = upperHalf
        ? (size.height - topPos! - safeBottom).clamp(200.0, 400.0)
        : (size.height - bottomPos! - safeTop).clamp(200.0, 400.0);
    final models = widget.engine.models
        .where((m) => _query.isEmpty || m.name.toLowerCase().contains(_query) || m.id.toLowerCase().contains(_query))
        .toList();

    return Material(
      type: MaterialType.transparency,
      child: Stack(children: [
        Positioned.fill(
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: () => Navigator.of(context).pop(),
            child: const SizedBox.expand(),
          ),
        ),
        Positioned(
          left: 16,
          right: 16,
          top: topPos,
          bottom: bottomPos,
          child: Align(
            alignment: Alignment.topCenter,
            child: Container(
              key: const Key('member-model-picker'),
              constraints: BoxConstraints(maxWidth: 360, maxHeight: maxH),
              decoration: BoxDecoration(
                color: c.raised,
                borderRadius: BorderRadius.circular(18),
                border: Border.all(color: c.line, width: .6),
                boxShadow: c.shadowPop,
              ),
              padding: const EdgeInsets.all(10),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(children: [
                    EngineTile(widget.engine.id, size: 22),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text(widget.memberName,
                            maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: c.text1)),
                        Text(
                          [engineName(widget.engine.id), if (widget.memberDuty?.isNotEmpty == true) widget.memberDuty!].join(' · '),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 11, color: c.text3),
                        ),
                      ]),
                    ),
                    IconCircleButton(icon: 'x', label: '关闭', size: 30, iconSize: 14, onTap: () => Navigator.of(context).pop()),
                  ]),
                  const SizedBox(height: 8),
                  Container(
                    height: 34,
                    padding: const EdgeInsets.symmetric(horizontal: 9),
                    decoration: BoxDecoration(
                      color: c.bg,
                      borderRadius: BorderRadius.circular(10),
                      border: Border.all(color: c.lineInput, width: .8),
                    ),
                    child: Row(children: [
                      MhIcon('search', size: 13.5, color: c.text3),
                      const SizedBox(width: 6),
                      Expanded(
                        child: TextField(
                          controller: _searchCtl,
                          onChanged: (v) => setState(() => _query = v.trim().toLowerCase()),
                          style: TextStyle(fontSize: 12.5, color: c.text1),
                          decoration: InputDecoration(
                            isCollapsed: true,
                            border: InputBorder.none,
                            hintText: '搜索 ${engineName(widget.engine.id)} 模型',
                            hintStyle: TextStyle(fontSize: 12.5, color: c.text3),
                          ),
                        ),
                      ),
                    ]),
                  ),
                  const SizedBox(height: 6),
                  Flexible(
                    child: models.isEmpty
                        ? Padding(
                            padding: const EdgeInsets.symmetric(vertical: 20),
                            child: Text('该引擎暂无可选模型', textAlign: TextAlign.center, style: TextStyle(fontSize: 12.5, color: c.text3)),
                          )
                        : ListView(
                            shrinkWrap: true,
                            padding: EdgeInsets.zero,
                            children: [
                              for (final m in models)
                                _ModelRow(
                                  model: m,
                                  selected: widget.currentModel == m.id,
                                  currentEffort: widget.currentModel == m.id ? widget.currentEffort : null,
                                  expanded: _expandedModelId == m.id,
                                  onSelectModel: () => _pick(
                                    m.id,
                                    m.efforts.contains(widget.currentEffort) ? widget.currentEffort : null,
                                  ),
                                  onToggleEffort: () {
                                    HapticFeedback.selectionClick();
                                    setState(() => _expandedModelId = _expandedModelId == m.id ? null : m.id);
                                  },
                                  onPickEffort: (ef) => _pick(m.id, ef),
                                ),
                            ],
                          ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ]),
    );
  }
}

/// 弹出左智能体列 + 右侧级联模型与折叠思考强度选框。
/// 依据触发器所在屏幕半区自动向上（输入栏）或向下（顶部/列表项）就近锚定。
Future<AgentModelChoice?> showAgentModelCascade(
  BuildContext context, {
  required GlobalKey anchorKey,
  required List<EngineOption> engines,
  required String currentEngine,
  String? currentModel,
  String? currentEffort,
  bool useDefault = false,
  Map<String, AgentModelChoice> perAgent = const {},
  String? headerTitle,
  ValueChanged<String>? onEngineSwitched,
}) {
  final box = anchorKey.currentContext?.findRenderObject() as RenderBox?;
  final media = MediaQuery.of(context);
  final screenSize = media.size;
  Rect anchorRect;
  if (box != null && box.hasSize) {
    final pos = box.localToGlobal(Offset.zero);
    anchorRect = pos & box.size;
  } else {
    anchorRect = Rect.fromLTWH(16, screenSize.height - 140, 140, 36);
  }
  return showGeneralDialog<AgentModelChoice>(
    context: context,
    barrierDismissible: true,
    barrierLabel: '关闭智能体与模型选择',
    barrierColor: context.mh.overlay,
    transitionDuration: MhMotion.of(context, const Duration(milliseconds: 220)),
    transitionBuilder: (ctx, anim, _, child) {
      final curved = CurvedAnimation(parent: anim, curve: MhMotion.springSmooth);
      return FadeTransition(opacity: curved, child: child);
    },
    pageBuilder: (ctx, _, _) => _CascadeDialog(
      anchorRect: anchorRect,
      engines: engines,
      currentEngine: currentEngine,
      currentModel: currentModel,
      currentEffort: currentEffort,
      useDefault: useDefault,
      perAgent: perAgent,
      headerTitle: headerTitle,
      onEngineSwitched: onEngineSwitched,
    ),
  );
}

class _CascadeDialog extends StatefulWidget {
  const _CascadeDialog({
    required this.anchorRect,
    required this.engines,
    required this.currentEngine,
    this.currentModel,
    this.currentEffort,
    this.useDefault = false,
    this.perAgent = const {},
    this.headerTitle,
    this.onEngineSwitched,
  });

  final Rect anchorRect;
  final List<EngineOption> engines;
  final String currentEngine;
  final String? currentModel;
  final String? currentEffort;
  final bool useDefault;
  final Map<String, AgentModelChoice> perAgent;
  final String? headerTitle;
  final ValueChanged<String>? onEngineSwitched;

  @override
  State<_CascadeDialog> createState() => _CascadeDialogState();
}

class _CascadeDialogState extends State<_CascadeDialog> {
  late String _previewEngine = widget.currentEngine;
  String? _expandedModelId;
  final _searchCtl = TextEditingController();
  String _query = '';

  @override
  void dispose() {
    _searchCtl.dispose();
    super.dispose();
  }

  EngineOption? get _engineOpt =>
      widget.engines.where((e) => e.id == _previewEngine).firstOrNull ?? widget.engines.firstOrNull;

  ({String? model, String? effort, bool useDefault}) _currentFor(String engineId) {
    if (engineId == widget.currentEngine) {
      return (model: widget.currentModel, effort: widget.currentEffort, useDefault: widget.useDefault);
    }
    final saved = widget.perAgent[engineId];
    if (saved != null) {
      return (model: saved.model, effort: saved.effort, useDefault: saved.useDefault);
    }
    final opt = widget.engines.where((e) => e.id == engineId).firstOrNull;
    return (model: opt?.models.firstOrNull?.id, effort: null, useDefault: false);
  }

  void _selectEngine(EngineOption e) {
    if (!e.available) return;
    HapticFeedback.selectionClick();
    setState(() {
      _previewEngine = e.id;
      _expandedModelId = null;
      _query = '';
      _searchCtl.clear();
    });
    widget.onEngineSwitched?.call(e.id);
  }

  void _commit(AgentModelChoice choice) {
    HapticFeedback.selectionClick();
    Navigator.of(context).pop(choice);
  }

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final media = MediaQuery.of(context);
    final size = media.size;
    final safeTop = media.padding.top + 12;
    final safeBottom = media.padding.bottom + media.viewInsets.bottom + 12;
    final upperHalf = widget.anchorRect.center.dy < size.height * 0.48;
    final leftWidth = size.width < 360 ? 124.0 : 148.0;

    final double? topPos = upperHalf ? (widget.anchorRect.bottom + 8).clamp(safeTop, size.height - 260) : null;
    final double? bottomPos = upperHalf ? null : (size.height - widget.anchorRect.top + 8).clamp(safeBottom, size.height - 260);
    final availableHeight = upperHalf
        ? (size.height - topPos! - safeBottom).clamp(200.0, 420.0)
        : (size.height - bottomPos! - safeTop).clamp(200.0, 420.0);

    final engOpt = _engineOpt;
    final cur = _currentFor(_previewEngine);
    final models = (engOpt?.models ?? const <ModelOption>[])
        .where((m) => _query.isEmpty || m.name.toLowerCase().contains(_query) || m.id.toLowerCase().contains(_query))
        .toList();

    return Material(
      type: MaterialType.transparency,
      child: Stack(children: [
        Positioned.fill(
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: () => Navigator.of(context).pop(),
            child: const SizedBox.expand(),
          ),
        ),
        Positioned(
          left: 10,
          right: 10,
          top: topPos,
          bottom: bottomPos,
          child: Row(
            crossAxisAlignment: upperHalf ? CrossAxisAlignment.start : CrossAxisAlignment.end,
            children: [
              // 左框：智能体列
              Container(
                key: const Key('cascade-agents'),
                width: leftWidth,
                constraints: BoxConstraints(maxHeight: availableHeight),
                decoration: BoxDecoration(
                  color: c.raised,
                  borderRadius: BorderRadius.circular(18),
                  border: Border.all(color: c.line, width: .6),
                  boxShadow: c.shadowPop,
                ),
                padding: const EdgeInsets.all(5),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 5, 8, 4),
                      child: Text(
                        widget.headerTitle ?? '智能体',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 11, color: c.text3, fontWeight: FontWeight.w500),
                      ),
                    ),
                    Flexible(
                      child: ListView(
                        shrinkWrap: true,
                        padding: EdgeInsets.zero,
                        children: [
                          for (final e in widget.engines)
                            _AgentRow(
                              engine: e,
                              selected: e.id == _previewEngine,
                              onTap: e.available ? () => _selectEngine(e) : null,
                            ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 6),
              // 右框：点击智能体后在右侧级联弹出的模型与折叠思考强度选框
              Expanded(
                child: AnimatedSwitcher(
                  duration: MhMotion.of(context, const Duration(milliseconds: 200)),
                  switchInCurve: MhMotion.springSmooth,
                  transitionBuilder: (child, anim) => FadeTransition(
                    opacity: anim,
                    child: SlideTransition(
                      position: Tween(begin: const Offset(-0.04, 0), end: Offset.zero).animate(anim),
                      child: child,
                    ),
                  ),
                  child: Container(
                    key: ValueKey('cascade-models-$_previewEngine'),
                    constraints: BoxConstraints(maxHeight: availableHeight),
                    decoration: BoxDecoration(
                      color: c.raised,
                      borderRadius: BorderRadius.circular(18),
                      border: Border.all(color: c.line, width: .6),
                      boxShadow: c.shadowPop,
                    ),
                    padding: const EdgeInsets.all(7),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        // 搜索框
                        Container(
                          height: 34,
                          padding: const EdgeInsets.symmetric(horizontal: 9),
                          decoration: BoxDecoration(
                            color: c.bg,
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(color: c.lineInput, width: .8),
                          ),
                          child: Row(children: [
                            MhIcon('search', size: 13.5, color: c.text3),
                            const SizedBox(width: 6),
                            Expanded(
                              child: TextField(
                                controller: _searchCtl,
                                onChanged: (v) => setState(() => _query = v.trim().toLowerCase()),
                                style: TextStyle(fontSize: 12.5, color: c.text1),
                                decoration: InputDecoration(
                                  isCollapsed: true,
                                  border: InputBorder.none,
                                  hintText: '搜索 ${engineName(_previewEngine)} 模型',
                                  hintStyle: TextStyle(fontSize: 12.5, color: c.text3),
                                ),
                              ),
                            ),
                          ]),
                        ),
                        const SizedBox(height: 5),
                        Flexible(
                          child: ListView(
                            shrinkWrap: true,
                            padding: EdgeInsets.zero,
                            children: [
                              if (_query.isEmpty) ...[
                                _DefaultModelRow(
                                  engineName: engineName(_previewEngine),
                                  selected: cur.useDefault,
                                  onTap: () => _commit(AgentModelChoice(engine: _previewEngine, useDefault: true)),
                                ),
                                Divider(height: 7, thickness: .6, color: c.line),
                              ],
                              if (models.isEmpty)
                                Padding(
                                  padding: const EdgeInsets.symmetric(vertical: 18),
                                  child: Text(
                                    '暂无可选模型',
                                    textAlign: TextAlign.center,
                                    style: TextStyle(fontSize: 12.5, color: c.text3),
                                  ),
                                )
                              else
                                for (final m in models)
                                  _ModelRow(
                                    model: m,
                                    selected: !cur.useDefault && cur.model == m.id,
                                    currentEffort: cur.effort,
                                    expanded: _expandedModelId == m.id,
                                    onSelectModel: () => _commit(
                                      AgentModelChoice(
                                        engine: _previewEngine,
                                        model: m.id,
                                        effort: m.efforts.contains(cur.effort) ? cur.effort : m.efforts.firstOrNull,
                                        useDefault: false,
                                      ),
                                    ),
                                    onToggleEffort: () {
                                      HapticFeedback.selectionClick();
                                      setState(() => _expandedModelId = _expandedModelId == m.id ? null : m.id);
                                    },
                                    onPickEffort: (ef) => _commit(
                                      AgentModelChoice(
                                        engine: _previewEngine,
                                        model: m.id,
                                        effort: ef,
                                        useDefault: false,
                                      ),
                                    ),
                                  ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ]),
    );
  }
}

class _AgentRow extends StatelessWidget {
  const _AgentRow({required this.engine, required this.selected, this.onTap});
  final EngineOption engine;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Opacity(
      opacity: engine.available ? 1 : .42,
      child: Pressable(
        key: Key('cas-ag-${engine.id}'),
        onTap: onTap,
        scale: .97,
        semanticLabel: '${engineName(engine.id)}${selected ? '，当前选中' : ''}${engine.available ? '' : '，不可用'}',
        child: Container(
          height: 38,
          padding: const EdgeInsets.fromLTRB(7, 0, 5, 0),
          decoration: BoxDecoration(
            color: selected ? c.sunken : Colors.transparent,
            borderRadius: BorderRadius.circular(11),
          ),
          child: Row(children: [
            EngineTile(engine.id, size: 22),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                engineName(engine.id),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                  color: c.text1,
                ),
              ),
            ),
            MhIcon('chevron-right', size: 11.5, color: selected ? c.text1 : c.text4),
          ]),
        ),
      ),
    );
  }
}

class _DefaultModelRow extends StatelessWidget {
  const _DefaultModelRow({required this.engineName, required this.selected, required this.onTap});
  final String engineName;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    return Pressable(
      key: const Key('cas-default'),
      onTap: onTap,
      scale: .98,
      semanticLabel: '默认模型，跟随 $engineName 当前配置',
      child: Container(
        padding: const EdgeInsets.fromLTRB(8, 6, 8, 6),
        decoration: BoxDecoration(
          color: selected ? c.sunken : Colors.transparent,
          borderRadius: BorderRadius.circular(10),
        ),
        child: Row(children: [
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('默认配置', style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w500, color: c.text1)),
              const SizedBox(height: 1),
              Text(
                '跟随 $engineName 默认模型',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 10.5, color: c.text3),
              ),
            ]),
          ),
          if (selected) MhIcon('check', size: 13.5, color: c.text1),
        ]),
      ),
    );
  }
}

class _ModelRow extends StatelessWidget {
  const _ModelRow({
    required this.model,
    required this.selected,
    required this.currentEffort,
    required this.expanded,
    required this.onSelectModel,
    required this.onToggleEffort,
    required this.onPickEffort,
  });

  final ModelOption model;
  final bool selected;
  final String? currentEffort;
  final bool expanded;
  final VoidCallback onSelectModel;
  final VoidCallback onToggleEffort;
  final ValueChanged<String> onPickEffort;

  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    final hasEf = model.efforts.isNotEmpty;
    final shownEf = currentEffort != null && model.efforts.contains(currentEffort)
        ? currentEffort!
        : (model.efforts.isNotEmpty ? model.efforts.last : '');
    return Container(
      margin: const EdgeInsets.only(bottom: 2),
      decoration: BoxDecoration(
        color: selected ? c.sunken : Colors.transparent,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SizedBox(
            height: 36,
            child: Row(children: [
              Expanded(
                child: Pressable(
                  key: Key('cas-model-${model.id}'),
                  onTap: onSelectModel,
                  scale: .98,
                  semanticLabel: '${model.name}${selected ? '，已选中' : ''}',
                  child: Container(
                    alignment: Alignment.centerLeft,
                    padding: const EdgeInsets.only(left: 9, right: 4),
                    child: Text(
                      model.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: selected ? FontWeight.w500 : FontWeight.w400,
                        color: c.text1,
                      ),
                    ),
                  ),
                ),
              ),
              if (selected && !hasEf)
                Padding(
                  padding: const EdgeInsets.only(right: 8),
                  child: MhIcon('check', size: 13.5, color: c.text1),
                ),
              if (hasEf)
                Pressable(
                  key: Key('cas-ef-toggle-${model.id}'),
                  onTap: onToggleEffort,
                  scale: .94,
                  semanticLabel: '展开 ${model.name} 思考强度',
                  child: Container(
                    height: 28,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                    alignment: Alignment.center,
                    child: Row(mainAxisSize: MainAxisSize.min, children: [
                      if (selected) ...[
                        Text(effortLabel(shownEf), style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w500, color: c.accentText)),
                        const SizedBox(width: 2),
                        MhIcon('check', size: 11.5, color: c.text2),
                      ] else
                        Text('${model.efforts.length} 档', style: TextStyle(fontSize: 11.5, color: c.text3)),
                      const SizedBox(width: 2),
                      AnimatedRotation(
                        turns: expanded ? .25 : 0,
                        duration: MhMotion.of(context, MhMotion.quick),
                        child: MhIcon('chevron-right', size: 11.5, color: c.text3),
                      ),
                    ]),
                  ),
                ),
            ]),
          ),
          if (hasEf)
            AnimatedSize(
              duration: MhMotion.of(context, MhMotion.quick),
              curve: MhMotion.springSmooth,
              alignment: Alignment.topCenter,
              child: expanded
                  ? Padding(
                      padding: const EdgeInsets.fromLTRB(6, 0, 6, 6),
                      child: Container(
                        padding: const EdgeInsets.all(3),
                        decoration: BoxDecoration(
                          color: c.raised,
                          borderRadius: BorderRadius.circular(9),
                          border: Border.all(color: c.line, width: .6),
                        ),
                        child: Row(children: [
                          for (final ef in model.efforts)
                            Expanded(
                              child: Pressable(
                                key: Key('cas-ef-${model.id}-$ef'),
                                onTap: () => onPickEffort(ef),
                                scale: .94,
                                semanticLabel: '${model.name} ${effortLabel(ef)}强度',
                                child: Container(
                                  height: 26,
                                  alignment: Alignment.center,
                                  decoration: BoxDecoration(
                                    color: (selected && shownEf == ef) ? c.primary : Colors.transparent,
                                    borderRadius: BorderRadius.circular(6),
                                  ),
                                  child: Text(
                                    effortLabel(ef),
                                    maxLines: 1,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      fontWeight: (selected && shownEf == ef) ? FontWeight.w500 : FontWeight.w400,
                                      color: (selected && shownEf == ef) ? c.onPrimary : c.text2,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                        ]),
                      ),
                    )
                  : const SizedBox(width: double.infinity),
            ),
        ],
      ),
    );
  }
}

/// 通用就近锚定轻菜单（项目选择 / 权限说明 / 更多操作）。
class AnchoredMenuItem<T> {
  const AnchoredMenuItem({
    required this.value,
    required this.label,
    this.subtitle,
    this.icon,
    this.selected = false,
    this.danger = false,
  });

  final T value;
  final String label;
  final String? subtitle;
  final String? icon;
  final bool selected;
  final bool danger;
}

Future<T?> showAnchoredMenu<T>(
  BuildContext context, {
  required GlobalKey anchorKey,
  required String title,
  required List<AnchoredMenuItem<T>> items,
  String? footerNote,
}) {
  final box = anchorKey.currentContext?.findRenderObject() as RenderBox?;
  final media = MediaQuery.of(context);
  final size = media.size;
  Rect rect;
  if (box != null && box.hasSize) {
    rect = box.localToGlobal(Offset.zero) & box.size;
  } else {
    rect = Rect.fromLTWH(16, 100, 140, 36);
  }
  final upperHalf = rect.center.dy < size.height * 0.5;
  final rightHalf = rect.center.dx > size.width * 0.5;
  final menuWidth = (size.width - 28).clamp(210.0, 248.0);
  final leftPos = rightHalf
      ? (rect.right - menuWidth).clamp(12.0, size.width - menuWidth - 12.0)
      : rect.left.clamp(12.0, size.width - menuWidth - 12.0);
  final safeTop = media.padding.top + 12;
  final safeBottom = media.padding.bottom + media.viewInsets.bottom + 12;
  final topPos = upperHalf ? (rect.bottom + 6).clamp(safeTop, size.height - 200) : null;
  final bottomPos = upperHalf ? null : (size.height - rect.top + 6).clamp(safeBottom, size.height - 200);

  return showGeneralDialog<T>(
    context: context,
    barrierDismissible: true,
    barrierLabel: '关闭菜单',
    barrierColor: Colors.transparent,
    transitionDuration: MhMotion.of(context, const Duration(milliseconds: 180)),
    transitionBuilder: (ctx, anim, _, child) => FadeTransition(
      opacity: CurvedAnimation(parent: anim, curve: MhMotion.springSmooth),
      child: child,
    ),
    pageBuilder: (ctx, _, _) {
      final c = ctx.mh;
      return Material(
        type: MaterialType.transparency,
        child: Stack(children: [
          Positioned.fill(
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: () => Navigator.of(ctx).pop(),
              child: const SizedBox.expand(),
            ),
          ),
          Positioned(
            left: leftPos,
            top: topPos,
            bottom: bottomPos,
            width: menuWidth,
            child: Container(
              decoration: BoxDecoration(
                color: c.raised,
                borderRadius: BorderRadius.circular(18),
                border: Border.all(color: c.line, width: .6),
                boxShadow: c.shadowPop,
              ),
              padding: const EdgeInsets.all(6),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(10, 6, 10, 4),
                    child: Text(title, style: TextStyle(fontSize: 11, color: c.text3, fontWeight: FontWeight.w500)),
                  ),
                  for (final item in items)
                    Pressable(
                      onTap: () {
                        HapticFeedback.selectionClick();
                        Navigator.of(ctx).pop(item.value);
                      },
                      scale: .98,
                      semanticLabel: item.label,
                      child: Container(
                        constraints: const BoxConstraints(minHeight: 40),
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        decoration: BoxDecoration(
                          color: item.selected ? c.sunken : Colors.transparent,
                          borderRadius: BorderRadius.circular(11),
                        ),
                        child: Row(children: [
                          if (item.icon != null) ...[
                            MhIcon(item.icon!, size: 15.5, color: item.danger ? c.errText : c.text2),
                            const SizedBox(width: 10),
                          ],
                          Expanded(
                            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                              Text(
                                item.label,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 13.5,
                                  fontWeight: item.selected ? FontWeight.w500 : FontWeight.w400,
                                  color: item.danger ? c.errText : c.text1,
                                ),
                              ),
                              if (item.subtitle != null)
                                Text(
                                  item.subtitle!,
                                  style: TextStyle(fontSize: 11, color: c.text3, height: 1.35),
                                ),
                            ]),
                          ),
                          if (item.selected) MhIcon('check', size: 14.5, color: c.text1),
                        ]),
                      ),
                    ),
                  if (footerNote != null)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(10, 6, 10, 4),
                      child: Text(footerNote, style: TextStyle(fontSize: 11, color: c.text3, height: 1.45)),
                    ),
                ],
              ),
            ),
          ),
        ]),
      );
    },
  );
}
