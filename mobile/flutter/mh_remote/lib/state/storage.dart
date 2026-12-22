// 本机存储：服务器地址、模式、主题放 shared_preferences；v2 令牌只放 flutter_secure_storage。
// v1 Cookie 不落盘。

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

abstract class KeyValueStore {
  Future<String?> read(String key);
  Future<void> write(String key, String? value);
}

class PrefsStore implements KeyValueStore {
  final _prefs = SharedPreferencesAsync();
  @override
  Future<String?> read(String key) => _prefs.getString(key);
  @override
  Future<void> write(String key, String? value) =>
      value == null ? _prefs.remove(key) : _prefs.setString(key, value);
}

class SecureStore implements KeyValueStore {
  static const _storage = FlutterSecureStorage();
  @override
  Future<String?> read(String key) => _storage.read(key: key);
  @override
  Future<void> write(String key, String? value) =>
      value == null ? _storage.delete(key: key) : _storage.write(key: key, value: value);
}

abstract final class StoreKeys {
  static const server = 'mh.server';
  static const mode = 'mh.mode';
  static const fingerprint = 'mh.fingerprint256';
  static const theme = 'mh.theme';
  static const deviceName = 'mh.deviceName';
  static const appToken = 'mh.appToken';
  static const agentPrefs = 'mh.agentPrefs';
  static const selectedProject = 'mh.project';
}
