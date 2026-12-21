/* Local settings only. Rendering/saving never contacts a search instance. */
(function () {
  const MH = window.MH;
  const clone = value => JSON.parse(JSON.stringify(value));
  const defaults = () => ({ version: 1, fetch: { enabled: false, allowedDomains: [], maxAgeSeconds: 300 },
    search: { enabled: true, driver: 'native_auto', allowedDomains: [], maxAgeSeconds: 300, safeSearch: 1 } });
  const fail = message => { throw new Error(message); };
  function domainList(value) {
    const list = String(value || '').split(/[\n,]/).map(x => x.trim()).filter(Boolean);
    if (list.length > 50) fail('域名白名单最多 50 项');
    return [...new Set(list.map(value => {
      if (value.length > 253 || /[\s/:@?#\\*]/.test(value)) fail('域名应为单独的主机名，不含协议、路径或通配符');
      let host; try { host = new URL('https://' + value).hostname.toLowerCase().replace(/\.$/, ''); } catch (_) { fail('域名格式无效'); }
      if (!host || host.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))) fail('域名格式无效');
      return host;
    }))];
  }
  function toDraft(config) {
    const value = config || defaults();
    return { 'fetch.enabled': value.fetch.enabled, 'fetch.allowedDomains': value.fetch.allowedDomains.join('\n'), 'fetch.maxAgeSeconds': String(value.fetch.maxAgeSeconds),
      'search.enabled': value.search.enabled, 'search.driver': value.search.driver || (value.search.endpoint ? 'searxng' : 'native_auto'), 'search.endpoint': value.search.endpoint || '', 'search.allowedDomains': value.search.allowedDomains.join('\n'),
      'search.maxAgeSeconds': String(value.search.maxAgeSeconds), 'search.language': value.search.language || '', 'search.safeSearch': String(value.search.safeSearch), 'search.engines': (value.search.engines || []).join('\n') };
  }
  function parseDraft(draft) {
    const age = key => {
      const raw = String(draft[key]).trim();
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > 3600) fail('结果缓存有效期应为 0 到 3600 的整数秒');
      return Number(raw);
    };
    const value = { version: 1, fetch: { enabled: draft['fetch.enabled'] === true, allowedDomains: domainList(draft['fetch.allowedDomains']), maxAgeSeconds: age('fetch.maxAgeSeconds') },
      search: { enabled: draft['search.enabled'] === true, driver: String(draft['search.driver']), allowedDomains: domainList(draft['search.allowedDomains']), maxAgeSeconds: age('search.maxAgeSeconds'), safeSearch: 1 } };
    if (!['native_auto', 'provider_native', 'searxng'].includes(value.search.driver)) fail('请选择有效的搜索方式');
    if (value.search.driver !== 'searxng') return value;
    value.search.safeSearch = Number(draft['search.safeSearch']);
    if (!['0', '1', '2'].includes(String(draft['search.safeSearch']))) fail('请选择有效的搜索过滤级别');
    const endpoint = String(draft['search.endpoint'] || '').trim();
    if (endpoint) {
      let url; try { url = new URL(endpoint); } catch (_) { fail('请输入完整的 SearXNG 实例 URL'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail('实例 URL 仅支持 HTTP(S)，不能包含账号、查询参数或片段');
      value.search.endpoint = url.href;
    } else if (value.search.enabled) fail('启用搜索前，请先配置你选择的 SearXNG 实例');
    const language = String(draft['search.language'] || '').trim();
    if (language && !/^[a-zA-Z-]{1,20}$/.test(language)) fail('语言应为语言代码，例如 zh-CN 或 en');
    if (language) value.search.language = language;
    const engines = String(draft['search.engines'] || '').split(/[\n,]/).map(x => x.trim()).filter(Boolean);
    if (engines.length > 10 || engines.some(x => !/^[a-zA-Z0-9_ -]{1,80}$/.test(x))) fail('搜索引擎最多 10 项，每项仅用字母、数字、空格、下划线或短横线');
    if (engines.length) value.search.engines = [...new Set(engines)];
    return value;
  }
  function readSettings(response) {
    const settings = response && response.settings || response;
    const value = settings && settings.webTools;
    if (!value || value.version !== 1 || !value.fetch || !value.search || typeof value.fetch.enabled !== 'boolean' || typeof value.search.enabled !== 'boolean'
      || !Array.isArray(value.fetch.allowedDomains) || !Array.isArray(value.search.allowedDomains)
      || value.search.driver !== undefined && !['native_auto', 'provider_native', 'searxng'].includes(value.search.driver)) fail('服务没有返回有效的联网配置，请重新读取');
    const driver = value.search.driver || (value.search.endpoint ? 'searxng' : 'native_auto');
    if (driver !== 'searxng' && (value.search.endpoint !== undefined || value.search.credentialRef !== undefined || value.search.language
      || value.search.engines && value.search.engines.length || value.search.safeSearch !== undefined && value.search.safeSearch !== 1)) fail('服务返回的原生搜索配置包含不支持的过滤或独立认证，请重新读取核对');
    const config = parseDraft(toDraft(value));
    return { config, warning: settings.webToolsWarning && settings.webToolsWarning.code === 'WEB_CONFIGURATION_INVALID' ? '保存过的联网配置无效，宿主已停用联网工具；请重新核对后保存。' : '' };
  }
  function createController(options) {
    const opts = options || {}, model = opts.model || MH.model, api = opts.api || MH.api;
    const esc = opts.esc || MH.esc;
    const state = { config: null, draft: toDraft(defaults()), dirty: false, loading: false, saving: false, saved: false, error: '', warning: '', edit: 0,
      health: null, healthError: '', healthLoading: false, healthRetrying: false,
      capability: null, capabilityError: '', capabilityLoading: false };
    let owner = null, sequence = 0, healthSequence = 0, capabilitySequence = 0, pendingSave = null;
    const notify = () => { if (opts.onChange) opts.onChange(); };
    const active = token => !token || owner === token && token.alive;
    const sessionId = () => {
      if (opts.getSessionId) return opts.getSessionId();
      const route = MH.state && MH.state.route;
      return route && route.name === 'task' && route.params && route.params.id || null;
    };
    async function readCapability() {
      const id = sessionId(), token = owner, turn = ++capabilitySequence;
      state.capability = null; state.capabilityError = ''; state.capabilityLoading = !!id; notify();
      if (!id) return false;
      try {
        const result = await api.get('/api/sessions/' + encodeURIComponent(id) + '/web-capabilities');
        if (!active(token) || turn !== capabilitySequence || sessionId() !== id) return false;
        if (!result || result.version !== 1 || !result.binding || !result.search || !['supported', 'unsupported', 'unknown'].includes(result.search.status)) fail('服务没有返回有效的联网能力');
        const safe = value => typeof value === 'string' && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value) ? value : '未记录';
        state.capability = { sessionId: id, sourceId: safe(result.binding.sourceId), api: safe(result.binding.api), model: safe(result.binding.model),
          revision: Number.isSafeInteger(result.binding.revision) && result.binding.revision >= 0 ? result.binding.revision : null,
          status: result.search.status, reason: safe(result.search.reason), driver: safe(result.search.driver), protocol: safe(result.native && result.native.protocol) };
        return true;
      } catch (error) {
        if (active(token) && turn === capabilitySequence) state.capabilityError = error.message || '当前来源联网能力未核实';
        return false;
      } finally { if (active(token) && turn === capabilitySequence) { state.capabilityLoading = false; notify(); } }
    }
    function update(field, value) {
      if (!Object.prototype.hasOwnProperty.call(state.draft, field) || state.saving) return;
      state.draft[field] = field.endsWith('.enabled') ? value === true : String(value);
      state.edit++; state.dirty = true; state.saved = false; state.error = ''; notify();
    }
    async function load(discardDraft) {
      if (state.saving) return false;
      const token = owner, turn = ++sequence, edit = state.edit;
      state.loading = true; state.error = ''; notify();
      try {
        const result = readSettings(await api.get('/api/settings'));
        if (!active(token) || turn !== sequence) return false;
        if (!state.dirty || discardDraft === true && state.edit === edit) { state.draft = toDraft(result.config); state.dirty = false; state.saved = false; state.config = result.config; }
        state.warning = result.warning;
        return true;
      } catch (error) {
        if (active(token) && turn === sequence) { state.error = error.message || '读取联网配置失败'; state.saved = false; }
        return false;
      } finally { if (turn === sequence) { state.loading = false; notify(); } }
    }
    function save() {
      if (pendingSave) return pendingSave;
      let payload;
      try {
        if (!state.config) fail('请先读取已保存配置，草稿仍保留');
        if (!state.health || state.health.writable !== true) fail('本地保存状态未就绪，请先检查或修复保存问题；草稿仍保留');
        payload = parseDraft(state.draft);
      } catch (error) { state.error = error.message; state.saved = false; notify(); return Promise.resolve(false); }
      const token = owner, turn = ++sequence, edit = state.edit;
      state.saving = true; state.saved = false; state.error = ''; notify();
      pendingSave = Promise.resolve().then(async () => {
        const before = readSettings(await api.get('/api/settings'));
        if (!active(token) || turn !== sequence) fail('已离开联网设置，未提交修改；草稿仍保留');
        if (JSON.stringify(before.config) !== JSON.stringify(state.config)) fail('联网配置已在其他地方改变；草稿仍保留，请重新读取后核对');
        await model.patchSettings({ webTools: payload });
        const after = readSettings(await api.get('/api/settings'));
        if (!active(token) || turn !== sequence) return false;
        if (JSON.stringify(after.config) !== JSON.stringify(payload)) fail('保存后的配置未得到确认；草稿仍保留，请重新读取核对');
        if (state.edit === edit) { state.config = after.config; state.draft = toDraft(after.config); state.dirty = false; state.saved = true; state.warning = after.warning; }
        readCapability();
        return true;
      }).catch(async error => {
        if (turn === sequence) { state.error = error.message || '保存失败，草稿仍保留'; state.saved = false; if (active(token)) await readHealth(); }
        return false;
      })
        .finally(() => { pendingSave = null; state.saving = false; notify(); });
      return pendingSave;
    }
    async function readHealth() {
      const token = owner, turn = ++healthSequence;
      state.healthLoading = true; notify();
      try {
        const value = await api.get('/api/persistence');
        if (!value || typeof value.writable !== 'boolean' || typeof value.status !== 'string') fail('服务没有返回有效的保存状态');
        if (!active(token) || turn !== healthSequence) return false;
        state.health = { status: value.status, writable: value.writable, retryable: value.retryable === true,
          lastError: value.lastError && typeof value.lastError.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(value.lastError.code) ? { code: value.lastError.code } : null };
        state.healthError = '';
        if (model && typeof model.setPersistence === 'function') model.setPersistence(value);
        return true;
      } catch (error) { if (active(token) && turn === healthSequence) { state.healthError = error.message || '无法核实本地保存状态'; state.health = null; } return false; }
      finally { if (active(token) && turn === healthSequence) { state.healthLoading = false; notify(); } }
    }
    async function retryHealth() {
      if (state.healthRetrying || !state.health || !state.health.retryable) return false;
      state.healthRetrying = true; state.healthError = ''; notify();
      try {
        await api.post('/api/persistence/retry', { confirmedByUser: true });
        const checked = await readHealth();
        if (!checked || !state.health || state.health.writable !== true) fail('当前状态尚未确认保存成功，请先修复存储后再试');
        if (opts.toast) opts.toast('本地保存已恢复；被拒收的任务不会自动重放');
        return true;
      } catch (error) { state.healthError = error.message || '重试保存失败'; return false; }
      finally { state.healthRetrying = false; notify(); }
    }
    function confirmRetry() {
      if (!state.health || !state.health.retryable || state.healthRetrying) return;
      const confirm = opts.confirm || MH.confirm;
      confirm({ title: '重试保存当前状态', desc: '先修复本地存储问题。继续后会把当前待保存状态写入磁盘，不会重放已经被拒收的任务。', ok: '重试保存',
        onOk: () => retryHealth() });
    }
    function capabilityHtml() {
      let text;
      const value = state.capability;
      if (state.capabilityLoading) text = '正在核实当前会话的来源与 API 能力…';
      else if (state.capabilityError) text = '联网能力未核实：' + state.capabilityError;
      else if (value && value.sessionId === sessionId()) text = '当前会话来源 ' + value.sourceId + ' · v' + (value.revision === null ? '未知' : value.revision) +
        ' · 来源 API ' + value.api + ' · 原生协议 ' + value.protocol + ' · 模型 ' + value.model + ' · ' + (value.status === 'supported' ? '适配可用（尚未发起搜索）' : value.status === 'unsupported' ? '当前能力不支持' : '能力尚未核实') + ' · ' + value.reason;
      else text = '当前没有明确会话，不推测其他会话的能力；发送时按当前来源与 API 核实。';
      return '<p class="st-foot st-wt-capability" data-web-tools-capability role="status">' + (state.config && state.config.search.enabled === false ? '搜索已明确关闭。' : '') + esc(text) + (state.dirty ? '（草稿尚未生效）' : '') + '</p>';
    }
    function render() {
      const d = state.draft, disabled = state.saving ? ' disabled' : '';
      const searxng = d['search.driver'] === 'searxng';
      const field = (key, title, type, extra) => '<label class="field" for="web-' + key + '"><span class="field-label">' + esc(title) + '</span>' +
        (type === 'textarea' ? '<textarea class="textarea" rows="2" id="web-' + key + '" data-web-tools-field="' + key + '" data-k="web-' + key + '"' + (extra || '') + disabled + '>' + esc(d[key]) + '</textarea>' :
          '<input class="input" id="web-' + key + '" data-web-tools-field="' + key + '" data-k="web-' + key + '" type="' + type + '" value="' + esc(d[key]) + '"' + (extra || '') + disabled + '>') + '</label>';
      const enabled = (key, title, desc) => '<label class="st-row st-wt-toggle"><span class="st-row-main"><span class="st-label">' + esc(title) + '</span>' +
        (desc ? '<span class="st-row-desc">' + esc(desc) + '</span>' : '') +
        '</span><input class="st-wt-switch" type="checkbox" role="switch" data-web-tools-field="' + key + '" data-k="web-' + key + '"' + (d[key] ? ' checked' : '') + disabled + '></label>';
      const status = state.saving ? '正在保存并核对…' : state.saved ? '已保存并核对' : state.loading ? '正在读取已保存配置…' : !state.config ? '尚未读取已保存配置' : state.dirty ? '尚未保存' : '当前配置';
      const statusState = state.saving ? 'saving' : state.saved ? 'saved' : state.loading ? 'loading' : !state.config ? 'idle' : state.dirty ? 'dirty' : 'idle';
      const readonly = !state.config || state.loading || state.saving || !state.dirty || !state.health || state.health.writable !== true;
      return '<section class="st-group" data-g="web-tools-config" data-web-tools-root><form data-web-tools-form novalidate>' +
        '<div class="st-group-head"><h2 class="st-group-title">网页读取</h2></div><div class="st-card">' + enabled('fetch.enabled', '允许模型读取公开网页', '允许智能体直接抓取并阅读公开网页正文') + '<div class="st-rule">' +
        field('fetch.allowedDomains', '域名白名单（每行一个，不含协议、路径或通配符）', 'textarea', ' placeholder="example.com"') + field('fetch.maxAgeSeconds', '读取结果缓存有效期（秒，0 表示不复用）', 'number', ' min="0" max="3600" step="1"') +
        '<p class="st-foot">留空不额外限制域名；每次访问仍须通过宿主的公网目标校验。</p></div></div>' +
        '<div class="st-group-head"><h2 class="st-group-title">网页搜索</h2></div><div class="st-card">' + enabled('search.enabled', '允许模型搜索网页', '允许智能体按下方所选搜索方式检索公开网页') + '<div class="st-rule">' +
        '<label class="field" for="web-search.driver"><span class="field-label">搜索方式</span><select class="select" id="web-search.driver" data-web-tools-field="search.driver" data-k="web-search.driver"' + disabled + '>' +
        [['native_auto', '厂商原生（自动）'], ['provider_native', '厂商原生（显式）'], ['searxng', 'SearXNG（自选实例）']].map(([value, title]) => '<option value="' + value + '"' + (d['search.driver'] === value ? ' selected' : '') + '>' + title + '</option>').join('') + '</select></label>' +
        '<p class="st-foot">厂商原生按发送时的当前来源与 API 匹配，由宿主使用该来源已有的授权，无需额外搜索 Key。是否实际可用以能力核实与调用结果为准，不承诺免费或不占配额；不支持时明确返回原因，不暗换来源或搜索服务。</p>' +
        capabilityHtml() +
        (searxng ? field('search.endpoint', '你选择的 SearXNG 实例 URL', 'url', ' placeholder="https://search.example/" autocomplete="off"') +
        '<p class="st-foot">实例应可公开访问。不会自动选择公共服务；保存配置不会发起搜索或验证实例可用性。</p>' :
        '<p class="st-foot">不会自动选择公共服务；保存配置不会发起搜索。网页读取开关独立控制直接读取公开网页。</p>') +
        field('search.allowedDomains', '搜索结果域名白名单（每行一个）', 'textarea', ' placeholder="example.com"') + field('search.maxAgeSeconds', '搜索结果缓存有效期（秒，0 表示不复用）', 'number', ' min="0" max="3600" step="1"') +
        (searxng ? field('search.language', '语言代码（可空，例如 zh-CN）', 'text', ' maxlength="20"') +
        '<label class="field" for="web-search.safeSearch"><span class="field-label">搜索实例过滤级别</span><select class="select" id="web-search.safeSearch" data-web-tools-field="search.safeSearch" data-k="web-search.safeSearch"' + disabled + '>' +
        [['0', '关闭'], ['1', '适中'], ['2', '严格']].map(([value, label]) => '<option value="' + value + '"' + (d['search.safeSearch'] === value ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></label>' +
        field('search.engines', '实例内的搜索引擎（可空，每行一个，最多 10 项）', 'textarea') : '<p class="st-foot">原生协议的过滤能力按实际实现核实，不借用 SearXNG 的语言或过滤设置。</p>') + '</div></div>' +
        '<p class="st-foot">这组设置控制彗心宿主联网工具。Pi 按当前选择的来源与模型接收可用函数，是否调用由模型决定；切换来源后重新判定能力。原生搜索未核实时不会标成支持，也不会暗换搜索服务。</p>' +
        '<p class="st-foot">以上为网页结果缓存。缓存保温开关只影响主动保温，关闭保温不等于关闭供应商提示缓存。</p>' +
        (state.warning ? '<p class="st-foot st-wt-warn" role="alert">' + esc(state.warning) + '</p>' : '') +
        (state.error ? '<p class="st-foot st-wt-error" role="alert" data-web-tools-error>' + esc(state.error) + '</p>' : '') +
        '<div class="page-actions"><button class="btn btn-primary" type="submit" data-web-tools-save' + (readonly ? ' disabled' : '') + '>保存联网配置</button>' +
        '<button class="btn btn-secondary" type="button" data-web-tools-reload' + (state.saving || state.loading ? ' disabled' : '') + '>重新读取并恢复已保存值</button><span role="status" data-web-tools-status data-state="' + statusState + '">' + status + '</span></div></form></section>';
    }
    function persistenceGroup() {
      if (!state.healthError && (!state.health || state.health.writable)) return null;
      const health = state.health, busy = state.healthRetrying || state.healthLoading;
      const text = state.healthError || '当前本地状态未能写入磁盘。修复存储问题后再明确重试；未保存前不要把新操作当成已持久化。';
      return { key: 'persistence-health', html: '<section class="st-group" data-g="persistence-health" data-persistence-health><div class="st-card st-rule" role="alert"><b>' +
        (health && !health.writable ? '本地保存受阻' : '本地保存状态未核实') + '</b><p>' + esc(text) + '</p>' +
        (health && health.lastError ? '<p class="st-foot">错误代码：' + esc(health.lastError.code) + '</p>' : '') +
        (health && health.retryable ? '<button type="button" class="btn btn-secondary btn-sm" data-persistence-retry' + (busy ? ' disabled' : '') + '>重试保存当前状态</button>' : '') +
        '<button type="button" class="btn btn-plain btn-sm" data-persistence-read' + (busy ? ' disabled' : '') + '>重新检查</button></div></section>' };
    }
    function syncModel() {
      readCapability();
      if (state.dirty || state.saving) return;
      try { const next = readSettings(model.settings); state.config = next.config; state.draft = toDraft(next.config); state.warning = next.warning; } catch (_) { /* A failed explicit read remains visible; no invented settings. */ }
      notify();
    }
    function mount(host, configPage) {
      const token = { alive: true }; owner = token;
      const input = event => {
        const field = event.target, key = field && field.dataset && field.dataset.webToolsField;
        if (!key) return;
        update(key, field.type === 'checkbox' ? field.checked : field.value);
        const root = field.closest && field.closest('[data-web-tools-root]');
        const save = root && root.querySelector('[data-web-tools-save]');
        if (save) save.disabled = state.saving || !state.config || !state.health || state.health.writable !== true;
        const status = root && root.querySelector('[data-web-tools-status]'); if (status) { status.textContent = '尚未保存'; if (status.dataset) status.dataset.state = 'dirty'; }
      };
      const click = event => {
        const target = event.target && event.target.closest && event.target.closest('[data-web-tools-reload], [data-persistence-read], [data-persistence-retry]');
        if (!target || target.disabled) return;
        if (target.hasAttribute('data-web-tools-reload')) { load(true); readCapability(); }
        else if (target.hasAttribute('data-persistence-read')) readHealth();
        else confirmRetry();
      };
      const submit = event => { if (event.target && event.target.matches('[data-web-tools-form]')) { event.preventDefault(); save(); } };
      host.addEventListener('input', input); host.addEventListener('change', input); host.addEventListener('click', click); host.addEventListener('submit', submit);
      const off = MH.on ? MH.on('settings', syncModel) : () => {};
      const capabilityOff = MH.on ? MH.on('modelSources', () => readCapability()) : () => {};
      const persistenceOff = MH.on ? MH.on('persistence', next => {
        if (!active(token) || !next || typeof next.writable !== 'boolean' || typeof next.status !== 'string') return;
        healthSequence++;
        state.health = { status: next.status, writable: next.writable, retryable: next.retryable === true,
          lastError: next.lastError && typeof next.lastError.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(next.lastError.code) ? { code: next.lastError.code } : null };
        state.healthError = ''; state.healthLoading = false; notify();
      }) : () => {};
      readHealth(); if (configPage) { load(false); readCapability(); }
      return () => { token.alive = false; if (owner === token) { owner = null; sequence++; capabilitySequence++; state.loading = false; state.capabilityLoading = false; } off(); capabilityOff(); persistenceOff();
        host.removeEventListener('input', input); host.removeEventListener('change', input); host.removeEventListener('click', click); host.removeEventListener('submit', submit); };
    }
    return { state, update, load, save, readHealth, retryHealth, confirmRetry, readCapability, render, persistenceGroup, mount };
  }
  const controller = createController({ onChange: () => { if (MH.emit) MH.emit('web-tools-ui'); }, toast: value => { if (MH.toast) MH.toast(value); } });
  MH.webToolsUI = { createController, defaults, parseDraft, render: controller.render, persistenceGroup: controller.persistenceGroup,
    mount: (host, options) => controller.mount(host, options && options.configuration === true) };
})();
