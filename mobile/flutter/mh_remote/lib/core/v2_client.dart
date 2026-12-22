// 彗心随行使用 /remote/app/* 接口，认证和会话约定见 remote/CONTRACT.md。

import 'package:http/http.dart' as http;

import 'http_transport.dart';
import 'models.dart';
import 'pinned_http.dart';
import 'protocol.dart';
import 'remote_client.dart';

final _tokenPattern = RegExp(r'^mha_[A-Za-z0-9_-]{43}$');
bool isAppToken(String? v) => v != null && _tokenPattern.hasMatch(v);

class V2Client extends RemoteClient {
  V2Client(this.server, String token, {http.Client? httpClient, String? fingerprint256})
      : _token = token,
        _t = HttpTransport(httpClient ?? createPinnedHttpClient(server, fingerprint256: fingerprint256), server);

  @override
  final Uri server;
  final String _token;
  final HttpTransport _t;

  @override
  ProtocolMode get mode => ProtocolMode.v2;

  Map<String, String> get _auth => {'Authorization': 'Bearer $_token'};

  /// 配对码换长期令牌。不带 Origin（原生客户端没有 Origin）；局域网直连必带 fingerprint256。
  static Future<({V2Client client, PairResult result})> pair(
    Uri server,
    String code, {
    String deviceName = 'Android 手机',
    String platform = 'android',
    String? fingerprint256,
    http.Client? httpClient,
  }) async {
    final owned = httpClient == null;
    final hc = httpClient ?? createPinnedHttpClient(server, fingerprint256: fingerprint256);
    try {
      final t = HttpTransport(hc, server);
      final r = await t.call('POST', '/remote/app/pair', body: {'code': code, 'deviceName': deviceName, 'platform': platform});
      final token = r.json['appToken'];
      if (token is! String || !isAppToken(token)) throw const RemoteException('invalid_pairing_response');
      final device = r.json['device'] is Map ? r.json['device'] as Map : const {};
      return (
        client: V2Client(server, token, httpClient: hc),
        result: PairResult(appToken: token, deviceName: device['name'] as String?),
      );
    } catch (_) {
      if (owned) hc.close();
      rethrow;
    }
  }

  @override
  Future<WorkspaceData> loadWorkspace() async {
    final results = await Future.wait([
      _t.call('GET', '/remote/app/overview', headers: _auth),
      _t.call('GET', '/remote/app/sessions', headers: _auth, query: {'limit': '200'}),
    ]);
    final o = results[0].json, s = results[1].json;
    return WorkspaceData(
      mode: ProtocolMode.v2,
      device: DeviceStatus.fromJson(o['device'] is Map ? (o['device'] as Map).cast<String, dynamic>() : null),
      attention: (o['attention'] is List ? o['attention'] as List : const [])
          .whereType<Map>()
          .map((a) => AttentionItem.fromJson(a.cast<String, dynamic>()))
          .toList(),
      running: (o['running'] is List ? o['running'] as List : const [])
          .whereType<Map>()
          .map((r) => RunningItem(r['sessionId'] as String? ?? '', r['engine'] as String? ?? '', parseTime(r['startedAt'])))
          .toList(),
      queued: o['queued'] is int ? o['queued'] as int : 0,
      sessions: (s['sessions'] is List ? s['sessions'] as List : const [])
          .whereType<Map>()
          .map((x) => SessionSummary.fromJson(x.cast<String, dynamic>()))
          .toList(),
      nextCursor: s['nextCursor'] as String?,
    );
  }

  @override
  Future<SessionDetail> loadSession(String sessionId, {String? before}) async {
    final r = await _t.call('GET', '/remote/app/sessions/${Uri.encodeComponent(sessionId)}',
        headers: _auth, query: {'limit': '40', 'before': ?before});
    final j = r.json;
    final s = (j['session'] as Map).cast<String, dynamic>();
    final rawMemberModels = s['memberModels'];
    final mm = <String, MemberModelOverride>{};
    if (rawMemberModels is Map) {
      for (final e in rawMemberModels.entries) {
        if (e.key is String && e.value is Map) {
          mm[e.key as String] = MemberModelOverride.fromJson((e.value as Map).cast<String, dynamic>());
        }
      }
    }
    return SessionDetail(
      summary: SessionSummary.fromJson(s),
      executionMode: s['executionMode'] as String? ?? '',
      effort: s['effort'] as String? ?? '',
      hasMore: j['hasMore'] == true,
      memberModels: mm,
      messagesTruncated: s['messagesTruncated'] == true,
      messages: (j['messages'] is List ? j['messages'] as List : const [])
          .whereType<Map>()
          .map((m) => ChatMessage.fromJson(m.cast<String, dynamic>()))
          .toList(),
    );
  }

  @override
  Future<RemoteMeta?> loadMeta() async {
    final r = await _t.call('GET', '/remote/app/meta', headers: _auth);
    return RemoteMeta.fromJson(r.json);
  }

  @override
  Future<RemoteWorkbench?> loadWorkbench() async {
    final r = await _t.raw('GET', '/remote/app/workbench', headers: _auth);
    if (r.status == 404) return RemoteWorkbench.unavailable;
    if (!r.ok) throw httpError(r);
    return RemoteWorkbench.fromJson(r.json);
  }

  @override
  Future<CommandReceipt> sendCommand(CommandRequest request) async {
    final r = await _t.call('POST', '/remote/app/commands', headers: _auth, body: request.toJson());
    return CommandReceipt.fromJson(commandBody(r));
  }

  @override
  Future<CommandReceipt> fetchReceipt(String commandId) async {
    final r = await _t.call('GET', '/remote/app/commands/${Uri.encodeComponent(commandId)}', headers: _auth);
    return CommandReceipt.fromJson(commandBody(r));
  }

  @override
  Future<ChangeBatch> waitChanges(int since, {int waitSeconds = 25}) async {
    final r = await _t.call('GET', '/remote/app/changes',
        headers: _auth,
        query: {'since': '$since', 'wait': '$waitSeconds'},
        timeout: Duration(seconds: waitSeconds + 10));
    return ChangeBatch.fromJson(r.json);
  }

  /// v2 令牌由电脑端吊销；手机这边只丢弃令牌。
  @override
  Future<void> signOut() async {}

  @override
  void close() => _t.client.close();
}

/// 启动探测：不带令牌请求 GET /remote/app/overview。局域网直连时必须传 fingerprint256 锁定证书。
Future<ProtocolMode> probeProtocol(Uri server, {String? fingerprint256, http.Client? httpClient}) async {
  final client = httpClient ?? createPinnedHttpClient(server, fingerprint256: fingerprint256);
  try {
    final r = await HttpTransport(client, server, timeout: const Duration(seconds: 10))
        .raw('GET', '/remote/app/overview');
    final mode = modeFromProbe(r.status, r.body);
    if (mode == null) throw RemoteException(errorCodeOf(r.body, r.status), status: r.status);
    return mode;
  } finally {
    if (httpClient == null) client.close();
  }
}
