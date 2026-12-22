// 数据模型：v1 快照与 v2 App API 共用。只解析协议里定义的字段，未知字段丢弃。

enum ProtocolMode { v1, v2 }

extension ProtocolModeName on ProtocolMode {
  String get id => this == ProtocolMode.v1 ? 'v1' : 'v2';
  static ProtocolMode? parse(String? v) =>
      v == 'v1' ? ProtocolMode.v1 : v == 'v2' ? ProtocolMode.v2 : null;
}

typedef Json = Map<String, dynamic>;

String _str(Object? v, [String fallback = '']) => v is String ? v : fallback;
String? _optStr(Object? v) => v is String && v.isNotEmpty ? v : null;
int _int(Object? v) => v is int ? v : v is num ? v.toInt() : 0;
int? _optInt(Object? v) => v is int ? v : (v is num && v.isFinite && v == v.truncateToDouble() ? v.toInt() : null);
double? _optDouble(Object? v) => v is num && v.isFinite ? v.toDouble() : null;
bool _bool(Object? v) => v == true;
List<Json> _list(Object? v) =>
    v is List ? v.whereType<Map>().map((e) => e.cast<String, dynamic>()).toList() : const [];
DateTime? parseTime(Object? v) {
  if (v is! String || v.isEmpty) return null;
  return DateTime.tryParse(v)?.toLocal();
}

class DeviceStatus {
  const DeviceStatus({required this.online, this.lastSeen, this.lastSyncAt, this.name});
  final bool online;
  final DateTime? lastSeen;
  final DateTime? lastSyncAt;
  final String? name;

  factory DeviceStatus.fromJson(Json? j) => DeviceStatus(
        online: _bool(j?['online']),
        lastSeen: parseTime(j?['lastSeen']),
        lastSyncAt: parseTime(j?['lastSyncAt']),
        name: j?['name'] is String ? j!['name'] as String : null,
      );

  static const offline = DeviceStatus(online: false);
}

class ProjectRef {
  const ProjectRef(this.id, this.label);
  final String id;
  final String label;
  static ProjectRef? fromJson(Object? j) {
    if (j is! Map || j['id'] is! String) return null;
    return ProjectRef(j['id'] as String, _str(j['label'], j['id'] as String));
  }
}

class PendingCounts {
  const PendingCounts({this.approvals = 0, this.inputs = 0, this.interactions = 0});
  final int approvals;
  final int inputs;
  final int interactions;
  int get total => approvals + inputs + interactions;
  factory PendingCounts.fromJson(Object? j) => j is Map
      ? PendingCounts(
          approvals: _int(j['approvals']), inputs: _int(j['inputs']), interactions: _int(j['interactions']))
      : const PendingCounts();
}

/// 任务列表里一行的数据。v2 来自摘要索引；v1 从快照会话推导。
class SessionSummary {
  const SessionSummary({
    required this.id,
    required this.title,
    required this.engine,
    required this.status,
    required this.generation,
    this.project,
    this.model = '',
    this.preview = '',
    this.lastActivityAt,
    this.runStartedAt,
    this.approvalRequestedAt,
    this.pending = const PendingCounts(),
    this.rev = 0,
    this.deleted = false,
    this.parentSessionId,
    this.workflowId,
    this.pinned = false,
    this.spaceId,
    this.memberId,
    this.sessionKind = 'personal',
  });
  final String id;
  final String title;
  final ProjectRef? project;
  final String engine;
  final String model;
  final String status;
  final String preview;
  final DateTime? lastActivityAt;
  final DateTime? runStartedAt;
  final DateTime? approvalRequestedAt;
  final PendingCounts pending;
  final String generation;
  final int rev;
  final bool deleted;
  final String? parentSessionId;
  final String? workflowId;
  final bool pinned;
  final String? spaceId;
  final String? memberId;
  final String sessionKind; // personal | group | member | lane

  bool get isTeamSession => spaceId != null || parentSessionId != null || workflowId != null;

  factory SessionSummary.fromJson(Json j) => SessionSummary(
        id: _str(j['id']),
        title: _str(j['title']),
        project: ProjectRef.fromJson(j['project']),
        engine: _str(j['engine']),
        model: _str(j['model']),
        status: _str(j['status'], 'idle'),
        preview: _str(j['preview']),
        lastActivityAt: parseTime(j['lastActivityAt'] ?? j['updatedAt']),
        runStartedAt: parseTime(j['runStartedAt']),
        approvalRequestedAt: parseTime(j['approvalRequestedAt']),
        pending: PendingCounts.fromJson(j['pending']),
        generation: _str(j['generation']),
        rev: _int(j['rev']),
        deleted: _bool(j['deleted']),
        parentSessionId: _optStr(j['parentSessionId']),
        workflowId: _optStr(j['workflowId']),
        pinned: _bool(j['pinned']),
        spaceId: _optStr(j['spaceId']),
        memberId: _optStr(j['memberId']),
        sessionKind: _str(j['sessionKind'], 'personal'),
      );
}

class NativeOption {
  const NativeOption(this.optionId, this.name, this.kind);
  final String optionId;
  final String name;
  final String kind;
}

class ApprovalCard {
  const ApprovalCard({
    required this.id,
    required this.status,
    this.command = '',
    this.reason = '',
    this.action = '',
    this.requiresDesktop = false,
    this.decisions = const [],
    this.nativeOptions = const [],
    this.approvalRequestedAt,
  });
  final String id;
  final String status;
  final String command;
  final String reason;
  final String action;
  final bool requiresDesktop;
  final List<String> decisions;
  final List<NativeOption> nativeOptions;
  final DateTime? approvalRequestedAt;
  bool get pending => status == 'pending';

  factory ApprovalCard.fromJson(Json j) => ApprovalCard(
        id: _str(j['id']),
        status: _str(j['status']),
        command: _str(j['command']),
        reason: _str(j['reason']),
        action: _str(j['action']),
        // 字段缺失时保守地要求回电脑处理（服务器投影总会给出明确的 true/false）。
        requiresDesktop: j['requiresDesktop'] != false,
        decisions: (j['decisions'] is List ? j['decisions'] as List : const [])
            .whereType<String>()
            .toList(),
        nativeOptions: _list(j['nativeOptions'])
            .where((o) => o['optionId'] is String)
            .map((o) => NativeOption(o['optionId'] as String, _str(o['name']), _str(o['kind'])))
            .toList(),
        approvalRequestedAt: parseTime(j['approvalRequestedAt']),
      );
}

class InteractionCard {
  const InteractionCard({
    required this.id,
    required this.status,
    required this.kind,
    this.message = '',
    this.serverName = '',
    this.requiresDesktop = true,
    this.requestedSchema,
  });
  final String id;
  final String status;
  final String kind;
  final String message;
  final String serverName;
  final bool requiresDesktop;
  final Json? requestedSchema;
  bool get pending => status == 'pending';

  factory InteractionCard.fromJson(Json j) => InteractionCard(
        id: _str(j['id']),
        status: _str(j['status']),
        kind: _str(j['kind']),
        message: _str(j['message']),
        serverName: _str(j['serverName']),
        // 字段缺失时保守地要求回电脑处理。
        requiresDesktop: j['requiresDesktop'] != false,
        requestedSchema: j['requestedSchema'] is Map
            ? (j['requestedSchema'] as Map).cast<String, dynamic>()
            : null,
      );
}

class PlanStep {
  const PlanStep(this.step, this.status);
  final String step;
  final String status; // pending | in_progress | completed
}

class FileChange {
  const FileChange({
    required this.path,
    required this.kind,
    this.added = 0,
    this.removed = 0,
    this.diff = '',
    this.diffTruncated = false,
  });
  final String path;
  final String kind; // add | update | delete
  final int added;
  final int removed;
  final String diff;
  final bool diffTruncated;
}

class ExecutionItem {
  const ExecutionItem({
    required this.id,
    required this.type,
    required this.status,
    this.interrupted = false,
    this.title = '',
    this.command = '',
    this.exitCode,
    this.durationMs,
    this.output = '',
    this.outputTruncated = false,
    this.files = const [],
  });
  final String id;
  final String type;
  final String status; // inProgress | completed | failed
  final bool interrupted;
  final String title;
  final String command;
  final int? exitCode;
  final int? durationMs;
  final String output;
  final bool outputTruncated;
  final List<FileChange> files;
}

class Execution {
  const Execution({this.plan = const [], this.items = const [], this.thoughts = '', this.itemsTruncated = false});
  final List<PlanStep> plan;
  final List<ExecutionItem> items;
  final String thoughts;
  final bool itemsTruncated;
  bool get isEmpty => plan.isEmpty && items.isEmpty && thoughts.isEmpty;

  static Execution? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.cast<String, dynamic>();
    final ex = Execution(
      plan: _list(j['plan']).map((p) => PlanStep(_str(p['step']), _str(p['status'], 'pending'))).toList(),
      items: _list(j['items'])
          .map((i) => ExecutionItem(
                id: _str(i['id']),
                type: _str(i['type'], 'other'),
                status: _str(i['status'], 'inProgress'),
                interrupted: _bool(i['interrupted']),
                title: _str(i['title']),
                command: _str(i['command']),
                exitCode: i['exitCode'] is int ? i['exitCode'] as int : null,
                durationMs: i['durationMs'] is num ? (i['durationMs'] as num).toInt() : null,
                output: _str(i['output']),
                outputTruncated: _bool(i['outputTruncated']),
                files: _list(i['files'])
                    .map((f) => FileChange(
                          path: _str(f['path']),
                          kind: _str(f['kind'], 'update'),
                          added: _int(f['added']),
                          removed: _int(f['removed']),
                          diff: _str(f['diff']),
                          diffTruncated: _bool(f['diffTruncated']),
                        ))
                    .toList(),
              ))
          .toList(),
      thoughts: _str(j['thoughts']),
      itemsTruncated: _bool(j['itemsTruncated']),
    );
    return ex.isEmpty ? null : ex;
  }
}

class ContextUsage {
  const ContextUsage({
    this.usedTokens,
    this.capacityTokens,
    this.source,
    this.estimated = false,
    this.capacitySource,
    this.capacityVerified = false,
    this.observedAt,
    this.unavailable = false,
  });
  final int? usedTokens;
  final int? capacityTokens;
  final String? source;
  final bool estimated;
  final String? capacitySource;
  final bool capacityVerified;
  final DateTime? observedAt;
  final bool unavailable;

  static ContextUsage? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.cast<String, dynamic>();
    final unavailable = _bool(j['unavailable']);
    final used = _optInt(j['usedTokens']);
    final cap = _optInt(j['capacityTokens']);
    if (!unavailable && used == null && cap == null) return null;
    return ContextUsage(
      usedTokens: used,
      capacityTokens: cap,
      source: _optStr(j['source']),
      estimated: _bool(j['estimated']),
      capacitySource: _optStr(j['capacitySource']),
      capacityVerified: _bool(j['capacityVerified']),
      observedAt: parseTime(j['observedAt']),
      unavailable: unavailable,
    );
  }
}

class ChatMessage {
  const ChatMessage({
    required this.id,
    required this.role,
    required this.text,
    this.status = '',
    this.engine = '',
    this.createdAt,
    this.startedAt,
    this.approvals = const [],
    this.interactions = const [],
    this.execution,
    this.contextUsage,
  });
  final String id;
  final String role; // user | agent | system
  final String text;
  final String status;
  final String engine;
  final DateTime? createdAt;
  final DateTime? startedAt;
  final List<ApprovalCard> approvals;
  final List<InteractionCard> interactions;
  final Execution? execution;
  final ContextUsage? contextUsage;
  bool get isUser => role == 'user';

  factory ChatMessage.fromJson(Json j) => ChatMessage(
        id: _str(j['id']),
        role: _str(j['role'], 'agent'),
        text: _str(j['text']),
        status: _str(j['status']),
        engine: _str(j['engine']),
        createdAt: parseTime(j['createdAt']),
        startedAt: parseTime(j['startedAt']),
        approvals: _list(j['approvals']).map(ApprovalCard.fromJson).toList(),
        interactions: _list(j['interactionRequests']).map(InteractionCard.fromJson).toList(),
        execution: Execution.fromJson(j['execution']),
        contextUsage: ContextUsage.fromJson(j['contextUsage']),
      );
}

class MemberModelOverride {
  const MemberModelOverride({this.model, this.effort});
  final String? model;
  final String? effort;

  factory MemberModelOverride.fromJson(Json j) => MemberModelOverride(
        model: _optStr(j['model']),
        effort: _optStr(j['effort']),
      );
}

class SessionDetail {
  const SessionDetail({
    required this.summary,
    required this.messages,
    this.hasMore = false,
    this.executionMode = '',
    this.effort = '',
    this.memberModels = const {},
    this.messagesTruncated = false,
  });
  final SessionSummary summary;
  final List<ChatMessage> messages;
  final bool hasMore;
  final String executionMode;
  final String effort;
  final Map<String, MemberModelOverride> memberModels;
  final bool messagesTruncated;

  SessionDetail copyWith({
    List<ChatMessage>? messages,
    bool? hasMore,
    SessionSummary? summary,
    Map<String, MemberModelOverride>? memberModels,
  }) =>
      SessionDetail(
        summary: summary ?? this.summary,
        messages: messages ?? this.messages,
        hasMore: hasMore ?? this.hasMore,
        executionMode: executionMode,
        effort: effort,
        memberModels: memberModels ?? this.memberModels,
        messagesTruncated: messagesTruncated,
      );
}

class AttentionItem {
  const AttentionItem({required this.kind, required this.sessionId, required this.title, this.detail = '', this.at});
  final String kind; // approval | input | interaction | paused | failed
  final String sessionId;
  final String title;
  final String detail;
  final DateTime? at;

  factory AttentionItem.fromJson(Json j) => AttentionItem(
        kind: _str(j['kind']),
        sessionId: _str(j['sessionId']),
        title: _str(j['title']),
        detail: _str(j['detail']),
        at: parseTime(j['at']),
      );
}

class RunningItem {
  const RunningItem(this.sessionId, this.engine, this.startedAt);
  final String sessionId;
  final String engine;
  final DateTime? startedAt;
}

/// 首页需要的一次完整读取结果。
class WorkspaceData {
  const WorkspaceData({
    required this.mode,
    required this.device,
    required this.sessions,
    this.attention = const [],
    this.running = const [],
    this.queued = 0,
    this.freshFor,
    this.v1Sessions = const {},
    this.nextCursor,
  });
  final ProtocolMode mode;
  final DeviceStatus device;
  final List<SessionSummary> sessions;
  final List<AttentionItem> attention;
  final List<RunningItem> running;
  final int queued;

  /// v1：快照还能被视为新鲜的剩余时间（照抄网页 snapshotLifetime）。v2 为 null。
  final Duration? freshFor;

  /// v1 快照自带全部消息，按会话 id 保存，详情页直接读取。
  final Map<String, SessionDetail> v1Sessions;
  final String? nextCursor;
}

class ModelOption {
  const ModelOption(this.id, this.name, this.efforts);
  final String id;
  final String name;
  final List<String> efforts;
}

class EngineOption {
  const EngineOption(this.id, this.name, this.available, this.models);
  final String id;
  final String name;
  final bool available;
  final List<ModelOption> models;
}

class MetaDefaults {
  const MetaDefaults({this.engine = '', this.model = '', this.effort = '', this.executionMode = 'read-only'});
  final String engine;
  final String model;
  final String effort;
  final String executionMode;
}

class RemoteTeamStep {
  const RemoteTeamStep(this.engine, this.role);
  final String engine;
  final String role;
}

class RemoteTeam {
  const RemoteTeam(this.id, this.name, this.steps);
  final String id;
  final String name;
  final List<RemoteTeamStep> steps;
}

class RemoteSpaceMember {
  const RemoteSpaceMember({
    required this.id,
    required this.name,
    required this.engine,
    this.duty = '',
    this.model,
    this.effort,
    this.status = 'unknown',
  });
  final String id;
  final String name;
  final String duty;
  final String engine;
  final String? model;
  final String? effort;
  final String status; // running | waiting | idle | offline | unknown

  factory RemoteSpaceMember.fromJson(Json j) => RemoteSpaceMember(
        id: _str(j['id']),
        name: _str(j['name'], _str(j['id'])),
        duty: _str(j['duty']),
        engine: _str(j['engine']),
        model: _optStr(j['model']),
        effort: _optStr(j['effort']),
        status: _str(j['status'], 'unknown'),
      );
}

class RemoteSpace {
  const RemoteSpace({
    required this.id,
    required this.name,
    this.color,
    this.mode,
    this.revision,
    this.members = const [],
  });
  final String id;
  final String name;
  final String? color;
  final String? mode; // lead | relay | mention | free
  final int? revision;
  final List<RemoteSpaceMember> members;

  factory RemoteSpace.fromJson(Json j) => RemoteSpace(
        id: _str(j['id']),
        name: _str(j['name'], _str(j['id'])),
        color: _optStr(j['color']),
        mode: _optStr(j['mode']),
        revision: _optInt(j['revision']),
        members: _list(j['members']).map(RemoteSpaceMember.fromJson).where((m) => m.id.isNotEmpty).toList(),
      );
}

class RemoteMeta {
  const RemoteMeta({
    this.projects = const [],
    this.engines = const [],
    this.defaults = const MetaDefaults(),
    this.teams = const [],
    this.spaces = const [],
    this.spacesTruncated = false,
  });
  final List<ProjectRef> projects;
  final List<EngineOption> engines;
  final MetaDefaults defaults;
  final List<RemoteTeam> teams;
  final List<RemoteSpace> spaces;
  final bool spacesTruncated;

  factory RemoteMeta.fromJson(Json j) {
    final d = j['defaults'] is Map ? (j['defaults'] as Map).cast<String, dynamic>() : const <String, dynamic>{};
    return RemoteMeta(
      projects: _list(j['projects']).map(ProjectRef.fromJson).whereType<ProjectRef>().toList(),
      engines: _list(j['engines'])
          .map((e) => EngineOption(
                _str(e['id']),
                _str(e['name'], _str(e['id'])),
                _bool(e['available']),
                _list(e['models'])
                    .map((m) => ModelOption(
                          _str(m['id']),
                          _str(m['name'], _str(m['id'])),
                          (m['efforts'] is List ? m['efforts'] as List : const []).whereType<String>().toList(),
                        ))
                    .toList(),
              ))
          .where((e) => e.id.isNotEmpty)
          .toList(),
      defaults: MetaDefaults(
        engine: _str(d['engine']),
        model: _str(d['model']),
        effort: _str(d['effort']),
        executionMode: _str(d['executionMode'], 'project'),
      ),
      teams: _list(j['teams'])
          .map((t) => RemoteTeam(
                _str(t['id']),
                _str(t['name'], _str(t['id'])),
                _list(t['steps']).map((s) => RemoteTeamStep(_str(s['engine']), _str(s['role']))).toList(),
              ))
          .where((t) => t.id.isNotEmpty)
          .toList(),
      spaces: _list(j['spaces']).map(RemoteSpace.fromJson).where((s) => s.id.isNotEmpty).toList(),
      spacesTruncated: _bool(j['spacesTruncated']),
    );
  }
}

// ---------------- v2.2 只读工作台投影 ----------------

class WorkbenchQuotaWindow {
  const WorkbenchQuotaWindow({
    this.kind,
    this.usedPercent,
    this.remainingPercent,
    this.windowDurationMins,
    this.resetsAt,
  });
  final String? kind; // primary | secondary | period
  final double? usedPercent;
  final double? remainingPercent;
  final int? windowDurationMins;
  final DateTime? resetsAt;

  factory WorkbenchQuotaWindow.fromJson(Json j) => WorkbenchQuotaWindow(
        kind: _optStr(j['kind']),
        usedPercent: _optDouble(j['usedPercent']),
        remainingPercent: _optDouble(j['remainingPercent']),
        windowDurationMins: _optInt(j['windowDurationMins']),
        resetsAt: parseTime(j['resetsAtIso']),
      );
}

class WorkbenchQuotaAccount {
  const WorkbenchQuotaAccount({
    required this.engine,
    required this.available,
    this.fetchedAt,
    this.windows = const [],
  });
  final String engine;
  final bool available;
  final DateTime? fetchedAt;
  final List<WorkbenchQuotaWindow> windows;

  factory WorkbenchQuotaAccount.fromJson(Json j) => WorkbenchQuotaAccount(
        engine: _str(j['engine']),
        available: _bool(j['available']),
        fetchedAt: parseTime(j['fetchedAt']),
        windows: _list(j['windows']).map(WorkbenchQuotaWindow.fromJson).toList(),
      );
}

class WorkbenchQuota {
  const WorkbenchQuota({this.fetchedAt, this.accounts = const []});
  final DateTime? fetchedAt;
  final List<WorkbenchQuotaAccount> accounts;

  static WorkbenchQuota? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.cast<String, dynamic>();
    return WorkbenchQuota(
      fetchedAt: parseTime(j['fetchedAt']),
      accounts: _list(j['accounts']).map(WorkbenchQuotaAccount.fromJson).where((a) => a.engine.isNotEmpty).toList(),
    );
  }
}

class WorkbenchScheduleSpec {
  const WorkbenchScheduleSpec({this.kind, this.time, this.days = const [], this.everyMinutes});
  final String? kind; // daily | weekdays | weekly | interval
  final String? time;
  final List<int> days;
  final int? everyMinutes;

  static WorkbenchScheduleSpec? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.cast<String, dynamic>();
    return WorkbenchScheduleSpec(
      kind: _optStr(j['kind']),
      time: _optStr(j['time']),
      days: (j['days'] is List ? j['days'] as List : const []).whereType<int>().toList(),
      everyMinutes: _optInt(j['everyMinutes']),
    );
  }
}

class WorkbenchScheduleLastRun {
  const WorkbenchScheduleLastRun({this.at, this.finishedAt, this.status});
  final DateTime? at;
  final DateTime? finishedAt;
  final String? status;

  static WorkbenchScheduleLastRun? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.cast<String, dynamic>();
    return WorkbenchScheduleLastRun(
      at: parseTime(j['at']),
      finishedAt: parseTime(j['finishedAt']),
      status: _optStr(j['status']),
    );
  }
}

class WorkbenchSchedule {
  const WorkbenchSchedule({
    this.id,
    this.enabled = false,
    this.schedule,
    this.nextRunAt,
    this.lastRun,
  });
  final String? id;
  final bool enabled;
  final WorkbenchScheduleSpec? schedule;
  final DateTime? nextRunAt;
  final WorkbenchScheduleLastRun? lastRun;

  factory WorkbenchSchedule.fromJson(Json j) => WorkbenchSchedule(
        id: _optStr(j['id']),
        enabled: _bool(j['enabled']),
        schedule: WorkbenchScheduleSpec.fromJson(j['schedule']),
        nextRunAt: parseTime(j['nextRunAt']),
        lastRun: WorkbenchScheduleLastRun.fromJson(j['lastRun']),
      );
}

class WorkbenchMemory {
  const WorkbenchMemory({this.pendingCount, this.approvedCount});
  final int? pendingCount;
  final int? approvedCount;

  static WorkbenchMemory? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.cast<String, dynamic>();
    return WorkbenchMemory(
      pendingCount: _optInt(j['pendingCount']),
      approvedCount: _optInt(j['approvedCount']),
    );
  }
}

class WorkbenchResourceCounts {
  const WorkbenchResourceCounts({this.total, this.enabled, this.missing, this.blocked, this.conflicts});
  final int? total;
  final int? enabled;
  final int? missing;
  final int? blocked;
  final int? conflicts;

  static WorkbenchResourceCounts? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.cast<String, dynamic>();
    return WorkbenchResourceCounts(
      total: _optInt(j['total']),
      enabled: _optInt(j['enabled']),
      missing: _optInt(j['missing']),
      blocked: _optInt(j['blocked']),
      conflicts: _optInt(j['conflicts']),
    );
  }
}

class RemoteWorkbench {
  const RemoteWorkbench({
    required this.available,
    this.capturedAt,
    this.quota,
    this.schedules,
    this.memory,
    this.skills,
    this.mcp,
  });
  final bool available;
  final DateTime? capturedAt;
  final WorkbenchQuota? quota;
  final List<WorkbenchSchedule>? schedules;
  final WorkbenchMemory? memory;
  final WorkbenchResourceCounts? skills;
  final WorkbenchResourceCounts? mcp;

  static const unavailable = RemoteWorkbench(available: false);

  factory RemoteWorkbench.fromJson(Json j) {
    if (j['available'] != true) return unavailable;
    return RemoteWorkbench(
      available: true,
      capturedAt: parseTime(j['capturedAt']),
      quota: WorkbenchQuota.fromJson(j['quota']),
      schedules: j['schedules'] is List ? _list(j['schedules']).map(WorkbenchSchedule.fromJson).toList() : null,
      memory: WorkbenchMemory.fromJson(j['memory']),
      skills: WorkbenchResourceCounts.fromJson(j['skills']),
      mcp: WorkbenchResourceCounts.fromJson(j['mcp']),
    );
  }
}

class ChangeBatch {
  const ChangeBatch({required this.cursor, required this.changes, required this.reset});
  final int cursor;
  final List<({String kind, String id})> changes;
  final bool reset;

  factory ChangeBatch.fromJson(Json j) => ChangeBatch(
        cursor: _int(j['cursor']),
        reset: _bool(j['reset']),
        changes: _list(j['changes']).map((c) => (kind: _str(c['kind']), id: _str(c['id']))).toList(),
      );
}

class PairResult {
  const PairResult({this.appToken, this.deviceName});
  final String? appToken;
  final String? deviceName;
}
