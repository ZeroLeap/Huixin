// 全局元信息（项目/引擎/模型/团队）与按智能体独立记忆的模型/强度偏好。

import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/models.dart';
import 'providers.dart';
import 'storage.dart';

/// 共享的 RemoteMeta（项目、智能体目录、默认配置、团队空间与模板）。
/// 电脑上传新 meta 或重连 reset 时自动刷新。
final metaProvider = FutureProvider.autoDispose<RemoteMeta?>((ref) async {
  final client = ref.watch(connectionProvider.select((s) => s.client));
  final sub = ref.read(workspaceProvider.notifier).events.listen((e) {
    if (e.kind == 'meta' || e.kind == 'reset') ref.invalidateSelf();
  });
  ref.onDispose(sub.cancel);
  return client?.loadMeta();
});

/// v2.2 只读工作台摘要（额度缓存、定时任务状态、待审核记忆计数、技能与 MCP 概况）。
/// 收到 workbench 或 reset 变更事件时自动刷新。
final workbenchProvider = FutureProvider.autoDispose<RemoteWorkbench?>((ref) async {
  final client = ref.watch(connectionProvider.select((s) => s.client));
  final sub = ref.read(workspaceProvider.notifier).events.listen((e) {
    if (e.kind == 'workbench' || e.kind == 'reset') ref.invalidateSelf();
  });
  ref.onDispose(sub.cancel);
  return client?.loadWorkbench();
});

class AgentModelChoice {
  const AgentModelChoice({
    required this.engine,
    this.model,
    this.effort,
    this.useDefault = false,
  });

  final String engine;
  final String? model;
  final String? effort;
  final bool useDefault;

  AgentModelChoice copyWith({
    String? engine,
    String? model,
    String? effort,
    bool? useDefault,
    bool clearModel = false,
    bool clearEffort = false,
  }) =>
      AgentModelChoice(
        engine: engine ?? this.engine,
        model: clearModel ? null : (model ?? this.model),
        effort: clearEffort ? null : (effort ?? this.effort),
        useDefault: useDefault ?? this.useDefault,
      );

  Map<String, dynamic> toJson() => {
        'engine': engine,
        if (model != null) 'model': model,
        if (effort != null) 'effort': effort,
        'useDefault': useDefault,
      };

  factory AgentModelChoice.fromJson(Map<String, dynamic> j) => AgentModelChoice(
        engine: j['engine'] is String ? j['engine'] as String : '',
        model: j['model'] is String ? j['model'] as String : null,
        effort: j['effort'] is String ? j['effort'] as String : null,
        useDefault: j['useDefault'] == true,
      );
}

class AgentPrefsState {
  const AgentPrefsState({
    this.projectId,
    this.activeEngine,
    this.perAgent = const {},
  });

  final String? projectId;
  final String? activeEngine;
  final Map<String, AgentModelChoice> perAgent;

  AgentPrefsState copyWith({
    String? projectId,
    String? activeEngine,
    Map<String, AgentModelChoice>? perAgent,
  }) =>
      AgentPrefsState(
        projectId: projectId ?? this.projectId,
        activeEngine: activeEngine ?? this.activeEngine,
        perAgent: perAgent ?? this.perAgent,
      );

  /// 结合电脑端真实 meta 解析当前生效的 {projectId, engine, model, effort, useDefault}。
  ({String? projectId, String? engine, String? model, String? effort, bool useDefault}) resolve(RemoteMeta? meta) {
    if (meta == null) {
      final eng = activeEngine;
      final cur = eng != null ? perAgent[eng] : null;
      return (projectId: projectId, engine: eng, model: cur?.model, effort: cur?.effort, useDefault: cur?.useDefault ?? false);
    }
    final proj = meta.projects.any((p) => p.id == projectId) ? projectId : meta.projects.firstOrNull?.id;
    final avail = meta.engines.where((e) => e.available).toList();
    String? eng;
    if (activeEngine != null && avail.any((e) => e.id == activeEngine)) {
      eng = activeEngine;
    } else if (avail.any((e) => e.id == meta.defaults.engine)) {
      eng = meta.defaults.engine;
    } else {
      eng = avail.firstOrNull?.id ?? meta.engines.firstOrNull?.id;
    }
    if (eng == null) {
      return (projectId: proj, engine: null, model: null, effort: null, useDefault: false);
    }
    final engineOpt = meta.engines.where((e) => e.id == eng).firstOrNull;
    final saved = perAgent[eng];
    if (saved != null && saved.useDefault) {
      return (projectId: proj, engine: eng, model: null, effort: null, useDefault: true);
    }
    String? mod;
    if (saved?.model != null && engineOpt?.models.any((m) => m.id == saved!.model) == true) {
      mod = saved!.model;
    } else if (eng == meta.defaults.engine && engineOpt?.models.any((m) => m.id == meta.defaults.model) == true) {
      mod = meta.defaults.model;
    } else {
      mod = engineOpt?.models.firstOrNull?.id;
    }
    final modOpt = engineOpt?.models.where((m) => m.id == mod).firstOrNull;
    String? eff;
    if (modOpt != null && modOpt.efforts.isNotEmpty) {
      if (saved?.effort != null && modOpt.efforts.contains(saved!.effort)) {
        eff = saved.effort;
      } else if (eng == meta.defaults.engine && modOpt.efforts.contains(meta.defaults.effort)) {
        eff = meta.defaults.effort;
      }
    }
    return (projectId: proj, engine: eng, model: mod, effort: eff, useDefault: false);
  }
}

class AgentPrefsController extends Notifier<AgentPrefsState> {
  @override
  AgentPrefsState build() {
    Future.microtask(_load);
    return const AgentPrefsState();
  }

  Future<void> _load() async {
    final store = ref.read(prefsStoreProvider);
    final raw = await store.read(StoreKeys.agentPrefs);
    final proj = await store.read(StoreKeys.selectedProject);
    if (!ref.mounted) return;
    Map<String, AgentModelChoice> map = {};
    String? active;
    if (raw != null && raw.isNotEmpty) {
      try {
        final j = jsonDecode(raw);
        if (j is Map) {
          if (j['activeEngine'] is String) active = j['activeEngine'] as String;
          if (j['perAgent'] is Map) {
            for (final entry in (j['perAgent'] as Map).entries) {
              if (entry.key is String && entry.value is Map) {
                map[entry.key as String] = AgentModelChoice.fromJson((entry.value as Map).cast<String, dynamic>());
              }
            }
          }
        }
      } on FormatException {
        // 忽略损坏的旧缓存
      }
    }
    state = AgentPrefsState(projectId: proj, activeEngine: active, perAgent: map);
  }

  Future<void> _persist() async {
    final store = ref.read(prefsStoreProvider);
    await store.write(
      StoreKeys.agentPrefs,
      jsonEncode({
        if (state.activeEngine != null) 'activeEngine': state.activeEngine,
        'perAgent': {for (final e in state.perAgent.entries) e.key: e.value.toJson()},
      }),
    );
    if (state.projectId != null) {
      await store.write(StoreKeys.selectedProject, state.projectId);
    }
  }

  void setProject(String projectId) {
    state = state.copyWith(projectId: projectId);
    _persist();
  }

  void setActiveEngine(String engineId) {
    state = state.copyWith(activeEngine: engineId);
    _persist();
  }

  void setChoice(AgentModelChoice choice) {
    final next = Map<String, AgentModelChoice>.from(state.perAgent);
    next[choice.engine] = choice;
    state = state.copyWith(activeEngine: choice.engine, perAgent: next);
    _persist();
  }
}

final agentPrefsProvider = NotifierProvider<AgentPrefsController, AgentPrefsState>(AgentPrefsController.new);
