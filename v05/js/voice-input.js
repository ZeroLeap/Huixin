/* 彗心（Huixin）· 语音输入模块
   支持：
   1. 本地离线实时流式识别（sherpa-onnx + Streaming Paraformer，WS 边说边逐字上屏）
   2. OpenAI 兼容语音转写接口（16kHz WAV 录完转写 + 失败缓存一键重试）
   纯前端音频采集与 16kHz 重采样，不依赖 ffmpeg。 */
(function () {
  const MH = (window.MH = window.MH || {});
  const TARGET_SAMPLE_RATE = 16000;
  const STREAM_CHUNK_SAMPLES = 1600; // 100ms @ 16kHz
  const CONNECT_WAIT_MS = 48000;
  const MAX_PRECONNECT_SAMPLES = TARGET_SAMPLE_RATE * 45;
  const MAX_RECORD_SECONDS = 120;
  const SILENCE_PEAK_THRESHOLD = 0.004;
  const FLUSH_WAIT_MS = 10000;

  const DEFAULT_PRESETS = [
    { id: 'siliconflow', label: '硅基流动（SenseVoiceSmall）', baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall', needsKey: true },
    { id: 'whisper-local', label: '本机 whisper-server（离线）', baseUrl: 'http://127.0.0.1:8080/v1', model: 'whisper-1', needsKey: false },
    { id: 'groq', label: 'Groq（高速 Whisper Turbo）', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', needsKey: true },
    { id: 'custom', label: '自定义 OpenAI 兼容接口', baseUrl: '', model: '', needsKey: false }
  ];

  function defaultConfig() {
    return {
      version: 1,
      enabled: true,
      provider: 'sherpa-paraformer',
      triggerMode: 'toggle',
      shortcut: 'Alt+V',
      deviceId: '',
      insertSpace: false,
      language: 'auto',
      prompt: '',
      local: {
        runtimeVersion: 'v2.0.4',
        modelId: 'streaming-paraformer-bilingual-zh-en-int8',
        mirror: 'auto',
        customBinaryPath: '',
        customModelDir: '',
        numThreads: 2,
        idleShutdownMinutes: 10
      },
      openai: {
        preset: 'siliconflow',
        baseUrl: 'https://api.siliconflow.cn/v1',
        model: 'FunAudioLLM/SenseVoiceSmall',
        hasApiKey: false,
        credentialRef: null
      }
    };
  }

  function defaultLocalStatus() {
    return {
      installed: false,
      runtimeInstalled: false,
      modelInstalled: false,
      running: false,
      starting: false,
      port: null,
      installDir: '',
      diskBytes: 0,
      binaryPath: '',
      modelDir: '',
      platformSupported: true,
      installJob: null,
      lastError: ''
    };
  }

  /* =====================================================================
     纯算法与协议辅助（同步导出供单元测试验证）
     ===================================================================== */

  /** 连续相位线性重采样器：支持逐块流式重采样，避免分块边界爆音 */
  function createResampler(inputRate, outputRate) {
    const srcRate = Number(inputRate) || TARGET_SAMPLE_RATE;
    const dstRate = Number(outputRate) || TARGET_SAMPLE_RATE;
    if (srcRate === dstRate) {
      return {
        push(samples) {
          return samples instanceof Float32Array ? new Float32Array(samples) : Float32Array.from(samples || []);
        },
        reset() {}
      };
    }
    const ratio = srcRate / dstRate;
    let carry = null;
    let pos = 0;
    return {
      push(input) {
        const chunk = input instanceof Float32Array ? input : Float32Array.from(input || []);
        if (!chunk.length) return new Float32Array(0);
        let buf = chunk;
        if (carry && carry.length) {
          buf = new Float32Array(carry.length + chunk.length);
          buf.set(carry, 0);
          buf.set(chunk, carry.length);
        }
        const maxPos = buf.length - 1;
        if (maxPos <= 0 || pos >= maxPos) {
          carry = buf;
          return new Float32Array(0);
        }
        const outLen = Math.floor((maxPos - pos) / ratio) + 1;
        const out = new Float32Array(outLen);
        for (let i = 0; i < outLen; i++) {
          const idx = Math.floor(pos);
          const frac = pos - idx;
          const a = buf[idx];
          const b = idx + 1 < buf.length ? buf[idx + 1] : a;
          out[i] = a + (b - a) * frac;
          pos += ratio;
        }
        // 采样步长可能越过这块的末尾，跨块的跳过量必须留到下一次 push。
        const consumed = Math.min(buf.length, Math.floor(pos));
        carry = buf.subarray(consumed);
        pos -= consumed;
        return out;
      },
      reset() {
        carry = null;
        pos = 0;
      }
    };
  }

  function resampleTo16k(samples, inputSampleRate) {
    const r = createResampler(inputSampleRate, TARGET_SAMPLE_RATE);
    return r.push(samples);
  }

  /** 将多块 16kHz Float32 音频编码为标准 16-bit 单声道 RIFF WAV */
  function encodeWav16k(chunks, sampleRate) {
    const sr = Number(sampleRate) || TARGET_SAMPLE_RATE;
    const list = Array.isArray(chunks) ? chunks : [chunks];
    let totalSamples = 0;
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].length) totalSamples += list[i].length;
    }
    const dataBytes = totalSamples * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);      // PCM fmt chunk size
    view.setUint16(20, 1, true);       // Linear PCM
    view.setUint16(22, 1, true);       // Mono
    view.setUint32(24, sr, true);      // Sample rate
    view.setUint32(28, sr * 2, true);  // Byte rate
    view.setUint16(32, 2, true);       // Block align
    view.setUint16(34, 16, true);      // Bits per sample
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);

    let offset = 44;
    for (let c = 0; c < list.length; c++) {
      const ch = list[c];
      if (!ch || !ch.length) continue;
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
        offset += 2;
      }
    }
    return buffer;
  }

  const WAVE_BAR_COUNT = 5;
  const WAVE_BASE_SCALES = [0.22, 0.30, 0.36, 0.28, 0.22];
  const WAVE_WEIGHTS = [0.64, 0.88, 1.0, 0.86, 0.60];
  const SPEECH_LEVEL_THRESHOLD = 0.065;

  function computeRms(samples) {
    if (!samples || !samples.length) return 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    return Math.sqrt(sum / samples.length);
  }

  /** 从 16kHz PCM 帧或 AnalyserNode 频谱提取 5 段能量包络（0..1），驱动内联声波实时随语音跳动 */
  function extractWaveLevels(samples, rms, freqBins) {
    const out = new Array(WAVE_BAR_COUNT);
    if (freqBins && freqBins.length >= 10) {
      const ranges = [[1, 3], [3, 6], [6, 10], [10, 15], [15, 22]];
      for (let i = 0; i < WAVE_BAR_COUNT; i++) {
        const a = ranges[i][0];
        const end = Math.min(freqBins.length, ranges[i][1]);
        let sum = 0, cnt = 0;
        for (let j = a; j < end; j++) { sum += freqBins[j]; cnt++; }
        const norm = cnt ? (sum / (cnt * 255)) : 0;
        out[i] = Math.min(1, Math.pow(Math.max(0, norm - 0.04) * 1.45, 0.78));
      }
      return out;
    }
    const r = Number.isFinite(rms) ? rms : computeRms(samples);
    const baseEnergy = Math.min(1, Math.pow(Math.max(0, r - 0.003) * 8.5, 0.68));
    if (!samples || samples.length < WAVE_BAR_COUNT * 4) {
      for (let i = 0; i < WAVE_BAR_COUNT; i++) out[i] = Math.min(1, baseEnergy * WAVE_WEIGHTS[i]);
      return out;
    }
    const segLen = Math.floor(samples.length / WAVE_BAR_COUNT);
    for (let i = 0; i < WAVE_BAR_COUNT; i++) {
      let sq = 0, diff = 0;
      const start = i * segLen;
      const end = i === WAVE_BAR_COUNT - 1 ? samples.length : start + segLen;
      for (let j = start; j < end; j++) {
        const v = samples[j];
        sq += v * v;
        if (j > start) diff += Math.abs(v - samples[j - 1]);
      }
      const n = Math.max(1, end - start);
      const subRms = Math.sqrt(sq / n);
      const flux = diff / n;
      const localLevel = Math.min(1, Math.pow(Math.max(0, subRms * 0.78 + flux * 0.35 - 0.003) * 8.2, 0.68));
      out[i] = Math.min(1, (baseEnergy * 0.42 + localLevel * 0.58) * WAVE_WEIGHTS[i]);
    }
    return out;
  }

  /** 合并 sherpa-onnx 分段识别文本，规范中英混排空格 */
  function normalizePiece(text) {
    return String(text || '')
      .replace(/\s+/g, ' ')
      .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1')
      .trim();
  }

  function joinPieces(a, b) {
    if (!a) return b;
    if (!b) return a;
    const last = a[a.length - 1];
    const first = b[0];
    const lastAscii = /[A-Za-z0-9]/.test(last);
    const firstAscii = /[A-Za-z0-9]/.test(first);
    if (lastAscii && firstAscii) return a + ' ' + b;
    // 中文多段停顿之间用全角逗号分隔更自然，除非已有标点
    if (/[\u4e00-\u9fff]/.test(last) && /[\u4e00-\u9fffA-Za-z0-9]/.test(first)) {
      return a + '，' + b;
    }
    return a + b;
  }

  function composeSegments(segmentMap) {
    if (!segmentMap) return '';
    const entries = Array.from(segmentMap.entries())
      .filter(([, text]) => typeof text === 'string' && text.trim())
      .sort((a, b) => a[0] - b[0]);
    let out = '';
    for (let i = 0; i < entries.length; i++) {
      const clean = normalizePiece(entries[i][1]);
      if (!clean) continue;
      out = joinPieces(out, clean);
    }
    return out;
  }

  /** 按初始光标锚点拼接实时语音文本，不覆盖前后已有草稿 */
  function applyLiveText(anchor, liveText, insertSpace) {
    const prefix = anchor.prefix || '';
    const suffix = anchor.suffix || '';
    let mid = String(liveText || '');
    if (mid && insertSpace) {
      if (prefix && !/\s$/.test(prefix)) mid = ' ' + mid;
      if (suffix && !/^\s/.test(suffix)) mid = mid + ' ';
    }
    const value = prefix + mid + suffix;
    const caret = prefix.length + mid.length;
    return { value, caret, liveEnd: caret };
  }

  function parseShortcut(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    const parts = text.split('+').map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return null;
    const spec = { alt: false, ctrl: false, shift: false, meta: false, key: '' };
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i].toLowerCase();
      if (p === 'alt' || p === 'option') spec.alt = true;
      else if (p === 'ctrl' || p === 'control') spec.ctrl = true;
      else if (p === 'shift') spec.shift = true;
      else if (p === 'meta' || p === 'cmd' || p === 'command') spec.meta = true;
      else spec.key = p;
    }
    return spec.key ? spec : null;
  }

  let cachedShortcutRaw = '', cachedShortcutSpec = null;
  function parseShortcutCached(raw) {
    const key = String(raw || '');
    if (key === cachedShortcutRaw) return cachedShortcutSpec;
    cachedShortcutRaw = key;
    cachedShortcutSpec = parseShortcut(key);
    return cachedShortcutSpec;
  }

  function matchesShortcut(e, raw) {
    if (!e || e.isComposing || e.keyCode === 229) return false;
    const spec = parseShortcutCached(raw);
    if (!spec) return false;
    if (!!e.altKey !== spec.alt || !!e.ctrlKey !== spec.ctrl || !!e.shiftKey !== spec.shift || !!e.metaKey !== spec.meta) {
      return false;
    }
    const k = String(e.key || '').toLowerCase();
    const code = String(e.code || '').toLowerCase();
    if (k === spec.key) return true;
    if (spec.key.length === 1 && code === 'key' + spec.key) return true;
    return false;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return mm + ':' + ss;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }

  function friendlyMicError(err) {
    const name = err && err.name ? String(err.name) : '';
    const msg = err && err.message ? String(err.message) : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || /denied|permission/i.test(msg)) {
      return '麦克风权限被拒绝，请在系统或应用设置中允许彗心访问麦克风。';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return '未检测到可用的麦克风设备，请检查麦克风连接或默认输入设备。';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return '麦克风正被其他程序占用或暂时无法读取。';
    }
    if (name === 'SecurityError') {
      return '当前页面环境不支持麦克风采集，请在本地桌面端或安全上下文中使用。';
    }
    return msg || '无法启动麦克风采集。';
  }

  function friendlyApiError(err) {
    if (!err) return '语音服务暂时不可用';
    if (err.status === 404) return '后端语音接口尚未就绪，请确认本机彗心后端已更新并重启。';
    if (err.code === 'LOCAL_REQUEST_TIMEOUT') return '本机语音服务响应超时，请稍后重试或检查语音设置。';
    if (err.code === 'LOCAL_REQUEST_CANCELLED' || err.name === 'AbortError') return '语音请求已超时或取消，请重试。';
    if (err.code === 'VOICE_LOCAL_NOT_INSTALLED') return '本地离线流式语音插件尚未安装。';
    if (err.code === 'VOICE_NOT_CONFIGURED') return '请先在设置中完成语音服务配置。';
    return err.message || '语音识别请求失败';
  }

  /* =====================================================================
     全局配置缓存与本地插件状态轮询
     ===================================================================== */

  const store = {
    loaded: false,
    loading: null,
    fetchedAt: 0,
    backendAvailable: true,
    config: defaultConfig(),
    localStatus: defaultLocalStatus(),
    presets: DEFAULT_PRESETS.slice()
  };

  let installPollTimer = null;
  const instances = new Set();
  let focusedInstance = null;
  let activeRecordingInstance = null;

  function mergeSnapshot(data) {
    if (!data || typeof data !== 'object') return;
    if (data.config && typeof data.config === 'object') {
      const def = defaultConfig();
      store.config = Object.assign({}, def, data.config, {
        local: Object.assign({}, def.local, data.config.local || {}),
        openai: Object.assign({}, def.openai, data.config.openai || {})
      });
    }
    if (data.localStatus && typeof data.localStatus === 'object') {
      store.localStatus = Object.assign({}, defaultLocalStatus(), data.localStatus);
    }
    if (Array.isArray(data.presets) && data.presets.length) {
      store.presets = data.presets.slice();
    }
    store.loaded = true;
    store.backendAvailable = true;
    store.fetchedAt = Date.now();
    maybeScheduleInstallPoll();
    if (typeof MH.emit === 'function') MH.emit('voice-config', getSnapshot());
    instances.forEach((inst) => inst.onConfigUpdate());
  }

  function getSnapshot() {
    return {
      loaded: store.loaded,
      backendAvailable: store.backendAvailable,
      config: store.config,
      localStatus: store.localStatus,
      presets: store.presets
    };
  }

  function isJobActive(status) {
    const job = status && status.installJob;
    if (!job) return false;
    return job.state === 'downloading' || job.state === 'extracting' || job.state === 'verifying';
  }

  function maybeScheduleInstallPoll(delay = 650) {
    const shouldPoll = isJobActive(store.localStatus) || !!store.localStatus.starting;
    if (!shouldPoll) {
      if (installPollTimer) { clearTimeout(installPollTimer); installPollTimer = null; }
      return;
    }
    if (installPollTimer) return;
    installPollTimer = setTimeout(async () => {
      installPollTimer = null;
      try {
        const res = await voiceApi().localStatus();
        if (res && res.localStatus) mergeSnapshot({ localStatus: res.localStatus });
      } catch (_) {
        // 仅在安装/启动仍进行时重试，避免一次超时让进度永久停住。
        maybeScheduleInstallPoll(Math.min(5000, delay * 2));
      }
    }, delay);
  }

  function voiceApi() {
    if (MH.api && MH.api.voice) return MH.api.voice;
    const req = (method, path, body, opts) => {
      const init = { method, headers: {} };
      if (body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      if (opts && opts.signal) init.signal = opts.signal;
      return fetch(path, init).then(async (r) => {
        const json = await r.json().catch(() => ({}));
        if (!r.ok) {
          const e = new Error(json.error || json.message || ('HTTP ' + r.status));
          e.status = r.status;
          e.code = json.code || json.errorCode || null;
          e.body = json;
          throw e;
        }
        return json;
      });
    };
    return {
      getConfig: () => req('GET', '/api/voice/config'),
      saveConfig: (body) => req('PUT', '/api/voice/config', body),
      test: (body) => req('POST', '/api/voice/test', body || {}),
      localStatus: () => req('GET', '/api/voice/local/status'),
      localInstall: (body) => req('POST', '/api/voice/local/install', body || {}),
      localCancel: () => req('POST', '/api/voice/local/cancel', {}),
      localStart: () => req('POST', '/api/voice/local/start', {}),
      localStop: () => req('POST', '/api/voice/local/stop', {}),
      localUninstall: () => req('POST', '/api/voice/local/uninstall', {}),
      transcribe: (wavBuffer, opts) => {
        const o = opts || {};
        const qs = o.language ? '?language=' + encodeURIComponent(o.language) : '';
        const headers = { 'Content-Type': 'audio/wav' };
        if (o.prompt) headers['X-Voice-Prompt'] = encodeURIComponent(o.prompt);
        if (o.destinationId) headers['X-Voice-Destination'] = o.destinationId;
        return fetch('/api/voice/transcribe' + qs, {
          method: 'POST',
          headers,
          body: wavBuffer,
          signal: o.signal
        }).then(async (r) => {
          const json = await r.json().catch(() => ({}));
          if (!r.ok) {
            const e = new Error(json.error || json.message || ('HTTP ' + r.status));
            e.status = r.status;
            e.code = json.code || json.errorCode || null;
            e.body = json;
            throw e;
          }
          return json;
        });
      }
    };
  }

  async function loadConfig(force) {
    if (!force && store.loaded && Date.now() - store.fetchedAt < 10000) return getSnapshot();
    if (store.loading) return store.loading;
    store.loading = (async () => {
      try {
        const data = await voiceApi().getConfig();
        mergeSnapshot(data);
        return getSnapshot();
      } catch (err) {
        if (err && err.status === 404) {
          store.backendAvailable = false;
          store.loaded = true;
          store.fetchedAt = Date.now();
          instances.forEach((inst) => inst.onConfigUpdate());
        }
        throw err;
      } finally {
        store.loading = null;
      }
    })();
    return store.loading;
  }

  async function triggerLocalInstall(mirror) {
    const res = await voiceApi().localInstall(mirror ? { mirror } : {});
    if (res && res.localStatus) mergeSnapshot({ localStatus: res.localStatus });
    return res;
  }

  async function cancelLocalInstall() {
    const res = await voiceApi().localCancel();
    if (res && res.localStatus) mergeSnapshot({ localStatus: res.localStatus });
    return res;
  }

  /* =====================================================================
     麦克风音频采集（AudioWorklet 优先，ScriptProcessor 降级）
     ===================================================================== */

  const WORKLET_CODE = [
    'class HuixinPcmProcessor extends AudioWorkletProcessor {',
    '  process(inputs) {',
    '    const input = inputs && inputs[0] && inputs[0][0];',
    '    if (input && input.length) {',
    '      const copy = new Float32Array(input.length);',
    '      copy.set(input);',
    '      this.port.postMessage(copy, [copy.buffer]);',
    '    }',
    '    return true;',
    '  }',
    '}',
    'registerProcessor("huixin-pcm-processor", HuixinPcmProcessor);'
  ].join('\n');

  async function createMicCapture(opts) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('当前环境不支持麦克风录音（缺少 mediaDevices.getUserMedia）。');
    }
    const audioConstraint = {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    };
    if (opts && opts.deviceId) audioConstraint.deviceId = { exact: opts.deviceId };

    const { signal } = opts;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: false });
    } catch (err) {
      // 指定设备不可用时回退默认麦克风
      if (!signal.aborted && audioConstraint.deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
        delete audioConstraint.deviceId;
        stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: false });
      } else {
        throw err;
      }
    }

    let ctx;
    let source;
    let analyser = null;
    let freqData = null;
    let muteGain;
    let stopped = false;
    let workletNode = null;
    let scriptNode = null;
    let workletBlobUrl = null;

    function stop() {
      if (stopped) return;
      stopped = true;
      signal.removeEventListener('abort', stop);
      try { if (workletNode) { workletNode.port.onmessage = null; workletNode.disconnect(); } } catch (_) {}
      try { if (scriptNode) { scriptNode.onaudioprocess = null; scriptNode.disconnect(); } } catch (_) {}
      try { if (analyser) analyser.disconnect(); } catch (_) {}
      try { if (source) source.disconnect(); } catch (_) {}
      try { if (muteGain) muteGain.disconnect(); } catch (_) {}
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      if (workletBlobUrl) { try { URL.revokeObjectURL(workletBlobUrl); } catch (_) {} workletBlobUrl = null; }
      try { if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {}); } catch (_) {}
    }

    // 权限弹窗关闭前也可能取消、切换会话或再次录音。迟到的流只负责释放自己。
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error('当前环境不支持 Web Audio API。');
    try {
      ctx = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE });
    } catch (_) {
      ctx = new AudioCtx();
    }
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      await ctx.resume();
      if (stopped) return;
    }

    source = ctx.createMediaStreamSource(stream);
    if (typeof ctx.createAnalyser === 'function' && typeof Uint8Array === 'function') {
      try {
        analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.68;
        source.connect(analyser);
        freqData = new Uint8Array(analyser.frequencyBinCount);
      } catch (_) {
        analyser = null;
        freqData = null;
      }
    }
    muteGain = ctx.createGain();
    muteGain.gain.value = 0;
    const resampler = createResampler(ctx.sampleRate, TARGET_SAMPLE_RATE);

    const handleRaw = (rawFloat32) => {
      if (stopped || !rawFloat32 || !rawFloat32.length) return;
      const pcm16k = resampler.push(rawFloat32);
      if (!pcm16k.length) return;
      if (analyser && freqData) {
        try { analyser.getByteFrequencyData(freqData); } catch (_) {}
      }
      if (opts && typeof opts.onSamples === 'function') {
        opts.onSamples(pcm16k, computeRms(pcm16k), freqData);
      }
    };

    let usedWorklet = false;
    if (ctx.audioWorklet && typeof ctx.audioWorklet.addModule === 'function' && typeof Blob === 'function' && typeof URL.createObjectURL === 'function') {
      try {
        workletBlobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
        await ctx.audioWorklet.addModule(workletBlobUrl);
        if (stopped) return;
        workletNode = new AudioWorkletNode(ctx, 'huixin-pcm-processor');
        workletNode.port.onmessage = (ev) => {
          if (ev.data instanceof Float32Array) handleRaw(ev.data);
          else if (ev.data instanceof ArrayBuffer) handleRaw(new Float32Array(ev.data));
        };
        source.connect(workletNode);
        workletNode.connect(muteGain);
        muteGain.connect(ctx.destination);
        usedWorklet = true;
      } catch (_) {
        if (stopped) return;
        if (workletBlobUrl) { try { URL.revokeObjectURL(workletBlobUrl); } catch (__) {} workletBlobUrl = null; }
      }
    }

    if (!usedWorklet) {
      scriptNode = ctx.createScriptProcessor(2048, 1, 1);
      scriptNode.onaudioprocess = (ev) => {
        const ch = ev.inputBuffer && ev.inputBuffer.getChannelData ? ev.inputBuffer.getChannelData(0) : null;
        if (ch) handleRaw(new Float32Array(ch));
      };
      source.connect(scriptNode);
      scriptNode.connect(muteGain);
      muteGain.connect(ctx.destination);
    }

  }

  /* =====================================================================
     单实例控制器（挂载到任意 Composer 或设置试说框）
     ===================================================================== */

  function mount(options) {
    const opts = options || {};
    const slotEl = opts.slotEl;
    const barHostEl = opts.barHostEl;
    const input = opts.input;
    const esc = MH.esc || ((s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

    if (!slotEl || !input) return { destroy() {}, update() {} };

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cmp-voice-btn';
    btn.dataset.cmp = 'voice';
    btn.setAttribute('aria-label', '语音输入');
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = MH.icon ? MH.icon('mic') : '🎤';
    slotEl.appendChild(btn);

    const srStatusEl = document.createElement('span');
    srStatusEl.className = 'sr-only';
    srStatusEl.setAttribute('role', 'status');
    srStatusEl.setAttribute('aria-live', 'polite');
    slotEl.appendChild(srStatusEl);

    let barEl = null;
    if (barHostEl) {
      barEl = document.createElement('div');
      barEl.className = 'cmp-voice-bar';
      barEl.setAttribute('role', 'alert');
      barEl.setAttribute('aria-live', 'polite');
      barEl.hidden = true;
      if (opts.insertBeforeEl && opts.insertBeforeEl.parentNode === barHostEl) {
        barHostEl.insertBefore(barEl, opts.insertBeforeEl);
      } else {
        barHostEl.appendChild(barEl);
      }
    }

    // 状态: idle | preparing | connecting | recording | flushing | transcribing | error | install-needed
    let phase = 'idle';
    let mode = 'sherpa-paraformer';
    let message = '';
    let errorCode = '';
    let destroyed = false;
    let startedAt = 0;
    let timerId = null;
    let generation = 0;
    let recordingProvider = '';
    let recordingDestination = '';
    let captureCtrl = null;
    let ws = null;
    let abortCtrl = null;
    let connectTimer = null;
    let flushTimer = null;
    let flushResolve = null;
    let peakRms = 0;
    let hasRecognizedText = false;
    let targetWave = WAVE_BASE_SCALES.slice();
    let smoothWave = WAVE_BASE_SCALES.slice();
    let waveLevel = 0;
    let speakingNow = false;
    let lastAudioAt = 0;
    let recognitionPulse = 0;
    let waveRaf = 0;
    let lastWaveFrameAt = 0;
    let lastWavePaint = 0;
    let btnKind = 'idle';
    let waveBarEls = [];
    let statusTextEl = null;
    let lastInputEmit = 0;
    let holdPointerId = null;
    let holdStartedAt = 0;

    // 实时流式状态
    let anchor = null;
    let lastWrittenValue = null;
    let segments = new Map();
    let pendingPcm = [];
    let pendingPcmSamples = 0;
    let preconnectBuffer = [];
    let preconnectSamples = 0;

    // 批处理 / 重试缓存（openai-compat 模式）
    let batchChunks = [];
    let retryCache = null; // { wavBuffer, anchor }

    function isDisabled() {
      return Boolean(opts.isDisabled && opts.isDisabled()) || store.config.enabled === false;
    }

    function providerKey() {
      const cfg = store.config;
      return cfg.provider === 'openai-compat'
        ? JSON.stringify([cfg.provider, cfg.openai.baseUrl, cfg.openai.model, cfg.openai.destinationId])
        : cfg.provider;
    }

    function dispatchInputSync(force) {
      const now = Date.now();
      if (!force && now - lastInputEmit < 80) return;
      lastInputEmit = now;
      try {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (_) {}
      if (typeof opts.onTextChange === 'function') opts.onTextChange(input.value);
    }

    function captureAnchor() {
      const val = String(input.value || '');
      const hasSel = typeof input.selectionStart === 'number' && typeof input.selectionEnd === 'number';
      const start = hasSel ? input.selectionStart : val.length;
      const end = hasSel ? input.selectionEnd : val.length;
      return {
        originalValue: val,
        start,
        end,
        prefix: val.slice(0, start),
        suffix: val.slice(end),
        restoreSelection: opts.captureRestore?.(),
        liveEnd: start
      };
    }

    function writeLiveText(text, forceSync) {
      if (!anchor) return false;
      if (input.value !== lastWrittenValue) {
        cancelRecording(false);
        return false;
      }
      const next = applyLiveText(anchor, text, !!store.config.insertSpace);
      anchor.liveEnd = next.liveEnd;
      if (input.value !== next.value) {
        input.value = next.value;
        lastWrittenValue = next.value;
        try {
          input.setSelectionRange(next.caret, next.caret);
        } catch (_) {}
        dispatchInputSync(!!forceSync);
      } else if (forceSync) {
        dispatchInputSync(true);
      }
      return true;
    }

    function restoreAnchor() {
      if (!anchor || input.value !== lastWrittenValue) return;
      const restoreSelection = anchor.restoreSelection;
      input.value = anchor.originalValue;
      lastWrittenValue = input.value;
      try {
        input.setSelectionRange(anchor.start, anchor.end);
      } catch (_) {}
      dispatchInputSync(true);
      restoreSelection?.();
      anchor = null;
      lastWrittenValue = null;
    }

    function isActivePhase(p) {
      return p === 'preparing' || p === 'connecting' || p === 'recording' || p === 'flushing' || p === 'transcribing';
    }

    function activeStatusLabel() {
      if (phase === 'preparing') return '准备中…';
      if (phase === 'connecting') return store.localStatus && store.localStatus.running ? '连接中…' : '加载中…';
      if (phase === 'flushing') return '收尾中';
      if (phase === 'transcribing') return '识别中';
      if (phase === 'recording') {
        return (mode === 'sherpa-paraformer' && hasRecognizedText) ? '识别中' : '聆听中';
      }
      return '';
    }

    function clearBtnChildren() {
      while (btn.children && btn.children.length) {
        const ch = btn.children[btn.children.length - 1];
        if (ch && typeof ch.remove === 'function') ch.remove();
        else break;
      }
      btn.innerHTML = '';
    }

    function resetWaveState() {
      targetWave = WAVE_BASE_SCALES.slice();
      smoothWave = WAVE_BASE_SCALES.slice();
      waveLevel = 0;
      speakingNow = false;
      lastAudioAt = 0;
      recognitionPulse = 0;
      lastWavePaint = 0;
      lastWaveFrameAt = 0;
    }

    function applyWaveToDom(scales, level, speaking) {
      speakingNow = speaking;
      btn.classList.toggle('is-speaking', speaking);
      btn.dataset.voiceLevel = Math.max(0, Math.min(1, level)).toFixed(2);
      for (let i = 0; i < waveBarEls.length && i < scales.length; i++) {
        waveBarEls[i].style.transform = 'scaleY(' + scales[i].toFixed(3) + ')';
      }
    }

    function stepWave(now) {
      if (destroyed || !isActivePhase(phase) || btnKind !== 'active') return;
      const t = now || Date.now();
      const freshAudio = lastAudioAt > 0 && (t - lastAudioAt) < 180 && (phase === 'recording' || phase === 'connecting');
      const pulse = recognitionPulse;
      if (recognitionPulse > 0.01) recognitionPulse *= 0.82;
      else recognitionPulse = 0;

      if (!freshAudio) {
        waveLevel *= 0.80;
        if (waveLevel < 0.005) waveLevel = 0;
      }

      const reduced = Boolean(MH.motion && typeof MH.motion.reduced === 'function' && MH.motion.reduced());
      const processing = phase === 'flushing' || phase === 'transcribing' || phase === 'preparing' || (phase === 'connecting' && !freshAudio);
      let peakScale = 0;
      for (let i = 0; i < WAVE_BAR_COUNT; i++) {
        let desired;
        if (freshAudio && waveLevel >= SPEECH_LEVEL_THRESHOLD) {
          const flutter = reduced ? 1 : (0.90 + 0.16 * Math.abs(Math.sin(t / 110 + i * 1.35)));
          desired = 0.22 + targetWave[i] * 0.78 * flutter;
        } else if (reduced) {
          desired = WAVE_BASE_SCALES[i] + pulse * 0.25 * WAVE_WEIGHTS[i];
        } else {
          // 静默等待 / 加载 / 收尾时的克制呼吸波，避免生硬静止或刺眼跳动
          const freq = processing ? 230 : 380;
          const amp = processing ? 0.17 : 0.09;
          const wave = 0.5 + 0.5 * Math.sin(t / freq + i * 0.85);
          desired = WAVE_BASE_SCALES[i] + amp * wave * WAVE_WEIGHTS[i];
        }
        if (pulse > 0.02) {
          desired = Math.min(1, desired + pulse * 0.28 * WAVE_WEIGHTS[i]);
        }
        desired = Math.max(0.18, Math.min(1, desired));
        const cur = smoothWave[i];
        const alpha = desired > cur ? 0.56 : 0.24;
        smoothWave[i] = cur + (desired - cur) * alpha;
        if (smoothWave[i] > peakScale) peakScale = smoothWave[i];
      }

      const speaking = (phase === 'recording' || phase === 'connecting') && (waveLevel >= SPEECH_LEVEL_THRESHOLD || pulse > 0.12);
      applyWaveToDom(smoothWave, Math.max(waveLevel, pulse * 0.45, Math.max(0, peakScale - 0.34)), speaking);
    }

    function stopWaveLoop() {
      if (waveRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(waveRaf);
      }
      waveRaf = 0;
    }

    function startWaveLoop() {
      if (waveRaf || typeof requestAnimationFrame !== 'function') return;
      const tick = (ts) => {
        waveRaf = 0;
        if (destroyed || !isActivePhase(phase) || btnKind !== 'active') return;
        const now = Date.now();
        if (!lastWaveFrameAt || now - lastWaveFrameAt >= 32) {
          lastWaveFrameAt = now;
          stepWave(now);
        }
        waveRaf = requestAnimationFrame(tick);
      };
      waveRaf = requestAnimationFrame(tick);
    }

    function updateWaveFromRms(rms, samples, freqBins) {
      if (rms > peakRms) peakRms = rms;
      const now = Date.now();
      const levels = extractWaveLevels(samples, rms, freqBins);
      let maxL = 0;
      for (let i = 0; i < WAVE_BAR_COUNT; i++) {
        targetWave[i] = levels[i];
        if (levels[i] > maxL) maxL = levels[i];
      }
      // 平滑语音能量级别：起声快响应、停顿缓回落
      waveLevel = maxL > waveLevel ? (waveLevel * 0.35 + maxL * 0.65) : (waveLevel * 0.72 + maxL * 0.28);
      lastAudioAt = now;
      if (now - lastWavePaint < 42 && typeof requestAnimationFrame === 'function') return;
      lastWavePaint = now;
      stepWave(now);
    }

    function updateTimerText() {
      if (!startedAt) return;
      const elapsed = (Date.now() - startedAt) / 1000;
      if (elapsed >= MAX_RECORD_SECONDS && (phase === 'recording' || phase === 'connecting')) {
        finishRecording();
      }
    }

    function stopMicCapture() {
      if (captureCtrl) captureCtrl.abort();
      captureCtrl = null;
    }

    function cleanupMediaAndTimers() {
      stopWaveLoop();
      if (timerId) { clearInterval(timerId); timerId = null; }
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (flushResolve) { const fn = flushResolve; flushResolve = null; fn(); }
      stopMicCapture();
      if (abortCtrl) { try { abortCtrl.abort(); } catch (_) {} abortCtrl = null; }
      pendingPcm = [];
      pendingPcmSamples = 0;
      preconnectBuffer = [];
      preconnectSamples = 0;
    }

    function closeSocket() {
      if (!ws) return;
      const sock = ws;
      ws = null;
      try { sock.onopen = sock.onmessage = sock.onerror = sock.onclose = null; } catch (_) {}
      try { if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) sock.close(); } catch (_) {}
    }

    function buttonTip() {
      const cfg = store.config;
      const sc = cfg.shortcut ? '（' + cfg.shortcut + '）' : '';
      if (phase === 'preparing') return '正在准备语音输入… 点击或按 Esc 取消';
      if (phase === 'recording') {
        return cfg.triggerMode === 'hold'
          ? '松开结束并保留文字 · 按 Esc 取消'
          : '点击完成语音输入' + sc + ' · 按 Esc 取消并还原';
      }
      if (phase === 'connecting') return '正在启动离线语音引擎，可直接说话 · 点击结束，按 Esc 取消';
      if (phase === 'flushing' || phase === 'transcribing') return '正在整理识别结果… 点击或按 Esc 取消';
      if (cfg.provider === 'sherpa-paraformer') {
        if (!store.localStatus.installed && store.loaded) return '语音输入（离线流式插件未安装，点此一键安装）' + sc;
        return (cfg.triggerMode === 'hold' ? '按住说话 · 离线实时逐字上屏' : '点击语音输入 · 离线实时逐字上屏') + sc;
      }
      return (cfg.triggerMode === 'hold' ? '按住说话 · 语音转文字' : '点击语音输入 · 语音转文字') + sc;
    }

    function paintButton() {
      const disabled = isDisabled();
      const active = isActivePhase(phase);
      const prevKind = btnKind;
      btn.hidden = store.config.enabled === false && phase === 'idle';
      btn.disabled = disabled && phase === 'idle';
      btn.classList.toggle('is-active', active);
      btn.classList.toggle('is-connecting', phase === 'preparing' || phase === 'connecting');
      btn.classList.toggle('is-recording', phase === 'recording');
      btn.classList.toggle('is-transcribing', phase === 'flushing' || phase === 'transcribing');
      btn.classList.toggle('is-error', phase === 'error');
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      const tip = buttonTip();
      btn.dataset.tip = tip;
      btn.setAttribute('aria-label', tip);

      if (active) {
        const label = activeStatusLabel();
        if (btnKind !== 'active') {
          clearBtnChildren();
          const waveWrap = document.createElement('span');
          waveWrap.className = 'cmp-voice-wave';
          waveWrap.setAttribute('aria-hidden', 'true');
          const bars = [];
          for (let i = 0; i < WAVE_BAR_COUNT; i++) {
            const bar = document.createElement('i');
            bar.style.transform = 'scaleY(' + smoothWave[i].toFixed(3) + ')';
            waveWrap.appendChild(bar);
            bars.push(bar);
          }
          const textEl = document.createElement('span');
          textEl.className = 'cmp-voice-status';
          textEl.textContent = label;
          btn.appendChild(waveWrap);
          btn.appendChild(textEl);
          waveBarEls = bars;
          statusTextEl = textEl;
          btnKind = 'active';
        } else if (statusTextEl && statusTextEl.textContent !== label) {
          statusTextEl.textContent = label;
        }
        srStatusEl.textContent = label;
        stepWave(Date.now());
        startWaveLoop();
      } else {
        stopWaveLoop();
        btn.classList.remove('is-speaking');
        delete btn.dataset.voiceLevel;
        if (btnKind !== 'idle') {
          clearBtnChildren();
          waveBarEls = [];
          statusTextEl = null;
          btn.innerHTML = MH.icon ? MH.icon('mic') : '🎤';
          btnKind = 'idle';
        }
        srStatusEl.textContent = '';
      }

      if (prevKind !== btnKind && typeof opts.onLayoutChange === 'function') {
        opts.onLayoutChange();
      }
    }

    function paintBar() {
      if (!barEl) return;
      // 正常语音听写态不再显示顶部/上方横向状态条，统一由工具栏内联声波胶囊呈现
      if (phase !== 'error' && phase !== 'install-needed') {
        barEl.hidden = true;
        barEl.className = 'cmp-voice-bar';
        barEl.innerHTML = '';
        return;
      }
      barEl.hidden = false;
      barEl.className = 'cmp-voice-bar is-notice' + (phase === 'error' ? ' is-error' : ' is-install');

      if (phase === 'install-needed') {
        const job = store.localStatus && store.localStatus.installJob;
        const activeJob = isJobActive(store.localStatus);
        if (activeJob) {
          const pct = Math.max(0, Math.min(100, Math.round(job.percent || 0)));
          const detail = (job.stageLabel || '正在下载本地离线语音插件…') +
            (job.totalBytes > 0 ? ' · ' + formatBytes(job.downloadedBytes) + ' / ' + formatBytes(job.totalBytes) + '（' + pct + '%）' : '（' + pct + '%）');
          barEl.innerHTML =
            '<span class="spinner" aria-hidden="true"></span>' +
            '<span class="cmp-voice-badge">安装中</span>' +
            '<span class="cmp-voice-msg">' + esc(detail) + '</span>' +
            '<span class="cmp-voice-actions">' +
            '<button type="button" class="cmp-voice-act" data-voice-act="cancel-install">取消下载</button>' +
            '<button type="button" class="cmp-voice-act" data-voice-act="open-settings">前往设置配置语音</button>' +
            '</span>' +
            '<div class="cmp-voice-progress" aria-hidden="true"><i style="width:' + pct + '%"></i></div>';
          return;
        }
        const failedErr = job && job.state === 'error' && job.error ? job.error : '';
        const partialManaged = Boolean(store.localStatus && store.localStatus.managedInstalled && !store.localStatus.usingCustomPaths);
        const needRuntime = !store.localStatus || !store.localStatus.runtimeInstalled;
        const needModel = !store.localStatus || !store.localStatus.modelInstalled;
        const downloadSize = (needRuntime && !needModel)
          ? '约 31 MB'
          : (!needRuntime && needModel)
            ? (store.config.local.mirror === 'github' ? '约 1 GB，GitHub 完整包' : '约 226 MB')
            : (store.config.local.mirror === 'github' ? '约 1 GB，GitHub 完整包' : '约 257 MB');
        const installText = failedErr
          ? '离线插件安装失败：' + failedErr
          : (message || (partialManaged
            ? '本地离线语音插件缺少部分文件（' + downloadSize + '），点击右侧按钮可一键自动补齐。'
            : '本地离线流式语音插件尚未安装（' + downloadSize + '，下载后可离线使用）。'));
        const actionLabel = failedErr ? '重试安装' : (partialManaged ? '一键修复下载' : '一键下载安装');
        barEl.innerHTML =
          '<span class="cmp-voice-dot" aria-hidden="true"></span>' +
          '<span class="cmp-voice-badge">' + (partialManaged ? '需修复' : '离线插件') + '</span>' +
          '<span class="cmp-voice-msg">' + esc(installText) + '</span>' +
          '<span class="cmp-voice-actions">' +
          '<button type="button" class="cmp-voice-act is-primary" data-voice-act="install-local">' + actionLabel + '</button>' +
          '<button type="button" class="cmp-voice-act" data-voice-act="open-settings">前往设置配置语音</button>' +
          '<button type="button" class="cmp-voice-act" data-voice-act="dismiss">关闭</button>' +
          '</span>';
        return;
      }

      // error（麦克风权限被拒 / 未配置 / 超时 / 识别失败等异常态）
      const canRestartLocal = !retryCache && /^(?:LOCAL_REQUEST_TIMEOUT|VOICE_LOCAL_TIMEOUT|WS_CONNECT_TIMEOUT|WS_CLOSED|VOICE_LOCAL_STOPPED|VOICE_LOCAL_FAILED)$/.test(errorCode);
      barEl.innerHTML =
        '<span class="cmp-voice-dot" aria-hidden="true"></span>' +
        '<span class="cmp-voice-msg">' + esc(message || '语音识别失败') + '</span>' +
        '<span class="cmp-voice-actions">' +
        (retryCache ? '<button type="button" class="cmp-voice-act is-primary" data-voice-act="retry">重试识别</button>' : '') +
        (canRestartLocal ? '<button type="button" class="cmp-voice-act is-primary" data-voice-act="restart-local">重试</button>' : '') +
        (errorCode === 'VOICE_LOCAL_NOT_INSTALLED'
          ? '<button type="button" class="cmp-voice-act is-primary" data-voice-act="install-local">一键安装</button>'
          : '') +
        '<button type="button" class="cmp-voice-act" data-voice-act="open-settings">前往设置配置语音</button>' +
        '<button type="button" class="cmp-voice-act" data-voice-act="dismiss">关闭</button>' +
        '</span>';
    }

    function render() {
      if (destroyed) return;
      paintButton();
      paintBar();
    }

    function setErrorState(text, code) {
      cleanupMediaAndTimers();
      closeSocket();
      if (activeRecordingInstance === apiObj) activeRecordingInstance = null;
      phase = 'error';
      message = text || '语音识别失败';
      errorCode = code || '';
      render();
      if (!barEl && typeof MH.toast === 'function') {
        MH.toast(message, {
          tone: 'err',
          duration: 5200,
          action: { label: '前往设置配置语音', run: () => { if (typeof MH.go === 'function') MH.go('#/settings/voice'); } }
        });
      }
    }

    function sendFloat32ChunkToWs(chunk) {
      if (!chunk || !chunk.length) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
        return;
      }
      // 冷启动保留首帧；连接超时明确报错，不能静默丢弃开头。
      preconnectBuffer.push(chunk);
      preconnectSamples += chunk.length;
      if (preconnectSamples > MAX_PRECONNECT_SAMPLES) {
        setErrorState('本地语音引擎启动超时，请检查插件后重试。', 'WS_CONNECT_TIMEOUT');
      }
    }

    function flushPendingPcm(forceAll) {
      if (!pendingPcmSamples) return;
      if (!forceAll && pendingPcmSamples < STREAM_CHUNK_SAMPLES) return;
      const merged = new Float32Array(pendingPcmSamples);
      let off = 0;
      for (let i = 0; i < pendingPcm.length; i++) {
        merged.set(pendingPcm[i], off);
        off += pendingPcm[i].length;
      }
      pendingPcm = [];
      pendingPcmSamples = 0;
      sendFloat32ChunkToWs(merged);
    }

    function sendDone() {
      flushTimer = setTimeout(() => {
        setErrorState('语音引擎未确认收尾，末尾文字可能不完整。', 'WS_FLUSH_TIMEOUT');
      }, FLUSH_WAIT_MS);
      try { ws.send('Done'); } catch (_) {
        setErrorState('发送语音收尾请求失败，末尾文字可能不完整。', 'WS_SEND_FAILED');
      }
    }

    async function startStreamingSession() {
      mode = 'sherpa-paraformer';
      phase = 'connecting';
      message = '正在开启麦克风…';
      errorCode = '';
      retryCache = null;
      peakRms = 0;
      hasRecognizedText = false;
      resetWaveState();
      segments = new Map();
      pendingPcm = [];
      pendingPcmSamples = 0;
      preconnectBuffer = [];
      preconnectSamples = 0;
      anchor = captureAnchor();
      lastWrittenValue = anchor.originalValue;
      startedAt = Date.now();
      render();

      // 先抢占麦克风，冷启动期间直接把前几秒声音缓冲起来
      captureCtrl = new AbortController();
      const { signal } = captureCtrl;
      try {
        await createMicCapture({
          signal,
          deviceId: store.config.deviceId,
          onSamples(pcm16k, rms, freqBins) {
            if (destroyed || (phase !== 'connecting' && phase !== 'recording')) return;
            updateWaveFromRms(rms, pcm16k, freqBins);
            pendingPcm.push(pcm16k);
            pendingPcmSamples += pcm16k.length;
            flushPendingPcm(false);
          }
        });
      } catch (err) {
        if (signal.aborted) return;
        anchor = null;
        setErrorState(friendlyMicError(err), 'MIC_ERROR');
        return;
      }

      if (signal.aborted) return;
      startedAt = Date.now();
      message = store.localStatus.running ? '正在建立实时语音连接…' : '正在启动离线语音引擎，可以说话了（最多缓冲 45 秒）…';
      render();

      const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
      const streamUrl = proto + location.host + '/api/voice/stream';

      let sock;
      try {
        sock = new WebSocket(streamUrl);
      } catch (err) {
        anchor = null;
        setErrorState('无法建立本地语音流式连接：' + (err && err.message ? err.message : 'WebSocket 初始化失败'), 'WS_INIT_FAILED');
        return;
      }

      ws = sock;
      sock.binaryType = 'arraybuffer';
      connectTimer = setTimeout(() => {
        setErrorState('本地语音引擎启动超时，请检查插件后重试。', 'WS_CONNECT_TIMEOUT');
      }, CONNECT_WAIT_MS);

      sock.onopen = () => {
        if (destroyed || ws !== sock) return;
        clearTimeout(connectTimer);
        connectTimer = null;
        if (phase !== 'flushing') {
          phase = 'recording';
          message = '';
          timerId = setInterval(updateTimerText, 250);
        }
        // 立即把冷启动期间缓冲的音频按顺序推给 sherpa-onnx
        const buffered = preconnectBuffer;
        preconnectBuffer = [];
        preconnectSamples = 0;
        for (let i = 0; i < buffered.length; i++) {
          sendFloat32ChunkToWs(buffered[i]);
        }
        flushPendingPcm(true);
        if (phase === 'flushing') sendDone();
        render();
      };

      sock.onmessage = (ev) => {
        if (destroyed || ws !== sock) return;
        const raw = typeof ev.data === 'string' ? ev.data : '';
        if (!raw) return;
        if (raw === 'Done!') {
          if (flushResolve) {
            const fn = flushResolve;
            flushResolve = null;
            fn();
          }
          return;
        }
        let msg;
        try { msg = JSON.parse(raw); } catch (_) { return; }
        if (msg && msg.error) {
          if (msg.code === 'VOICE_LOCAL_NOT_INSTALLED') {
            cleanupMediaAndTimers();
            closeSocket();
            if (activeRecordingInstance === apiObj) activeRecordingInstance = null;
            anchor = null;
            phase = 'install-needed';
            message = msg.error;
            render();
          } else {
            setErrorState(msg.error, msg.code || 'STREAM_ERROR');
          }
          return;
        }
        if (msg && typeof msg.text === 'string') {
          const segIdx = Number.isInteger(msg.segment) ? msg.segment : 0;
          const prevSeg = segments.get(segIdx);
          segments.set(segIdx, msg.text);
          const composed = composeSegments(segments);
          if (composed) {
            if (msg.text !== prevSeg) {
              recognitionPulse = 1;
              if (!hasRecognizedText) {
                hasRecognizedText = true;
                if (phase === 'recording' && statusTextEl) statusTextEl.textContent = activeStatusLabel();
              }
              stepWave(Date.now());
            }
            writeLiveText(composed, false);
          }
        }
      };

      sock.onerror = () => {
        if (destroyed || ws !== sock) return;
        setErrorState('本地流式语音引擎连接失败，请到「设置 › 语音输入」检查插件状态。', 'WS_ERROR');
      };

      sock.onclose = (ev) => {
        if (ws !== sock || destroyed) return;
        ws = null;
        if (phase === 'flushing') {
          setErrorState('语音连接已断开，末尾文字可能不完整。', 'WS_CLOSED');
          return;
        }
        if (phase === 'connecting' || phase === 'recording') {
          const reason = ev && ev.reason ? ev.reason : '本地流式语音连接已断开';
          setErrorState(reason, 'WS_CLOSED');
        }
      };
    }

    async function startBatchSession() {
      mode = 'openai-compat';
      message = '正在开启麦克风…';
      errorCode = '';
      retryCache = null;
      peakRms = 0;
      hasRecognizedText = false;
      resetWaveState();
      batchChunks = [];
      anchor = captureAnchor();
      lastWrittenValue = anchor.originalValue;
      startedAt = Date.now();
      render();

      captureCtrl = new AbortController();
      const { signal } = captureCtrl;
      try {
        await createMicCapture({
          signal,
          deviceId: store.config.deviceId,
          onSamples(pcm16k, rms, freqBins) {
            if (destroyed || phase !== 'recording') return;
            updateWaveFromRms(rms, pcm16k, freqBins);
            batchChunks.push(pcm16k);
          }
        });
      } catch (err) {
        if (signal.aborted) return;
        anchor = null;
        setErrorState(friendlyMicError(err), 'MIC_ERROR');
        return;
      }

      if (signal.aborted) return;
      phase = 'recording';
      startedAt = Date.now();
      message = '';
      timerId = setInterval(updateTimerText, 250);
      render();
    }

    async function submitWavForTranscribe(wavBuffer, targetAnchor) {
      if (isDisabled() || providerKey() !== recordingProvider || input.value !== targetAnchor.originalValue) {
        cancelRecording(false);
        return;
      }
      if (activeRecordingInstance && activeRecordingInstance !== apiObj) activeRecordingInstance.cancel();
      activeRecordingInstance = apiObj;
      retryCache = null;
      lastWrittenValue = targetAnchor.originalValue;
      phase = 'transcribing';
      message = '正在转写语音…';
      errorCode = '';
      abortCtrl = new AbortController();
      const ctrl = abortCtrl;
      render();

      // Allow one credential lookup before the provider's 30-second deadline.
      const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 50000);
      try {
        const res = await voiceApi().transcribe(wavBuffer, {
          language: store.config.language !== 'auto' ? store.config.language : '',
          prompt: store.config.prompt || '',
          destinationId: recordingDestination,
          signal: ctrl.signal
        });
        clearTimeout(timer);
        if (destroyed || abortCtrl !== ctrl) return;
        abortCtrl = null;
        const text = normalizePiece(res && res.text);
        if (activeRecordingInstance === apiObj) activeRecordingInstance = null;
        if (!text) {
          phase = 'error';
          message = '未识别到有效文字，请靠近麦克风重说或重试。';
          retryCache = { wavBuffer, anchor: targetAnchor };
          render();
          return;
        }
        anchor = targetAnchor;
        if (!writeLiveText(text, true)) return;
        anchor = null;
        lastWrittenValue = null;
        retryCache = null;
        phase = 'idle';
        message = '';
        render();
        try { input.focus(); } catch (_) {}
      } catch (err) {
        clearTimeout(timer);
        if (destroyed || abortCtrl !== ctrl) return;
        retryCache = { wavBuffer, anchor: targetAnchor };
        setErrorState(err && err.name === 'AbortError' ? '语音转写超时，已保留刚才录音，可点重试。' : friendlyApiError(err), err && err.code);
      }
    }

    async function finishRecording() {
      if (phase === 'preparing' || (phase === 'connecting' && !ws)) {
        cancelRecording(false);
        return;
      }
      if (phase !== 'recording' && phase !== 'connecting') return;
      if (timerId) { clearInterval(timerId); timerId = null; }
      stopMicCapture();

      if (mode === 'sherpa-paraformer') {
        flushPendingPcm(true);
        if (phase === 'error') return;
        const current = generation;
        phase = 'flushing';
        message = ws?.readyState === WebSocket.CONNECTING ? '已停止录音，等待引擎处理刚才的语音…' : '正在收尾识别结果…';
        render();

        // 按住说话松开时可能仍在等握手。立即停麦，由 onopen 顺序补发录音和 Done。
        await new Promise((resolve) => {
          flushResolve = resolve;
          if (ws && ws.readyState === WebSocket.OPEN) sendDone();
          else if (!ws || ws.readyState !== WebSocket.CONNECTING) {
            setErrorState('本地流式语音连接已断开。', 'WS_CLOSED');
          }
        });
        if (destroyed || current !== generation || phase !== 'flushing') return;

        const finalText = composeSegments(segments);
        const silent = !finalText && peakRms < SILENCE_PEAK_THRESHOLD;
        cleanupMediaAndTimers();
        closeSocket();
        if (activeRecordingInstance === apiObj) activeRecordingInstance = null;

        if (finalText) {
          if (!writeLiveText(finalText, true)) return;
          anchor = null;
          phase = 'idle';
          message = '';
          render();
          try { input.focus(); } catch (_) {}
        } else {
          anchor = null;
          phase = 'error';
          message = silent ? '未检测到有效声音，请检查系统默认麦克风或靠近话筒重试。' : '未识别到有效文字，请重试。';
          render();
        }
        return;
      }

      // openai-compat 批处理模式
      const capturedChunks = batchChunks;
      batchChunks = [];
      const targetAnchor = anchor || captureAnchor();

      if (!capturedChunks.length || peakRms < SILENCE_PEAK_THRESHOLD) {
        cleanupMediaAndTimers();
        if (activeRecordingInstance === apiObj) activeRecordingInstance = null;
        anchor = null;
        phase = 'error';
        message = '未检测到有效语音，未发起转写请求。';
        render();
        return;
      }

      const wavBuffer = encodeWav16k(capturedChunks, TARGET_SAMPLE_RATE);
      await submitWavForTranscribe(wavBuffer, targetAnchor);
    }

    function cancelRecording(restore = true) {
      generation++;
      const wasLiveStream = mode === 'sherpa-paraformer' && (phase === 'connecting' || phase === 'recording' || phase === 'flushing');
      cleanupMediaAndTimers();
      closeSocket();
      if (restore && wasLiveStream && anchor) restoreAnchor();
      anchor = null;
      lastWrittenValue = null;
      retryCache = null;
      batchChunks = [];
      if (activeRecordingInstance === apiObj) activeRecordingInstance = null;
      hasRecognizedText = false;
      resetWaveState();
      phase = 'idle';
      message = '';
      errorCode = '';
      render();
    }

    function commitDraft() {
      // 发送或手动编辑时，以当前输入框为准。迟到的识别结果不能覆盖或复活已发草稿。
      if (apiObj.isActive() || retryCache) cancelRecording(false);
    }

    function onDraftChanged() {
      if (input.value !== lastWrittenValue) commitDraft();
    }

    async function startRecording() {
      if (destroyed || isDisabled() || apiObj.isActive()) return;
      // 同一时间全应用仅保留一个录音实例
      if (activeRecordingInstance && activeRecordingInstance !== apiObj) {
        activeRecordingInstance.cancel();
      }
      focusedInstance = apiObj;
      activeRecordingInstance = apiObj;
      const current = ++generation;
      hasRecognizedText = false;
      resetWaveState();
      phase = 'preparing';
      message = '正在读取语音设置…';
      retryCache = null;
      lastWrittenValue = input.value;
      recordingProvider = '';
      render();

      try {
        await loadConfig(!store.loaded || !store.localStatus.installed);
      } catch (err) {
        if (current !== generation) return;
        setErrorState(friendlyApiError(err), err && err.code);
        return;
      }
      if (current !== generation) return;

      if (!store.backendAvailable) {
        setErrorState('后端语音接口尚未就绪，请先启动包含语音模块的本机后端。', 'BACKEND_UNAVAILABLE');
        return;
      }

      const cfg = store.config;
      if (cfg.enabled === false) {
        setErrorState('语音输入已在设置中关闭，请前往「设置 › 语音输入」开启。', 'VOICE_DISABLED');
        return;
      }
      if (isDisabled() || input.value !== lastWrittenValue) {
        cancelRecording(false);
        return;
      }
      recordingProvider = providerKey();
      recordingDestination = cfg.openai.destinationId || '';

      if (cfg.provider === 'sherpa-paraformer') {
        if (!store.localStatus.installed) {
          if (store.localStatus.platformSupported === false || store.localStatus.usingCustomPaths) {
            setErrorState(store.localStatus.lastError || '离线语音插件不可用，请在语音设置中检查路径或重新安装。', 'VOICE_LOCAL_UNAVAILABLE');
            return;
          }
          activeRecordingInstance = null;
          phase = 'install-needed';
          message = '';
          render();
          if (!barEl && typeof MH.toast === 'function') {
            MH.toast(store.localStatus.managedInstalled
              ? '本地离线语音插件文件不完整，可前往设置一键修复下载'
              : '本地离线流式语音插件尚未安装，可前往设置一键安装', {
              tone: 'info',
              duration: 5200,
              action: { label: '前往设置配置语音', run: () => { if (typeof MH.go === 'function') MH.go('#/settings/voice'); } }
            });
          }
          return;
        }
        await startStreamingSession();
        return;
      }

      // openai-compat 模式前置检查
      const oa = cfg.openai || {};
      const preset = store.presets.find((p) => p.id === oa.preset);
      if (!oa.baseUrl || (preset && preset.needsKey && !oa.hasApiKey)) {
        setErrorState('OpenAI 兼容语音接口尚未配置完成，请前往「设置 › 语音输入」填写地址或 API Key。', 'VOICE_NOT_CONFIGURED');
        return;
      }
      await startBatchSession();
    }

    function toggleRecording() {
      if (phase === 'recording' || phase === 'connecting' || phase === 'preparing') finishRecording();
      else if (phase === 'flushing' || phase === 'transcribing') cancelRecording();
      else startRecording();
    }

    function onBtnClick(e) {
      e.preventDefault();
      e.stopPropagation();
      if (store.config.triggerMode === 'hold') return; // hold 模式由 pointerdown/pointerup 处理
      toggleRecording();
    }

    function onBtnPointerDown(e) {
      if (store.config.triggerMode !== 'hold' || e.button !== 0) return;
      e.preventDefault();
      holdPointerId = e.pointerId;
      holdStartedAt = Date.now();
      try { btn.setPointerCapture(e.pointerId); } catch (_) {}
      if (phase === 'idle' || phase === 'error' || phase === 'install-needed') {
        startRecording();
      }
    }

    function onBtnPointerUp(e) {
      if (holdPointerId !== e.pointerId) return;
      holdPointerId = null;
      try { btn.releasePointerCapture(e.pointerId); } catch (_) {}
      const heldMs = Date.now() - holdStartedAt;
      if (phase === 'recording' || phase === 'connecting' || phase === 'preparing') {
        if (heldMs < 200 || e.type !== 'pointerup') cancelRecording();
        else finishRecording();
      }
    }

    async function onBarClick(e) {
      const actBtn = e.target && e.target.closest && e.target.closest('[data-voice-act]');
      if (!actBtn || actBtn.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      const act = actBtn.dataset.voiceAct;
      if (act === 'finish') {
        finishRecording();
      } else if (act === 'cancel') {
        cancelRecording();
      } else if (act === 'dismiss') {
        phase = 'idle';
        message = '';
        errorCode = '';
        retryCache = null;
        render();
      } else if (act === 'open-settings') {
        if (typeof MH.go === 'function') MH.go('#/settings/voice');
      } else if (act === 'retry' && retryCache) {
        const cached = retryCache;
        await submitWavForTranscribe(cached.wavBuffer, cached.anchor);
      } else if (act === 'restart-local') {
        await startRecording();
      } else if (act === 'install-local') {
        phase = 'install-needed';
        actBtn.disabled = true;
        try {
          await triggerLocalInstall();
          render();
        } catch (err) {
          setErrorState('启动离线插件下载失败：' + friendlyApiError(err), err && err.code);
        }
      } else if (act === 'cancel-install') {
        actBtn.disabled = true;
        try {
          await cancelLocalInstall();
          render();
        } catch (err) {
          setErrorState('取消下载失败：' + friendlyApiError(err), err && err.code);
        }
      }
    }

    function onFocusIn() {
      focusedInstance = apiObj;
    }

    btn.addEventListener('click', onBtnClick);
    btn.addEventListener('focus', onFocusIn);
    btn.addEventListener('pointerdown', onBtnPointerDown);
    btn.addEventListener('pointerup', onBtnPointerUp);
    btn.addEventListener('pointercancel', onBtnPointerUp);
    btn.addEventListener('lostpointercapture', onBtnPointerUp);
    if (barEl) barEl.addEventListener('click', onBarClick);
    input.addEventListener('focus', onFocusIn);
    input.addEventListener('input', onDraftChanged);
    input.addEventListener('compositionstart', commitDraft);

    const apiObj = {
      start: startRecording,
      finish: finishRecording,
      cancel: () => cancelRecording(),
      commitDraft,
      toggle: toggleRecording,
      isActive: () => phase === 'preparing' || phase === 'connecting' || phase === 'recording' || phase === 'flushing' || phase === 'transcribing',
      isDisabled,
      getInput: () => input,
      isConnected: () => Boolean(input.isConnected && btn.isConnected),
      acceptsShortcut: () => !opts.shortcutRequiresFocus || document.activeElement === input || document.activeElement === btn,
      getPhase: () => phase,
      update: render,
      onConfigUpdate() {
        if ((apiObj.isActive() || retryCache) && recordingProvider && (!store.config.enabled || providerKey() !== recordingProvider)) {
          cancelRecording(false);
          return;
        }
        if (phase === 'install-needed' && store.localStatus && store.localStatus.installed) {
          phase = 'idle';
          message = '';
          if (typeof MH.toast === 'function') MH.toast('本地离线流式语音插件已就绪，点击麦克风即可边说边逐字上屏');
        }
        render();
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        cancelRecording(true);
        instances.delete(apiObj);
        if (focusedInstance === apiObj) focusedInstance = null;
        btn.removeEventListener('click', onBtnClick);
        btn.removeEventListener('focus', onFocusIn);
        btn.removeEventListener('pointerdown', onBtnPointerDown);
        btn.removeEventListener('pointerup', onBtnPointerUp);
        btn.removeEventListener('pointercancel', onBtnPointerUp);
        btn.removeEventListener('lostpointercapture', onBtnPointerUp);
        if (barEl) {
          barEl.removeEventListener('click', onBarClick);
          barEl.remove();
        }
        input.removeEventListener('focus', onFocusIn);
        input.removeEventListener('input', onDraftChanged);
        input.removeEventListener('compositionstart', commitDraft);
        srStatusEl.remove();
        btn.remove();
      }
    };

    let configDeferredTimer = 0;
    const destroyOrig = apiObj.destroy;
    apiObj.destroy = function () {
      if (configDeferredTimer) { clearTimeout(configDeferredTimer); configDeferredTimer = 0; }
      return destroyOrig.call(this);
    };
    instances.add(apiObj);
    if (apiObj.acceptsShortcut()) focusedInstance = apiObj;
    render();
    // 延后到首屏绘制后再轻拉一次配置，避免冷启动时与其他接口争抢连接池；用户提前点击麦克风会立即拉取
    if (!store.loaded && !store.loading) {
      configDeferredTimer = setTimeout(() => {
        configDeferredTimer = 0;
        if (!destroyed) loadConfig(false).catch(() => {});
      }, 900);
    }
    return apiObj;
  }

  /* =====================================================================
     全局键盘快捷键（默认 Alt+V，Esc 优先取消语音输入）
     ===================================================================== */

  let holdKeyActive = false;

  function pickShortcutTarget() {
    if (activeRecordingInstance && activeRecordingInstance.isConnected()) return activeRecordingInstance;
    if (focusedInstance && focusedInstance.isConnected() && focusedInstance.acceptsShortcut()) return focusedInstance;
    for (const inst of instances) {
      if (inst.isConnected() && inst.acceptsShortcut()) return inst;
    }
    return null;
  }

  function isShortcutSuppressed(e, target) {
    if (!target) return true;
    if (typeof target.isDisabled === 'function' && target.isDisabled()) return true;
    const activeTarget = activeRecordingInstance && activeRecordingInstance.isActive() ? activeRecordingInstance : null;
    if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
      const overlay = document.querySelector(
        '.modal-back:not(.is-leaving):not(.is-out), .modal-layer:not([hidden]), .modal:not([hidden]):not(.is-leaving), ' +
        '.palette-layer:not(.is-leaving):not(.is-out), .imga-overlay'
      );
      if (overlay) return true;
    }
    const targetInput = typeof target.getInput === 'function' ? target.getInput() : null;
    const rawTarget = e && e.target && e.target.nodeType === 1 ? e.target : null;
    const activeEl = rawTarget || (typeof document !== 'undefined' ? document.activeElement : null);
    if (activeEl && activeEl !== targetInput) {
      const tag = String(activeEl.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl.isContentEditable === true) {
        return !activeTarget || activeTarget !== target;
      }
    }
    return false;
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && activeRecordingInstance && activeRecordingInstance.isActive()) {
        e.preventDefault();
        e.stopPropagation();
        holdKeyActive = false;
        activeRecordingInstance.cancel();
        return;
      }
      if (store.config.enabled === false || !store.config.shortcut) return;
      if (!matchesShortcut(e, store.config.shortcut)) return;
      const target = pickShortcutTarget();
      if (!target || isShortcutSuppressed(e, target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (store.config.triggerMode === 'hold') {
        if (!e.repeat && !holdKeyActive) {
          holdKeyActive = true;
          target.start();
        }
      } else if (!e.repeat) {
        target.toggle();
      }
    }, true);

    window.addEventListener('keyup', (e) => {
      if (!holdKeyActive) return;
      const spec = parseShortcutCached(store.config.shortcut);
      const k = String(e.key || '').toLowerCase();
      const code = String(e.code || '').toLowerCase();
      const released = !spec
        || k === spec.key
        || (spec.key.length === 1 && code === 'key' + spec.key)
        || code === spec.key
        || k === 'alt' || k === 'control' || k === 'shift' || k === 'meta'
        || /^(alt|control|shift|meta)/.test(code);
      if (released) {
        holdKeyActive = false;
        if (activeRecordingInstance && activeRecordingInstance.isActive()) {
          activeRecordingInstance.finish();
        }
      }
    }, true);

    window.addEventListener('blur', () => {
      if (!holdKeyActive && store.config.triggerMode !== 'hold') return;
      holdKeyActive = false;
      if (activeRecordingInstance && ['preparing', 'connecting', 'recording'].includes(activeRecordingInstance.getPhase())) {
        activeRecordingInstance.cancel();
      }
    });
  }

  MH.voiceInput = {
    mount,
    loadConfig,
    getSnapshot,
    setSnapshot: mergeSnapshot,
    triggerLocalInstall,
    cancelLocalInstall,
    api: voiceApi,
    formatBytes,
    formatDuration,
    defaultConfig,
    defaultLocalStatus,
    DEFAULT_PRESETS,
    _internal: {
      createResampler,
      resampleTo16k,
      encodeWav16k,
      computeRms,
      extractWaveLevels,
      normalizePiece,
      composeSegments,
      applyLiveText,
      parseShortcut,
      matchesShortcut,
      friendlyMicError
    }
  };
})();
