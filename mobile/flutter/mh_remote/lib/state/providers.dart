// 状态层（Riverpod）。连接 → 工作区（首页数据与轮询）→ 单个任务详情 → 指令与回执。

import 'dart:async';
import 'dart:convert';
import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart' show ThemeMode;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;
import 'package:uuid/uuid.dart';

import '../core/models.dart';
import '../core/protocol.dart';
import '../core/remote_client.dart';
import '../core/v1_client.dart';
import '../core/v2_client.dart';
import 'storage.dart';

// ---------------- 依赖注入点（测试里覆盖） ----------------

final prefsStoreProvider = Provider<KeyValueStore>((ref) => PrefsStore());
final secureStoreProvider = Provider<KeyValueStore>((ref) => SecureStore());

/// 创建客户端的工厂。测试里换成 fake。
class RemoteGateway {
  const RemoteGateway();
  http.Client httpClient() => http.Client();
  Future<ProtocolMode> probe(Uri server, {String? fingerprint256}) =>
      probeProtocol(server, fingerprint256: fingerprint256, httpClient: null);
  Future<({RemoteClient client, String? token})> pair(
    Uri server,
    ProtocolMode mode,
    String code, {
    String? fingerprint256,
  }) async {
    if (mode == ProtocolMode.v1) {
      if (fingerprint256 != null) throw const RemoteException('requires_v2');
      return (client: await V1Client.pair(server, code), token: null);
    }
    final name = !kIsWeb && Platform.isIOS ? 'iPhone' : 'Android 手机';
    final r = await V2Client.pair(
      server,
      code,
      deviceName: name,
      platform: !kIsWeb && Platform.isIOS ? 'ios' : 'android',
      fingerprint256: fingerprint256,
    );
    return (client: r.client as RemoteClient, token: r.result.appToken);
  }

  RemoteClient restoreV2(Uri server, String token, {String? fingerprint256}) =>
      V2Client(server, token, fingerprint256: fingerprint256);
}

final gatewayProvider = Provider<RemoteGateway>((ref) => const RemoteGateway());

/// 调试构建允许 http://127.0.0.1 / 10.0.2.2；正式构建只允许 https。
final allowInsecureLocalProvider = Provider<bool>((ref) => kDebugMode);

/// 时钟，测试里可以固定。
final clockProvider = Provider<DateTime Function()>((ref) => DateTime.now);

/// 轮询与重连间隔。测试里缩短。
class PollTiming {
  const PollTiming({
    this.v1Interval = const Duration(milliseconds: 2500),
    this.receiptInterval = const Duration(seconds: 3),
    this.longPollWait = 25,
    this.retryBase = const Duration(seconds: 2),
  });
  final Duration v1Interval;
  final Duration receiptInterval;
  final int longPollWait;
  final Duration retryBase;
}

final pollTimingProvider = Provider<PollTiming>((ref) => const PollTiming());

// ---------------- 主题 ----------------

class ThemeController extends Notifier<ThemeMode> {
  @override
  ThemeMode build() {
    _load();
    return ThemeMode.system;
  }

  Future<void> _load() async {
    final v = await ref.read(prefsStoreProvider).read(StoreKeys.theme);
    if (!ref.mounted) return;
    state = switch (v) { 'light' => ThemeMode.light, 'dark' => ThemeMode.dark, _ => ThemeMode.system };
  }

  Future<void> set(ThemeMode mode) async {
    state = mode;
    await ref.read(prefsStoreProvider).write(StoreKeys.theme, mode.name);
  }
}

final themeModeProvider = NotifierProvider<ThemeController, ThemeMode>(ThemeController.new);

// ---------------- 连接 ----------------

enum ConnPhase { starting, needServer, needCode, connected }

class ConnState {
  const ConnState({
    required this.phase,
    this.server,
    this.mode,
    this.fingerprint256,
    this.client,
    this.notice,
    this.busy = false,
    this.error,
  });
  final ConnPhase phase;
  final Uri? server;
  final ProtocolMode? mode;

  /// 局域网直连扫码锁定的自签证书 SHA-256 指纹；云端中继为 null。
  final String? fingerprint256;
  final RemoteClient? client;

  /// 进入配对页时的提示（例如“配对已过期，请重新配对”）。
  final String? notice;
  final bool busy;
  final String? error;

  bool get isLanPinned => fingerprint256 != null && fingerprint256!.isNotEmpty;

  ConnState copyWith({
    ConnPhase? phase,
    Uri? server,
    ProtocolMode? mode,
    String? fingerprint256,
    RemoteClient? client,
    String? notice,
    bool? busy,
    String? error,
    bool clearError = false,
    bool clearClient = false,
    bool clearNotice = false,
    bool clearFingerprint = false,
  }) =>
      ConnState(
        phase: phase ?? this.phase,
        server: server ?? this.server,
        mode: mode ?? this.mode,
        fingerprint256: clearFingerprint ? null : (fingerprint256 ?? this.fingerprint256),
        client: clearClient ? null : (client ?? this.client),
        notice: clearNotice ? null : (notice ?? this.notice),
        busy: busy ?? this.busy,
        error: clearError ? null : (error ?? this.error),
      );
}

class ConnectionController extends Notifier<ConnState> {
  @override
  ConnState build() {
    Future.microtask(_restore);
    return const ConnState(phase: ConnPhase.starting);
  }

  KeyValueStore get _prefs => ref.read(prefsStoreProvider);
  KeyValueStore get _secure => ref.read(secureStoreProvider);
  RemoteGateway get _gw => ref.read(gatewayProvider);

  Future<Map<String, Map<String, dynamic>>> _readVault() async {
    final raw = await _secure.read(StoreKeys.appToken);
    if (raw == null || raw.isEmpty) return {};
    try {
      final j = jsonDecode(raw);
      if (j is Map) {
        if (j['byOrigin'] is Map) {
          final out = <String, Map<String, dynamic>>{};
          for (final e in (j['byOrigin'] as Map).entries) {
            if (e.key is String && e.value is Map) out[e.key as String] = (e.value as Map).cast<String, dynamic>();
          }
          return out;
        }
        // 兼容旧单条格式 {origin, token}
        if (j['origin'] is String && j['token'] is String) {
          return {
            j['origin'] as String: {'token': j['token'], if (j['fingerprint256'] is String) 'fingerprint256': j['fingerprint256']},
          };
        }
      }
    } on FormatException {
      // 忽略损坏存储
    }
    return {};
  }

  /// 令牌与证书指纹严格按 origin 隔离保存，换端点绝不复用其他来源的令牌或指纹。
  Future<void> _saveCredential(Uri server, String? token, {String? fingerprint256}) async {
    final vault = await _readVault();
    if (token == null) {
      vault.remove(server.origin);
    } else {
      vault[server.origin] = {
        'token': token,
        'fingerprint256': ?fingerprint256,
      };
    }
    if (vault.isEmpty) {
      await _secure.write(StoreKeys.appToken, null);
    } else {
      await _secure.write(StoreKeys.appToken, jsonEncode({'byOrigin': vault}));
    }
  }

  Future<({String token, String? fingerprint256})?> _credentialFor(Uri server) async {
    final vault = await _readVault();
    final entry = vault[server.origin];
    if (entry == null) return null;
    final tok = entry['token'];
    if (tok is! String || !isAppToken(tok)) return null;
    final fp = entry['fingerprint256'];
    if (fp != null && (fp is! String || !isValidFingerprint256(fp))) return null;
    return (token: tok, fingerprint256: fp as String?);
  }

  Future<void> _saveActiveFingerprint(Uri server, String? fp) =>
      _prefs.write(StoreKeys.fingerprint, fp == null ? null : jsonEncode({'origin': server.origin, 'fingerprint256': fp}));

  Future<String?> _activeFingerprintFor(Uri server) async {
    final raw = await _prefs.read(StoreKeys.fingerprint);
    if (raw == null || raw.isEmpty) return null;
    try {
      final j = jsonDecode(raw);
      if (j is Map && j['origin'] == server.origin && isValidFingerprint256(j['fingerprint256'] as String?)) {
        return j['fingerprint256'] as String;
      }
    } on FormatException {
      // 忽略损坏的指纹缓存
    }
    return null;
  }

  Future<void> _restore() async {
    final serverText = await _prefs.read(StoreKeys.server);
    final savedMode = ProtocolModeName.parse(await _prefs.read(StoreKeys.mode));
    if (!ref.mounted) return;
    if (serverText == null) {
      state = const ConnState(phase: ConnPhase.needServer);
      return;
    }
    Uri server;
    try {
      server = normalizeServerUrl(serverText, allowInsecureLocal: ref.read(allowInsecureLocalProvider));
    } on ServerUrlError {
      state = const ConnState(phase: ConnPhase.needServer);
      return;
    }
    final cred = await _credentialFor(server);
    final fp = cred?.fingerprint256 ?? await _activeFingerprintFor(server);
    if (!ref.mounted) return;
    // 启动时重新探测，服务器升级后自动切到 v2。探测失败（离线）沿用上次的模式；TLS 指纹不匹配提示重新扫码。
    var mode = savedMode;
    String? tlsNotice;
    try {
      mode = await _gw.probe(server, fingerprint256: fp);
    } on RemoteException catch (e) {
      if (e.tlsError && fp != null) {
        tlsNotice = commandErrors['tls_handshake'];
      }
      mode ??= ProtocolMode.v2;
    } on Object {
      mode ??= ProtocolMode.v2;
    }
    if (!ref.mounted) return;
    if (tlsNotice != null) {
      state = ConnState(phase: ConnPhase.needServer, server: server, notice: tlsNotice);
      return;
    }
    if (mode == ProtocolMode.v2 && cred != null) {
      state = ConnState(
        phase: ConnPhase.connected,
        server: server,
        mode: mode,
        fingerprint256: cred.fingerprint256,
        client: _gw.restoreV2(server, cred.token, fingerprint256: cred.fingerprint256),
      );
      return;
    }
    state = ConnState(
      phase: ConnPhase.needCode,
      server: server,
      mode: mode,
      fingerprint256: fp,
      notice: savedMode == ProtocolMode.v1 ? '兼容模式的登录只在本次打开期间有效，请重新输入配对码。' : null,
    );
  }

  /// 第一步：手动填写服务器地址并探测协议（云端中继，不使用局域网证书指纹）。
  Future<void> submitServer(String input) async {
    Uri server;
    try {
      server = normalizeServerUrl(input, allowInsecureLocal: ref.read(allowInsecureLocalProvider));
    } on ServerUrlError catch (e) {
      state = state.copyWith(error: e.message);
      return;
    }
    state = state.copyWith(busy: true, clearError: true, clearNotice: true);
    try {
      final mode = await _gw.probe(server);
      if (!ref.mounted) return;
      final previous = await _prefs.read(StoreKeys.server);
      if (previous != null && previous != server.toString()) {
        final prevUri = Uri.tryParse(previous);
        if (prevUri != null) await _saveCredential(prevUri, null);
        await _saveCredential(server, null);
      }
      await _saveActiveFingerprint(server, null);
      await _prefs.write(StoreKeys.server, server.toString());
      await _prefs.write(StoreKeys.mode, mode.id);
      state = ConnState(phase: ConnPhase.needCode, server: server, mode: mode);
    } on RemoteException catch (e) {
      state = state.copyWith(
        busy: false,
        error: e.tlsError
            ? 'TLS 证书校验未通过。如连接局域网直连，请使用“扫码配对”绑定证书指纹。'
            : e.network
                ? '连不上这个地址，请检查地址和网络。'
                : '这个地址不像彗心远控服务器（${e.status ?? e.code}）。',
      );
    } on Object {
      state = state.copyWith(busy: false, error: '连不上这个地址，请检查地址和网络。');
    }
  }

  /// 扫码或粘贴桌面端二维码 JSON：`{v:2, url, code, fingerprint256?}`。
  /// 在发送配对码前即绑定 HTTPS origin 与可选证书 SHA-256 指纹。
  Future<bool> submitQr(String raw) async {
    PairingQrPayload qr;
    try {
      qr = parsePairingQr(raw, allowInsecureLocal: ref.read(allowInsecureLocalProvider));
    } on PairingQrError catch (e) {
      state = state.copyWith(error: e.message);
      return false;
    }
    state = state.copyWith(
      busy: true,
      clearError: true,
      clearNotice: true,
      server: qr.url,
      fingerprint256: qr.fingerprint256,
      clearFingerprint: qr.fingerprint256 == null,
    );
    try {
      final mode = qr.fingerprint256 != null
          ? ProtocolMode.v2
          : await _gw.probe(qr.url);
      if (!ref.mounted) return false;
      final r = await _gw.pair(qr.url, mode, qr.code, fingerprint256: qr.fingerprint256);
      if (!ref.mounted) return false;
      await _saveCredential(qr.url, r.token, fingerprint256: qr.fingerprint256);
      await _saveActiveFingerprint(qr.url, qr.fingerprint256);
      await _prefs.write(StoreKeys.server, qr.url.toString());
      await _prefs.write(StoreKeys.mode, mode.id);
      state = ConnState(
        phase: ConnPhase.connected,
        server: qr.url,
        mode: mode,
        fingerprint256: qr.fingerprint256,
        client: r.client,
      );
      return true;
    } on RemoteException catch (e) {
      state = state.copyWith(
        busy: false,
        error: e.tlsError
            ? commandErrors['tls_handshake']
            : e.network
                ? (qr.isLanPinned ? '连不上该局域网地址，请确认手机与电脑在同一局域网且防火墙放行端口。' : '暂时连不上服务器，请检查网络后重试。')
                : (pairingErrors[e.code] ?? e.message),
      );
      return false;
    } on Object {
      state = state.copyWith(busy: false, error: '配对失败，请确认二维码未过期后重试。');
      return false;
    }
  }

  /// 已连接状态下直接扫码切换到另一台电脑或新证书：新配对成功后才替换并关闭旧连接，失败保留原连接。
  Future<String?> switchByQr(String raw) async {
    PairingQrPayload qr;
    try {
      qr = parsePairingQr(raw, allowInsecureLocal: ref.read(allowInsecureLocalProvider));
    } on PairingQrError catch (e) {
      return e.message;
    }
    final previousClient = state.client;
    try {
      final mode = qr.fingerprint256 != null ? ProtocolMode.v2 : await _gw.probe(qr.url);
      if (!ref.mounted) return null;
      final r = await _gw.pair(qr.url, mode, qr.code, fingerprint256: qr.fingerprint256);
      if (!ref.mounted) {
        r.client.close();
        return null;
      }
      await _saveCredential(qr.url, r.token, fingerprint256: qr.fingerprint256);
      await _saveActiveFingerprint(qr.url, qr.fingerprint256);
      await _prefs.write(StoreKeys.server, qr.url.toString());
      await _prefs.write(StoreKeys.mode, mode.id);
      previousClient?.close();
      state = ConnState(
        phase: ConnPhase.connected,
        server: qr.url,
        mode: mode,
        fingerprint256: qr.fingerprint256,
        client: r.client,
      );
      return null;
    } on RemoteException catch (e) {
      return e.tlsError
          ? commandErrors['tls_handshake']
          : e.network
              ? (qr.isLanPinned ? '连不上该局域网地址，请确认手机与电脑在同一局域网且防火墙放行端口。' : '暂时连不上服务器，请检查网络后重试。')
              : (pairingErrors[e.code] ?? e.message);
    } on Object {
      return '配对失败，请确认二维码未过期后重试。';
    }
  }

  void editServer() => state = ConnState(phase: ConnPhase.needServer, server: state.server);

  /// 第二步：配对码换凭据。
  Future<bool> submitCode(String code) async {
    final server = state.server, mode = state.mode, fp = state.fingerprint256;
    if (server == null || mode == null) return false;
    if (!isValidPairingCode(code)) {
      state = state.copyWith(error: pairingErrors['invalid_pairing_code']);
      return false;
    }
    state = state.copyWith(busy: true, clearError: true);
    try {
      final r = await _gw.pair(server, mode, code, fingerprint256: fp);
      if (!ref.mounted) return false;
      await _saveCredential(server, r.token, fingerprint256: fp);
      await _saveActiveFingerprint(server, fp);
      await _prefs.write(StoreKeys.mode, mode.id);
      state = ConnState(phase: ConnPhase.connected, server: server, mode: mode, fingerprint256: fp, client: r.client);
      return true;
    } on RemoteException catch (e) {
      state = state.copyWith(
        busy: false,
        error: e.tlsError
            ? commandErrors['tls_handshake']
            : e.network
                ? '暂时连不上服务器，请检查网络后重试。'
                : (pairingErrors[e.code] ?? e.message),
      );
      return false;
    }
  }

  /// 服务器返回 401：v1 Cookie 过期或 v2 令牌被吊销。
  Future<void> authLost() async {
    final s = state;
    if (s.phase != ConnPhase.connected) return;
    s.client?.close();
    state = ConnState(
      phase: ConnPhase.needCode,
      server: s.server,
      mode: s.mode,
      fingerprint256: s.fingerprint256,
      notice: s.mode == ProtocolMode.v2 ? '这台手机已在电脑端被移除，请重新配对。' : '登录已过期（兼容模式 8 小时有效），请重新配对。',
    );
    if (s.mode == ProtocolMode.v2 && s.server != null) await _saveCredential(s.server!, null);
  }

  /// 取消配对：v1 退出会话；v2 丢弃当前端点本机令牌。保留服务器地址。
  Future<void> unpair() async {
    final s = state;
    try {
      await s.client?.signOut();
    } on Object {
      // 离线时也允许本机取消配对。
    }
    s.client?.close();
    state = ConnState(phase: s.isLanPinned ? ConnPhase.needServer : ConnPhase.needCode, server: s.server, mode: s.mode);
    if (s.server != null) {
      await _saveCredential(s.server!, null);
      await _saveActiveFingerprint(s.server!, null);
    }
  }

  /// 设置页“重新检测”：重新探测协议，模式变化时要求重新配对。
  Future<ProtocolMode?> redetect() async {
    final s = state;
    if (s.server == null) return null;
    try {
      final mode = await _gw.probe(s.server!, fingerprint256: s.fingerprint256);
      if (mode != s.mode) {
        await _prefs.write(StoreKeys.mode, mode.id);
        s.client?.close();
        await _saveCredential(s.server!, null);
        state = ConnState(
          phase: ConnPhase.needCode,
          server: s.server,
          mode: mode,
          fingerprint256: s.fingerprint256,
          notice: mode == ProtocolMode.v2 ? '服务器已支持 v2，请重新配对以使用完整功能。' : '服务器只支持兼容模式（v1），请重新配对。',
        );
      }
      return mode;
    } on Object {
      return null;
    }
  }

  void clearError() => state = state.copyWith(clearError: true);
}

final connectionProvider = NotifierProvider<ConnectionController, ConnState>(ConnectionController.new);

RemoteClient? _client(Ref ref) => ref.watch(connectionProvider.select((s) => s.client));

// ---------------- 工作区（首页） ----------------

class WorkspaceState {
  const WorkspaceState({this.data, this.loading = true, this.error, this.freshUntil, this.networkError = false});
  final WorkspaceData? data;
  final bool loading;
  final String? error;

  /// v1：本机时间下快照新鲜的截止点。
  final DateTime? freshUntil;

  /// 最近一次刷新失败（网络层）。v1 视为不新鲜；v2 视为离线。
  final bool networkError;

  WorkspaceState copyWith({WorkspaceData? data, bool? loading, String? error, bool clearError = false, DateTime? freshUntil, bool? networkError}) =>
      WorkspaceState(
        data: data ?? this.data,
        loading: loading ?? this.loading,
        error: clearError ? null : (error ?? this.error),
        freshUntil: freshUntil ?? this.freshUntil,
        networkError: networkError ?? this.networkError,
      );
}

/// 能否写操作：电脑在线 + 最近一次刷新成功 + （v1）快照仍新鲜。
bool workspaceWritable(WorkspaceState s, DateTime now) {
  final d = s.data;
  if (d == null || s.networkError || !d.device.online) return false;
  if (d.mode == ProtocolMode.v1) return s.freshUntil != null && now.isBefore(s.freshUntil!);
  return true;
}

class SessionEvent {
  const SessionEvent(this.kind, this.id);
  final String kind;
  final String id;
}

class WorkspaceController extends Notifier<WorkspaceState> {
  Timer? _timer;
  Timer? _staleTimer;
  bool _refreshing = false;
  bool _refreshAgain = false;
  bool _foreground = true;
  int _generation = 0;
  final _events = StreamController<SessionEvent>.broadcast();
  Stream<SessionEvent> get events => _events.stream;
  void _emit(SessionEvent e) {
    if (!_events.isClosed) _events.add(e);
  }

  bool _alive(int gen) => gen == _generation && ref.mounted;

  @override
  WorkspaceState build() {
    final client = _client(ref);
    _generation++;
    ref.onDispose(() {
      _timer?.cancel();
      _staleTimer?.cancel();
      _generation++;
      _events.close();
    });
    if (client == null) return const WorkspaceState(loading: false);
    Future.microtask(() => _start(client, _generation));
    return const WorkspaceState();
  }

  void setForeground(bool value) {
    if (_foreground == value) return;
    _foreground = value;
    final client = ref.read(connectionProvider).client;
    if (client == null) return;
    if (value) {
      refresh();
      if (client.mode == ProtocolMode.v1) _scheduleV1(client, _generation);
    } else {
      _timer?.cancel();
    }
  }

  Future<void> _start(RemoteClient client, int gen) async {
    if (client.mode == ProtocolMode.v1) {
      await refresh();
      if (_alive(gen)) _scheduleV1(client, gen);
      return;
    }
    // v2：先拿游标再读首页，读首页期间发生的变更会在第一轮长轮询里收到，不会漏掉。
    int? cursor;
    try {
      cursor = (await client.waitChanges(0, waitSeconds: 0)).cursor;
    } on RemoteException catch (e) {
      if (e.authLost && _alive(gen)) {
        await ref.read(connectionProvider.notifier).authLost();
        return;
      }
    }
    if (!_alive(gen)) return;
    await refresh();
    if (_alive(gen)) unawaited(_longPoll(client, gen, cursor));
  }

  void _scheduleV1(RemoteClient client, int gen) {
    _timer?.cancel();
    _timer = Timer.periodic(ref.read(pollTimingProvider).v1Interval, (_) {
      if (gen != _generation || !_foreground) return;
      refresh();
    });
  }

  Future<void> _longPoll(RemoteClient client, int gen, int? startCursor) async {
    final timing = ref.read(pollTimingProvider);
    int? cursor = startCursor;
    var failures = 0;
    while (_alive(gen)) {
      if (!_foreground) {
        await Future<void>.delayed(const Duration(seconds: 1));
        continue;
      }
      try {
        final first = cursor == null;
        final batch = await client.waitChanges(cursor ?? 0, waitSeconds: first ? 0 : timing.longPollWait);
        if (!_alive(gen)) return;
        failures = 0;
        cursor = batch.cursor;
        if (first) {
          // 起始游标没拿到（网络失败）：现在拿到了，再全量刷新一次补上中间的变化。
          await refresh();
          _emit(const SessionEvent('reset', ''));
          continue;
        }
        if (batch.reset) {
          await refresh();
          _emit(const SessionEvent('reset', ''));
          continue;
        }
        var reloadIndex = false;
        for (final c in batch.changes) {
          if (c.kind == 'index' || c.kind == 'device' || c.kind == 'meta') reloadIndex = true;
          _emit(SessionEvent(c.kind, c.id));
        }
        if (reloadIndex || state.networkError) await refresh();
      } on RemoteException catch (e) {
        if (!_alive(gen)) return;
        if (e.authLost) {
          await ref.read(connectionProvider.notifier).authLost();
          return;
        }
        failures++;
        if (e.network) state = state.copyWith(networkError: true);
        final wait = timing.retryBase * (1 << (failures.clamp(1, 4) - 1));
        await Future<void>.delayed(wait);
      } on Object {
        failures++;
        await Future<void>.delayed(timing.retryBase * 2);
      }
    }
  }

  /// 读首页。已有读取在进行时不丢弃这次请求：记下来，等当前读取结束后再读一次，
  /// 因为进行中的那次可能早于触发它的变更。
  Future<void> refresh() async {
    final client = ref.read(connectionProvider).client;
    if (client == null) return;
    if (_refreshing) {
      _refreshAgain = true;
      return;
    }
    _refreshing = true;
    final gen = _generation;
    try {
      do {
        _refreshAgain = false;
        await _load(client, gen);
      } while (_refreshAgain && _alive(gen));
    } finally {
      _refreshing = false;
    }
  }

  Future<void> _load(RemoteClient client, int gen) async {
    try {
      final data = await client.loadWorkspace();
      if (gen != _generation || !ref.mounted) return;
      DateTime? freshUntil;
      if (data.mode == ProtocolMode.v1) {
        freshUntil = ref.read(clockProvider)().add(data.freshFor ?? Duration.zero);
        _staleTimer?.cancel();
        final left = data.freshFor ?? Duration.zero;
        if (left > Duration.zero) {
          // 快照过期那一刻重新渲染，按钮随之变为只读。
          _staleTimer = Timer(left, () {
            if (ref.mounted && gen == _generation) state = state.copyWith();
          });
        }
      }
      state = WorkspaceState(data: data, loading: false, freshUntil: freshUntil);
      if (data.mode == ProtocolMode.v1) _emit(const SessionEvent('snapshot', ''));
    } on RemoteException catch (e) {
      if (gen != _generation || !ref.mounted) return;
      if (e.authLost) {
        await ref.read(connectionProvider.notifier).authLost();
        return;
      }
      state = state.copyWith(loading: false, error: e.message, networkError: true);
    } on Object {
      // 响应格式异常：按读取失败处理，不让异常逃逸到界面。
      if (!_alive(gen)) return;
      state = state.copyWith(loading: false, error: '服务器返回的数据无法识别。', networkError: true);
    }
  }
}

final workspaceProvider = NotifierProvider<WorkspaceController, WorkspaceState>(WorkspaceController.new);

final writableProvider = Provider<bool>((ref) {
  final s = ref.watch(workspaceProvider);
  return workspaceWritable(s, ref.watch(clockProvider)());
});

// ---------------- 任务详情 ----------------

class SessionState {
  const SessionState({this.detail, this.loading = true, this.loadingOlder = false, this.error});
  final SessionDetail? detail;
  final bool loading;
  final bool loadingOlder;
  final String? error;
  SessionState copyWith({SessionDetail? detail, bool? loading, bool? loadingOlder, String? error, bool clearError = false}) =>
      SessionState(
        detail: detail ?? this.detail,
        loading: loading ?? this.loading,
        loadingOlder: loadingOlder ?? this.loadingOlder,
        error: clearError ? null : (error ?? this.error),
      );
}

/// 把新取到的最新一页与已加载的消息合并（以 id 对齐）。
/// 有重叠：保留重叠点之前的已加载消息，hasMore 沿用已加载部分的值。
/// 没有重叠（中间隔了超过一页的新消息）：只保留最新一页，hasMore 取最新一页的值，
/// 这样中间缺的那段仍能通过“加载更早”取回。
({List<ChatMessage> messages, bool hasMore}) mergeLatest(
  List<ChatMessage> loaded,
  bool loadedHasMore,
  List<ChatMessage> latest,
  bool latestHasMore,
) {
  if (latest.isEmpty) return (messages: loaded, hasMore: loadedHasMore);
  final idx = loaded.indexWhere((m) => m.id == latest.first.id);
  if (idx < 0) return (messages: latest, hasMore: latestHasMore);
  return (messages: [...loaded.sublist(0, idx), ...latest], hasMore: loadedHasMore);
}

class SessionController extends Notifier<SessionState> {
  SessionController(this.sessionId);
  final String sessionId;
  StreamSubscription<SessionEvent>? _sub;
  int _seq = 0; // 只采纳最新一次 reload 的结果，较慢的旧响应直接丢弃。

  @override
  SessionState build() {
    final client = _client(ref);
    ref.onDispose(() => _sub?.cancel());
    if (client == null) return const SessionState(loading: false);
    _sub = ref.read(workspaceProvider.notifier).events.listen((e) {
      if ((e.kind == 'session' && e.id == sessionId) || e.kind == 'reset' || e.kind == 'snapshot') reload();
    });
    if (client.mode == ProtocolMode.v1) {
      final d = ref.read(workspaceProvider).data?.v1Sessions[sessionId];
      if (d != null) return SessionState(detail: d, loading: false);
    }
    Future.microtask(reload);
    return const SessionState();
  }

  Future<void> reload() async {
    final client = ref.read(connectionProvider).client;
    if (client == null) return;
    if (client.mode == ProtocolMode.v1) {
      final d = ref.read(workspaceProvider).data?.v1Sessions[sessionId];
      if (d != null) {
        state = SessionState(detail: d, loading: false);
        return;
      }
    }
    final seq = ++_seq;
    try {
      final latest = await client.loadSession(sessionId);
      if (!ref.mounted || seq != _seq) return;
      final current = state.detail;
      if (current == null) {
        state = SessionState(detail: latest, loading: false, loadingOlder: state.loadingOlder);
        return;
      }
      final m = mergeLatest(current.messages, current.hasMore, latest.messages, latest.hasMore);
      state = SessionState(detail: latest.copyWith(messages: m.messages, hasMore: m.hasMore), loading: false, loadingOlder: state.loadingOlder);
    } on RemoteException catch (e) {
      if (!ref.mounted || seq != _seq) return;
      if (e.authLost) {
        await ref.read(connectionProvider.notifier).authLost();
        return;
      }
      state = state.copyWith(loading: false, error: e.status == 404 ? '这个任务已不再共享，或电脑上已删除。' : e.message);
    }
  }

  Future<void> loadOlder() async {
    final client = ref.read(connectionProvider).client;
    final d = state.detail;
    if (client == null || d == null || !d.hasMore || state.loadingOlder || d.messages.isEmpty) return;
    state = state.copyWith(loadingOlder: true);
    try {
      final anchor = d.messages.first.id;
      final page = await client.loadSession(sessionId, before: anchor);
      if (!ref.mounted) return;
      // 等待期间 reload 可能换掉了列表：拼到当前状态上，而且只在锚点仍是第一条时才拼。
      final now = state.detail ?? d;
      if (now.messages.isEmpty || now.messages.first.id != anchor) {
        state = state.copyWith(loadingOlder: false);
        return;
      }
      final known = now.messages.map((m) => m.id).toSet();
      final older = page.messages.where((m) => !known.contains(m.id)).toList();
      state = SessionState(detail: now.copyWith(messages: [...older, ...now.messages], hasMore: page.hasMore), loading: false);
    } on RemoteException catch (e) {
      if (!ref.mounted) return;
      state = state.copyWith(loadingOlder: false, error: e.message);
    }
  }
}

final sessionProvider =
    NotifierProvider.autoDispose.family<SessionController, SessionState, String>(SessionController.new);

// ---------------- 指令与回执 ----------------

class CommandState {
  const CommandState({this.receipts = const [], this.submitting = const {}, this.notice});
  final List<CommandReceipt> receipts; // 新的在后
  final Set<String> submitting; // 正在提交或等待回执的界面按键
  final String? notice;
}

/// 发送结果，供界面决定是否清空输入框、是否跳转。
class SendOutcome {
  const SendOutcome({this.receipt, this.error, this.unknown = false});
  final CommandReceipt? receipt;
  final String? error;

  /// 网络失败：服务器可能收到也可能没收到。界面提示“结果未知，请核对后再操作”。
  final bool unknown;
  bool get accepted => receipt != null && !unknown;
}

const unknownResultMessage = '结果未知，请核对后再操作';

class CommandController extends Notifier<CommandState> {
  final _keys = <String, String>{}; // receipt id → submitting key
  Timer? _poll;
  StreamSubscription<SessionEvent>? _sub;

  @override
  CommandState build() {
    _client(ref);
    ref.onDispose(() {
      _poll?.cancel();
      _sub?.cancel();
    });
    _sub = ref.read(workspaceProvider.notifier).events.listen((e) {
      if (e.kind == 'command' || e.kind == 'snapshot') refreshReceipts();
    });
    _keys.clear();
    return const CommandState();
  }

  String newRequestId() => const Uuid().v4();

  /// 只发一次。key 用来防止同一个按钮在回执未结束前被再次触发。
  /// 任何“服务器可能已经收下”的失败（网络、网关 5xx、响应格式异常）都记为结果未知，绝不重发。
  Future<SendOutcome> submit(String key, CommandRequest request) async {
    final client = ref.read(connectionProvider).client;
    if (client == null) return const SendOutcome(error: '未连接');
    if (state.submitting.contains(key)) return const SendOutcome(error: '上一个操作还在处理');
    // 与网页 command() 里的 enabled() 一样：界面之外再检查一次能否写。
    if (!ref.read(writableProvider)) return const SendOutcome(error: '电脑离线或数据未更新，现在不能操作。');
    _setSubmitting(key, true);
    CommandReceipt receipt;
    try {
      receipt = await client.sendCommand(request);
    } on RemoteException catch (e) {
      _setSubmitting(key, false);
      if (e.ambiguous) return _unknown(request);
      if (e.authLost) {
        await ref.read(connectionProvider.notifier).authLost();
        return SendOutcome(error: e.message);
      }
      if (ref.mounted) state = CommandState(receipts: state.receipts, submitting: state.submitting, notice: e.message);
      return SendOutcome(error: e.message);
    } on Object {
      // 2xx 但响应体不是预期的 JSON（代理页面、空响应）等：服务器可能已经接受。
      _setSubmitting(key, false);
      return _unknown(request);
    }
    if (!ref.mounted) return SendOutcome(receipt: receipt);
    _upsert(receipt);
    if (receipt.status.inFlight) {
      _keys[receipt.id] = key;
      _ensurePolling();
    } else {
      _setSubmitting(key, false);
    }
    return SendOutcome(receipt: receipt);
  }

  SendOutcome _unknown(CommandRequest request) {
    final local = CommandReceipt(
      id: 'local:${request.clientRequestId}',
      clientRequestId: request.clientRequestId,
      type: request.type,
      status: ReceiptStatus.unknown,
      sessionId: request.sessionId,
      createdAt: DateTime.now(),
      localOnly: true,
    );
    if (ref.mounted) _upsert(local, notice: unknownResultMessage);
    return SendOutcome(receipt: local, unknown: true, error: unknownResultMessage);
  }

  void _setSubmitting(String key, bool on) {
    if (!ref.mounted) return;
    final next = {...state.submitting};
    on ? next.add(key) : next.remove(key);
    state = CommandState(receipts: state.receipts, submitting: next, notice: state.notice);
  }

  void _upsert(CommandReceipt r, {String? notice}) {
    if (!ref.mounted) return;
    final list = [...state.receipts];
    final i = list.indexWhere((x) => x.id == r.id);
    if (i >= 0) {
      list[i] = list[i].advancedTo(r);
    } else {
      list.add(r);
    }
    // 超出上限时只丢最早的已结束回执；进行中的回执和它锁住的按键永远保留。
    while (list.length > 30) {
      final drop = list.indexWhere((x) => x.status.terminal);
      if (drop < 0) break;
      list.removeAt(drop);
    }
    state = CommandState(receipts: list, submitting: state.submitting, notice: notice ?? state.notice);
  }

  void _ensurePolling() {
    if (_poll != null) return;
    _poll = Timer.periodic(ref.read(pollTimingProvider).receiptInterval, (_) => refreshReceipts());
  }

  Future<void> refreshReceipts() async {
    final client = ref.read(connectionProvider).client;
    if (client == null || !ref.mounted) return;
    final inflight = state.receipts.where((r) => r.status.inFlight && !r.localOnly).toList();
    if (inflight.isEmpty) {
      _poll?.cancel();
      _poll = null;
      return;
    }
    for (final r in inflight) {
      try {
        final next = await client.fetchReceipt(r.id);
        if (!ref.mounted) return;
        _upsert(next);
      } on RemoteException catch (e) {
        if (!ref.mounted) return;
        if (e.status == 404) _upsert(r.withStatus(ReceiptStatus.unknown));
      } on Object {
        // 响应格式异常：保持原状态，下次再查（查询是只读的，可以重复）。
        if (!ref.mounted) return;
      }
      final current = state.receipts.where((x) => x.id == r.id).firstOrNull;
      if (current == null || current.status.terminal) {
        final key = _keys.remove(r.id);
        if (key != null) _setSubmitting(key, false);
        if (current != null && current.type != 'createSession') ref.read(workspaceProvider.notifier).refresh();
      }
    }
  }

  void dismiss(String receiptId) {
    final key = _keys.remove(receiptId);
    if (key != null) _setSubmitting(key, false);
    state = CommandState(
        receipts: state.receipts.where((r) => r.id != receiptId).toList(), submitting: state.submitting);
  }

  void clearNotice() => state = CommandState(receipts: state.receipts, submitting: state.submitting);
}

final commandProvider = NotifierProvider<CommandController, CommandState>(CommandController.new);
