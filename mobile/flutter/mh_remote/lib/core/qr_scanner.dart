// 扫码入口：Android 通过原生 Camera2 + ZXing MethodChannel 扫描，测试与无相机环境可注入替身。

import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

class QrScanException implements Exception {
  const QrScanException(this.code, this.message);
  final String code;
  final String message;
  @override
  String toString() => message;
}

abstract class QrScanner {
  const QrScanner();
  bool get supported;
  Future<String?> scan();
}

class NativeQrScanner extends QrScanner {
  const NativeQrScanner();
  static const _channel = MethodChannel('com.mh.mh_remote/qr_scanner');

  @override
  bool get supported => !kIsWeb && Platform.isAndroid;

  @override
  Future<String?> scan() async {
    if (!supported) {
      throw const QrScanException('unsupported', '当前平台暂不支持相机扫码，请使用粘贴扫码数据。');
    }
    try {
      return await _channel.invokeMethod<String>('scanQr');
    } on PlatformException catch (e) {
      throw QrScanException(e.code, e.message ?? '扫码未完成，可改用粘贴扫码数据。');
    } on MissingPluginException {
      throw const QrScanException('unsupported', '相机扫码暂不可用，请使用粘贴扫码数据。');
    }
  }
}

final qrScannerProvider = Provider<QrScanner>((ref) => const NativeQrScanner());
