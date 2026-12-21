# 彗心项目管理

## 六个主要动作

1. 置顶/取消置顶：项目 metadata 的 `pinned`，与聊天置顶不同；只在所属分区内优先，原活动排序作稳定次序，不把项目树塞进固定聊天置顶区。
2. 编辑：复用现有只改彗心显示名的编辑框，工作目录只读；打开或取消不写 metadata。
3. 分区：项目 metadata 的 `section` 为不超过80字的名称或 null，现有名称可选、新建后分配、可移回默认组。默认组先、其他组按名称稳定排列，不用 localStorage 作为唯一真源。
4. 在资源管理器或 Finder 中打开。本机同源 POST 只按已登记的项目 ID 取目录，校验本地绝对路径、目录和符号链接，拒绝 UNC、设备路径和请求体中的路径或命令覆盖。Windows 使用固定系统 Explorer 打开已核实的本地固定磁盘目录。macOS 使用 `/usr/bin/open` 调用 Finder，项目菜单只接受启动卷及其 Data 卷上的目录，遇到应用包只定位，不启动。参数直接传给程序，不交给 shell。
5. 归档聊天：项目本身保持可见；同 cwd 的彗心已有空闲聊天归档，当前原生目录快照只保存 opaque ID 覆盖标记。不批量导入/reference 生成新彗心会话，不复制转录正文。未来新的原生会话不受当前 ID 标记影响。已知排队/运行/停止/初始化/待审批/待输入则409，整批不变更、不取消。目录枚举不完整时返回 partial/coverage，不能声称全盘历史都已归档；归档入口可读、单条可恢复。
6. 移除项目：进入可恢复的回收站。已确认归属的原生会话内容实际移出活跃存储，彗心条目冻结并保存原归档/置顶状态，恢复时还原；永久清理删除关联记录及独占附件，保留项目源码。默认项目同次取消默认。旧 PATCH archived:true 继续只表示旧归档，无 trashedAt 的旧项目不迁入回收站、不自动清理。

新建任务、设为默认、项目设置等既有入口可放分隔线之后；不重复保留功能相同的“归档项目”和“移除项目”。未知 cwd 不提供虚假的项目操作。首次对原生文件夹执行 metadata 动作时复用规范路径登记/409刷新机制，保留用户自定义名称。

## 重新关联文件夹

在本机打开旧对话时，彗心核对工作目录。若原位置已失效，可在输入框上方点“重新检查”，或从提示和项目菜单进入“重新关联文件夹”，选择或填写项目现有的绝对路径并确认。原路径被别的目录占用时也可以明确确认继续使用这个地址。不要用“移除项目”来修复路径。普通编辑仍只改显示信息。

- **自动找回**依赖此前记录的目录身份。新项目或新会话在本机可识别时记录身份，旧版本的登记在目录仍可访问时由首次核对补录。原地址消失时，仅在原父目录中查找唯一匹配，最多检查 512 个目录项，不递归、不扫描盘根、不按名称或文件内容猜测。身份取设备号、文件号和创建时间的摘要，不在项目里写标记。此前已移动又无身份记录、跨父目录、复制换盘、查找不完整或身份冲突时，请手动选择。迁移目标必须为可访问的本机实际目录，不接受根目录、UNC、设备路径、符号链接或目录联接。
- **关联范围**为同一规范路径下的彗心会话，含已归档会话。保留会话 ID、消息、草稿、置顶、自定义名称及项目设置，默认项目若指向原地址则一并更新。已结束的受管子任务维持原归属。文件、历史消息内的绝对路径、团队目录授权和定时任务路径均不改写。定时任务要单独改到新地址，原地址身份无法核实时阻止执行。迁移前的文件改动不能在重新关联后直接撤销。
- **原生上下文**在下次发送时重新建立，不复用旧运行 ID。原有彗心记录可在原对话查看，续聊使用受上下文预算限制的文字摘要，不含未发送的草稿。已有原生引用保留只读来源和归档标记。若对话只有原生引用，首次向原引擎交接时会核对来源 ID、引擎、原生 ID、格式、来源版本和旧目录，从末页至多 8 条消息中取每条至多 1000 字的文字节选，不另存节选正文。交接覆盖信息 `relocatedHistory` 区分 `included`、`partial`、`omitted` 和 `unavailable`。来源缺失、版本不明或变化时不带入原文。独立的原生记录不会批量导入，若要续聊请先在彗心打开对应记录，再关联项目。
- **并发和失败**处理覆盖任务准备、排队、运行、审批、停止未确认、终端、受管浏览器、回收或撤销恢复。请先结束相关工作再试。若目标已有其他项目或对话、超出已有团队目录授权，整批拒绝。释放空闲运行环境后重新核对会话版本与目录身份，再同步保存。保存失败还原本次内存变更，不自动重发。若误选，待项目空闲且原地址可用、无冲突后，可再次关联回去。已经退出的原生进程不会恢复。

**旧入口**仍按原生记录内的路径分组。点击原生目录中的旧条目时，若没有当前执行绑定，且来源和版本仅匹配一条未归档的已迁移主对话，`POST /api/native-sessions/:id/reference` 返回该对话和只读的 `source.relocated` 标记，不新建对话或重新绑定旧运行 ID。

**接口**为仅本机同源的 `POST /api/projects/relocate`，不接受查询参数。请求体只允许 `expectedPath`（已登记项目或现有彗心对话的原绝对路径）与可选 `path`（手动确认的绝对路径）。省略 `path` 时执行核对与安全的改名修复。成功响应含 `status`、`project`、`sessionCount`、`scheduleCount`，状态分别为 `unchanged`、`missing`、`replaced` 或 `relocated`。发送遇到 `PROJECT_PATH_UNAVAILABLE` 或 `PROJECT_PATH_REPLACED` 时保留草稿并重新核对。普通项目和会话 PATCH 不提供目录迁移。

实现见 [project-relocation.js](../app/lib/project-relocation.js)。隔离验证见 [后端回归](../app/tests/project-relocation.test.js)和[前端与浏览器回归](../tools/project-relocation-ui.test.cjs)。

## 后端与安全

项目字段更新前完整校验请求，避免路径和显示名混合提交时部分生效。异步读取原生目录后再次确认项目和任务状态。外部 CLI 的活动不在本机工作台的完整观测范围内。

`PATCH /api/projects/:id` 按字段更新 `defaults.engine` 和 `defaults.executionMode`。省略字段保留原值，显式传 `null` 清除该项覆盖。两项一起跟随全局时发送 `{"defaults":{"engine":null,"executionMode":null}}`，不改动项目模型、思考强度或已有会话。`defaults` 必须是对象。引擎名称须为非空字符串，执行模式须为有效值，校验以更新后的引擎为准。保留 DSH 时仍固定使用 `native`，移除 DSH 时自动清除其专属模式。

原生归档过滤需发生在完整有界 metadata 集合上，再分组、计数、绑定 cursor 和分页。禁止先取6条再丢掉被归档记录，从而遮掉后面仍可见的历史。原生正文解析和每引擎会话格式不改。

项目菜单的 `reveal` 仅限本机，校验 peer、Host 实际端口和 Origin，要求同源与空 JSON 对象。Windows 和 macOS 以外的平台返回 501。成功时 `launchObserved` 只表示系统接受启动请求，`windowObserved` 仍为 false。测试注入的启动器只验证调用契约。

在文件面板中打开项目文件时，后端只接受会话项目内的相对路径，拒绝链接、越界路径和私密配置。macOS 的 Finder 用于选中普通文件，终端打开所在目录。VS Code 和 Cursor 分别从 `/Applications/Visual Studio Code.app` 和 `/Applications/Cursor.app` 识别，缺失时对应操作不可用。见[项目打开测试](../app/tests/project-open.test.js)和[目录定位测试](../app/tests/project-reveal.test.js)。

### 右栏文件预览

项目文件和已绑定的原生历史文件使用 `GET /api/sessions/:id/file` 和 `GET /api/native-sessions/:id/file`。右栏元数据请求附带 `preview=1`，继续遵守项目路径和会话来源校验。默认整件读取仍限 2 MiB 文本和 8 MiB 图片。

超过 2 MiB 的 UTF-8 文本按每段最多 128 KiB 展示纯文本，按字符边界切分，优先在换行处结束。响应的 `page.offset` 是起始字节，`page.end` 是不含在本段中的结束位置，`page.nextOffset` 在末段为 `null`。翻页同时携带 `offset` 和 `previewRevision`。该版本只用于核对连续预览，不能代替全文 `revision`。文件变化时返回 409，重新打开后从头读取。分段时仅复制当前段，二进制内容显示格式提示。

通过容器检查的项目 MP4 用 `raw=1` 加 `videoRevision` 按需读取，支持拖动播放。原始媒体请求与分段文本参数互斥。输入框和消息里的视频见[附件上传与读取](Huixin-实时推送与队列架构.md#附件与快照)。回归见[文本分页](../app/tests/workspace-text-preview.test.js)及[项目视频](../app/tests/workspace-video-preview.test.js)。

### 消息中的项目外文件

Windows 和 macOS 的本机工作台支持打开回复里明确引用的项目外文件。点击链接后，弹窗显示完整路径。确认“用默认应用打开”可交给已关联的程序处理常用文档、图片和音视频，例如 `.xlsx`、`.docx`、`.pdf`。选择“显示位置”会让资源管理器或 Finder 选中文件。脚本、可执行文件及其他未列入允许范围的类型只提供定位。取消或恢复旧页签不会触发打开。

本机同源 `POST /api/sessions/:id/open-external-file` 的 JSON 请求只包含 `project`、`messageId`、`path` 和 `target`（`default` 或 `explorer`）。后端使用[同一套消息解析规则](../v05/js/markdown.js)核对原回复里的明确目标，并在磁盘检查后复核会话与项目归属。仅接受本机固定磁盘或 Mac 启动卷及其 Data 卷上的普通文件，拒绝路径穿越、私密配置、设备路径、网络路径和链接。成功响应中的 `launchObserved` 表示系统已接受请求，`windowObserved` 为 `false`。

此操作不读取或返回文件内容，不扩大会话目录、文件树、预览、远控或原生历史的权限。实现见 [external-file.js](../app/lib/external-file.js)，验证见[路径与启动测试](../app/tests/external-file.test.js)、[同源接口测试](../app/tests/external-file-http.test.js)和[浏览器交互测试](../tools/markdown-presentation-browser.test.cjs)。

## 回收站与自动清理

回收站支持恢复、立即清理、清空与设置保留天数。自动清理默认关闭，可设置 1 到 3650 天。仅处理已到期且有明确 `trashedAt` 的项目，归档不触发自动清理。

永久清理删除已确认归属的会话内容与独占附件，保留项目源码目录。接口返回 `scope=project-session-content`，`deletedMhSessions` 和 `nativeSessionsDeleted` 统计实际删除范围。旧条目缺少清单或共享资源归属不明时，禁止扩大扫描和删除范围。详见 [会话内容清理](../app/lib/session-deletion.js) 与 [回收站测试](../app/tests/session-deletion-http.test.js)。
