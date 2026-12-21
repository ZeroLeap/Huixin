# 彗心随行 · Android 网页壳

这个轻量客户端用 Java Activity 和 WebView 打开自建的[彗心远控中继](../../remote/README.md)。如需原生应用界面，请参阅 [Flutter 客户端](../flutter/mh_remote/README.md)。

## 配对

1. 在彗心桌面端的 **设置 → 手机远控** 连接中继并选取可共享的会话。
2. 在手机上输入自建中继的 HTTPS 地址，只填协议、域名和端口。界面中的 `https://relay.example.com` 是示例。
3. 从电脑生成一次性配对码，在手机页面完成登录。会话使用服务端设置的 HttpOnly Cookie，修改服务器时清除旧 Cookie。退出后请按[远控协议](../../remote/CONTRACT.md)检查配对状态。

## 构建与核验

需要 Android 8.0（API 26）以上的设备。构建默认使用 Android Studio JBR、SDK Platform 35 和 Build Tools 35.0.0。安装位置不同可通过 `-SdkPath`、`-JdkPath`、`-Platform`、`-BuildTools` 指定。在 Windows 的仓库根目录执行以下命令。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools/android-build.ps1
```

脚本在 `mobile/android/build/` 内创建独立输出目录，执行来源校验测试、编译、打包、对齐和签名核验。调试签名每次构建可能不同，无法保证覆盖安装。正式发布需单独配置长期签名。

应用保留安装标识 `com.mh.companion`。它只申请网络权限，只允许同一 HTTPS 来源的页面及资源，禁用本地文件访问、JavaScript 原生桥、混合内容、WebView 调试、备份和截屏。手机页面轮询仅在前台运行。发布前请在目标设备验证证书错误、跨网络重连、审批、表单及退出登录。
