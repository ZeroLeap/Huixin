# Huixin remote protocol v1

One server, one explicitly paired desktop device, one mobile operator. Desktop initiates all connections. Node >= 24; no external dependencies. Run `node remote/server.cjs`; environment `MH_REMOTE_MOBILE_TOKEN`, `MH_REMOTE_DEVICE_TOKEN` (distinct, >=32 characters), `MH_REMOTE_PUBLIC_ORIGIN` (HTTPS origin), optional `MH_REMOTE_PORT` (8790), `MH_REMOTE_HOST` (127.0.0.1), `MH_REMOTE_DATA_DIR`. TLS termination is required. Explicit `MH_REMOTE_INSECURE_LOCAL_TEST=1` permits loopback HTTP tests only.

Mobile same-origin JSON API:
- POST `/remote/pairing/redeem` `{code}` -> `{authenticated:true,csrf}` and the same session cookie. This is the preferred phone login. A code is 10 characters from `A-H J-N P-Z 2-9`, valid for 5 minutes, case insensitive, trimmed only at its ends. Invalid format: 400 `invalid_pairing_code`; unavailable/used/expired/revoked: 401 `pairing_unavailable`; stale device: 409 `device_offline`; >10 attempts/minute per direct source: 429 `rate_limited`. Exact Origin and JSON are required. Code is consumed before cookie creation; simultaneous redemption cannot succeed twice. Codes never go into URLs, settings, logs or snapshots.
- POST `/remote/login` `{token}` -> `{authenticated:true,csrf}` and HttpOnly/SameSite=Strict/Secure session cookie; never persist token in browser.
- GET `/remote/session` -> `{authenticated,csrf?,device:{online,lastSeen}}`.
- POST `/remote/logout` (X-CSRF-Token) -> clears cookie.
- GET `/remote/snapshot` -> `{capturedAt,receivedAt,device:{online,lastSeen},sessions:[{id,title,engine,status,generation,messages:[{id,role,text,status,engine,createdAt,approvals:[],interactionRequests:[]}]}]}`. Empty initially. Only desktop `--sessions` IDs are shared. Bodies are explicitly shared; raw events/config/credentials/answers are excluded. Pending cards expose safe native choice/form schema only; URL and elevated permission interactions require desktop handling.

  The form subset is explicit: an object with at most 50 named properties; basic string, number, integer, boolean, and string-enum arrays; ordinary length/range/count constraints, required fields and `additionalProperties:false` are preserved. Unknown constraints (including `allOf`, `$ref`, `pattern`, `oneOf`, `anyOf`, and `multipleOf`) make the entire card `requiresDesktop:true`; its schema is omitted rather than weakened. Defaults are never uploaded. This flag is monotonic across bridge/server/restart projections and all remote answers (including decline/cancel) are rejected for such a card. Explicit desktop-only/elevated approval flags are also retained as `requiresDesktop:true` and checked by server and bridge. The phone must never infer support merely from missing schema keywords.
- POST `/remote/commands` (X-CSRF-Token) -> 202 `{command}`. Common fields `{clientRequestId,type,sessionId,generation}`. `send` adds `{text}`; `stop` adds nothing; `respondApproval` adds `{requestId,optionId}` OR `{requestId,decision}`; `respondInteraction` adds `{requestId,action,content?}` (form only). `generation` comes from snapshot; IDs bounded to 1..160 URL-safe characters. No arbitrary endpoint/model/path fields.
- GET `/remote/commands/:id` -> `{command:{id,clientRequestId,type,sessionId,status,createdAt,expiresAt,result?}}`. Status queued/leased/succeeded/failed/expired/unknown. Succeeded means Huixin accepted the API action, not model task completion. No command text or answers are returned or persisted. Same clientRequestId + same content reuses receipt; changed content returns 409.

Device Bearer API: POST `/remote/device/snapshot` `{capturedAt,sessions:[...]}` (server reprojects); GET `/remote/device/commands` -> `{commands:[{id,leaseId,expiresAt,...originalCommand}]}` (at most one per poll); POST `/remote/device/results` `{id,leaseId,status:'succeeded'|'failed'|'unknown',result:{httpStatus?,taskId?,code?}}`. Queued expiry 60s, lease 30s; no lease redelivery. Restart, lost result, or ambiguous local POST => unknown, requiring user reconciliation. Server durable metadata ledger contains no payload/answers. Desktop durable receipt journal prevents repeating IDs after restart.

Device pairing: POST `/remote/device/pairing` `{}` -> `{code,expiresAt}` requires a fresh shared snapshot and device Bearer authentication; limited to 10/minute. Issuing a new code invalidates the previous unused code. Only a digest and deadline are retained in server memory. POST `/remote/device/disconnect` `{}` revokes pending codes and pairing-created cookies, marks device offline, expires queued commands and marks leased commands unknown. Legacy token login remains available. If the desktop cannot reach this revocation endpoint, it must report `remote_revoke_failed` rather than claim server revocation; its local bridge is already stopped. Disconnect releases the device credential, so a second disconnect cannot retry remote revocation: restore connectivity, enter the device token to reconnect, then disconnect again. Repeated disconnect preserves the warning. Redeem also requires fresh device presence, so an offline stale code cannot establish a session.

Desktop Huixin API (local loopback and exact local Origin for mutations):
- GET `/api/remote/status` -> `{state,online,lastSyncAt,lastError,serverUrl,sessionIds,credentialRequired}`.
- POST `/api/remote/connect` `{serverUrl,deviceToken,sessionIds}` -> the same status after the initial real sync completes. HTTPS required; loopback HTTP permitted only by trusted startup test configuration, never by request body.
- POST `/api/remote/disconnect` `{}` -> status after stopping/draining the bridge and attempting remote revocation.
- POST `/api/remote/pairing` `{}` -> `{code,expiresAt,serverUrl,mobileUrl}`; the code is absent from GET status and settings.

The desktop manager is `createRemoteControl({dataDir,localUrl,createBridge,getSession,insecureLocalTest,pollMs})`, exported by backend `app/lib/remote-control.js`. `localUrl` is a callback supplying the actual listening loopback origin; `createBridge` is an explicit startup injection or a factory loaded from a fixed trusted deployment path. API callers cannot choose a module path. Methods are `status()`, `connect(body)`, `disconnect()`, `pairing()`, `close()`. It owns the bridge in the Huixin process; no command-line setup is needed after configuration. A serialized operation queue plus a generation guard prevents overlapping replacement bridges. Stop aborts and drains an active tick before server revocation or starting a replacement. It persists only `{serverUrl,sessionIds}` to its independent `connection.json`; restart is disconnected and requires the device token again. It never reads general app credentials or stores the supplied device token. Periodic failures report error/offline and retry with the in-memory connection until explicitly disconnected.

Persistence: server writes the latest explicitly shared projection to `snapshot.json`, and command metadata/HMAC fingerprints to `commands.json`; bridge writes only attempted command IDs to its explicit journal path. A restart retains the last snapshot with its original timestamp and device offline, and marks unfinished commands unknown. Tokens, form answers, schema defaults, raw events and native configuration are not stored in these files. Message bodies are deliberately shared and may contain information the user or model has placed in conversational text; this is not automatic secret detection. Select only sessions intended for server upload. Snapshot request limit is 4 MB, max 20 sessions, last 80 messages per session, each body capped at 16,000 characters. Ledger/journal stop accepting new commands at 2,000 entries rather than silently discarding idempotency history; archive/rotate in a coordinated maintenance window with new pairing credentials. No retention deletion is automatic.

Desktop: `node remote/bridge.cjs --server https://relay.example.com --local http://127.0.0.1:PORT --sessions SESSION_ID,SESSION_ID --journal PATH`; token only in `MH_REMOTE_DEVICE_TOKEN`. Local endpoint must be loopback. Re-fetch target session and check generation/pending request immediately before allowed POST. Generation includes current engine, model, native IDs and latest agent message ID. Send/stop also pass `expectedAgentMessageId` and `expectedEngine` to Huixin's atomic guards; use the Huixin version with those guards. Local Huixin still performs native request/turn validation for approvals/forms. No data directories or credentials are scanned. Poll every 2 seconds. HTTP fixture integration tests: `node --test --test-isolation=none remote/tests/remote.test.cjs`.

Static mobile files served under `/mobile/` from `remote/web/`: index.html, app.js, style.css, manifest.webmanifest and icons (same-origin fixed extensions). CSP permits only own scripts/styles/connect; no inline JS. No CORS. Mobile mutations require exact Origin, JSON and (except login) CSRF; device requests require the distinct Bearer token. Reverse proxy must preserve the configured public Host header. First release has no push notifications, multi-user tenancy, general file transfer or shell proxy.

## v2 App API

以上 v1 路由、Cookie、CSRF、最多 20 个会话/每会话 80 条消息的快照继续兼容；以下规则只扩展原生 App、设备镜像和桌面设置。服务仍是单用户、单工作电脑；执行动作由电脑本机的彗心完成。电脑离线后服务器保留镜像供 App 阅读，但拒绝新执行指令。服务不提供 Webhook 和 FCM 推送。

### 配对、鉴权与吊销

- `POST /remote/app/pair` 无需已有鉴权，请求 `{code,deviceName?,platform?}`；返回 200 `{appToken,app:{id,name,createdAt},device:{name,online}}`。与 v1 兑换共用同一个 10 字符、5 分钟、一次性配对码池，同一来源每分钟最多 10 次尝试，要求电脑在线且快照新鲜。`deviceName` 最多 200 字符，`platform` 最多 40 字符。
- 配对错误沿用 v1：400 `invalid_pairing_code`、401 `pairing_unavailable`、409 `device_offline`、429 `rate_limited`。最多保留 10 个 App；第 11 个配对返回 409 `too_many_apps`，不会挤掉旧 App。
- `appToken` 是 `mha_` 加 32 随机字节的 43 字符 base64url 编码。只在配对成功时返回原值；`apps.json` 仅存 SHA-256 摘要及 App 元数据，摘要比较使用 `timingSafeEqual`。原生客户端应使用系统安全存储保存令牌。服务器重启后令牌继续有效；成功鉴权更新 `lastSeenAt`，落盘可节流到每分钟一次。
- 除 pair 外，所有 `/remote/app/*` 要求 `Authorization: Bearer mha_...`；缺失、格式错误或已吊销统一返回 401 `{error:{code:"app_revoked"}}`。App API 不要求 Origin/CSRF；如请求提供 Origin，仍必须与公开 origin 完全相同。精确 Host、JSON 请求体、无 CORS 和 TLS 要求继续适用。
- 设备 Bearer：`GET /remote/device/apps` → `{apps:[{id,name,platform,createdAt,lastSeenAt}]}`；`DELETE /remote/device/apps/:id` → `{ok:true}`。不返回原令牌或摘要。吊销同时结束该 App 的挂起长轮询，未执行指令变 `expired`、已租出指令变 `unknown`。
- 本机彗心代理：`GET /api/remote/apps`、`DELETE /api/remote/apps/:id`；删除操作仍受本机 Origin 约束。管理接口不写入设备凭据。
- `POST /remote/device/disconnect` 保持 v1 的配对码与配对 Cookie 撤销行为，**不吊销 App 长期令牌**。App 保留镜像读取权限并显示电脑离线。逐个吊销需调用上述 DELETE；全部吊销需先停服务，再以相同 `MH_REMOTE_DATA_DIR` 执行 `node remote/server.cjs --revoke-apps`，完成后退出，再启动服务。不要在服务仍运行时直接修改 `apps.json`；在线进程保留内存注册表。

### 共享模式与两级镜像

桌面 `POST /api/remote/connect` 在原字段之外接受 `shareMode:"selected"|"all"`。省略时共享选择语义仍为 `selected`，只共享 `sessionIds`，仍要求 1–20 个明确 ID。为保持旧调用及 v1 原测试不变，旧请求省略 shareMode 时 bridge 仅运行 v1；需要 App 镜像的客户端必须显式传 `shareMode:"selected"` 或 `"all"`。这是本轮对默认调用的兼容约定。`all` 包含所有未归档会话和团队子会话，自动包含新建会话；按 `lastActivityAt` 倒序取最近 200 个，超限时 `truncated:true`。`GET /api/remote/status` 增加 `shareMode`、`sharedCount`、`truncated`。兼容原 `connection.json`：省略 `shareMode` 视为 selected，保存 selected 时仍省略该字段，只有 all 显式保存；不持久化设备凭据，重启仍需重新连接。

桥接读取本机 `GET /api/sessions?summary=remote&includeChildren=true` 获取白名单摘要，不一次传输全部会话历史；普通 `/api/sessions` 响应不变。摘要包含与原代次算法一致的 generation 和全历史 pending 计数，不返回 rawEvents、execution、nativeIds 或用户消息历史。详情按 rev 单独读取，本机单次响应以流式读取限制为 64 MiB；远端详情再受上述 2 MiB 投影预算约束，超出读取上限会明确失败，不伪造同步成功。

独立 bridge CLI 默认 `--share-mode selected`，也可显式传 `--share-mode all`；selected 继续配合 `--sessions`，all 无需该参数。原来不带该新参数的 CLI 用法继续兼容并尝试上传 v2；工厂调用省略 options.shareMode/protocolVersion 时保持 v1 行为。v2 bridge 同时保留 v1 快照投影：至多 20 个共享会话、各最近 80 条消息；App 完整镜像使用下面的新路由。对旧服务器的新路由 404 会关闭本次 bridge 的 v2 上传。

以下均使用原设备 Bearer，返回 200 `{ok:true}`。`capturedAt` 须与服务器当前时间相差不超过 30 秒；上传仍按白名单重新投影。

| 方法与路径 | 请求与限制 |
| --- | --- |
| `POST /remote/device/index` | `{capturedAt,sessions:[摘要],truncated?,excludedSessionIds?}`；最多 200 个不同摘要 ID；excludedSessionIds 是本地仍存在但不在本次共享范围内的 ID 数组，不得与 sessions 重叠，请求体合计最多 1 MiB |
| `POST /remote/device/sessions/:id` | `{capturedAt,session:{摘要字段,executionMode,effort,messages}}`；路径 ID 与正文 ID 相同，且必须在当前共享索引中；请求体最多 2 MiB，否则 413 `too_large` |
| `POST /remote/device/meta` | meta 对象（也接受 `{meta:对象}`），请求体最多 1 MiB；不含本机项目路径或来源凭据 |

首次连接上传；之后摘要索引与 meta 变化经过约 1 秒防抖，详情仅在会话 rev 改变时上传（无 rev 时以内容指纹判断）。摘要字段：`{id,title,project:{id,label}|null,engine,model,status,parentSessionId,workflowId,pinned,updatedAt,lastActivityAt,rev,preview,pending:{approvals,inputs,interactions},generation}`。`preview` 是最后一条 agent 回复去 Markdown 后的前 140 字符。状态依优先级为：有待处理审批/输入/表单 → waiting，正在执行 → running，排队 → queued，工作流暂停 → paused，最后 agent 消息失败 → failed，否则 idle。generation 仍用于执行前复核。

单会话镜像最多保留最近 500 条消息、正文每条最多 16,000 字符；这是数量上限。bridge 还按整个详情上传 JSON 的 UTF-8 字节数限制在 2 MiB 内，必要时继续删除最旧消息并保留 `messagesTruncated:true`；App 详情响应的 `session` 会携带该标记。详情分页的 `hasMore` 只表示服务器已保留消息中还有更早页，不表示电脑上没有更多历史。

agent 消息可附 `execution:{plan:[{step,status}],items:[{id,type,title,status,command,exitCode?,durationMs?,output,outputTruncated,files:[{path,kind,added,removed,diff,diffTruncated}]}],thoughts,itemsTruncated?,planTruncated?}`。plan 状态是 pending/in_progress/completed；item 类型为 commandExecution/fileChange/mcpToolCall/webSearch/reasoning/other，状态为 inProgress/completed/failed。output 保留末尾 2,000 字符，diff 保留开头 6,000 字符，thoughts 最多 2,000 字符。文件路径仅保留项目根下相对路径，拒绝越界或无法映射的绝对路径；diff 文件头也投影为相对路径，增删行数由 bridge 从 diff 计算。每条 execution JSON 最多 64 KiB（UTF-8 字节），超限从最旧 item 开始丢弃并标 `itemsTruncated:true`；若 plan 本身仍超限，再裁掉末尾 plan 并标 `planTruncated:true`。这不是消息正文或任意命令输出的自动脱敏。

索引上传区分两种缺席：电脑已真正删除的旧会话不再出现在 sessions 或 excludedSessionIds，服务器保留公开 `deleted:true` 与 `deletedAt` 墓碑和详情 7 天，App 可显示“电脑上已删除”；本地仍存在但因归档、取消选择或最近 200 截断而不再共享的 ID 放进 excludedSessionIds，服务器将已有摘要标记为内部 hidden，并从 App 列表/总览隐藏，详情返回 404，不接受详情上传或新指令。hidden 自首次隐藏起内部保留 7 天，重复排除不续期；重新列入 sessions 时恢复共享，真正删除时改为公开 deleted 墓碑并从删除时重新计算 7 天。保留期满后在后续读取/索引维护时清除记录和详情。hidden 跨重启保留，电脑离线本身不删除镜像。活跃索引最多 200 条，历史墓碑和内部隐藏记录不计入此上限。

### App 读取与变更通知

| 方法与路径 | 响应 |
| --- | --- |
| `GET /remote/app/overview` | `{device:{name,online,lastSeen,lastSyncAt},running:[{sessionId,engine,startedAt}],queued,attention:[{kind,sessionId,title,detail,at}],serverTime}`；attention kind 为 approval/input/interaction/paused/failed |
| `GET /remote/app/sessions?q=&status=&project=&limit=50&cursor=` | `{sessions:[摘要],nextCursor}`；标题和 preview 不区分大小写搜索，project 按 ID 筛选；lastActivityAt 倒序、同时间按 ID 排序；limit 1–200；nextCursor 是不透明游标，末页为 null，勿自行生成 |
| `GET /remote/app/sessions/:id?before=<messageId>&limit=40` | `{session:{摘要字段,executionMode,effort},messages:[...],hasMore}`；limit 1–500；消息始终正序，不带 before 取最新一页，带 before 取该消息之前的一页；无该消息返回 400 `invalid_before`，尚无镜像详情返回 404 `not_found` |
| `GET /remote/app/meta` | `{projects:[{id,label}],engines:[{id,name,available,models:[{id,name,efforts}]}],defaults:{engine,model,effort,executionMode},teams:[{id,name,steps:[{engine,role}]}]}`；来自电脑白名单投影，离线时保留最后同步值 |
| `GET /remote/app/changes?since=<整数>&wait=25` | `{cursor,changes:[{kind,id}],reset}`，规则见下 |

cursor 单调递增并持久化；index、session、meta、device 在线状态、command 状态变化分别记录对应 kind，保留最近 1,000 条。since 之后有记录立即返回；没有则最多等待 25 秒（不带 wait 或为 0 时立即返回），超时返回空 changes。since 早于可保留范围或大于当前 cursor 时 `reset:true`，客户端应刷新完整索引/meta/状态；否则 `reset:false`。每 App 最多 2 个挂起请求，超出时立即返回当前结果。令牌被吊销则挂起请求返回 401。反向代理读取超时必须大于 25 秒，建议 40 秒。

### App 指令与执行边界

`POST /remote/app/commands` JSON 最多 64 KiB，首次接受返回 202 `{command}`，相同 App、相同 `clientRequestId` 和内容重复提交返回 200 同一回执；内容不同或换 App 复用 ID 返回 409 `idempotency_conflict`。`GET /remote/app/commands/:id` 返回 `{command}`。queued/leased/succeeded/failed/expired/unknown、60 秒排队、30 秒租约、不重放、2,000 条账本及电脑 write-ahead journal 沿用 v1。服务器重启将未完成指令置 unknown；成功只表示彗心接受动作，不表示模型任务完成。回执不返回文本、回答或原请求载荷。

| type | 请求字段（除 clientRequestId、type）与行为 |
| --- | --- |
| send | `sessionId,generation,text,engine?,model?,effort?`；可切换本回合引擎/模型，由本机继续校验 |
| stop | `sessionId,generation` |
| respondApproval | `sessionId,generation,requestId,optionId` 或 `decision`；保留桌面专属审批限制 |
| respondInteraction | `sessionId,generation,requestId,action,content?`；仅支持安全表单子集，保留 requiresDesktop 限制 |
| createSession | `projectId,engine,model?,effort?,executionMode,text,title?`；不接受 sessionId/generation 或任意路径；projectId 必须来自 meta，engine 必须可用。executionMode 只允许 read-only/project，full 返回 403 `full_access_desktop_only`，未知项目返回 409 `unknown_project`。bridge 先建会话再异步发送正文，成功 result 带 sessionId；all 自动共享，selected 不自动扩展选择 |
| steer | `sessionId,generation,text`。桥接核对当前轮次后调用本机 `/steer`，不自动改为排队。受理依据见下方回执约定 |
| setSession | `sessionId,generation,title?,pinned?,archived?`；至少一个修改字段，仅放行这三个字段 |
| resumeWorkflow | `sessionId,generation,workflowId`；必须与共享会话的 workflowId 一致，仅调用该工作流 resume，不接受其他参数 |

除 createSession 外，指令仍须命中当前共享会话，提交与电脑执行前都复核 generation；all 模式下已归档会话不可执行。createSession 可能在建会话成功而发消息结果不明时返回 unknown，并保留已知 sessionId 供用户核对；不得自动重建或重发。离线可读历史，提交执行返回 409 `device_offline`。P1 的 steer、setSession、resumeWorkflow 和 send 引擎参数已经接入；Webhook/FCM 不在本轮实现范围。

### 手机插话回执

手机沿用原指令字段。桥接复核 `generation` 后，从本机会话详情中取该代次最近一条智能体消息的 `turnId` 作为 `expectedTurnId`。有任务编号时一并传 `expectedTaskId`。本机请求使用 `remote_` 加手机的 `clientRequestId`，并保留桌面草稿。轮次未就绪、已结束或仅有其他分轨的镜像时返回 `steer_turn_unavailable`，不回查旧轮次。不支持插话的引擎可返回 `steer_unsupported`。

仅 `steer` 的设备回报和手机查询结果可以带 `result.delivery`。桥接核对原生回执的请求编号和轮次，中继校验字段和指令状态后保存。回执不包含原生会话、轮次、指纹、正文或原始错误。

| 指令状态 | `result.delivery.state` | 手机显示与处理 |
| --- | --- | --- |
| `succeeded` | `accepted` | 显示“已受理”。只确认引擎接收了本轮补充。可带消息编号 `messageId`。引擎已确认但本机保存失败时，即使 HTTP 为 5xx 也保留受理结果和 `persistencePending:true`，请勿重发 |
| `failed` | `rejected` | 本机明确拒绝，核对当前会话。派发前失败可能只有 `result.code` |
| `unknown` | `unknown` | 回执不明、错配或只有 HTTP 成功。网络中断时可能缺少 `delivery`，核对原轮次，禁止自动重发 |

`queued` 和 `leased` 仅表示中继处理进度。旧版 `succeeded` 缺少受理证据时显示“结果未知”。升级时先更新中继，再更新桌面桥接及手机端，旧中继会拒绝新增的 `delivery` 字段。回归见 [桥接与本机插话](tests/steer-relay.test.cjs) 和 [中继回执](tests/app-v2.test.cjs)。

### 持久化与维护

新增 `apps.json`（令牌摘要及元数据）、`changes.json`（cursor、最近变更及设备最后在线信息）、`mirror/index.json`、`mirror/meta.json`、`mirror/sessions/<id>.json`。ID 仅接受 `[A-Za-z0-9_-]{1,160}`；JSON 经临时文件写入再 rename。`snapshot.json`、`commands.json`、电脑 journal 继续保留 v1 用途。镜像故意保存已共享正文与安全执行投影；不保存 App 原令牌、命令载荷、表单回答、原始事件或项目认证配置。日志不记录 Authorization、配对码或正文。备份需包含整个数据目录与电脑 journal；回滚时不要清除幂等历史或自动删除 v2 数据。操作步骤见[远控说明](README.md)。
