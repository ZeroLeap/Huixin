# 彗心桌面发行

## 用户安装与数据

下载与安装方法见 [README](../README.md#桌面版)。Windows 安装程序使用中文向导，无需管理员权限，目标为 `%LOCALAPPDATA%\Programs\Huixin`。桌面快捷方式可选。已有程序或其他文件占用目标目录时，安装会停止，不会覆盖。macOS 需在 Mac 上解压 ZIP，以保留框架符号链接和执行权限。在访达中将 `Huixin.app` 放到“应用程序”后打开。

| 平台 | 独立版默认数据位置 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\Huixin\standalone`。曾使用旧版独立安装的用户可能继续沿用 `%LOCALAPPDATA%\MH\standalone`，不会自动拼接两个目录。 |
| macOS | `~/Library/Application Support/Huixin/standalone`，与 .app 分离。 |

独立版使用随机本机回环端口，按数据目录保持唯一写入服务。不会自动迁入开发版 `.mh-local-app`。新用户的项目、团队、会话和拓展注册表均为空。使用者自己的 CLI 和资源可能被本机发现，插件管理入口始终保留。

- Windows 可以最小化到托盘或选择退出桌面端。Mac 的关闭按钮和 `⌘W` 隐藏窗口，点击程序坞图标可恢复，`⌘Q` 退出桌面端。
- 退出时仅关闭空闲服务。存在执行中或排队中的任务时保留后台。更新、卸载前先等任务结束，再打开窗口并选择退出。
- Windows 通过“设置 → 应用 → 已安装的应用”卸载。卸载器仅处理安装清单内的程序文件及本次创建的快捷方式。Mac 将应用移到废纸篓即可。两个平台都会保留数据。回退时先确认旧版本兼容当前数据格式，再安装旧版本，避免用旧快照覆盖新会话。

## 平台差异

macOS 使用原生菜单栏、标题栏、文件选择器和 Command 快捷键。项目菜单的“在访达中打开”仅接受能核验为启动卷或系统 Data 卷的普通目录，不跟随链接，也不自动打开外接盘或网络挂载。VS Code 和 Cursor 集成检查 `/Applications` 下的标准应用名。

Windows 任务计划程序唤醒、原生 PTY 和 Windows 本地离线语音组件没有随这次移植提供 Mac 等价实现。非 Windows 平台的模型来源密钥和部分账号令牌仅保存在内存，退出后台后可能需要重新提供。原生 CLI 仍使用各自的登录方式。

## 构建前准备

从[干净源码包](../PROJECT.md#发布前复核)解压到新目录，进入 `Huixin/`。使用 Node 24 和 Python 3.10 以上。以下命令只安装锁文件中的依赖，不执行安装钩子。不要把日常开发机上的插件、配置或已有依赖树复制到发行目录。

```sh
npm ci --prefix runtime/pi --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund
node --test "tools/desktop-{package,huixin,macos-*,distribution,win-metadata}.test.cjs"
```

两个平台共用[应用文件清单](../tools/build-mh-windows.cjs)，仅纳入目标平台的原生模块。SDK 自带的拓展接口和运行库属于依赖，个人插件、插件注册表和 SDK 示例均排除。若在临时目录准备依赖，可以向对应构建命令传入独立的 Pi 根目录。发布前核对[第三方声明](../THIRD_PARTY_NOTICES.md)。

## Windows x64

准备 [Electron 45.7.0](https://github.com/electron/electron/releases/tag/v45.7.0) 的 `electron-v45.7.0-win32-x64.zip`，对照同一版本的 `SHASUMS256.txt` 验证后解压。使用包含同目录 LICENSE 的官方 Node.js 24 x64 和带 Unicode 及简体中文语言文件的 NSIS 3。让 `makensis.exe` 位于 PATH，或设置 `MAKENSIS` 为其绝对路径。以下 PowerShell 示例假定 Electron 已放在同级的 `electron-win` 文件夹。

```powershell
npm run build:windows -- --electron=../electron-win --output=dist/windows
node tools/smoke-desktop.cjs dist/windows/Huixin.exe
npm run build:installer -- dist/windows
```

`dist/windows` 是完整程序目录，单独复制里面的 Huixin.exe 无法使用。对外分发 `dist/Huixin-0.5.0-Setup-x64.exe`。构建时只修改 Electron 的暂存副本，写入程序图标、文件版本、版权和产品名称。安装程序由 [NSIS 模板](../tools/huixin-installer.nsi)生成，复制前逐个核对清单摘要。输出目录或同名安装包已存在时请选择新的位置。卸载前会核对安装位置和程序子目录。若安装目录被替换成目录联接，卸载会在删除程序文件前停止。

## macOS 13 及以上

在 `../runtimes` 准备以下官方文件，保持原文件名和压缩格式。脚本按内置摘要核验文件，在 Windows 上也可构建。仅编译一种架构时传入 `--arch arm64` 或 `--arch x64`，只需准备对应的两个文件。

| 运行环境 | Apple 芯片 | Intel |
| --- | --- | --- |
| [Electron](https://github.com/electron/electron/releases/tag/v45.7.0) | `electron-v45.7.0-darwin-arm64.zip` | `electron-v45.7.0-darwin-x64.zip` |
| [Node.js](https://nodejs.org/dist/v24.22.1/) | `node-v24.22.1-darwin-arm64.tar.gz` | `node-v24.22.1-darwin-x64.tar.gz` |

```sh
python3 tools/test-build-macos.py
python3 tools/build-macos.py --runtimes ../runtimes
```

Windows 上可将 `python3` 换成 `python`。构建后检查 ZIP 完整性、Mach-O 架构、权限、主程序与 Helper 的 Info.plist、框架链接及关键资源。请在对应芯片的 Mac 上完成真实启动验证。

在 GitHub Actions 手动运行 [macOS desktop acceptance](../.github/workflows/desktop-macos.yml) 可分别在 Apple 芯片和 Intel 环境构建、解压、运行隔离启动测试，成功后生成未签名的测试 DMG。该流程不会创建 GitHub Release。还需人工复核菜单、目录访问、Dock 恢复、退出和麦克风授权。

## 发行前验收

[启动验证脚本](../tools/smoke-desktop.cjs)只用于新构建的可信程序。脚本指定空白配置与临时数据目录，启动截屏模式，核对本机服务身份、空插件列表、页面资源和 Pi 导入，随后请求空闲关闭。不会向模型发送消息。输出的截屏留在系统临时目录，便于检查首次界面。

默认构建不使用发布证书。对公众发行前，请在独立受控环境完成 Windows 代码签名、macOS Developer ID 签名及 Apple 公证，重新核验最终文件摘要和安装体验。不要将证书或凭据提交到仓库。参阅 [Electron 代码签名指南](https://www.electronjs.org/docs/latest/tutorial/code-signing)。
