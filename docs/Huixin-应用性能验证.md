# 彗心桌面应用性能验证

从项目根目录选择需要的检查。使用隔离的临时用户目录和合成输入，固定测试机器与 Node 版本。在计时之外核对输出内容。浏览器套件另需安装 `tools/` 下的锁定开发依赖，并提供测试支持的 Chrome。应用启动不会执行这些基准。

| 检查范围 | 复验命令 | 如何判断 |
| --- | --- | --- |
| 当前首页引用的 JS、CSS 和 HTML | `node tools/bench-hot-path.cjs --startup` | 通过临时回环端口实际传输，比较首次和七次刷新中位数的耗时、正文字节、304 数。基准会自动关闭服务。 |
| 压缩后的长会话与两条消息的增量交接 | `node tools/bench-hot-path.cjs --context` | 比较两种场景各自的中位耗时。核对正文 SHA-256、纳入条数、省略条数及证据数。 |
| 模拟模型连续输出 | `node tools/bench-hot-path.cjs --events=2000 --history-mb=5 --json` | 核对完成状态和文本长度，再看单事件 P95、事件循环延迟、推送字节数及写入次数。 |
| 任务事件与能力目录 | `node --test app/tests/concurrency.test.js app/tests/scoped-capability-catalog.test.js` | 检查订阅者收到相同内容、无人订阅时省去序列化，以及目录刷新后资源和权限仍正确。 |
| 页面空闲与恢复 | `node --test tools/harness-regression.test.cjs` | 分别检查空闲窗口、已知运行任务、隐藏时在途请求和返回窗口后的同步。 |
| 多任务输入与用量统计 | `node --test tools/multitask-stream-typing.test.cjs tools/usage-summary-ui.test.cjs tools/task-content-refresh.test.cjs` | 父子会话交错输出时，按序单条增量复用活跃消息和子会话索引。每批只检查一次历史任务用量，状态变化仍逐项通知。对比遍历次数和模型处理耗时，按键延迟需另测。 |
| 分屏与中文输入 | `node --test --test-concurrency=1 tools/composer-typing-browser.test.cjs tools/split-team-and-panel-browser.test.cjs` | 分屏间只传限时输入信号。输入时普通增量照常更新数据，停键后合并通知。核对双向更新、草稿、焦点，以及输入期间新审批和停止提示能否及时出现。 |
| 普通会话、文件面板和运行用时 | `node --test tools/dual-engine-ui.test.cjs tools/files-panel-regressions.test.cjs tools/streaming-output-ui.test.cjs` | 核对可见回复、产物所属会话、运行时钟在隐藏和恢复后的状态。 |
| 首页静态资源 | `node --test app/tests/http-guards.test.js` | 核对 gzip、文件更新后的重新下载和未变资源的 304 响应，再检查 API 的缓存策略。 |
| 浏览器实际流式接收 | `node --test tools/streaming-e2e-browser.test.cjs` | 通过本地回环 HTTP 验证流式更新和会话列表同步，核对响应正文、大小和最终显示。 |

## 比较口径

- 加载页面时分开测首次访问和缓存验证后的再次访问。HTTP 304 仍有请求与响应头，响应体字节可降为零。
- 评估存储时分别记录文件最终大小、重复刷新累计写入量和写快照期间的进程峰值 RSS 增量。累计写入量减少不能直接换算成磁盘可用空间。
- 应用界面、Node 后端和模型服务各自计时。浏览器帧延迟用浏览器测，模型首字等待需有对应服务的实际请求记录。
- 长时间运行时应反复使用同一固定量的会话和消息，观察空闲后的请求数、计时器和回收后内存。持续增加历史本身也会增加内存，样本应标明会话及消息数。

## 记录与复验

1. 为每次对照记录版本、运行环境、合成会话数、每个会话的消息数、并发数与预热轮数。先验证消息条数、内容和顺序，再比较时间分布。
2. 在浏览器内持续切换固定的合成会话。核对路由目标、草稿、订阅数、监听器和页面关闭后的连接释放。分别采集预热后与持续运行后的堆大小、DOM 节点数量和长任务。
3. 将采集堆快照的实验与纯交互实验分开。纯交互测量从发起路由切换到目标回复可读的用时，报告 P50、P95 和最大值，并单独记录 50 毫秒以上的任务。短测结果不适合外推长期内存趋势。
4. 报告代码版本、运行命令、通过与失败项、未执行的条件以及异常样本。只附合成负载，避免上传真实对话、浏览器配置、用户目录或认证信息。

增量协议和队首选择的测量口径见[实时推送与队列架构](Huixin-实时推送与队列架构.md#验证与回滚)。回退旧版程序前请核对[会话存储兼容要求](Huixin-实时推送与队列架构.md#冷会话与回滚)。
