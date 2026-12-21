# 彗心 · Huixin

**原生桌面端多智能体协同工作台（Windows / macOS）—— 开箱即用的本地优先 AI Harness。在一个桌面窗口里让多个 AI 编程助手冷静并排协作、跨会话互通上下文、无缝接续已有历史对话，并与本机代码、统一 Diff 审阅、主动记忆、后台定时任务、SSH 终端、内置浏览器及手机远控审批完整打通。**

[![Release](https://img.shields.io/badge/Release-v0.5.2-c9784e?style=flat-square)](https://github.com/ZeroLeap/Huixin/releases/latest)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20macOS%20arm64%20%26%20x64-2b2c31?style=flat-square)](#桌面版下载与安装v052)
[![Architecture](https://img.shields.io/badge/Architecture-Local--First%20%C2%B7%20Zero%20Upload-3a6b54?style=flat-square)](PRIVACY.md)
[![License](https://img.shields.io/badge/License-%E4%B8%AA%E4%BA%BA%E5%85%8D%E8%B4%B9%20%2F%20%E5%95%86%E7%94%A8%E6%8E%88%E6%9D%83-4a5568?style=flat-square)](COMMERCIAL_LICENSE.md)

**源码公开，个人非商业使用免费；商业或单位使用须事先取得书面授权（当前版本无内置付费墙或功能锁定）。**  
详见 [个人许可协议](LICENSE) · [商业授权说明](COMMERCIAL_LICENSE.md) · [隐私声明](PRIVACY.md) · [第三方声明](THIRD_PARTY_NOTICES.md)

[下载安装](#桌面版下载与安装v052) · [核心能力全景](#为什么选彗心--核心能力全景) · [图文展示](#核心特性图文展示) · [安全边界](#本机架构与安全边界) · [功能指南](#功能指南) · [开发者构建](#开发者本地调试与桌面构建) · [商业授权](#商业授权与联系)

---

![彗心旗舰三栏工作台：项目侧栏、多轮代码对话与实时差异对比面板](docs/images/hero-workbench.png)

*彗心旗舰三栏工作台（深色曜石主题）：左侧管理项目与多引擎会话，中间执行带权限与审批边界的代码协作，右侧实时查看文件改动与统一 Diff。*

---

## 桌面版下载与安装（v0.5.2）

前往 **[GitHub Releases 最新正式版](https://github.com/ZeroLeap/Huixin/releases/latest)** 下载对应平台桌面安装包，安装后直接启动桌面客户端即可按 4 步引导完成本机 AI 引擎识别或第三方模型接入，无需预装 Node.js，也无需手动配置本地端口或浏览器页面。应用内置可选的 GitHub Releases 远程版本更新提醒（可在「设置 → 关于」随时手动检查或关闭自动检查）。

正式桌面版内置独立桌面窗口、本机守护服务、精简运行时与锁定版本的 Pi SDK；关闭主窗口不会中断后台定时任务。安装包完全纯净，不预置任何账号、模型额度、第三方插件或示例团队。

| 平台 | 直接下载（v0.5.2） | 安装、升级与原生特性 |
| --- | --- | --- |
| **Windows（64 位 · 安装包）** | [`Huixin-0.5.2-Setup-x64.exe`](https://github.com/ZeroLeap/Huixin/releases/download/v0.5.2/Huixin-0.5.2-Setup-x64.exe) | 双击安装向导安装至当前用户目录；已安装旧版本时**支持直接覆盖升级**并完整保留 `%LOCALAPPDATA%\Huixin\standalone` 个人数据与凭据；卸载时使用原生 `schtasks.exe` 清理 `\Huixin-Schedules` 定时任务残留（无隐藏 PowerShell 调用）。 |
| **Windows（64 位 · 免安装绿色包）** | [`Huixin-0.5.2-win-x64.zip`](https://github.com/ZeroLeap/Huixin/releases/download/v0.5.2/Huixin-0.5.2-win-x64.zip) | **杀软拦截安装器时可直接使用免安装绿色包，解压即用**，运行目录内 `Huixin.exe` 即可启动，数据仍独立保存在 `%LOCALAPPDATA%\Huixin\standalone`。 |
| **macOS 13+（Apple 芯片）** | [`Huixin-0.5.2-mac-arm64.zip`](https://github.com/ZeroLeap/Huixin/releases/download/v0.5.2/Huixin-0.5.2-mac-arm64.zip) | 解压后将 `Huixin.app` 拖入「应用程序」即可启动（在 macOS 本机构建时亦支持封装为 `.dmg` 镜像）。支持 **macOS Keychain + AES-256-GCM** 凭据持久化、`scutil` 系统代理自动继承、Finder 启动常见 CLI PATH（Homebrew / nvm / volta / fnm / bun / pnpm）自动发现与全尺寸 Retina 图标。 |
| **macOS 13+（Intel 处理器）** | [`Huixin-0.5.2-mac-x64.zip`](https://github.com/ZeroLeap/Huixin/releases/download/v0.5.2/Huixin-0.5.2-mac-x64.zip) | 解压后将 `Huixin.app` 拖入「应用程序」即可启动（在 macOS 本机构建时亦支持 `.dmg` 封装）；平台能力同上。 |
| **完整性校验** | [`SHA256SUMS.txt`](https://github.com/ZeroLeap/Huixin/releases/download/v0.5.2/SHA256SUMS.txt) | 包含全部正式安装包、Windows 便携包与公开源码归档的 SHA-256 摘要，建议安装前核对。 |

> **关于代码签名与公证**：构建脚本已内置可选的 Windows Authenticode 签名、macOS Developer ID `codesign`（含 Hardened Runtime `entitlements.plist`）、Apple `notarytool` 公证装订与 `.dmg` 封装流程。当前社区预构建包尚未签名，首次打开时 Windows SmartScreen 或 macOS 访达可能提示安全确认；若遇到杀毒软件拦截安装器，推荐直接使用免安装绿色包 [`Huixin-0.5.2-win-x64.zip`](https://github.com/ZeroLeap/Huixin/releases/download/v0.5.2/Huixin-0.5.2-win-x64.zip)。macOS 若首次打开提示「已损坏」或「无法验证开发者」，将 `Huixin.app` 拖入「应用程序」后在终端执行 `xattr -dr com.apple.quarantine /Applications/Huixin.app`（或在「系统设置 → 隐私与安全性」中点击「仍要打开」）即可正常启动。请仅从本仓库官方 Release 下载并核对 [`SHA256SUMS.txt`](https://github.com/ZeroLeap/Huixin/releases/download/v0.5.2/SHA256SUMS.txt)。详见 [桌面发行说明](docs/Huixin-桌面发行.md)。

---

## 为什么选彗心 · 核心能力全景

| 能力维度 | 彗心如何解决真实开发痛点 |
| --- | --- |
| **多 Agent 冷静并排协同（不眼花）** | 同屏 2–3 个智能体并排分栏对照推进，随时切换专注单栏；支持团队群聊、角色分工与 `@成员` 接力交接，信息层次克制清晰、长任务久看不眼花。 |
| **跨会话 / 跨团队 ID 协同** | 每个会话与团队均可一键复制规范 ID（`s_...` / `sp_...`）；在输入框粘贴 ID 或键入 `@ref:` 生成优雅引用胶囊，发送后气泡自动呈现为精致内联引用标签；Codex、Claude、Antigravity 与 Pi 全引擎均可通过内置工具按预算脱敏读取 peer 上下文并防提示注入。 |
| **已有历史对话无缝同步** | 自动在用户本机只读索引 Codex、Claude Code、Antigravity、Cursor 与 Gemini CLI 的已有对话记录，无需重头交代背景，直接续聊、分叉或跨会话引用。 |
| **右栏全能工作区** | 集实时代码预览、统一 Diff 审阅、高危操作审批防误删、**一键撤销与快照恢复**、内置浏览器可视化核对与内置交互终端于一体，改动与验收闭环完成。 |
| **跨引擎主动记忆 & 定时任务** | `L0 → L1 → L2 → L3` 主动记忆分层沉淀长期偏好与项目约定，经 L1 审核后跨全部 AI 引擎自动生效；定时任务支持每日/工作日/每周/间隔自动巡检，关闭窗口仍可在后台按时执行。 |
| **本地离线流式 & 高精度语音输入** | 内置可插拔 **sherpa-onnx + Streaming Paraformer int8** 中英双语离线引擎，本机 CPU 实时边说边逐字上屏、永久免费且音频零外传（支持国内镜像优选与空闲自动卸载）；亦可随时切换 **硅基流动 SenseVoiceSmall、Groq Whisper Turbo、本机 whisper-server** 或自定义 OpenAI 兼容接口，口述长需求与专业术语轻松上屏。 |
| **SSH 远程开发 · 插件与生态管理** | 内置 SSH 远程工作台直连开发机，并在同一入口统一管理自定义插件、Skills 技能库、系统提示词与 MCP 服务。 |
| **手机端远控审批 & 自建云中继** | 离开工位也能通过手机查看多智能体进度、审阅操作并批准执行或追加指令；支持完全私有化自建 `remote/` 中继，掌握全部数据链路。 |
| **本机优先安全 & 4 步零门槛引导** | 零中转上传、Windows DPAPI / macOS 钥匙串加密存储凭据、打包版默认开启本机服务随机鉴权与插件沙箱隔离；首次启动提供 4 步引导自动识别本机 AI 凭证与渐进式第三方模型接入。 |

---

## 核心特性图文展示

### 1. 多 Agent 冷静并排协同（不眼花）

同一个项目下，不必在多个命令行窗口间来回切换。你可以把 **Antigravity、Codex、Claude Code、Grok、Kimi、Gemini CLI** 以及任意第三方 API（经由内置 **Pi SDK**）编排为同一团队中的不同角色 —— 一位统筹前端、一位审查后端、一位复核架构。彗心的并排双栏/多成员视图以低噪对比度、克制留白与清晰顶部成员栏控制视觉负荷，既可并排对照推进与 `@成员` 接力交接，又能随时切换单栏专注阅读，长时间协同也不眼花。

![多 Agent 冷静并排协同与团队双栏工作流](docs/images/team-collaboration.png)

*团队并排模式：清晰的多选成员栏、冷静高可读性的双栏分屏对话、角色职责徽章与结构化 `@成员` 接力交接。*

---

### 2. 跨会话 ID / `@ref:` 优雅协同，打破对话孤岛

在任意会话或团队菜单中一键复制 ID，粘贴到另一条对话输入框，或直接输入 `@ref:` 搜索选取其他会话与团队。附加的引用以精致胶囊展示在输入栏上方，`@ref:` 浮层自动避让不遮挡已选胶囊；消息发出后自动渲染为紧凑的**内联引用标签**（告别冗长原始标记），所有引擎（含 Pi SDK）均可调用 `huixin_session_list` / `huixin_session_read` 在密钥自动脱敏与不可信数据围栏保护下读取目标上下文。

![跨会话 ID 与 @ref 优雅引用胶囊及内联消息标签](docs/images/cross-session-collab.png)

*发送气泡中的优雅内联引用标签、AI 基于跨会话读取生成的对照汇总，以及无遮挡的引用胶囊与 `@ref:` 搜索浮层。*

---

### 3. 跨引擎主动记忆、定时任务、SSH 与完整工作台生态

彗心不只是聊天套壳，而是面向长周期工程的完整本机工作台：
- **跨引擎主动记忆**：自动提炼个人偏好与项目规范进入 L1 待审核队列，审核通过后跨 Codex、Claude、Antigravity、Pi 等全部引擎统一注入，不再反复叮嘱同一规则；
- **定时任务**：配置每日/周期巡检与汇报任务，配合独立后台守护进程与系统级调度，关闭窗口同样按时执行；
- **全能工作台生态**：左侧导航直达 **SSH 远程开发工作台**、**插件 / Skills / MCP 编排**、**语音输入**、**内置浏览器**、**一键撤销与快照恢复**，以及 **手机端远控审批**。

![跨引擎主动记忆、定时任务、SSH、插件与手机远控生态工作台](docs/images/workspace-tools.png)

*跨引擎主动记忆（`L0 → L1 → L2 → L3` 审核流）与完整生态侧栏：工作台、定时任务、SSH 终端、主动记忆、插件与 MCP、手机远控一屏直达。*

---

### 4. 本地离线实时流式 & 高精度语音输入，张口即发复杂需求

面对长篇架构设计、评审意见或复杂多步提示词，不必逐字敲击键盘。彗心内置双模式语音输入，并与首页及对话输入框的麦克风按钮及快捷键无缝联动：
- **本地离线实时流式（推荐）**：按需一键安装托管插件（**sherpa-onnx v2.0.4 + Streaming Paraformer int8** 中英双语模型），自动优选国内 `hf-mirror` 镜像源，在本机 CPU 上完全离线推理、边说边逐字上屏，永久免费且音频绝不外传；支持调节 CPU 推理线程数、设置空闲自动停止释放内存，并支持状态自检与离线模型导入；
- **高精度 OpenAI 兼容接口（备选）**：同一界面一键切换 **硅基流动（SenseVoiceSmall）**、**Groq（Whisper Turbo）**、**本机 whisper-server** 或自定义 OpenAI 兼容转写接口，支持录完转写与失败重试，API 密钥仅保存在操作系统受保护凭据库中。

![深色曜石主题下的本地离线实时流式与高精度语音输入设置](docs/images/voice-input.png)

*语音输入设置（深色曜石主题）：本地离线实时流式（`sherpa-onnx + Streaming Paraformer int8`）与 OpenAI 兼容高精度接口一键切换，集成镜像优选、线程调节、空闲自动停止与交互习惯配置。*

---

### 5. 原生历史对话自动同步，无缝衔接不重头开始

已经在 Codex、Claude Code、Antigravity、Cursor 或 Gemini CLI 里推进到一半的项目，无需在彗心里从零复述上下文。彗心可在你的本机只读扫描并索引各原生客户端的历史会话，按项目文件夹归类呈现，支持直接继续对话、分叉探索或作为跨会话引用来源。

![原生历史对话自动同步流程](docs/images/history-sync.png)

*全流程仅在本机只读扫描与索引，支持一键重新扫描与侧栏历史同步开关。*

---

### 6. 4 步零门槛新手引导 & 本机 AI 凭证一键识别

首次启动彗心时，4 步引导向导会自动检测本机已登录的 AI CLI 凭证（Antigravity / Gemini、Codex / GPT、Claude Code、Grok、Kimi、Gemini CLI），明确标注「仅本地读取」，支持按需勾选启用、取消勾选或忽略任意引擎，也可在同页展开直达第三方 API 接入。所有检测和凭据存储均严格停留在用户本机，绝不上传至任何中转服务器。

![4 步首次启动引导与本机 AI 凭证一键识别](docs/images/onboarding-credentials.png)

*清晰对齐的本机引擎识别卡片、透明的仅本地读取声明，以及可展开的第三方 API 快捷入口（随时可在设置中重开引导）。*

---

### 7. 渐进式第三方模型接入（DeepSeek / Kimi / GLM / OpenAI / Anthropic）

没有订阅海外 CLI 会员同样可以完整使用彗心。模型来源设置采用三段式渐进展开设计：第一步选服务商预设自动填充协议与地址并折叠为摘要，第二步填写 API Key（附本地钥匙串/DPAPI 加密说明），完成后自动展开第三步模型目录发现与可选高级参数；已保存的来源以紧凑卡片呈现并支持原地平滑展开。

![浅色瓷白主题下的渐进式第三方模型来源配置](docs/images/model-sources-progressive.png)

*浅色瓷白主题展示：三段式收起/展开流程告别冗长表单，API Key 仅通过操作系统受保护存储加密持久化。*

---

## 本机架构与安全边界

- **Local-First 零上传**：对话记录、项目配置、主动记忆、定时任务与密钥全部保存在用户本机数据目录，不经过任何彗心云端服务器（详见 [PRIVACY.md](PRIVACY.md)）。
  - Windows 正式桌面版数据目录：`%LOCALAPPDATA%\Huixin\standalone\data\`
  - macOS 正式桌面版数据目录：`~/Library/Application Support/Huixin/standalone/data/`
- **操作系统级凭据保护**：Windows 使用 CurrentUser DPAPI 与 Windows 凭据管理器；macOS 使用 Keychain Services 托管主密钥并结合 AES-256-GCM 认证加密持久化，重启不丢失。
- **默认开启本机服务鉴权**：打包桌面版仅监听回环接口随机端口，默认启用每启动 256-bit 随机鉴权令牌（`X-Huixin-Token` 与一次性引导签发的 `HttpOnly; SameSite=Strict` Cookie）、严格 Host 端口校验、响应 CSP 安全头与第三方插件 `<iframe>` 沙箱隔离。
- **实验性功能默认关闭**：高风险的 Antigravity Google OAuth / Refresh Token 批量管理在公开发行版中默认关闭且不内置第三方 OAuth 密钥，优先使用官方 `agy login` 本机 CLI 绑定。

---

## 功能指南

| 使用场景 | 文档 |
| --- | --- |
| 桌面发行包构建、签名、数据路径与本机验证 | [桌面发行说明](docs/Huixin-桌面发行.md) |
| 管理项目、找回重命名或移动后的对话 | [项目管理与重新关联](docs/Huixin-项目管理.md) |
| 编排多智能体团队、共享技能与任务交接 | [共享资源与团队能力](docs/Huixin-共享资源与团队能力交接.md) |
| 安装本机插件与配置 MCP 工具 | [插件管理与授权](docs/Huixin-插件管理与授权.md) |
| 语音输入、SSH 远端工作台与跨引擎主动记忆 | [语音输入](docs/Huixin-语音输入.md) · [SSH 工作台](docs/Huixin-SSH与记忆工作台.md) · [跨引擎主动记忆](docs/Huixin-跨引擎主动记忆.md) |
| 手机端远程查看进度与处理审批 | [自建远控中继](remote/README.md) · [Flutter 客户端](mobile/flutter/mh_remote/README.md) · [Android 网页壳](mobile/android/README.md) |

---

## 开发者本地调试与桌面构建

面向仓库贡献者与二次打包场景（需 **Node.js 24+**；前端采用原生 JavaScript 与 CSS，根目录无需 `npm install`）：

### 构建正式桌面发行包

```sh
npm run build:windows     # 构建 Windows x64 免安装桌面目录
npm run build:installer   # 生成 Windows NSIS 安装程序（Huixin-0.5.2-Setup-x64.exe）
npm run build:macos       # 构建 macOS arm64 / x64 .app（支持 .zip 与 .dmg）
```

### 语法检查、回归测试与源码归档

所有基础测试均在临时目录使用合成数据运行，无需真实模型密钥、外部网络或个人数据：

```sh
npm run check
npm run test:smoke
```

如需运行 Pi SDK 回归、源码态第三方模型接入或真实 Chrome E2E 界面测试，按锁文件安装对应子目录依赖（详见 [runtime/pi/README.md](runtime/pi/README.md)）：

```sh
npm ci --prefix runtime/pi --ignore-scripts --no-audit --no-fund
npm ci --prefix tools --ignore-scripts --no-audit --no-fund
```

导出干净的公开源码归档（自动执行白名单过滤、敏感凭据扫描与依赖锁核验，需 Python 3.10+ 与 Git）：

```sh
python tools/export-source.py --check
python tools/test-export-source.py
npm run release:source
```

### 贡献者本地调试核心服务

仅用于源码开发与调试时，可运行 `npm start` 启动前台核心服务（默认监听本机回环端口 `127.0.0.1:8787`，调试数据独立存放于 `.artifacts/app-data/`，与正式桌面版数据目录完全隔离，按 `Ctrl+C` 停止）。完整测试矩阵与发布复核清单详见 [PROJECT.md](PROJECT.md)；提交 Issue 时请使用合成项目复现，切勿附带真实密钥、账号信息或私有业务源码。

---

## 商业授权与联系

版权归属 **彗心（Huixin）项目组**（Source mark: `HX-5F9C-27AD-81E6`）。

- **个人非商业使用**：免费获取、运行、修改与按协议分享，详见 [LICENSE](LICENSE)。
- **商业或单位使用**：公司、团队、机构内部使用、客户交付、商业产品集成或再分发须事先取得书面授权（当前版本不设内置付费墙），详见 [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md)。
- **官方商业授权联系邮箱**：**[haywoodw04@gmail.com](mailto:haywoodw04@gmail.com)**（亦可联系原始 GitHub 仓库维护者或提交 [GitHub Issues](https://github.com/ZeroLeap/Huixin/issues)）。
- **交流与商务联系 QQ**：`3811972301`（添加请备注「彗心交流」或「商业授权」）。
- **本机隐私与安全说明**：详见 [PRIVACY.md](PRIVACY.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
