# 彗心的 Antigravity 多账号与套餐

本页记录彗心如何核对本机 CLI 身份、显示套餐并关联账号额度。配置和身份快照只应保存在本机，公开问题报告请使用合成账号与模拟响应。

## 登录和切换

这些接口位于本机 `/api/antigravity/accounts` 下。写操作要求同源。网页登录可查询配额，执行任务使用 CLI 的原生登录。参考 [Google Antigravity CLI 登录说明](https://antigravity.google/docs/install/?tab=cli)。

| 操作 | 行为 |
| --- | --- |
| `GET ?detect=1` | 检查 CLI 的实际登录。仅在进程成功退出、返回明确且唯一的已登录邮箱时认可身份。未收录的邮箱不关联账号。 |
| `POST /cli-login` | 传 `{}` 发起登录，绑定已有账号传 `{ "accountId": "…" }`。也接受 `email` 和 `label`。同时提供 ID 和邮箱时必须匹配。 |
| `POST /capture-current` | 用户已在终端登录时，可直接检测并收录。可带目标 ID 或邮箱以防误收录。 |
| `POST /:id/switch` | 仅使用已绑定的本机 CLI 快照，核实登录身份后激活。 |

服务端用固定参数调用 `agy login`，浏览器授权由用户完成。目标账号已登录时可跳过授权。登录命令最长等待 120 秒，建议页面请求超时设为 180 秒，关闭登录框时取消请求。登录收录完成才返回 HTTP 200，响应包含 `account`、`activeAccountId`、`accounts` 和 `verifiedEmail`。若 CLI 仍登录原账号，新增流程会说明未新增。新登录流程不会把 CLI 凭据转换成可导出的网页令牌。

Windows 只处理现有实现支持的两个凭据条目。切换前等待旧运行时和预热进程释放，切换期间暂停新的 Antigravity 调度与预热。其他引擎可以继续运行。CLI 登录或切换失败时按条目恢复原始快照并复读核实。CLI 状态文本和凭据字节不进入错误响应。列表中的 `cliReady` 表示存在尚未被核验为失效的本机绑定。它优先于兼容字段 `hasCliSnapshot`，切换时仍须重新核验。

| 错误码 | 客户端处理 |
| --- | --- |
| `CLI_BINDING_REQUIRED` | 缺少可用的本机绑定，提供「CLI 登录并收录」。仅有网页授权时不会写入凭据。 |
| `CLI_ACCOUNT_MISMATCH` | 提示核对登录邮箱，不能显示切换成功。 |
| `ANTIGRAVITY_SWITCH_BUSY` | 等待运行任务、登录或旧运行时清理结束。 |
| `CLI_LOGIN_TIMEOUT` / `CLI_LOGIN_CANCELLED` | 登录超时或被取消，允许用户重新发起。 |
| `CLI_ROLLBACK_FAILED` | 无法确认原凭据恢复，清除活动账号标记。提示用户先检查本机登录，不能显示已回滚。 |

## 套餐、头像和额度

账号的 `tier`、`tierLabel` 为生效值，`tierSource` 为 `manual`、`auto` 或 `null`。仅使用账号级的套餐字段。自动识别的来源包括 `loadCodeAssist`、`retrieveUserQuotaSummary`、`fetchAvailableModels` 和 `agy usage --json`。普通 Ultra 只有在存在明确倍档信息时才细分。可选产品、模型名、剩余额度和窗口数量不用于推断订阅。无法识别时保持未知。头像 `picture` 只接受受支持的 Google HTTPS 头像地址，缺失时前端展示首字母。

`PATCH /:id` 可只改 `label`，也可提交 `{ "tier": "ultra-20x", "tierLabel": "Ultra 20x" }`。单独传任一套餐字段也有效。支持 `ultra-20x`、`ultra-5x`、`ultra`、`pro`、`team`、`plus`、`free`、`standard`、`legacy`。未知或冲突的手动值返回 `400 INVALID_TIER`。校准保存在独立字段 `tierOverride`，仅改变显示。传 `{ "tier": null }` 或两个字段都传 `null` 恢复最近一次自动识别结果。

`GET /api/quota` 和 `GET /api/quota?engine=antigravity` 返回 `plan`、`planLabel`。只有可关联的配额才会带托管账号的 `accountId` 和 `email`。身份冲突时保留 CLI 自身的配额，界面不能再按活动账号补套餐。切换期间单引擎查询可返回 `account: null`，聚合列表暂不包含 Antigravity。旧请求无法覆盖换号后的缓存。

## 本机头像

账号保留原 `picture` 字段，有合法头像时同时提供相对路径 `avatarUrl`，无图时为 `null`。页面优先加载 `avatarUrl`，加载失败继续显示首字母。账号列表本身不会发起图片下载。

- `GET /api/antigravity/accounts/:id/avatar` 仅允许本机同源读取，不接受查询参数或外部指定的图片地址。成功时返回图片字节，设置 `Cross-Origin-Resource-Policy: same-origin`、`X-Content-Type-Options: nosniff` 和 `Cache-Control: private, no-store`。
- 后端通过系统代理通道读取已保存的 HTTPS 头像，主机限 `lh<数字>.googleusercontent.com` 与 `profiles.googleusercontent.com`，不跟随重定向，不携带账号令牌和页面 Cookie。仅接受 MIME 与文件签名匹配的 JPEG、PNG、WebP、GIF，传输和解压后均限 1 MiB，超时 8 秒。账号或图片不存在返回 404，上游异常返回 502，超时返回 504。
- 按账号 ID 和头像地址隔离并合并并发下载。内存最多保留 16 张、10 分钟。账号目录下的 `avatars/` 保存图片字节、抓取时间和校验值，6 小时过期，重启可复用。地址变更、Google 资料明确清空头像或移除账号时，停用旧请求并清理对应缓存。磁盘不可用时仍能通过内存提供图片。

## 验证与回退

隔离测试见 `app/tests/antigravity-{cli-binding,accounts-and-recovery,tier,quota-binding,avatar-http,avatar-cache}.test.js`、`app/tests/proxy-http-binary.test.js` 和 `app/tests/account-quota.test.js`。它们使用合成身份与模拟凭据，无法证明某台机器的 Google 授权和 Windows 凭据可用。单独回退头像功能时，一并撤回头像路由、账号头像缓存与二进制传输改动即可，旧版本忽略 `avatars/`。

账号元数据保留版本 1。若回退代码，账号管理、登录、配额、运行时和路由改动应一并回退，保留原账号目录和加密凭据。旧版本会忽略新增字段并可能重新尝试用网页令牌切换，请避免在旧版本上为仅有网页授权的账号发起切换。
