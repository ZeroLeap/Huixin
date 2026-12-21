// 数据模型：v1 快照与 v2 App API 共用。只解析协议里定义的字段，未知字段丢弃。

enum ProtocolMode { v1, v2 }

extension ProtocolModeName on ProtocolMode {
  String get id => this == ProtocolMode.v1 ? 'v1' : 'v2';
  static ProtocolMode? parse(String? v) =>
      v == 'v1' ? ProtocolMode.v1 : v == 'v2' ? ProtocolMode.v2 : null;
}

typedef Json = Map<String, dynamic>;

String _str(Object? v, [String fallback = '']) => v is String ? v : fallback;
int _int(Object? v) => v is int ? v : v is num ? v.toInt() : 0;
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
    this.pending = const PendingCounts(),
    this.rev = 0,
    this.deleted = false,
    this.workflowId,
    this.pinned = false,
  });
  final String id;
  final String title;
  final ProjectRef? project;
  final String engine;
  final String model;
  final String status;
  final String preview;
  final DateTime? lastActivityAt;
  final PendingCounts pending;
  final String generation;
  final int rev;
  final bool deleted;
  final String? workflowId;
  final bool pinned;

  factory SessionSummary.fromJson(Json j) => SessionSummary(
        id: _str(j['id']),
        title: _str(j['title']),
        project: ProjectRef.fromJson(j['project']),
        engine: _str(j['engine']),
        model: _str(j['model']),
        status: _str(j['status'], 'idle'),
        preview: _str(j['preview']),
        lastActivityAt: parseTime(j['lastActivityAt'] ?? j['updatedAt']),
        pending: PendingCounts.fromJson(j['pending']),
        generation: _str(j['generation']),
        rev: _int(j['rev']),
        deleted: _bool(j['deleted']),
        workflowId: j['workflowId'] is String ? j['workflowId'] as String : null,
        pinned: _bool(j['pinned']),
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
  });
  final String id;
  final String status;
  final String command;
  final String reason;
  final String action;
  final bool requiresDesktop;
  final List<String> decisions;
  final List<NativeOption> nativeOptions;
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

class ChatMessage {
  const ChatMessage({
    required this.id,
    required this.role,
    required this.text,
    this.status = '',
    this.engine = '',
    this.createdAt,
    this.approvals = const [],
    this.interactions = const [],
    this.execution,
  });
  final String id;
  final String role; // user | agent | system
  final String text;
  final String status;
  final String engine;
  final DateTime? createdAt;
  final List<ApprovalCard> approvals;
  final List<InteractionCard> interactions;
  final Execution? execution;
  bool get isUser => role == 'user';

  factory ChatMessage.fromJson(Json j) => ChatMessage(
        id: _str(j['id']),
        role: _str(j['role'], 'agent'),
        text: _str(j['text']),
        status: _str(j['status']),
        engine: _str(j['engine']),
        createdAt: parseTime(j['createdAt']),
        approvals: _list(j['approvals']).map(ApprovalCard.fromJson).toList(),
        interactions: _list(j['interactionRequests']).map(InteractionCard.fromJson).toList(),
        execution: Execution.fromJson(j['execution']),
      );
}

class SessionDetail {
  const SessionDetail({
    required this.summary,
    required this.messages,
    this.hasMore = false,
    this.executionMode = '',
    this.effort = '',
  });
  final SessionSummary summary;
  final List<ChatMessage> messages;
  final bool hasMore;
  final String executionMode;
  final String effort;

  SessionDetail copyWith({List<ChatMessage>? messages, bool? hasMore, SessionSummary? summary}) => SessionDetail(
        summary: summary ?? this.summary,
        messages: messages ?? this.messages,
        hasMore: hasMore ?? this.hasMore,
        executionMode: executionMode,
        effort: effort,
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

class RemoteMeta {
  const RemoteMeta({this.projects = const [], this.engines = const [], this.defaults = const MetaDefaults()});
  final List<ProjectRef> projects;
  final List<EngineOption> engines;
  final MetaDefaults defaults;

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
        executionMode: _str(d['executionMode'], 'read-only'),
      ),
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
