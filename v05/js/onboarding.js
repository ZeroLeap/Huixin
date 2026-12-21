/* 彗心 v05 · 四步渐进式首次使用引导向导
   Step 1: 欢迎 & 本机隐私与凭证保护承诺
   Step 2: 自动识别本机已有 AI 会员凭证（可勾选/取消/忽略，支持展开直达第三方 API 模型来源）
   Step 3: 同步本机已有客户端历史对话（真实接入 M.loadNativeSessions / nativeSessions）
   Step 4: 选择首个工作项目 & 30 秒上手要点（持久化 mh.onboarding.v1.done，随时可在设置重开） */
(function () {
  const MH = window.MH || (window.MH = {});
  const STORAGE_KEY = 'mh.onboarding.v1.done';
  const STEP_META = [
    { id: 1, label: '欢迎与隐私' },
    { id: 2, label: '本机 AI 凭证' },
    { id: 3, label: '历史对话同步' },
    { id: 4, label: '项目与上手' },
  ];

  // 核心主流 AI 生态展示顺序（覆盖 Gemini/Antigravity、GPT/Codex、Claude、Grok、Kimi、Gemini CLI）
  const FEATURED_ENGINES = [
    { id: 'antigravity', title: 'Antigravity (Gemini)', ecosystem: 'Google Antigravity · Gemini 会员' },
    { id: 'codex', title: 'Codex (GPT)', ecosystem: 'OpenAI · ChatGPT Plus / Pro' },
    { id: 'claude', title: 'Claude Code', ecosystem: 'Anthropic · Claude Pro / Max' },
    { id: 'grok', title: 'Grok', ecosystem: 'xAI · Grok / SuperGrok' },
    { id: 'kimi', title: 'Kimi', ecosystem: 'Moonshot · Kimi Code' },
    { id: 'gemini', title: 'Gemini CLI', ecosystem: 'Google · Gemini CLI' },
  ];

  const HISTORY_CLIENTS = [
    { id: 'codex', label: 'Codex' },
    { id: 'claude', label: 'Claude Code' },
    { id: 'antigravity', label: 'Antigravity' },
    { id: 'cursor', label: 'Cursor' },
    { id: 'gemini', label: 'Gemini CLI' },
  ];

  const enc = encodeURIComponent;
  let activeRoot = null;
  let activeCleanup = null;

  function esc(s) {
    if (typeof MH.esc === 'function') return MH.esc(s);
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function icon(name, cls) {
    return typeof MH.icon === 'function' ? MH.icon(name, cls) : '';
  }

  function tile(id, size, extra) {
    return typeof MH.tile === 'function' ? MH.tile(id, size || 28, extra || '') : '';
  }

  function brandMark(size) {
    return typeof MH.brandMark === 'function' ? MH.brandMark(size || 20) : '';
  }

  function model() {
    return MH.model || {};
  }

  function isDone() {
    try { return localStorage.getItem(STORAGE_KEY) === '1'; }
    catch (_) { return false; }
  }

  function markDone() {
    try { localStorage.setItem(STORAGE_KEY, '1'); } catch (_) {}
  }

  function isHomeHash() {
    const h = typeof location !== 'undefined' && typeof location.hash === 'string' ? location.hash.trim() : '';
    return !h || h === '#' || h === '#/' || h === '#/home';
  }

  function isGenuineFirstRun() {
    const M = model();
    if (MH.embed) return false;
    if (isDone()) return false;
    if (!isHomeHash()) return false;
    const liveSessions = (M.sessions || []).filter((s) => s && !s.deletedAt && !s.trashedAt && !s.purgedAt);
    if (liveSessions.length > 0) return false;
    const liveProjects = (M.projects || []).filter((p) => p && !p.archived && !p.trashedAt && !p.purgedAt);
    if (liveProjects.length > 0) return false;
    if (MH.spaces && typeof MH.spaces.list === 'function' && MH.spaces.list().length > 0) return false;
    if (Array.isArray(M.modelSources) && M.modelSources.length > 0) return false;
    return true;
  }

  function authStatusKind(conn, harness) {
    const found = (harness && harness.found === true) || (conn && conn.found === true);
    const notFound = (harness && harness.found === false) || (conn && conn.found === false);
    const auth = (harness && harness.auth) || (conn && conn.auth) || null;
    const st = String((auth && auth.status) || '').toLowerCase();
    if (!found && notFound) return 'missing';
    if (!found) return 'missing';
    if (/needs_login|logged_out|unauth|revoked|expired/.test(st)) return 'login';
    return 'ready';
  }

  function buildEngineCatalog() {
    const M = model();
    const conns = Array.isArray(M.connections) ? M.connections : [];
    const harnesses = Array.isArray(M.harnesses) ? M.harnesses : [];
    const byConn = new Map(conns.filter((c) => c && c.id).map((c) => [c.id, c]));
    const byHarness = new Map(harnesses.filter((h) => h && h.id).map((h) => [h.id, h]));

    return FEATURED_ENGINES.map((spec) => {
      const conn = byConn.get(spec.id) || null;
      const harness = byHarness.get(spec.id) || null;
      const status = authStatusKind(conn, harness);
      const auth = (harness && harness.auth) || (conn && conn.auth) || null;
      const enabledInServer = conn ? conn.enabled !== false : (harness ? harness.enabled !== false : status === 'ready');
      const credDetail = auth && (auth.email || auth.summary || auth.source)
        ? String(auth.email || auth.summary || auth.source).slice(0, 64)
        : (conn && conn.versionText) ? String(conn.versionText).slice(0, 48) : '';
      return {
        id: spec.id,
        title: spec.title,
        ecosystem: spec.ecosystem,
        status, // 'ready' | 'login' | 'missing'
        knownOnServer: Boolean(conn || harness),
        enabledInServer,
        credDetail,
      };
    });
  }

  function projectNameOf(p) {
    if (!p) return '';
    if (p.label) return String(p.label);
    const raw = String(p.path || p.project || p).replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = raw.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : raw;
  }

  function summarizeNativeHistory() {
    const M = model();
    const items = Array.isArray(M.nativeSessions) ? M.nativeSessions : [];
    const groups = Array.isArray(M.nativeSessionGroups) ? M.nativeSessionGroups : [];
    const statuses = Array.isArray(M.nativeSessionStatuses) ? M.nativeSessionStatuses : [];

    const countByEngine = Object.create(null);
    items.forEach((row) => {
      if (!row || !row.engine) return;
      const key = String(row.engine).toLowerCase();
      countByEngine[key] = (countByEngine[key] || 0) + 1;
    });
    statuses.forEach((st) => {
      if (!st || !st.engine) return;
      const key = String(st.engine).toLowerCase();
      if (Number.isFinite(st.count) && st.count > (countByEngine[key] || 0)) {
        countByEngine[key] = st.count;
      }
    });

    const totalFromGroups = groups.reduce((acc, g) => acc + (Number.isFinite(g && g.count) ? g.count : 0), 0);
    const totalCount = Math.max(items.length, totalFromGroups);
    const folderCount = groups.filter((g) => g && g.project).length;

    const clientPills = HISTORY_CLIENTS.map((c) => {
      const st = statuses.find((x) => x && String(x.engine || '').toLowerCase() === c.id) || null;
      const count = countByEngine[c.id] || 0;
      return {
        id: c.id,
        label: c.label,
        count,
        status: st ? String(st.status || '') : '',
      };
    });

    const recent = items
      .slice()
      .sort((a, b) => String((b && b.updatedAt) || '').localeCompare(String((a && a.updatedAt) || '')))
      .slice(0, 3)
      .map((row) => ({
        id: row.id || '',
        engine: row.engine || 'codex',
        title: String(row.title || '未命名历史对话').trim() || '未命名历史对话',
        folder: row.project ? projectNameOf(row.project) : '本机会话',
      }));

    return {
      totalCount,
      folderCount,
      clientPills,
      recent,
      loading: Boolean(M.nativeSessionsLoading),
      error: Boolean(M.nativeSessionsError),
    };
  }

  function openOnboarding(options) {
    const opts = options || {};
    if (activeRoot && activeRoot.isConnected) {
      return activeRoot;
    }

    const M = model();
    const state = {
      step: Math.max(1, Math.min(4, Number(opts.step) || 1)),
      dir: 'none', // 'next' | 'prev' | 'none' | 'static'
      animateEnter: true,
      scanningEngines: false,
      thirdPartyOpen: false,
      scanningHistory: false,
      historySyncEnabled: MH.state && MH.state.showNativeHistoryInSidebar !== false,
      pickingProject: false,
      saving: false,
      selectedEngines: new Set(),
      ignoredEngines: new Set(),
      enginesInitialized: false,
      selectedProjectPath: (M.settings && M.settings.defaultProject) || '',
      engineSyncDone: false,
    };

    function seedEngineSelection() {
      const catalog = buildEngineCatalog();
      if (!state.enginesInitialized) {
        catalog.forEach((item) => {
          if (item.status === 'ready' && item.enabledInServer !== false) {
            state.selectedEngines.add(item.id);
          }
        });
        state.enginesInitialized = true;
      }
      return catalog;
    }

    const backdrop = document.createElement('div');
    backdrop.id = 'mh-onboarding';
    backdrop.className = 'ob-backdrop';
    backdrop.setAttribute('data-onboarding', 'true');
    backdrop.innerHTML =
      '<div class="ob-dialog" role="dialog" aria-modal="true" aria-labelledby="ob-title">' +
        '<header class="ob-head" data-ob-head></header>' +
        '<div class="ob-body" data-ob-body></div>' +
        '<footer class="ob-foot" data-ob-foot></footer>' +
      '</div>';

    const headEl = backdrop.querySelector('[data-ob-head]');
    const bodyEl = backdrop.querySelector('[data-ob-body]');
    const footEl = backdrop.querySelector('[data-ob-foot]');

    function renderHead() {
      const pct = Math.round((state.step / STEP_META.length) * 100);
      headEl.innerHTML =
        '<div class="ob-head-top">' +
          '<div class="ob-brand">' +
            '<span class="ob-brand-mark">' + brandMark(18) + '</span>' +
            '<div class="ob-brand-text">' +
              '<span class="ob-brand-name">彗心 · 首次使用引导</span>' +
              '<span class="ob-step-counter">步骤 ' + state.step + ' / ' + STEP_META.length + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="ob-head-actions">' +
            '<button class="ob-skip-btn" type="button" data-ob-action="skip">跳过引导</button>' +
            '<button class="ob-close-btn" type="button" data-ob-action="skip" aria-label="关闭引导">' + icon('x', 'ic-sm') + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="ob-stepper">' +
          '<div class="ob-progress-track" aria-hidden="true"><div class="ob-progress-fill" style="width:' + pct + '%"></div></div>' +
          '<nav class="ob-steps-nav" aria-label="引导步骤">' +
            STEP_META.map((s) => {
              const isAct = s.id === state.step;
              const isPast = s.id < state.step;
              return '<button type="button" class="ob-step-tab' + (isAct ? ' is-active' : '') + (isPast ? ' is-done' : '') + '" data-ob-step="' + s.id + '"' + (isAct ? ' aria-current="step"' : '') + '>' +
                '<span class="ob-step-num">' + (isPast ? icon('check') : s.id) + '</span>' +
                '<span class="ob-step-label">' + esc(s.label) + '</span>' +
              '</button>';
            }).join('') +
          '</nav>' +
        '</div>';
    }

    function renderStep1() {
      const stg = (i) => (state.animateEnter ? ' ob-stagger" style="--i:' + i + '"' : '"');
      return (
        '<div class="ob-pane is-dir-' + state.dir + '" data-ob-pane="1">' +
          '<section class="ob-hero' + stg(0) + '>' +
            '<div class="ob-hero-plinth" aria-hidden="true">' + brandMark(32) + '</div>' +
            '<div class="ob-hero-copy">' +
              '<div class="ob-hero-kicker">' + icon('shield-check', 'ic-xs') + '<span>本地多智能体协同 · 零中转上传</span></div>' +
              '<h1 class="ob-hero-title" id="ob-title">欢迎来到彗心</h1>' +
              '<p class="ob-hero-desc">把你电脑上已有的 AI 工具、代码仓库与历史对话汇入同一个高精工本地工作台——无需重复折腾账号，更不把任何代码或凭证上传给第三方。</p>' +
            '</div>' +
          '</section>' +
          '<section class="ob-pillars">' +
            '<article class="ob-pillar' + stg(1) + '>' +
              '<div class="ob-pillar-ic">' + icon('bot') + '</div>' +
              '<div class="ob-pillar-title">多智能体同台协作</div>' +
              '<div class="ob-pillar-desc">直接复用 Codex、Claude、Antigravity、Grok、Kimi 与第三方 API，按任务自由切换或组队执行。</div>' +
            '</article>' +
            '<article class="ob-pillar' + stg(2) + '>' +
              '<div class="ob-pillar-ic">' + icon('history') + '</div>' +
              '<div class="ob-pillar-title">历史对话无缝衔接</div>' +
              '<div class="ob-pillar-desc">自动索引本机原有客户端对话，打开就能顺着上下文继续聊，不用从零复述背景。</div>' +
            '</article>' +
            '<article class="ob-pillar' + stg(3) + '>' +
              '<div class="ob-pillar-ic">' + icon('link') + '</div>' +
              '<div class="ob-pillar-title">跨会话与团队协作</div>' +
              '<div class="ob-pillar-desc">复制会话 ID 或输入 @ref:，让不同会话互相按需查阅结论，告别彼此孤立的对话窗口。</div>' +
            '</article>' +
          '</section>' +
          '<section class="ob-privacy-card' + stg(4) + ' aria-label="本机隐私与凭证保护说明">' +
            '<div class="ob-privacy-head">' +
              '<span class="ob-privacy-badge">' + icon('shield-check') + '</span>' +
              '<div class="ob-privacy-title">本机隐私与凭证保护说明</div>' +
            '</div>' +
            '<ul class="ob-privacy-list">' +
              '<li class="ob-privacy-item">' + icon('lock') + '<span><strong>仅本机读取与系统加密：</strong>你电脑上已有的 AI 会员凭证、API Key、代码与对话记录仅保存在本机（由系统钥匙串 / DPAPI 保护），绝不上传到任何彗心服务器。</span></li>' +
              '<li class="ob-privacy-item">' + icon('sliders') + '<span><strong>完全由你掌控：</strong>下一步扫描到的每个工具都支持自由勾选启用、取消勾选、一键忽略或随时删除，绝不强制绑定。</span></li>' +
              '<li class="ob-privacy-item">' + icon('check-circle') + '<span><strong>直连所选服务商：</strong>对话请求仅由本机直接发往你启用的官方 CLI 或自定义模型端点，全程无中间服务器中转。</span></li>' +
            '</ul>' +
          '</section>' +
        '</div>'
      );
    }

    function renderStep2() {
      const catalog = seedEngineSelection();
      const readyCount = catalog.filter((x) => x.status === 'ready').length;
      const checkedCount = catalog.filter((x) => state.selectedEngines.has(x.id) && !state.ignoredEngines.has(x.id)).length;
      const modelSources = Array.isArray(M.modelSources) ? M.modelSources : [];
      const enabledSources = modelSources.filter((s) => s && s.enabled !== false);
      const stg = (i) => (state.animateEnter ? ' ob-stagger" style="--i:' + i + '"' : '"');

      return (
        '<div class="ob-pane is-dir-' + state.dir + '" data-ob-pane="2">' +
          '<div class="ob-section-head' + stg(0) + '>' +
            '<div>' +
              '<h1 class="ob-title" id="ob-title">识别本机已有 AI 工具与会员凭证</h1>' +
              '<p class="ob-sub">已自动检测本机已登录的 CLI 凭证（仅本地只读核验）。你可以自由勾选启用、取消勾选或忽略任意工具。</p>' +
            '</div>' +
            '<button type="button" class="btn btn-secondary btn-sm' + (state.scanningEngines ? ' ob-btn-busy' : '') + '" data-ob-action="rescan-engines"' + (state.scanningEngines ? ' disabled' : '') + '>' +
              icon('refresh', 'ic-sm') + (state.scanningEngines ? '正在扫描…' : '重新扫描') +
            '</button>' +
          '</div>' +
          '<div class="ob-toolbar' + stg(1) + '>' +
            '<div class="ob-summary-pill" data-ob-engine-summary>' +
              '<span class="ob-summary-dot' + (state.scanningEngines ? ' is-scanning' : '') + '"></span>' +
              '<span>已检测到 ' + readyCount + ' 个本机可用 · 已勾选 ' + checkedCount + ' 个</span>' +
            '</div>' +
            '<div class="ob-toolbar-actions">' +
              '<button type="button" class="ob-text-btn" data-ob-action="select-detected">全选已检测</button>' +
              '<button type="button" class="ob-text-btn" data-ob-action="clear-engines">全部取消</button>' +
            '</div>' +
          '</div>' +
          '<div class="ob-scan-bar' + (state.scanningEngines ? ' is-active' : '') + '" aria-hidden="true"><div class="ob-scan-bar-sweep"></div></div>' +
          '<div class="ob-engine-grid" role="group" aria-label="本机 AI 工具列表">' +
            catalog.map((item, idx) => {
              const ignored = state.ignoredEngines.has(item.id);
              const checked = !ignored && state.selectedEngines.has(item.id);
              const badgeCls = ignored ? 'is-ignored' : (item.status === 'ready' ? 'is-ready' : item.status === 'login' ? 'is-login' : 'is-missing');
              const badgeText = ignored
                ? '已忽略'
                : item.status === 'ready'
                  ? '已检测到本机登录 · 仅本地读取'
                  : item.status === 'login'
                    ? '已安装 · 待本机登录'
                    : '未检测到本机安装';
              return (
                '<div class="ob-engine-card' + (checked ? ' is-checked' : '') + (ignored ? ' is-ignored' : '') + stg(Math.min(idx + 1, 6)) + ' role="checkbox" tabindex="0" aria-checked="' + checked + '" data-ob-engine="' + esc(item.id) + '" data-ob-status="' + esc(item.status) + '">' +
                  '<div class="ob-engine-head">' +
                    '<div class="ob-engine-identity">' +
                      '<span class="ob-engine-icon">' + tile(item.id, 22, item.status === 'missing' || ignored ? 'is-offline' : '') + '</span>' +
                      '<div class="ob-engine-copy">' +
                        '<div class="ob-engine-name">' + esc(item.title) + '</div>' +
                        '<div class="ob-engine-sub">' + esc(item.ecosystem) + '</div>' +
                      '</div>' +
                    '</div>' +
                    '<span class="ob-check" aria-hidden="true">' + icon('check') + '</span>' +
                  '</div>' +
                  '<div class="ob-engine-foot">' +
                    '<div class="ob-engine-meta-left">' +
                      '<span class="ob-badge ' + badgeCls + '"><span class="ob-badge-dot"></span><span>' + esc(badgeText) + '</span></span>' +
                      (item.credDetail && !ignored ? '<span class="ob-cred-meta" title="' + esc(item.credDetail) + '">' + esc(item.credDetail) + '</span>' : '') +
                    '</div>' +
                    '<button type="button" class="ob-ignore-btn" data-ob-ignore="' + esc(item.id) + '">' + (ignored ? '恢复' : '忽略') + '</button>' +
                  '</div>' +
                '</div>'
              );
            }).join('') +
          '</div>' +
          '<section class="ob-accordion' + (state.thirdPartyOpen ? ' is-open' : '') + stg(5) + ' data-ob-third-party>' +
            '<button type="button" class="ob-acc-trigger" data-ob-action="toggle-third-party" aria-expanded="' + state.thirdPartyOpen + '">' +
              '<span class="ob-acc-left">' +
                '<span class="ob-acc-ic">' + icon('layers') + '</span>' +
                '<span>' +
                  '<div class="ob-acc-title">改用第三方 API（DeepSeek / Kimi / GLM / OpenAI 兼容）</div>' +
                  '<div class="ob-acc-sub">' + (enabledSources.length ? '已配置 ' + enabledSources.length + ' 个第三方模型来源（通过内嵌 Pi 引擎直连）' : '没有海外会员也没关系，可按步骤填入 API Key 直连国内或第三方模型') + '</div>' +
                '</span>' +
              '</span>' +
              '<span class="ob-acc-chev">' + icon('chevron-down', 'ic-sm') + '</span>' +
            '</button>' +
            '<div class="ob-acc-body-wrap">' +
              '<div class="ob-acc-body-inner">' +
                '<div class="ob-acc-content">' +
                  '<div>' +
                    '<div class="ob-acc-desc">第三方 API Key 仅通过本机操作系统钥匙串 / Windows DPAPI 加密保存，绝不上传第三方，随时可替换或一键删除。</div>' +
                    '<div class="ob-provider-chips">' +
                      '<span class="ob-chip">DeepSeek</span>' +
                      '<span class="ob-chip">Kimi (Moonshot)</span>' +
                      '<span class="ob-chip">智谱 GLM</span>' +
                      '<span class="ob-chip">OpenRouter</span>' +
                      '<span class="ob-chip">OpenAI / Anthropic 兼容</span>' +
                    '</div>' +
                  '</div>' +
                  '<button type="button" class="btn btn-secondary btn-sm" data-ob-action="open-model-sources" style="flex-shrink:0">' +
                    '前往模型来源' + icon('arrow-right', 'ic-sm') +
                  '</button>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</section>' +
        '</div>'
      );
    }

    function renderStep3() {
      const h = summarizeNativeHistory();
      const scanning = state.scanningHistory || h.loading;
      const stg = (i) => (state.animateEnter ? ' ob-stagger" style="--i:' + i + '"' : '"');
      return (
        '<div class="ob-pane is-dir-' + state.dir + '" data-ob-pane="3">' +
          '<div class="ob-section-head' + stg(0) + '>' +
            '<div>' +
              '<h1 class="ob-title" id="ob-title">同步已有历史对话，无缝衔接不重头开始</h1>' +
              '<p class="ob-sub">彗心会以只读方式索引你电脑上其他客户端的历史会话，点击即可原样继续聊，或分叉开启新思路。</p>' +
            '</div>' +
            '<button type="button" class="btn btn-secondary btn-sm' + (scanning ? ' ob-btn-busy' : '') + '" data-ob-action="rescan-history"' + (scanning ? ' disabled' : '') + '>' +
              icon('refresh', 'ic-sm') + (scanning ? '正在扫描…' : '重新扫描本机历史') +
            '</button>' +
          '</div>' +
          '<div class="ob-flow' + stg(1) + ' aria-label="本机历史同步流程">' +
            '<div class="ob-flow-node">' +
              '<div class="ob-flow-node-head">' + icon('terminal') + '<span>原客户端历史对话</span></div>' +
              '<div class="ob-flow-node-desc">Codex · Claude · Antigravity · Cursor · Gemini</div>' +
            '</div>' +
            '<div class="ob-flow-link" aria-hidden="true"><div class="ob-flow-pulse"></div></div>' +
            '<div class="ob-flow-node">' +
              '<div class="ob-flow-node-head">' + icon('database') + '<span>本机只读索引</span></div>' +
              '<div class="ob-flow-node-desc">仅本地读取，不修改或上传原始文件</div>' +
            '</div>' +
            '<div class="ob-flow-link" aria-hidden="true"><div class="ob-flow-pulse"></div></div>' +
            '<div class="ob-flow-node">' +
              '<div class="ob-flow-node-head">' + icon('handoff') + '<span>继续聊 / 跨会话协作</span></div>' +
              '<div class="ob-flow-node-desc">一键续写，或复制会话 ID 供其他 AI 引用</div>' +
            '</div>' +
          '</div>' +
          '<section class="ob-history-panel' + stg(2) + '>' +
            '<div class="ob-history-top">' +
              '<div class="ob-history-stats" data-ob-history-stats>' +
                icon('history') +
                '<span>' + (scanning
                  ? '正在读取本机已有客户端对话目录…'
                  : h.totalCount > 0
                    ? '已识别 ' + h.totalCount + ' 条本机历史对话' + (h.folderCount ? ' · 分布在 ' + h.folderCount + ' 个项目文件夹' : '')
                    : '暂未发现已有客户端历史记录') + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="ob-source-pills">' +
              h.clientPills.map((cp) =>
                '<span class="ob-source-pill' + (cp.count > 0 ? ' has-items' : '') + '">' +
                  tile(cp.id, 18, cp.count > 0 ? '' : 'is-offline') +
                  '<span>' + esc(cp.label) + '</span>' +
                  '<span class="ob-source-count">' + (cp.count > 0 ? cp.count + ' 条' : '0') + '</span>' +
                '</span>'
              ).join('') +
            '</div>' +
            (h.recent.length
              ? '<div class="ob-history-preview">' +
                  h.recent.map((row) =>
                    '<div class="ob-history-row">' +
                      tile(row.engine, 22) +
                      '<div class="ob-history-row-main">' +
                        '<div class="ob-history-row-title">' + esc(row.title) + '</div>' +
                        '<div class="ob-history-row-meta">' + esc(row.folder) + ' · 原生对话可直接续写或分叉</div>' +
                      '</div>' +
                    '</div>'
                  ).join('') +
                '</div>'
              : '<div class="ob-history-empty">' + (h.error
                  ? '本机历史目录读取未完成，你可以点击右上角「重新扫描本机历史」重试，不影响直接开始使用。'
                  : '当前电脑还没有历史会话也没关系——以后你在 Codex、Claude Code、Antigravity 或 Cursor 里新开的对话，都会自动按项目归类到左侧栏。') + '</div>') +
          '</section>' +
          '<div class="ob-toggle-row' + stg(3) + '>' +
            '<div>' +
              '<div class="ob-toggle-title">在左侧边栏显示并同步本机历史对话</div>' +
              '<div class="ob-toggle-desc">开启后会在对应项目文件夹下展示原有客户端对话，随时点击继续或分叉为新会话。</div>' +
            '</div>' +
            '<button type="button" class="ob-switch" role="switch" aria-checked="' + state.historySyncEnabled + '" aria-label="在左侧边栏显示并同步本机历史对话" data-ob-action="toggle-history-sync">' +
              '<span class="ob-switch-knob"></span>' +
            '</button>' +
          '</div>' +
        '</div>'
      );
    }

    function renderStep4() {
      const existingProjects = (M.projects || []).filter((p) => p && !p.archived && !p.trashedAt && !p.purgedAt);
      const nativeFolders = (M.nativeSessionGroups || [])
        .filter((g) => g && g.project && !existingProjects.some((p) => String(p.path || '').toLowerCase() === String(g.project || '').toLowerCase()))
        .slice(0, 4)
        .map((g) => ({ path: g.project, label: g.title || projectNameOf(g.project), fromNative: true, count: g.count || 0 }));
      const choices = existingProjects.map((p) => ({ path: p.path, label: p.label || projectNameOf(p.path), fromNative: false })).concat(nativeFolders).slice(0, 6);
      const stg = (i) => (state.animateEnter ? ' ob-stagger" style="--i:' + i + '"' : '"');

      return (
        '<div class="ob-pane is-dir-' + state.dir + '" data-ob-pane="4">' +
          '<div class="ob-section-head' + stg(0) + '>' +
            '<div>' +
              '<h1 class="ob-title" id="ob-title">选择首个工作项目与 30 秒上手要点</h1>' +
              '<p class="ob-sub">指定一个常用代码目录作为默认工作区（也可以先跳过，彗心会自动准备默认文件夹）。</p>' +
            '</div>' +
          '</div>' +
          '<section class="ob-project-box' + stg(1) + '>' +
            '<div class="ob-project-head">' +
              '<div class="ob-project-head-title">' + icon('folder') + '<span>首个工作项目文件夹</span></div>' +
              '<button type="button" class="btn btn-secondary btn-sm" data-ob-action="pick-project"' + (state.pickingProject ? ' disabled' : '') + '>' +
                icon('folder-plus', 'ic-sm') + (state.pickingProject ? '正在打开文件夹选择器…' : '选择本地文件夹…') +
              '</button>' +
            '</div>' +
            '<div class="ob-project-list">' +
              choices.map((p) => {
                const selected = state.selectedProjectPath && state.selectedProjectPath === p.path;
                return (
                  '<button type="button" class="ob-project-item' + (selected ? ' is-selected' : '') + '" data-ob-project="' + esc(p.path) + '" data-ob-native="' + (p.fromNative ? '1' : '0') + '">' +
                    '<span class="ob-project-item-ic">' + icon(selected ? 'folder-open' : 'folder') + '</span>' +
                    '<span class="ob-project-item-copy">' +
                      '<div class="ob-project-item-name">' + esc(p.label) + (p.fromNative && p.count ? '（' + p.count + ' 条历史）' : '') + '</div>' +
                      '<div class="ob-project-item-path" title="' + esc(p.path) + '">' + esc(p.path) + '</div>' +
                    '</span>' +
                    (selected ? '<span class="ob-project-check">' + icon('check-circle') + '</span>' : '') +
                  '</button>'
                );
              }).join('') +
              '<button type="button" class="ob-project-item' + (!state.selectedProjectPath ? ' is-selected' : '') + '" data-ob-project="">' +
                '<span class="ob-project-item-ic">' + icon('layers') + '</span>' +
                '<span class="ob-project-item-copy">' +
                  '<div class="ob-project-item-name">先使用应用默认工作区</div>' +
                  '<div class="ob-project-item-path">稍后随时在左侧栏「+」添加任意项目文件夹</div>' +
                '</span>' +
                (!state.selectedProjectPath ? '<span class="ob-project-check">' + icon('check-circle') + '</span>' : '') +
              '</button>' +
            '</div>' +
          '</section>' +
          '<section class="ob-tips-grid">' +
            '<article class="ob-tip-card' + stg(2) + '>' +
              '<div class="ob-tip-num">' + icon('bot') + '<span>要点 01</span></div>' +
              '<div class="ob-tip-title">多引擎自由切换协作</div>' +
              '<div class="ob-tip-desc">在输入框左下角随时切换 Codex、Claude、Antigravity、Grok 或 Pi 第三方模型，也能组建协作团队分工完成复杂任务。</div>' +
            '</article>' +
            '<article class="ob-tip-card' + stg(3) + '>' +
              '<div class="ob-tip-num">' + icon('at') + '<span>要点 02</span></div>' +
              '<div class="ob-tip-title">跨会话 ID 与 @ref: 引用</div>' +
              '<div class="ob-tip-desc">直接粘贴其他会话链接或 ID，或在输入框键入 <code>@ref:</code> 选取任意会话与团队，让 AI 按需读取对方结论。</div>' +
            '</article>' +
            '<article class="ob-tip-card' + stg(4) + '>' +
              '<div class="ob-tip-num">' + icon('gear') + '<span>要点 03</span></div>' +
              '<div class="ob-tip-title">随时在设置中重看引导</div>' +
              '<div class="ob-tip-desc">后续想重新扫描 AI 工具或回顾流程，只需打开「设置 → 通用 → 新手引导」即可随时再次进入。</div>' +
            '</article>' +
          '</section>' +
        '</div>'
      );
    }

    function renderFoot() {
      const leftHtml = state.step === 1
        ? '<span class="ob-local-note">' + icon('lock') + '<span>100% 本机运行 · 零云端中转</span></span>'
        : '<button type="button" class="btn btn-secondary" data-ob-action="prev">' + icon('arrow-left', 'ic-sm') + '上一步</button>';

      const primaryLabel = state.step === 1
        ? '开始配置'
        : state.step === 2
          ? '确认并下一步'
          : state.step === 3
            ? '下一步'
            : (state.saving ? '正在保存…' : '进入彗心工作台');

      footEl.innerHTML =
        '<div class="ob-foot-left">' + leftHtml + '</div>' +
        '<div class="ob-foot-right">' +
          '<button type="button" class="btn btn-primary" data-ob-action="' + (state.step === 4 ? 'finish' : 'next') + '"' + (state.saving ? ' disabled' : '') + '>' +
            esc(primaryLabel) + (state.step < 4 ? icon('arrow-right', 'ic-sm') : icon('check', 'ic-sm')) +
          '</button>' +
        '</div>';
    }

    function render() {
      const keepScroll = !state.animateEnter ? bodyEl.scrollTop : 0;
      renderHead();
      if (state.step === 1) bodyEl.innerHTML = renderStep1();
      else if (state.step === 2) bodyEl.innerHTML = renderStep2();
      else if (state.step === 3) bodyEl.innerHTML = renderStep3();
      else bodyEl.innerHTML = renderStep4();
      renderFoot();
      bodyEl.scrollTop = keepScroll;
    }

    function rerenderInPlace() {
      state.dir = 'static';
      state.animateEnter = false;
      render();
    }

    function goStep(nextStep) {
      const clamped = Math.max(1, Math.min(4, nextStep));
      if (clamped === state.step) return;
      state.dir = clamped > state.step ? 'next' : 'prev';
      state.animateEnter = true;
      state.step = clamped;
      render();
      if (clamped === 2) ensureEnginesLoaded(false);
      if (clamped === 3) ensureHistoryLoaded(false);
    }

    async function ensureEnginesLoaded(force) {
      if (state.scanningEngines) return;
      if (!force && M.connectionsLoaded && M.harnessesLoaded) return;
      state.scanningEngines = true;
      if (state.step === 2) rerenderInPlace();
      try {
        const jobs = [];
        if (typeof M.refreshConnections === 'function') jobs.push(M.refreshConnections(force, { auth: true }).catch(() => {}));
        if (typeof M.refreshHarnesses === 'function') jobs.push(M.refreshHarnesses(force, { auth: true }).catch(() => {}));
        if (jobs.length) await Promise.all(jobs);
      } finally {
        state.scanningEngines = false;
        // 若是自动首次加载，把新发现的 ready 引擎默认勾上（尊重用户已显式忽略的项）
        const catalog = buildEngineCatalog();
        catalog.forEach((item) => {
          if (item.status === 'ready' && item.enabledInServer !== false && !state.ignoredEngines.has(item.id) && !state.engineSyncDone) {
            state.selectedEngines.add(item.id);
          }
        });
        if (activeRoot && activeRoot.isConnected && state.step === 2) rerenderInPlace();
      }
    }

    async function ensureHistoryLoaded(force) {
      if (state.scanningHistory) return;
      if (!force && (M.nativeSessionGroupsLoaded || (Array.isArray(M.nativeSessions) && M.nativeSessions.length > 0))) return;
      if (typeof M.loadNativeSessions !== 'function') return;
      state.scanningHistory = true;
      if (state.step === 3) rerenderInPlace();
      try {
        await M.loadNativeSessions({ force: Boolean(force) });
      } catch (_) {
        // 保持界面可继续
      } finally {
        state.scanningHistory = false;
        if (activeRoot && activeRoot.isConnected && (state.step === 3 || state.step === 4)) rerenderInPlace();
      }
    }

    async function persistEngineSelections() {
      if (!MH.api || typeof MH.api.put !== 'function') return;
      const catalog = buildEngineCatalog();
      const updates = [];
      let preferredDefault = null;
      for (const item of catalog) {
        const wantEnabled = state.selectedEngines.has(item.id) && !state.ignoredEngines.has(item.id);
        if (wantEnabled && !preferredDefault && item.status === 'ready') preferredDefault = item.id;
        if (item.knownOnServer && item.enabledInServer !== wantEnabled) {
          updates.push(MH.api.put('/api/connections/' + enc(item.id), { enabled: wantEnabled }).catch(() => {}));
        }
      }
      if (updates.length) {
        await Promise.all(updates);
        if (typeof M.refreshConnections === 'function') await M.refreshConnections(false).catch(() => {});
      }
      if (preferredDefault && M.settings && M.settings.defaultEngine && !state.selectedEngines.has(M.settings.defaultEngine) && typeof M.patchSettings === 'function') {
        await M.patchSettings({ defaultEngine: preferredDefault }).catch(() => {});
      }
      state.engineSyncDone = true;
    }

    async function persistFinalChoices() {
      if (state.saving) return;
      state.saving = true;
      renderFoot();
      try {
        await persistEngineSelections();
        if (MH.state) {
          MH.state.showNativeHistoryInSidebar = state.historySyncEnabled;
          if (typeof MH.save === 'function') MH.save();
        }
        if (state.selectedProjectPath) {
          const exists = (M.projects || []).some((p) => p && String(p.path || '').toLowerCase() === state.selectedProjectPath.toLowerCase());
          if (!exists && typeof M.createProject === 'function') {
            await M.createProject({ path: state.selectedProjectPath }).catch(() => {});
          }
          if (typeof M.patchSettings === 'function') {
            await M.patchSettings({ defaultProject: state.selectedProjectPath }).catch(() => {});
          }
        }
      } finally {
        state.saving = false;
      }
    }

    function closeModal(reason) {
      if (!activeRoot) return;
      markDone();
      const root = activeRoot;
      activeRoot = null;
      if (activeCleanup) {
        try { activeCleanup(); } catch (_) {}
        activeCleanup = null;
      }
      root.classList.add('is-closing');
      const reduced = (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) || document.documentElement.dataset.motion === 'reduced';
      setTimeout(() => { root.remove(); }, reduced ? 0 : 190);
      if (reason === 'skip' && typeof MH.toast === 'function') {
        MH.toast('已跳过新手引导，随时可在「设置 → 通用」重新打开', { icon: 'info' });
      } else if (reason === 'finish' && typeof MH.toast === 'function') {
        MH.toast('新手引导已完成，欢迎开始使用彗心', { icon: 'check-circle' });
      }
    }

    async function handlePickProject() {
      if (state.pickingProject || typeof M.browseFolder !== 'function') return;
      state.pickingProject = true;
      rerenderInPlace();
      try {
        const res = await M.browseFolder({ title: '选择首个工作项目文件夹' });
        const pickedPath = res && (res.path || (Array.isArray(res.paths) && res.paths[0]));
        if (pickedPath && typeof pickedPath === 'string') {
          if (typeof M.createProject === 'function') {
            await M.createProject({ path: pickedPath }).catch(() => {});
          }
          state.selectedProjectPath = pickedPath;
        }
      } catch (err) {
        if (typeof MH.toast === 'function') MH.toast((err && err.message) || '未能打开文件夹选择器', { icon: 'alert-circle' });
      } finally {
        state.pickingProject = false;
        if (activeRoot && activeRoot.isConnected && state.step === 4) rerenderInPlace();
      }
    }

    function toggleEngine(id) {
      if (!id) return;
      if (state.ignoredEngines.has(id)) {
        state.ignoredEngines.delete(id);
        state.selectedEngines.add(id);
      } else if (state.selectedEngines.has(id)) {
        state.selectedEngines.delete(id);
      } else {
        state.selectedEngines.add(id);
      }
      state.engineSyncDone = true;
      rerenderInPlace();
    }

    function toggleIgnoreEngine(id) {
      if (!id) return;
      if (state.ignoredEngines.has(id)) {
        state.ignoredEngines.delete(id);
      } else {
        state.ignoredEngines.add(id);
        state.selectedEngines.delete(id);
      }
      state.engineSyncDone = true;
      rerenderInPlace();
    }

    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) {
        closeModal('skip');
        return;
      }
      const ignoreBtn = ev.target.closest('[data-ob-ignore]');
      if (ignoreBtn) {
        ev.stopPropagation();
        toggleIgnoreEngine(ignoreBtn.dataset.obIgnore);
        return;
      }
      const engineCard = ev.target.closest('[data-ob-engine]');
      if (engineCard) {
        toggleEngine(engineCard.dataset.obEngine);
        return;
      }
      const stepBtn = ev.target.closest('[data-ob-step]');
      if (stepBtn) {
        goStep(Number(stepBtn.dataset.obStep));
        return;
      }
      const projBtn = ev.target.closest('[data-ob-project]');
      if (projBtn) {
        state.selectedProjectPath = projBtn.dataset.obProject || '';
        rerenderInPlace();
        return;
      }
      const actBtn = ev.target.closest('[data-ob-action]');
      if (!actBtn) return;
      const action = actBtn.dataset.obAction;
      if (action === 'skip') {
        closeModal('skip');
      } else if (action === 'prev') {
        goStep(state.step - 1);
      } else if (action === 'next') {
        if (state.step === 2) persistEngineSelections().catch(() => {});
        goStep(state.step + 1);
      } else if (action === 'finish') {
        persistFinalChoices().then(() => closeModal('finish'));
      } else if (action === 'rescan-engines') {
        ensureEnginesLoaded(true);
      } else if (action === 'select-detected') {
        state.ignoredEngines.clear();
        buildEngineCatalog().forEach((item) => {
          if (item.status === 'ready') state.selectedEngines.add(item.id);
        });
        state.engineSyncDone = true;
        rerenderInPlace();
      } else if (action === 'clear-engines') {
        state.selectedEngines.clear();
        state.engineSyncDone = true;
        rerenderInPlace();
      } else if (action === 'toggle-third-party') {
        state.thirdPartyOpen = !state.thirdPartyOpen;
        const acc = backdrop.querySelector('[data-ob-third-party]');
        const trig = backdrop.querySelector('[data-ob-action="toggle-third-party"]');
        if (acc) acc.classList.toggle('is-open', state.thirdPartyOpen);
        if (trig) trig.setAttribute('aria-expanded', String(state.thirdPartyOpen));
        if (state.thirdPartyOpen && acc && typeof acc.scrollIntoView === 'function') {
          setTimeout(() => { acc.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, 160);
        }
      } else if (action === 'open-model-sources') {
        persistEngineSelections().catch(() => {});
        closeModal('navigate');
        if (typeof MH.go === 'function') MH.go('#/settings/model-sources');
        else if (typeof location !== 'undefined') location.hash = '#/settings/model-sources';
      } else if (action === 'rescan-history') {
        ensureHistoryLoaded(true);
      } else if (action === 'toggle-history-sync') {
        state.historySyncEnabled = !state.historySyncEnabled;
        if (MH.state) {
          MH.state.showNativeHistoryInSidebar = state.historySyncEnabled;
          if (typeof MH.save === 'function') MH.save();
        }
        const sw = backdrop.querySelector('[data-ob-action="toggle-history-sync"]');
        if (sw) sw.setAttribute('aria-checked', String(state.historySyncEnabled));
        if (state.historySyncEnabled) ensureHistoryLoaded(false);
      } else if (action === 'pick-project') {
        handlePickProject();
      }
    });

    backdrop.addEventListener('keydown', (ev) => {
      if (ev.key === ' ' || ev.key === 'Enter') {
        const card = ev.target && ev.target.closest && ev.target.closest('[data-ob-engine]');
        if (card && ev.target === card) {
          ev.preventDefault();
          toggleEngine(card.dataset.obEngine);
        }
      }
    });

    const onDocKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeModal('skip');
      }
    };
    document.addEventListener('keydown', onDocKey, true);

    const offs = [];
    if (typeof MH.on === 'function') {
      offs.push(MH.on('connections', () => { if (activeRoot && state.step === 2 && !state.scanningEngines) rerenderInPlace(); }));
      offs.push(MH.on('harnesses', () => { if (activeRoot && state.step === 2 && !state.scanningEngines) rerenderInPlace(); }));
      offs.push(MH.on('nativeSessions', () => { if (activeRoot && (state.step === 3 || state.step === 4) && !state.scanningHistory) rerenderInPlace(); }));
      offs.push(MH.on('projects', () => { if (activeRoot && state.step === 4 && !state.pickingProject) rerenderInPlace(); }));
    }

    activeCleanup = () => {
      document.removeEventListener('keydown', onDocKey, true);
      offs.forEach((off) => { try { off(); } catch (_) {} });
    };

    activeRoot = backdrop;
    render();
    document.body.appendChild(backdrop);

    if (state.step === 2) ensureEnginesLoaded(false);
    if (state.step === 3) ensureHistoryLoaded(false);
    return backdrop;
  }

  function maybeAutoOpen() {
    if (!isGenuineFirstRun()) return false;
    openOnboarding({ step: 1, source: 'auto' });
    return true;
  }

  MH.openOnboarding = openOnboarding;
  MH.onboarding = {
    STORAGE_KEY,
    open: openOnboarding,
    maybeAutoOpen,
    isDone,
    markDone,
    isGenuineFirstRun,
  };
})();
