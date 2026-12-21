# 彗心前端开发约定

## 开发和验证

界面由 [index.html](index.html) 按顺序加载脚本和样式，无需构建。使用仓库根目录的 [启动说明](../README.md) 打开工作台。功能位置见[页面导航](UX.md)。

- 普通页面使用实际后端数据。仅在显式选择演示模式时展示演示状态。
- 浏览器回归使用隔离数据目录、随机回环端口和合成数据，不连接日常应用实例，不检查真实登录目录。
- `window.MH` 是前端命名空间，存储键和事件名保留兼容性。对外名称使用“彗心”或“Huixin”。
- 前端接口见 [HTTP 路由](../app/lib/http.js)。同源 API 用 `MH.api` 访问，读取失败时提供明确的错误和重试入口。
- 站内导航使用 `MH.go`，分屏由 `MH.split` 维护。关闭窗格不停止相关任务。

## 视图约定

```js
MH.views.board = {
  title: (params) => '任务看板',                 // 标签页与窗口标题
  render: (params) => '<div class="page-scroll"><div class="page-wrap">…</div></div>',  // 返回 HTML 字符串
  mount: (host, params) => {},                    // 绑定事件、订阅 MH.on(...)，保存取消函数
  unmount: () => {},                              // 必须取消 mount 里的全部订阅与计时器
  update: (params) => {}                          // 可选：同一路由再次进入时的轻量刷新
};
```

页面骨架（`shell.css` 已提供）：

```html
<div class="page-scroll"><div class="page-wrap">          <!-- 窄页面用 page-wrap is-narrow（860px） -->
  <header class="page-head">
    <div class="page-head-main"><h1 class="page-h1">任务看板</h1><p class="page-sub">一句话说明</p></div>
    <div class="page-actions"><button class="btn btn-primary">…</button></div>
  </header>
  <section class="sect"><div class="sect-head"><h2 class="sect-title">分组</h2><span class="sect-note">…</span></div> … </section>
</div></div>
```

路由：`#/home`、`#/task/:id`（任务 = 后端会话）、`#/board`、`#/inbox`、`#/teams(/:id)`、`#/schedules(/:id)`、`#/prompts(/:id)`、`#/integrations`、`#/usage`、`#/settings/:section(/:sub)`。`MH.parseHash` 给出 `{ name, params: { id, section, sub } }`。

事件：`MH.on(evt, fn)` 返回取消函数。模型事件有 `model:ready`、`sessions`、`session`（单个会话的实时推送）、`tasks`、`task:status`、`workflows`、`projects`、`prompts`、`settings`、`connections`、`harnesses`、`models`、`git`、`schedules`、`seen`、`online`、`offline`、`approval:new`、`theme`、`route`。收到事件后**局部刷新**，不要整页重绘导致输入框失焦或滚动跳动。

动作委托：元素写 `data-action="名称"`，注册 `MH.actions['名称'] = (el, event) => {}`。能用 `<button type="button">` 就不用 div；非按钮元素要加 `role="button" tabindex="0"`。

## MH.model（只读数据 + 后端操作）

数据：`M.settings`、`M.connections`、`M.harnesses`、`M.projects`、`M.sessions`（含 messages）、`M.tasks`、`M.workflows`、`M.prompts`、`M.schedules`、`M.schedulesSupported`、`M.models[engine]`、`M.git[normPath]`、`M.online`、`M.noModelCalls`、`M.ui.seen/dismissed`。

选择器：`M.session(id)`、`M.task(id)`、`M.workflow(id)`、`M.prompt(id)`、`M.project(idOrPath)`、`M.projectLabel(path)`、`M.projectGroups()`、`M.sessionStatus(s)` → `{ key, label, tone }`（key：running / stopping / waiting / queued / paused / failed / interrupted / done / idle）、`M.pendingApprovals(s?)` → `[{session, message, approval}]`、`M.lastAgent(s)`、`M.sessionTasks(sid)`、`M.sessionWorkflows(sid)`、`M.workflowProgress(s)` → `{workflow, index, total, step}`、`M.stepLabel(step)`、`M.sessionEngine(s)`、`M.sessionEngines(s)`、`M.liveText(agentMsg)`、`M.itemTitle(item)`、`M.agents()` → `[{ id, name, state: ok|login|missing|unknown, note, version, conn, harness, auth }]`、`M.agentUsable(id)`、`M.teams()`、`M.inbox()`、`M.inboxCount()`、`M.isUnread(s)`、`M.activeTask()`、`M.queuedTasks()`、`M.gitOf(path)`。

操作（返回 Promise，失败抛 `MH.ApiError`，`err.message` 是后端给的中文原因，直接展示）：`M.createProject`、`M.patchProject`、`M.createSession`、`M.patchSession`、`M.deleteSession`、`M.send(sessionId, input)`、`M.stop(sessionId)`、`M.cancelTask(taskId)`、`M.resumeTask(taskId, text?)`、`M.respond(sessionId, approvalId, 'allow_once'|'reject')`、`M.handoffPreview`、`M.handoff`、`M.createWorkflow(body)`、`M.workflowAction(id, action)`、`M.workflowStep(id, index, 'patch'|'skip'|'insert'|'delete', body)`、`M.loadModels(engine, project)`、`M.loadGit(path)`、`M.patchSettings(patch)`、`M.createPrompt` / `updatePrompt` / `deletePrompt`、`M.refreshConnections()`、`M.refreshHarnesses()`、`M.refreshSchedules()`、`M.refreshWorkflows()`、`M.markSeen(id)`、`M.dismiss(key)`。

## UI 辅助

`MH.esc`（插入 HTML 的文本必须转义）、`MH.cx`、`MH.$/$$`、`MH.icon(name, cls)`（名称见 `js/icons.js` 的 `P` 对象）、`MH.tile(engineId, size, extra)`（智能体官方品牌图块；`'team'` 为团队图标；`extra` 可传 `is-running` / `is-offline`）、`MH.statusPill(status)`、`MH.kbd(['Ctrl','K'])`、`MH.menu.open(anchor, { items, onSelect, search, width, align, side })`（items 支持 `{id,title,desc,icon,meta,checked,disabled,danger}`、`{type:'sep'}`、`{type:'label',title}`）、`MH.modal({ title, desc, body, foot, width, onMount(dlg, close) })`、`MH.confirm({ title, desc, ok, danger, onOk })`、`MH.toast(text, { icon, action:{label,run} })`、`data-tip="提示" data-kbd="Ctrl K"`。组件类见 `css/components.css`：`.btn .btn-primary/.btn-secondary/.btn-ghost/.btn-sm`、`.icon-btn`、`.chip`、`.pill .pill-run/.pill-wait/.pill-ok/.pill-err`、`.dot .dot-ok/...`、`.card`、`.group / .group-row`、`.input .textarea .select`、`.switch`、`.segmented`、`.tabs .tab`（页内分段）、`.empty`、`.skeleton`、`.spinner`、`.kbd`、`.count`、`.count-badge`。

## 设计规则

- **气质**：近白画布，白色圆角卡（12–14px 圆角、发丝描边 `box-shadow: inset 0 0 0 1px var(--line)`、极轻阴影 `var(--shadow-card)`），粗体页面标题配灰色副标题，黑色主按钮（`.btn-primary`）。强调色只有 `--accent`（Apple 蓝），用于链接、焦点、选中、运行态；橙色 `--wait` 只表示“等你处理”，红色只表示失败。
- **不要**：渐变背景、彩色大色块、emoji、营销腔（“极速”“一键加速”“效率提升 300%”）、伪造数据或遥测、写死颜色（品牌图标除外）。
- **层级靠排版和分组**：同类信息用列表与分组；卡片只给可独立操作的对象（看板卡、团队卡、定时任务卡）。每屏只有一个主操作。
- **字号**：正文 14px，次要 13/12px；页面标题 22px/600；分组标题 14px/600；数字用 `font-variant-numeric: tabular-nums`。
- **间距**：4/8 网格；页面内容最大宽 1120（`.page-wrap`）或 860（`.is-narrow`）。
- **状态必须完整**：加载（`.skeleton` 或 `.spinner`）、空状态（`.empty`：一句说明 + 一个主操作）、错误（显示后端原因 + 重试）、禁用（说明原因，用 `data-tip`）。
- **多智能体的呈现**（依据 `../previews/refs-v05-a/设计简报.md`，必读第 3 节）：每个智能体都用官方品牌图块 + 官方名称表明身份；团队步骤 = 「图块 + 角色名 + 状态」的成员行，进度用一串小点或步骤链，不用粗进度条；“需要你处理 > 有新结果 > 运行中”三种注意力状态用不同形状区分，不只靠颜色；下拉选项下面加一行灰字说明用途。
- **状态表达**：禁止用单侧边框变色表示状态，包括 `box-shadow: inset 3px 0 0 var(--wait)`、`border-left` 色条、`::before` 左侧竖条，选中态也不用竖条。改用苹果式做法：
  - 图块右下角徽标 `MH.badgedTile(engine, 32, kind, label)`，kind 为 `wait`（盾牌）/ `err`（感叹号）/ `pause`（双竖线）/ `ok`（对勾）/ `queue`（时钟）/ `run`（转圈），形状不同，不靠颜色也能分辨；
  - 彩色符号块 `MH.sym(kind, size, iconName?)`（设置页图标式圆角方块 + 白色符号），用于审批卡、状态条；
  - 需要强调整张卡时：整圈细描边 + 很淡的整块着色底（参考 `.ap-card`）；列表选中用整块圆角填充 `var(--fill-selected)`；
  - 行内操作用胶囊按钮：主操作 `.btn-tint`（着色，类似 App Store「获取」），次操作 `.btn-plain`（浅灰）；
  - 同类条目放进分组列表 `.glist`（一整块圆角容器，分隔线从文字处开始，参考首页「需要关注」）。
- **动效**：用 `tokens.css` 的弹簧令牌，配套时长令牌：
  - `--spring-smooth` / `--dur-smooth`（无回弹，出现、展开）；
  - `--spring-quick` / `--dur-quick`（无回弹且短，侧栏、审阅区宽度）；
  - `--spring-snappy` / `--dur-snappy`（约 0.5% 回弹，位移、列表、弹窗）；
  - `--spring-bouncy` / `--dur-bouncy`（约 5% 回弹，只给徽标、状态岛、提示这类小元素）。
  - 悬停、按压仍用 100–160ms 的 `--ease-out`。
  - 列表增删用 `MH.motion.keyed(box, [{key, html, sig}], { offset })`：新行弹入，消失的行收起高度后移除，内容变化原地替换，徽标不重播。
  - 展开收起用 `MH.motion.height(el, 原高度)` 与 `MH.motion.turn(箭头, 原角度, 新角度)`。
  - 一律尊重 `data-motion="reduced"` 与 `prefers-reduced-motion`（`MH.motion.reduced()`）。
- **可访问性**：可点击元素是 button 或 a；图标按钮有 `aria-label`；表单控件有 label；焦点可见；键盘可操作。
- **文案**：简体中文，短句，动词开头，不说“您”，不用感叹号；产品名用官方写法。
- **深色**：只用 token，深色下逐页截图检查。

## 关键前端不变式

输入舱保留 `draft:attachment` / `draft:attachment:removed` 本地事件，由真实接口返回的附件元数据触发。线程草稿写入和团队模板整表写入均按顺序执行；新增异步逻辑要保留这些规则及迟到响应保护。
