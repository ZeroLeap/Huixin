// 证书指纹固定（Certificate Pinning）的 HTTPS 客户端：专用于局域网直连自签证书。
// 使用 SecurityContext(withTrustedRoots: false) 保证每次 TLS 握手必经 SHA-256 指纹核对，
// 绝不静默跳过校验，也绝不把该指纹复用到其他主机或端口。

import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:http/io_client.dart';

import 'protocol.dart';

/// 计算 X.509 DER 证书的 SHA-256 指纹（大写十六进制，冒号分隔），与 Node `X509Certificate.fingerprint256` 完全一致。
String formatCertFingerprint256(List<int> derBytes) {
  final digest = sha256.convert(derBytes).bytes;
  return digest.map((b) => b.toRadixString(16).toUpperCase().padLeft(2, '0')).join(':');
}

/// 常量时间字符串比对，避免指纹校验早退。
bool constantTimeEqual(String a, String b) {
  if (a.length != b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.codeUnitAt(i) ^ b.codeUnitAt(i);
  }
  return diff == 0;
}

/// 为指定 server 构造 HTTP 客户端：
/// - `fingerprint256 == null`：普通系统根证书校验（云端中继）。
/// - `fingerprint256 != null`：强制绑定该 HTTPS origin 的叶子证书 SHA-256 指纹，不信任其他证书。
http.Client createPinnedHttpClient(Uri server, {String? fingerprint256}) {
  if (fingerprint256 == null || fingerprint256.isEmpty) {
    return http.Client();
  }
  if (server.scheme != 'https' || !isValidFingerprint256(fingerprint256)) {
    throw ArgumentError('无效的证书指纹或非 HTTPS 地址');
  }
  final expectedHost = server.host;
  final expectedPort = server.hasPort ? server.port : 443;
  final expectedFp = fingerprint256;
  // 关闭系统默认根信任，强制每个握手走 badCertificateCallback 执行精确指纹核对。
  final ctx = SecurityContext(withTrustedRoots: false);
  final raw = HttpClient(context: ctx);
  if (isPrivateLanHost(expectedHost) || expectedHost == '127.0.0.1' || expectedHost == 'localhost') {
    raw.findProxy = (_) => 'DIRECT';
  }
  raw.badCertificateCallback = (X509Certificate cert, String host, int port) {
    if (host != expectedHost || port != expectedPort) return false;
    final actual = formatCertFingerprint256(cert.der);
    return constantTimeEqual(actual, expectedFp);
  };
  return IOClient(raw);
}
