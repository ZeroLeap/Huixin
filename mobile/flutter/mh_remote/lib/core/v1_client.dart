// v1：手机网页的同源 Cookie 协议，见 remote/CONTRACT.md。
// 原生请求没有浏览器 Origin，所以每个请求都手动带 Origin: <服务器 origin>；写操作再带 X-CSRF-Token。
// Cookie 只放内存，App 重启后需要重新配对（服务器端 8 小时过期）。

import 'package:http/http.dart' as http;

import 'http_transport.dart';
import 'models.dart';
import 'protocol.dart';
import 'remote_client.dart';

class V1Credentials {
  const V1Credentials(this.cookie, this.csrf);
  final String cookie; // mh_remote=<sid>
  final String csrf;
}

/// 从 Set-Cookie 中取出 mh_remote=<值>。
String? extractSessionCookie(String? setCookie) {
  if (setCookie == null) return null;
  final m = RegExp(r'(?:^|[,;\s])(mh_remote=[0-9a-fA-F]+)').firstMatch(setCookie);
  return m?.group(1);
}

class V1Client extends RemoteClient {
  V1Client._(this.server, this._t, this._creds, {DateTime Function()? now}) : _now = now ?? DateTime.now;

  @override
  final Uri server;
  final HttpTransport _t;
  V1Credentials _creds;
  final DateTime Function() _now;
  Json? _lastSnapshot;

  @override
  ProtocolMode get mode => ProtocolMode.v1;

  Map<String, String> get _readHeaders => {'Origin': originOf(server), 'Cookie': _creds.cookie};
  Map<String, String> get _writeHeaders => {..._readHeaders, 'X-CSRF-Token': _creds.csrf};

  /// 用配对码换 Cookie 会话。
  static Future<V1Client> pair(Uri server, String code, {http.Client? httpClient, DateTime Function()? now}) async {
    final t = HttpTransport(httpClient ?? http.Client(), server);
    final r = await t.call('POST', '/remote/pairing/redeem',
        headers: {'Origin': originOf(server)}, body: {'code': code});
    final cookie = extractSessionCookie(r.headers['set-cookie']);
    final csrf = r.json['csrf'];
    if (cookie == null || csrf is! String) throw const RemoteException('invalid_pairing_response');
    return V1Client._(server, t, V1Credentials(cookie, csrf), now: now);
  }

  /// 测试与恢复用：已有凭据时直接构造。
  static V1Client withCredentials(Uri server, V1Credentials creds, {http.Client? httpClient, DateTime Function()? now}) =>
      V1Client._(server, HttpTransport(httpClient ?? http.Client(), server), creds, now: now);

  Future<Json> _snapshot() async {
    final r = await _t.call('GET', '/remote/snapshot', headers: _readHeaders);
    final data = Map<String, dynamic>.from(r.json);
    final serverNow = parseHttpDate(r.headers['date']);
    final life = snapshotLifetime(parseTime(data['receivedAt'])?.toUtc(), serverNow ?? _now().toUtc());
    data['__freshFor'] = life.inMilliseconds;
    _lastSnapshot = data;
    return data;
  }

  static SessionDetail _detailFromV1(Json s) {
    final messages = (s['messages'] is List ? s['messages'] as List : const [])
        .whereType<Map>()
        .map((m) => ChatMessage.fromJson(m.cast<String, dynamic>()))
        .toList();
    final lastAgent = messages.lastWhere((m) => m.role == 'agent', orElse: () => const ChatMessage(id: '', role: '', text: ''));
    var approvals = 0, interactions = 0;
    for (final m in messages) {
      approvals += m.approvals.where((c) => c.pending).length;
      interactions += m.interactions.where((c) => c.pending).length;
    }
    final last = messages.isEmpty ? null : messages.last;
    final summary = SessionSummary(
      id: s['id'] as String? ?? '',
      title: s['title'] as String? ?? '',
      engine: s['engine'] as String? ?? '',
      status: (approvals + interactions) > 0 ? 'waiting' : (s['status'] as String? ?? 'idle'),
      generation: s['generation'] as String? ?? '',
      preview: plainPreview(lastAgent.text),
      lastActivityAt: last?.createdAt,
      pending: PendingCounts(approvals: approvals, interactions: interactions),
    );
    return SessionDetail(summary: summary, messages: messages);
  }

  WorkspaceData _workspaceFrom(Json snap) {
    final sessions = (snap['sessions'] is List ? snap['sessions'] as List : const [])
        .whereType<Map>()
        .map((s) => _detailFromV1(s.cast<String, dynamic>()))
        .toList();
    final attention = <AttentionItem>[
      for (final d in sessions)
        if (d.summary.pending.approvals > 0)
          AttentionItem(kind: 'approval', sessionId: d.summary.id, title: d.summary.title, at: d.summary.lastActivityAt)
        else if (d.summary.pending.interactions > 0)
          AttentionItem(kind: 'interaction', sessionId: d.summary.id, title: d.summary.title, at: d.summary.lastActivityAt),
    ];
    return WorkspaceData(
      mode: ProtocolMode.v1,
      device: DeviceStatus.fromJson(snap['device'] is Map ? (snap['device'] as Map).cast<String, dynamic>() : null),
      sessions: sessions.map((d) => d.summary).toList(),
      attention: attention,
      freshFor: Duration(milliseconds: snap['__freshFor'] as int? ?? 0),
      v1Sessions: {for (final d in sessions) d.summary.id: d},
    );
  }

  @override
  Future<WorkspaceData> loadWorkspace() async => _workspaceFrom(await _snapshot());

  @override
  Future<SessionDetail> loadSession(String sessionId, {String? before}) async {
    final snap = before == null ? await _snapshot() : (_lastSnapshot ?? await _snapshot());
    final ws = _workspaceFrom(snap);
    final d = ws.v1Sessions[sessionId];
    if (d == null) throw const RemoteException('not_found', status: 404);
    // v1 快照只有最近 80 条，没有更早的页。
    return before == null ? d : d.copyWith(messages: const [], hasMore: false);
  }

  @override
  Future<RemoteMeta?> loadMeta() async => null;

  @override
  Future<RemoteWorkbench?> loadWorkbench() async => null;

  @override
  Future<CommandReceipt> sendCommand(CommandRequest request) async {
    if (!const {'send', 'stop', 'respondApproval', 'respondInteraction'}.contains(request.type)) {
      throw const RemoteException('requires_v2');
    }
    final r = await _t.call('POST', '/remote/commands', headers: _writeHeaders, body: request.toJson());
    return CommandReceipt.fromJson(commandBody(r));
  }

  @override
  Future<CommandReceipt> fetchReceipt(String commandId) async {
    final r = await _t.call('GET', '/remote/commands/${Uri.encodeComponent(commandId)}', headers: _readHeaders);
    return CommandReceipt.fromJson(commandBody(r));
  }

  @override
  Future<ChangeBatch> waitChanges(int since, {int waitSeconds = 25}) =>
      throw UnsupportedError('v1 没有变更通知，使用轮询');

  @override
  Future<void> signOut() async {
    try {
      await _t.call('POST', '/remote/logout', headers: _writeHeaders, body: const <String, Object?>{});
    } finally {
      _creds = const V1Credentials('', '');
    }
  }

  @override
  void close() => _t.client.close();
}

/// 预览：去掉 markdown 符号，压成一行，最多 140 字（与 v2 摘要规则一致）。
String plainPreview(String text) {
  var s = text.replaceAll(RegExp(r'```[\s\S]*?```'), ' ');
  s = s.replaceAllMapped(RegExp(r'!?\[([^\]]*)\]\([^)]*\)'), (m) => m.group(1) ?? '');
  s = s.replaceAll(RegExp(r'<[^>]*>'), '').replaceAll(RegExp(r'[`*_~#>]'), '');
  s = s.replaceAll(RegExp(r'\s+'), ' ').trim();
  return s.length > 140 ? s.substring(0, 140) : s;
}
