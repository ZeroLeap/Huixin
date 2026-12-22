// 极薄的 HTTP 封装：统一超时、JSON 解析、错误码提取。不做任何重试。

import 'dart:async';
import 'dart:convert';
import 'dart:io' show HandshakeException, TlsException;

import 'package:http/http.dart' as http;

import 'remote_client.dart';

class HttpResult {
  const HttpResult(this.status, this.body, this.headers);
  final int status;
  final Object? body;
  final Map<String, String> headers;
  bool get ok => status >= 200 && status < 300;
  Map<String, dynamic> get json => body is Map ? (body as Map).cast<String, dynamic>() : const {};
}

/// v1 错误体是 `{error:"code"}`，v2 是 `{error:{code}}`，两种都认。没有时返回 null。
String? serverErrorCode(Object? body) {
  if (body is Map) {
    final e = body['error'];
    if (e is String && e.isNotEmpty) return e;
    if (e is Map && e['code'] is String) return e['code'] as String;
  }
  return null;
}

String errorCodeOf(Object? body, int status) => serverErrorCode(body) ?? 'http_$status';

/// 从非 2xx 响应构造异常；fromServer 标记错误体是否来自彗心服务器本身。
RemoteException httpError(HttpResult r) {
  final code = serverErrorCode(r.body);
  return RemoteException(code ?? 'http_${r.status}', status: r.status, fromServer: code != null);
}

/// 2xx 响应里取 `command` 对象；格式不对时抛出“说不清”的异常，由调用方记为结果未知。
Map<String, dynamic> commandBody(HttpResult r) {
  final c = r.json['command'];
  if (c is Map && c['id'] is String) return c.cast<String, dynamic>();
  throw RemoteException('invalid_response', status: r.status, fromServer: false);
}

class HttpTransport {
  HttpTransport(this.client, this.server, {this.timeout = const Duration(seconds: 15)});
  final http.Client client;
  final Uri server;
  final Duration timeout;

  Uri url(String path, [Map<String, String>? query]) =>
      server.replace(path: path, queryParameters: query == null || query.isEmpty ? null : query);

  /// 发请求并返回原始结果；网络层失败抛 RemoteException(network: true)。不对状态码做判断。
  Future<HttpResult> raw(
    String method,
    String path, {
    Map<String, String>? query,
    Map<String, String> headers = const {},
    Object? body,
    Duration? timeout,
  }) async {
    final request = http.Request(method, url(path, query))
      ..followRedirects = false
      ..headers.addAll({'Accept': 'application/json', ...headers});
    if (body != null) {
      request.headers['Content-Type'] = 'application/json';
      request.body = jsonEncode(body);
    }
    http.StreamedResponse streamed;
    String text;
    try {
      streamed = await client.send(request).timeout(timeout ?? this.timeout);
      text = await streamed.stream.bytesToString().timeout(timeout ?? this.timeout);
    } on TimeoutException {
      throw const RemoteException('timeout', network: true);
    } on HandshakeException {
      throw const RemoteException('tls_handshake', network: true, tlsError: true);
    } on TlsException {
      throw const RemoteException('tls_handshake', network: true, tlsError: true);
    } on http.ClientException catch (e) {
      final msg = e.message;
      if (msg.contains('HandshakeException') || msg.contains('CERTIFICATE_VERIFY_FAILED') || msg.contains('TlsException')) {
        throw const RemoteException('tls_handshake', network: true, tlsError: true);
      }
      throw RemoteException('network:$msg', network: true);
    } on Exception catch (e) {
      // SocketException 等都在这里；不区分，统一视为“没有拿到响应”。
      throw RemoteException('network:${e.runtimeType}', network: true);
    }
    Object? decoded;
    if (text.isNotEmpty) {
      try {
        decoded = jsonDecode(text);
      } on FormatException {
        decoded = null;
      }
    }
    return HttpResult(streamed.statusCode, decoded, streamed.headers);
  }

  /// 要求 2xx，否则抛出带错误码的 RemoteException。
  Future<HttpResult> call(
    String method,
    String path, {
    Map<String, String>? query,
    Map<String, String> headers = const {},
    Object? body,
    Duration? timeout,
  }) async {
    final r = await raw(method, path, query: query, headers: headers, body: body, timeout: timeout);
    if (!r.ok) throw httpError(r);
    return r;
  }
}
