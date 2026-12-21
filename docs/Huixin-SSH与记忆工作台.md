# 彗心 SSH、记忆与对话工作台

## 在聊天中选择主机

输入栏可以选择已录入的主机，正文支持 `/ssh 别名` 和 `/ssh 地址`。聊天选择只附加本轮主机资料，不建立连接，不授予远端操作权限。下文的工作台连接、文件提案和写回仍有独立的绑定与确认流程。

- `POST /api/ssh/hosts/save` 和 `POST /api/ssh/hosts/remove` 要求本机同源与可写存储。`ssh-hosts.json` 限 64 条、512 KiB，采用原子替换，损坏时保留原件并报错。连接表单可引用本机已发现的密钥文件名。禁止保存密码、私钥内容或在备注等公开字段中填写凭据。格式检查不能识别任意无标记秘密。
- 从 `GET /api/ssh/discovery` 的 `catalog[].id` 选择主机，使用 `sshHostIds` 数组提交。活动连接提供独立的聊天目录标识，切勿把终端用的 `connectionId` 作为聊天引用。旧客户端需刷新主机目录。单次最多关联 8 台。未知主机返回 400 `SSH_HOST_NOT_FOUND`，歧义返回 409 `SSH_HOST_AMBIGUOUS`，可以通过选中具体目录项消歧。
- HTTP 入队时核验引用，保存目标摘要。派发和排队转插话再次核对，资料变化时报告 `SSH_TARGET_CHANGED`，需重新选择。重复请求必须保持相同主机选择与协作模式。撤回返回所选目录 ID 和模式，客户端依据当前目录恢复标签。
- 分段点名中，正文里的主机及其对应标签只分给对应段，纯工具栏选择共享给本次收件人。工作流只使用用户目标与明确选择的主机。角色职责、步骤模板、自动交接、引用与代码示例不能代为选择主机。模型输入只附白名单资料，聊天消息不回填展开的主机数据。用户自己写入正文的内容仍会进入正常历史。

## 使用入口

| 入口 | 操作及数据归属 |
| --- | --- |
| 左侧「SSH 与隧道」 | 选择已有主机或输入地址，再连接。待机只发现主机和密钥名称。连接后可按需查看 CPU、内存、磁盘和网络，打开一项走势图、终端或 SFTP 文件列表。 |
| 个人对话输入框「+」→ 连接服务器 | 手动选主机后，输入框才显示 SSH 快捷按钮。绑定限于当前个人对话和本次连接，群聊保留左侧独立 SSH 工作区。点顶栏状态可以在右栏打开终端或文件。「让 Agent 分析指标」将带主机与时间的样本放入草稿。「让 Agent 编辑」取选中文件的完整文本，用户核对差异并确认后写回。 |
| 左侧「记忆与知识库」 | 可新建 Markdown、查看反向引用与交互图谱。挂载直接编辑原 Vault。导入在应用数据目录中建立独立 Markdown 副本。遇到并发保存冲突，编辑器会保留草稿。 |
| 设置 → 通用 → 全局提示词与记忆 | 档案在 `~/.mh-local-app/system-prompts/`。可停用、全局启用、限定引擎或限定项目。文件有独立版本，外部编辑后下一轮重新读取。 |
| 对话右栏「+」 | 可输入项目文件名、路径或网址。四张卡分别打开侧边聊天、变更、终端和文档。新建页面有四种模板。多窗口编辑使用版本检查，冲突后可核对并合并。副对话有独立会话 ID。 |

## 后端与协议

- SSH 与隧道由 `/api/ssh/*` 管理。OpenSSH 负责私钥认证，客户端启用已知主机指纹校验。连接与转发握手需要远端 POSIX shell，资源采样依赖 Linux 的 `/proc` 与 `df`。终端支持按键和基本 VT 显示，SSH 视口目前固定为 80×24。TCP 支持本地与反向转发。实际远端监听范围由服务端配置决定。HTTP 反向代理把本地回环入口接到选定远端主机的固定 HTTP 端口，可指定路径前缀。[OpenSSH 监听配置](https://man.openbsd.org/sshd_config#GatewayPorts)
- `/api/sessions/:id/ssh/*` 校验会话、主机绑定、文件路径及修订版本。写回需要远端 SFTP 支持原子重命名。若重命名请求已发送而回执丢失，应重新预览以确认远端内容。独立远端写入者仍可能在最后一次复核与重命名之间修改文件。绑定与未提交的远程编辑草稿随进程退出释放。
- `/api/system-prompts` 返回适用范围和传输角色。Pi 1.4.0 使用原生系统消息的独立段落。Antigravity 在 ACP v1 握手明确声明支持系统提示词追加且支持恢复会话时，在新建或恢复原会话时传入档案。其他情况使用用户文本。Codex 通过 `turn/start` 的用户输入，Claude 与 Gemini 通过 ACP 的 `session/prompt` 用户文本传递档案。已批准记忆按用户级参考数据传入。[主动记忆分层及接口](Huixin-跨引擎主动记忆.md)
- `/api/memory/vaults/*` 提供挂载、导入、目录树、笔记、反链及图谱。单笔记上限为 1 MiB，单次图谱或导入读取上限为 64 MiB。含歧义及未解析的链接在图谱结果中可区分。
- `/api/sessions/:id/panel/pages` 管理带版本的页面。独立文件位于应用数据目录的 `panel-pages/`。归档保留，永久删除会话时一并回收。终端、浏览器和 SSH 各自跟踪会话归属及关闭状态。Windows 本地终端使用 ConPTY，浏览器的视口、元素选取和截图沿用现有受管浏览器。
- Antigravity 对话可以在首行输入 `/swarm 任务`，也可以在已有正文的任一后续行单独写 `/swarm` 或 `／swarm`。后端只在发给 ACP 时把命令放到最前面，前后正文保持原顺序，对话记录保留原文。后续行中的行内提及、带参数的示例、引用和代码块不触发蜂群。蜂群任务须另起一轮，群聊中须单独选择一位 Antigravity 成员。发送前按本次 ACP 会话实际声明的命令校验。未声明时可在右栏终端选择 Antigravity CLI 并在该终端输入命令。蜂群看板需在原 CLI 会话中查看。[多行命令测试](../app/tests/swarm-multiline.test.js) · [Google Swarm 文档](https://antigravity.google/docs/swarm)

普通个人对话在提交时固定当前 SSH 目标。引擎收到主机名、端口和工作台允许的操作说明。已排队任务在启动前遇到主机切换会失败，用户可核对主机后重新提交。交互式终端由用户操作，Agent 可分析选定的指标、为选定文件提出修改。

在群聊草稿里换行输入 `/sw`，选择「/swarm · Antigravity」即可保留正文和附件，并选定接收命令的成员。点击发送后开始派发。

群聊主成员只出现在成员栏。子智能体列表显示成员派出的受管子任务和引擎已上报的原生派发记录，可点击查看对应回执。Antigravity 工具返回标明子代理 ID 的清单后，彗心会更新对应行。仅返回工具名或调用次数时，子代理数量仍待确认。侧边聊天也有独立标记，子代理计数排除这类副对话。

群聊窗口订阅 `/api/sessions/:id/events?patch=1&childPatch=1` 时，各成员的首次更新会送达完整快照。后续 `child-session-patch` 事件携带该成员的会话 ID、基准修订号、消息顺序和变化的消息。新订阅及传输断档会重新取得快照。旧客户端继续接收完整的 `child-session` 事件。

同一成员上一轮仍在工作时，新消息显示排队或等待启动。实时用时从该轮实际开始执行时计算。已收到正文、工具活动或引擎输出后，连接提示消失。历史回复的完成时间以所属任务为准。缺少可核对状态的旧占位显示待核对。

## SSH 文件通道诊断

指标通过独立的 SSH 命令采样。文件列表与预览按需启动 `ssh -T -s <目标> sftp`，先交换 SFTP INIT 和 VERSION，再操作路径。两者单独认证，指标成功只证明采样连接可用。工作区不会额外发起后台登录探测。可使用 [`ssh -G` 离线解析](https://man.openbsd.org/ssh.1#G)核对该参数顺序，检查是否为 `sessiontype subsystem`、`requesttty false`、`controlmaster false`。

工作区最多保留 8 个连接。每个连接最多同时占用 12 个 OpenSSH 子进程，含保活、指标、终端、文件、隧道及代理实际使用的进程，收到进程关闭事件后释放名额。同连接、同操作、同路径的在途 `files/list` 和 `files/preview` 分别合并。不会缓存已完成的结果，也不跨写回边界复用。草稿读取和写入独立执行。

错误响应沿用 `{"error":"错误码"}`。握手阶段若标准输出提前结束，最多再等 250 毫秒收集 [Node 子进程关闭前](https://nodejs.org/api/child_process.html#event-close)的诊断。只转为固定错误码，不返回 OpenSSH 原文、远端横幅、用户目录或密钥路径。已收到的协议状态和写回结果未知优先，禁止自动重发写入。

| 可见错误码 | 判断依据与下一步 |
| --- | --- |
| `openssh_client_missing`、`openssh_client_start_failed` | 本机找不到客户端或启动失败。先检查 OpenSSH 客户端。 |
| `ssh_host_key_untrusted`、`ssh_authentication_failed`、`ssh_too_many_authentication_failures` | 核实主机指纹、账号及密钥选择。远端只需授权对应公钥。 |
| `ssh_channel_limit` | 本机子进程额度用尽，返回 429，未启动新进程。 |
| `ssh_remote_connection_limit`、`ssh_remote_session_limit` | 远端明确报告连接或会话限制，返回 429。[MaxStartups](https://man.openbsd.org/sshd_config.5#MaxStartups) 限同时未认证的连接数，[MaxSessions](https://man.openbsd.org/sshd_config.5#MaxSessions) 限单条网络连接内的会话数。 |
| `ssh_session_rejected`、`sftp_subsystem_rejected` | 前者指远端未允许打开会话通道，后者指 SFTP 子系统请求失败。需核对服务日志与账号策略，不能据此断定配额耗尽。 |
| `sftp_unexpected_output`、`sftp_invalid_packet_size` | 握手头出现文本，或包长非法。核对非交互输出。不会跳过异常字节继续读写。 |
| `sftp_channel_closed`、`sftp_transfer_interrupted` | 前者在握手完成前关闭且缺少进一步证据，后者在握手成功后中断。若反复发生，核对同一时段的服务端日志。 |
| `ssh_operation_timeout`、`ssh_session_closed` | 操作超时返回 504，连接已关闭导致的在途读取中断返回 410。 |

## 主机核验及管理操作

首次连接若提示主机指纹未受信任，应向服务器管理员或控制台取得指纹，再通过本机 OpenSSH 核对并登记。服务器配置保存在用户的 SSH config。连接表单也能临时指定地址。HTTP 代理为每个入口分配独立的 `*.localhost` 主机名，过滤认证与 Cookie 头，适用于无需转发登录态的 HTTP 服务。

### 前端管理操作

| 操作 | 接口与请求体 |
| --- | --- |
| 删除系统提示词 | `DELETE /api/system-prompts`，JSON 含 `name`、`expectedRevision`。 |
| 手动录入事实 | `POST /api/memory/facts/create`，范围和审核规则见[记忆接口](Huixin-跨引擎主动记忆.md)。 |
| 解除挂载或移除导入项 | `POST /api/memory/vaults/remove`，JSON 含 `vaultId`。登记可从 `GET /api/memory/vaults/archived` 找回，向 `/api/memory/vaults/restore` 提交同一 ID 恢复。原 Vault 与导入副本保留。 |
| 删除右栏页面 | `DELETE /api/sessions/:id/panel/pages/:pageId`，JSON 含 `expectedRevision`。版本过期返回 409。 |
| 本地终端 | 向 `/api/sessions/:id/panel/terminals` POST 创建。对返回 ID 使用 GET 读取、POST 传入 `{input}` 或 `{cols,rows}`、DELETE 关闭。 |
| 侧边聊天 | 创建会话时传相同的 `parentSessionId` 和 `panelSideChatOf`。副对话消息和上传附件分别绑定其实际所属会话。 |

## 隔离验证与回退

工作台的 HTTP 接口、重启恢复及访问限制见[工作台回归](../app/tests/workbench-http.test.js)。SSH 和 SFTP 测试使用合成主机及协议进程。跨页、保存和重开见 [workspace-acceptance.test.cjs](../tools/workspace-acceptance.test.cjs)，记忆和 SSH 专项见同目录的 `memory-workspace-browser.test.cjs` 与 `ssh-workspace-ui.test.cjs`。另需按使用环境分别验证 Windows 伪终端、Chromium、真实主机、经授权的 Swarm 推理及安装包。

回退前关闭工作台内的终端、代理与 SSH 连接。配套切换服务端路由、前端入口及对应模块，保留个人提示词、知识库、右栏页面和记忆文件。挂载的 Vault 与已经确认的远端文件修改需分别按文件历史处理。
