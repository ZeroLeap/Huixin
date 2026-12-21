# 彗心（Huixin）项目导航

使用方式和授权范围见 [README](README.md)。本文件记录当前模块、接口和验证入口。运行依赖由各模块的清单管理，前端直接加载静态资源。

## 模块与文档

| 位置 | 职责和相关约定 |
| --- | --- |
| [app/server.js](app/server.js) | 本机开发入口、启动参数、监听和关闭。默认加载 [v05/index.html](v05/index.html) |
| [tools/huixin-local-app.cjs](tools/huixin-local-app.cjs) · [desktop](desktop/) | Windows 源码启动器、桌面窗口、浏览器视图和单实例管理，支持 [Windows 和 macOS 桌面发行](docs/Huixin-桌面发行.md) |
| [v05](v05/) | [界面导航](v05/UX.md) · [开发约定](v05/DEV.md)。`window.MH` 及本地存储键保持旧版兼容 |
| [app/lib/http.js](app/lib/http.js) · [app/lib/relay.js](app/lib/relay.js) | 同源 HTTP 接口、引擎生命周期、审批与交接 |
| [app/lib/tasks.js](app/lib/tasks.js) · [app/lib/session-push.js](app/lib/session-push.js) | [实时推送、会话增量和任务调度](docs/Huixin-实时推送与队列架构.md) |
| [app/lib/project-menu.js](app/lib/project-menu.js) · [app/lib/project-relocation.js](app/lib/project-relocation.js) | [项目管理](docs/Huixin-项目管理.md)及[重新关联文件夹](docs/Huixin-项目管理.md#重新关联文件夹) |
| [app/lib/store.js](app/lib/store.js) · [app/lib/session-deletion.js](app/lib/session-deletion.js) | 本机会话、持久化、内容归属与回收 |
| [probes/adapters](probes/adapters/) · [runtime/pi](runtime/pi/) | 原生协议适配器、[可选 Pi SDK](runtime/pi/README.md)、[Antigravity 多账号](docs/Huixin-Antigravity多账号与套餐.md) |
| [app/lib/extensions-host.js](app/lib/extensions-host.js) · [v05/js/extensions-ui.js](v05/js/extensions-ui.js) | [插件管理与授权](docs/Huixin-插件管理与授权.md) · [共享资源与团队交接](docs/Huixin-共享资源与团队能力交接.md) |
| [v05/js/view-ssh.js](v05/js/view-ssh.js) · [v05/js/view-memory.js](v05/js/view-memory.js) | [SSH 与记忆工作台](docs/Huixin-SSH与记忆工作台.md) · [记忆接口](docs/Huixin-跨引擎主动记忆.md) · [语音输入](docs/Huixin-语音输入.md) |
| [remote](remote/) · [mobile](mobile/) | [自建中继](remote/README.md)、[协议](remote/CONTRACT.md)、[Flutter](mobile/flutter/mh_remote/README.md) 和 [Android](mobile/android/README.md) |

## 验证边界

- `npm run check` 解析主要 JavaScript 和 CommonJS 文件。它不启动应用，不覆盖 Android、Flutter 或打包工具链。
- `npm run test:smoke` 在临时目录中验证关键接口、读取工作区、上下文、代理、空插件目录、注册和快捷键等行为。仅需 Node.js。
- `npm test`、`npm run test:probes`、`npm run test:remote`、`npm run test:ui` 分别运行后端、协议适配、远控和界面套件。依赖准备见 [README](README.md#开发与测试)。持续集成选择见 [测试工作流](.github/workflows/tests.yml)和 [Pi 验证](.github/workflows/pi-runtime-regression.yml)。
- 真实引擎、模型请求、系统凭据存储、手机配对和桌面安装需分别验收。自动化使用临时 HOME、数据目录、回环随机端口和合成凭据，不连接已有的 8809、8787 实例，不运行日常启动器。直接调用开发入口即使带 `--no-model-calls` 也会探测本机环境。
- 性能口径和合成负载见[性能验证](docs/Huixin-应用性能验证.md)。功能或接口变化时在相应契约中更新，并补充能重现问题的测试。

## 发布前复核

1. 确认本次打算发布的源码和第三方素材范围。仓库采用[个人非商业许可](LICENSE)，第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
2. 在 Git 工作区运行 `python tools/export-source.py --list`。导出读取当前工作区，包含符合规则的未提交源码，不自动提交。新增模块、静态素材或清单时同步复核 [导出规则](tools/export-source.py)，检查是否漏收必需文件。
3. 运行 `python tools/test-export-source.py` 和 `python tools/export-source.py --check`。检查涵盖目录白名单、链接、常见凭据格式、界面资源引用、依赖清单和来源标识。自动检查无法替代人工复核，尤其是源码中内嵌的样例、地址与测试数据。
4. 执行 `npm run release:source`，核对输出的 SHA-256，在新的空目录解压，进入 `Huixin/` 再运行语法与基础测试。发布到新的空仓库时只导入该目录的内容，不拷贝原仓库的 `.git`。日常工作副本的历史可能仍包含旧文件。
5. 个人插件目录、会话数据、交付物、本机部署配置、开发续接记录和依赖安装目录均不随源码包提供。Windows 和 macOS 二进制从干净源码副本构建，流程和验收见[桌面发行说明](docs/Huixin-桌面发行.md)。
