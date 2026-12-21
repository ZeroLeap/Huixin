/* Model endpoint registration is separate from native CLI login and execution capabilities. */
(function () {
  const MH = window.MH, esc = MH.esc;
  const KINDS = { official: '官方 API', 'openai-compatible': 'OpenAI 兼容接口', cpa: 'CPA', magpie: 'Magpie' };
  const APIS = { 'openai-completions': 'OpenAI Chat Completions', 'openai-responses': 'OpenAI Responses', 'anthropic-messages': 'Anthropic Messages' };
  const API_SHORT = { 'openai-completions': 'Chat Completions', 'openai-responses': 'Responses API', 'anthropic-messages': 'Anthropic Messages' };
  const TOPOLOGY = { direct: '直接调用模型服务', 'cli-backed': '来源内部运行 CLI', unknown: '尚不确定' };
  const PRESETS = [
    { id: 'deepseek', label: 'DeepSeek', desc: 'DeepSeek-V3 / R1', badge: 'Chat Completions', icon: 'zap', kind: 'official', api: 'openai-completions', baseUrl: 'https://api.deepseek.com/v1', topology: 'direct' },
    { id: 'kimi', label: 'Kimi', desc: 'Moonshot / K2 系列', badge: 'Chat Completions', glyph: 'kimi', kind: 'official', api: 'openai-completions', baseUrl: 'https://api.moonshot.cn/v1', topology: 'direct' },
    { id: 'glm', label: 'GLM 智谱', desc: 'GLM-4 / 4.5 系列', badge: 'Chat Completions', icon: 'sparkles', kind: 'official', api: 'openai-completions', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', topology: 'direct' },
    { id: 'openai', label: 'OpenAI', desc: 'GPT-5 / o3 / o4', badge: 'Responses API', glyph: 'openai', kind: 'official', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1', topology: 'direct' },
    { id: 'anthropic', label: 'Anthropic', desc: 'Claude 4 / Sonnet', badge: 'Anthropic Messages', glyph: 'claude', kind: 'official', api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', topology: 'direct' },
    { id: 'openrouter', label: 'OpenRouter', desc: '多模型统一聚合网关', badge: 'OpenAI 兼容', icon: 'globe', kind: 'openai-compatible', api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1', topology: 'direct' },
    { id: 'custom', label: '自定义端点', desc: '自建网关 / CPA / Magpie', badge: '自由配置', icon: 'sliders', kind: 'openai-compatible', api: 'openai-completions', baseUrl: '', topology: 'unknown' },
  ];
  const VISION_MODEL_RE = /(?:^|[-_/:.])(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|gpt-6|chatgpt-4o|o1|o3|o4|claude-3|claude-4|claude-sonnet|claude-opus|claude-haiku|claude-fable|gemini-|grok-2-vision|grok-3|grok-4|qwen-vl|qwen2-vl|qwen2\.5-vl|qwen3-vl|qvq|kimi-latest|kimi-k2|pixtral|llama-3\.2-\d+b-vision|llama-4|glm-4v|glm-4\.5v|step-1v|yi-vision|doubao-.*vision|nova-(?:lite|pro|premier|2))(?:$|[-_/:.0-9])/i;
  const options = map => Object.entries(map).map(([key, value]) => '<option value="' + esc(key) + '">' + esc(value) + '</option>').join('');
  function safeIcon(name, cls) { return typeof MH.icon === 'function' ? MH.icon(name, cls || '') : ''; }
  function presetVisual(preset) {
    if (preset.glyph && typeof MH.glyph === 'function') return '<span class="ms-preset-glyph" aria-hidden="true">' + MH.glyph(preset.glyph) + '</span>';
    return '<span class="ms-preset-glyph is-icon" aria-hidden="true">' + safeIcon(preset.icon || 'layers') + '</span>';
  }
  function detectPresetForSource(source) {
    if (!source) return null;
    const url = String(source.baseUrl || '').trim().toLowerCase().replace(/\/+$/, '');
    const matched = PRESETS.find(p => p.baseUrl && url.startsWith(p.baseUrl.toLowerCase().replace(/\/+$/, '')));
    return matched ? matched.id : 'custom';
  }
  function isValidBaseUrl(raw) {
    const baseUrl = String(raw || '').trim();
    if (!baseUrl) return false;
    try {
      const url = new URL(baseUrl);
      if (!['http:', 'https:'].includes(url.protocol)) return false;
      if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return false;
      if (url.username || url.password || url.search || url.hash) return false;
      return Boolean(url.hostname);
    } catch (_) {
      return false;
    }
  }
  function hostLabel(raw) {
    try { return new URL(String(raw || '').trim()).host; } catch (_) { return ''; }
  }
  function field(id, label, content, help) { return '<label class="ms-field" for="ms-' + id + '"><span class="field-label">' + label + '</span>' + content + (help ? '<span class="st-foot">' + help + '</span>' : '') + '</label>'; }
  function modelRow(model) {
    return '<div class="ms-model-row"><label><span class="field-label">模型 ID</span><input class="input" data-ms-model-id required maxlength="200" spellcheck="false" value="' + esc(model?.id || '') + '" placeholder="服务端支持的模型 ID"></label><label><span class="field-label">显示名称</span><input class="input" data-ms-model-name maxlength="120" value="' + esc(model?.name || '') + '" placeholder="可选"></label><label><span class="field-label">图片输入</span><input type="checkbox" data-ms-model-image data-ms-image-explicit="' + (Array.isArray(model?.input) ? 'true' : 'false') + '"' + (model?.input?.includes('image') ? ' checked' : '') + ' aria-label="此模型支持图片输入"></label><button class="icon-btn" type="button" data-ms="remove-model" aria-label="移除这个模型">' + safeIcon('x') + '</button></div>';
  }
  function sourceHtml(source, concurrencyLimit, expanded) {
    const isExpanded = expanded === true;
    const configured = source.credentialConfigured ?? source.hasCredential;
    const credential = configured === true ? (source.credentialStorage === 'memory' ? 'API Key 仅在进程内存中，重启后需重填' : '已配置 API Key') : configured === false ? '未配置 API Key' : 'API Key 状态未提供';
    const dotClass = configured === true ? (source.credentialStorage === 'memory' ? 'is-warn' : 'is-ok') : configured === false ? 'is-warn' : 'is-muted';
    const models = Array.isArray(source.models) ? source.models : [];
    const modelCount = models.length;
    const presetId = detectPresetForSource(source);
    const preset = PRESETS.find(p => p.id === presetId);
    const visual = preset ? presetVisual(preset) : '<span class="ms-preset-glyph is-icon" aria-hidden="true">' + safeIcon('server') + '</span>';
    let limits = '<option value="">沿用全局及引擎限制</option>';
    for (let n = 1; n <= 32; n++) limits += '<option value="' + n + '"' + (concurrencyLimit === n ? ' selected' : '') + '>' + n + ' 个</option>';
    const modelPills = models.length
      ? models.map(m => '<span class="ms-model-chip">' + esc(m.name || m.id) + '</span>').join('')
      : '<span class="st-foot">暂未选择模型</span>';
    return '<article class="ms-source" data-source-card="' + esc(source.id) + '" data-expanded="' + (isExpanded ? 'true' : 'false') + '">' +
      '<div class="ms-source-head">' +
        '<button class="ms-source-toggle" type="button" data-ms="toggle-source" data-source-id="' + esc(source.id) + '" aria-expanded="' + (isExpanded ? 'true' : 'false') + '">' +
          visual +
          '<div class="ms-source-summary">' +
            '<div class="ms-source-title-row">' +
              '<span class="ms-status-dot ' + dotClass + '" aria-hidden="true"></span>' +
              '<h3>' + esc(source.name || source.id) + '</h3>' +
              '<span class="ms-badge">' + esc(KINDS[source.kind] || '未知来源类型') + '</span>' +
              '<span class="ms-badge is-subtle">' + esc(API_SHORT[source.api] || APIS[source.api] || '未知协议') + '</span>' +
              '<span class="ms-badge is-num">' + modelCount + ' 个模型</span>' +
            '</div>' +
            '<p class="ms-source-sub">' + esc(hostLabel(source.baseUrl) || source.baseUrl || '未填写地址') + ' · ' + esc(credential) + '</p>' +
          '</div>' +
          '<span class="ms-source-chevron" aria-hidden="true">' + safeIcon('chevron-down') + '</span>' +
        '</button>' +
        '<div class="ms-source-quick">' +
          '<span class="pill">已登记 · 未验证</span>' +
          '<div class="ms-source-actions">' +
            '<button class="btn btn-secondary btn-sm" type="button" data-ms="edit" data-source-id="' + esc(source.id) + '">编辑</button>' +
            '<button class="btn btn-ghost btn-sm" type="button" data-ms="remove" data-source-id="' + esc(source.id) + '">移除</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="ms-source-collapse"><div class="ms-source-collapse-inner">' +
        '<div class="ms-source-detail">' +
          '<div class="ms-source-meta-grid">' +
            '<div class="ms-meta-cell"><span class="field-label">API 基础地址</span><code>' + esc(source.baseUrl || '') + '</code></div>' +
            '<div class="ms-meta-cell"><span class="field-label">协议与执行方式</span><p>' + esc(APIS[source.api] || '未知协议') + ' · ' + esc(TOPOLOGY[source.executionTopology] || TOPOLOGY.unknown) + '</p></div>' +
            '<div class="ms-meta-cell"><span class="field-label">API Key 状态</span><p>' + esc(credential) + '</p></div>' +
            '<div class="ms-meta-cell"><label class="ms-field"><span class="field-label">此来源的并发上限</span><select class="select" data-ms-source-limit="' + esc(source.id) + '">' + limits + '</select></label></div>' +
          '</div>' +
          '<div class="ms-source-models-block"><span class="field-label">已登记模型（' + modelCount + '）</span><div class="ms-models">' + modelPills + '</div></div>' +
        '</div>' +
      '</div></div>' +
    '</article>';
  }
  /** 页头图标块：与其余设置分区一致（32px），设置页工具包未加载时不画 */
  function headTile(icon) { return MH.stKit && MH.stKit.symTile ? MH.stKit.symTile('mod-settings', icon, 32) : ''; }
  function renderPresetCards() {
    return '<div class="ms-preset-grid" role="radiogroup" aria-label="选择常用模型服务商">' + PRESETS.map(p =>
      '<button class="ms-preset-card" type="button" role="radio" aria-checked="false" data-ms="preset" data-preset="' + esc(p.id) + '">' +
        '<div class="ms-preset-top">' + presetVisual(p) + '<span class="ms-preset-check" aria-hidden="true">' + safeIcon('check') + '</span></div>' +
        '<div class="ms-preset-name">' + esc(p.label) + '</div>' +
        '<div class="ms-preset-desc">' + esc(p.desc) + '</div>' +
        '<span class="ms-preset-tag">' + esc(p.badge) + '</span>' +
      '</button>'
    ).join('') + '</div>';
  }
  function render() {
    return '<section class="model-sources-settings" data-model-sources data-g="model-sources"><header class="page-head st-head"><div class="st-head-col"><div class="st-head-main">' + headTile('layers') + '<div class="page-head-main"><div class="st-title-row"><h1 class="page-h1">模型来源</h1></div><p class="page-sub">执行引擎负责干活，模型来源负责提供模型。两项分别选择。</p></div></div></div><div class="page-actions"><button class="btn btn-primary" type="button" data-ms="new">添加来源</button></div></header>' +
      '<div class="ms-engine-note"><div><strong>原生 CLI</strong><p>使用对应 CLI 的会话、工具和权限流程；这里的登记不会修改 CLI 登录。</p></div><div><strong>Pi SDK</strong><p>使用选择的模型来源，并在所选项目目录内执行工具与审批流程。</p></div></div>' +
      '<p class="st-foot">支持接入官方 API、OpenAI 兼容接口、CPA 与 Magpie 服务。</p>' +
      '<p class="ms-error" role="alert" data-ms-error hidden></p><p class="ms-feedback" role="status" data-ms-feedback hidden></p>' +
      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title">已登记来源</h2><button class="btn btn-ghost btn-sm" type="button" data-ms="refresh">刷新</button></div><div data-ms-list aria-busy="true"><p class="st-foot">正在读取来源…</p></div></section>' +
      '<form class="ms-editor st-group" data-ms-editor hidden autocomplete="off">' +
        '<div class="st-group-head"><h2 class="st-group-title" data-ms-title>添加来源</h2><span class="mh-dirty-badge" data-ms-dirty hidden>未保存</span></div>' +
        '<div class="ms-form-card">' +
          '<div class="ms-stepper-bar" data-ms-stepper-bar aria-label="配置步骤进度">' +
            '<div class="ms-stepper-track"><span class="ms-stepper-fill" data-ms-stepper-fill></span></div>' +
            '<button class="ms-step-pill is-active" type="button" data-ms="jump-step" data-step="1"><span class="ms-step-num">1</span><span>服务商与协议</span></button>' +
            '<button class="ms-step-pill is-locked" type="button" data-ms="jump-step" data-step="2"><span class="ms-step-num">2</span><span>地址与 API Key</span></button>' +
            '<button class="ms-step-pill is-locked" type="button" data-ms="jump-step" data-step="3"><span class="ms-step-num">3</span><span>模型与高级参数</span></button>' +
          '</div>' +

          '<section class="ms-step" data-ms-step="1" data-ms-step-state="open" data-ms-step-open="true">' +
            '<button class="ms-step-head" type="button" data-ms="toggle-step" data-step="1" aria-expanded="true">' +
              '<span class="ms-step-index" data-ms-step-badge="1">1</span>' +
              '<span class="ms-step-head-text"><span class="ms-step-title">第 1 步 · 选择服务商与协议</span><span class="ms-step-summary" data-ms-step-summary="1">选择一个常用服务商预设，或自定义接口协议</span></span>' +
              '<span class="ms-step-chevron" aria-hidden="true">' + safeIcon('chevron-down') + '</span>' +
            '</button>' +
            '<div class="ms-step-collapse"><div class="ms-step-inner"><div class="ms-step-body">' +
              renderPresetCards() +
              '<div class="ms-protocol-bar" data-ms-protocol-bar>' +
                '<div class="ms-form-grid">' +
                  field('kind', '来源类型', '<select class="select" id="ms-kind">' + options(KINDS) + '</select>') +
                  field('api', '接口协议', '<select class="select" id="ms-api">' + options(APIS) + '</select>', '按服务提供的接口协议选择。') +
                '</div>' +
              '</div>' +
            '</div></div></div>' +
          '</section>' +

          '<section class="ms-step" data-ms-step="2" data-ms-step-state="locked" data-ms-step-open="false">' +
            '<button class="ms-step-head" type="button" data-ms="toggle-step" data-step="2" aria-expanded="false">' +
              '<span class="ms-step-index" data-ms-step-badge="2">' + safeIcon('lock') + '</span>' +
              '<span class="ms-step-head-text"><span class="ms-step-title">第 2 步 · 填写连接地址与 API Key</span><span class="ms-step-summary" data-ms-step-summary="2">完成第 1 步选择服务商后自动展开</span></span>' +
              '<span class="ms-step-chevron" aria-hidden="true">' + safeIcon('chevron-down') + '</span>' +
            '</button>' +
            '<div class="ms-step-collapse"><div class="ms-step-inner"><div class="ms-step-body">' +
              '<div class="ms-form-grid">' +
                field('name', '名称', '<input class="input" id="ms-name" required maxlength="120" placeholder="便于识别这个服务的名称">') +
                field('baseUrl', 'API 基础地址', '<input class="input" id="ms-baseUrl" type="url" required spellcheck="false" placeholder="https://api.example.com/v1">', '不要在地址中放置用户名、密码或密钥。') +
              '</div>' +
              '<div class="ms-key-group">' +
                field('credential', 'API Key', '<div class="ms-key-input-wrap"><input class="input" id="ms-credential" type="password" autocomplete="new-password" spellcheck="false" placeholder="输入服务商提供的 API Key"><button class="icon-btn ms-key-toggle" type="button" data-ms="toggle-key" aria-label="显示或隐藏 API Key" title="显示或隐藏 API Key">' + safeIcon('eye') + '</button></div>', '用于读取模型目录和保存登记。保存或离开页面后清空；编辑时留空保留已有 API Key。') +
                '<div class="ms-trust-note">' +
                  '<span class="ms-trust-ic" aria-hidden="true">' + safeIcon('shield-check') + '</span>' +
                  '<span>API Key 仅在本机系统钥匙串 / DPAPI 加密保存，绝不上传第三方；可随时替换或一键清除。</span>' +
                '</div>' +
                '<label class="ms-clear-credential" data-ms-clear-wrap><input type="checkbox" id="ms-clear-credential">清除已保存的 API Key</label>' +
              '</div>' +
              '<div class="ms-step2-foot" data-ms-step2-foot>' +
                '<span class="st-foot" data-ms-step2-hint>填好名称、有效地址与 API Key 后将自动展开第 3 步。</span>' +
                '<button class="btn btn-ghost btn-sm" type="button" data-ms="step2-continue" hidden>无需密钥，直接进入第 3 步 ' + safeIcon('arrow-right') + '</button>' +
              '</div>' +
            '</div></div></div>' +
          '</section>' +

          '<section class="ms-step" data-ms-step="3" data-ms-step-state="locked" data-ms-step-open="false">' +
            '<button class="ms-step-head" type="button" data-ms="toggle-step" data-step="3" aria-expanded="false">' +
              '<span class="ms-step-index" data-ms-step-badge="3">' + safeIcon('lock') + '</span>' +
              '<span class="ms-step-head-text"><span class="ms-step-title">第 3 步 · 模型列表与高级参数</span><span class="ms-step-summary" data-ms-step-summary="3">完成第 2 步连接地址与 API Key 后自动展开</span></span>' +
              '<span class="ms-step-chevron" aria-hidden="true">' + safeIcon('chevron-down') + '</span>' +
            '</button>' +
            '<div class="ms-step-collapse"><div class="ms-step-inner"><div class="ms-step-body">' +
              '<fieldset class="ms-model-fieldset"><legend class="field-label">模型</legend><p class="st-foot">获取模型目录后，勾选要使用的模型并保存；常见多模态模型会自动识别图片输入能力，也可手动开启或关闭。目录不可用时可手动填写模型 ID。</p>' +
                '<div class="ms-discover-bar">' +
                  '<button class="btn btn-secondary" type="button" data-ms="discover">' + safeIcon('refresh') + '<span>检测连接并获取模型列表</span></button>' +
                  '<button class="btn btn-ghost btn-sm" type="button" data-ms="add-model">' + safeIcon('plus') + '<span>手动添加模型</span></button>' +
                '</div>' +
                '<p class="st-foot" role="status" data-ms-discovery-note hidden></p>' +
                '<div class="ms-catalog" data-ms-catalog hidden>' +
                  '<div class="ms-catalog-head"><div><h3 class="field-label">可用模型</h3><p class="st-foot">勾选要加入使用列表的模型。</p></div><span class="ms-selection-count" data-ms-selection-count role="status" aria-live="polite"></span></div>' +
                  '<label class="ms-field" for="ms-catalog-search"><span class="sr-only">搜索模型名称或 ID</span><input class="input" id="ms-catalog-search" type="search" placeholder="搜索模型名称或 ID" autocomplete="off"></label>' +
                  '<div class="ms-catalog-actions"><button class="btn btn-ghost btn-sm" type="button" data-ms="select-visible">全选当前结果</button><button class="btn btn-ghost btn-sm" type="button" data-ms="clear-selected">清除选择</button><span class="st-foot" data-ms-catalog-count></span></div>' +
                  '<div class="ms-catalog-list" data-ms-catalog-list></div>' +
                '</div>' +
                '<div data-ms-models></div>' +
              '</fieldset>' +
              '<div class="ms-advanced" data-ms-advanced data-open="false">' +
                '<button class="ms-adv-toggle" type="button" data-ms="toggle-advanced" aria-expanded="false">' +
                  '<span class="ms-adv-title">' + safeIcon('sliders') + '<span>高级参数</span><span class="ms-adv-pill">可选 · 默认已优化</span></span>' +
                  '<span class="ms-adv-meta" data-ms-adv-summary>尚不确定</span>' +
                  '<span class="ms-adv-chevron" aria-hidden="true">' + safeIcon('chevron-down') + '</span>' +
                '</button>' +
                '<div class="ms-adv-collapse"><div class="ms-adv-inner"><div class="ms-adv-body">' +
                  field('topology', '来源的执行方式', '<select class="select" id="ms-topology">' + options(TOPOLOGY) + '</select>', '如果来源内部还会启动 CLI，选择“来源内部运行 CLI”；不清楚时保留“尚不确定”。') +
                  '<p class="st-foot ms-adv-note">并发上限可在保存后展开对应来源卡片单独调整；图片输入能力已针对常见多模态模型自动识别，可在上方模型列表中按模型覆盖。</p>' +
                '</div></div></div>' +
              '</div>' +
            '</div></div></div>' +
          '</section>' +

          '<div class="ms-form-actions">' +
            '<button class="btn btn-primary" type="submit" data-ms-save>保存登记</button>' +
            '<button class="btn btn-secondary" type="button" data-ms="cancel">取消</button>' +
            '<div class="grow"></div>' +
            '<span class="st-foot ms-ready-hint" data-ms-ready-hint></span>' +
          '</div>' +
        '</div>' +
      '</form></section>';
  }
  function modelInputFields(model) {
    if (!Array.isArray(model?.input) || !model.input.every(value => typeof value === 'string')) return {};
    if (model.input.includes('image')) return { input: ['text', 'image'] };
    if (model.input.includes('text')) return { input: ['text'] };
    return {};
  }
  function inferCatalogInput(model) {
    const explicit = modelInputFields(model);
    if (explicit.input) return explicit;
    if (VISION_MODEL_RE.test(String(model?.id || '') + ' ' + String(model?.name || ''))) return { input: ['text', 'image'] };
    return {};
  }
  function discoveryDraft(values) {
    const baseUrl = String(values.baseUrl || '').trim();
    if (!APIS[values.api]) throw new Error('请选择有效的接口协议。');
    let url; try { url = new URL(baseUrl); } catch (_) { throw new Error('请填写完整的 API 基础地址。'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('API 地址必须使用 HTTP 或 HTTPS。');
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('远程 API 地址必须使用 HTTPS；HTTP 仅用于本机回环地址。');
    if (url.username || url.password || url.search || url.hash) throw new Error('API 地址不能包含用户名、密码、查询参数或片段；API Key 请填入专用输入框。');
    const body = { baseUrl, api: values.api };
    if (values.credential) body.credential = values.credential;
    return body;
  }
  function buildDraft(values, models, id) {
    const name = String(values.name || '').trim();
    if (!name) throw new Error('请填写来源名称。');
    if (!KINDS[values.kind] || !APIS[values.api] || !TOPOLOGY[values.topology]) throw new Error('请选择有效的来源类型、协议和执行方式。');
    const { baseUrl } = discoveryDraft(values);
    const rows = models.map(m => {
      const idVal = String(m.id || '').trim();
      const nameVal = String(m.name || '').trim() || idVal;
      if (m.clearInputOverride) {
        return { id: idVal, name: nameVal, input: null };
      }
      if (m.inputOrigin === 'legacy_inferred' || m.inputOrigin === 'inferred') {
        return { id: idVal, name: nameVal };
      }
      const fields = modelInputFields(m);
      if (!fields.input) return { id: idVal, name: nameVal };
      if (m.inputOrigin === 'endpoint') return { id: idVal, name: nameVal, ...fields, inputSource: 'endpoint' };
      if (m.inputOrigin === 'explicit') return { id: idVal, name: nameVal, ...fields, inputSource: 'user' };
      if (m.inputOrigin === 'legacy_unknown') return { id: idVal, name: nameVal, ...fields };
      return { id: idVal, name: nameVal, ...fields };
    });
    if (!rows.length || rows.length > 100 || rows.some(m => !m.id)) throw new Error('请选择 1 至 100 个模型；目录不可用时可手动填写模型 ID。');
    if (new Set(rows.map(m => m.id)).size !== rows.length) throw new Error('模型 ID 不能重复。');
    const body = { name, kind: values.kind, baseUrl, api: values.api, models: rows, executionTopology: values.topology };
    if (id) body.id = id;
    if (values.clearCredential) body.credential = null;
    else if (values.credential) body.credential = values.credential;
    return body;
  }
  function errorText(err) {
    if (err?.code === 'source_save_unconfirmed') return '保存结果无法确认。请先刷新来源列表，确认是否已登记，再决定是否重试。';
    if (err?.body?.code === 'credential_reentry_required' || err?.body?.error === 'credential_reentry_required') return '更改服务器或接口协议后，需要重新填写 API Key，或明确勾选清除 API Key。';
    if (err?.status === 409) return '这个来源仍被会话引用，或配置已发生变化。请刷新后重试。';
    if (err?.status === 404 || err?.status === 501) return '当前本机服务尚不支持这个操作，请确认服务已更新。';
    if (err?.status === 400 || err?.status === 422) return '配置未被接受，请检查地址、协议、模型 ID 和 API Key 格式。';
    return '操作未完成，请确认本机服务连接正常后重试。';
  }
  function discoveryError(err) {
    const code = err?.body?.code || err?.body?.error;
    if (code === 'credential_reentry_required') return errorText(err);
    const messages = {
      model_discovery_auth_failed: '服务拒绝了目录请求，请检查 API Key 和访问权限。',
      model_discovery_timeout: '读取模型目录超时，请检查网络后重试。',
      model_discovery_too_large: '服务返回的模型目录过大，暂时无法读取；可手动填写模型 ID。',
      model_discovery_invalid_response: '服务返回的目录格式不受支持，请检查 API 地址和协议。',
      model_discovery_unavailable: '无法连接模型服务，请检查 API 地址和网络。'
    };
    if (messages[code]) return messages[code] + ' 尚未保存来源，也未执行推理。';
    if (err?.status === 401 || err?.status === 403) return '服务拒绝了目录请求，请检查 API Key 和访问权限。';
    if (err?.status === 429) return '目录请求过于频繁，请稍后重试。';
    return '未能获取模型目录，请检查 API 地址、协议、API Key 和网络。尚未保存来源，也未执行推理。';
  }
  function mount(root) {
    let alive = true, busy = false, reading = false, revision = 0, sources = [], editing = null, editorOpen = false, dirty = false, catalog = [], catalogVersion = 0;
    let activePreset = null, lastPresetAutoName = '', allowKeylessStep3 = false, step2AutoUnlocked = false, step3AutoUnlocked = false, advancedOpen = false;
    const stepOpen = { 1: true, 2: false, 3: false };
    const expandedSources = new Set();
    const selectedModels = new Map(), editorModels = new Map(), catalogSelections = new Set();
    const abort = new AbortController(), $ = s => root.querySelector(s), editor = $('[data-ms-editor]'), credential = $('#ms-credential');
    const isReduced = () => !!(MH.motion && typeof MH.motion.reduced === 'function' && MH.motion.reduced());
    function revealToggle(el, show, animate) {
      if (!el) return;
      if (animate !== false && MH.motion && typeof MH.motion.toggleSlide === 'function') MH.motion.toggleSlide(el, !show);
      else el.hidden = !show;
    }
    function setDirty(next) {
      dirty = !!next;
      const badge = $('[data-ms-dirty]');
      if (badge) badge.hidden = !dirty;
    }
    function clearInvalid() {
      ['#ms-name', '#ms-baseUrl'].forEach(sel => {
        const el = $(sel);
        if (el && typeof el.removeAttribute === 'function') el.removeAttribute('aria-invalid');
      });
    }
    function message(selector, value) { const e = $(selector); if (!e) return; e.textContent = value; e.hidden = !value; }
    function error(value) { message('[data-ms-error]', value); }
    function feedback(value) { message('[data-ms-feedback]', value); }
    function controls() {
      if (!alive) return;
      root.querySelectorAll('button, input, select').forEach(e => { e.disabled = busy; });
      if (credential) credential.disabled = busy || Boolean($('#ms-clear-credential')?.checked);
      const refreshBtn = $('[data-ms="refresh"]');
      if (refreshBtn) refreshBtn.disabled = busy || reading;
    }
    function manualModels() { return [...root.querySelectorAll('.ms-model-row')].map(row => ({ id: row.querySelector('[data-ms-model-id]').value, name: row.querySelector('[data-ms-model-name]').value, ...(row.querySelector('[data-ms-model-image]')?.checked ? {input: ['text', 'image']} : row.querySelector('[data-ms-model-image]')?.dataset?.msImageExplicit === 'true' ? {input: ['text']} : {}) })); }
    function isStep1Complete() {
      return Boolean(editing || activePreset);
    }
    function isStep2Ready() {
      const nameOk = Boolean(String($('#ms-name')?.value || '').trim());
      const urlOk = isValidBaseUrl($('#ms-baseUrl')?.value);
      if (!nameOk || !urlOk) return false;
      const hasKey = Boolean(String(credential?.value || '').trim());
      return Boolean(editing || hasKey || allowKeylessStep3);
    }
    function isStep2UrlReadyWithoutKey() {
      const nameOk = Boolean(String($('#ms-name')?.value || '').trim());
      const urlOk = isValidBaseUrl($('#ms-baseUrl')?.value);
      const hasKey = Boolean(String(credential?.value || '').trim());
      return Boolean(nameOk && urlOk && !hasKey && !editing && !allowKeylessStep3);
    }
    function syncAdvancedUi() {
      const box = $('[data-ms-advanced]');
      if (box) {
        if (box.dataset) box.dataset.open = advancedOpen ? 'true' : 'false';
        const toggle = box.querySelector?.('[data-ms="toggle-advanced"]');
        toggle?.setAttribute?.('aria-expanded', advancedOpen ? 'true' : 'false');
      }
      const advSummary = $('[data-ms-adv-summary]');
      if (advSummary) {
        const topo = $('#ms-topology')?.value || 'unknown';
        advSummary.textContent = TOPOLOGY[topo] || TOPOLOGY.unknown;
      }
    }
    function syncPresetsUi() {
      const buttons = root.querySelectorAll('[data-ms="preset"]');
      buttons.forEach(btn => {
        const selected = btn.dataset?.preset === activePreset;
        btn.classList?.toggle('is-selected', selected);
        btn.setAttribute?.('aria-checked', selected ? 'true' : 'false');
      });
    }
    function syncStepper(opts = {}) {
      const s1Done = isStep1Complete();
      const s2Unlocked = s1Done;
      const s2Done = s2Unlocked && isStep2Ready();
      const s3Unlocked = s2Done;
      const modelTotal = selectedModels.size + manualModels().filter(m => String(m.id || '').trim()).length;
      const s3Done = s3Unlocked && modelTotal > 0;

      if (!s2Unlocked) { stepOpen[2] = false; step2AutoUnlocked = false; }
      else if (opts.autoAdvance && !step2AutoUnlocked) { stepOpen[2] = true; step2AutoUnlocked = true; }

      if (!s3Unlocked) { stepOpen[3] = false; step3AutoUnlocked = false; }
      else if (opts.autoAdvance && !step3AutoUnlocked) { stepOpen[3] = true; step3AutoUnlocked = true; }

      const states = {
        1: s1Done ? 'done' : 'open',
        2: !s2Unlocked ? 'locked' : s2Done ? 'done' : 'open',
        3: !s3Unlocked ? 'locked' : s3Done ? 'done' : 'open',
      };
      const preset = PRESETS.find(p => p.id === activePreset);
      const apiLabel = API_SHORT[$('#ms-api')?.value] || APIS[$('#ms-api')?.value] || '';
      const kindLabel = KINDS[$('#ms-kind')?.value] || '';
      const nameVal = String($('#ms-name')?.value || '').trim();
      const host = hostLabel($('#ms-baseUrl')?.value);
      const hasKey = Boolean(String(credential?.value || '').trim());
      const prior = sources.find(s => s.id === editing);
      const hasSavedKey = Boolean(prior && (prior.credentialConfigured ?? prior.hasCredential) && !$('#ms-clear-credential')?.checked);
      const summaries = {
        1: s1Done ? (preset ? preset.label : kindLabel || '自定义来源') + (apiLabel ? ' · ' + apiLabel : '') : '选择一个常用服务商预设，或自定义接口协议',
        2: !s2Unlocked ? '完成第 1 步选择服务商后自动展开'
          : s2Done ? (nameVal || host) + (host ? ' · ' + host : '') + ' · ' + (hasKey ? '已填入 API Key' : hasSavedKey ? '保留已有 API Key' : '无密钥模式')
          : '填写来源名称、API 基础地址与 API Key',
        3: !s3Unlocked ? '完成第 2 步连接地址与 API Key 后自动展开'
          : modelTotal > 0 ? '已选择 ' + modelTotal + ' 个模型 · 可直接保存登记'
          : '点击获取模型目录，或手动添加至少 1 个模型 ID',
      };

      for (const n of [1, 2, 3]) {
        const sec = $('[data-ms-step="' + n + '"]');
        const unlocked = n === 1 || (n === 2 ? s2Unlocked : s3Unlocked);
        const openNow = unlocked && Boolean(stepOpen[n]);
        if (sec) {
          if (sec.dataset) {
            sec.dataset.msStepState = states[n];
            sec.dataset.msStepOpen = openNow ? 'true' : 'false';
          }
          const headBtn = sec.querySelector?.('[data-ms="toggle-step"]');
          headBtn?.setAttribute?.('aria-expanded', openNow ? 'true' : 'false');
        }
        const badge = $('[data-ms-step-badge="' + n + '"]');
        if (badge) {
          if (states[n] === 'locked') badge.innerHTML = safeIcon('lock');
          else if (states[n] === 'done') badge.innerHTML = safeIcon('check');
          else badge.textContent = String(n);
        }
        const sumEl = $('[data-ms-step-summary="' + n + '"]');
        if (sumEl) sumEl.textContent = summaries[n];
      }

      const pills = root.querySelectorAll('[data-ms="jump-step"]');
      pills.forEach(pill => {
        const n = Number(pill.dataset?.step);
        const st = states[n];
        pill.classList?.toggle('is-locked', st === 'locked');
        pill.classList?.toggle('is-done', st === 'done');
        pill.classList?.toggle('is-active', Boolean(stepOpen[n]) && st !== 'locked');
      });

      const fill = $('[data-ms-stepper-fill]');
      if (fill && fill.style) {
        fill.style.width = s3Done ? '100%' : s3Unlocked ? '72%' : s2Unlocked ? '38%' : '12%';
      }

      const continueBtn = $('[data-ms="step2-continue"]');
      if (continueBtn) continueBtn.hidden = !isStep2UrlReadyWithoutKey();
      const s2Hint = $('[data-ms-step2-hint]');
      if (s2Hint) {
        if (s2Done) s2Hint.textContent = '连接参数已就绪，下方第 3 步已展开。';
        else if (isStep2UrlReadyWithoutKey()) s2Hint.textContent = '输入 API Key 自动展开第 3 步；若为无需鉴权的本机服务，可直接跳过密钥。';
        else s2Hint.textContent = '填好名称、有效 HTTPS（或本机回环）地址与 API Key 后将自动展开第 3 步。';
      }

      const readyHint = $('[data-ms-ready-hint]');
      if (readyHint) {
        if (!s1Done) readyHint.textContent = '请先在第 1 步选择服务商';
        else if (!s2Done) readyHint.textContent = '请完成第 2 步连接地址与 API Key';
        else if (!s3Done) readyHint.textContent = '请在第 3 步获取并勾选至少 1 个模型';
        else readyHint.textContent = '已选 ' + modelTotal + ' 个模型，可保存登记';
      }

      const clearWrap = $('[data-ms-clear-wrap]');
      if (clearWrap) clearWrap.hidden = !editing;

      syncPresetsUi();
      syncAdvancedUi();
    }
    function applyPreset(presetId) {
      const preset = PRESETS.find(p => p.id === presetId);
      if (!preset) return;
      const prevPreset = activePreset;
      const endpointChanged = prevPreset !== null && prevPreset !== presetId;
      activePreset = preset.id;
      allowKeylessStep3 = false;

      const nameEl = $('#ms-name');
      const currentName = String(nameEl?.value || '').trim();
      if (preset.id !== 'custom') {
        if (!currentName || currentName === lastPresetAutoName) {
          if (nameEl) nameEl.value = preset.label;
          lastPresetAutoName = preset.label;
        }
      } else if (currentName === lastPresetAutoName) {
        if (nameEl) nameEl.value = '';
        lastPresetAutoName = '';
      }
      if ($('#ms-kind')) $('#ms-kind').value = preset.kind;
      if ($('#ms-api')) $('#ms-api').value = preset.api;
      if ($('#ms-topology')) $('#ms-topology').value = preset.topology;
      if (preset.baseUrl && $('#ms-baseUrl')) {
        $('#ms-baseUrl').value = preset.baseUrl;
      } else if (preset.id === 'custom' && endpointChanged && $('#ms-baseUrl')) {
        const cur = String($('#ms-baseUrl').value || '').trim();
        if (PRESETS.some(p => p.baseUrl && p.baseUrl === cur)) $('#ms-baseUrl').value = '';
      }

      if (endpointChanged) clearCatalog(true);
      error('');
      setDirty(true);
      // Named presets have optimal kind/api preselected: tuck Step 1 into its 1-line summary
      // and smoothly expand Step 2; for Custom, keep Step 1 open so kind/api stay immediately editable.
      stepOpen[1] = preset.id === 'custom';
      stepOpen[2] = true;
      step2AutoUnlocked = true;
      syncStepper({ autoAdvance: true });
      const focusTarget = preset.baseUrl ? credential : $('#ms-baseUrl');
      focusTarget?.focus?.({ preventScroll: true });
    }
    function availableModels() {
      const merged = new Map();
      for (const model of [...catalog, ...editorModels.values(), ...selectedModels.values()]) {
        merged.set(model.id, { ...merged.get(model.id), ...model });
      }
      return [...merged.values()];
    }
    function visibleModels() {
      const query = String($('#ms-catalog-search')?.value || '').trim().toLocaleLowerCase();
      return availableModels().filter(model => !query || (model.id + ' ' + model.name).toLocaleLowerCase().includes(query));
    }
    function paintCatalog(animate) {
      const visible = visibleModels(), known = new Set(catalog.map(model => model.id));
      revealToggle($('[data-ms-catalog]'), Boolean(availableModels().length), animate !== false && editorOpen);
      const selCount = $('[data-ms-selection-count]');
      if (selCount) selCount.textContent = '已选 ' + selectedModels.size + ' / 100';
      const catCount = $('[data-ms-catalog-count]');
      if (catCount) catCount.textContent = '显示 ' + visible.length + ' 个模型';
      const catList = $('[data-ms-catalog-list]');
      if (catList) {
        catList.innerHTML = visible.length ? visible.map(model => {
          const originControl = (model.inputOrigin === 'legacy_unknown' || model.inputOrigin === 'explicit' || model.inputOrigin === 'endpoint' || model.clearInputOverride)
            ? '<select class="ms-catalog-meta" aria-label="图片能力来源 ' + esc(model.name || model.id) + '" data-ms-catalog-origin="' + esc(model.id) + '">'
              + (model.inputOrigin === 'legacy_unknown' ? '<option value="legacy_unknown" selected>旧记录（来源未知）</option>' : '')
              + '<option value="endpoint"' + (model.inputOrigin === 'endpoint' || model.clearInputOverride ? ' selected' : '') + '>跟随端点声明</option>'
              + '<option value="explicit"' + (model.inputOrigin === 'explicit' ? ' selected' : '') + '>保留手工覆盖</option>'
              + '</select>'
            : '';
          return '<div class="ms-catalog-option' + (selectedModels.has(model.id) ? ' is-selected' : '') + '"><input type="checkbox" aria-label="选择 ' + esc(model.name || model.id) + '" data-ms-catalog-model="' + esc(model.id) + '"' + (selectedModels.has(model.id) ? ' checked' : '') + '><span class="ms-catalog-model"><span class="ms-catalog-name">' + esc(model.name || model.id) + '</span><code>' + esc(model.id) + '</code></span>' + (!known.has(model.id) ? '<span class="ms-catalog-meta">目录外模型</span>' : '') + '<label class="ms-catalog-meta"><input type="checkbox" data-ms-catalog-image="' + esc(model.id) + '"' + (model.input?.includes('image') ? ' checked' : '') + '>图片输入</label>' + originControl + '</div>';
        }).join('') : '<p class="ms-catalog-empty">没有匹配的模型，换个关键词试试。</p>';
      }
      syncStepper();
      controls();
    }
    function clearCatalog(invalidateSelected = false) {
      let removedSelection = false;
      if (invalidateSelected) {
        for (const id of catalogSelections) { removedSelection = selectedModels.delete(id) || removedSelection; editorModels.delete(id); }
        catalogSelections.clear();
      }
      catalogVersion++; catalog = [];
      if ($('#ms-catalog-search')) $('#ms-catalog-search').value = '';
      paintCatalog();
      message('[data-ms-discovery-note]', removedSelection ? '连接配置已变化，已撤销此前从目录选择的模型。请重新获取目录并选择模型。' : '');
    }
    function paintList() {
      const listEl = $('[data-ms-list]');
      if (!listEl) return;
      listEl.setAttribute('aria-busy', String(reading));
      const validIds = new Set(sources.map(s => s.id));
      for (const id of [...expandedSources]) if (!validIds.has(id)) expandedSources.delete(id);
      listEl.innerHTML = sources.length ? sources.map(s => sourceHtml(s, MH.model?.settings?.sourceConcurrencyLimits?.[s.id], expandedSources.has(s.id))).join('') : '<div class="mh-empty is-compact ms-empty"><div class="mh-empty-ic" aria-hidden="true">' + safeIcon('plug') + '</div><div class="mh-empty-title">还没有登记模型来源</div><div class="mh-empty-desc">点击右上角「添加来源」，按三步引导接入 DeepSeek、Kimi、GLM、OpenAI 或自定义接口。</div></div>';
      controls();
    }
    async function load() {
      if (!alive || reading || busy) return;
      reading = true; const rev = revision; controls();
      try {
        const result = await MH.api.get('/api/model-sources', { signal: abort.signal });
        if (!alive || rev !== revision) return;
        if (!Array.isArray(result?.sources)) throw new Error('Invalid response');
        sources = result.sources; reading = false; paintList();
      } catch (e) { if (alive && rev === revision && e.name !== 'AbortError') { error(errorText(e)); $('[data-ms-list]').innerHTML = '<p class="st-foot">未能读取来源，请点击刷新重试。</p>'; } }
      finally { reading = false; if (alive) { $('[data-ms-list]').setAttribute('aria-busy', 'false'); controls(); if (rev !== revision && !busy && !editorOpen) load(); } }
    }
    function open(source) {
      editing = source?.id || null;
      if (credential) { credential.value = ''; credential.type = 'password'; }
      catalogSelections.clear(); selectedModels.clear(); editorModels.clear();
      for (const model of source?.models || []) {
        const explicit = modelInputFields(model);
        const savedOrigin = explicit.input
          ? (model.inputSource === 'endpoint' ? 'endpoint' : model.inputSource === 'user' ? 'explicit' : 'legacy_unknown')
          : 'legacy_inferred';
        const item = {
          id: model.id,
          name: model.name || model.id,
          ...(explicit.input ? { ...explicit, inputOrigin: savedOrigin } : { ...inferCatalogInput(model), inputOrigin: 'legacy_inferred' })
        };
        selectedModels.set(model.id, item); editorModels.set(model.id, item);
      }
      activePreset = source ? detectPresetForSource(source) : null;
      lastPresetAutoName = '';
      allowKeylessStep3 = false;
      advancedOpen = false;
      if (source) {
        stepOpen[1] = false;
        stepOpen[2] = true;
        stepOpen[3] = true;
        step2AutoUnlocked = true;
        step3AutoUnlocked = true;
      } else {
        stepOpen[1] = true;
        stepOpen[2] = false;
        stepOpen[3] = false;
        step2AutoUnlocked = false;
        step3AutoUnlocked = false;
      }
      clearCatalog();
      if ($('#ms-clear-credential')) $('#ms-clear-credential').checked = false;
      ['name', 'kind', 'api', 'baseUrl'].forEach(key => { const el = $('#ms-' + key); if (el) el.value = source?.[key] || ({ kind: 'openai-compatible', api: 'openai-completions' }[key] || ''); });
      if ($('#ms-topology')) $('#ms-topology').value = source?.executionTopology || 'unknown';
      if ($('[data-ms-models]')) $('[data-ms-models]').innerHTML = '';
      if ($('[data-ms-title]')) $('[data-ms-title]').textContent = editing ? '编辑来源' : '添加来源';
      editorOpen = true;
      syncStepper();
      controls();
      revealToggle(editor, true, true);
      error(''); feedback('');
      if (source) $('#ms-name')?.focus?.({ preventScroll: true });
      else ($('[data-ms="preset"]') || $('#ms-name'))?.focus?.({ preventScroll: true });
      editor?.scrollIntoView?.({ block: 'nearest' });
    }
    function close() {
      if (credential) { credential.value = ''; credential.type = 'password'; }
      catalogSelections.clear(); selectedModels.clear(); editorModels.clear();
      activePreset = null; lastPresetAutoName = ''; allowKeylessStep3 = false; advancedOpen = false;
      stepOpen[1] = true; stepOpen[2] = false; stepOpen[3] = false;
      step2AutoUnlocked = false; step3AutoUnlocked = false;
      clearCatalog(); editing = null; editorOpen = false;
      revealToggle(editor, false, true);
      $('[data-ms="new"]')?.focus?.({ preventScroll: true });
    }
    async function discover() {
      if (busy || !alive) return;
      let body;
      try {
        body = discoveryDraft({ baseUrl: $('#ms-baseUrl').value, api: $('#ms-api').value, credential: credential.value });
        const source = sources.find(source => source.id === editing);
        if (source && !body.credential && !$('#ms-clear-credential').checked && source.baseUrl === body.baseUrl && source.api === body.api) body.sourceConnectionId = editing;
      }
      catch (err) { error(err.message); return; }
      clearCatalog(); const version = catalogVersion;
      busy = true; controls(); error(''); feedback(''); message('[data-ms-discovery-note]', '正在读取服务的模型目录…');
      try {
        const result = await MH.api.post('/api/model-sources/discover', body, { signal: abort.signal });
        if (!alive || version !== catalogVersion) return;
        if (result?.catalogOnly !== true || !Array.isArray(result.models) || result.models.length > 1000 || result.models.some(m => !m || typeof m.id !== 'string' || !m.id || typeof m.name !== 'string')) throw new Error('Invalid model catalog');
        catalog = [...new Map(result.models.map(m => {
          const explicit = modelInputFields(m);
          return [m.id, { id: m.id, name: m.name, ...(explicit.input ? { ...explicit, inputOrigin: 'endpoint' } : { ...inferCatalogInput(m), inputOrigin: 'inferred' }) }];
        })).values()];
        // Endpoint explicit declarations override name-based guesses on legacy
        // registrations, while preserving any explicit user override.
        for (const model of catalog) {
          for (const collection of [editorModels, selectedModels]) {
            const saved = collection.get(model.id);
            if (!saved || saved.inputOrigin === 'explicit' || saved.inputOrigin === 'legacy_unknown') continue;
            if (model.inputOrigin === 'endpoint') {
              const { clearInputOverride: _clear, ...rest } = saved;
              collection.set(model.id, { ...rest, input: [...model.input], inputOrigin: 'endpoint' });
            } else if (saved.inputOrigin === 'endpoint') {
              // Model was saved as following endpoint declaration, and endpoint now retracted `input`:
              // clear stale saved input and mark clearInputOverride so saving persists input:null.
              const { input: _drop, ...rest } = saved;
              collection.set(model.id, { ...rest, ...inferCatalogInput(model), inputOrigin: 'inferred', clearInputOverride: true });
            } else if (!modelInputFields(saved).input) {
              collection.set(model.id, { ...saved, ...inferCatalogInput(model), inputOrigin: saved.inputOrigin || 'inferred' });
            }
          }
        }
        stepOpen[3] = true;
        step3AutoUnlocked = true;
        paintCatalog();
        message('[data-ms-discovery-note]', catalog.length ? '已读取 ' + catalog.length + ' 个模型（仅确认目录可达，尚未执行推理），勾选后即可保存登记（最多 100 个）。' : '目录可达，但没有返回模型（尚未执行推理）；可检查服务配置或手动填写模型 ID。');
      } catch (err) { if (alive && version === catalogVersion && err.name !== 'AbortError') { message('[data-ms-discovery-note]', ''); error(discoveryError(err)); } }
      finally { delete body.credential; busy = false; controls(); }
    }
    function selectCatalogModel(id, checked) {
      if (busy || !alive) return;
      const model = availableModels().find(model => model.id === id); if (!model) return;
      if (checked) {
        if (!selectedModels.has(id) && selectedModels.size + manualModels().length >= 100) { error('最多登记 100 个模型。'); paintCatalog(); return; }
        if (!editorModels.has(id)) catalogSelections.add(id);
        editorModels.set(id, model); selectedModels.set(id, model);
      } else selectedModels.delete(id);
      error(''); setDirty(true); paintCatalog();
      [...root.querySelectorAll('[data-ms-catalog-model]')].find(input => input.dataset.msCatalogModel === id)?.focus({ preventScroll: true });
    }
    function selectVisibleModels() {
      const visible = visibleModels(), added = visible.filter(model => !selectedModels.has(model.id));
      if (selectedModels.size + added.length + manualModels().length > 100) { error('当前结果超出 100 个模型上限，请缩小搜索范围后再全选。'); return; }
      for (const model of added) { if (!editorModels.has(model.id)) catalogSelections.add(model.id); editorModels.set(model.id, model); selectedModels.set(model.id, model); }
      error(''); if (added.length) setDirty(true); paintCatalog();
    }
    async function save(e) {
      e.preventDefault(); if (busy || !alive) return;
      clearInvalid();
      let body;
      try { body = buildDraft({ ...Object.fromEntries(['name', 'kind', 'api', 'baseUrl', 'credential', 'topology'].map(k => [k, $('#ms-' + k).value])), clearCredential: $('#ms-clear-credential').checked }, [...selectedModels.values(), ...manualModels()], editing); }
      catch (err) {
        error(err.message);
        if (/名称/.test(err.message)) {
          if (isStep1Complete()) stepOpen[2] = true;
          syncStepper();
          const n = $('#ms-name'); n.setAttribute('aria-invalid', 'true'); n.focus();
        } else if (/地址|HTTPS|HTTP/.test(err.message)) {
          if (isStep1Complete()) stepOpen[2] = true;
          syncStepper();
          const u = $('#ms-baseUrl'); u.setAttribute('aria-invalid', 'true'); u.focus();
        } else if (/模型/.test(err.message)) {
          if (isStep2Ready()) stepOpen[3] = true;
          syncStepper();
        }
        return;
      }
      const prior = sources.find(source => source.id === editing); if (prior?.revision) body.expectedRevision = prior.revision;
      credential.value = ''; clearCatalog(); busy = true; revision++; controls(); error(''); feedback('');
      try {
        const saved = await MH.api.post('/api/model-sources', body, { signal: abort.signal });
        if (!alive) return;
        if (typeof saved?.source?.id !== 'string' || !saved.source.id) { const err = new Error('Unconfirmed registration'); err.code = 'source_save_unconfirmed'; throw err; }
        setDirty(false); close(); feedback('已保存登记。'); MH.emit('model-sources');
      } catch (err) { if (alive && err.name !== 'AbortError') error(errorText(err)); }
      finally { delete body.credential; busy = false; controls(); if (alive && !editorOpen) { $('[data-ms="new"]').focus({ preventScroll: true }); load(); } }
    }
    async function remove(source) {
      MH.confirm({ title: '移除「' + source.name + '」？', desc: '移除这条模型来源登记及其本机 API Key。正在被会话使用的来源可能无法移除。', ok: '移除', danger: true, onOk: async () => {
        if (!alive || busy) return;
        busy = true; revision++; controls(); error('');
        try { await MH.api.del('/api/model-sources/' + encodeURIComponent(source.id), {}, { signal: abort.signal }); if (alive) { if (editing === source.id) close(); expandedSources.delete(source.id); feedback('已移除来源登记。'); MH.emit('model-sources'); } }
        catch (err) { if (alive && err.name !== 'AbortError') error(errorText(err)); }
        finally { busy = false; controls(); if (alive) load(); }
      } });
    }
    function toggleStep(n, forceOpen) {
      if (n === 2 && !isStep1Complete()) {
        stepOpen[1] = true;
        syncStepper();
        error('请先在第 1 步选择一个服务商预设或自定义端点。');
        return;
      }
      if (n === 3 && !isStep2Ready()) {
        if (!isStep1Complete()) { stepOpen[1] = true; error('请先完成第 1 步选择服务商。'); }
        else { stepOpen[2] = true; error('请先完成第 2 步的名称、有效地址与 API Key（或点击无需密钥继续）。'); }
        syncStepper();
        return;
      }
      error('');
      stepOpen[n] = forceOpen !== undefined ? Boolean(forceOpen) : !stepOpen[n];
      syncStepper();
    }
    function click(e) {
      const button = e.target.closest('[data-ms]'); if (!button || busy) return;
      const action = button.dataset.ms;
      if (action === 'toggle-source') {
        const sid = button.dataset.sourceId;
        if (!sid) return;
        const next = !expandedSources.has(sid);
        if (next) expandedSources.add(sid); else expandedSources.delete(sid);
        const card = button.closest?.('[data-source-card]');
        if (card?.dataset) card.dataset.expanded = next ? 'true' : 'false';
        button.setAttribute?.('aria-expanded', next ? 'true' : 'false');
        return;
      }
      if (action === 'preset') { applyPreset(button.dataset.preset); return; }
      if (action === 'toggle-step') { toggleStep(Number(button.dataset.step)); return; }
      if (action === 'jump-step') { toggleStep(Number(button.dataset.step), true); return; }
      if (action === 'step2-continue') {
        if (!isStep1Complete()) { toggleStep(1, true); return; }
        if (!String($('#ms-name')?.value || '').trim() || !isValidBaseUrl($('#ms-baseUrl')?.value)) {
          error('请先填写来源名称和有效的 API 基础地址。');
          return;
        }
        allowKeylessStep3 = true;
        error('');
        stepOpen[3] = true;
        step3AutoUnlocked = true;
        syncStepper({ autoAdvance: true });
        $('[data-ms="discover"]')?.focus?.({ preventScroll: true });
        return;
      }
      if (action === 'toggle-key') {
        if (!credential) return;
        const nextText = credential.type === 'password';
        credential.type = nextText ? 'text' : 'password';
        button.classList?.toggle('is-active', nextText);
        button.setAttribute?.('aria-pressed', nextText ? 'true' : 'false');
        return;
      }
      if (action === 'toggle-advanced') {
        advancedOpen = !advancedOpen;
        syncAdvancedUi();
        return;
      }
      if (action === 'new') { setDirty(false); clearInvalid(); open(null); }
      if (action === 'cancel') {
        if (dirty && typeof MH.confirm === 'function') {
          MH.confirm({ title: '放弃未保存的来源修改？', desc: '当前表单的改动和已勾选模型尚未保存。', ok: '放弃修改', danger: true, onOk: () => { setDirty(false); clearInvalid(); close(); } });
        } else { setDirty(false); clearInvalid(); close(); }
      }
      if (action === 'refresh') { error(''); load(); }
      if (action === 'discover') return discover();
      if (action === 'select-visible') selectVisibleModels();
      if (action === 'clear-selected') { selectedModels.clear(); error(''); setDirty(true); paintCatalog(); }
      if (action === 'edit' || action === 'remove') { const item = sources.find(s => s.id === button.dataset.sourceId); if (item) { if (action === 'edit') { setDirty(false); clearInvalid(); open(item); } else remove(item); } }
      if (action === 'add-model') {
        if (selectedModels.size + root.querySelectorAll('.ms-model-row').length >= 100) { error('最多登记 100 个模型。'); return; }
        $('[data-ms-models]').insertAdjacentHTML('beforeend', modelRow());
        setDirty(true);
        syncStepper();
        const added = $('[data-ms-models]').lastElementChild;
        if (added && !isReduced() && typeof added.animate === 'function') added.animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 190, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
        added.querySelector('input').focus();
      }
      if (action === 'remove-model') {
        setDirty(true);
        const row = button.closest('.ms-model-row'), next = row.nextElementSibling || row.previousElementSibling;
        (next?.querySelector('input') || $('[data-ms="add-model"]')).focus();
        const afterRemove = () => { row.remove(); syncStepper(); };
        if (!isReduced() && row && typeof row.animate === 'function' && typeof row.getBoundingClientRect === 'function' && row.style) {
          const h = row.getBoundingClientRect().height;
          row.style.overflow = 'hidden';
          const a = row.animate([{ height: h + 'px', opacity: 1, transform: 'none' }, { height: '0px', opacity: 0, transform: 'translateY(-4px)', marginBottom: '0px' }], { duration: 165, easing: 'cubic-bezier(0.32, 0, 0.2, 1)' });
          a.onfinish = afterRemove;
          a.oncancel = afterRemove;
        } else afterRemove();
      }
    }
    const change = async e => {
      if (e.target.hasAttribute?.('data-ms-model-image')) { e.target.dataset.msImageExplicit = 'true'; return; }
      if (e.target.id === 'ms-clear-credential') { if (e.target.checked) credential.value = ''; clearCatalog(); syncStepper(); controls(); return; }
      if (e.target.id === 'ms-topology') { syncAdvancedUi(); return; }
      if (['ms-kind', 'ms-api', 'ms-baseUrl'].includes(e.target.id)) { clearCatalog(true); syncStepper({ autoAdvance: true }); return; }
      if (e.target.id === 'ms-credential') { clearCatalog(); syncStepper({ autoAdvance: true }); return; }
      if (e.target.dataset.msCatalogOrigin) {
        if (busy || !alive) return;
        const id = e.target.dataset.msCatalogOrigin, mode = e.target.value, model = availableModels().find(row => row.id === id);
        if (!model) return;
        let next;
        if (mode === 'endpoint') {
          const cat = catalog.find(row => row.id === id);
          if (cat && cat.inputOrigin === 'endpoint') {
            const { clearInputOverride: _clear, ...rest } = model;
            next = { ...rest, input: [...cat.input], inputOrigin: 'endpoint' };
          } else {
            const { input: _drop, ...rest } = model;
            next = { ...rest, ...inferCatalogInput(cat || model), inputOrigin: 'inferred', clearInputOverride: true };
          }
        } else if (mode === 'explicit') {
          const { clearInputOverride: _clear, ...rest } = model;
          next = { ...rest, input: model.input?.includes('image') ? ['text', 'image'] : ['text'], inputOrigin: 'explicit' };
        } else {
          return;
        }
        editorModels.set(id, next); if (selectedModels.has(id)) selectedModels.set(id, next);
        paintCatalog();
        return;
      }
      if (e.target.dataset.msCatalogImage) {
        if (busy || !alive) return;
        const id = e.target.dataset.msCatalogImage, model = availableModels().find(row => row.id === id);
        if (!model) return;
        const { clearInputOverride: _clear, ...rest } = model;
        const next = {...rest, input: e.target.checked ? ['text', 'image'] : ['text'], inputOrigin: 'explicit'};
        editorModels.set(id, next); if (selectedModels.has(id)) selectedModels.set(id, next);
        paintCatalog();
        return;
      }
      if (e.target.dataset.msCatalogModel) { selectCatalogModel(e.target.dataset.msCatalogModel, e.target.checked); return; }
      const id = e.target.dataset.msSourceLimit, raw = e.target.value, n = Number(raw);
      if (!id || busy || (raw !== '' && (!Number.isInteger(n) || n < 1 || n > 32))) return;
      const limits = { ...(MH.model.settings.sourceConcurrencyLimits || {}) };
      if (raw === '') delete limits[id]; else limits[id] = n;
      busy = true; controls(); error('');
      try { await MH.model.patchSettings({ sourceConcurrencyLimits: limits }); if (alive) feedback('来源并发上限已保存，运行中的任务不会被中止。'); }
      catch (err) { if (alive) error(errorText(err)); }
      finally { busy = false; if (alive) { paintList(); [...root.querySelectorAll('[data-ms-source-limit]')].find(el => el.dataset.msSourceLimit === id)?.focus({ preventScroll: true }); } }
    };
    const input = e => {
      if (e.target.id === 'ms-catalog-search') { paintCatalog(); return; }
      if (editorOpen) {
        setDirty(true);
        if (typeof e.target.removeAttribute === 'function') e.target.removeAttribute('aria-invalid');
        if ($('[data-ms-error]') && $('[data-ms-error]').textContent) error('');
      }
      if (e.target.id === 'ms-credential') { clearCatalog(); syncStepper({ autoAdvance: true }); return; }
      if (['ms-kind', 'ms-api', 'ms-baseUrl'].includes(e.target.id)) { clearCatalog(true); syncStepper({ autoAdvance: true }); return; }
      if (e.target.id === 'ms-name' || e.target.hasAttribute?.('data-ms-model-id')) syncStepper({ autoAdvance: true });
    };
    const keydown = e => {
      if (!editorOpen || busy || e.isComposing) return;
      if (e.key === 'Escape') {
        if (e.target && e.target.id === 'ms-catalog-search' && e.target.value) {
          e.preventDefault(); e.target.value = ''; paintCatalog(); return;
        }
        e.preventDefault();
        if (dirty && typeof MH.confirm === 'function') {
          MH.confirm({ title: '放弃未保存的来源修改？', desc: '当前表单的改动和已勾选模型尚未保存。', ok: '放弃修改', danger: true, onOk: () => { setDirty(false); clearInvalid(); close(); } });
        } else { setDirty(false); clearInvalid(); close(); }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save(e);
      }
    };
    root.addEventListener('click', click); root.addEventListener('change', change); root.addEventListener('input', input); root.addEventListener('keydown', keydown); editor.addEventListener('submit', save); load();
    return () => { alive = false; revision++; catalogVersion++; catalog = []; catalogSelections.clear(); selectedModels.clear(); editorModels.clear(); expandedSources.clear(); if (credential) credential.value = ''; abort.abort(); root.removeEventListener('click', click); root.removeEventListener('change', change); root.removeEventListener('input', input); root.removeEventListener('keydown', keydown); editor.removeEventListener('submit', save); sources = []; };
  }
  MH.modelSourcesSettings = { render, mount };
})();
