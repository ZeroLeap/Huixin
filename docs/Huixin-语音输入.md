# 彗心语音输入

## 使用和安装

问答卡的「其他」和普通文字回答框共用主输入框的语音设置。点击回答框右侧的麦克风，或聚焦该框后按 Alt+V，识别结果只填入当前题，核对后再提交。Esc 取消听写并还原原来的文字和选项。切题、折叠、[取消询问](Huixin-实时推送与队列架构.md#回答与取消询问)或离开会话都会停止该题录音。私密输入框不提供语音。隔离回归见[问答卡听写测试](../tools/question-voice-browser.test.cjs)。

Windows x64 桌面版和同机浏览器默认使用本地 Streaming Paraformer。打开「设置 → 语音输入」点「一键下载安装」，也可以在输入框点麦克风开始安装。安装后可在设置里试说。点击麦克风或按 Alt+V 开始，再次触发结束。也能改成按住说话。识别结果会随语音分段修订，发送前请校对。Esc 会取消并恢复原选区和草稿。主动编辑、发送或切换会话时会停止当前录音，迟到的结果不能覆盖新内容。

- 需要系统 tar（支持 bzip2）、Windows PowerShell 5.1 及可用的 Add-Type。未安装插件时不会自动下载，也不会改走云端。启动只读本机文件，没网也能识别。点击「停止引擎」释放内存，下次录音会再次启动。空闲默认 10 分钟退出，设置为 0 则常驻到主动停止或宿主关闭。
- 运行库使用 [sherpa-onnx v2.0.4](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.4) 的 win-x64-shared-MT-Release-no-tts 包。自动模式依次尝试 hf-mirror 与 [Hugging Face 模型仓库](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/tree/main)，总下载量约 257 MiB。选择 GitHub 时模型改为完整压缩包，总计约 1 GiB。压缩包和三份模型文件均固定 SHA-256。下载写入临时目录，单个文件先写 .part，校验、解压和核对全部成功后再发布安装目录。
- 内网导入时保留官方运行库的 bin、lib 目录，选择 bin/sherpa-onnx-online-websocket-server.exe 定位运行库，另选包含 encoder.int8.onnx、decoder.int8.onnx 和 tokens.txt 的目录。只支持上述版本及指纹。宿主对照校验自定义文件，卸载仅处理带安装标记的托管目录，发现未知内容则拒绝删除。
- 本地 Sherpa 首次启动按清单校验文件，成功结果只保留在宿主进程内。空闲退出后再唤醒，只有安装目录、指定路径、实际路径、预期指纹、大小、时间戳及文件身份都相符才跳过内容重读。普通文件变化只重验对应文件，路径切换、安装、卸载或启动失败会清空缓存。身份信息不足时重新计算 SHA-256。回归见 `app/tests/voice-sherpa-cache.test.js`。
- [上游 WebSocket 服务程序](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.4/sherpa-onnx/csrc/online-websocket-server-impl.cc#L237-L240) 固定监听所有 IPv4 网卡。因此后端使用同包的 sherpa-onnx-c-api.dll，通过独立进程的标准输入输出管道传输音频和识别结果。只有彗心自身的本机 HTTP 服务接受 WebSocket，不另开端口。宿主关闭管道后，识别进程读到 EOF 会退出。
- 只有主动选择 OpenAI 兼容模式并保存后，录音才会在结束时交给配置的服务器。云端要求公网 HTTPS，本机回环允许 HTTP。切换地址会解除旧密钥绑定。Windows 凭据管理器不可用时不能保存新密钥，界面只显示是否已配置。录音不写入文件，批量转写失败后当前页面可在内存中保留该段用于重试。文本仍按现有输入框草稿规则处理。

## 本机接口

所有路径以 `/api/voice` 开头。校验回环对端、实际监听端口和 Host。写请求及 WebSocket 握手必须带同源 Origin，拒绝跨站请求。管理请求使用 JSON 对象。错误只返回公开的 `code` 与 `error`，不透传原始引擎输出或云端错误体。

| 方法与路径 | 契约 |
| --- | --- |
| GET /config | 返回 `{ok, config, presets, localStatus}`。默认 provider 为 `sherpa-paraformer`，备选为 `openai-compat`。openai.hasApiKey 和 destinationId 为只读派生值。 |
| PUT /config | 支持部分更新，串行提交。openai.apiKey 仅用于写入，clearApiKey 为 true 时清除。更换服务地址时旧密钥不会发送到新地址。local.numThreads 范围 1–8，idleShutdownMinutes 范围 0–1440。 |
| POST /test | 空对象。离线端加载引擎并报告状态。兼容接口检查模型列表，本机 whisper-local 预设检查 /health。此操作不发送录音。 |
| GET /local/status | 返回 `{ok,localStatus}`，其中 installJob 包含 state、stageLabel、percent、downloadedBytes、totalBytes、error。运行时 port 为 null。 |
| POST /local/install | 可指定 mirror 为 auto、hf-mirror、huggingface、github。立即返回任务状态，前端轮询。重复点击共享进行中的任务。 |
| POST /local/cancel、/local/start、/local/stop、/local/uninstall | 空对象。对应取消安装、载入模型、停止进程、停止并卸载托管包。返回 localStatus。 |
| WS /stream | 本地模式。16 kHz 单声道 Float32 小端二进制消息，单消息最多 256 KiB。返回带 text、segment 和 is_final 的 JSON 文本。客户端结束发 `Done`，等到 `Done!` 后关闭。取消时直接关连接。前端单段 120 秒，冷启动最多缓冲 25 秒。 |
| POST /transcribe | 兼容模式。audio/wav 上限 8 MiB，16 kHz 单声道 16 位 PCM。可带 language 查询参数和 URI 编码的 X-Voice-Prompt。前端使用录制时的 X-Voice-Destination 核对目标，变更后拒绝重试。后端组装 multipart，发往 /audio/transcriptions，本机 whisper-local 预设使用 /inference。上游 30 秒超时，返回 ok、text、durationMs、provider、model。 |

`--no-model-calls` 模式下禁用引擎启动、识别及连接测试。配置在数据目录的 `voice-config.json`，托管安装目录是 `voice/sherpa-paraformer`。配置损坏时拒绝覆盖并保留原件。插件文件不进入源码和桌面安装包。

## 验证和回退

可用 `node --test --test-concurrency=1 app/tests/voice-asr.test.js app/tests/voice-install.test.js app/tests/voice-provider-openai.test.js tools/voice-input-ui.test.cjs tools/voice-settings-safety.test.cjs` 做隔离验证。测试用临时目录、回环服务、模拟凭据与音频，不下载模型。实机验收应另测一键安装与取消、断网试说、冷启动时松手、改稿、Esc 和卸载后自定义文件仍在。

可在设置中关闭语音按钮。若要释放磁盘空间，请先卸载托管插件。需要移除云端密钥时，在兼容模式下点击清除并保存，再停用语音输入。回退时配套切换语音路由、桌面访问检查和前端接入，保留原有配置与数据目录。
