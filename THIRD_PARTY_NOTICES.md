# 第三方声明

彗心（Huixin）的[个人非商业使用许可协议](LICENSE)仅覆盖项目著作权人有权许可的内容。下列项目的权利归各自权利人所有。

## 字体

界面随附 Geist 和 Geist Mono 的 WOFF2 字体。分发时请保留原版权声明和 SIL Open Font License 1.1 全文。

| 字体 | 随附声明 |
| --- | --- |
| Geist | [Geist-OFL.txt](v05/fonts/Geist-OFL.txt) |
| Geist Mono | [GeistMono-OFL.txt](v05/fonts/GeistMono-OFL.txt) |
| Noto Sans SC | [NotoSansSC-OFL.txt](v05/fonts/NotoSansSC-OFL.txt)，保留既有声明，本源码包未附该字体文件 |

## 识别图形和产品名称

网页的 `v05/js/brand-marks.js` 以及移动端相应的图标数据包含第三方产品识别图形。相关商标、图形和产品名称用于识别可对接的产品。项目不主张这些标识的所有权，不代表相应厂商，也不授予第三方商标许可。

## 依赖和外部工具

- 可选 Pi 运行环境与浏览器测试工具分别列在 [Pi 锁文件](runtime/pi/package-lock.json) 和 [工具锁文件](tools/package-lock.json) 中。源码包不包含其安装目录。
- 移动端依赖见 [Flutter 清单](mobile/flutter/mh_remote/pubspec.yaml) 及 [锁文件](mobile/flutter/mh_remote/pubspec.lock)。各平台 SDK、构建工具及其生成的第三方组件适用各自的条款。
- 独立桌面版随附 Electron 45.7.0、Chromium、Node.js 24 和 Pi SDK 1.4.0 及锁文件中的运行依赖。Windows 的 Electron 和 Chromium 声明位于安装目录的 `LICENSE` 和 `LICENSES.chromium.html`，macOS 的对应文件位于 `Huixin.app/Contents/Resources/`。
- 桌面版的应用目录位于 Windows 的 `resources/app/` 或 macOS 的 `Contents/Resources/app/`。其中 `LICENSE` 是彗心许可，`runtime/LICENSE` 是 Node.js 及其第三方声明，Pi 依赖的随附声明保留在 `runtime/pi/node_modules/` 对应包内。智能体 CLI、模型服务与用户自己的插件由用户另行配置。
