// 与服务器协议有关的纯逻辑：探测、配对码、地址校验、新鲜度、表单子集、回执状态。
// 这些规则照抄 remote/web/app.js 与 remote/lib/protocol.cjs，单元测试见 test/protocol_test.dart。

import 'dart:convert';

import 'models.dart';

// ---------------- 协议探测 ----------------

/// GET /remote/app/overview（不带令牌）的结果 → 协议版本。
///
/// 404：旧服务器没有这个路由 → v1。
/// 401 且 error 是对象（`{error:{code}}`）或 200：v2。
/// 401 且 error 是字符串（`{error:"unauthorized"}`）：v1 服务器对一切未登录的 /remote/* 请求先回 401，
/// 走不到 404，所以这种情况也判为 v1（后端需求 §8 只写了 404，这里按 v1 实际行为补上）。
ProtocolMode? modeFromProbe(int status, Object? body) {
  if (status == 404) return ProtocolMode.v1;
  if (status == 200) return ProtocolMode.v2;
  if (status == 401) {
    final error = body is Map ? body['error'] : null;
    if (error is Map) return ProtocolMode.v2;
    return ProtocolMode.v1;
  }
  return null;
}

// ---------------- 配对码 ----------------

const pairingAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const pairingLength = 10;

/// 输入或粘贴的文字 → 配对码字符。去掉空格、连字符等分隔符，自动大写，
/// 只保留配对码字母表里的字符（不含 I、O、0、1），最多 10 位。
String normalizePairingInput(String raw) {
  final out = StringBuffer();
  for (final ch in raw.toUpperCase().split('')) {
    if (pairingAlphabet.contains(ch)) out.write(ch);
    if (out.length >= pairingLength) break;
  }
  return out.toString();
}

bool isValidPairingCode(String code) =>
    RegExp(r'^[A-HJ-NP-Z2-9]{10}$').hasMatch(code);

final _fp256Pattern = RegExp(r'^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$');

/// 校验证书 SHA-256 指纹（大写十六进制，冒号分隔 32 字节），与 remote/CONTRACT.md 一致。
bool isValidFingerprint256(String? value) =>
    value != null && _fp256Pattern.hasMatch(value);

String shortFingerprint(String fp) =>
    fp.length < 24 ? fp : '${fp.substring(0, 17)} … ${fp.substring(fp.length - 17)}';

/// 判断是否为 RFC1918 私网 IPv4 地址（10.x / 172.16-31.x / 192.168.x）。
bool isPrivateLanHost(String host) {
  final m = RegExp(r'^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$').firstMatch(host);
  if (m == null) return false;
  final a = int.parse(m.group(1)!), b = int.parse(m.group(2)!), c = int.parse(m.group(3)!), d = int.parse(m.group(4)!);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168);
}

class PairingQrPayload {
  const PairingQrPayload({required this.v, required this.url, required this.code, this.fingerprint256});
  final int v;
  final Uri url;
  final String code;
  final String? fingerprint256;
  bool get isLanPinned => fingerprint256 != null;
}

class PairingQrError implements Exception {
  const PairingQrError(this.message);
  final String message;
  @override
  String toString() => message;
}

/// 解析桌面端生成的配对二维码 JSON：`{v:2, url, code, fingerprint256?}`。
/// 严格校验版本、HTTPS origin、10 位配对码和可选证书 SHA-256 指纹。
PairingQrPayload parsePairingQr(String raw, {required bool allowInsecureLocal}) {
  final trimmed = raw.trim();
  if (trimmed.isEmpty) throw const PairingQrError('二维码内容为空');
  Object? decoded;
  try {
    decoded = jsonDecode(trimmed);
  } on FormatException {
    throw const PairingQrError('不是有效的彗心配对二维码');
  }
  if (decoded is! Map) throw const PairingQrError('不是有效的彗心配对二维码');
  if (decoded['v'] != 2) throw const PairingQrError('不支持的配对二维码版本，请更新桌面端或手机端');
  final rawUrl = decoded['url'];
  if (rawUrl is! String || rawUrl.trim().isEmpty) throw const PairingQrError('二维码缺少服务器地址');
  Uri server;
  try {
    server = normalizeServerUrl(rawUrl, allowInsecureLocal: allowInsecureLocal);
  } on ServerUrlError catch (e) {
    throw PairingQrError(e.message);
  }
  final rawCode = decoded['code'];
  final code = rawCode is String ? rawCode.trim().toUpperCase() : '';
  if (!isValidPairingCode(code)) throw const PairingQrError('二维码里的配对码格式无效');
  String? fp;
  if (decoded.containsKey('fingerprint256') && decoded['fingerprint256'] != null) {
    final v = decoded['fingerprint256'];
    if (v is! String || !isValidFingerprint256(v)) {
      throw const PairingQrError('二维码里的证书指纹格式无效，拒绝连接');
    }
    if (server.scheme != 'https') {
      throw const PairingQrError('带证书指纹的局域网直连必须使用 https:// 地址');
    }
    fp = v;
  }
  return PairingQrPayload(v: 2, url: server, code: code, fingerprint256: fp);
}

// ---------------- 服务器地址 ----------------

class ServerUrlError implements Exception {
  const ServerUrlError(this.message);
  final String message;
  @override
  String toString() => message;
}

const _debugLoopbackHosts = {'127.0.0.1', '10.0.2.2', 'localhost'};

/// 规范化服务器地址，只返回 origin（协议 + 主机 + 端口）。
/// 正式构建只允许 https；调试构建（allowInsecureLocal）额外允许 http://127.0.0.1、localhost、10.0.2.2。
Uri normalizeServerUrl(String input, {required bool allowInsecureLocal}) {
  var text = input.trim();
  if (text.isEmpty) throw const ServerUrlError('请填写服务器地址');
  if (!text.contains('://')) text = 'https://$text';
  final uri = Uri.tryParse(text);
  if (uri == null || uri.host.isEmpty) throw const ServerUrlError('地址格式不正确');
  if (uri.userInfo.isNotEmpty) throw const ServerUrlError('地址里不能包含用户名或密码');
  if (uri.scheme == 'https') {
    return Uri(scheme: 'https', host: uri.host, port: uri.hasPort ? uri.port : null);
  }
  if (uri.scheme == 'http' && allowInsecureLocal && _debugLoopbackHosts.contains(uri.host)) {
    return Uri(scheme: 'http', host: uri.host, port: uri.hasPort ? uri.port : null);
  }
  throw const ServerUrlError('只支持 https:// 地址');
}

/// 服务器 Origin 头的值，与服务器端 MH_REMOTE_PUBLIC_ORIGIN 的写法一致（默认端口省略）。
String originOf(Uri server) => server.origin;

// ---------------- v1 新鲜度 ----------------

const snapshotFreshWindow = Duration(seconds: 15);

/// 照抄网页 snapshotLifetime：快照在服务器时间 now 下还能算新鲜多久。
/// HTTP Date 只有整秒精度，只容许 1 秒的提前量。
Duration snapshotLifetime(DateTime? receivedAt, DateTime? now) {
  if (receivedAt == null || now == null) return Duration.zero;
  final age = now.difference(receivedAt);
  if (age < const Duration(seconds: -1) || age >= snapshotFreshWindow) return Duration.zero;
  final effective = age.isNegative ? Duration.zero : age;
  return snapshotFreshWindow - effective;
}

/// 解析 HTTP Date 头（RFC 1123），失败返回 null。
DateTime? parseHttpDate(String? value) {
  if (value == null) return null;
  final m = RegExp(r'^\w{3}, (\d{2}) (\w{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$').firstMatch(value.trim());
  if (m == null) return null;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  final month = months.indexOf(m.group(2)!) + 1;
  if (month == 0) return null;
  return DateTime.utc(int.parse(m.group(3)!), month, int.parse(m.group(1)!), int.parse(m.group(4)!),
      int.parse(m.group(5)!), int.parse(m.group(6)!));
}

// ---------------- MCP 表单子集 ----------------

// 与 JS 对齐：键“存在”指 containsKey（JS 里 JSON 的 null 不是 undefined，仍算存在）；
// 计数要求安全整数（JS Number.isSafeInteger 接受 3.0）；有限数要求 number 且有限。
bool _hasOnly(Object? m, List<String> allowed) => m is Map && m.keys.every((k) => allowed.contains(k));
bool _has(Map m, String k) => m.containsKey(k);
const _maxSafe = 9007199254740991;
bool _isSafeInt(Object? v) => v is num && v.isFinite && v == v.truncateToDouble() && v.abs() <= _maxSafe;
bool _count(Map p, String k) => !_has(p, k) || (_isSafeInt(p[k]) && (p[k] as num) >= 0);
bool _finite(Map p, String k) => !_has(p, k) || (p[k] is num && (p[k] as num).isFinite);
bool _stringEnum(Object? x) {
  if (x is! List || x.isEmpty || x.length > 100) return false;
  if (!x.every((v) => v is String && v.length <= 500)) return false;
  return x.toSet().length == x.length;
}

/// CONTRACT 定义的手机表单子集。逐条移植 remote/lib/protocol.cjs 的 mobileSchemaSupported：
/// 任何未知关键字（allOf、$ref、pattern、oneOf、anyOf、multipleOf…）都判为不支持，
/// 不能因为“没看到不认识的关键字”就推断支持。
bool mobileSchemaSupported(Object? raw) {
  if (!_hasOnly(raw, ['type', r'$schema', 'title', 'description', 'properties', 'required', 'additionalProperties'])) {
    return false;
  }
  final schema = raw as Map;
  if (schema['type'] != 'object' || schema['properties'] is! Map) return false;
  if (_has(schema, 'additionalProperties') && schema['additionalProperties'] != false) return false;
  final props = schema['properties'] as Map;
  if (props.length > 50) return false;
  for (final name in props.keys) {
    if (name is! String || name.isEmpty || name.length > 200) return false;
    if (const ['__proto__', 'prototype', 'constructor'].contains(name)) return false;
  }
  if (_has(schema, 'required')) {
    final required = schema['required'];
    if (required is! List) return false;
    if (required.any((n) => n is! String || !props.containsKey(n))) return false;
    if (required.toSet().length != required.length) return false;
  }
  const common = ['type', 'title', 'description', 'default'];
  for (final p in props.values) {
    if (p is! Map) return false;
    for (final k in ['title', 'description']) {
      if (_has(p, k) && p[k] is! String) return false;
    }
    final type = p['type'];
    if (type == 'string') {
      if (!_hasOnly(p, [...common, 'minLength', 'maxLength', 'format', 'enum', 'enumNames'])) return false;
      if (!_count(p, 'minLength') || !_count(p, 'maxLength')) return false;
      if (_has(p, 'minLength') && _has(p, 'maxLength') && (p['minLength'] as num) > (p['maxLength'] as num)) return false;
      if (_has(p, 'format') && !const ['email', 'uri', 'date', 'date-time'].contains(p['format'])) return false;
      if (_has(p, 'enum') && !_stringEnum(p['enum'])) return false;
      if (_has(p, 'enumNames')) {
        final names = p['enumNames'];
        if (names is! List || p['enum'] is! List || names.length != (p['enum'] as List).length) return false;
        if (names.any((v) => v is! String)) return false;
      }
    } else if (type == 'number' || type == 'integer') {
      if (!_hasOnly(p, [...common, 'minimum', 'maximum'])) return false;
      if (!_finite(p, 'minimum') || !_finite(p, 'maximum')) return false;
      if (_has(p, 'minimum') && _has(p, 'maximum') && (p['minimum'] as num) > (p['maximum'] as num)) return false;
    } else if (type == 'boolean') {
      if (!_hasOnly(p, common)) return false;
    } else if (type == 'array') {
      if (!_hasOnly(p, [...common, 'items', 'minItems', 'maxItems'])) return false;
      if (!_count(p, 'minItems') || !_count(p, 'maxItems')) return false;
      if (_has(p, 'minItems') && _has(p, 'maxItems') && (p['minItems'] as num) > (p['maxItems'] as num)) return false;
      final items = p['items'];
      if (!_hasOnly(items, ['type', 'enum']) || (items as Map)['type'] != 'string') return false;
      if (!_stringEnum(items['enum'])) return false;
    } else {
      return false;
    }
  }
  return true;
}

/// 卡片能否在手机上作答：服务器标记、卡片类型、表单子集三者都要满足。
bool interactionAnswerable(InteractionCard card) =>
    card.pending && !card.requiresDesktop && card.kind == 'mcpForm' && mobileSchemaSupported(card.requestedSchema);

/// 表单字段校验。返回 null 表示通过，否则是中文错误。
String? validateFormValue(Map<String, dynamic> p, Object? value, {required bool required}) {
  final type = p['type'];
  final empty = value == null || (value is String && value.isEmpty) || (value is List && value.isEmpty);
  if (empty) return required ? '必填' : null;
  if (type == 'string') {
    final s = value as String;
    if (p['minLength'] is num && s.length < (p['minLength'] as num)) return '至少 ${p['minLength']} 个字符';
    if (p['maxLength'] is num && s.length > (p['maxLength'] as num)) return '最多 ${p['maxLength']} 个字符';
    if (p['enum'] is List && !(p['enum'] as List).contains(s)) return '请从选项中选择';
    if (p['format'] == 'email' && !RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(s)) return '邮箱格式不正确';
    if (p['format'] == 'uri' && Uri.tryParse(s)?.hasScheme != true) return '链接格式不正确';
    if (p['format'] == 'date' && !RegExp(r'^\d{4}-\d{2}-\d{2}$').hasMatch(s)) return '日期格式为 2026-10-24';
    if (p['format'] == 'date-time' && DateTime.tryParse(s) == null) return '时间格式不正确';
  } else if (type == 'number' || type == 'integer') {
    final n = value as num;
    if (type == 'integer' && n != n.roundToDouble()) return '请输入整数';
    if (p['minimum'] is num && n < (p['minimum'] as num)) return '不能小于 ${p['minimum']}';
    if (p['maximum'] is num && n > (p['maximum'] as num)) return '不能大于 ${p['maximum']}';
  } else if (type == 'array') {
    final list = value as List;
    if (p['minItems'] is num && list.length < (p['minItems'] as num)) return '至少选择 ${p['minItems']} 项';
    if (p['maxItems'] is num && list.length > (p['maxItems'] as num)) return '最多选择 ${p['maxItems']} 项';
  }
  return null;
}

// ---------------- 回执状态 ----------------

enum ReceiptStatus { queued, leased, succeeded, failed, expired, unknown }

ReceiptStatus parseReceiptStatus(Object? v) => switch (v) {
      'queued' => ReceiptStatus.queued,
      'leased' => ReceiptStatus.leased,
      'succeeded' => ReceiptStatus.succeeded,
      'failed' => ReceiptStatus.failed,
      'expired' => ReceiptStatus.expired,
      _ => ReceiptStatus.unknown,
    };

extension ReceiptStatusX on ReceiptStatus {
  bool get inFlight => this == ReceiptStatus.queued || this == ReceiptStatus.leased;
  bool get terminal => !inFlight;
  String get label => switch (this) {
        ReceiptStatus.queued => '排队中',
        ReceiptStatus.leased => '正在送达',
        ReceiptStatus.succeeded => '已送达',
        ReceiptStatus.failed => '未执行',
        ReceiptStatus.expired => '已过期',
        ReceiptStatus.unknown => '结果未知',
      };
  String get hint => switch (this) {
        ReceiptStatus.queued => '等待电脑接收，超过有效期会自动失效。',
        ReceiptStatus.leased => '电脑已接收，正在交给彗心。',
        ReceiptStatus.succeeded => '彗心已接受操作（不代表任务已完成）。',
        ReceiptStatus.failed => '电脑拒绝了操作，请刷新任务后检查请求是否已失效。',
        ReceiptStatus.expired => '电脑没有在有效期内接收，操作未执行。',
        ReceiptStatus.unknown => '结果未知，请核对后再操作。',
      };
}

/// 回执状态机：只允许 queued → leased → 终态，或 queued → 终态。终态不再变化。
/// 服务器返回不符合顺序的状态时（例如终态又变回 queued）保留原状态。
ReceiptStatus advanceReceipt(ReceiptStatus current, ReceiptStatus next) {
  if (current.terminal) return current;
  if (current == ReceiptStatus.leased && next == ReceiptStatus.queued) return current;
  return next;
}

// ---------------- 显示文字 ----------------

const statusLabels = <String, String>{
  'idle': '待命', 'running': '运行中', 'streaming': '回复中', 'interrupted': '已中断', 'pending': '等待处理',
  'starting': '启动中', 'stopping': '正在停止', 'paused': '已暂停', 'queued': '排队中', 'waiting': '等待你',
  'waiting_approval': '等待审批', 'waiting_input': '等待输入', 'completed': '已完成', 'stopped': '已停止',
  'failed': '失败', 'cancelled': '已取消', 'canceled': '已取消', 'accepted': '已接受', 'declined': '已拒绝',
  'rejected': '已拒绝', 'resolved': '已处理', 'timeout': '已超时', 'timed_out': '已超时',
  'disconnected': '连接已断开', 'error': '异常',
};

String statusLabel(String s) => statusLabels[s] ?? (s.isEmpty ? '待命' : s);

/// 归一到列表筛选的四类：running / waiting / failed / other。
String statusGroup(String s) {
  if (const {'running', 'streaming', 'starting', 'stopping'}.contains(s)) return 'running';
  if (const {'waiting', 'waiting_approval', 'waiting_input', 'pending'}.contains(s)) return 'waiting';
  if (const {'failed', 'error', 'interrupted', 'timeout', 'timed_out'}.contains(s)) return 'failed';
  return 'other';
}

const decisionLabels = <String, String>{
  'allow_once': '允许一次', 'allow_session': '本次会话允许', 'reject': '拒绝', 'deny': '拒绝', 'cancel': '取消',
};

const engineNames = <String, String>{
  'pi': 'Pi', 'codex': 'Codex', 'claude': 'Claude Code', 'grok': 'Grok', 'kimi': 'Kimi Code', 'gemini': 'Gemini CLI',
  'antigravity': 'Antigravity', 'copilot': 'GitHub Copilot', 'qwen': 'Qwen Code', 'opencode': 'OpenCode',
  'deepseek': 'DeepSeek', 'luban': 'Luban',
};

String engineName(String id) => engineNames[id] ?? (id.isEmpty ? '智能体' : id);

const effortLabels = <String, String>{
  'minimal': '最低', 'low': '低', 'medium': '中', 'high': '高', 'xhigh': '很高', 'max': '极高', 'ultra': '超高',
};

String effortLabel(String id) => effortLabels[id.toLowerCase()] ?? (id.isEmpty ? '默认' : id);

const pairingErrors = <String, String>{
  'invalid_pairing_code': '请填写电脑上显示的 10 位配对码。',
  'pairing_unavailable': '配对码已失效或已被使用，请在电脑端重新生成。',
  'rate_limited': '尝试次数较多，请一分钟后再试。',
  'device_offline': '工作电脑暂未连接，请在电脑端恢复连接后重新配对。',
  'too_many_apps': '已配对的手机达到上限（10 台），请先在电脑端移除不用的手机。',
};

const commandErrors = <String, String>{
  'device_offline': '电脑离线，操作没有发出。',
  'stale_generation': '任务已有新进展，请看完最新内容后再操作。',
  'expired_request': '这个请求已经结束。',
  'requires_desktop': '这个请求需要回到电脑处理。',
  'idempotency_conflict': '同一个操作编号的内容不一致，已拒绝。',
  'ledger_full': '服务器指令记录已满，请联系管理员维护。',
  'full_access_desktop_only': '完全访问只能在电脑上开启。',
  'unknown_project': '电脑上没有这个项目。',
  'engine_unavailable': '这个智能体在电脑上不可用。',
  'steer_unsupported': '这个智能体不支持运行中插话。',
  'steer_turn_unavailable': '当前轮次未就绪或已结束，请刷新会话。',
  'steer_rejected': '本轮未受理插话，请核对会话。',
  'steer_delivery_unknown': '插话受理结果待核对，请勿重复发送。',
  'invalid_text': '内容为空或过长。',
  'space_not_shared': '当前团队未在共享范围内，请先在电脑端确认共享配置。',
  'member_not_shared': '无法修改该成员配置（成员单聊仅允许修改本人）。',
  'invalid_member_target': '仅支持在团队父会话或成员单聊中调整成员模型。',
  'stale_revision': '会话状态已更新，正在刷新后可重试。',
  'stale_space_revision': '团队成员配置在电脑端已更新，已为你刷新最新目录。',
  'unknown_model': '该智能体当前不可用这个模型，请刷新目录后重选。',
  'unsupported_effort': '所选模型不支持该思考强度。',
  'tls_handshake': '证书指纹不匹配（局域网临时证书可能已轮换），请重新扫码配对。',
};

const spaceModeLabels = <String, String>{
  'lead': '主控协调',
  'relay': '接力协作',
  'mention': '点名指派',
  'free': '自由协同',
};

String spaceModeLabel(String? mode) => spaceModeLabels[mode] ?? '团队协同';

/// 真实运行时长 / 审批等待时长。缺失起算时间返回 null，绝不用 lastActivityAt 伪造。
String? formatElapsed(DateTime? since, DateTime now) {
  if (since == null) return null;
  final secs = now.difference(since).inSeconds;
  if (secs < 0) return '0 秒';
  if (secs < 60) return '$secs 秒';
  final mins = secs ~/ 60;
  final remSec = secs % 60;
  if (mins < 60) return remSec == 0 ? '$mins 分' : '$mins 分 $remSec 秒';
  final hours = mins ~/ 60;
  final remMin = mins % 60;
  return remMin == 0 ? '$hours 小时' : '$hours 小时 $remMin 分';
}

/// 格式化 token 数量：0 是有效读数。
String formatTokens(int n) {
  if (n >= 1000000) {
    final v = n / 1000000;
    return v >= 10 ? '${v.toStringAsFixed(0)}M' : '${v.toStringAsFixed(1)}M';
  }
  if (n >= 1000) {
    final v = n / 1000;
    return v >= 100 ? '${v.toStringAsFixed(0)}K' : '${v.toStringAsFixed(1)}K';
  }
  return '$n';
}

/// 相对时间：刚刚、3 分钟前、今天 14:20、昨天、10月13日。
String relativeTime(DateTime? t, DateTime now) {
  if (t == null) return '';
  final d = now.difference(t);
  if (d.inSeconds < 45) return '刚刚';
  if (d.inMinutes < 60) return '${d.inMinutes} 分钟前';
  if (d.inHours < 24 && t.day == now.day) return '${d.inHours} 小时前';
  final y = DateTime(now.year, now.month, now.day).subtract(const Duration(days: 1));
  if (t.isAfter(y)) return '昨天';
  if (t.year == now.year) return '${t.month}月${t.day}日';
  return '${t.year}/${t.month}/${t.day}';
}

String clockTime(DateTime t) =>
    '${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';
