/* 彗心 v05 · 后端通信：REST（JSON）与 SSE。所有数据来自彗心本机服务，不做任何本地伪造。 */
(function () {
  const MH = (window.MH = window.MH || {});
  const CRED_FAILURE_REASONS = {
    platform_unsupported: '当前平台不支持本机安全存储', invalid_operation: '本机安全存储操作未完成',
    process_start_failed: '本机安全存储处理进程未能启动', process_io_failed: '本机安全存储通信未完成',
    timeout: '本机安全存储处理超时', process_failed: '本机安全存储处理失败', invalid_output: '本机安全存储未返回有效结果',
    record_read_failed: '保存记录读取失败', record_invalid: '保存记录不可用', transform_failed: '本机安全存储处理未完成', record_write_failed: '保存记录写入失败'
  };
  const ERR_CATEGORIES = new Set(['unknown', 'transient', 'rate_limit', 'authentication', 'invalid_request', 'content_filter', 'cancelled', 'transport', 'timeout', 'runtime']);
  const ERR_PHASES = new Set(['request', 'response_headers', 'response_body', 'sdk_completion', 'turn']);
  const ERR_ABORT_SOURCES = new Set(['user', 'host_stop', 'host_shutdown', 'sdk', 'recovery_budget', 'response_no_content', 'turn_timeout', 'network', 'unknown']);
  const ERR_STREAM_STATES = new Set(['not_started', 'reading', 'ended', 'interrupted', 'cancelled']);

  // Only fixed public stage codes are translated. Never render vault exceptions/stderr.
  MH.credentialFailureMessage = function (code, diagnostic) {
    if (code !== 'protected_store_unavailable') return null;
    const reason = diagnostic && typeof diagnostic.reason === 'string' && Object.prototype.hasOwnProperty.call(CRED_FAILURE_REASONS, diagnostic.reason) ? CRED_FAILURE_REASONS[diagnostic.reason] : '本机安全存储暂不可用';
    return '无法读取本机保存的 API Key。' + reason + '。本次请求未发送到模型。';
  };

  // Only public diagnostics cross the UI boundary; headers and provider payloads stay private.
  MH.executionErrorInfo = function (value) {
    if (!value || typeof value !== 'object') return null;
    const info = {};
    info.category = ERR_CATEGORIES.has(value.category) ? value.category : 'unknown';
    info.httpStatus = Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599 ? value.httpStatus : null;
    info.retryable = typeof value.retryable === 'boolean' ? value.retryable : null;
    const time = typeof value.retryAt === 'string' ? Date.parse(value.retryAt) : NaN;
    info.retryAt = Number.isFinite(time) ? new Date(time).toISOString() : null;
    info.attempts = Number.isSafeInteger(value.attempts) && value.attempts >= 0 ? value.attempts : null;
    info.executionEnded = typeof value.executionEnded === 'boolean' ? value.executionEnded : null;
    if (ERR_PHASES.has(value.phase)) info.phase = value.phase;
    if (ERR_ABORT_SOURCES.has(value.abortSource)) info.abortSource = value.abortSource;
    if (ERR_STREAM_STATES.has(value.streamState)) info.streamState = value.streamState;
    if (Number.isSafeInteger(value.retries) && value.retries >= 0) info.retries = value.retries;
    return info;
  };

  class ApiError extends Error {
    constructor(status, message, body) {
      const code = body && (body.errorCode || body.code || (typeof body.error === 'string' ? body.error : null));
      super(MH.credentialFailureMessage(code, body && body.credentialFailure) || message);
      this.status = status;
      this.body = body;
      this.code = code || null;
      this.errorInfo = MH.executionErrorInfo(body && body.errorInfo);
      if (body && typeof body === 'object') {
        if (typeof body.accepted === 'boolean') this.accepted = body.accepted;
        if (typeof body.taskCreated === 'boolean') this.taskCreated = body.taskCreated;
        if (typeof body.receiptUnknown === 'boolean') this.receiptUnknown = body.receiptUnknown;
        if (typeof body.deliveryState === 'string') this.deliveryState = body.deliveryState;
        if (typeof body.nativeAccepted === 'boolean') this.nativeAccepted = body.nativeAccepted;
      }
    }
  }
  const DEFINITE_REJECTION_CODES = new Set(['MODEL_DISCOVERY_CLEANUP_REQUIRED', 'MODEL_DISCOVERY_CLEANUP_FAILED']);
  MH.isDefiniteRejection = function (err) {
    if (!err || typeof err !== 'object') return false;
    const body = err.body && typeof err.body === 'object' ? err.body : null;
    const code = err.code || (body && (body.errorCode || body.code)) || '';
    if (code === 'STEER_DELIVERY_UNKNOWN') return false;
    if (err.receiptUnknown === true || (body && body.receiptUnknown === true)) return false;
    if (err.deliveryState === 'accepted' || err.deliveryState === 'unknown'
      || (body && (body.deliveryState === 'accepted' || body.deliveryState === 'unknown'))) return false;
    if (err.receiptUnknown === false || (body && body.receiptUnknown === false)) return true;
    if (err.accepted === false || (body && body.accepted === false)) return true;
    if (err.taskCreated === false || (body && body.taskCreated === false)) return true;
    if (err.nativeAccepted === false || (body && body.nativeAccepted === false)) return true;
    if (err.deliveryState === 'rejected' || (body && body.deliveryState === 'rejected')) return true;
    if (DEFINITE_REJECTION_CODES.has(code)) return true;
    if (Number.isInteger(err.status) && err.status >= 400 && err.status < 500 && err.name !== 'AbortError') return true;
    return false;
  };

  // Bound local submission transport, never SSE or the agent's execution time.
  function localRequestTimeout(method, path) {
    const p = String(path).split('?')[0];
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/attachments$/.test(p)) return 30000;
    if ((method === 'POST' && p === '/api/sessions') || (method === 'PATCH' && /^\/api\/sessions\/[^/]+$/.test(p))) return 30000;
    if (method === 'POST' && (p === '/api/tasks' || /^\/api\/sessions\/[^/]+\/(tasks|messages|resume)$/.test(p))) return 60000;
    if (method === 'POST' && /^\/api\/tasks\/[^/]+\/resume$/.test(p)) return 60000;
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/(switch-execution|pi-source\/rebind)$/.test(p)) return 60000;
    if (method === 'GET' && /^\/api\/sessions\/[^/]+\/switch-execution$/.test(p)) return 15000;
    if (method === 'GET' && /^\/api\/sessions\/[^/]+$/.test(p)) return 20000;
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/switch-execution\/cancel$/.test(p)) return 15000;
    if (method === 'POST' && (p === '/api/workflows' || /^\/api\/sessions\/[^/]+\/handoff(?:\/preview)?$/.test(p))) return 120000;
    if (method === 'GET' && p === '/api/model-sources') return 30000;
    // A replacement key can take two Windows credential operations (15s each).
    if (method === 'PUT' && p === '/api/voice/config') return 40000;
    if (p === '/api/voice/config' || p === '/api/voice/local/status') return 15000;
    if (p === '/api/voice/test' || p === '/api/voice/local/start' || p === '/api/voice/local/stop') return 30000;
    if (p === '/api/voice/transcribe') return 50000;
    return 0;
  }
  function localRequestTimeoutMessage(method, path) {
    const p = String(path || '').split('?')[0];
    if (p === '/api/voice/transcribe') return '语音转写请求超时，请重试';
    if (p.startsWith('/api/voice/')) return '本机语音服务响应超时，请稍后重试';
    if (method === 'GET') return '本机服务响应超时，请稍后重试';
    return '本机请求超时，提交回执待核对，草稿已保留';
  }
  function localRequestCancelMessage(method, path) {
    const p = String(path || '').split('?')[0];
    if (p.startsWith('/api/voice/')) return '已取消本次语音请求';
    if (method === 'GET') return '已取消本次请求';
    return '已取消本次等待；操作结果待核对，尚未确认后端停止。草稿已保留';
  }
  function unknownReceipt(message, code) {
    return new ApiError(0, message, { code });
  }
  async function request(method, path, body, opts, uploadRequestId) {
    opts = opts || {};
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : localRequestTimeout(method, path);
    const needGuard = Boolean(timeoutMs || opts.signal);
    const controller = needGuard ? new AbortController() : null;
    let timer, rejectWait;
    const pending = controller ? new Promise((_, reject) => { rejectWait = reject; }) : null;
    const aborted = () => {
      controller.abort();
      const error = unknownReceipt(localRequestCancelMessage(method, path), 'LOCAL_REQUEST_CANCELLED');
      error.name = 'AbortError'; rejectWait(error);
    };
    if (controller) {
      if (timeoutMs) {
        timer = setTimeout(() => {
          rejectWait(unknownReceipt(localRequestTimeoutMessage(method, path), 'LOCAL_REQUEST_TIMEOUT'));
          controller.abort();
        }, timeoutMs);
      }
      if (opts.signal) {
        opts.signal.addEventListener('abort', aborted, { once: true });
        if (opts.signal.aborted) aborted();
      }
    }
    const operation = async () => {
      const init = { method, headers: {} };
      if (uploadRequestId) {
        // 直接传入 File，由浏览器分块读取并设置 Content-Length。
        init.mode = 'same-origin';
        init.redirect = 'error';
        init.headers['Content-Type'] = 'application/octet-stream';
        init.headers['X-MH-File-Name'] = encodeURIComponent(body.name);
        init.headers['X-MH-File-Type'] = encodeURIComponent(body.type || 'application/octet-stream');
        init.headers['X-MH-Upload-Id'] = uploadRequestId;
        init.body = body;
      } else if (body !== undefined) {
        init.headers['Content-Type'] = 'application/json; charset=utf-8';
        init.body = JSON.stringify(body);
      }
      if (controller) init.signal = controller.signal;
      else if (opts.signal) init.signal = opts.signal;
      if (init.signal?.aborted) throw unknownReceipt('已取消本次等待；结果待核对，草稿已保留', 'LOCAL_REQUEST_CANCELLED');
      let res;
      try {
        res = await fetch(path, init);
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        // Chromium 对源文件移动、临时文件失效和网络中断都可能只返回 Failed to fetch。
        if (uploadRequestId) throw new ApiError(0, '未能上传大文件，请检查本机服务和原文件，临时文件请先保存后按 Ctrl+U 添加');
        const e = new ApiError(0, '无法连接本机服务，请确认彗心本机服务正在运行');
        MH.emit && MH.emit('api:offline', e);
        throw e;
      }
      MH.emit && MH.emit('api:online');
      const type = res.headers.get('content-type') || '';
      let data = null;
      if (type.includes('application/json')) {
        try { data = await res.json(); } catch (e) {
          if (res.ok && method !== 'GET') throw unknownReceipt('提交回执不完整，结果待核对，草稿已保留', 'LOCAL_RECEIPT_UNKNOWN');
          data = null;
        }
      } else if (opts.raw) {
        return res;
      } else {
        try { data = await res.text(); } catch (error) {
          if (res.ok && method !== 'GET') throw unknownReceipt('提交回执不完整，结果待核对，草稿已保留', 'LOCAL_RECEIPT_UNKNOWN');
          throw error;
        }
      }
      if (!res.ok) {
        if (data && typeof data === 'object' && data.persistence && typeof data.persistence === 'object') {
          MH.emit && MH.emit('api:persistence', data.persistence);
        }
        const msg = (data && data.error) || (typeof data === 'string' && data) || ('请求失败（' + res.status + '）');
        throw new ApiError(res.status, msg, data);
      }
      return data;
    };
    try { return await (pending ? Promise.race([pending, operation()]) : operation()); }
    finally {
      if (timer) clearTimeout(timer);
      if (controller && opts.signal) opts.signal.removeEventListener('abort', aborted);
    }
  }

  const enc = encodeURIComponent;
  MH.ApiError = ApiError;
  MH.api = {
    maxBufferedAttachmentBytes: 25 * 1024 * 1024,
    postAttachmentFile(sessionId, file, clientRequestId, signal) {
      return request('POST', '/api/sessions/' + enc(sessionId) + '/attachments', file,
        { signal, timeoutMs: 180000 }, clientRequestId);
    },
    get: (p, o) => request('GET', p, undefined, o),
    post: (p, b, o) => request('POST', p, b === undefined ? {} : b, o),
    patch: (p, b, o) => request('PATCH', p, b, o),
    put: (p, b, o) => request('PUT', p, b, o),
    del: (p, b, o) => request('DELETE', p, b, o),
    enc,
    qs(params) {
      if (!params) return '';
      let out = '';
      for (const k of Object.keys(params)) {
        const v = params[k];
        if (v == null || v === '') continue;
        out += (out ? '&' : '?') + enc(k) + '=' + enc(v);
      }
      return out;
    },

    /**
     * 订阅 SSE。浏览器断线会自动重连；页面隐藏时保持连接。
     * handlers: { [eventName]: fn(data) , onError(err), onOpen() }
     * 返回 close()
     */
    stream(path, handlers) {
      let es = null, closed = false, retry = 0, timer = null;
      const eventNames = Object.keys(handlers).filter((name) => name !== 'onError' && name !== 'onOpen');
      const open = () => {
        if (closed || es) return;
        timer = null;
        const cur = (es = new EventSource(path));
        // 已关闭或被替换的连接仍可能有排队中的回调。
        const current = () => !closed && es === cur;
        cur.onopen = () => {
          if (!current()) return;
          retry = 0;
          handlers.onOpen && handlers.onOpen();
        };
        cur.onerror = () => {
          if (!current()) return;
          if (cur.readyState === EventSource.CLOSED) {
            // 服务端主动关闭或 404：退避重连
            es = null;
            cur.close();
            retry = Math.min(retry + 1, 6);
            timer = setTimeout(open, 500 * Math.pow(2, retry));
          }
          handlers.onError && handlers.onError();
        };
        for (let i = 0; i < eventNames.length; i++) {
          const name = eventNames[i];
          const fn = handlers[name];
          cur.addEventListener(name, (ev) => {
            if (!current()) return;
            let data = null;
            try { data = JSON.parse(ev.data); } catch (e) { return; }
            fn(data);
          });
        }
      };
      open();
      return function close() {
        closed = true;
        clearTimeout(timer);
        timer = null;
        if (es) { es.close(); es = null; }
      };
    },

    /** 统一格式化浏览器读取本地文件时的底层异常 */
    normalizeFileReadError(err) {
      const name = err && typeof err.name === 'string' ? err.name : '';
      const raw = err && typeof err.message === 'string' ? err.message : String(err || '');
      if (name === 'AbortError') return err;
      if (name === 'NotFoundError' || /could not be found|not found|ENOENT|ERR_FILE_NOT_FOUND|ERR_UPLOAD_FILE_CHANGED/i.test(raw)) {
        return Object.assign(
          new Error('无法读取原文件（源文件可能已移动、被临时清理，或来自微信/压缩包等暂不支持直接拖入的临时路径），请先保存到本地后拖入，或复制后 Ctrl+V 粘贴'),
          { code: 'FILE_READ_NOT_FOUND', cause: err }
        );
      }
      if (name === 'NotReadableError' || name === 'SecurityError' || /could not be read|permission|not readable|EACCES|EPERM|EBUSY/i.test(raw)) {
        return Object.assign(
          new Error('无法读取原文件（文件可能被其他程序占用、权限受限或尚未下载完成），请稍后重试或另存后添加'),
          { code: 'FILE_READ_NOT_READABLE', cause: err }
        );
      }
      return err instanceof Error ? err : new Error(raw || '读取文件失败');
    },

    /** 读取文件为 Base64（不含 data: 前缀） */
    fileToBase64(file, opts) {
      return new Promise((resolve, reject) => {
        const r = new FileReader();
        let settled = false, timer;
        const signal = opts && opts.signal;
        const finish = (error, value) => {
          if (settled) return;
          settled = true; clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          r.onload = r.onerror = r.onabort = null;
          if (error) reject(MH.api.normalizeFileReadError(error)); else resolve(value);
        };
        const abort = () => {
          const error = new Error('已取消读取附件，草稿和文件已保留'); error.name = 'AbortError';
          finish(error); r.abort();
        };
        timer = setTimeout(() => { finish(new Error('读取附件超时，文件已保留，请重新选择后重试')); r.abort(); }, 15000);
        r.onabort = () => finish(Object.assign(new Error('读取附件已取消，文件已保留'), { name: 'AbortError' }));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) { abort(); return; }
        r.onload = () => {
          const s = String(r.result || '');
          finish(null, s.slice(s.indexOf(',') + 1));
        };
        r.onerror = () => finish(r.error || new Error('读取文件失败'));
        try { r.readAsDataURL(file); } catch (error) { finish(error); }
      });
    },

    /** 插件中心 / 自定义插件 / 应用软件 / 能力库维护接口 */
    integrations: {
      getLibrary: () => request('GET', '/api/library'),
      syncLibrary: (body) => request('POST', '/api/library/sync', body === undefined ? {} : body),
      checkLibraryChanges: (body) => request('POST', '/api/library/check-changes', body && typeof body === 'object' && !Array.isArray(body) ? body : {}),
      marketCatalog: (opts) => {
        const refresh = Boolean(opts && opts.refresh);
        const reqOpts = opts && typeof opts === 'object' ? { signal: opts.signal, timeoutMs: opts.timeoutMs } : undefined;
        return request('GET', '/api/market/catalog' + (refresh ? '?refresh=1' : ''), undefined, reqOpts);
      },
      marketInstall: (body) => request('POST', '/api/market/install', body && typeof body === 'object' && !Array.isArray(body) ? body : {}),
      marketUninstall: (body) => request('POST', '/api/market/uninstall', body && typeof body === 'object' && !Array.isArray(body) ? body : {}),
      patchEntry: (kind, id, body) => request('PATCH', '/api/library/' + enc(kind) + '/' + enc(id), body),
      patchSkillBatch: (body) => request('PATCH', '/api/library/skills', body),
      pruneMissing: (body) => request('POST', '/api/library/prune-missing', body || { kind: 'all' }),
      resolveConflict: (body) => request('POST', '/api/library/resolve-conflict', body),
      installPlugin: (body) => request('POST', '/api/plugins/install', body),
      updatePlugin: (id, body) => request('PATCH', '/api/plugins/' + enc(id), body),
      uninstallPlugin: (id, body) => request('DELETE', '/api/plugins/' + enc(id), body),
      configureMcp: (id, body) => {
        const clean = {};
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          ['name', 'transport', 'command', 'args', 'url', 'envRefs', 'headerRefs'].forEach((k) => {
            if (body[k] !== undefined) clean[k] = body[k];
          });
        }
        return request('POST', '/api/library/mcp/' + enc(id) + '/configure', clean);
      },

      listCustomPlugins: () => request('GET', '/api/custom-plugins'),
      createCustomPlugin: (body) => request('POST', '/api/custom-plugins', body),
      updateCustomPlugin: (id, body) => request('PATCH', '/api/custom-plugins/' + enc(id), body),
      deleteCustomPlugin: (id) => request('DELETE', '/api/custom-plugins/' + enc(id)),
      importCustomPlugin: (body) => request('POST', '/api/custom-plugins/import', body),
      exportCustomPlugin: (id) => request('GET', '/api/custom-plugins/' + enc(id) + '/export'),

      listCustomApps: () => request('GET', '/api/custom-apps'),
      createCustomApp: (body) => request('POST', '/api/custom-apps', body),
      updateCustomApp: (id, body) => request('PATCH', '/api/custom-apps/' + enc(id), body),
      deleteCustomApp: (id) => request('DELETE', '/api/custom-apps/' + enc(id)),
      launchCustomApp: (id, body) => request('POST', '/api/custom-apps/' + enc(id) + '/launch', body && typeof body === 'object' && !Array.isArray(body) ? body : {}),
      exportCustomApp: (id) => request('GET', '/api/custom-apps/' + enc(id) + '/export'),
      detectCustomApps: () => request('POST', '/api/custom-apps/detect', {}),

      browseFile: (body) => {
        const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
        const filters = ['exe', 'json', 'all'].includes(b.filters) ? b.filters : 'all';
        const payload = { filters };
        if (typeof b.title === 'string' && b.title.trim()) {
          payload.title = b.title.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 128);
        }
        return request('POST', '/api/system/browse-file', payload);
      },
      browseFolder: (body) => request('POST', '/api/system/browse-folder', body && typeof body === 'object' && !Array.isArray(body) ? body : {})
    },

    /** 语音识别（离线流式 sherpa-onnx 插件与 OpenAI 兼容接口） */
    voice: {
      getConfig: () => request('GET', '/api/voice/config'),
      saveConfig: (body) => request('PUT', '/api/voice/config', body),
      test: (body) => request('POST', '/api/voice/test', body && typeof body === 'object' ? body : {}),
      localStatus: () => request('GET', '/api/voice/local/status'),
      localInstall: (body) => request('POST', '/api/voice/local/install', body && typeof body === 'object' ? body : {}),
      localCancel: () => request('POST', '/api/voice/local/cancel', {}),
      localStart: () => request('POST', '/api/voice/local/start', {}),
      localStop: () => request('POST', '/api/voice/local/stop', {}),
      localUninstall: () => request('POST', '/api/voice/local/uninstall', {}),
      transcribe: async (wavBuffer, opts) => {
        const o = opts || {};
        const qs = o.language ? '?language=' + encodeURIComponent(o.language) : '';
        const headers = { 'Content-Type': 'audio/wav' };
        if (o.destinationId) headers['X-Voice-Destination'] = o.destinationId;
        if (o.prompt) headers['X-Voice-Prompt'] = encodeURIComponent(o.prompt);
        const r = await fetch('/api/voice/transcribe' + qs, {
          method: 'POST',
          headers,
          body: wavBuffer,
          signal: o.signal
        });
        const data = await r.json().catch(() => null);
        if (!r.ok) {
          throw new ApiError(r.status, (data && (data.message || data.error)) || ('HTTP ' + r.status), data);
        }
        return data;
      }
    }
  };
})();
