# 彗心插件管理、探测和账号接入

## 从空白工作台开始

公开源码提供插件宿主和管理界面，不附带个人插件、登记表或快捷键。新工作区的「拓展插件」菜单只有管理入口。只安装你核对过来源和启动命令的插件。本机扩展可能以当前用户身份运行代码。

| 能力 | 入口和作用 |
| --- | --- |
| 侧栏拓展插件 | 从「拓展插件 → 管理与新增拓展插件」导入本机 Sidecar 或登记 Web 页面。管理接口见 [extensions-http.js](../app/lib/extensions-http.js)。 |
| 自定义插件和应用 | 通过清单提供指令、能力说明和启动入口。导入清单与主动启动应用分开处理。 |
| MCP 服务 | 登记、启用和探测连接。能否实际使用工具，由目标会话和提供方决定。 |

### 本机侧栏拓展

- `GET /api/extensions` 返回已发现和已登记的扩展。可用 `POST /api/extensions/register` 登记本机目录或 Web 页面。使用 `PATCH /api/extensions/:id` 更新状态，使用 `DELETE /api/extensions/:id` 移除用户登记。来源为 `bundled` 的本机目录插件可停用，无法通过登记删除接口清除。
- [宿主](../app/lib/extensions-host.js)从可选的 `extensions/` 目录发现本机插件。本机登记表 `huixin-extensions.json` 位于应用数据目录。发布源码时排除整个插件目录和登记表。
- 插件可通过 `plugin.json` 的 `huixin` 字段提供菜单设置。对于运行目录下的本机插件，也可在 `extensions/.huixin-menu.json` 中按插件 ID 覆盖 `shortTitle`、`icon`、`order` 和 `shortcut`。此文件只能调整已发现插件的菜单，不能创建插件或指定启动命令。
- 快捷键格式为 `["Alt", "Shift", "X"]`，最后一项为单个大写英文字母。启用项之间的重复组合不生效。界面还会避开浏览器快捷键、编辑区、输入法合成和弹窗。实现见 [extensions-ui.js](../v05/js/extensions-ui.js)，隔离用例见 [宿主测试](../app/tests/extensions-host.test.js)和[快捷键测试](../tools/extension-shortcuts.test.cjs)。

## 技能与 MCP 服务

在「插件」里选择「添加」或打开「浏览目录」。预设只填表。手动登记前应确认来源、启动程序、参数和目标地址。登记后在插件详情里可以停用、编辑、测试连接或移除登记。原生会话工具继续通过对应会话诊断。技能来源、指纹和按任务选择见[共享资源与团队能力交接](Huixin-共享资源与团队能力交接.md)。

- 「已登记」表示存在本地配置。一次成功探测只能证明此时握手及所声明清单读取成功，无法证明账号权限、目标引擎支持或实际工具调用成功。
- 安装托管对象为本地 stdio 或远程 HTTP/SSE 的 MCP 配置。安装、同步与刷新不执行该配置，不下载程序。移除只解除彗心登记，不移除第三方软件、CLI 配置、文件、在途会话或供应商授权。市场上的第三方启动命令可能在后续任务中下载程序，使用前应核对包名、发布者、版本及权限。
- 配置只接受 `name`、`transport` 以及本地 `command`、`args`、`envRefs` 或远程 `url`、`headerRefs`。引用将进程变量名或请求头名映射到后端环境变量名。Authorization 引用应提供完整头值。粘贴导入每次只接受一个条目，丢弃明文映射值，再展示拟议的引用名供核对。命令、参数、名称、地址都是公开配置。不要放入密钥，格式检查无法识别任意无特征字符串。
- 认证请求头需要 HTTPS，仅对字面回环地址 `127.0.0.1` 与 `[::1]` 保留 HTTP 兼容。探测对远程连接有更严格的限制。旧表中的明文映射、敏感参数、无效引用等会阻止运行，需重新配置。旧版非回环 HTTP 认证引用应迁至 HTTPS。
- 多成员技能包一次提交所有 ID。缺失、阻塞或存在冲突时应在来源详情核对。停用不取消在途任务。不得把多个引擎的同名配置或相似名称当成同一账号。

## 自定义插件与应用

- `/api/custom-plugins` 和 `/api/custom-apps` 使用 GET 列表、POST 新建、PATCH /:id 编辑或启停、DELETE /:id 解除登记、GET /:id/export 导出。选择能力只为当次任务提供信息。停用后旧选择不可用于新任务。
- `POST /api/custom-plugins/import` 接收本机绝对目录或 JSON 清单。清单上限 512 KiB，顶层 `SKILL.md` 上限 128 KiB。拒绝链接、异常文件与损坏的清单，任务读取时再次检查。纯 JSON 不自动绑定清单中的本机目录，需在编辑时另选。导入前请核对来源，选中的指令会进入模型上下文。
- `POST /api/custom-apps/:id/launch` 仅允许启动已启用的应用，停用返回 409。桌面命令与参数分开传，工作目录使用本机绝对路径。批处理限制特殊字符，快捷方式不接受附加参数。Web 地址只接受不含内嵌凭据的 HTTP(S)，启动体用 `{}`。进程启动回执不能证明目标程序可用。仅登记可信程序，启动后程序具有本机用户权限。
- `POST /api/system/browse-file` 要求本机同源、无查询串、JSON 对象和 4 KiB 以内的请求体，`filters` 可选 `exe`、`json`、`all`。无 Origin 或参数错误不会打开选择框。
- 自定义清单由项目存储写者同步读改写，同目录原子替换。损坏或未知版本清单拒写并保留原件，修复前先备份。单写者保护不覆盖其他程序直接编辑 JSON 的行为。

### 自定义插件斜杠指令

启用插件后，`GET /api/commands?engine=codex` 和 `engine=group` 等入口会列出 `commands[]` 里的指令。目录行提供 `source: "custom-plugin"`、`kind: "workflow"`、`execution: "prompt-plugin"`、`pluginId`、`pluginName`、`name`、`description` 和可用性字段。目录不包含指令模板、目录路径或 MCP 配置。

- 在 `POST /api/sessions/:id/tasks` 或 `POST /api/sessions/:id/steer` 的普通 `text` 中提交 `/polish 调整第二段` 这样的指令。指令名限 1 至 64 个英文字母、数字、下划线或连字符，忽略大小写。只认用户本轮正文开头的完整指令，群聊允许前置收件人。分轨分别解析各自的正文。无需传 `command`、模板或插件 ID。
- 参数留在用户原文中。模型同时收到所选插件的说明、指令和当前命令模板。模板不会再次解析为斜杠命令，不会自动启动应用或启用关联 MCP。原文和公开任务记录不附加模板。模型可能引用收到的内容，只应安装可信插件。
- 客户端剥去外层命令后若需保留字面正文，例如 Codex 的 `/plan /polish 示例`，向任务或插话接口一并传 `literalBody: true`。该标记只关闭本次插件指令解析，保留计划模式、SSH 和用户显式选择的资源。重试时保持请求编号与标记一致，重复编号切换解析方式返回 409。
- 内置指令、别名与当前已声明的原生命令优先。多个启用插件声明同名指令时，目录将其标为不可用，提交返回 409 和 `PLUGIN_COMMAND_AMBIGUOUS`。插件与原生命令冲突时返回 `PLUGIN_COMMAND_CONFLICT`。目录不可用时返回 `PLUGIN_COMMAND_UNAVAILABLE`。
- 队列只保存指令绑定摘要。派发前复核插件版本及实际读取的 `SKILL.md` 内容。停用、卸载或修改后，旧绑定会报 `PLUGIN_COMMAND_CHANGED`。修改排队消息时可以修改参数，切换命令请撤回后重发。已经送达的请求仍可按原编号取回回执。

在隔离用户目录运行 `node --test app/tests/custom-plugin-commands.test.js` 可验证本机 HTTP 目录、单聊、群聊分轨、插话重试、排队编辑、目录冲突及插件变更。测试使用临时清单和模拟引擎。

## MCP 登记和目录识别

自动发现项使用 `POST /api/library/mcp/:id/configure`。手动托管项使用下表带 `revision` 的编辑接口。未知字段返回 400，同名覆盖或误用托管入口返回 409。检测键及来源 ID 均按不透明串原样回传。项目 TOML 的 `env_vars` 只展示待核对的引用名，需确认配置后才可用。不能安全识别的 TOML 语法不会作为已就绪的启动配置。相同指纹的镜像保留多条来源记录，不重复计算内容冲突。不同 MCP 名称即便命令相同也独立登记。

## MCP 与技能管理接口

写请求要求本机回环、监听端口和一致的 Origin。请求体为 JSON，拒绝查询串。表中的 ID 取自 `GET /api/library` 的 `groups[].id`，手动托管的记录另有 `revision`。重新安装获得新的 ID。

| 请求 | 输入及结果 |
| --- | --- |
| `POST /api/plugins/install` | 直接提交一份 MCP 配置，最多 64 KiB。新登记返回 201。同名返回 409，禁止覆盖。 |
| `PATCH /api/plugins/:id` | `{revision,config}`，不能改名。保存后保留启用偏好。 |
| `DELETE /api/plugins/:id` | `{revision}`，仅移除核对过的手动登记。 |
| `POST /api/mcp/:id/probe` | `{revision,confirm:true}`，只接受已启用且可用的手动登记。返回 `id,revision,transport,version,elapsedMs,supportsTools,tools`，工具数组只含名称。 |
| `PATCH /api/library/skills` | `{ids,enabled}`，1 至 1024 个唯一 ID。全部校验后一次替换技能登记文件。 |
| `PATCH /api/library/:kind/:id` | `{enabled}`，单条开关。启用前校验可用性和阻塞状态。 |

两份登记文件各自用同目录临时文件、刷盘和重命名提交。没有跨文件事务。旧的 `POST /api/mcp` 仍按名称新增或更新手动配置，`DELETE /api/mcp/:name` 保留按名称移除的兼容行为，旧接口没有版本比较。新版界面只走带防覆盖检查的托管写接口。配置版本绑定登记内容和偏好，不证明本地二进制或环境变量值未变化。

探测依照 [MCP 生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)、[传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)和[工具清单](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)，仅使用初始化、初始化完成通知和分页列举工具。未声明工具能力时明确返回 `supportsTools:false`。不调用工具，不应答反向请求，不向前端转发远端正文、描述、会话头或错误原文。

- HTTP 探测仅支持公网 HTTPS 默认端口，固定本次已检查的 DNS 结果，验证 TLS，不跟随重定向。支持 Streamable HTTP 的 JSON 和事件流响应。旧式独立 SSE 传输使用原生诊断。HTTP 会话标识只用于本次探测，连接关闭后由服务端管理过期。
- 本机探测要求已安装程序的绝对路径，Windows 仅接受本机 EXE，拒绝常见包管理器和 shell 入口。使用最小环境、临时工作目录、独立管道，不经 shell。程序仍拥有当前用户权限，启动本身就可能产生副作用，不能保证清除自行脱离的后代进程。请仅确认可信程序。
- 同一登记最多一项，单个后端同时最多三项。超时预算 12 秒，进程退出确认另计。响应累计最多 2 MiB、8 页、512 个工具。无效回执、重复游标、超限和部分结果都按失败处理。关闭对话框、停用、配置变更或移除登记会取消探测。冲突返回 409，忙碌返回 429，远端协议异常返回 502，超时或取消返回 504。

## 账号授权与写操作的设计边界

现有手动 MCP 可由原生适配器直接连接，彗心无法保证逐次拦截其写操作。下述预览与审批流程是面向未来本机代理的设计约束，当前未启用。不要把直连插件标记为已受审批保护。

| 应用 | 首次授权与追加范围 | 必须预览的操作 |
| --- | --- | --- |
| Gmail / Workspace | [Google 桌面授权](https://developers.google.com/identity/protocols/oauth2/native-app)配合 [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)。按需申请 gmail.readonly 和 gmail.send，日历、云盘等按应用分开授权。 | 发件账号、收件人、抄送与密送、主题、最终正文和附件摘要。变动需重审。 |
| Cloudflare | [文档服务器和账户 API](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/)分开配置。市场预设只查文档。管理连接按账户及资源限制权限。 | 部署环境、Worker、构建摘要、路由和 DNS 差异。通用执行工具无法解析实际目标时拒绝。 |
| GitHub | [远程 MCP](https://docs.github.com/en/enterprise-cloud%40latest/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/set-up-the-github-mcp-server)独立授权。自建 OAuth App 的桌面端优先采用[设备授权](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)，不随客户端分发应用密钥。 | 仓库、分支、PR、提交 SHA、操作与目标环境。审批后重新核对 HEAD。 |
| Figma | [远程服务](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/)独立授权，按文件及能力缩小范围。 | 目标团队、文件、节点、发布或编辑差异。 |

1. **回调**。仅允许内置且经核验的提供方配置。后端产生单次随机 state 和 PKCE S256 验证材料，绑定提供方、资源、客户端、当前本机会话及重定向地址。打开系统浏览器，仅监听随机回环端口的指定路径。拒绝 Host 不符、重复参数、过期、重放和发行方不匹配。先消耗 state 再换码，成功、失败、取消或超时均关闭监听。远程 MCP 按[授权规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)校验资源元数据和 PKCE 能力，禁止将令牌转发到其他受众。
2. **托管**。由桌面主进程或受信本机代理持有凭据。Windows 可参考[现有 DPAPI 保护实现](../app/lib/model-sources.js)，插件使用独立目录与账号键，禁止与模型来源共用记录。若使用 [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)，拒绝不可用或 basic_text 后端。无安全存储时不持久化。登记文件仅存不透明账号引用。授权码、令牌和 verifier 不得出现在 URL 日志、SSE、模型上下文或普通 JSON 中。按提供方、账号、资源、权限集和授权版本合并并发刷新。断开时递增版本，丢弃旧刷新结果并请求撤销。
3. **执行**。模型只获得本会话的短期代理句柄，不发供应商令牌。服务端以经审阅的应用和工具名单判定只读，未知工具默认拒绝。高风险操作复用 `relay._waitApproval` 的单次允许和拒绝交互，即使是全权限任务也要逐次确认。预览只在本机短期保留，历史只存操作摘要。授权绑定任务、成员、会话、工具、账号、权限版本、最终规范化参数摘要、一次性随机数和截止时间。发送前再次校验并原子消费。拒绝、过期、停止、变更或重启后旧审批失效。回执不明时先查状态，不自动重发。
4. **上线前验证**。使用模拟授权端及凭据库覆盖跨账号串用、授权取消、刷新竞争、重放、写入前改参、权限降级、停止和响应丢失。获单独授权后再使用专用测试账号，逐家验证读取、预览、拒绝、单次执行和撤销。

## 更名兼容与回退

- 首选 `HUIXIN_DISABLE_SYSTEM_PROXY=1`。旧变量 `MH_DISABLE_SYSTEM_PROXY=1` 继续生效，任一设置为 1 都关闭自动继承。浏览器支持 `huixin_browser`，旧协议键为 `mh_browser`。同一次选择只注入一份。旧版外部登记与新别名冲突时阻止自动替代。在下一轮准备阶段清理已停用的模型绑定，保留用户页面。
- 桌面 ID 使用 `com.huixin.desktop`。显式数据目录优先。默认比较 LocalAppData 下的 `Huixin/standalone` 与旧版 `MH/standalone`，优先选择已有状态或恢复快照的目录，同级优先新目录。开发入口继续使用 `.mh-local-app`，不自动迁移、合并或清空资料。启动和安装入口见[项目导航](../PROJECT.md)。
- Windows 托管按数据目录哈希识别新旧任务。启用托管后，显式同步或编辑启用项会先创建新任务，再清理旧项。两次系统调用不是原子操作，中断可能留下双份任务，需查看同步错误并再次核对。退回仅支持旧命名的版本前，应先在新版停用托管并核实已移除，再在旧版重新同步。
- 回退时配套切换前后端，保留登记文件、旧入口和数据目录。若新旧独立档案同时存在，请显式指定原目录。真实系统任务、数据恢复和账号撤销需单独确认。
