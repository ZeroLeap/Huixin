// 数据层接口。V1Client 与 V2Client 各自实现；界面和状态层只依赖这里。

import 'models.dart';
import 'protocol.dart';

/// 服务器返回的错误或网络错误。
class RemoteException implements Exception {
  const RemoteException(this.code, {this.status, this.network = false, this.fromServer = true, this.tlsError = false});
  final String code;
  final int? status;

  /// 请求没有拿到 HTTP 响应（断网、超时、连接被重置）。
  final bool network;

  /// TLS 握手/证书指纹校验失败。
  final bool tlsError;

  /// 错误体里有彗心服务器自己的错误码（`{error:"x"}` 或 `{error:{code}}`）。
  /// 没有时多半是反向代理或网关返回的页面，说不清请求有没有到达彗心服务器。
  final bool fromServer;

  /// 401：v1 Cookie 过期 / v2 令牌被吊销。需要回到配对页。
  bool get authLost => status == 401 && fromServer;

  /// 对写操作而言，服务器是否可能已经收下了请求。说不清时绝不能自动重发，只能把回执记为 unknown：
  /// 网络错误；除 507 ledger_full（明确未入账）外的任何 5xx；没有彗心错误码的非 2xx（代理 408、52x 等）。
  bool get ambiguous {
    if (network) return true;
    final s = status;
    if (s == null) return !fromServer;
    if (s >= 500) return !(s == 507 && code == 'ledger_full');
    return !fromServer;
  }

  String get message {
    if (tlsError) return commandErrors['tls_handshake']!;
    if (network) return '暂时连不上服务器，请检查网络后重试。';
    return commandErrors[code] ?? pairingErrors[code] ?? (status != null ? '请求失败（$status · $code）' : code);
  }

  @override
  String toString() => 'RemoteException($status, $code${network ? ', network' : ''})';
}

/// 一条写操作。clientRequestId 由调用方生成（UUID），同一次用户操作只生成一次。
class CommandRequest {
  const CommandRequest({
    required this.clientRequestId,
    required this.type,
    this.sessionId,
    this.generation,
    this.payload = const {},
  });
  final String clientRequestId;
  final String type; // send | stop | respondApproval | respondInteraction | createSession | steer
  final String? sessionId;
  final String? generation;
  final Map<String, Object?> payload;

  Map<String, Object?> toJson() => {
        'clientRequestId': clientRequestId,
        'type': type,
        if (sessionId != null) 'sessionId': sessionId,
        if (generation != null) 'generation': generation,
        ...payload,
      };
}

class CommandReceipt {
  const CommandReceipt({
    required this.id,
    required this.clientRequestId,
    required this.type,
    required this.status,
    this.sessionId,
    this.createdAt,
    this.resultCode,
    this.resultSessionId,
    this.deliveryAccepted = false,
    this.persistencePending = false,
    this.localOnly = false,
  });
  final String id;
  final String clientRequestId;
  final String type;
  final ReceiptStatus status;
  final String? sessionId;
  final DateTime? createdAt;
  final String? resultCode;
  final String? resultSessionId;
  final bool deliveryAccepted;
  final bool persistencePending;

  /// 网络失败时本地生成的回执：服务器端编号未知，只能提示用户核对。
  final bool localOnly;

  factory CommandReceipt.fromJson(Json j) {
    final result = j['result'] is Map ? (j['result'] as Map).cast<String, dynamic>() : const <String, dynamic>{};
    final delivery = result['delivery'];
    return CommandReceipt(
      id: j['id'] as String? ?? '',
      clientRequestId: j['clientRequestId'] as String? ?? '',
      type: j['type'] as String? ?? '',
      status: parseReceiptStatus(j['status']),
      sessionId: j['sessionId'] as String?,
      createdAt: parseTime(j['createdAt']),
      resultCode: result['code'] as String?,
      resultSessionId: result['sessionId'] as String?,
      deliveryAccepted: delivery is Map && delivery['state'] == 'accepted',
      persistencePending: delivery is Map && delivery['persistencePending'] == true,
    );
  }

  CommandReceipt advancedTo(CommandReceipt next) => CommandReceipt(
        id: id,
        clientRequestId: clientRequestId,
        type: type,
        status: advanceReceipt(status, next.status),
        sessionId: sessionId,
        createdAt: createdAt,
        resultCode: status.terminal ? resultCode : next.resultCode,
        resultSessionId: status.terminal ? resultSessionId : next.resultSessionId,
        deliveryAccepted: status.terminal ? deliveryAccepted : next.deliveryAccepted,
        persistencePending: status.terminal ? persistencePending : next.persistencePending,
        localOnly: localOnly,
      );

  CommandReceipt withStatus(ReceiptStatus s) => CommandReceipt(
        id: id,
        clientRequestId: clientRequestId,
        type: type,
        status: s,
        sessionId: sessionId,
        createdAt: createdAt,
        resultCode: resultCode,
        resultSessionId: resultSessionId,
        deliveryAccepted: deliveryAccepted,
        persistencePending: persistencePending,
        localOnly: localOnly,
      );
}

const commandTypeLabels = <String, String>{
  'send': '发送消息',
  'steer': '插话',
  'stop': '停止任务',
  'respondApproval': '提交审批',
  'respondInteraction': '提交表单',
  'createSession': '新建任务',
  'setSession': '更新会话',
  'setMemberModel': '切换成员模型',
  'resumeWorkflow': '恢复工作流',
};

abstract class RemoteClient {
  ProtocolMode get mode;
  Uri get server;

  bool get supportsCreate => mode == ProtocolMode.v2;
  bool get supportsSteer => mode == ProtocolMode.v2;
  bool get supportsHistory => mode == ProtocolMode.v2;
  bool get supportsAttention => mode == ProtocolMode.v2;

  /// 首页数据：电脑状态、需要处理、任务列表。
  Future<WorkspaceData> loadWorkspace();

  /// 任务详情。before 为空时取最新一页；v1 只有快照里的消息，before 总是返回空页。
  Future<SessionDetail> loadSession(String sessionId, {String? before});

  /// 新建任务需要的项目、引擎、模型与团队空间。v1 返回 null。
  Future<RemoteMeta?> loadMeta();

  /// v2.2 只读工作台摘要（额度、定时任务、记忆、技能/MCP）。v1 返回 null。
  Future<RemoteWorkbench?> loadWorkbench();

  /// 发送一条写操作。只发一次：任何失败都向上抛出，由调用方决定如何显示，绝不在这里重试。
  Future<CommandReceipt> sendCommand(CommandRequest request);

  Future<CommandReceipt> fetchReceipt(String commandId);

  /// v2 长轮询。v1 抛出 UnsupportedError。
  Future<ChangeBatch> waitChanges(int since, {int waitSeconds = 25});

  /// 取消配对：v1 退出 Cookie 会话；v2 只能丢弃本机令牌（吊销需在电脑端操作）。
  Future<void> signOut();

  void close();
}
