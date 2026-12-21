# 彗心界面导航

工作台由顶部窗口栏、模块栏、对话侧栏和主视图组成。页面通过 [API 客户端](js/api.js) 和 [前端数据模型](js/model.js) 读取本机服务。组件和事件约定见 [DEV.md](DEV.md)。

## 交互边界

- 项目按规范工作目录分组，显示名独立保存。改名或移动目录后可[重新关联文件夹](../docs/Huixin-项目管理.md#重新关联文件夹)。打开历史不改变对话活动顺序。
- 输入框保留未发送的草稿和附件。提交、排队、等待审批、停止中和停止未确认应分别呈现。浏览历史或切换页面不应中断后台运行。
- 读取原生历史时核对引擎、会话标识、目录和来源版本。对只读历史、缓存和未核对的预览明确标注。计费用量只展示已有数据。
- 模型和服务来源一起选择。执行能力、额度与上下文容量分别取自对应引擎或已记录的样本，缺少数据时显示未知。
- 右栏按文件、子任务和终端等对象打开页签。切换焦点时保留其他页签和草稿，危险操作需要明确反馈。
- 回复中的 `:codex-file-citation{path="…"}` 显示为文件名。悬停可查看路径，点击或按回车可打开文件。项目内文件沿用右栏预览。遇到[项目外文件](../docs/Huixin-项目管理.md#消息中的项目外文件)，先核对完整路径，再选“用默认应用打开”或“显示位置”。代码示例和未输出完整的引用保留原文。
- 未安装拓展时只提供管理和新增入口。远控服务地址由使用者填写。

## 代码位置

| 文件 | 负责 |
|---|---|
| `css/tokens.css` | 颜色、间距、字体变量 |
| `css/base.css` `shell.css` `components.css` | 全局、窗口栏/模块栏/侧栏、通用零件 |
| `css/composer.css` `thread.css` `panel.css` | 输入舱、对话、右侧面板 |
| `css/pages-work.css` `pages-teams.css` `pages-library.css` `settings.css` `content.css` | 各页舞台 |
| `js/shell.js` `app.js` `view-*.js` | 布局与页面交互 |
| `js/composer.js` `agent-view.js` | 发送与智能体视图 |
| `js/split.js` `resize.js` `css/shell.css` | 分屏、窗格与宽度调整 |
| `js/overview.js` `team-run.js` `css/overview.css` `team-run.css` | 概览、团队提议与真实工作流入口 |
| `js/quick-pop.js` `usage-peek.js` `full-access.js` | 快捷入口、用量、权限确认 |
| `js/view-model-sources.js` `css/model-sources.css` | 来源配置、目录复选框与启用模型 |
| `js/view-remote.js` `css/remote.css` | 远控设置和配对 |
| `index.html` | 页面入口与 CSS/JS 引用 |
| `DEV.md` | 开发约定与测试规范 |
| `js/extensions-ui.js` `css/extensions.css` | 本机拓展管理与菜单 |
| `js/view-workbench.js` `js/view-ssh.js` `js/view-memory.js` | 工作台、SSH 和记忆 |
| `js/panel-workspace.js` `js/panel-vt.js` | 文件浏览、工作区与终端 |
