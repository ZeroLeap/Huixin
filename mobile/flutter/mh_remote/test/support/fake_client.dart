// 测试专用：内存里的 RemoteClient、网关与存储。不进入产品代码。

import 'dart:async';
import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:mh_remote/core/models.dart';
import 'package:mh_remote/core/protocol.dart';
import 'package:mh_remote/core/qr_scanner.dart';
import 'package:mh_remote/core/remote_client.dart';
import 'package:mh_remote/state/providers.dart';
import 'package:mh_remote/state/storage.dart';

import 'fixtures.dart';

class FakeQrScanner extends QrScanner {
  const FakeQrScanner({this.result, this.error, this.isSupported = true});
  final String? result;
  final QrScanException? error;
  final bool isSupported;
  @override
  bool get supported => isSupported;
  @override
  Future<String?> scan() async {
    if (error != null) throw error!;
    return result;
  }
}

class MemoryStore implements KeyValueStore {
  MemoryStore([Map<String, String>? initial]) : values = {...?initial};
  final Map<String, String> values;
  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String? value) async => value == null ? values.remove(key) : values[key] = value;
}

class FakeClient extends RemoteClient {
  FakeClient({
    this.mode = ProtocolMode.v2,
    WorkspaceData? workspace,
    Map<String, SessionDetail>? sessions,
    this.meta,
    this.workbench,
    this.onCommand,
  })  : workspace = workspace ?? fixtureWorkspace(mode),
        sessions = sessions ?? fixtureSessions();

  @override
  final ProtocolMode mode;
  @override
  Uri get server => Uri.parse('https://remote.example.com');

  WorkspaceData workspace;
  Map<String, SessionDetail> sessions;
  RemoteMeta? meta;
  RemoteWorkbench? workbench;

  /// 自定义指令处理；默认返回 queued 回执。
  Future<CommandReceipt> Function(CommandRequest)? onCommand;
  final sent = <CommandRequest>[];
  final receipts = <String, CommandReceipt>{};
  int loadWorkspaceCalls = 0;
  final _never = Completer<ChangeBatch>();

  @override
  Future<WorkspaceData> loadWorkspace() async {
    loadWorkspaceCalls++;
    return workspace;
  }

  @override
  Future<SessionDetail> loadSession(String sessionId, {String? before}) async {
    final d = sessions[sessionId];
    if (d == null) throw const RemoteException('not_found', status: 404);
    if (before == null) return d;
    return d.copyWith(messages: const [], hasMore: false);
  }

  @override
  Future<RemoteMeta?> loadMeta() async => mode == ProtocolMode.v2 ? (meta ?? fixtureMeta) : null;

  @override
  Future<RemoteWorkbench?> loadWorkbench() async => mode == ProtocolMode.v2 ? (workbench ?? fixtureWorkbench) : null;

  @override
  Future<CommandReceipt> sendCommand(CommandRequest request) async {
    sent.add(request);
    if (onCommand != null) return onCommand!(request);
    final r = CommandReceipt(
      id: 'cmd_${sent.length}',
      clientRequestId: request.clientRequestId,
      type: request.type,
      status: ReceiptStatus.queued,
      sessionId: request.sessionId,
      createdAt: fixtureNow,
    );
    receipts[r.id] = r;
    return r;
  }

  @override
  Future<CommandReceipt> fetchReceipt(String commandId) async {
    final r = receipts[commandId];
    if (r == null) throw const RemoteException('not_found', status: 404);
    return r;
  }

  @override
  Future<ChangeBatch> waitChanges(int since, {int waitSeconds = 25}) {
    if (since == 0) return Future.value(const ChangeBatch(cursor: 1, changes: [], reset: false));
    return _never.future;
  }

  @override
  Future<void> signOut() async {}

  @override
  void close() {}
}

class FakeGateway extends RemoteGateway {
  FakeGateway(this.client, {this.probeResult, this.pairError});
  final FakeClient client;
  final ProtocolMode? probeResult;
  final RemoteException? pairError;
  final pairedCodes = <String>[];
  final pairedFingerprints = <String?>[];
  final probedFingerprints = <String?>[];
  final restoredFingerprints = <String?>[];

  @override
  Future<ProtocolMode> probe(Uri server, {String? fingerprint256}) async {
    probedFingerprints.add(fingerprint256);
    return probeResult ?? client.mode;
  }

  @override
  Future<({RemoteClient client, String? token})> pair(
    Uri server,
    ProtocolMode mode,
    String code, {
    String? fingerprint256,
  }) async {
    pairedCodes.add(code);
    pairedFingerprints.add(fingerprint256);
    if (pairError != null) throw pairError!;
    return (client: client as RemoteClient, token: mode == ProtocolMode.v2 ? 'mha_${'A' * 43}' : null);
  }

  @override
  RemoteClient restoreV2(Uri server, String token, {String? fingerprint256}) {
    restoredFingerprints.add(fingerprint256);
    return client;
  }
}

/// 存储里的令牌记录（与签发它的服务器 origin 绑定）。
String storedToken(String origin) => jsonEncode({'origin': origin, 'token': 'mha_${'A' * 43}'});

/// 已连接状态的覆盖项：存储里已有服务器与令牌，启动后直接进入首页。
List<Override> connectedOverrides(FakeClient client, {bool connected = true, DateTime? now}) {
  final prefs = MemoryStore({
    if (connected) StoreKeys.server: 'https://remote.example.com',
    if (connected) StoreKeys.mode: client.mode.id,
  });
  final secure = MemoryStore({if (connected && client.mode == ProtocolMode.v2) StoreKeys.appToken: storedToken('https://remote.example.com')});
  return [
    prefsStoreProvider.overrideWithValue(prefs),
    secureStoreProvider.overrideWithValue(secure),
    gatewayProvider.overrideWithValue(FakeGateway(client)),
    clockProvider.overrideWithValue(() => now ?? fixtureNow),
    allowInsecureLocalProvider.overrideWithValue(false),
  ];
}

ProviderContainer containerFor(FakeClient client, {bool connected = true}) =>
    ProviderContainer(overrides: connectedOverrides(client, connected: connected));
