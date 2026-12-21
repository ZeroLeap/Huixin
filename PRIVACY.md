# 彗心（Huixin）隐私与本机数据安全声明

> 维护主体：**彗心（Huixin）项目组**  
> 联系邮箱：**[haywoodw04@gmail.com](mailto:haywoodw04@gmail.com)**  
> 适用范围：彗心源码运行版及 Windows / macOS 桌面发行版

---

## 一、核心原则：Local-First（本机优先）

彗心是一款完全在用户本机运行的桌面多智能体工作台。

- **零云端中转与零遥测收集**：彗心项目组不运营对话云存储服务器，**不收集、不上传、不分析**你的源代码、对话记录、提示词、项目路径、本地记忆或账号凭据。
- **无需注册彗心账号**：软件开箱即可在本地运行，不强制绑定手机号、邮箱或第三方账号。

---

## 二、本机保存的数据及存放位置

你在使用彗心过程中产生的数据均保存在本机受限目录中，不会混入程序安装目录：

| 运行方式 | 默认数据目录 |
| --- | --- |
| Windows 正式桌面版 | `%LOCALAPPDATA%\Huixin\standalone\data\` |
| macOS 正式桌面版 | `~/Library/Application Support/Huixin/standalone/data/` |
| 源码运行（`npm start`） | 仓库内 `.artifacts/app-data/` |
| Windows 本地启动脚本（`打开彗心.cmd`） | 仓库内 `.mh-local-app/data/` |

本机保存的内容包括：工作区与项目关联信息、会话消息记录、团队配置、定时任务配置、主动记忆条目以及本地界面偏好设置。

---

## 三、凭据与 API Key 保护机制

1. **系统级加密存储**：
   - 你在「模型来源」「语音输入」或账号管理中输入的 API Key 与敏感令牌**绝不以明文写入** `sources.json`、`state.json`、`voice-config.json` 或前端存储中。
   - **Windows**：通过当前用户作用域的 Windows DPAPI 与 Windows 凭据管理器加密保存。
   - **macOS**：通过 macOS 钥匙串（Keychain Services）托管主密钥，结合 AES-256-GCM 认证加密保存于本机隔离目录。
2. **本机已有 AI CLI 与历史对话发现**：
   - 彗心可在本机检测已安装的 AI CLI（如 Codex、Claude Code、Gemini CLI、Grok、Kimi、Antigravity 等）并索引本机已有的历史对话，方便你无缝衔接继续工作。
   - 所有检测与读取操作**仅发生在你的本机**，不会向彗心项目组发送任何数据；你可以随时取消勾选、解绑或移除任何来源。
3. **本机进程与接口安全边界**：
   - 彗心本地服务仅监听本机回环地址 `127.0.0.1`，不对外网开放。
   - 正式打包桌面版默认启用每启动随机鉴权令牌（`X-Huixin-Token` 与 `HttpOnly; SameSite=Strict` 会话 Cookie）、严格 Host 校验、CSP 安全头与第三方插件 `<iframe>` 沙箱隔离。
   - 跨会话 AI 协同工具（`huixin_session_list` / `huixin_session_read`）默认在传输上下文前对常见密钥、Token、私钥与鉴权头执行自动脱敏，并将引用内容标记为不可信参考数据。

---

## 四、第三方模型与外部服务的数据流向

当你主动配置并触发以下外部能力时，相关请求会由**你的本机直接发往对应第三方服务**：

- **AI 模型与原生 CLI 服务商**（如 OpenAI、Anthropic、Google、xAI、Moonshot、DeepSeek、智谱 GLM 或你自行填写的 OpenAI/Anthropic 兼容端点）；
- **云端语音识别服务**（仅当你主动切换到 OpenAI 兼容云端语音接口时；若使用本机离线语音模型则完全不出网）；
- **自建远控中继与手机端**（仅当你主动配置并开启自建 `remote/` 中继连接时）；
- **可选的公开版本更新检查**：当你保留开启「启动时自动检查新版本」或主动点击「检查更新」时，应用仅以只读方式请求公开的 `https://api.github.com/repos/ZeroLeap/Huixin/releases/latest` 接口获取最新版本号与发布说明（仅发送标准 `User-Agent: Huixin/<版本号>`，**不附带任何用户标识、机器码、项目路径、会话或统计遥测数据**）。你可随时在「设置 → 关于」中关闭自动检查。

上述外部请求所涉及的提示词、代码片段或音频数据，受你所选择第三方服务商的隐私政策与服务条款约束。请在向外部模型发送内容前，自行确认相关文件与业务数据符合你所在组织的合规要求。

---

## 五、高风险实验性功能说明

部分面向进阶用户的实验性功能（例如 Antigravity 的 Google OAuth / Refresh Token 批量管理）在商业与公开发行版本中**默认关闭**，且**不内置第三方 OAuth 密钥**。仅当用户明确知悉潜在第三方服务条款风险并主动开启与配置后才会生效；你可以随时一键关闭并清除已存条目。

---

## 六、你的数据控制权

你可以随时完全掌控本机数据：

- 在设置页中随时移除单个模型来源、清除语音 API Key、解绑账号或删除记忆与定时任务；
- 卸载 Windows 桌面版或移除 macOS `Huixin.app` 默认保留个人数据目录以防误删；如需彻底清空全部本地数据，可直接删除上述数据目录并在系统凭据管理器 / macOS 钥匙串中移除 `Huixin` 相关条目。

如对本声明或安全实践有疑问，请联系 **[haywoodw04@gmail.com](mailto:haywoodw04@gmail.com)**。
