# 彗心随行 · Flutter 客户端

连接自建的[彗心远控中继](../../../remote/README.md)，查看电脑上的共享会话，发送消息、处理审批和表单，并在支持 v2 的服务上新建任务。服务器地址由用户填写，输入框中的 `relay.example.com` 仅为占位示例。

## 开发

准备满足 `pubspec.yaml` 的 Flutter SDK（Dart `^3.12.2`）。Android 构建需 Android SDK 和 JDK 17，iOS 构建需 macOS 和 Xcode。进入 `mobile/flutter/mh_remote/` 后执行以下命令。

```sh
flutter pub get
flutter analyze
flutter test test/protocol_test.dart test/clients_test.dart test/widgets_test.dart
flutter test test/integration/live_server_test.dart
flutter build apk --debug
```

集成测试需要 Node.js 24 或更高版本，使用 `../../../remote/` 下的中继、临时数据和本机随机端口。可用 `MH_REMOTE_DIR` 显式指定中继源码位置。截图测试 `test/golden/screenshots_test.dart` 默认写入仓库的 `previews/flutter/`，也可设置 `MH_SHOTS_DIR`。

Windows 下路径包含中文时，可在仓库根目录使用 `mobile/flutter/verify.ps1 -NoShots` 和 `mobile/flutter/build-apk.ps1`，用 `-Letter` 指定空闲盘符进行临时映射。Android 的 release 构建仍使用调试签名，请在上架前自行配置正式签名并核验设备行为。

## 图标

`node tool/gen_icons.cjs` 从仓库前端源码提取图标并更新 `lib/ui/icon_data.dart`。在 Flutter 环境下执行 `flutter test tool/render_icons_test.dart` 可重新生成 Android 和 iOS 启动图标。

## 兼容性

沿用 `mh_remote` 包名、应用 ID 和本机存储键，以便既有客户端读取配置。正式构建只接受 HTTPS，调试构建另外允许文档所列的回环地址和 Android 模拟器宿主地址。配对令牌按服务器地址匹配。电脑断开连接后，如需阻止手机读取既有镜像，还需撤销原生应用授权，详见[远控协议](../../../remote/CONTRACT.md)。
