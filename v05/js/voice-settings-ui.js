/* 彗心（Huixin）· 设置页「语音输入」与本地离线流式插件管理 UI */
(function () {
  const MH = (window.MH = window.MH || {});

  function createController(options) {
    const opts = options || {};
    const esc = opts.esc || MH.esc || ((s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
    const VI = opts.voiceInput || MH.voiceInput;

    const state = {
      draft: null,
      clearApiKey: false,
      dirty: false,
      loading: false,
      saving: false,
      testing: false,
      actionBusy: false,
      error: '',
      notice: '',
      testResult: null,
      devices: [],
      devicesLoaded: false
    };

    let hostEl = null;
    let testVoice = null;
    let unsubConfig = null;
    let alive = false;
    let configLoaded = false;
    // 待保存的密钥仅在当前表单内使用，不进入公开状态、配置快照或 HTML。
    let pendingKey = '';

    function resetPendingKey() {
      pendingKey = '';
      state.clearApiKey = false;
      const field = hostEl?.querySelector('#vs-oa-key');
      if (field) field.value = '';
    }

    function testDisabled() {
      return !alive || !configLoaded || state.loading || state.saving || state.dirty || !snap().backendAvailable;
    }

    function syncControls() {
      if (!hostEl) return;
      const saved = snap().config?.openai;
      const d = ensureDraft();
      const hasKey = saved?.hasApiKey && saved.baseUrl === d.openai.baseUrl && !state.clearApiKey;
      const keyInput = hostEl.querySelector('#vs-oa-key');
      if (keyInput) {
        if (keyInput.value !== pendingKey) keyInput.value = pendingKey;
        keyInput.placeholder = hasKey ? '已安全保存，留空保持不变；输入新值将覆盖' : '需要鉴权的云端接口请填写 Key，本机 whisper-server 可留空';
      }
      const clear = hostEl.querySelector('[data-vs-act="clear-key"]');
      if (clear) clear.hidden = !hasKey;
      const save = hostEl.querySelector('[data-vs-save]');
      if (save) save.disabled = state.saving || state.loading || !state.dirty || !configLoaded;
      const sync = hostEl.querySelector('[data-vs-sync]');
      if (sync) sync.textContent = state.dirty ? '有未保存的更改' : testDisabled() ? '等待同步' : '当前已与本机服务同步';
      const test = hostEl.querySelector('[data-vs-act="test"]');
      if (test) test.disabled = testDisabled() || !d.enabled || state.testing;
      const start = hostEl.querySelector('[data-vs-act="local-start"]');
      if (start) start.disabled = testDisabled() || !d.enabled || state.actionBusy || localStatus().starting;
      const hint = hostEl.querySelector('[data-vs-test-hint]');
      if (hint) {
        hint.textContent = state.dirty ? '请先保存更改，再试说或测试连接。'
          : testDisabled() ? '配置就绪后可以试说。'
          : !d.enabled ? '请启用语音输入并保存后再试说。'
          : d.provider === 'sherpa-paraformer' ? '语音留在本机，识别结果实时显示在上方。'
          : '停止录音后，音频将发送到 ' + d.openai.baseUrl + ' 进行转写。';
      }
      testVoice?.update();
    }

    function markDirty() {
      const firstEdit = !state.dirty;
      state.dirty = true;
      state.notice = '';
      state.error = '';
      state.testResult = null;
      if (firstEdit) testVoice?.cancel();
      syncControls();
    }

    function cloneConfig(cfg) {
      const base = VI ? VI.defaultConfig() : {};
      const src = cfg || base;
      return {
        version: 1,
        enabled: src.enabled !== false,
        provider: src.provider === 'openai-compat' ? 'openai-compat' : 'sherpa-paraformer',
        triggerMode: src.triggerMode === 'hold' ? 'hold' : 'toggle',
        shortcut: typeof src.shortcut === 'string' ? src.shortcut : 'Alt+V',
        deviceId: typeof src.deviceId === 'string' ? src.deviceId : '',
        insertSpace: Boolean(src.insertSpace),
        language: typeof src.language === 'string' ? src.language : 'auto',
        prompt: typeof src.prompt === 'string' ? src.prompt : '',
        local: Object.assign({}, base.local, src.local || {}),
        openai: Object.assign({}, base.openai, src.openai || {})
      };
    }

    function snap() {
      return VI ? VI.getSnapshot() : { loaded: false, backendAvailable: false, config: cloneConfig(), localStatus: {}, presets: [] };
    }

    function ensureDraft() {
      if (!state.draft) state.draft = cloneConfig(snap().config);
      return state.draft;
    }

    function localStatus() {
      return (snap().localStatus) || (VI ? VI.defaultLocalStatus() : {});
    }

    function isInstalling(ls) {
      const job = ls && ls.installJob;
      return Boolean(job && (job.state === 'downloading' || job.state === 'extracting' || job.state === 'verifying'));
    }

    async function refreshDevices() {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
        state.devices = [];
        state.devicesLoaded = true;
        repaint();
        return;
      }
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        state.devices = (list || [])
          .filter((d) => d && d.kind === 'audioinput')
          .map((d, idx) => ({
            deviceId: d.deviceId || '',
            label: d.label || ('麦克风设备 ' + (idx + 1))
          }));
      } catch (_) {
        state.devices = [];
      }
      state.devicesLoaded = true;
      repaint();
    }

    async function load(force) {
      if (!VI) return;
      const root = hostEl;
      state.loading = true;
      configLoaded = false;
      if (force) {
        testVoice?.cancel();
        resetPendingKey();
      }
      state.error = '';
      repaint();
      try {
        const res = await VI.loadConfig(!!force);
        if (!alive || hostEl !== root) return;
        configLoaded = true;
        if (!state.dirty || force) {
          state.draft = cloneConfig(res.config);
          resetPendingKey();
          state.dirty = false;
        }
      } catch (err) {
        if (!alive || hostEl !== root) return;
        state.error = err && err.status === 404
          ? '后端语音接口尚未就绪，请先启动包含语音模块的本机彗心服务。'
          : (err && err.message) || '读取语音配置失败';
      } finally {
        if (hostEl === root) {
          state.loading = false;
          if (alive) repaint();
        }
      }
    }

    function validateDraft(d) {
      const threads = Number(d.local.numThreads);
      if (!Number.isInteger(threads) || threads < 1 || threads > 8) {
        throw new Error('推理线程数应为 1 到 8 之间的整数');
      }
      const idleMin = Number(d.local.idleShutdownMinutes);
      if (!Number.isInteger(idleMin) || idleMin < 0 || idleMin > 1440) {
        throw new Error('空闲自动停止时间应为 0 到 1440 分钟的整数');
      }
      if (d.provider === 'openai-compat') {
        const rawUrl = String(d.openai.baseUrl || '').trim();
        if (!rawUrl) throw new Error('请输入 OpenAI 兼容语音接口地址（Base URL）');
        let parsed;
        try { parsed = new URL(rawUrl); } catch (_) { throw new Error('语音接口地址格式无效，请输入完整 http(s) URL'); }
        const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname);
        if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
          throw new Error('语音接口需要 HTTPS，只有本机回环地址可使用 HTTP');
        }
        if (parsed.username || parsed.password || /[?#]/.test(rawUrl)) {
          throw new Error('语音接口地址不能包含账号密码、查询参数或片段');
        }
        if (d.openai.preset === 'whisper-local' && !loopback) {
          throw new Error('本机 whisper-server 仅支持本机回环地址，其他地址请选择自定义接口');
        }
        if (!String(d.openai.model || '').trim()) {
          throw new Error('请输入语音转写模型名称');
        }
      }
    }

    async function saveConfig() {
      if (!VI || state.saving || state.loading || !state.dirty || !alive || !configLoaded) return;
      const root = hostEl;
      const d = ensureDraft();
      // 离线模式保存时，不让隐藏表单中尚未确认的地址替换原有密钥绑定。
      const endpoint = d.provider === 'openai-compat' ? d.openai : snap().config.openai;
      state.error = '';
      state.notice = '';
      try {
        validateDraft(d);
      } catch (err) {
        state.error = err.message;
        repaint();
        return;
      }

      const payload = {
        version: 1,
        enabled: !!d.enabled,
        provider: d.provider,
        triggerMode: d.triggerMode,
        shortcut: String(d.shortcut || '').trim(),
        deviceId: String(d.deviceId || ''),
        insertSpace: !!d.insertSpace,
        language: d.language || 'auto',
        prompt: String(d.prompt || '').trim().slice(0, 400),
        local: {
          runtimeVersion: d.local.runtimeVersion || 'v2.0.4',
          modelId: d.local.modelId || 'streaming-paraformer-bilingual-zh-en-int8',
          mirror: d.local.mirror || 'auto',
          customBinaryPath: String(d.local.customBinaryPath || '').trim(),
          customModelDir: String(d.local.customModelDir || '').trim(),
          numThreads: Number(d.local.numThreads) || 2,
          idleShutdownMinutes: Number(d.local.idleShutdownMinutes)
        },
        openai: {
          preset: endpoint.preset || 'custom',
          baseUrl: String(endpoint.baseUrl || '').trim(),
          model: String(endpoint.model || '').trim()
        }
      };
      if (d.provider === 'openai-compat') {
        if (pendingKey.trim()) payload.openai.apiKey = pendingKey.trim();
        else if (state.clearApiKey) payload.openai.clearApiKey = true;
      }

      state.saving = true;
      repaint();
      try {
        const res = await VI.api().saveConfig(payload);
        if (!res?.config) throw new Error('未收到保存后的语音配置，请重新读取确认。');
        VI.setSnapshot(res);
        if (!alive || hostEl !== root) return;
        configLoaded = true;
        state.draft = cloneConfig(res.config);
        resetPendingKey();
        state.dirty = false;
        state.notice = '语音输入设置已保存并立即生效。';
        if (typeof MH.toast === 'function') MH.toast('语音设置已保存');
      } catch (err) {
        if (!alive || hostEl !== root) return;
        state.error = (err && err.message) || '保存语音配置失败';
      } finally {
        state.saving = false;
        if (alive) repaint();
      }
    }

    async function runLocalAction(fn, okNotice) {
      if (!VI || state.actionBusy) return;
      state.actionBusy = true;
      state.error = '';
      state.notice = '';
      repaint();
      try {
        const res = await fn();
        if (res && res.localStatus) VI.setSnapshot({ localStatus: res.localStatus });
        else if (res && res.config) VI.setSnapshot(res);
        if (okNotice) state.notice = okNotice;
      } catch (err) {
        state.error = (err && err.message) || '本地语音插件操作失败';
      } finally {
        state.actionBusy = false;
        if (alive) repaint();
      }
    }

    async function runTest() {
      if (!VI || state.testing || testDisabled() || !ensureDraft().enabled) return;
      const root = hostEl;
      const tested = snap().config;
      state.testing = true;
      state.error = '';
      state.testResult = null;
      repaint();
      try {
        const res = await VI.api().test({});
        if (!alive || hostEl !== root || state.dirty || tested !== snap().config) return;
        if (res?.localStatus) VI.setSnapshot({ localStatus: res.localStatus });
        state.testResult = {
          ok: res && res.ok !== false,
          text: (res && res.detail) || ('连通正常' + (res && res.latencyMs != null ? '（耗时 ' + res.latencyMs + ' ms）' : ''))
        };
      } catch (err) {
        if (!alive || hostEl !== root || state.dirty || tested !== snap().config) return;
        state.testResult = { ok: false, text: (err && err.message) || '连接测试失败' };
      } finally {
        state.testing = false;
        if (alive) repaint();
      }
    }

    function localBadgeHtml(ls) {
      if (isInstalling(ls)) {
        const pct = Math.max(0, Math.min(100, Math.round((ls.installJob && ls.installJob.percent) || 0)));
        return '<span class="vs-pill is-accent">安装中 ' + pct + '%</span>';
      }
      if (ls.installed && ls.running) return '<span class="vs-pill is-ok">本机运行中</span>';
      if (ls.installed && ls.starting) return '<span class="vs-pill is-accent">启动中…</span>';
      if (ls.installed) return '<span class="vs-pill is-ok">已安装 · 按需自启</span>';
      if (ls.managedInstalled && !ls.usingCustomPaths) return '<span class="vs-pill is-warn">文件不完整</span>';
      return '<span class="vs-pill is-warn">未安装</span>';
    }

    function downloadEstimateLabel(ls, mirror) {
      const needRuntime = !ls.runtimeInstalled;
      const needModel = !ls.modelInstalled;
      if (needRuntime && !needModel) return '约 31 MB';
      if (!needRuntime && needModel) return mirror === 'github' ? '约 1 GB' : '约 226 MB';
      return mirror === 'github' ? '约 1 GB' : '约 257 MB';
    }

    function renderInner() {
      const d = ensureDraft();
      const s = snap();
      const ls = localStatus();
      const installing = isInstalling(ls);
      const job = ls.installJob || {};
      const disabled = state.saving || state.loading || !configLoaded ? ' disabled' : '';
      const fmtBytes = VI ? VI.formatBytes : (n) => String(n || 0);
      const presets = s.presets && s.presets.length ? s.presets : (VI ? VI.DEFAULT_PRESETS : []);
      const oa = d.openai || {};

      let providerPanelHtml = '';
      if (d.provider === 'sherpa-paraformer') {
        const pct = Math.max(0, Math.min(100, Math.round(job.percent || 0)));
        const progressHtml = installing ? (
          '<div class="vs-progress-wrap" role="status">' +
          '<div class="vs-progress-row"><span>' + esc(job.stageLabel || '正在准备下载本地语音插件…') + '</span>' +
          '<span>' + (job.totalBytes > 0 ? esc(fmtBytes(job.downloadedBytes) + ' / ' + fmtBytes(job.totalBytes)) + ' · ' : '') + pct + '%</span></div>' +
          '<div class="vs-progress-track"><div class="vs-progress-fill" style="width:' + pct + '%"></div></div>' +
          '</div>'
        ) : (job.state === 'error' && job.error ? '<p class="vs-alert" role="alert">上次下载未完成：' + esc(job.error) + '</p>' : '');

        const isPartialManaged = !ls.installed && Boolean(ls.managedInstalled) && !ls.usingCustomPaths;
        const missingHint = isPartialManaged && !installing
          ? '<p class="vs-alert" role="status">检测到本地托管语音插件文件不完整（' +
            (!ls.runtimeInstalled && !ls.modelInstalled ? '缺少推理引擎与流式模型' : !ls.runtimeInstalled ? '缺少推理引擎运行库（如 onnxruntime.dll）' : '缺少流式模型文件') +
            '），点击右上角「一键修复下载」即可自动补齐，已就绪的文件会通过校验复用。</p>'
          : '';

        let actionsHtml = '';
        if (installing) {
          actionsHtml = '<button type="button" class="btn btn-secondary btn-sm" data-vs-act="local-cancel"' + (state.actionBusy ? ' disabled' : '') + '>取消下载</button>';
        } else {
          if (ls.installed) {
            actionsHtml = (ls.running
              ? '<button type="button" class="btn btn-secondary btn-sm" data-vs-act="local-stop"' + (state.actionBusy ? ' disabled' : '') + '>停止引擎</button>'
              : '<button type="button" class="btn btn-primary btn-sm" data-vs-act="local-start"' + (state.actionBusy || ls.starting ? ' disabled' : '') + '>立即启动</button>') +
              '<button type="button" class="btn btn-secondary btn-sm" data-vs-act="test">' + (state.testing ? '检查中…' : '状态自检') + '</button>';
          } else {
            if (!ls.usingCustomPaths) {
              const btnLabel = isPartialManaged
                ? '一键修复下载（' + downloadEstimateLabel(ls, d.local.mirror) + '）'
                : '一键下载安装（' + downloadEstimateLabel(ls, d.local.mirror) + '）';
              actionsHtml = '<button type="button" class="btn btn-primary btn-sm" data-vs-act="local-install"' + (state.actionBusy || ls.platformSupported === false ? ' disabled' : '') + '>' +
                (MH.icon ? MH.icon('download', 'ic-sm') : '') + ' ' + btnLabel + '</button>';
            }
            actionsHtml += '<button type="button" class="btn btn-secondary btn-sm" data-vs-act="local-refresh"' + (state.loading ? ' disabled' : '') + '>刷新状态</button>';
          }
          if (ls.managedInstalled) {
            actionsHtml += '<button type="button" class="btn btn-plain btn-sm" data-vs-act="local-uninstall"' + (state.actionBusy ? ' disabled' : '') + '>卸载托管插件</button>';
          }
        }

        providerPanelHtml =
          '<div class="st-group-head"><h2 class="st-group-title">本地离线流式插件（sherpa-onnx · Streaming Paraformer）</h2></div>' +
          '<div class="st-card"><div class="vs-plugin-box">' +
          '<div class="vs-plugin-head">' +
          '<div class="vs-plugin-meta">' +
          '<div class="vs-plugin-title"><span>中英双语实时流式语音识别</span>' + localBadgeHtml(ls) + '</div>' +
          '<div class="vs-plugin-sub">基于 <b>sherpa-onnx v2.0.4</b> 与 <b>Streaming Paraformer int8</b>。安装后在本机 CPU 上离线识别，边说边显示文字。</div>' +
          '</div>' +
          '<div class="vs-plugin-actions">' + actionsHtml + '</div>' +
          '</div>' +
          progressHtml +
          missingHint +
          (ls.lastError ? '<p class="vs-alert" role="alert">' + esc(ls.lastError) + '</p>' : '') +
          '<div class="vs-specs">' +
          '<div class="vs-spec"><div class="vs-spec-k">推理引擎</div><div class="vs-spec-v">' + (ls.runtimeInstalled ? '已就绪 · v2.0.4' : '待下载（~31 MB）') + '</div></div>' +
          '<div class="vs-spec"><div class="vs-spec-k">流式模型</div><div class="vs-spec-v">' + (ls.modelInstalled ? '已就绪 · Paraformer int8' : '待下载（~226 MB）') + '</div></div>' +
          '<div class="vs-spec"><div class="vs-spec-k">托管文件占用</div><div class="vs-spec-v">' + (ls.diskBytes > 0 ? esc(fmtBytes(ls.diskBytes)) : '0 B（未占用）') + '</div></div>' +
          '<div class="vs-spec"><div class="vs-spec-k">托管插件目录</div><div class="vs-spec-v">' + esc(ls.installDir || '首次安装自动创建') + '</div></div>' +
          '</div>' +
          '<div class="st-rule"><div class="vs-inline-grid">' +
          '<label class="field" for="vs-local-mirror"><span class="field-label">模型下载源</span>' +
          '<select class="select" id="vs-local-mirror" data-vs-field="local.mirror"' + disabled + '>' +
          [['auto', '自动优选（国内优先 hf-mirror）'], ['hf-mirror', 'hf-mirror 镜像'], ['huggingface', 'Hugging Face 官方'], ['github', 'GitHub Releases（完整包约 1 GB）']].map(([v, label]) =>
            '<option value="' + v + '"' + (d.local.mirror === v ? ' selected' : '') + '>' + esc(label) + '</option>'
          ).join('') + '</select></label>' +
          '<label class="field" for="vs-local-threads"><span class="field-label">CPU 推理线程数（1–8）</span>' +
          '<input class="input" id="vs-local-threads" type="number" min="1" max="8" step="1" data-vs-field="local.numThreads" value="' + esc(String(d.local.numThreads ?? 2)) + '"' + disabled + '></label>' +
          '<label class="field" for="vs-local-idle"><span class="field-label">空闲自动停止（分钟，0 为常驻）</span>' +
          '<input class="input" id="vs-local-idle" type="number" min="0" max="1440" step="1" data-vs-field="local.idleShutdownMinutes" value="' + esc(String(d.local.idleShutdownMinutes ?? 10)) + '"' + disabled + '></label>' +
          '</div>' +
          '<div class="vs-inline-grid" style="margin-top:10px">' +
          '<label class="field" for="vs-local-bin"><span class="field-label">自定义 sherpa-onnx 运行库（可选）</span>' +
          '<div style="display:flex;gap:6px"><input class="input" id="vs-local-bin" type="text" placeholder="留空使用插件自动下载路径" data-vs-field="local.customBinaryPath" value="' + esc(d.local.customBinaryPath || '') + '"' + disabled + '>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-vs-act="browse-bin"' + disabled + '>浏览</button></div></label>' +
          '<label class="field" for="vs-local-model"><span class="field-label">自定义 Paraformer 模型目录（可选）</span>' +
          '<div style="display:flex;gap:6px"><input class="input" id="vs-local-model" type="text" placeholder="含 encoder.int8.onnx、decoder.int8.onnx、tokens.txt" data-vs-field="local.customModelDir" value="' + esc(d.local.customModelDir || '') + '"' + disabled + '>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-vs-act="browse-model"' + disabled + '>浏览</button></div></label>' +
          '</div><p class="st-foot">离线导入时，选择 v2.0.4 官方解压包里的 bin/sherpa-onnx-online-websocket-server.exe 定位运行库，保留 bin 和 lib 目录中的配套 DLL。识别进程通过本机管道通信。卸载只移除托管文件，保留自定义目录。</p></div>' +
          '</div></div>';
      } else {
        providerPanelHtml =
          '<div class="st-group-head"><h2 class="st-group-title">OpenAI 兼容语音转写接口（录完即转）</h2></div>' +
          '<div class="st-card"><div class="vs-plugin-box">' +
          '<div class="vs-presets">' +
          presets.map((p) =>
            '<button type="button" class="vs-preset-btn' + (oa.preset === p.id ? ' is-active' : '') + '" data-vs-preset="' + esc(p.id) + '">' + esc(p.label) + '</button>'
          ).join('') +
          '</div>' +
          '<div class="vs-inline-grid">' +
          '<label class="field" for="vs-oa-url"><span class="field-label">接口地址（HTTPS 或本机回环 HTTP）</span>' +
          '<input class="input" id="vs-oa-url" type="url" autocomplete="off" placeholder="https://api.siliconflow.cn/v1" data-vs-field="openai.baseUrl" value="' + esc(oa.baseUrl || '') + '"' + disabled + '></label>' +
          '<label class="field" for="vs-oa-model"><span class="field-label">语音模型名称</span>' +
          '<input class="input" id="vs-oa-model" type="text" autocomplete="off" placeholder="FunAudioLLM/SenseVoiceSmall" data-vs-field="openai.model" value="' + esc(oa.model || '') + '"' + disabled + '></label>' +
          '</div>' +
          '<div class="vs-inline-grid">' +
          '<label class="field" for="vs-oa-key"><span class="field-label">API Key（通过 Windows 凭据管理器加密保存，不落明文）</span>' +
          '<div style="display:flex;gap:6px;align-items:center"><input class="input" id="vs-oa-key" type="password" autocomplete="new-password" data-vs-field="openai.apiKey"' + disabled + '>' +
          '<button type="button" class="btn btn-plain btn-sm" data-vs-act="clear-key" hidden' + disabled + '>清除密钥</button>' +
          '</div></label>' +
          '<label class="field" for="vs-oa-lang"><span class="field-label">识别语言</span>' +
          '<select class="select" id="vs-oa-lang" data-vs-field="language"' + disabled + '>' +
          [['auto', '自动检测（中英混说）'], ['zh', '中文'], ['en', 'English']].map(([v, label]) =>
            '<option value="' + v + '"' + (d.language === v ? ' selected' : '') + '>' + esc(label) + '</option>'
          ).join('') + '</select></label>' +
          '</div>' +
          '<label class="field" for="vs-oa-prompt"><span class="field-label">术语热词提示（可选，帮助识别代码与专有名词）</span>' +
          '<input class="input" id="vs-oa-prompt" type="text" placeholder="例如：Huixin, Codex, Claude, API, SSE, Electron" data-vs-field="prompt" value="' + esc(d.prompt || '') + '"' + disabled + '></label>' +
          '<div class="vs-plugin-actions">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-vs-act="test"' + (state.testing || state.dirty ? ' disabled' : '') + '>' + (state.testing ? '测试中…' : '测试接口连通') + '</button>' +
          (state.dirty ? '<span class="st-foot" style="margin:0">请先保存修改后再测试连通性</span>' : '') +
          '</div>' +
          '</div></div>';
      }

      const deviceOptions = ['<option value="">跟随系统默认麦克风</option>'].concat(
        state.devices.map((dev) => '<option value="' + esc(dev.deviceId) + '"' + (d.deviceId === dev.deviceId ? ' selected' : '') + '>' + esc(dev.label) + '</option>')
      ).join('');

      return '<form data-vs-form novalidate>' +
        '<div class="st-group-head"><h2 class="st-group-title">识别模式</h2></div>' +
        '<div class="st-card"><div class="vs-providers" role="radiogroup" aria-label="语音识别引擎">' +
        '<button type="button" class="vs-provider-card' + (d.provider === 'sherpa-paraformer' ? ' is-active' : '') + '" data-vs-provider="sherpa-paraformer" aria-pressed="' + (d.provider === 'sherpa-paraformer') + '">' +
        '<div class="vs-provider-head"><span class="vs-provider-title">本地离线实时流式（推荐）</span>' + localBadgeHtml(ls) + '</div>' +
        '<div class="vs-provider-desc">sherpa-onnx + Streaming Paraformer 中英双语。按需插件化下载，永久免费离线，边说边逐字上屏。</div>' +
        '</button>' +
        '<button type="button" class="vs-provider-card' + (d.provider === 'openai-compat' ? ' is-active' : '') + '" data-vs-provider="openai-compat" aria-pressed="' + (d.provider === 'openai-compat') + '">' +
        '<div class="vs-provider-head"><span class="vs-provider-title">OpenAI 兼容接口（备选）</span><span class="vs-pill">' + (oa.baseUrl ? '已配置' : '按需配置') + '</span></div>' +
        '<div class="vs-provider-desc">兼容硅基流动 SenseVoiceSmall、本机 whisper-server 或 Groq，录完转写并支持失败重试。</div>' +
        '</button>' +
        '</div></div>' +

        providerPanelHtml +

        '<div class="st-group-head"><h2 class="st-group-title">录音与交互习惯</h2></div>' +
        '<div class="st-card">' +
        '<label class="st-row"><span class="st-row-main"><span class="st-row-label">启用输入框语音按钮</span><span class="st-row-desc">在首页与对话输入框右下角显示麦克风按钮，并启用快捷键触发。</span></span><span class="st-row-ctrl"><input type="checkbox" data-vs-field="enabled"' + (d.enabled ? ' checked' : '') + disabled + '></span></label>' +
        '<div class="st-row"><div class="st-row-main"><div class="st-row-label">麦克风触发方式</div><div class="st-row-desc">点击切换适合长段口述；按住说话松手即停。</div></div><div class="st-row-ctrl">' +
        '<select class="select" data-vs-field="triggerMode"' + disabled + '>' +
        '<option value="toggle"' + (d.triggerMode === 'toggle' ? ' selected' : '') + '>点击切换（推荐）</option>' +
        '<option value="hold"' + (d.triggerMode === 'hold' ? ' selected' : '') + '>按住说话</option>' +
        '</select></div></div>' +
        '<div class="st-row"><div class="st-row-main"><div class="st-row-label">全局快捷键</div><div class="st-row-desc">输入框聚焦或未聚焦均可快速唤起当前会话语音输入；录音时按 Esc 取消并还原。</div></div><div class="st-row-ctrl">' +
        '<select class="select" data-vs-field="shortcut"' + disabled + '>' +
        [['Alt+V', 'Alt + V（默认）'], ['Ctrl+Shift+V', 'Ctrl + Shift + V'], ['F9', 'F9'], ['', '关闭快捷键']].map(([v, label]) =>
          '<option value="' + v + '"' + (d.shortcut === v ? ' selected' : '') + '>' + esc(label) + '</option>'
        ).join('') + '</select></div></div>' +
        '<div class="st-row"><div class="st-row-main"><div class="st-row-label">麦克风输入设备</div><div class="st-row-desc">若录音无声，请点击刷新并在列表中选择正确的麦克风。</div></div><div class="st-row-ctrl" style="display:flex;gap:6px;align-items:center">' +
        '<select class="select" data-vs-field="deviceId"' + disabled + '>' + deviceOptions + '</select>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-vs-act="refresh-devices">刷新</button>' +
        '</div></div>' +
        '<label class="st-row"><span class="st-row-main"><span class="st-row-label">插入文字前后自动补空格</span><span class="st-row-desc">在英文草稿中间追加语音内容时，自动与前后词留出空格。</span></span><span class="st-row-ctrl"><input type="checkbox" data-vs-field="insertSpace"' + (d.insertSpace ? ' checked' : '') + disabled + '></span></label>' +
        '</div>' +

        (state.testResult ? '<p class="vs-alert' + (state.testResult.ok ? ' is-ok' : '') + '" role="status" style="margin-top:12px">' + esc(state.testResult.text) + '</p>' : '') +
        (state.notice ? '<p class="vs-alert is-ok" role="status" style="margin-top:12px">' + esc(state.notice) + '</p>' : '') +
        (state.error ? '<p class="vs-alert" role="alert" style="margin-top:12px">' + esc(state.error) + '</p>' : '') +

        '<div class="page-actions" style="margin-top:14px">' +
        '<button class="btn btn-primary" type="submit" data-vs-save' + (state.saving || !state.dirty ? ' disabled' : '') + '>' + (state.saving ? '正在保存…' : '保存语音设置') + '</button>' +
        '<button class="btn btn-secondary" type="button" data-vs-act="reload"' + (state.saving || state.loading ? ' disabled' : '') + '>重新读取</button>' +
        '<span class="st-foot" style="margin:0" data-vs-sync role="status"></span>' +
        '</div>' +
        '</form>';
    }

    function render() {
      // 返回静态稳定骨架，确保设置页收到无关 SSE 刷新时不会替换宿主节点、中断监听或试说录音。
      return '<section class="st-group" data-g="voice-settings" data-voice-settings-root>' +
        '<div data-vs-dynamic><div class="st-card"><div class="vs-plugin-box"><span class="st-foot" style="margin:0">正在加载语音输入设置…</span></div></div></div>' +
        '<div class="st-group-head" style="margin-top:18px"><h2 class="st-group-title">实时语音试说自检</h2></div>' +
        '<div class="st-card"><div class="vs-test-box" data-vs-playground>' +
        '<textarea class="textarea vs-test-output" data-vs-test-input placeholder="安装或配置完成后，点下方麦克风直接试说一句，验证麦克风权限与边说边逐字上屏效果…"></textarea>' +
        '<div data-vs-test-bar-host></div>' +
        '<div class="vs-test-bar">' +
        '<span class="cmp-voice-slot" data-vs-test-mic-slot></span>' +
        '<span class="st-foot" data-vs-test-hint style="margin:0"></span>' +
        '<button type="button" class="btn btn-plain btn-sm" style="margin-left:auto" data-vs-act="clear-test">清空</button>' +
        '</div>' +
        '</div></div>' +
        '</section>';
    }

    function repaint() {
      if (!hostEl) return;
      const dyn = hostEl.querySelector('[data-vs-dynamic]');
      if (!dyn) return;
      // 保留当前聚焦输入框的光标，避免每次轮询进度条打断用户输入
      const active = document.activeElement;
      const focusedField = active && dyn.contains(active) && active.dataset && active.dataset.vsField ? active.dataset.vsField : null;
      const selStart = focusedField && typeof active.selectionStart === 'number' ? active.selectionStart : null;
      const selEnd = focusedField && typeof active.selectionEnd === 'number' ? active.selectionEnd : null;

      dyn.innerHTML = renderInner();
      syncControls();

      if (focusedField) {
        const next = dyn.querySelector('[data-vs-field="' + focusedField + '"]');
        if (next && typeof next.focus === 'function') {
          next.focus();
          if (selStart !== null && typeof next.setSelectionRange === 'function') {
            try { next.setSelectionRange(selStart, selEnd); } catch (_) {}
          }
        }
      }
    }

    function updateField(key, value) {
      const d = ensureDraft();
      if (key === 'openai.apiKey') {
        pendingKey = String(value || '');
        state.clearApiKey = false;
      } else if (key.startsWith('local.')) {
        const sub = key.slice(6);
        d.local[sub] = (sub === 'numThreads' || sub === 'idleShutdownMinutes') ? Number(value) : value;
      } else if (key.startsWith('openai.')) {
        const sub = key.slice(7);
        if (sub === 'baseUrl' && d.openai.baseUrl !== value) resetPendingKey();
        d.openai[sub] = value;
      } else {
        d[key] = value;
      }
      markDirty();
      if (key === 'local.mirror') repaint();
    }

    function mount(host) {
      const root = host && (host.matches && host.matches('[data-voice-settings-root]') ? host : host.querySelector('[data-voice-settings-root]'));
      if (!root) return () => {};
      hostEl = root;
      alive = true;
      repaint();

      // 挂载独立试说麦克风实例，repaint 不会销毁该区域
      const testInput = root.querySelector('[data-vs-test-input]');
      const testMicSlot = root.querySelector('[data-vs-test-mic-slot]');
      const testBarHost = root.querySelector('[data-vs-test-bar-host]');
      if (VI && testInput && testMicSlot) {
        testVoice = VI.mount({
          slotEl: testMicSlot,
          barHostEl: testBarHost,
          input: testInput,
          isDisabled: testDisabled
        });
      }

      const onInput = (e) => {
        const el = e.target;
        const field = el && el.dataset && el.dataset.vsField;
        if (!field || state.saving || state.loading || !configLoaded) return;
        updateField(field, el.type === 'checkbox' ? el.checked : el.value);
      };

      const onClick = async (e) => {
        if (state.saving || state.loading) return;
        if (!configLoaded && !e.target?.closest?.('[data-vs-act="reload"]')) return;
        const provBtn = e.target && e.target.closest && e.target.closest('[data-vs-provider]');
        if (provBtn) {
          const nextProv = provBtn.dataset.vsProvider;
          const d = ensureDraft();
          if (d.provider !== nextProv) {
            resetPendingKey();
            d.provider = nextProv;
            markDirty();
            repaint();
          }
          return;
        }

        const presetBtn = e.target && e.target.closest && e.target.closest('[data-vs-preset]');
        if (presetBtn) {
          const pid = presetBtn.dataset.vsPreset;
          const presets = snap().presets && snap().presets.length ? snap().presets : (VI ? VI.DEFAULT_PRESETS : []);
          const found = presets.find((p) => p.id === pid);
          const d = ensureDraft();
          if (!found) return;
          if (d.openai.preset !== pid || (pid !== 'custom' && d.openai.baseUrl !== found.baseUrl)) resetPendingKey();
          d.openai.preset = pid;
          if (pid !== 'custom') {
            d.openai.baseUrl = found.baseUrl || '';
            d.openai.model = found.model || '';
          }
          markDirty();
          repaint();
          return;
        }

        const actBtn = e.target && e.target.closest && e.target.closest('[data-vs-act]');
        if (!actBtn || actBtn.disabled) return;
        const act = actBtn.dataset.vsAct;

        if (act === 'reload') {
          load(true);
        } else if (act === 'refresh-devices') {
          refreshDevices();
        } else if (act === 'clear-test') {
          testVoice?.cancel();
          if (testInput) { testInput.value = ''; testInput.focus(); }
        } else if (act === 'clear-key') {
          resetPendingKey();
          state.clearApiKey = true;
          markDirty();
          repaint();
        } else if (act === 'test') {
          runTest();
        } else if (act === 'local-install') {
          const mirror = ensureDraft().local.mirror || 'auto';
          runLocalAction(() => VI.triggerLocalInstall(mirror), '已开始下载本地离线流式语音插件，请稍候…');
        } else if (act === 'local-cancel') {
          runLocalAction(() => VI.cancelLocalInstall(), '已取消本地插件下载。');
        } else if (act === 'local-start') {
          runLocalAction(() => VI.api().localStart(), '本地离线流式语音引擎已启动。');
        } else if (act === 'local-stop') {
          runLocalAction(() => VI.api().localStop(), '本地离线流式语音引擎已停止并释放内存。');
        } else if (act === 'local-refresh') {
          runLocalAction(() => VI.api().localStatus(), '');
        } else if (act === 'local-uninstall') {
          const doUninstall = () => runLocalAction(() => VI.api().localUninstall(), '已卸载托管的离线语音插件，自定义目录已保留。');
          if (typeof MH.confirm === 'function') {
            MH.confirm({
              title: '卸载本地离线语音插件？',
              desc: '将停止本地语音引擎，仅删除彗心下载的运行库与模型文件，保留自定义目录。',
              ok: '确认卸载',
              danger: true,
              onOk: doUninstall
            });
          } else if (typeof window.confirm === 'function' && window.confirm('确认停止引擎并删除彗心下载的运行库与模型文件？自定义目录会保留。')) {
            doUninstall();
          }
        } else if (act === 'browse-bin' || act === 'browse-model') {
          try {
            const binary = act === 'browse-bin';
            const res = binary
              ? await MH.api?.integrations?.browseFile?.({ filters: 'exe', title: '选择 sherpa-onnx-online-websocket-server.exe' })
              : await MH.api?.integrations?.browseFolder?.({ title: '选择 Streaming Paraformer 模型文件夹' });
            if (!alive || hostEl !== root || state.saving || state.loading) return;
            if (!res || res.error) throw new Error(res?.error || '无法打开选择窗口，请手动输入路径。');
            if (res.path) {
              updateField(binary ? 'local.customBinaryPath' : 'local.customModelDir', res.path);
              repaint();
            }
          } catch (err) {
            if (!alive || hostEl !== root) return;
            state.error = err?.message || '选择路径失败，请手动输入。';
            repaint();
          }
        }
      };

      const onSubmit = (e) => {
        if (e.target && e.target.matches('[data-vs-form]')) {
          e.preventDefault();
          saveConfig();
        }
      };

      root.addEventListener('input', onInput);
      root.addEventListener('change', onInput);
      root.addEventListener('click', onClick);
      root.addEventListener('submit', onSubmit);

      if (typeof MH.on === 'function') {
        unsubConfig = MH.on('voice-config', (nextSnap) => {
          if (!alive) return;
          if (!state.dirty && nextSnap && nextSnap.config) {
            state.draft = cloneConfig(nextSnap.config);
          }
          const nextJobState = nextSnap && nextSnap.localStatus && nextSnap.localStatus.installJob && nextSnap.localStatus.installJob.state;
          if (nextJobState === 'done') {
            state.notice = '本地离线流式语音插件已就绪，点击麦克风即可边说边逐字上屏。';
          } else if (nextJobState === 'error' || nextJobState === 'cancelled') {
            if (state.notice && state.notice.includes('已开始下载')) state.notice = '';
          }
          repaint();
        });
      }

      load(true);
      refreshDevices();

      return function unmount() {
        alive = false;
        configLoaded = false;
        resetPendingKey();
        state.draft = null;
        state.dirty = false;
        state.testResult = null;
        state.notice = '';
        root.removeEventListener('input', onInput);
        root.removeEventListener('change', onInput);
        root.removeEventListener('click', onClick);
        root.removeEventListener('submit', onSubmit);
        if (unsubConfig) { unsubConfig(); unsubConfig = null; }
        if (testVoice) { testVoice.destroy(); testVoice = null; }
        hostEl = null;
      };
    }

    return { render, mount, load, saveConfig, state };
  }

  MH.voiceSettingsUI = createController();
  MH.createVoiceSettingsUI = createController;
})();
