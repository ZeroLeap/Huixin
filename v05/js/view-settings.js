/* Huixin（彗心）· 设置：通用 / 智能体 / 协作 / 项目 / 文件 / 环境 / 快捷键 / 关于。
   修改即时写回后端（PATCH /api/settings、PUT /api/connections/:id、PATCH /api/projects/:id），没有保存按钮，只在出错时提示。
   MH.stKit：设置、技能与 MCP、用量三个页面共用的小工具（复制、分组局部刷新、确认框、来源图块等）。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const A = MH.actions;
  const enc = encodeURIComponent;

  /* =====================================================================
     共用工具 MH.stKit
     ===================================================================== */
  const K = (MH.stKit = MH.stKit || {});

  K.errText = function (e) {
    if (!e) return '';
    if (typeof e === 'string') return e;
    if (e.message) return String(e.message);
    if (e.error) return K.errText(e.error);
    return String(e);
  };
  K.num = (n) => (n == null || !isFinite(n) ? '—' : Number(n).toLocaleString('zh-CN'));
  /** 紧凑数字：950、12.3k、1.25M */
  K.compact = function (n) {
    if (n == null || !isFinite(n)) return '—';
    const a = Math.abs(n);
    const fix = (x) => String(+x.toFixed(Math.abs(x) >= 100 ? 0 : Math.abs(x) >= 10 ? 1 : 2));
    if (a >= 1e9) return fix(n / 1e9) + 'B';
    if (a >= 1e6) return fix(n / 1e6) + 'M';
    if (a >= 1e3) return fix(n / 1e3) + 'k';
    return String(Math.round(n));
  };
  K.ver = (text) => { const m = String(text || '').match(/\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?/); return m ? m[0] : ''; };
  K.PLATFORM = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

  /* ---------- 复制 ---------- */
  K.copy = async function (text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch (e) { /* 回退到旧方法 */ }
    const prev = document.activeElement;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (prev && prev.focus) prev.focus({ preventScroll: true });
    return ok;
  };
  K.copyBtn = function (text, label) {
    const l = label || '复制';
    return '<button class="icon-btn icon-btn-sm st-copy" type="button" data-action="st-copy" data-copy="' + esc(text) + '" data-label="' + esc(l) + '" data-tip="' + esc(l) + '" aria-label="' + esc(l) + '">' + MH.icon('copy') + '</button>';
  };
  /** 命令行文本 + 复制按钮 */
  K.cmd = (text, label) => '<span class="st-cmd"><code class="st-cmd-code" title="' + esc(text) + '">' + esc(text) + '</code>' + K.copyBtn(text, label || '复制命令') + '</span>';
  A['st-copy'] = async function (el) {
    const ok = await K.copy(el.dataset.copy || '');
    if (!ok) { MH.toast('复制失败，请手动选择文本复制'); return; }
    // 只替换按钮里的图标，保留按钮里的命令文字
    const swap = (name) => { const ic = el.querySelector('svg'); if (ic) ic.outerHTML = MH.icon(name); };
    const label = el.getAttribute('aria-label');
    if (!el.classList.contains('is-done')) el.dataset.aria = label || '';
    el.classList.add('is-done', 'is-copied');
    swap('check');
    el.setAttribute('aria-label', '已复制');
    clearTimeout(el._stT);
    el._stT = setTimeout(() => {
      el.classList.remove('is-done', 'is-copied');
      swap('copy');
      el.setAttribute('aria-label', el.dataset.aria || el.dataset.label || '复制');
    }, 1500);
  };

  /* ---------- 局部刷新：页面由若干分组组成，只替换内容变化的分组，并恢复焦点 ----------
     每个分组是 {key, html}，html 只有一个根元素。正在输入的分组推迟到失焦后再刷新。 */
  K.painter = function () {
    const st = { last: null, pending: false };
    st.seed = (groups) => { st.last = (groups || []).map((g) => ({ key: g.key, html: g.html })); };
    /** 界面上已经先行改过的控件（开关、分段）在保存失败后要按后端的值重画：让缓存失效，下次刷新时整组替换 */
    st.invalidate = (key) => { (st.last || []).forEach((g) => { if (!key || g.key === key) g.html = '\u0000'; }); };
    st.paint = function (container, groups) {
      if (!container) return;
      const ae = document.activeElement;
      const inside = !!(ae && ae !== document.body && container.contains(ae));
      const holder = inside ? ae.closest('[data-k]') : null;
      const fk = holder ? holder.dataset.k : null;
      const typing = inside && (ae.tagName === 'TEXTAREA' || (ae.tagName === 'INPUT' && !/^(checkbox|radio|button|submit)$/.test(ae.type)));
      const prev = st.last;
      const same = prev && prev.length === groups.length && container.children.length === groups.length &&
        prev.every((g, i) => g.key === groups[i].key);
      st.pending = false;
      let mutated = false;
      if (!same) {
        if (typing && prev) { st.pending = true; return; }
        container.innerHTML = groups.map((g) => g.html).join('');
        st.last = groups.map((g) => ({ key: g.key, html: g.html }));
        mutated = true;
      } else {
        const next = [];
        groups.forEach((g, i) => {
          if (g.html === prev[i].html) { next.push(prev[i]); return; }
          const old = container.children[i];
          if (typing && old.contains(ae)) { st.pending = true; next.push(prev[i]); return; }
          const tpl = document.createElement('template');
          tpl.innerHTML = g.html.trim();
          const el = tpl.content.firstElementChild;
          if (el && old) { old.replaceWith(el); mutated = true; }
          next.push({ key: g.key, html: g.html });
        });
        st.last = next;
      }
      if (mutated && MH.motion && typeof MH.motion.syncGliders === 'function') {
        MH.motion.syncGliders(container);
      }
      if (fk) {
        const now = document.activeElement;
        if (!now || now === document.body || !document.contains(now)) {
          const t = container.querySelector('[data-k="' + CSS.escape(fk) + '"]');
          if (t && t.focus) t.focus({ preventScroll: true });
        }
      }
    };
    return st;
  };
  /** 菜单的锚点在本页里时推迟刷新，避免菜单失去锚点 */
  K.menuInside = function (host) {
    const an = MH.menu.isOpen() && MH.menu.anchor();
    return !!(an && an.nodeType === 1 && host && host.contains(an));
  };
  /** 分段控件（含外观缩略图）：先在界面上切换选中项，再等后端确认 */
  K.pressSeg = function (el) {
    const g = el.closest('.segmented, .st-themes');
    if (!g) return;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(g);
    MH.$$('button', g).forEach((b) => b.setAttribute('aria-pressed', String(b === el)));
    if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(g);
  };
  /** 页头：系统设置式图标块 + 大标题 + 一句话说明；crumb 在标题上方，lead 是图标块或智能体图块 */
  K.head = function (title, sub, actions, crumb, lead) {
    return {
      key: 'head',
      html: '<header class="page-head st-head" data-g="head"><div class="st-head-col">' + (crumb || '') +
        '<div class="st-head-main">' + (lead || '') + '<div class="page-head-main"><div class="st-title-row"><h1 class="page-h1">' + esc(title) + '</h1></div>' +
        (sub ? '<p class="page-sub">' + sub + '</p>' : '') + '</div></div></div>' +
        (actions ? '<div class="page-actions">' + actions + '</div>' : '') + '</header>'
    };
  };
  /** 分组：组标题在卡片外，卡片是整块淡底色；foot 是组下方的脚注 */
  K.group = function (key, o) {
    const aside = (o.note ? '<span class="st-group-note">' + o.note + '</span>' : '') + (o.action || '');
    const headHtml = o.title || aside
      ? '<div class="st-group-head">' + (o.title ? '<h2 class="st-group-title" id="gt-' + key + '">' + o.title + '</h2>' : '<span></span>') +
        (aside ? '<div class="st-group-aside">' + aside + '</div>' : '') + '</div>'
      : '';
    return {
      key,
      html: '<section class="st-group' + (o.cls ? ' ' + o.cls : '') + '" data-g="' + key + '"' + (o.title ? ' aria-labelledby="gt-' + key + '"' : '') + '>' + headHtml +
        (o.bare ? (o.body || '') : '<div class="st-card' + (o.cardCls ? ' ' + o.cardCls : '') + '">' + (o.body != null ? o.body : (o.rows || []).join('')) + '</div>') +
        (o.foot ? '<p class="st-foot">' + o.foot + '</p>' : '') + '</section>'
    };
  };
  /** 系统设置式的图标块；tone 为 gray / run / ink（墨色，用主色） */
  K.symTile = function (tone, icon, size) {
    const html = MH.sym(tone === 'ink' ? 'gray' : tone, size || 32, icon);
    return tone === 'ink' ? html.replace('sym is-gray', 'sym st-sym-ink') : html;
  };
  /** 合并刷新；刚操作过控件时稍等开关动画结束再刷新 */
  K.scheduler = function (fn) {
    let timer = null, raf = null, lastTouch = 0;
    const s = {
      touch() { lastTouch = Date.now(); },
      run() {
        if (timer || raf) return;
        const wait = Math.max(0, 280 - (Date.now() - lastTouch));
        if (wait > 0) timer = setTimeout(() => { timer = null; s.run(); }, wait);
        else raf = requestAnimationFrame(() => { raf = null; fn(); });
      },
      cancel() { clearTimeout(timer); cancelAnimationFrame(raf); timer = null; raf = null; }
    };
    return s;
  };

  /* ---------- 确认框：可带说明列表；危险操作默认聚焦「取消」 ---------- */
  K.confirm = function (o) {
    MH.modal({
      title: o.title, desc: o.desc, width: o.width || 460, body: o.body || '', className: 'st-confirm' + (o.body ? '' : ' is-plain'),
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
        '<button class="btn ' + (o.danger ? 'btn-danger btn-secondary' : 'btn-primary') + '" type="button" data-ok>' + esc(o.ok || '确定') + '</button>',
      onMount: (dlg, close) => {
        const ok = dlg.querySelector('[data-ok]');
        ok.addEventListener('click', () => { close(); if (o.onOk) o.onOk(); });
        (o.danger ? dlg.querySelector('.modal-foot [data-close]') : ok).focus();
      }
    });
  };

  /* ---------- 状态块 ---------- */
  K.skeletonRows = function (n, cls) {
    const a = [46, 58, 38, 52, 44], b = [68, 42, 56, 34, 60];
    let out = '';
    for (let i = 0; i < n; i++) {
      out += '<div class="st-skel-row' + (cls ? ' ' + cls : '') + '" aria-hidden="true"><span class="skeleton st-skel-ic"></span><span class="st-skel-lines">' +
        '<span class="skeleton" style="width:' + a[i % 5] + '%"></span><span class="skeleton" style="width:' + b[i % 5] + '%"></span></span></div>';
    }
    return '<div class="st-skel" role="status" aria-label="正在读取">' + out + '</div>';
  };
  K.errorBlock = function (title, msg, action, data) {
    return '<div class="st-error" role="alert">' + MH.icon('alert-circle', 'st-error-ic') +
      '<div class="st-error-main"><div class="st-error-title">' + esc(title) + '</div>' + (msg ? '<div class="st-error-desc">' + esc(msg) + '</div>' : '') + '</div>' +
      (action ? '<button class="btn btn-plain" type="button" data-action="' + action + '"' + (data || '') + '>' + MH.icon('refresh') + '重试</button>' : '') + '</div>';
  };
  K.empty = function (icon, title, desc, act, opts) {
    const compact = opts && opts.compact ? ' is-compact' : '';
    return '<div class="mh-empty st-empty' + compact + '"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon(icon) + '</div>' +
      '<div class="mh-empty-title empty-title">' + esc(title) + '</div>' +
      (desc ? '<div class="mh-empty-desc empty-desc">' + esc(desc) + '</div>' : '') +
      (act ? '<div class="mh-empty-actions st-empty-act">' + act + '</div>' : '') + '</div>';
  };

  /* ---------- 技能与 MCP 的来源图块（统一映射全部智能体、插件、项目与彗心来源） ---------- */
  K.SRC = {
    antigravity: 'antigravity', codex: 'codex', claude: 'claude', grok: 'grok',
    gemini: 'gemini', kimi: 'kimi', qwen: 'qwen', copilot: 'copilot',
    opencode: 'opencode', dsh: 'dsh', pi: 'pi', mh: 'mh'
  };
  K.srcEngine = function (src) {
    const s = String(src || '').toLowerCase();
    if (!s) return '';
    if (K.SRC[s]) return K.SRC[s];
    const head = s.split('-')[0];
    return K.SRC[head] || '';
  };
  K.srcName = (src, label) => {
    if (label) return label;
    const eng = K.srcEngine(src);
    if (eng === 'mh') return src === 'mh-project' ? '彗心项目' : '彗心共享';
    if (eng && src === eng) return MH.engineName(eng);
    if (src === 'agents' || src === 'agents-project') return src === 'agents-project' ? '项目 .agents' : '共享 .agents';
    return src || '未知来源';
  };
  K.srcTile = function (src, size, extra) {
    const eng = K.srcEngine(src);
    if (eng) return MH.tile(eng, size, extra);
    const s = size || 20;
    const ic = (src === 'agents' || src === 'agents-project') ? 'users' : 'layers';
    return '<span class="tile' + (s !== 20 ? ' tile-' + s : '') + ' st-src-tile' + (extra ? ' ' + extra : '') + '" role="img" aria-label="' + esc(K.srcName(src)) + '">' + MH.icon(ic) + '</span>';
  };
  /** 把用户目录换成 ~（只在已知用户目录时） */
  K.home = null;
  K.tilde = function (p) {
    const h = K.home;
    if (!p || !h) return p || '';
    return String(p).toLowerCase().indexOf(h.toLowerCase()) === 0 ? '~' + String(p).slice(h.length) : p;
  };

  /* ---------- 界面偏好的全局效果：增强对比度、关闭按压反馈 ---------- */
  function applyPrefs() {
    const r = document.documentElement;
    const s = M.settings || {};
    if (s.highContrast) r.dataset.contrast = 'high'; else delete r.dataset.contrast;
    if (s.pressEffects === false) r.dataset.press = 'off'; else delete r.dataset.press;
  }
  MH.on('model:ready', applyPrefs);
  MH.on('settings', applyPrefs);

  /* =====================================================================
     设置目录（外壳在设置模式下渲染为侧栏）
     ===================================================================== */
  function agentsNeedLogin() {
    return (M.harnesses || []).some((h) => h.found && h.enabled !== false && h.auth && /needs_login|logged_out|revoked|unauth/i.test(h.auth.status || ''));
  }
  /* tone：分区图标块的颜色（gray 系统灰、run 强调蓝、ink 墨色），页头使用；外壳的设置目录也可以按它画彩色图标块 */
  MH.settingsSections = [
    { type: 'label', title: '工作台' },
    { id: 'general', title: '通用', icon: 'gear', tone: 'gray', kw: 'general theme 主题 外观 深色 浅色 润瓷 素纸 界面风格 点睛 色阶 密度 动效 按压 对比度 默认项目 默认智能体 默认模型 思考强度 执行模式 发送 回车 enter ssh 输入框 快捷按钮 常驻 桌面 托盘 后台 关闭 退出 tray 新手 引导 向导 onboarding 智能交互界面 intelligent ui 计算器 对比 表单' },
    { id: 'agents', title: '智能体', icon: 'bot', tone: 'run', kw: 'agents codex claude grok kimi gemini antigravity 反重力 dsh deepseek pi harness 登录 启用 停用 模型 能力 顺序 login version update 版本 更新 额度 压缩 自动压缩 上下文 compact', badge: () => [agentsNeedLogin() ? '需登录' : '', cliUpdateCount() ? '有更新' : ''].filter(Boolean).join(' · ') },
    { id: 'model-sources', title: '模型来源', icon: 'layers', tone: 'run', kw: 'models sources pi SDK API official CPA Magpie 模型 来源 兼容 接口 密钥' },
    { id: 'web-tools', title: '联网工具', icon: 'globe', tone: 'run', kw: 'web search fetch SearXNG 搜索 网页 联网 结果缓存 来源 白名单' },
    { id: 'voice', title: '语音输入', icon: 'mic', tone: 'run', kw: 'voice speech asr stt mic sherpa-onnx paraformer sensevoice 语音 输入 识别 离线 流式 麦克风 快捷键' },
    { id: 'library', title: '插件与生态', icon: 'plug', tone: 'run', external: true, kw: 'plugins apps market marketplace library skills MCP 插件 应用 市场 技能库 自动导入 去重 启用 来源' },
    { id: 'collab', title: '协作', icon: 'users', tone: 'run', kw: 'collaboration context 共享上下文 接力 交接 转交 提示词 斜杠 团队 handoff 同时执行 并发 并行 concurrency parallel 超时 空闲' },
    { id: 'projects', title: '项目', icon: 'folder', tone: 'run', kw: 'projects 项目 文件夹 git 分支 归档 重命名 默认项目 回收站' },
    { id: 'files', title: '文件', icon: 'file-text', tone: 'gray', kw: 'files artifacts gitignore storage disk cleanup relocate 产物 快照 忽略 文件检索 存储 空间 C盘 数据目录 迁移 清理 项目外' },
    { id: 'revert-recovery', title: '撤销恢复', icon: 'undo', tone: 'gray', kw: 'revert recovery 撤销 恢复 记账 备份 未完成' },
    { type: 'label', title: '系统' },
    { id: 'remote', title: '手机远控', icon: 'phone', tone: 'run', kw: 'remote android ios 手机 远控 服务器 配对 共享' },
    { id: 'environment', title: '环境', icon: 'terminal', tone: 'ink', kw: 'environment node 代理 proxy 运行环境 系统 服务诊断' },
    { id: 'shortcuts', title: '快捷键', icon: 'keyboard', tone: 'gray', kw: 'shortcuts keyboard 快捷键 键盘 按键' },
    { id: 'about', title: '关于', icon: 'info', tone: 'gray', kw: 'about license update release 关于 许可 字体 版本 更新 检查更新 服务地址' }
  ];
  function secIcon(id) {
    const s = MH.settingsSections.find((x) => x.id === id) || {};
    return K.symTile('mod-settings', s.icon || 'gear', 32);
  }

  /* =====================================================================
     设置读写：进行中的修改先按新值显示（ov），失败时提示并回到后端的值
     ===================================================================== */
  const ov = Object.create(null);
  let ovSeq = 0;
  let queue = Promise.resolve();
  function sv(key) { return key in ov ? ov[key].v : M.settings[key]; }
  function adv(engine, field) {
    const k = 'ad:' + engine + ':' + field;
    if (k in ov) return ov[k].v;
    const rec = (M.settings.agentDefaults || {})[engine];
    if (!rec) return field === 'outputStyle' ? 'default' : field === 'showThoughts' ? true : null;
    return rec[field];
  }
  function pjv(id, field) {
    const k = 'pj:' + id + ':' + field;
    if (k in ov) return ov[k].v;
    const p = projectById(id);
    if (!p) return null;
    if (field === 'label') return p.label;
    return (p.defaults || {})[field] || null;
  }
  function mark(marks) {
    const tok = ++ovSeq;
    Object.keys(marks).forEach((k) => { ov[k] = { v: marks[k], t: tok }; });
    return () => Object.keys(marks).forEach((k) => { if (ov[k] && ov[k].t === tok) delete ov[k]; });
  }
  function serial(run) {
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }
  /** 写回设置（串行）；marks 为界面临时显示的值。失败时提示原因，并按后端的值重画（回滚先行切换的控件） */
  function patch(body, marks, opts) {
    const unmark = mark(marks || body);
    if (!(opts && opts.instant)) sched.touch();
    sched.run();
    return serial(() => opts && opts.guard && !opts.guard() ? undefined : M.patchSettings(body)).catch((err) => {
      const why = (err && err.message) || '';
      MH.toast(opts && opts.failText ? opts.failText + (why ? '：' + why : '') : why || '保存失败', { icon: 'alert-circle', duration: 5200 });
      paint.invalidate();
      throw err;
    }).finally(() => { unmark(); sched.run(); });
  }
  // Claude Code 上游可独立配置子智能体模型；当前彗心尚未保存并传递这个设置。
  function subagentNotConnected() {
    MH.toast('当前彗心后端尚未接入此设置');
    return;
  }
  MH.actions['st-subagent'] = subagentNotConnected;
  MH.actions['st-subagent-clear'] = subagentNotConnected;
  function patchAgent(engine, fields) {
    const marks = {};
    Object.keys(fields).forEach((f) => { marks['ad:' + engine + ':' + f] = fields[f]; });
    return patch({ agentDefaults: { [engine]: fields } }, marks);
  }
  function patchProj(id, body, marks) {
    const unmark = mark(marks || {});
    sched.touch();
    sched.run();
    return serial(() => M.patchProject(id, body)).then((p) => { loadAllProjects(); return p; }, (err) => {
      MH.toast((err && err.message) || '保存失败', { icon: 'alert-circle', duration: 5200 });
      paint.invalidate();
      throw err;
    }).finally(() => { unmark(); sched.run(); });
  }

  /* =====================================================================
     页面骨架与视图
     ===================================================================== */
  let ctx = null;
  let seed = null;
  let navQuery = '';
  let navScrollTop = 0;
  const paint = K.painter();
  const sched = K.scheduler(repaint);

  function sectionId(params) { const id = (params && params.section) || 'general'; return SECT[id] ? id : 'general'; }
  function settingsNavItemsHtml(activeId, query) {
    const q = String(query != null ? query : navQuery || '').trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const list = MH.settingsSections || [];
    const groups = [];
    let curGroup = null;
    for (let i = 0; i < list.length; i++) {
      const g = list[i];
      if (g.type === 'label') {
        curGroup = { label: g.title, items: [] };
        groups.push(curGroup);
      } else {
        if (!curGroup) { curGroup = { label: '', items: [] }; groups.push(curGroup); }
        if (tokens.length) {
          const hay = (g.title + ' ' + (g.kw || '') + ' ' + (g.id || '')).toLowerCase();
          if (!tokens.every((t) => hay.includes(t))) continue;
        }
        curGroup.items.push(g);
      }
    }
    const parts = [];
    groups.forEach((grp) => {
      if (!grp.items.length) return;
      if (grp.label) parts.push('<div class="st-nav-label">' + esc(grp.label) + '</div>');
      grp.items.forEach((g) => {
        const b = g.badge ? (typeof g.badge === 'function' ? g.badge() : g.badge) : '';
        parts.push('<a class="st-nav-item" href="#/settings/' + esc(g.id) + '" data-st-nav="' + esc(g.id) + '"' +
          (g.id === activeId ? ' aria-current="page"' : '') + '>' +
          MH.icon(g.icon, 'st-nav-ic') + '<span class="st-nav-text">' + esc(g.title) + '</span>' +
          (b ? '<span class="st-nav-badge">' + esc(b) + '</span>' : '') +
          (g.external ? '<span class="st-nav-ext" aria-hidden="true">' + MH.icon('arrow-up-right', 'ic-xs') + '</span>' : '') + '</a>');
      });
    });
    if (!parts.length) {
      return '<div class="st-nav-empty" role="status">没有匹配的设置项</div>';
    }
    return parts.join('');
  }
  function settingsNavHtml(activeId) {
    return '<aside class="st-nav" aria-label="设置分类">' +
      '<div class="st-nav-top">' +
      '<div class="st-nav-head"><h2 class="st-nav-title">设置</h2>' +
      '<button class="st-nav-back" type="button" data-action="settings-back" title="返回工作台">' + MH.icon('chevron-left', 'ic-sm') + '<span>返回</span></button></div>' +
      '<div class="st-nav-search">' + MH.icon('search', 'st-nav-search-ic') +
      '<input class="st-nav-filter" type="search" value="' + esc(navQuery) + '" placeholder="筛选设置…" aria-label="筛选设置分类" data-st-nav-filter autocomplete="off" spellcheck="false">' +
      '<button class="st-nav-filter-clear" type="button" data-action="st-nav-filter-clear" aria-label="清除筛选"' + (navQuery ? '' : ' hidden') + '>' + MH.icon('x', 'ic-xs') + '</button></div>' +
      '</div>' +
      '<nav class="st-nav-list" data-st-nav-list data-glide="nav" data-glide-key="st-nav">' + settingsNavItemsHtml(activeId, navQuery) + '</nav></aside>';
  }
  function navStructureSig(query) {
    return settingsNavItemsHtml('', query);
  }
  function syncNavCurrent(activeId, ensureVisible) {
    if (!ctx || !ctx.host) return;
    const list = ctx.host.querySelector('[data-st-nav-list]');
    if (!list) return;
    let activeEl = null;
    list.querySelectorAll('.st-nav-item').forEach((el) => {
      const match = el.dataset.stNav === activeId;
      if (match) {
        if (el.getAttribute('aria-current') !== 'page') el.setAttribute('aria-current', 'page');
        activeEl = el;
      } else if (el.hasAttribute('aria-current')) {
        el.removeAttribute('aria-current');
      }
    });
    if (ensureVisible && activeEl && typeof activeEl.getBoundingClientRect === 'function' && typeof list.getBoundingClientRect === 'function') {
      const lr = list.getBoundingClientRect();
      const ar = activeEl.getBoundingClientRect();
      if (lr.height > 0 && (ar.top < lr.top + 4 || ar.bottom > lr.bottom - 4)) {
        activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  }
  function syncSettingsNav() {
    if (!ctx || !ctx.host) return;
    const list = ctx.host.querySelector('[data-st-nav-list]');
    if (!list) return;
    const sig = navStructureSig(navQuery);
    if (list.dataset.navSig !== sig) {
      const prevTop = list.scrollTop;
      list.innerHTML = settingsNavItemsHtml(ctx.id, navQuery);
      list.dataset.navSig = sig;
      if (prevTop > 0) list.scrollTop = prevTop;
    } else {
      syncNavCurrent(ctx.id, false);
    }
    if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(list);
    const clearBtn = ctx.host.querySelector('[data-action="st-nav-filter-clear"]');
    if (clearBtn) clearBtn.hidden = !navQuery;
  }
  A['st-nav-filter-clear'] = function () {
    navQuery = '';
    if (!ctx || !ctx.host) return;
    const input = ctx.host.querySelector('[data-st-nav-filter]');
    if (input) { input.value = ''; input.focus({ preventScroll: true }); }
    syncSettingsNav();
  };
  function settingsGroups(id, sub) {
    const groups = SECT[id].groups(sub);
    const health = MH.webToolsUI && MH.webToolsUI.persistenceGroup();
    if (!health) return groups;
    return groups[0] && groups[0].key === 'head' ? [groups[0], health].concat(groups.slice(1)) : [health].concat(groups);
  }
  function repaint() {
    if (!ctx || !ctx.alive) return;
    if (K.menuInside(ctx.host)) { setTimeout(() => sched.run(), 400); return; }
    syncSettingsNav();
    const container = ctx.host.querySelector('.st-page');
    paint.paint(container, settingsGroups(ctx.id, ctx.sub));
    if (MH.agyAccounts && typeof MH.agyAccounts.hydrateAvatars === 'function') {
      MH.agyAccounts.hydrateAvatars(container);
    }
  }

  function teardownSection() {
    if (!ctx) return;
    if (ctx.section) ctx.section.alive = false;
    const oldOffs = ctx.sectionOffs || [];
    ctx.sectionOffs = [];
    ctx.offs = ctx.sectionOffs;
    ctx.sectionMounted = false;
    oldOffs.forEach((f) => { try { f(); } catch (e) { /* 忽略 */ } });
  }
  function mountSection(id) {
    if (!ctx || !ctx.alive) return;
    ctx.section = { alive: true };
    ctx.sectionOffs = [];
    ctx.offs = ctx.sectionOffs;
    if (MH.webToolsUI) ctx.sectionOffs.push(MH.webToolsUI.mount(ctx.host, { configuration: id === 'web-tools' }));
    if (SECT[id].mount) SECT[id].mount(ctx);
    ctx.sectionMounted = true;
  }

  MH.views.settings = {
    title: () => '设置',
    canUpdate(prev, next) {
      return Boolean(ctx && ctx.alive && ctx.host && ctx.host.isConnected && (!next || next.section !== 'library'));
    },
    render(params) {
      const id = sectionId(params);
      seed = settingsGroups(id, (params && params.sub) || null);
      return '<div class="page-scroll st-scroll"><div class="st-shell">' + settingsNavHtml(id) +
        '<div class="st-main" data-st-main><div class="page-wrap is-narrow st-page" data-section="' + id + '">' +
        seed.map((g) => g.html).join('') + '</div></div></div></div>';
    },
    mount(host, params) {
      const id = sectionId(params);
      const sectionOffs = [];
      ctx = { host, id, sub: (params && params.sub) || null, shellOffs: [], sectionOffs, offs: sectionOffs, section: { alive: true }, sectionMounted: false, alive: true };
      paint.seed(seed);
      if (MH.agyAccounts && typeof MH.agyAccounts.hydrateAvatars === 'function') {
        MH.agyAccounts.hydrateAvatars(host);
      }
      const navList = host.querySelector('[data-st-nav-list]');
      if (navList) {
        navList.dataset.navSig = navStructureSig(navQuery);
        if (navScrollTop > 0) navList.scrollTop = navScrollTop;
        const onNavScroll = () => { navScrollTop = navList.scrollTop; };
        navList.addEventListener('scroll', onNavScroll, { passive: true });
        ctx.shellOffs.push(() => navList.removeEventListener('scroll', onNavScroll));
      }
      // tasks：协作页“现在有几个任务在执行”实时更新
      ['settings', 'connections', 'harnesses', 'projects', 'git', 'theme', 'online', 'offline', 'sessions', 'tasks', 'models', 'modelSources', 'cliVersions', 'web-tools-ui', 'revert-recovery-ui', 'pi-cache-policy-ui', 'release-update', 'storage-settings-ui'].forEach((evt) =>
        ctx.shellOffs.push(MH.on(evt, () => sched.run())));
      const onOut = () => { if (paint.pending) setTimeout(() => sched.run(), 0); };
      host.addEventListener('focusout', onOut);
      host.addEventListener('change', onChange);
      host.addEventListener('input', onInput);
      host.addEventListener('keydown', onKey);
      ctx.shellOffs.push(() => {
        host.removeEventListener('focusout', onOut);
        host.removeEventListener('change', onChange);
        host.removeEventListener('input', onInput);
        host.removeEventListener('keydown', onKey);
      });
      if (params && params.section && !SECT[params.section]) { setTimeout(() => MH.go('#/settings/general', { replace: true }), 0); return; }
      mountSection(id);
      if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(host, { instant: true });
    },
    unmount() {
      if (!ctx) return;
      try { flushInputs(ctx.host); } catch (e) { /* 忽略 */ }
      if (typeof location !== 'undefined' && MH.parseHash) {
        const nextRoute = MH.parseHash(location.hash);
        if (!nextRoute || nextRoute.name !== 'settings') {
          navQuery = '';
          navScrollTop = 0;
        }
      }
      ctx.alive = false;
      teardownSection();
      (ctx.shellOffs || []).forEach((f) => { try { f(); } catch (e) { /* 忽略 */ } });
      clearTimeout(ignoreTimer);
      ignoreTimer = null;
      sched.cancel();
      sorting = false; // 离开页面时退出“调整顺序”
      ctx = null;
    },
    update(params) {
      if (params && params.section === 'library') { MH.go('#/integrations', { replace: true }); return; }
      if (params && params.section && !SECT[params.section]) { setTimeout(() => MH.go('#/settings/general', { replace: true }), 0); return; }
      if (!ctx || !ctx.alive || !ctx.host) return;
      const nextId = sectionId(params);
      const nextSub = (params && params.sub) || null;
      if (nextId === ctx.id && nextSub === ctx.sub && ctx.sectionMounted) { sched.run(); return; }
      const prevId = ctx.id;
      const prevSub = ctx.sub;
      let dir = 0;
      if (nextId !== prevId) {
        const navOrder = (MH.settingsSections || []).filter((s) => s && !s.type && s.id).map((s) => s.id);
        const pi = navOrder.indexOf(prevId);
        const ni = navOrder.indexOf(nextId);
        if (pi >= 0 && ni >= 0 && pi !== ni) dir = ni > pi ? 1 : -1;
      } else if (nextSub !== prevSub) {
        dir = !prevSub && nextSub ? 1 : (prevSub && !nextSub ? -1 : 0);
      }
      const navList = ctx.host.querySelector('[data-st-nav-list]');
      if (nextId !== prevId && navList && MH.motion && typeof MH.motion.captureGlide === 'function') {
        MH.motion.captureGlide(navList);
      }
      try { flushInputs(ctx.host); } catch (e) { /* 忽略 */ }
      clearTimeout(ignoreTimer);
      ignoreTimer = null;
      sched.cancel();
      teardownSection();
      ctx.id = nextId;
      ctx.sub = nextSub;
      sorting = false;
      syncNavCurrent(nextId, true);
      if (navList && MH.motion && typeof MH.motion.syncGliders === 'function') {
        MH.motion.syncGliders(navList);
      }
      const stMain = ctx.host.querySelector('[data-st-main]') || ctx.host.querySelector('.st-main');
      const container = ctx.host.querySelector('.st-page');
      const groups = settingsGroups(nextId, nextSub);
      if (container) {
        container.dataset.section = nextId;
        container.innerHTML = groups.map((g) => g.html).join('');
        paint.seed(groups);
        if (MH.agyAccounts && typeof MH.agyAccounts.hydrateAvatars === 'function') {
          MH.agyAccounts.hydrateAvatars(container);
        }
        container.classList.remove('st-page-swap-a', 'st-page-swap-b');
        if (MH.motion && typeof MH.motion.swapPane === 'function') {
          MH.motion.swapPane(container, dir);
        } else if (!(MH.motion && MH.motion.reduced())) {
          const flip = container.dataset.swapFlip === 'a' ? 'b' : 'a';
          container.dataset.swapFlip = flip;
          container.classList.add('st-page-swap-' + flip);
        }
      }
      if (stMain) stMain.scrollTop = 0;
      mountSection(nextId);
      if (container && MH.motion && typeof MH.motion.syncGliders === 'function') {
        MH.motion.syncGliders(container, { instant: true });
      }
    }
  };

  /* ---------- 页面元素 ---------- */
  function head(title, sub, actions, crumbHtml, lead) { return K.head(title, sub, actions, crumbHtml, lead); }
  function crumb(href, label) {
    return '<a class="st-crumb" href="' + href + '" data-k="crumb">' + MH.icon('chevron-left') + esc(label) + '</a>';
  }
  /** 分组：组标题在卡片外，行之间发丝分隔只在组内 */
  function card(key, o) { return K.group(key, o); }
  /** 行：左侧标签 + 一行灰色说明，右侧控件。label/desc 为已转义的 HTML */
  function row(k, label, desc, ctrl, o) {
    o = o || {};
    return '<div class="st-row' + (o.cls ? ' ' + o.cls : '') + '">' +
      '<div class="st-row-main"><div class="st-row-label" id="lb-' + k + '">' + label + '</div>' +
      (desc ? '<div class="st-row-desc" id="ds-' + k + '">' + desc + '</div>' : '') + '</div>' +
      (ctrl != null && ctrl !== '' ? '<div class="st-row-ctrl">' + ctrl + '</div>' : '') + '</div>';
  }
  function sw(k, on, o) {
    o = o || {};
    const aria = o.aria ? ' aria-label="' + esc(o.aria) + '"' : ' aria-labelledby="lb-' + k + '"' + (o.described ? ' aria-describedby="ds-' + k + '"' : '');
    return '<button class="switch" type="button" role="switch" aria-checked="' + !!on + '" data-k="sw-' + k + '"' + aria +
      ' data-action="' + (o.action || 'st-toggle') + '" data-setting="' + esc(o.setting || k) + '"' + (o.data || '') + (o.disabled ? ' disabled' : '') + '></button>';
  }
  function seg(k, options, value, action, data) {
    const idM = data && /data-id="([^"]+)"/.exec(data);
    const glideKey = 'st-seg-' + k + (idM ? '-' + idM[1] : '');
    return '<div class="segmented st-seg" role="group" aria-labelledby="lb-' + k + '" data-glide="pill" data-glide-key="' + esc(glideKey) + '">' + options.map((o) =>
      '<button type="button" data-k="' + k + '-' + esc(o.value) + '" data-action="' + action + '" data-value="' + esc(o.value) + '"' + (data || '') +
      ' aria-pressed="' + (o.value === value) + '">' + (o.icon ? MH.icon(o.icon, 'ic-sm') : '') + esc(o.label) + '</button>').join('') + '</div>';
  }
  /** 弹出选择按钮（打开 MH.menu，选项下方带一行用途说明） */
  function picker(k, name, valueHtml, o) {
    o = o || {};
    return '<button class="st-picker' + (o.cls ? ' ' + o.cls : '') + '" type="button" data-k="pk-' + k + '" data-action="st-pick" data-pick="' + name + '"' + (o.data || '') +
      ' aria-haspopup="menu" aria-expanded="false" aria-labelledby="lb-' + k + ' pv-' + k + '"' + (o.disabled ? ' disabled' : '') + (o.tip ? ' data-tip="' + esc(o.tip) + '"' : '') + '>' +
      (o.icon || '') + '<span class="st-picker-val" id="pv-' + k + '">' + valueHtml + '</span>' +
      (o.busy ? '<span class="spinner spinner-sm" aria-label="正在读取"></span>' : MH.icon('chevron-down', 'st-picker-chev')) + '</button>';
  }
  function valueText(text, cls) { return '<span class="st-value' + (cls ? ' ' + cls : '') + '">' + text + '</span>'; }
  function btn(label, action, o) {
    o = o || {};
    return '<button class="btn ' + (o.cls || 'btn-secondary') + '" type="button" data-action="' + action + '"' + (o.data || '') + (o.k ? ' data-k="' + o.k + '"' : '') +
      (o.aria ? ' aria-label="' + esc(o.aria) + '"' : '') + (o.disabled ? ' disabled' : '') + '>' +
      (o.busy ? '<span class="spinner spinner-sm"></span>' : o.icon ? MH.icon(o.icon) : '') + esc(label) + '</button>';
  }

  /* =====================================================================
     智能体数据：接入探测（harness）+ 接入配置（connection）
     ===================================================================== */
  let harnessLoad = null, harnessErr = null, rechecking = false, lastCheck = null;
  function ensureHarnesses(force) {
    if (!force && (M.harnessesAuthLoaded || harnessLoad)) return harnessLoad || Promise.resolve();
    harnessErr = null;
    harnessLoad = M.refreshHarnesses(!!force, { auth: true }).catch((e) => { harnessErr = (e && e.message) || '读取本机智能体失败'; })
      .finally(() => { harnessLoad = null; sched.run(); });
    sched.run();
    return harnessLoad;
  }
  function agentInfo(h) {
    const c = M.connection(h.id) || {};
    const embedded = c.protocol === 'pi-sdk' || h.protocol === 'pi-sdk';
    const versionInfo = cliVersion(h.id);
    const versionText = versionInfo ? versionInfo.installed : c.versionText || h.versionText || '';
    const found = embedded ? typeof c.found === 'boolean' ? c.found : typeof h.found === 'boolean' ? h.found : null
      : versionInfo ? !!versionInfo.found : c.found != null ? !!c.found : !!h.found;
    const kEn = 'en:' + h.id;
    const enabled = kEn in ov ? ov[kEn].v : (c.enabled !== false && h.enabled !== false);
    const auth = h.auth || c.auth || null;
    const s = String((auth && auth.status) || '');
    let state = 'unknown';
    if (!found) state = 'missing';
    else if (s === 'ok' || s === 'logged_in') state = 'ok';
    else if (/needs_login|logged_out|revoked|unauth/i.test(s)) state = 'login';
    else if (s === 'error') state = 'error';
    return {
      id: h.id, name: MH.engineName(h.id), provider: embedded ? '彗心内嵌' : h.provider || '', found, enabled, state, auth, embedded,
      version: K.ver(versionText), versionText, versionInfo,
      installable: !!h.installable, installing: !!h.installing, installCmd: h.installCmd || '',
      loginCmd: h.loginCmd || '', command: h.command || c.command || null, args: h.args || c.args || null, protocol: h.protocol || c.protocol || ''
    };
  }
  function orderedAgents(list) {
    const order = sv('agentOrder') || [];
    const base = (M.harnesses || []).map((h) => h.id);
    return list.slice().sort((a, b) => {
      const ia = order.indexOf(a.id), ib = order.indexOf(b.id);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      return base.indexOf(a.id) - base.indexOf(b.id);
    });
  }
  function harness(id) { return (M.harnesses || []).find((h) => h.id === id) || null; }
  function installedAgents() { return orderedAgents((M.harnesses || []).map(agentInfo).filter((a) => a.found)); }

  const STATE = {
    ok: { cls: 'is-ok', label: '已登录' },
    login: { cls: 'is-wait', label: '需要登录' },
    error: { cls: 'is-err', label: '登录状态异常' },
    unknown: { cls: '', label: '已安装' },
    missing: { cls: 'is-dim', label: '未安装' }
  };
  function stateTag(a, checking) {
    if (checking) return '<span class="st-state"><span class="spinner spinner-sm"></span>正在检测</span>';
    if (a.found && !a.enabled) return '<span class="st-state is-dim"><i class="st-dot is-hollow"></i>已停用</span>';
    const s = STATE[a.state] || STATE.unknown;
    const mark = a.state === 'login' ? MH.icon('alert-circle', 'st-state-ic') : a.state === 'error' ? MH.icon('alert-triangle', 'st-state-ic') :
      '<i class="st-dot' + (a.state === 'missing' ? ' is-hollow' : '') + '"></i>';
    return '<span class="st-state ' + s.cls + '">' + mark + s.label + '</span>';
  }

  /* ---------- 模型目录：直接读取 /api/engines/:id/models（含能力信息），本页缓存 ---------- */
  const CAT = {};
  const CHECK = {};
  function loadCatalog(engine, force, refresh) {
    if (engine === 'pi') return loadPiReasoning();
    const cur = CAT[engine];
    if (cur && !force && (cur.status === 'ready' || cur.status === 'loading')) return cur.promise;
    const rec = { status: 'loading', models: [], currentModel: null, currentEffort: null, capabilities: {}, error: null, at: 0, promise: null };
    CAT[engine] = rec;
    // Opening settings is cache-only. An explicit refresh must reach the
    // discovery endpoint rather than repeatedly reading an empty snapshot.
    const request = refresh ? M.refreshModels(engine) : MH.api.get('/api/engines/' + enc(engine) + '/models');
    rec.promise = request.then((r) => {
      if (!r) { rec.status = 'error'; rec.error = '模型目录已变化，请重新读取'; return; }
      rec.models = (r.models || []).filter((m) => m && !m.hidden);
      rec.currentModel = r.currentModel || null;
      rec.currentEffort = r.currentEffort || null;
      rec.capabilities = r.capabilities || {};
      rec.error = r.error ? K.errText(r.error) : null;
      rec.status = rec.models.length || !rec.error ? 'ready' : 'error';
    }, (e) => { rec.status = 'error'; rec.error = (e && e.message) || '读取模型目录失败'; }).then(() => {
      rec.at = Date.now();
      sched.run();
      return rec;
    });
    sched.run();
    return rec.promise;
  }
  function findModel(engine, id) {
    const c = CAT[engine];
    if (!c || !id) return null;
    return c.models.find((m) => m.id === id || m.model === id) || null;
  }
  function modelName(engine, id) { const m = findModel(engine, id); return m ? (m.name || m.id) : id; }
  function effortsOf(m) {
    if (!m) return [];
    if (Array.isArray(m.supportedEfforts) && m.supportedEfforts.length) return m.supportedEfforts.map((e) => (e && e.id) || e).filter(Boolean);
    return Array.isArray(m.efforts) ? m.efforts.slice() : [];
  }
  function catalogModel(engine, chosen) {
    const c = CAT[engine];
    if (!c) return null;
    return findModel(engine, chosen) || findModel(engine, c.currentModel) || c.models.find((m) => m.isDefault) || c.models[0] || null;
  }

  /* =====================================================================
     选择菜单
     ===================================================================== */
  const PICK = {};
  A['st-pick'] = function (el) {
    const fn = PICK[el.dataset.pick];
    if (!fn) return;
    const spec = fn(el);
    if (!spec) return;
    MH.menu.open(el, {
      items: spec.items, width: spec.width || 320, align: 'end', label: spec.label,
      search: spec.items.length > 9, placeholder: spec.placeholder || '搜索',
      onSelect: (it) => {
        if (it.retry) { spec.retry(); return; }
        if (it.disabled) return false;
        spec.onSelect(it.value, it);
      }
    });
  };
  /** 模型目录未就绪时：开始读取，读完且按钮仍有焦点时自动打开菜单 */
  function needCatalog(el, engine) {
    const c = CAT[engine];
    if (c && c.status !== 'loading') return false;
    const k = el.dataset.k;
    loadCatalog(engine).then(() => {
      if (!ctx || !ctx.alive || MH.menu.isOpen()) return;
      sched.cancel();
      repaint();
      const t = ctx.host.querySelector('[data-k="' + CSS.escape(k) + '"]');
      if (t && document.activeElement === t && !t.disabled) A['st-pick'](t);
    });
    return true;
  }
  function catalogErrorItems(engine) {
    const c = CAT[engine];
    return [{ type: 'label', title: c?.error ? '读取模型目录失败' : '暂无模型目录' },
      { title: c && c.error ? String(c.error).slice(0, 120) : '没有返回模型', disabled: true, icon: MH.icon('alert-circle') },
      { title: '重新读取', icon: MH.icon('refresh'), retry: true }];
  }

  let projectBrowse = null;
  let projectBrowseEpoch = 0;
  let defaultWorkspaceInfo = null;
  MH.on('route', () => { projectBrowseEpoch++; });
  function defaultWorkspaceState() {
    const key = sv('defaultProject') || null;
    return defaultWorkspaceInfo && defaultWorkspaceInfo.owner === ctx && defaultWorkspaceInfo.section === (ctx && ctx.section) && defaultWorkspaceInfo.key === key ? defaultWorkspaceInfo : null;
  }
  function loadDefaultWorkspace(force) {
    const owner = ctx, section = owner && owner.section, key = sv('defaultProject') || null;
    if (!owner || !owner.alive || (section && !section.alive) || owner.id !== 'general') return Promise.resolve();
    const previous = defaultWorkspaceState();
    if (previous && !force) return previous.promise || Promise.resolve();
    if (defaultWorkspaceInfo && defaultWorkspaceInfo.cancel) defaultWorkspaceInfo.cancel();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const rec = { owner, section, key, status: 'loading', path: null, error: null, cancel: null, promise: null };
    defaultWorkspaceInfo = rec;
    const current = () => defaultWorkspaceInfo === rec && ctx === owner && owner.alive && owner.section === section && (!section || section.alive) && owner.id === 'general' && (sv('defaultProject') || null) === key;
    let timer, rejectWait;
    const stopped = new Promise((resolve, reject) => { rejectWait = reject; });
    rec.cancel = () => { if (controller) controller.abort(); rejectWait(new Error('默认项目位置读取已取消')); };
    timer = setTimeout(() => { if (controller) controller.abort(); rejectWait(new Error('默认项目位置读取超时，可选择文件夹修改')); }, 10000);
    const read = Promise.resolve().then(() => MH.api.get('/api/projects/default-workspace', controller ? { signal: controller.signal } : undefined));
    rec.promise = Promise.race([read, stopped]).then(value => {
      if (!current()) return;
      if (!value || typeof value.workingDirectory !== 'string' || !value.workingDirectory.trim() || value.configuredDefault !== key) throw new Error('默认项目位置未确认，可选择文件夹修改');
      rec.path = value.workingDirectory;
      rec.status = 'ready';
    }).catch(error => {
      if (!current()) return;
      rec.status = 'error';
      rec.error = K.errText(error);
    }).finally(() => {
      clearTimeout(timer);
      rec.cancel = null;
      if (current()) sched.run();
    });
    sched.run();
    return rec.promise;
  }
  function chooseDefaultProjectFolder() {
    if (projectBrowse) return projectBrowse;
    const owner = ctx, section = owner && owner.section, before = sv('defaultProject'), epoch = projectBrowseEpoch;
    if (!owner || !owner.alive || (section && !section.alive) || owner.id !== 'general') return Promise.resolve();
    const samePage = () => ctx === owner && owner.alive && owner.section === section && (!section || section.alive) && owner.id === 'general' && epoch === projectBrowseEpoch;
    const sameDefault = () => M.normPath(sv('defaultProject') || '') === M.normPath(before || '');
    const pending = (async () => {
      let saving = false;
      try {
        const picked = await M.browseFolder();
        if (picked && picked.error) throw new Error(K.errText(picked.error));
        if (!picked || typeof picked.path !== 'string' || !picked.path.trim() || !samePage() || !sameDefault()) return;
        const find = () => M.projects.find((p) => M.normPath(p.path) === M.normPath(picked.path));
        let project = find();
        if (!project) {
          try { project = await M.createProject({ path: picked.path }); }
          catch (err) {
            if (!err || err.status !== 409) throw err;
            await M.refreshProjects();
            project = find();
            if (!project) throw err;
          }
        }
        if (!samePage() || !sameDefault()) return;
        if (!project || !project.path || M.normPath(project.path) !== M.normPath(picked.path)) throw new Error('文件夹登记未确认，未修改默认项目');
        saving = true;
        await patch({ defaultProject: project.path }, null, {
          guard: () => samePage() && M.normPath(M.settings.defaultProject || '') === M.normPath(before || '')
        });
        if (MH.state && MH.state.compose) {
          delete MH.state.compose.project;
          delete MH.state.compose.projectExplicit;
          if (!MH.state.compose.targetExplicit) delete MH.state.compose.target;
          if (typeof MH.save === 'function') MH.save();
        }
        if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'defaultProject', value: project.path });
      } catch (err) {
        if (!saving) MH.toast((err && err.message) || '选择项目文件夹失败', { icon: 'alert-circle' });
      }
    })();
    const operation = pending.finally(() => {
      if (projectBrowse === operation) projectBrowse = null;
      sched.run();
    });
    projectBrowse = operation;
    sched.run();
    return projectBrowse;
  }
  PICK.project = function () {
    const cur = sv('defaultProject'), owner = ctx, section = owner && owner.section, epoch = projectBrowseEpoch;
    const current = () => ctx === owner && owner && owner.alive && owner.section === section && (!section || section.alive) && owner.id === 'general' && epoch === projectBrowseEpoch && M.normPath(M.settings.defaultProject || '') === M.normPath(cur || '');
    const info = defaultWorkspaceState();
    const items = [{ browse: true, title: '选择文件夹…', desc: '打开系统文件夹选择器', icon: MH.icon('folder') },
      { value: null, title: '应用默认文件夹', desc: !cur && info && info.status === 'ready' ? info.path : '首次使用自动创建，也可随时选择其他位置', icon: MH.icon('folder'), checked: !cur }]
      .concat(M.projects.map((p) => ({ value: p.path, title: p.label || MH.basename(p.path), desc: p.path, icon: MH.icon('folder'), checked: !!cur && M.normPath(cur) === M.normPath(p.path), keywords: p.path })));
    if (info && info.status === 'error') items.push({ retryWorkspace: true, title: '重新读取默认位置', desc: '暂未确认默认目录；也可直接选择文件夹', icon: MH.icon('refresh') });
    return { label: '默认项目', items, width: 380, onSelect: (v, item) => {
      if (!current()) return;
      if (item && item.browse) return chooseDefaultProjectFolder();
      if (item && item.retryWorkspace) return loadDefaultWorkspace(true);
      if (v !== cur) {
        return Promise.resolve(patch({ defaultProject: v }, null, { guard: current })).then(() => {
          if (MH.state && MH.state.compose) {
            delete MH.state.compose.project;
            delete MH.state.compose.projectExplicit;
            if (!MH.state.compose.targetExplicit) delete MH.state.compose.target;
            if (typeof MH.save === 'function') MH.save();
          }
          if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'defaultProject', value: v });
        });
      }
    } };
  };

  function engineItems(cur) {
    const list = installedAgents();
    const pi = M.connection('pi');
    if (pi && pi.protocol === 'pi-sdk' && !list.some((a) => a.id === 'pi')) list.push(agentInfo(pi));
    const items = list.map((a) => ({
      value: a.id, title: a.name, icon: MH.tile(a.id, 20, a.enabled && (!a.embedded || a.found === true) ? '' : 'is-offline'), checked: cur === a.id, disabled: !a.enabled || a.embedded && a.found !== true,
      desc: !a.enabled ? '已停用，可在「智能体」里启用' : a.embedded && a.found !== true ? a.found === false ? 'Pi 内嵌运行环境未就绪' : 'Pi 内嵌运行环境待检测'
        : [a.provider, a.version, a.state === 'login' ? '需要登录' : ''].filter(Boolean).join(' · ')
    }));
    if (cur && !list.some((a) => a.id === cur)) items.push({ value: cur, title: MH.engineName(cur), desc: cur === 'pi' ? 'Pi 内嵌运行环境待检测' : '未安装', icon: MH.tile(cur, 20, 'is-offline'), checked: true, disabled: true });
    return items;
  }
  PICK.engine = function (el) {
    const scope = el.dataset.scope;
    if (scope === 'project') {
      const id = el.dataset.id;
      const cur = pjv(id, 'engine');
      const items = [{
        value: null, title: '跟随全局设置', icon: MH.icon('circle-dashed'), checked: !cur,
        desc: '使用「通用」里的默认智能体'
      }].concat(engineItems(cur));
      return {
        label: '项目默认智能体',
        items,
        onSelect: (v) => {
          if (!items.some((item) => item.value === v && !item.disabled) || v === cur) return;
          const curMode = pjv(id, 'executionMode');
          let mode = v === null
            ? null
            : v === 'dsh'
              ? 'native'
              : (curMode && curMode !== 'native' ? M.normalizeExecutionMode(v, curMode) : null);
          if (v && v !== 'dsh' && mode && typeof M.executionModes === 'function' && !M.executionModes(v).includes(mode)) {
            mode = null;
          }
          Promise.resolve(patchProj(id, { defaults: { engine: v, executionMode: mode } }, { ['pj:' + id + ':engine']: v, ['pj:' + id + ':executionMode']: mode })).then(() => {
            const editedProj = typeof projectById === 'function' ? projectById(id) : null;
            const compose = MH.state && MH.state.compose;
            const normP = (p) => (M && typeof M.normPath === 'function' ? M.normPath(p || '') : String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());
            const activePath = compose && (compose.project || (M.settings && M.settings.defaultProject) || (M.projects && M.projects[0] && M.projects[0].path) || '');
            if (compose && editedProj && editedProj.path && activePath && normP(editedProj.path) === normP(activePath)) {
              let dirty = false;
              if (!compose.targetExplicit && Object.hasOwn(compose, 'target')) {
                delete compose.target;
                dirty = true;
              }
              if (compose.prefs && typeof compose.prefs === 'object') {
                [cur, v].filter(Boolean).forEach((eng) => {
                  if (compose.prefs[eng] && typeof compose.prefs[eng] === 'object' && !compose.prefs[eng].modeExplicit && Object.hasOwn(compose.prefs[eng], 'mode')) {
                    delete compose.prefs[eng].mode;
                    dirty = true;
                  }
                });
              }
              if (dirty && typeof MH.save === 'function') MH.save();
            }
            if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'projectDefaults', projectId: id });
          }, () => {});
        }
      };
    }
    const cur = sv('defaultEngine');
    return {
      label: '默认智能体', items: engineItems(cur),
      onSelect: (v) => {
        if (!v || v === cur) return;
        const compose = MH.state && MH.state.compose;
        if (compose && typeof compose === 'object') {
          delete compose.target;
          delete compose.targetExplicit;
          if (compose.prefs && compose.prefs[v] && typeof compose.prefs[v] === 'object') {
            delete compose.prefs[v].model;
            delete compose.prefs[v].modelExplicit;
            delete compose.prefs[v].effort;
            delete compose.prefs[v].effortExplicit;
          }
          if (typeof MH.save === 'function') MH.save();
        }
        // 模型和强度属于具体智能体，换智能体时一并重置
        Promise.resolve(patch({ defaultEngine: v, defaultModel: null, defaultEffort: null })).then(() => {
          if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'defaultEngine', value: v });
        }, () => {});
      }
    };
  };

  PICK.model = function (el) {
    const engine = el.dataset.engine, scope = el.dataset.scope;
    if (needCatalog(el, engine)) return null;
    const c = CAT[engine];
    const cur = scope === 'agent' ? adv(engine, 'model') : sv('defaultModel');
    const native = c.currentModel ? modelName(engine, c.currentModel) : '';
    const items = [{
      value: null, title: '不指定', icon: MH.icon('circle-dashed'), checked: !cur,
      desc: scope === 'agent' ? '沿用任务、项目或全局设置；都没有时用命令行自己的配置' + (native ? '（当前 ' + native + '）' : '')
        : '使用' + MH.engineName(engine) + '命令行自己的配置' + (native ? '（当前 ' + native + '）' : '')
    }];
    if (!c.models.length) items.push.apply(items, catalogErrorItems(engine));
    c.models.forEach((m) => items.push({
      value: m.id, title: m.name || m.id, desc: m.description || '', checked: cur === m.id || cur === m.model,
      meta: m.isDefault ? '默认' : '', keywords: m.id
    }));
    if (cur && !findModel(engine, cur) && c.models.length) items.push({ value: cur, title: cur, desc: '不在当前模型目录里', checked: true, disabled: true });
    return {
      label: MH.engineName(engine) + ' 的模型', items, width: 360, placeholder: '搜索模型',
      retry: () => { loadCatalog(engine, true, true); },
      onSelect: (v) => {
        if (v === cur) return;
        const effortKey = scope === 'agent' ? adv(engine, 'effort') : sv('defaultEffort');
        const m = findModel(engine, v) || catalogModel(engine, null);
        const keep = effortKey && effortsOf(m).includes(effortKey);
        const prefs = MH.state && MH.state.compose && MH.state.compose.prefs;
        if (prefs && prefs[engine] && typeof prefs[engine] === 'object') {
          delete prefs[engine].model;
          delete prefs[engine].modelExplicit;
          if (!keep) {
            delete prefs[engine].effort;
            delete prefs[engine].effortExplicit;
          }
          if (typeof MH.save === 'function') MH.save();
        }
        if (scope === 'agent') {
          Promise.resolve(patchAgent(engine, keep ? { model: v } : { model: v, effort: null })).then(() => {
            if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'agentModel', engine, value: v });
          }, () => {});
        } else {
          Promise.resolve(patch(keep ? { defaultModel: v } : { defaultModel: v, defaultEffort: null })).then(() => {
            if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'defaultModel', engine, value: v });
          }, () => {});
        }
      }
    };
  };

  PICK.effort = function (el) {
    const engine = el.dataset.engine, scope = el.dataset.scope;
    if (needCatalog(el, engine)) return null;
    const c = CAT[engine];
    const modelId = scope === 'agent' ? adv(engine, 'model') : sv('defaultModel');
    const cur = scope === 'agent' ? adv(engine, 'effort') : sv('defaultEffort');
    const m = modelId ? findModel(engine, modelId) : catalogModel(engine, null);
    const list = effortsOf(m);
    const items = [{
      value: null, title: '默认', icon: MH.icon('circle-dashed'), checked: !cur,
      desc: m && m.defaultEffort ? (m.name || m.id) + ' 的默认强度：' + MH.effortLabel(m.defaultEffort) : '使用命令行自己的配置'
    }];
    if (!c.models.length) items.push.apply(items, catalogErrorItems(engine));
    list.forEach((e) => items.push({ value: e, title: MH.effortLabel(e), meta: MH.effortLabel(e) !== e ? esc(e) : '', checked: cur === e }));
    if (c.models.length && !list.length) items.push({ title: m ? '这个模型没有可选的思考强度' : '已选模型不在当前目录中，请重新选择', disabled: true });
    if (cur && !list.includes(cur)) items.push({ value: cur, title: MH.effortLabel(cur), desc: '当前模型不支持', checked: true, disabled: true });
    return {
      label: '思考强度', items, width: 300, retry: () => { loadCatalog(engine, true, true); },
      onSelect: (v) => {
        if (v === cur) return;
        const prefs = MH.state && MH.state.compose && MH.state.compose.prefs;
        if (prefs && prefs[engine] && typeof prefs[engine] === 'object') {
          delete prefs[engine].effort;
          delete prefs[engine].effortExplicit;
          if (typeof MH.save === 'function') MH.save();
        }
        if (scope === 'agent') {
          Promise.resolve(patchAgent(engine, { effort: v })).then(() => {
            if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'agentEffort', engine, value: v });
          }, () => {});
        } else {
          Promise.resolve(patch({ defaultEffort: v })).then(() => {
            if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'defaultEffort', engine, value: v });
          }, () => {});
        }
      }
    };
  };

  const MODES = ['project', 'full'];
  PICK.mode = function (el) {
    const scope = el.dataset.scope, id = el.dataset.id;
    const engine = scope === 'agent' ? id : scope === 'project' ? pjv(id, 'engine') : null;
    const saved = scope === 'agent' ? adv(id, 'executionMode') : scope === 'project' ? pjv(id, 'executionMode') : sv('executionMode');
    const cur = saved || scope === 'global' ? M.normalizeExecutionMode(engine, saved) : saved;
    const items = [];
    if (scope !== 'global' && engine !== 'dsh') {
      items.push({
        value: null, title: '跟随全局设置', icon: MH.icon('circle-dashed'), checked: !cur,
        desc: '当前为「' + MH.modeLabel(M.normalizeExecutionMode(engine, sv('executionMode'))) + '」'
      });
    }
    (engine === 'dsh' ? ['native'] : MODES).forEach((m) => items.push({ value: m, title: MH.MODE_INFO[m].label, desc: MH.MODE_INFO[m].desc, icon: MH.icon(MH.MODE_INFO[m].icon), checked: engine === 'dsh' || cur === m,
      disabled: !!(engine && !M.executionModes(engine).includes(m)) }));
    return {
      label: '执行模式', items, width: 340,
      onSelect: (v) => {
        if (!items.some(item => item.value === v && !item.disabled) || v === cur) return;
        const apply = () => {
          if (scope === 'agent') patchAgent(id, { executionMode: v }).catch(() => {});
          else if (scope === 'project') {
            Promise.resolve(patchProj(id, { defaults: { executionMode: v } }, { ['pj:' + id + ':executionMode']: v })).then(() => {
              const editedProj = typeof projectById === 'function' ? projectById(id) : null;
              const compose = MH.state && MH.state.compose;
              const normP = (p) => (M && typeof M.normPath === 'function' ? M.normPath(p || '') : String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());
              const activePath = compose && (compose.project || (M.settings && M.settings.defaultProject) || (M.projects && M.projects[0] && M.projects[0].path) || '');
              if (compose && editedProj && editedProj.path && activePath && normP(editedProj.path) === normP(activePath)) {
                if (engine && compose.prefs && compose.prefs[engine] && typeof compose.prefs[engine] === 'object' && !compose.prefs[engine].modeExplicit && Object.hasOwn(compose.prefs[engine], 'mode')) {
                  delete compose.prefs[engine].mode;
                  if (typeof MH.save === 'function') MH.save();
                }
              }
              if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'projectDefaults', projectId: id });
            }, () => {});
          }
          else {
            const prefs = MH.state && MH.state.compose && MH.state.compose.prefs;
            if (prefs && typeof prefs === 'object') {
              Object.keys(prefs).forEach((k) => {
                if (prefs[k] && typeof prefs[k] === 'object') {
                  delete prefs[k].mode;
                  delete prefs[k].modeExplicit;
                }
              });
              if (typeof MH.save === 'function') MH.save();
            }
            Promise.resolve(patch({ executionMode: v })).then(() => {
              if (typeof MH.emit === 'function') MH.emit('prefs:global-perm', v);
            }, () => {});
          }
        };
        if (v === 'full') {
          K.confirm({
            title: '默认使用「完全访问」？', danger: true, ok: '使用完全访问',
            desc: '之后发起的任务会跳过逐项审批，直接修改文件和运行命令。只在可信的项目里使用。',
            onOk: apply
          });
        } else apply();
      }
    };
  };

  /* =====================================================================
     事件：开关、分段、输入框
     ===================================================================== */
  A['st-toggle'] = function (el) {
    const key = el.dataset.setting;
    const next = el.getAttribute('aria-checked') !== 'true';
    el.setAttribute('aria-checked', String(next));
    patch({ [key]: next }).catch(() => {});
  };
  A['st-agent-def'] = function (el) {
    const engine = el.dataset.id, field = el.dataset.setting;
    const next = el.getAttribute('aria-checked') !== 'true';
    el.setAttribute('aria-checked', String(next));
    patchAgent(engine, { [field]: next }).catch(() => {});
  };
  A['st-style'] = function (el) {
    const engine = el.dataset.id;
    if (adv(engine, 'outputStyle') === el.dataset.value) return;
    K.pressSeg(el);
    patchAgent(engine, { outputStyle: el.dataset.value }).catch(() => {});
  };
  A['st-theme'] = function (el) { K.pressSeg(el); sched.touch(); MH.setTheme(el.dataset.value); sched.run(); };
  A['st-surface'] = function (el) { K.pressSeg(el); sched.touch(); if (MH.setSurface) MH.setSurface(el.dataset.value); sched.run(); };
  A['st-accent'] = function (el) { K.pressSeg(el); sched.touch(); if (MH.setAccent) MH.setAccent(el.dataset.value); sched.run(); };
  A['st-local'] = function (el) {
    K.pressSeg(el);
    MH.state[el.dataset.pref] = el.dataset.value;
    MH.save();
    MH.applyTheme();
    sched.touch();
    sched.run();
  };
  A['st-local-toggle'] = function (el) {
    const pref = el.dataset.pref || el.dataset.setting;
    const next = el.getAttribute('aria-checked') !== 'true';
    el.setAttribute('aria-checked', String(next));
    if (pref === 'showComposerSshButton' && typeof MH.setShowComposerSshButton === 'function') {
      MH.setShowComposerSshButton(next);
    } else if (pref === 'showComposerPermButton' && typeof MH.setShowComposerPermButton === 'function') {
      MH.setShowComposerPermButton(next);
    } else if (MH.state) {
      MH.state[pref] = next;
      if (typeof MH.save === 'function') MH.save();
      if (typeof MH.emit === 'function') MH.emit('settings');
    }
    sched.touch();
    sched.run();
  };
  A['st-sendkey'] = function (el) {
    if (sv('sendKey') === el.dataset.value) return;
    K.pressSeg(el);
    patch({ sendKey: el.dataset.value }).catch(() => {});
  };
  A['st-intelligent-ui'] = function (el) {
    const val = el.dataset.value;
    if (!['auto', 'on_demand', 'plain'].includes(val)) return;
    if ((sv('intelligentUiMode') || 'auto') === val) return;
    K.pressSeg(el);
    patch({ intelligentUiMode: val }).catch(() => {});
  };
  let syncingGlobalPerm = false;
  function listPermissionOverrides(globalMode) {
    const out = [];
    const seenAgents = new Set();
    const adMap = (M.settings && M.settings.agentDefaults) || {};
    Object.keys(adMap).forEach((eng) => {
      if (!eng || eng === 'dsh') return;
      const cur = adv(eng, 'executionMode');
      if (!cur) return;
      const norm = M.normalizeExecutionMode(eng, cur);
      if (norm !== globalMode) {
        seenAgents.add(eng);
        out.push({ kind: 'agent', id: eng, label: MH.engineName(eng), mode: norm });
      }
    });
    const projects = Array.isArray(M.projects) ? M.projects : [];
    projects.forEach((p) => {
      if (!p || p.archived || !p.id) return;
      const pEngine = pjv(p.id, 'engine');
      if (pEngine === 'dsh') return;
      const cur = pjv(p.id, 'executionMode');
      if (!cur) return;
      const norm = M.normalizeExecutionMode(pEngine, cur);
      if (norm !== globalMode) {
        const label = p.label || (typeof MH.basename === 'function' ? MH.basename(p.path) : p.path) || p.id;
        out.push({ kind: 'project', id: p.id, label, engine: pEngine || null, mode: norm });
      }
    });
    const spaces = MH.spaces && typeof MH.spaces.list === 'function' ? MH.spaces.list() : [];
    (Array.isArray(spaces) ? spaces : []).forEach((sp) => {
      if (!sp || !sp.id) return;
      (Array.isArray(sp.members) ? sp.members : []).forEach((m) => {
        if (!m || !m.id || !m.engine || m.engine === 'dsh') return;
        const norm = M.normalizeExecutionMode(m.engine, m.executionMode);
        if (norm !== globalMode) {
          out.push({
            kind: 'member',
            spaceId: sp.id,
            spaceName: sp.name || sp.id,
            memberId: m.id,
            label: (sp.name || '团队') + ' · ' + (m.name || MH.engineName(m.engine)),
            engine: m.engine,
            mode: norm
          });
        }
      });
    });
    return out;
  }
  A['st-sync-global-perm'] = async function () {
    if (syncingGlobalPerm) return;
    const globalMode = M.normalizeExecutionMode(sv('defaultEngine'), sv('executionMode'));
    const overrides = listPermissionOverrides(globalMode);
    if (!overrides.length) return;
    syncingGlobalPerm = true;
    sched.touch();
    sched.run();
    try {
      const agentPatch = {};
      const agentMarks = {};
      overrides.filter((o) => o.kind === 'agent').forEach((o) => {
        agentPatch[o.id] = { executionMode: null };
        agentMarks['ad:' + o.id + ':executionMode'] = null;
      });
      if (Object.keys(agentPatch).length) {
        await patch({ agentDefaults: agentPatch }, agentMarks);
      }
      const projOverrides = overrides.filter((o) => o.kind === 'project');
      let skipped = 0;
      for (const o of projOverrides) {
        const supported = !o.engine || typeof M.executionModes !== 'function' || M.executionModes(o.engine).includes(globalMode);
        if (!supported) { skipped++; continue; }
        await patchProj(o.id, { defaults: { executionMode: null } }, { ['pj:' + o.id + ':executionMode']: null });
        if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'projectDefaults', projectId: o.id });
      }
      const memberOverrides = overrides.filter((o) => o.kind === 'member');
      if (memberOverrides.length && MH.spaces && typeof MH.spaces.patch === 'function' && typeof MH.spaces.byId === 'function') {
        const bySpace = new Map();
        memberOverrides.forEach((o) => {
          if (!bySpace.has(o.spaceId)) bySpace.set(o.spaceId, new Set());
          bySpace.get(o.spaceId).add(o.memberId);
        });
        for (const [spaceId, memberIds] of bySpace.entries()) {
          const live = MH.spaces.byId(spaceId);
          if (!live || !Array.isArray(live.members)) continue;
          let changed = false;
          const nextMembers = live.members.map((m) => {
            if (!m || !memberIds.has(m.id)) return m;
            const supported = !m.engine || typeof M.executionModes !== 'function' || M.executionModes(m.engine).includes(globalMode);
            if (!supported) { skipped++; return m; }
            changed = true;
            return Object.assign({}, m, { executionMode: globalMode });
          });
          if (changed) {
            await MH.spaces.patch(spaceId, { members: nextMembers, expectedRevision: live.revision });
          }
        }
      }
      const prefs = MH.state && MH.state.compose && MH.state.compose.prefs;
      if (prefs && typeof prefs === 'object') {
        Object.keys(prefs).forEach((k) => {
          if (prefs[k] && typeof prefs[k] === 'object') {
            delete prefs[k].mode;
            delete prefs[k].modeExplicit;
          }
        });
        if (typeof MH.save === 'function') MH.save();
      }
      if (typeof MH.emit === 'function') MH.emit('prefs:global-perm', globalMode);
      if (typeof MH.toast === 'function') {
        MH.toast(
          skipped
            ? '已同步支持该权限的单独设置，另有 ' + skipped + ' 项的引擎不支持「' + MH.modeLabel(globalMode) + '」'
            : '已将所有单独权限同步为全局默认「' + MH.modeLabel(globalMode) + '」',
          { icon: 'check-circle' }
        );
      }
    } catch (_) {
      // patch / patchProj 已弹错误提示
    } finally {
      syncingGlobalPerm = false;
      sched.run();
    }
  };
  let desktopPrefs = { closeBehavior: 'ask' };
  A['st-desktop-close'] = function (el) {
    const next = el.dataset.value;
    if (!next || desktopPrefs.closeBehavior === next) return;
    const prev = desktopPrefs.closeBehavior;
    K.pressSeg(el);
    desktopPrefs = Object.assign({}, desktopPrefs, { closeBehavior: next });
    sched.touch();
    sched.run();
    if (window.mhDesktop && typeof window.mhDesktop.setPrefs === 'function') {
      window.mhDesktop.setPrefs({ closeBehavior: next }).then((saved) => {
        if (saved && saved.closeBehavior) desktopPrefs = Object.assign({}, desktopPrefs, saved);
        sched.run();
      }).catch(() => {
        desktopPrefs = Object.assign({}, desktopPrefs, { closeBehavior: prev });
        paint.invalidate('desktop');
        sched.run();
      });
    }
  };

  let ignoreTimer = null;
  function saveIgnore(el) {
    clearTimeout(ignoreTimer);
    const v = el.value.replace(/\r\n/g, '\n').slice(0, 4000);
    if (v === (M.settings.gitignoreExtra || '')) return;
    patch({ gitignoreExtra: v }).then(() => flashSaved('ignore'), () => {});
  }
  function saveNumber(el) {
    const raw = Number(String(el.value).replace(/[,\s]/g, ''));
    const cur = M.settings.contextMaxChars;
    if (!isFinite(raw) || raw <= 0) { el.value = cur; return; }
    const v = Math.max(1024, Math.min(1000000, Math.floor(raw)));
    el.value = v;
    if (v === cur) return;
    patch({ contextMaxChars: v }).then(() => flashSaved('ctxmax'), () => {});
  }
  function saveProjectLabel(el) {
    const id = el.dataset.id;
    const p = projectById(id);
    const v = el.value.trim().slice(0, 80);
    if (!p) return;
    if (!v) { el.value = p.label; return; }
    if (v === p.label) return;
    patchProj(id, { label: v }, { ['pj:' + id + ':label']: v }).then(() => flashSaved('pname'), () => {});
  }
  /** 文本类设置保存后在旁边短暂显示「已保存」（等局部刷新结束后再加，避免被替换掉） */
  function flashSaved(key) {
    setTimeout(() => {
      const tag = ctx && ctx.host.querySelector('[data-saved="' + key + '"]');
      if (!tag) return;
      tag.classList.remove('is-on');
      void tag.offsetWidth;
      tag.classList.add('is-on');
    }, 340);
  }
  /** 离开页面前保存还没提交的文本修改 */
  function flushInputs(host) {
    const ta = host.querySelector('[data-text="gitignoreExtra"]');
    if (ta && ignoreTimer) saveIgnore(ta);
    const ae = document.activeElement;
    if (ae && host.contains(ae)) {
      if (ae.matches('[data-num="contextMaxChars"]')) saveNumber(ae);
      else if (ae.matches('[data-num="codexCompact"], [data-num="agentCompact"]')) saveAgentCompact(ae);
      else if (ae.matches('[data-num="agentCompactRatio"]')) saveAgentCompactRatio(ae);
      else if (ae.matches('[data-proj-label]')) saveProjectLabel(ae);
    }
  }
  function onChange(e) {
    const el = e.target;
    if (el.matches('[data-runtime-policy]')) A['st-runtime-policy'](el);
    else if (el.matches('[data-engine-limit]')) A['st-engine-limit'](el);
    else if (el.matches('[data-parallel]')) A['st-parallel'](el);
    else if (el.matches('[data-num="contextMaxChars"]')) saveNumber(el);
    else if (el.matches('[data-num="codexCompact"], [data-num="agentCompact"]')) saveAgentCompact(el);
    else if (el.matches('[data-num="agentCompactRatio"]')) saveAgentCompactRatio(el);
    else if (el.matches('[data-text="gitignoreExtra"]')) saveIgnore(el);
    else if (el.matches('[data-proj-label]')) saveProjectLabel(el);
    else if (el.matches('[data-pi-subagent]')) savePiSubagentSelect(el);
  }
  function onInput(e) {
    const el = e.target;
    if (el.matches('[data-st-nav-filter]')) {
      navQuery = el.value || '';
      syncSettingsNav();
      return;
    }
    if (el.matches('[data-pi-context-field]')) readPiContextDraft(el);
    else if (el.matches('[data-num="agentCompact"], [data-num="agentCompactRatio"]')) syncCompactLivePreview(el);
    else if (el.matches('[data-text="gitignoreExtra"]')) {
      const n = el.closest('.st-row') && el.closest('.st-row').querySelector('.st-count');
      if (n) n.textContent = el.value.length + ' / 4000';
      clearTimeout(ignoreTimer);
      ignoreTimer = setTimeout(() => { if (el.isConnected) saveIgnore(el); }, 900);
    }
  }
  function onKey(e) {
    const el = e.target;
    if (el.matches('[data-st-nav-filter]')) {
      if (e.key === 'Escape') {
        if (navQuery) {
          e.preventDefault();
          navQuery = '';
          el.value = '';
          syncSettingsNav();
        }
        return;
      }
      if (e.key === 'Enter' && !e.isComposing) {
        const first = ctx && ctx.host && ctx.host.querySelector('[data-st-nav-list] .st-nav-item');
        if (first) {
          e.preventDefault();
          MH.go(first.getAttribute('href'));
        }
        return;
      }
      return;
    }
    if (e.key === 'Enter' && !e.isComposing && el.tagName === 'INPUT' && el.matches('[data-pi-context-field]')) {
      e.preventDefault();
      savePiContextPolicy();
    } else if (e.key === 'Enter' && !e.isComposing && el.tagName === 'INPUT' && (el.matches('[data-num]') || el.matches('[data-proj-label]'))) {
      e.preventDefault();
      el.blur();
    } else if (e.key === 'Escape' && el.tagName === 'INPUT' && el.matches('[data-proj-label]')) {
      const p = projectById(el.dataset.id);
      if (p) el.value = p.label;
      el.blur();
    }
  }

  /* =====================================================================
     各分区
     ===================================================================== */
  const SECT = {};
  SECT['web-tools'] = {
    groups: () => [head('联网工具', '明确选择网页读取和搜索服务，保存后供模型按能力调用。', null, null, secIcon('web-tools')),
      { key: 'web-tools-config', html: MH.webToolsUI ? MH.webToolsUI.render() : '<section class="st-group"><p role="alert">联网工具设置未加载，请刷新页面。</p></section>' }]
  };
  SECT.voice = {
    groups: () => [head('语音输入', '按需插拔本地离线实时流式语音插件（sherpa-onnx + Streaming Paraformer），也支持 OpenAI 兼容接口。', null, null, secIcon('voice')),
      { key: 'voice-settings', html: MH.voiceSettingsUI ? MH.voiceSettingsUI.render() : '<section class="st-group"><p role="alert">语音输入设置未加载，请刷新页面。</p></section>' }],
    mount: c => { if (MH.voiceSettingsUI) c.offs.push(MH.voiceSettingsUI.mount(c.host)); }
  };
  SECT['revert-recovery'] = {
    groups: () => [head('撤销恢复', '核对未完成的文件撤销与保存记录。', null, null, secIcon('revert-recovery')),
      { key: 'revert-recovery', html: MH.revertRecoveryUI ? MH.revertRecoveryUI.render() : '<section class="st-group"><p role="alert">撤销恢复设置未加载，请刷新页面。</p></section>' }],
    mount: c => { if (MH.revertRecoveryUI) c.offs.push(MH.revertRecoveryUI.mount(c.host)); }
  };
  // 设置目录只提供跳转别名；技能库仍由现有 integrations 页面维护。
  SECT.library = {
    groups: () => [K.head('技能库', '正在打开技能库…')],
    mount: () => MH.go('#/integrations', { replace: true })
  };
  SECT['model-sources'] = {
    groups: () => [{ key: 'model-sources', html: MH.modelSourcesSettings.render() }],
    mount: (c) => c.offs.push(MH.modelSourcesSettings.mount(c.host.querySelector('[data-model-sources]')))
  };
  SECT.remote = {
    groups: () => [{ key: 'remote', html: MH.remoteSettings.render() }],
    mount: (c) => c.offs.push(MH.remoteSettings.mount(c.host.querySelector('[data-remote-settings]')))
  };

  /* ---------------------------- 通用 ---------------------------- */
  /** 外观缩略图：一扇小窗口（侧栏、标题条、两行字、一个强调色按钮）；跟随系统是左浅右深各一半 */
  function themeWin(cls) {
    return '<span class="st-tw' + (cls ? ' ' + cls : '') + '"><i class="st-tw-side"></i><i class="st-tw-dot"></i><i class="st-tw-bar"></i><i class="st-tw-l1"></i><i class="st-tw-l2"></i><i class="st-tw-btn"></i></span>';
  }
  function themePicker(cur) {
    const opt = (v, label) => '<button class="st-theme" type="button" data-action="st-theme" data-value="' + v + '" data-k="theme-' + v + '" aria-pressed="' + (cur === v) + '">' +
      '<span class="st-thumb is-' + v + '" aria-hidden="true">' + (v === 'system' ? themeWin('is-light') + themeWin('is-dark') : themeWin('is-' + v)) + '</span>' +
      '<span class="st-theme-label">' + esc(label) + '</span></button>';
    return '<div class="st-themes" role="group" aria-labelledby="lb-theme">' + opt('system', '跟随系统') + opt('light', '浅色') + opt('dark', '深色') + '</div>';
  }
  function accentPicker(cur) {
    const active = /^(ember|copper|solar)$/.test(cur) ? cur : 'ember';
    const opts = [
      { id: 'ember', label: '暮陶暖铜', color: '#c9784e' },
      { id: 'copper', label: '烟熏古铜', color: '#b8745e' },
      { id: 'solar', label: '香槟暖金', color: '#cc9254' }
    ];
    return '<div class="st-accents" role="group" aria-labelledby="lb-accent">' + opts.map((o) =>
      '<button class="st-accent-btn" type="button" data-action="st-accent" data-value="' + o.id + '" data-k="accent-' + o.id + '" aria-pressed="' + (active === o.id) + '">' +
      '<i class="st-accent-dot" style="background:' + o.color + '"></i><span>' + esc(o.label) + '</span></button>').join('') + '</div>';
  }
  SECT.general = {
    groups() {
      const g = [head('通用', '外观、新任务的默认值和输入方式。改动立即生效。', null, null, secIcon('general'))];
      g.push(card('look', {
        title: '外观',
        rows: [
          row('theme', '主题', '深色为深空曜石灰，浅色为银瓷/素纸中性底色', themePicker(MH.state.theme), { cls: 'is-tall st-theme-row' }),
          row('surface', '界面风格', '润瓷微光采用悬浮卡片与光学层次，素纸画廊采用温润平铺排版',
            seg('surface', [{ value: 'cupertino', label: '润瓷微光' }, { value: 'editorial', label: '素纸画廊' }, { value: 'classic', label: '经典中性' }], MH.state.surface || 'cupertino', 'st-surface')),
          row('accent', '点睛色阶', '低饱和暖铜色阶，仅用于主按钮、核心指示与图表点睛', accentPicker(MH.state.accent)),
          row('density', '界面密度', '紧凑会缩小界面文字和留白，对话正文不变',
            seg('density', [{ value: 'comfortable', label: '舒适' }, { value: 'compact', label: '紧凑' }], MH.state.density, 'st-local', ' data-pref="density"')),
          row('motion', '动态效果', '减少后只保留淡入淡出，去掉位移和缩放',
            seg('motion', [{ value: 'system', label: '跟随系统' }, { value: 'reduced', label: '减少' }, { value: 'full', label: '完整' }], MH.state.motion, 'st-local', ' data-pref="motion"')),
          row('pressEffects', '按压反馈', '按下按钮时轻轻缩小', sw('pressEffects', sv('pressEffects') !== false, { described: true })),
          row('highContrast', '增强对比度', '加深分隔线、边框和次要文字', sw('highContrast', !!sv('highContrast'), { described: true }))
        ],
        foot: '点睛色阶、界面密度和动态效果保存在本机浏览器；主题会同步到本机服务。'
      }));

      const uiMode = ['auto', 'on_demand', 'plain'].includes(sv('intelligentUiMode')) ? sv('intelligentUiMode') : 'auto';
      const uiModeDesc = uiMode === 'plain'
        ? '简洁纯文本：关闭交互界面提示，已有的 ui 代码块默认折叠为源码，可按需一键展开'
        : uiMode === 'on_demand'
          ? '仅按需生成：只有当你明确要求计算器、对比卡片或交互表单时，AI 才嵌入可交互界面'
          : '自动（推荐）：跨全部 AI 引擎在参数测算、方案对比、决策表单与分步导览场景中自动嵌入可交互卡片，普通问答保持简洁纯文本';
      g.push(card('intelligent-ui', {
        title: '智能交互界面（Intelligent UI）',
        rows: [
          row(
            'intelligentUiMode',
            '回复交互界面模式',
            esc(uiModeDesc),
            seg('intelligentUiMode', [
              { value: 'auto', label: '自动（推荐）' },
              { value: 'on_demand', label: '仅按需生成' },
              { value: 'plain', label: '简洁纯文本' }
            ], uiMode, 'st-intelligent-ui')
          )
        ],
        foot: '交互卡片的计算与状态全程在本机零 eval 安全解析，点击卡片动作按钮只会在你亲自点击时将结果填入输入框。'
      }));

      const projPath = sv('defaultProject');
      const proj = projPath ? M.project(projPath) : null;
      const workspace = defaultWorkspaceState();
      const workspacePath = workspace && workspace.status === 'ready' ? workspace.path : projPath;
      const workspaceDesc = workspace && workspace.status === 'error' ? '默认位置暂未确认，可选择文件夹修改'
        : workspacePath ? esc(workspacePath) + (projPath ? ' · 用于新任务' : ' · 首次使用自动创建') : '正在读取默认位置；首次使用自动创建，可选择文件夹修改';
      const engine = sv('defaultEngine') || 'codex';
      const cat = CAT[engine];
      const model = sv('defaultModel');
      const effort = sv('defaultEffort');
      const mode = M.normalizeExecutionMode(sv('defaultEngine'), sv('executionMode'));
      const modeInfo = MH.MODE_INFO[mode] || MH.MODE_INFO['read-only'];
      const modeIconName = mode === 'full' ? 'unlock' : (modeInfo.icon || 'shield');
      const permOverrides = typeof listPermissionOverrides === 'function' ? listPermissionOverrides(mode) : [];
      const permOverrideRow = permOverrides.length
        ? '<div class="st-row st-perm-override-row" data-k="perm-overrides">' +
          '<div class="st-row-main"><div class="st-perm-override-note">' + MH.icon('info', 'ic-xs') +
          '<span>以下单独设置仍会覆盖全局权限：' + esc(permOverrides.map((o) => (o.kind === 'member' ? '团队成员「' + o.label + '」' : o.kind === 'project' ? '项目「' + o.label + '」' : o.label) + '（' + MH.modeLabel(o.mode) + '）').join('、')) + '</span></div></div>' +
          '<div class="st-row-ctrl">' +
          '<button class="btn btn-secondary btn-sm" type="button" data-action="st-sync-global-perm" data-k="sync-global-perm"' + (syncingGlobalPerm ? ' disabled' : '') + '>' +
          (syncingGlobalPerm ? '<span class="spinner"></span>正在同步…' : '同步为全局权限') +
          '</button></div></div>'
        : '';
      const busy = !!(cat && cat.status === 'loading');
      g.push(card('defaults', {
        title: '新任务的默认值',
        rows: [
          row('memory', '全局提示词与记忆', '选择应用范围，审核智能体提炼的偏好和事实',
            '<a class="btn btn-secondary" href="#/memory/prompts">管理提示词与记忆</a>'),
          row('defproj', '默认项目文件夹', workspaceDesc,
            picker('defproj', 'project', projPath ? esc(proj ? proj.label : MH.basename(projPath)) : '应用默认文件夹', { icon: MH.icon('folder', 'st-picker-ic'), tip: workspacePath || '', busy: !!projectBrowse, disabled: !!projectBrowse })),
          row('defengine', '默认智能体', '新任务默认交给它',
            picker('defengine', 'engine', esc(MH.engineName(engine)), { icon: MH.tile(engine, 16), data: ' data-scope="global"' })),
          row('agentprefs', '按智能体设置默认值', '分别设置模型、思考强度、权限和上下文压缩。对话中可另选模型与权限。',
            '<a class="btn btn-secondary" href="#/settings/agents">选择智能体</a>'),
          engine === 'pi' ? row('defmodel', '模型与思考强度', '为 Pi 选择默认来源、模型和强度', '<a class="btn btn-secondary" href="#/settings/agents/pi">设置 Pi 默认值</a>') : row('defmodel', '通用备用模型', '仅在默认智能体未指定模型时使用，切换默认智能体时重置',
            picker('defmodel', 'model', model ? esc(modelName(engine, model)) : '不指定', { data: ' data-scope="global" data-engine="' + esc(engine) + '"', busy })),
          engine === 'pi' ? '' : row('defeffort', '通用思考强度', '智能体单独指定的档位优先',
            picker('defeffort', 'effort', effort ? esc(MH.effortLabel(effort)) : '默认', { data: ' data-scope="global" data-engine="' + esc(engine) + '"', busy })),
          row('defmode', '全局默认访问权限', esc((modeInfo.short || modeInfo.desc) + '；新对话默认沿用此全局规则，DSH 始终由其自身配置控制'),
            picker('defmode', 'mode', esc(MH.modeLabel(mode)), { icon: MH.icon(modeIconName, 'st-picker-ic'), data: ' data-scope="global"' })),
          permOverrideRow
        ],
        foot: '单个智能体或项目里设置的默认值优先于这里；发起任务时的选择又优先于所有默认值。'
      }));

      const sk = sv('sendKey') || 'enter';
      const alt = MH.isMac ? 'cmd-enter' : 'ctrl-enter';
      const opts = [{ value: 'enter', label: 'Enter' }, { value: alt, label: (MH.isMac ? '⌘' : 'Ctrl') + ' Enter' }];
      if (sk !== 'enter' && sk !== alt) opts.push({ value: sk, label: sk === 'cmd-enter' ? '⌘ Enter' : 'Ctrl Enter' });
      const sendDesc = sk === 'enter' ? 'Enter 发送，Shift Enter 换行' : (sk === 'cmd-enter' ? '⌘' : 'Ctrl') + ' Enter 发送，Enter 换行';
      const showPermBtn = Boolean(MH.state && MH.state.showComposerPermButton === true);
      const showSshBtn = Boolean(MH.state && MH.state.showComposerSshButton === true);
      g.push(card('input', {
        title: '输入',
        rows: [
          row('sendKey', '发送消息', esc(sendDesc), seg('sendKey', opts, sk, 'st-sendkey')),
          row('showComposerPermButton', '输入框显示权限切换按钮',
            '关闭时隐藏输入框底栏的「完全访问 / 请求批准」按钮，默认沿用全局权限规则；仍可在「+」菜单中临时切换本对话权限',
            sw('showComposerPermButton', showPermBtn, {
              action: 'st-local-toggle',
              setting: 'showComposerPermButton',
              data: ' data-pref="showComposerPermButton"',
              described: true
            })),
          row('showComposerSshButton', '输入框常驻 SSH 快捷按钮',
            '关闭时保持输入框简洁，仍可通过「+」菜单或输入 /ssh 选择已录入主机',
            sw('showComposerSshButton', showSshBtn, {
              action: 'st-local-toggle',
              setting: 'showComposerSshButton',
              data: ' data-pref="showComposerSshButton"',
              described: true
            }))
        ],
        foot: '输入框常驻按钮偏好保存在本机浏览器；访问权限默认沿用上方「全局默认访问权限」，当前对话已绑定或已附加 SSH 主机时会自动显示 SSH 入口。'
      }));

      if (window.mhDesktop && typeof window.mhDesktop.getPrefs === 'function') {
        const cb = desktopPrefs.closeBehavior || 'ask';
        const packaged = window.mhDesktop.isPackaged === true;
        const quitLabel = packaged ? '退出桌面端' : '完全退出';
        const cbDesc = cb === 'tray'
          ? '点关闭按钮时隐藏主窗口并保留在系统托盘后台运行'
          : cb === 'quit'
            ? (packaged ? '点关闭按钮时退出桌面端，运行中和排队中的任务将继续执行' : '点关闭按钮时直接退出桌面应用')
            : '点关闭按钮时弹窗选择后台运行或' + quitLabel;
        g.push(card('desktop', {
          title: '桌面应用与托盘',
          rows: [
            row('desktopClose', '关闭主窗口时', esc(cbDesc), seg('desktopClose', [
              { value: 'ask', label: '每次询问' },
              { value: 'tray', label: '最小化到托盘' },
              { value: 'quit', label: quitLabel }
            ], cb, 'st-desktop-close'))
          ],
          foot: '最小化到托盘后，点击桌面右下角彗心图标即可随时恢复主窗口；也可在托盘右键菜单里随时切换。'
        }));
      }
      g.push(card('onboarding', {
        title: '新手引导',
        rows: [
          row('reopen-onboarding', '首次使用引导', '重新查看本机隐私承诺、AI 会员凭证扫描、历史对话同步与快速上手要点',
            btn('重新打开新手引导', 'st-open-onboarding', { cls: 'btn-secondary', k: 'open-onboarding' }))
        ]
      }));
      return g;
    },
    mount(c) {
      // The core emits route after mount; metadata stays valid for this owner/default.
      const sec = c.section;
      Promise.resolve().then(() => { if (ctx === c && c.alive && c.section === sec && (!sec || sec.alive)) return loadDefaultWorkspace(); });
      c.offs.push(MH.on('settings', () => loadDefaultWorkspace()));
      c.offs.push(MH.on('spaces', () => sched.run()));
      c.offs.push(() => { if (defaultWorkspaceInfo && defaultWorkspaceInfo.owner === c && defaultWorkspaceInfo.section === sec && defaultWorkspaceInfo.cancel) defaultWorkspaceInfo.cancel(); });
      if (window.mhDesktop && typeof window.mhDesktop.getPrefs === 'function') {
        window.mhDesktop.getPrefs().then((p) => {
          if (!p || ctx !== c || !c.alive || c.section !== sec) return;
          desktopPrefs = Object.assign({ closeBehavior: 'ask' }, p);
          sched.run();
        }).catch(() => {});
        if (typeof window.mhDesktop.onPrefs === 'function') {
          c.offs.push(window.mhDesktop.onPrefs((p) => {
            if (!p || ctx !== c || !c.alive || c.section !== sec) return;
            desktopPrefs = Object.assign({ closeBehavior: 'ask' }, p);
            sched.run();
          }));
        }
      }
    }
  };

  /* ---------------------------- 智能体 ---------------------------- */
  function recheckBtn() {
    return btn(rechecking ? '正在检测' : '重新检测', 'st-recheck', { cls: 'btn-plain', icon: 'refresh', busy: rechecking, k: 'recheck', disabled: rechecking });
  }
  A['st-recheck'] = function () {
    if (rechecking) return;
    rechecking = true;
    sched.run();
    M.refreshConnections(true, { auth: true })
      .then(() => M.refreshHarnesses(true, { auth: true }))
      .then(() => { lastCheck = new Date().toISOString(); harnessErr = null; }, (e) => MH.toast((e && e.message) || '检测失败'))
      .finally(() => {
        rechecking = false;
        if (ctx && ctx.id === 'agents' && ctx.sub && harness(ctx.sub) && harness(ctx.sub).found) loadCatalog(ctx.sub, true);
        sched.run();
      });
  };
  A['st-open-onboarding'] = function () {
    if (typeof MH.openOnboarding === 'function') MH.openOnboarding({ force: true, step: 1, source: 'settings' });
  };
  A['st-harness-retry'] = function () { ensureHarnesses(true); };
  A['st-agent-enable'] = function (el) {
    const id = el.dataset.id;
    const next = el.getAttribute('aria-checked') !== 'true';
    el.setAttribute('aria-checked', String(next));
    const unmark = mark({ ['en:' + id]: next });
    sched.touch();
    serial(() => MH.api.put('/api/connections/' + enc(id), { enabled: next }))
      .then(() => M.refreshConnections())
      .then(() => M.refreshHarnesses())
      .catch((err) => { MH.toast((err && err.message) || '保存失败', { icon: 'alert-circle', duration: 5200 }); paint.invalidate(); })
      .finally(() => { unmark(); sched.run(); });
  };
  /** 调整顺序：平时不显示上下箭头，点组标题旁的「调整顺序」后才出现（类似苹果的编辑模式） */
  let sorting = false;
  A['st-agent-sort'] = function () {
    sorting = !sorting;
    sched.cancel();
    repaint();
  };
  A['st-agent-move'] = function (el) {
    const list = installedAgents();
    const i = list.findIndex((a) => a.id === el.dataset.id);
    const j = i + Number(el.dataset.dir);
    if (i < 0 || j < 0 || j >= list.length) return;
    const ids = list.map((a) => a.id);
    ids.splice(j, 0, ids.splice(i, 1)[0]);
    const rest = (M.harnesses || []).map((h) => h.id).filter((x) => !ids.includes(x));
    const order = ids.concat(rest);
    // 移动后焦点跟着这一行走；到头时换到另一个方向的按钮
    const dir = j === 0 ? 1 : j === list.length - 1 ? -1 : Number(el.dataset.dir);
    patch({ agentOrder: order }, null, { instant: true }).catch(() => {});
    requestAnimationFrame(() => {
      const t = ctx && ctx.host.querySelector('[data-k="' + (dir < 0 ? 'up-' : 'dn-') + CSS.escape(el.dataset.id) + '"]');
      if (t) t.focus({ preventScroll: true });
    });
  };
  A['st-models-retry'] = function (el) { loadCatalog(el.dataset.id, true, true); };
  A['st-agent-check'] = function (el) {
    const id = el.dataset.id;
    if (CHECK[id] && CHECK[id].status === 'loading') return;
    CHECK[id] = { status: 'loading' };
    sched.run();
    MH.api.post('/api/connections/' + enc(id) + '/check', {}).then((r) => {
      CHECK[id] = Object.assign({ status: 'ready', at: new Date().toISOString() }, r);
    }, (e) => { CHECK[id] = { status: 'error', error: (e && e.message) || '检查失败', at: new Date().toISOString() }; })
      .finally(() => sched.run());
  };

  const INST = {};
  function showInstallLog(id) {
    const st = INST[id];
    if (!st) return;
    MH.modal({
      title: MH.engineName(id) + ' 安装日志', desc: st.exitCode != null ? '退出码 ' + st.exitCode : '', width: 680,
      body: '<pre class="st-log">' + esc(st.log || st.error || '没有输出') + '</pre>',
      foot: '<button class="btn btn-secondary" type="button" data-copy-log>复制日志</button><button class="btn btn-primary" type="button" data-close>关闭</button>',
      onMount: (dlg) => {
        dlg.querySelector('[data-copy-log]').addEventListener('click', () => K.copy(st.log || st.error || '').then((ok) => { if (!ok) MH.toast('复制失败'); }));
      }
    });
  }
  function runAgentInstall(a) {
    const id = a.id, name = a.name || MH.engineName(id);
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(id || '')) return;
    if (INST[id] && INST[id].running) return;
    INST[id] = { running: true, done: false, ok: false, log: '', exitCode: null, error: null };
    sched.run();
    MH.api.post('/api/harnesses/' + enc(id) + '/install', {}).then((res) => {
      const ok = !!(res && res.ok && res.found);
      const commandOk = !!(res && (res.commandOk === true || res.ok === true || (res.commandOk == null && res.exitCode === 0)));
      const log = res && typeof res.log === 'string' ? res.log.slice(-8000) : '';
      const exitCode = res && res.exitCode != null ? res.exitCode : null;
      const error = ok ? null : (commandOk
        ? '安装命令已完成，但未检测到命令行工具；可点「重新检测」或查看日志'
        : '安装未成功' + (exitCode != null ? '（退出码 ' + exitCode + '）' : ''));
      INST[id] = { running: false, done: true, ok, log, exitCode, error };
      const refreshConn = typeof M.refreshConnections === 'function' ? M.refreshConnections(true).catch(() => {}) : Promise.resolve();
      const refreshHar = typeof M.refreshHarnesses === 'function' ? M.refreshHarnesses(true).catch(() => {}) : Promise.resolve();
      return Promise.all([refreshConn, refreshHar]).then(() => {
        loadVersions(true);
        if (ok) {
          MH.toast('已安装 ' + name, { icon: 'check-circle' });
          if (ctx && ctx.id === 'agents' && ctx.sub === id) loadCatalog(id, true);
        } else {
          MH.toast(name + '：' + error, { icon: 'alert-circle', action: log ? { label: '查看日志', run: () => showInstallLog(id) } : undefined });
        }
      });
    }, (e) => {
      const msg = (e && e.message) || '安装请求失败';
      INST[id] = { running: false, done: true, ok: false, log: msg, exitCode: null, error: msg };
      MH.toast(name + '：' + msg, { icon: 'alert-circle' });
    }).finally(() => { sched.run(); MH.refreshShell(); });
  }
  A['st-agent-install'] = function (el) {
    const id = el.dataset.id;
    const h = harness(id);
    if (!h) return;
    const a = agentInfo(h);
    if (a.found || !a.installable || a.installing || (INST[id] && INST[id].running)) return;
    K.confirm({
      title: '安装 ' + a.name + '？', ok: '开始安装',
      desc: '会在这台电脑上运行官方安装命令来安装 ' + a.name + ' 的命令行工具。',
      body: (a.installCmd ? '<div style="margin-bottom:10px">' + K.cmd(a.installCmd, '复制安装命令') + '</div>' : '') +
        '<ul class="st-confirm-list">' +
        '<li>需要联网，通常需要一到几分钟。</li>' +
        '<li>安装完成后会自动重新检测本机智能体；失败时可以查看完整日志。</li></ul>',
      onOk: () => runAgentInstall(a)
    });
  };
  A['st-agent-install-log'] = function (el) { showInstallLog(el.dataset.id); };

  const QUOTA_ENGINES = new Set(['codex', 'antigravity', 'grok']);
  let localQuota = null, localQuotaLoading = false, localQuotaError = null;
  function quotaSnapshot() {
    if (MH.usagePeek && typeof MH.usagePeek.quota === 'function') {
      const q = MH.usagePeek.quota();
      if (q && ((q.accounts || []).length || q.fetchedAt)) return q;
    }
    return localQuota;
  }
  function quotaBusy() {
    if (MH.usagePeek && typeof MH.usagePeek.quotaStatus === 'function') return !!MH.usagePeek.quotaStatus().loading;
    return localQuotaLoading;
  }
  function quotaOf(engine) {
    const snap = quotaSnapshot();
    if (!snap || !Array.isArray(snap.accounts)) return null;
    return snap.accounts.find((x) => x && x.engine === engine) || null;
  }
  function loadSettingsQuota(force, engine) {
    if (MH.usagePeek && typeof MH.usagePeek.loadQuota === 'function') {
      return Promise.resolve(MH.usagePeek.loadQuota(!!force, engine)).then((r) => { if (r) localQuota = r; sched.run(); return r; }, () => { sched.run(); });
    }
    if (localQuotaLoading && !force) return Promise.resolve(localQuota);
    localQuotaLoading = true;
    sched.run();
    return MH.api.get('/api/quota' + (force ? '?refresh=1' : '')).then((r) => {
      localQuotaLoading = false;
      localQuota = r || { accounts: [], fetchedAt: null };
      localQuotaError = null;
      MH.emit('quota:updated', localQuota);
      return localQuota;
    }, (err) => {
      localQuotaLoading = false;
      localQuotaError = (err && err.message) || '读取账户额度失败';
      MH.emit('quota:error', localQuotaError);
    }).finally(() => { localQuotaLoading = false; sched.run(); });
  }
  A['st-quota-refresh'] = () => { loadSettingsQuota(true, (ctx && ctx.sub) || undefined); };
  function agentCredParts(a) {
    if (a.id === 'pi') {
      const enabled = (M.modelSources || []).filter((s) => s && s.enabled !== false);
      return { email: '', source: enabled.length ? enabled.length + ' 个 API 模型来源（密钥加密保存）' : '未配置 API 模型来源', summary: enabled.length ? enabled.length + ' 个 API 模型来源' : '' };
    }
    const raw = a.auth && a.auth.detail ? String(a.auth.detail).trim() : '';
    if (!raw) return { email: '', source: '', summary: '' };
    const qh = MH.usagePeek && MH.usagePeek.quotaHelpers;
    if (qh && qh.parseAuthDetail) {
      const p = qh.parseAuthDetail(raw);
      return { email: p.email, source: p.source, summary: [p.email, p.source].filter(Boolean).join(' · ') || p.raw };
    }
    return { email: '', source: raw, summary: raw };
  }
  function agentPlanBadge(id, acc) {
    if (!acc || !MH.planBadge || typeof MH.planBadge.render !== 'function') return '';
    let target = acc;
    if (id === 'antigravity' && MH.agyAccounts && typeof MH.agyAccounts.snapshot === 'function') {
      const snap = MH.agyAccounts.snapshot();
      const list = Array.isArray(snap.accounts) ? snap.accounts : [];
      const accId = acc.accountId ? String(acc.accountId).trim() : '';
      const email = acc.email ? String(acc.email).trim().toLowerCase() : '';
      let matched = null;
      if (accId) matched = list.find((a) => a && a.id === accId) || null;
      if (!matched && email) matched = list.find((a) => a && a.email && String(a.email).trim().toLowerCase() === email) || null;
      if (matched) target = Object.assign({}, acc, matched);
    }
    return MH.planBadge.render(target, { compact: true });
  }
  function agentQuotaChip(id) {
    if (!QUOTA_ENGINES.has(id)) return '';
    const acc = quotaOf(id);
    if (!acc || !acc.available || !Array.isArray(acc.windows) || !acc.windows.length) return '';
    const qh = MH.usagePeek && MH.usagePeek.quotaHelpers;
    const w = acc.windows.find((x) => Number(x.windowDurationMins) === 10080 || x.windowLabel === '7d') || acc.windows[0];
    const info = qh && qh.remainingInfo ? qh.remainingInfo(w) : (() => {
      const rem = w.remainingPercent != null ? Math.round(Number(w.remainingPercent) * 10) / 10 : (w.usedPercent != null ? Math.max(0, Math.round((100 - Number(w.usedPercent)) * 10) / 10) : null);
      const reached = Boolean(w.reached || (rem != null && rem <= 0));
      return { rem, reached, text: rem == null ? '' : reached ? '已用完' : '剩 ' + rem + '%' };
    })();
    const planBadgeHtml = agentPlanBadge(id, acc);
    const remTxt = info.text ? (Number(w.windowDurationMins) === 10080 ? '周' : '') + info.text.replace('剩余 ', '剩 ') : '';
    const parts = [planBadgeHtml ? '' : (acc.planLabel || ''), remTxt].filter(Boolean);
    if (!planBadgeHtml && !parts.length) return '';
    const cls = info.reached ? ' is-err' : (info.rem != null && info.rem <= 15 ? ' is-wait' : '');
    return '<span class="st-agent-qchip' + cls + '">' + MH.icon('gauge', 'ic-xs') + planBadgeHtml + (parts.length ? '<span>' + esc(parts.join(' · ')) + '</span>' : '') + '</span>';
  }
  function agentQuotaCard(a) {
    const acc = quotaOf(a.id);
    const snap = quotaSnapshot();
    const busy = quotaBusy();
    const qh = MH.usagePeek && MH.usagePeek.quotaHelpers;
    const action = '<button class="icon-btn icon-btn-sm" type="button" data-action="st-quota-refresh" data-k="qrefresh-' + esc(a.id) + '" data-tip="重新查询账户额度" aria-label="重新查询账户额度"' + (busy ? ' disabled' : '') + '>' + MH.icon('refresh') + '</button>' +
      '<a class="link-btn" href="#/usage/agents">管理用量</a>';
    let body = '', note = '';
    if (!acc) {
      if (busy) { note = '<span class="spinner spinner-sm"></span>正在查询'; body = K.skeletonRows(2); }
      else if (localQuotaError) body = K.errorBlock('读取账户额度失败', localQuotaError, 'st-quota-refresh');
      else body = '<div class="st-qempty">尚未读取 ' + esc(a.name) + ' 账户额度。<button class="link-btn" type="button" data-action="st-quota-refresh">立即查询</button></div>';
    } else if (acc.available && Array.isArray(acc.windows) && acc.windows.length) {
      const srcLabel = qh && qh.sourceTitle ? qh.sourceTitle(acc) : (acc.planLabel ? '你的 ' + acc.planLabel + ' 套餐' : '官方账户');
      const badgeHtml = agentPlanBadge(a.id, acc);
      note = (badgeHtml ? badgeHtml + ' ' : '') + esc('额度来源：' + srcLabel + (acc.fetchedAt ? ' · ' + MH.clockTime(acc.fetchedAt) + ' 更新' : (snap && snap.fetchedAt ? ' · ' + MH.clockTime(snap.fetchedAt) + ' 更新' : '')));
      const names = new Set(acc.windows.map((w) => w.name));
      const winRows = acc.windows.map((w) => {
        const title = (names.size > 1 && w.name ? w.name + ' · ' : '') + (qh && qh.windowTitle ? qh.windowTitle(w) : (w.windowLabel === '7d' ? '每周限额' : '限额'));
        const info = qh && qh.remainingInfo ? qh.remainingInfo(w) : { rem: w.remainingPercent, reached: w.reached, text: w.remainingPercent != null ? '剩余 ' + w.remainingPercent + '%' : '未知' };
        const reset = qh && qh.resetLabel ? qh.resetLabel(w) : (w.resetsIn || '');
        const low = info.rem != null && info.rem <= 15;
        const pct = info.rem == null ? 0 : Math.min(100, Math.max(info.rem > 0 ? 1.5 : 0, info.rem));
        return '<div class="st-qwin' + (names.size > 1 ? ' is-named' : '') + '"><span class="st-qwin-lbl" title="' + esc(title) + '">' + esc(title) + '</span>' +
          '<span class="st-qbar' + (info.reached ? ' is-full' : low ? ' is-low' : '') + '" aria-hidden="true"><i style="width:' + pct + '%"></i></span>' +
          '<b class="st-qwin-val' + (info.reached ? ' is-full' : low ? ' is-low' : '') + '">' + esc(info.text) + '</b>' +
          (reset ? '<span class="st-qwin-reset">' + esc(reset) + '</span>' : '') + '</div>';
      }).join('');
      const extras = [];
      const credTxt = qh && qh.creditsLabel ? qh.creditsLabel(acc) : null;
      if (credTxt) extras.push('<span class="st-qpill">' + esc(credTxt) + '</span>');
      if (acc.resetCredits && Number(acc.resetCredits.availableCount) > 0) extras.push('<span class="st-qpill">可用重置 ' + esc(String(acc.resetCredits.availableCount)) + ' 次</span>');
      const resetHtml = qh && typeof qh.resetCreditsHtml === 'function' ? qh.resetCreditsHtml(acc) : '';
      body = '<div class="st-qbody">' + winRows + (extras.length ? '<div class="st-qextras">' + extras.join('') + '</div>' : '') + (resetHtml ? '<div class="st-qrc">' + resetHtml + '</div>' : '') + '</div>';
    } else {
      const msg = (acc.error && acc.error.message) || '当前未能读取账户额度';
      body = '<div class="st-qempty">' + esc(msg) + '</div>';
    }
    return card('quota-' + a.id, { title: '账户额度', note, action, body, foot: '实时查询官方账户限额与套餐来源，结果缓存 1 分钟。' });
  }

  /** 列表里的一句状态：只有需要处理时才着色，并在图块右下角加徽标（形状区分：盾牌 = 需要登录，感叹号 = 异常） */
  function agentState(a, checking) {
    if (checking) return { text: '正在检测', cls: '', badge: '', spin: true };
    if (!a.enabled) return { text: '已停用', cls: 'is-dim', badge: '' };
    if (a.state === 'login') return { text: '需要登录', cls: 'is-wait', badge: 'wait' };
    if (a.state === 'error') return { text: '登录状态异常', cls: 'is-err', badge: 'err' };
    if (a.state === 'ok') return { text: '已登录', cls: '', badge: '' };
    return { text: '已安装', cls: 'is-dim', badge: '' };
  }
  function agentRow(a, i, n, checking) {
    const href = '#/settings/agents/' + enc(a.id);
    const sub = [a.provider, a.version ? '版本 ' + a.version : (a.found ? '版本未知' : '')].filter(Boolean).join(' · ');
    const cred = agentCredParts(a);
    const qchip = agentQuotaChip(a.id);
    const meta = (cred.summary ? '<span class="st-agent-cred" title="' + esc('本机凭证：' + cred.summary) + '">' + MH.icon('key', 'ic-xs') + '<span>' + esc(cred.summary) + '</span></span>' : '') + qchip;
    const st = agentState(a, checking);
    const tile = st.badge ? MH.badgedTile(a.id, 32, st.badge, st.text) : MH.tile(a.id, 32, a.enabled ? '' : 'is-offline');
    const order = sorting
      ? '<div class="st-order" role="group" aria-label="调整 ' + esc(a.name) + ' 的顺序">' +
        '<button class="st-order-btn" type="button" data-k="up-' + esc(a.id) + '" data-action="st-agent-move" data-id="' + esc(a.id) + '" data-dir="-1" aria-label="上移 ' + esc(a.name) + '"' + (i === 0 ? ' disabled' : '') + '>' + MH.icon('chevron-up') + '</button>' +
        '<button class="st-order-btn" type="button" data-k="dn-' + esc(a.id) + '" data-action="st-agent-move" data-id="' + esc(a.id) + '" data-dir="1" aria-label="下移 ' + esc(a.name) + '"' + (i === n - 1 ? ' disabled' : '') + '>' + MH.icon('chevron-down') + '</button></div>'
      : '';
    return '<div class="st-agent' + (a.enabled ? '' : ' is-off') + (sorting ? ' is-sorting' : '') + '">' + order +
      '<a class="st-agent-link" href="' + href + '" data-k="ag-' + esc(a.id) + '">' + tile +
      '<span class="st-agent-text"><span class="st-agent-name">' + esc(a.name) + '</span><span class="st-agent-sub">' + esc(sub) + '</span>' +
      (meta ? '<span class="st-agent-meta">' + meta + '</span>' : '') + '</span></a>' +
      '<span class="st-agent-state ' + st.cls + '">' + (st.spin ? '<span class="spinner spinner-sm"></span>' : '') + esc(st.text) + '</span>' +
      (sorting ? '' : '<span class="st-cli-status" data-agent-version="' + esc(a.id) + '">' + (a.versionInfo ? cliStatus(a.versionInfo) : '<span class="st-state is-dim">' + (a.id === 'pi' ? '随彗心更新' : '更新来源待确认') + '</span>') + '</span>') +
      (sorting ? '' : sw('en-' + a.id, a.enabled, { action: 'st-agent-enable', setting: 'enabled', data: ' data-id="' + esc(a.id) + '"', aria: '启用 ' + a.name }) +
        '<a class="st-chev" href="' + href + '" tabindex="-1" aria-hidden="true">' + MH.icon('chevron-right') + '</a>') + '</div>';
  }
  /** 还没安装的智能体：紧凑的图块格子，点开可直接安装或看安装命令 */
  function agentAvail(a) {
    const busy = a.installing || !!(INST[a.id] && INST[a.id].running);
    const sub = busy ? '正在安装…' : (a.provider ? a.provider + ' · ' : '') + '未安装' + (a.installable ? ' · 可安装' : '');
    return '<a class="st-avail-item" href="#/settings/agents/' + enc(a.id) + '" data-k="ag-' + esc(a.id) + '">' + MH.tile(a.id, 24, 'is-offline') +
      '<span class="st-avail-text"><span class="st-avail-name">' + esc(a.name) + '</span><span class="st-avail-sub">' + esc(sub) + '</span></span></a>';
  }
  /** 先讲需要你做什么：需要登录或登录异常的智能体排在页首 */
  function agentAttention(list) {
    const need = list.filter((a) => a.enabled && (a.state === 'login' || a.state === 'error'));
    if (!need.length) return null;
    return card('attn', {
      title: '需要你处理',
      cardCls: 'st-attn-card',
      body: need.map((a) => '<div class="st-attn">' + MH.sym(a.state === 'login' ? 'wait' : 'err', 28) +
        '<div class="st-attn-main"><div class="st-attn-title">' + esc(a.name + (a.state === 'login' ? ' 需要登录' : ' 的登录状态异常')) + '</div>' +
        '<div class="st-attn-desc">' + esc(a.loginCmd ? '复制登录命令，在终端运行；登录完成后点「重新检测」。' : '在它自己的命令行里重新登录，完成后点「重新检测」。') + '</div></div>' +
        (a.loginCmd ? '<button class="btn btn-tint" type="button" data-action="st-copy" data-copy="' + esc(a.loginCmd) + '" data-label="复制登录命令" data-k="login-' + esc(a.id) + '" data-tip="' + esc(a.loginCmd) + '" aria-label="复制 ' + esc(a.name) + ' 的登录命令">' + MH.icon('copy') + '复制登录命令</button>' : '') +
        '</div>').join('')
    });
  }

  function agentList() {
    const g = [head('智能体', '自动识别本机版本并提醒更新；只有你点击更新后才下载安装。', recheckBtn() + versionCheckButton(), null, secIcon('agents'))];
    if (!M.harnessesLoaded) {
      if (harnessErr) g.push(card('installed', { title: '本机智能体', body: K.errorBlock('读取本机智能体失败', harnessErr, 'st-harness-retry') }));
      else g.push(card('installed', { title: '本机智能体', note: '<span class="spinner spinner-sm"></span>正在检测', body: K.skeletonRows(4, 'is-agent') }));
      return g;
    }
    const all = (M.harnesses || []).map(agentInfo);
    const inst = orderedAgents(all.filter((a) => a.found));
    const missing = all.filter((a) => !a.found);
    const attn = agentAttention(inst);
    if (attn) g.push(attn);
    const note = inst.length + ' 个' + (cliUpdateCount() ? ' · ' + cliUpdateCount() + ' 个可更新' : '') + (VER.at ? ' · ' + MH.clockTime(VER.at) + ' 检查版本' : '');
    const sortBtn = inst.length > 1 ? '<button class="st-quiet" type="button" data-action="st-agent-sort" data-k="agent-sort" aria-pressed="' + sorting + '">' + (sorting ? '完成' : '调整顺序') + '</button>' : '';
    g.push(card('installed', {
      title: '已安装', note, action: sortBtn,
      body: inst.length ? '<div class="st-agents' + (sorting ? ' is-sorting' : '') + '">' + inst.map((a, i) => agentRow(a, i, inst.length, rechecking)).join('') + '</div>'
        : K.empty('bot', '没有检测到已安装的智能体', '安装任一命令行智能体后，点「重新检测」。'),
      foot: (inst.length > 1 ? (sorting ? '用上下箭头调整顺序，改动立即保存。' : '排在前面的智能体，在选择列表里也排在前面。') : '') + '登录在各自的命令行里完成，彗心不读取也不保存登录凭据。'
    }));
    if (missing.length) {
      g.push(card('missing', {
        title: '还可以接入', note: missing.length + ' 个',
        cardCls: 'st-avail-card',
        body: '<div class="st-avail">' + missing.map(agentAvail).join('') + '</div>',
        foot: '点开任意智能体可一键安装，或手动安装后点「重新检测」，彗心会在 PATH 和常见安装位置查找命令行工具。'
      }));
    }
    return g;
  }

  const PROTOCOL = { codex: 'Codex app-server', acp: 'ACP（Agent Client Protocol）' };
  const STYLE_OPTS = [{ value: 'default', label: '默认' }, { value: 'concise', label: '简洁' }, { value: 'detailed', label: '详细' }];

  function capChips(id) {
    const c = CAT[id], chk = CHECK[id];
    const caps = Object.assign({}, c && c.capabilities, chk && chk.status === 'ready' && chk.capabilities);
    const items = [];
    const imgModel = !!(c && c.models.some((m) => (m.inputModalities || []).includes('image')));
    const prompt = caps.promptCapabilities || {};
    if (caps.image != null || prompt.image != null || imgModel) items.push(['image', '图片输入', !!(caps.image || prompt.image || imgModel)]);
    if (caps.fsRead != null) items.push(['file-text', '读取文件', !!caps.fsRead]);
    if (caps.fsWrite != null) items.push(['pencil', '写入文件', !!caps.fsWrite]);
    if (caps.terminal != null) items.push(['terminal', '运行终端命令', !!caps.terminal]);
    if (caps.loadSession != null) items.push(['history', '恢复会话', !!caps.loadSession]);
    if (caps.modelList != null) items.push(['list', '读取模型目录', !!caps.modelList]);
    return items;
  }
  function capsBody(a) {
    const c = CAT[a.id], chk = CHECK[a.id];
    const items = capChips(a.id);
    let out = '';
    if (items.length) {
      out += '<div class="st-caps">' + items.map((x) => '<span class="st-cap' + (x[2] ? '' : ' is-off') + '"' + (x[2] ? '' : ' data-tip="不支持"') + '>' +
        MH.icon(x[2] ? x[0] : 'x', 'ic-sm') + '<span>' + esc(x[1]) + '</span>' + (x[2] ? '' : '<span class="sr-only">（不支持）</span>') + '</span>').join('') + '</div>';
    } else if (c && c.status === 'loading') {
      out += '<div class="st-caps">' + [64, 80, 72].map((w) => '<span class="skeleton st-cap-skel" style="width:' + w + 'px"></span>').join('') + '</div>';
    } else {
      out += '<p class="st-muted-line">命令行还没有返回能力信息。点「检查连接」读取。</p>';
    }
    if (chk && chk.status === 'loading') out += '<p class="st-check-line"><span class="spinner spinner-sm"></span>正在检查连接…</p>';
    else if (chk && chk.status === 'error') out += '<p class="st-check-line is-err">' + MH.icon('alert-circle', 'ic-sm') + esc(chk.error) + '</p>';
    else if (chk && chk.status === 'ready') {
      const okc = chk.connected && !chk.error;
      out += '<p class="st-check-line ' + (okc ? 'is-ok' : 'is-err') + '">' + MH.icon(okc ? 'check-circle' : 'alert-circle', 'ic-sm') +
        esc(okc ? '连接正常' : '连接失败：' + K.errText(chk.error || '没有连上')) + '<span class="t-3"> · ' + esc(MH.clockTime(chk.at)) + '</span></p>';
    }
    return out;
  }
  function modelsBody(a) {
    const c = CAT[a.id];
    if (!c || c.status === 'loading') return K.skeletonRows(3, 'is-model');
    if (c.status === 'error') return K.errorBlock('读取模型目录失败', c.error, 'st-models-retry', ' data-id="' + esc(a.id) + '"');
    if (!c.models.length) return K.empty('layers', '暂无可用模型', '可重新读取模型目录，或沿用智能体的原生设置。');
    return '<div class="st-models">' + c.models.map((m) => {
      const efforts = effortsOf(m);
      const tags = (m.isDefault ? '<span class="pill">默认</span>' : '') + (c.currentModel && (c.currentModel === m.id || c.currentModel === m.model) ? '<span class="pill pill-outline">当前配置</span>' : '');
      const meta = [];
      if (efforts.length) meta.push('思考强度 ' + efforts.map((e) => MH.effortLabel(e)).join(' · ') + (m.defaultEffort ? '（默认' + MH.effortLabel(m.defaultEffort) + '）' : ''));
      if ((m.inputModalities || []).includes('image')) meta.push('支持图片');
      return '<div class="st-model"><div class="st-model-head"><span class="st-model-name"' + (m.name && m.name !== m.id ? ' data-tip="' + esc(m.id) + '"' : '') + '>' + esc(m.name || m.id) + '</span>' + tags + '</div>' +
        (m.description ? '<div class="st-model-desc">' + esc(m.description) + '</div>' : '') +
        (meta.length ? '<div class="st-model-meta">' + esc(meta.join(' · ')) + '</div>' : '') + '</div>';
    }).join('') + '</div>';
  }

  function revealToggle(el, show, animate) {
    if (!el) return;
    if (animate !== false && MH.motion && typeof MH.motion.toggleSlide === 'function') MH.motion.toggleSlide(el, !show);
    else el.hidden = !show;
  }
  /** 技术细节展开区：协议、命令路径、启动参数等，默认收起 */
  const TECH = {};
  A['st-tech'] = function (el) {
    const key = el.dataset.key;
    const grp = el.closest('.st-group');
    const before = grp ? grp.getBoundingClientRect().height : 0;
    const was = !!TECH[key];
    TECH[key] = !was;
    sched.cancel();
    repaint();
    const now = ctx && ctx.host.querySelector('[data-g="' + CSS.escape(grp ? grp.dataset.g : '') + '"]');
    if (now && before && MH.motion && MH.motion.height) MH.motion.height(now, before, { spring: 'snappy' });
    const ic = now && now.querySelector('.st-disclose .ic');
    if (ic && MH.motion && MH.motion.turn) MH.motion.turn(ic, was ? 180 : 0, was ? 0 : 180);
    const body = now && now.querySelector('#tc-' + CSS.escape(key));
    if (body && MH.motion && MH.motion.reveal) MH.motion.reveal(body);
  };
  function techGroup(key, rows, summary) {
    const open = !!TECH[key];
    return card(key, {
      title: '技术细节',
      action: '<button class="st-disclose" type="button" data-action="st-tech" data-key="' + esc(key) + '" data-k="tech-' + esc(key) + '" aria-expanded="' + open + '" aria-controls="tc-' + esc(key) + '">' + (open ? '收起' : '显示') + MH.icon('chevron-down') + '</button>',
      cardCls: 'st-tech-card',
      body: '<div id="tc-' + esc(key) + '">' + (open ? rows.join('') : '<p class="st-muted-line">' + esc(summary || '') + '</p>') + '</div>'
    });
  }

  /* Pi context policy settings: local metadata and an explicit, confirmed save. */
  const PI_CONTEXT_AUTO = { contextWindow: null, autoCompactTokens: null, autoCompactEnabled: true };
  const piContextSettings = { status: 'idle', data: null, draft: null, dirty: false, error: '', saved: false, saving: false, loading: null, pending: null, edit: 0, epoch: 0, conflict: false };
  /* Optional policy fields are only written once the backend reports them in policy
     (normalizePiContextPolicy rejects unknown keys). Ratio is stored as 0–1. */
  const PI_CONTEXT_OPTIONAL = ['autoCompactRatio', 'keepRecentTokens'];
  const piContextSupports = (key) => !!(piContextSettings.data && piContextSettings.data.policy && Object.prototype.hasOwnProperty.call(piContextSettings.data.policy, key));
  const PI_RATIO_MIN = 10, PI_RATIO_MAX = 95;
  function piContextDraft(policy) {
    const ratio = policy.autoCompactRatio;
    return { contextWindow: policy.contextWindow == null ? '' : String(policy.contextWindow), autoCompactTokens: policy.autoCompactTokens == null ? '' : String(policy.autoCompactTokens), autoCompactEnabled: policy.autoCompactEnabled !== false,
      autoCompactPercent: typeof ratio === 'number' && ratio > 0 ? String(Math.round(ratio * 1000) / 10) : '', keepRecentTokens: policy.keepRecentTokens == null ? '' : String(policy.keepRecentTokens) };
  }
  function piContextPolicyEqual(a, b) {
    return !!a && !!b && ['contextWindow', 'autoCompactTokens', 'autoCompactEnabled'].concat(PI_CONTEXT_OPTIONAL).every(key => (a[key] ?? null) === (b[key] ?? null));
  }
  /** 当前所有模型共用的有效窗口：统一上限优先；没有统一上限时，只有各模型窗口相同才唯一 */
  function piUniformWindow(contextWindow) {
    if (contextWindow != null) return contextWindow;
    const models = piContextSettings.data && piContextSettings.data.models || [];
    const sizes = new Set(models.map(m => m && m.effective && m.effective.contextWindow).filter(n => Number.isSafeInteger(n) && n > 0));
    return sizes.size === 1 ? sizes.values().next().value : null;
  }
  function piContextResponse(value) {
    const p = value && value.policy;
    if (!p || !['contextWindow', 'autoCompactTokens'].every(key => p[key] === null || Number.isSafeInteger(p[key]) && p[key] > 0) || typeof p.autoCompactEnabled !== 'boolean' || !Array.isArray(value.models)) throw new Error('上下文设置返回不完整，请重试');
    return value;
  }
  function loadPiContextPolicy() {
    if (piContextSettings.saving) return piContextSettings.pending || Promise.resolve(piContextSettings.data);
    if (piContextSettings.loading) return piContextSettings.loading;
    const epoch = ++piContextSettings.epoch;
    piContextSettings.status = 'loading';
    const pending = Promise.resolve().then(() => MH.api.get('/api/pi/context-policy')).then(piContextResponse).then(value => {
      if (epoch !== piContextSettings.epoch) return value;
      piContextSettings.data = value;
      if (!piContextSettings.draft || !piContextSettings.dirty) piContextSettings.draft = piContextDraft(value.policy);
      piContextSettings.status = 'ready'; piContextSettings.error = ''; piContextSettings.conflict = false;
      return value;
    }).catch(err => {
      if (epoch !== piContextSettings.epoch) return null;
      piContextSettings.status = 'error'; piContextSettings.error = K.errText(err) || '无法读取上下文设置';
      return null;
    }).finally(() => {
      if (piContextSettings.loading === pending) piContextSettings.loading = null;
      sched.run();
    });
    piContextSettings.loading = pending; sched.run(); return pending;
  }
  function parsePiContextPolicy(draft) {
    const limits = piContextSettings.data && piContextSettings.data.limits || {};
    const parse = (key, label, min, max) => {
      const text = String(draft[key] == null ? '' : draft[key]).trim();
      if (!text) return null;
      const number = Number(text);
      if (!/^\d+$/.test(text) || !Number.isSafeInteger(number) || number < min || number > max) throw new Error(label + '必须为 ' + min + '–' + max + ' 之间的整数，或留空使用自动值');
      return number;
    };
    const contextWindow = parse('contextWindow', '统一上下文上限', limits.minContextWindow || 2048, limits.maxContextWindow || 2000000);
    let autoCompactTokens = parse('autoCompactTokens', '压缩阈值', limits.minAutoCompactTokens || 1024, (limits.maxContextWindow || 2000000) - 1);
    const enabled = draft.autoCompactEnabled !== false;
    const out = { contextWindow, autoCompactTokens, autoCompactEnabled: enabled };
    // 触发比例：和固定阈值二选一
    const pctText = String(draft.autoCompactPercent == null ? '' : draft.autoCompactPercent).trim();
    let ratio = null;
    if (pctText) {
      const pct = Number(pctText);
      if (!/^\d+(\.\d)?$/.test(pctText) || !Number.isFinite(pct) || pct < PI_RATIO_MIN || pct > PI_RATIO_MAX) throw new Error('触发比例必须为 ' + PI_RATIO_MIN + '–' + PI_RATIO_MAX + ' 之间的数字（最多一位小数），或留空');
      if (autoCompactTokens != null) throw new Error('压缩阈值和触发比例只能填一个：固定阈值适合单一模型，比例会按每个模型的窗口分别换算');
      ratio = pct / 100;
    }
    if (piContextSupports('autoCompactRatio')) out.autoCompactRatio = ratio;
    else if (ratio != null && enabled) {
      // 后端尚未接入逐模型比例：只在窗口唯一时换算成固定阈值，避免大窗口模型被过早压缩
      const size = piUniformWindow(contextWindow);
      if (size == null) throw new Error('当前后端还不支持逐模型的触发比例，且各模型窗口不同；请先填写统一上下文上限，或直接填写压缩阈值');
      out.autoCompactTokens = autoCompactTokens = Math.floor(size * ratio);
      if (autoCompactTokens < (limits.minAutoCompactTokens || 1024)) throw new Error('按比例换算后的压缩阈值过小，请提高比例或上下文上限');
    }
    const keepRecentTokens = parse('keepRecentTokens', '保留最近内容', limits.minKeepRecentTokens || 1024, (limits.maxContextWindow || 2000000) - 1);
    if (piContextSupports('keepRecentTokens')) out.keepRecentTokens = keepRecentTokens;
    else if (keepRecentTokens != null) throw new Error('当前后端还不支持自定义保留最近内容，请留空');
    if (enabled && contextWindow != null && autoCompactTokens != null && autoCompactTokens >= contextWindow) throw new Error('压缩阈值必须小于统一上下文上限');
    if (enabled && keepRecentTokens != null && autoCompactTokens != null && keepRecentTokens >= autoCompactTokens) throw new Error('保留最近内容必须小于压缩阈值，否则压缩后几乎释放不出空间');
    return out;
  }
  function readPiContextDraft(el) {
    const key = el.dataset.piContextField;
    if (!['contextWindow', 'autoCompactTokens', 'autoCompactPercent', 'keepRecentTokens'].includes(key) || piContextSettings.saving) return;
    if (!piContextSettings.draft) piContextSettings.draft = piContextDraft(piContextSettings.data && piContextSettings.data.policy || PI_CONTEXT_AUTO);
    piContextSettings.draft[key] = el.value;
    piContextSettings.edit++; piContextSettings.dirty = true; piContextSettings.saved = false;
    // 输入时只更新预估行和未保存角标，不重绘整张卡片（保留焦点和光标）
    const group = el.closest && el.closest('[data-g="pi-context-policy"]');
    const line = group && group.querySelector('[data-pi-context-preview]');
    if (line) line.textContent = piContextTriggerPreview(piContextSettings.draft);
    const dirtyEl = group && group.querySelector('[data-pi-context-dirty]');
    if (dirtyEl) dirtyEl.hidden = false;
  }
  function savePiContextPolicy() {
    if (piContextSettings.pending) return piContextSettings.pending;
    const owner = ctx, section = owner && owner.section, edit = piContextSettings.edit, samePage = () => ctx === owner && owner && owner.alive && owner.section === section && (!section || section.alive) && owner.id === 'agents' && owner.sub === 'pi';
    if (!samePage()) return Promise.resolve();
    piContextSettings.epoch++;
    const run = Promise.resolve().then(async () => {
      piContextSettings.saved = false; piContextSettings.error = '';
      if (!piContextSettings.data || piContextSettings.conflict) throw new Error('请先刷新上下文设置，再确认保存');
      const policy = parsePiContextPolicy(piContextSettings.draft || piContextDraft(piContextSettings.data.policy));
      const before = { ...piContextSettings.data.policy };
      const current = piContextResponse(await MH.api.get('/api/pi/context-policy'));
      if (!samePage()) return;
      if (!piContextPolicyEqual(current.policy, before)) {
        piContextSettings.data = current; piContextSettings.conflict = true;
        throw new Error('上下文设置已变化，请先刷新后重新确认');
      }
      const wrote = await serial(async () => {
        if (!samePage()) return false;
        const observed = M.settings.piContextPolicy || PI_CONTEXT_AUTO;
        if (!piContextPolicyEqual(observed, before)) throw new Error('上下文设置已变化，请刷新后重试');
        await M.patchSettings({ piContextPolicy: policy }); return true;
      });
      if (!wrote) return;
      const confirmed = piContextResponse(await MH.api.get('/api/pi/context-policy'));
      piContextSettings.data = confirmed;
      if (!piContextPolicyEqual(confirmed.policy, policy)) throw new Error('保存后的设置未确认，保留当前输入供重试');
      if (piContextSettings.edit === edit) { piContextSettings.draft = piContextDraft(confirmed.policy); piContextSettings.dirty = false; }
      piContextSettings.status = 'ready'; piContextSettings.saved = true;
      if (samePage()) MH.toast('上下文设置已保存，仅用于之后提交的任务', { icon: 'check' });
    }).catch(err => {
      piContextSettings.error = K.errText(err) || '保存上下文设置失败'; piContextSettings.saved = false; piContextSettings.status = piContextSettings.data ? 'ready' : 'error';
    }).finally(() => {
      if (piContextSettings.pending === run) { piContextSettings.pending = null; piContextSettings.saving = false; }
      sched.run();
    });
    piContextSettings.pending = run; piContextSettings.saving = true; sched.run(); return run;
  }
  /** 按草稿预估触发点（只读本机数据，不保存）：给出每个模型在多少 token 时压缩 */
  function piContextTriggerPreview(draft) {
    if (draft.autoCompactEnabled === false) return '自动压缩已关闭：上下文满了之后请求会直接失败，需要手动 /compact 或新开对话。';
    const models = piContextSettings.data && piContextSettings.data.models || [];
    const num = (text) => { const t = String(text == null ? '' : text).trim(); const n = Number(t); return t && Number.isFinite(n) && n > 0 ? n : null; };
    const unified = num(draft.contextWindow), tokens = num(draft.autoCompactTokens), pct = num(draft.autoCompactPercent);
    const sizes = models.map(m => unified || (m.effective && m.effective.contextWindow)).filter(n => Number.isSafeInteger(n) && n > 0);
    if (!sizes.length) return '';
    const fmt = (n) => K.compact(Math.floor(n));
    const uniq = [...new Set(sizes)];
    const describe = (size) => {
      const at = tokens != null ? tokens : pct != null ? size * pct / 100 : size - Math.min(16384, Math.floor(size / 2));
      return fmt(at) + ' / ' + fmt(size) + '（' + Math.round(at * 100 / size) + '%）';
    };
    const head = tokens != null ? '按固定阈值' : pct != null ? '按 ' + pct + '% 比例' : '按 Pi 默认（窗口减 16k）';
    return head + '：' + (uniq.length === 1 ? '占用达到 ' + describe(uniq[0]) + ' 时自动压缩' : uniq.slice(0, 4).map(describe).join('；') + (uniq.length > 4 ? ' 等' : '') + '，按各模型窗口分别触发') + '。';
  }
  function piContextPolicyGroup() {
    const state = piContextSettings, data = state.data, draft = state.draft || piContextDraft(data && data.policy || PI_CONTEXT_AUTO);
    const disabled = state.saving || !!state.loading || !data;
    const input = (key, label, placeholder, off, unit) => '<span class="pi-context-input"><input class="input" type="text" inputmode="' + (unit === '%' ? 'decimal' : 'numeric') + '" autocomplete="off" value="' + esc(draft[key] == null ? '' : draft[key]) + '" placeholder="' + esc(placeholder) + '" data-pi-context-field="' + key + '" data-k="pi-context-' + key + '" aria-label="' + label + '"' + (disabled || off ? ' disabled' : '') + '><span>' + esc(unit || 'tokens') + '</span></span>';
    const off = !draft.autoCompactEnabled;
    const ratioNative = piContextSupports('autoCompactRatio'), keepNative = piContextSupports('keepRecentTokens');
    const rows = [row('pi-context-window', '统一上下文上限', '留空按型号资料自动匹配；填写后作为 Pi 的统一配置上限', input('contextWindow', '统一上下文上限', '自动匹配')),
      row('pi-context-enabled', '自动压缩', '上下文占用达到触发点时，由 Pi 把较早的对话总结成摘要，释放空间', sw('pi-context-enabled', draft.autoCompactEnabled, { action: 'st-pi-context-toggle', disabled, described: true })),
      row('pi-context-ratio', '触发比例', '占用达到窗口的这个比例就自动压缩，建议 70–85%；' + (ratioNative ? '按每个模型的窗口分别换算' : '当前后端会在保存时换算成固定阈值（各模型窗口相同或已填统一上限时可用）') + '。与压缩阈值二选一', input('autoCompactPercent', '触发比例', '例如 80', off, '%')),
      row('pi-context-trigger', '压缩阈值', '按固定 token 数触发；留空使用比例或 Pi 默认（窗口减 16k）', input('autoCompactTokens', '压缩阈值', 'Pi 默认', off)),
      row('pi-context-keep', '压缩后保留', '压缩时原样保留最近这么多 token 的对话，其余总结成摘要；留空为自动（最多 20k）' + (keepNative ? '' : '。当前后端尚未接入，暂不可修改'), input('keepRecentTokens', '压缩后保留', '自动', off || !keepNative))];
    rows.push('<p class="pi-context-preview" data-pi-context-preview aria-live="polite">' + esc(piContextTriggerPreview(draft)) + '</p>');
    let models = '';
    if (data) models = data.models.length ? '<div class="pi-context-models" aria-label="模型上下文资料">' + data.models.map(model => {
      const recommendation = model.recommendation || {}, effective = model.effective || {}, fallback = effective.capacitySource === 'mh_fallback';
      const matched = recommendation.contextWindow != null && ['exact', 'alias'].includes(recommendation.match);
      const source = effective.capacitySource === 'user_override' ? '统一配置' : fallback ? '兼容配置' : '型号资料';
      const size = effective.contextWindow == null ? '未知' : K.compact(effective.contextWindow) + ' tokens';
      const notes = (matched ? (recommendation.match === 'exact' ? '精确匹配' : '别名匹配') + ' · 资料上限 ' + K.compact(recommendation.contextWindow) : '暂无唯一匹配资料') + (effective.maxTokens == null ? '' : ' · 有效输出预算 ' + K.compact(effective.maxTokens) + ' tokens（应用配置，非厂商硬限制）') + (effective.outputLimitAdjusted ? '；已按统一窗口或压缩预留空间调整' : '');
      const compaction = effective.compaction || {};
      const compressionNote = compaction.enabled === false ? '自动压缩已关闭' : compaction.triggerTokens != null ? '在 ' + K.compact(compaction.triggerTokens) + ' tokens 时自动压缩' + (compaction.keepRecentTokens != null ? '；保留最近 ' + K.compact(compaction.keepRecentTokens) + ' tokens' : '') + (compaction.retentionLimitAdjusted ? '（按压缩阈值调整的尾文预算）' : '') : '';
      const docs = (recommendation.docs || []).filter(url => typeof url === 'string' && /^https:\/\//i.test(url));
      return '<div class="pi-context-model" data-pi-context-model="' + esc(model.modelId || '') + '" data-pi-source="' + esc(model.sourceConnectionId || '') + '"><div><strong>' + esc(model.modelName || model.modelId || '未知模型') + '</strong><span>' + esc(model.sourceName || model.sourceConnectionId || '未知来源') + (model.sourceConnectionRevision ? ' · v' + esc(model.sourceConnectionRevision) : '') + '</span></div><div class="pi-context-capacity"><b title="' + esc(effective.contextWindow == null ? '未知' : K.num(effective.contextWindow) + ' tokens') + '">' + esc(size) + '</b><span>' + esc(source) + ' · 供应商未验证</span></div><p>' + esc(notes) + (docs.length ? ' · <a href="' + esc(docs[0]) + '" target="_blank" rel="noopener noreferrer">参考资料</a>' : '') + '</p>' + (compressionNote ? '<p>' + esc(compressionNote) + '</p>' : '') + (model.error ? '<p class="pi-context-error">' + esc(String(model.error)) + '</p>' : '') + '</div>';
    }).join('') + '</div>' : '<p class="st-muted-line">保存模型来源后，将在这里显示逐模型的上下文资料。</p>';
    return card('pi-context-policy', { title: '上下文与自动压缩', action: btn(state.loading ? '读取中…' : '刷新', 'st-pi-context-refresh', { cls: 'btn-plain', disabled: !!state.loading || state.saving }),
      body: rows.join('') + (state.error ? '<p class="pi-context-error" role="alert">' + esc(state.error) + '</p>' : '') +
        '<div class="pi-context-save"><span class="t-3">' + (state.saving ? '正在保存并确认…' : state.saved ? '已保存' : '只影响之后提交的任务，已有队列保留原配置') + '</span><span class="mh-dirty-badge" data-pi-context-dirty' + (state.dirty && !state.saving ? '' : ' hidden') + '>未保存</span>' + btn('恢复自动', 'st-pi-context-auto', { cls: 'btn-plain', disabled }) + btn(state.saving ? '保存中…' : '保存', 'st-pi-context-save', { cls: 'btn-secondary', disabled: disabled || state.conflict }) + '</div>' + (!data && state.loading ? K.skeletonRows(2) : models),
      foot: '容量匹配只读取本机资料，不调用模型。自动压缩会请求模型生成摘要，可能消耗额外 token；统一上限与有效输出预算是应用配置，不代表供应商硬限制。' });
  }
  A['st-pi-context-refresh'] = () => loadPiContextPolicy();
  A['st-pi-context-save'] = () => savePiContextPolicy();
  A['st-pi-context-auto'] = () => { if (!piContextSettings.saving) { piContextSettings.draft = piContextDraft(PI_CONTEXT_AUTO); piContextSettings.edit++; piContextSettings.dirty = true; piContextSettings.saved = false; sched.run(); } };
  A['st-pi-context-toggle'] = () => { if (!piContextSettings.saving) { if (!piContextSettings.draft) piContextSettings.draft = piContextDraft(piContextSettings.data && piContextSettings.data.policy || PI_CONTEXT_AUTO); piContextSettings.draft.autoCompactEnabled = !piContextSettings.draft.autoCompactEnabled; piContextSettings.edit++; piContextSettings.dirty = true; piContextSettings.saved = false; sched.run(); } };

  /* Pi capabilities are local, source-scoped metadata. Opening settings never discovers a remote catalog. */
  let piLoading = null, piError = '';
  function loadPiCatalogs(force) {
    return Promise.all((M.modelSources || []).map((s) => force ? M.refreshModels('pi', null, s.id, { automaticReasoning: true, retryReasoning: true }) : M.loadModels('pi', null, s.id, { automaticReasoning: true })));
  }
  function loadPiReasoning(force) {
    if (piLoading) return piLoading;
    piError = '';
    piLoading = Promise.all([M.loadReasoningProfiles(), M.loadModelSources()]).then(() => loadPiCatalogs(!!force))
      .catch(() => { piError = '未能读取本机模型强度资料，请重试。'; })
      .finally(() => { piLoading = null; sched.run(); });
    sched.run();
    return piLoading;
  }
  const PI_MATCH = { manual: '手动校准', disabled: '调节已停用', unknown: '未识别' };
  function piEvidence(profile) {
    return profile && /^official-docs(?:-|$)/.test(profile.evidence || '') ? '官方资料' : profile && /^bundled-pi-sdk-/.test(profile.evidence || '') ? 'Pi SDK目录' : '参考资料';
  }
  function piModel(source, saved) {
    const cat = M.modelCatalog('pi', source.id);
    return cat && (cat.models || []).find((m) => m.id === saved.id) || saved;
  }
  function piReasoningCandidateIds(modelId, reasoning) {
    // A saved choice wins. Otherwise prefer exact IDs among the supplied references;
    // matching a name does not establish a provider or a compatible request protocol.
    const ids = [...new Set(reasoning.profileId ? [reasoning.profileId] : Array.isArray(reasoning.candidates) ? reasoning.candidates : [])];
    if (reasoning.profileId) return ids;
    const exact = ids.filter(id => (M.reasoningProfiles || []).some(p => p.id === id && p.modelId === modelId));
    return exact.length ? exact : ids;
  }
  function piStatus(model, profile) {
    const r = model.reasoning || {};
    if (r.match === 'inferred') return '自动匹配（可调整）';
    if (r.match === 'unknown' && (r.candidates || []).length) return '近似建议';
    if (r.match === 'exact') return piEvidence(profile) + '精确匹配' + (r.requiresSave ? '（待保存）' : '');
    if (r.match === 'selected') return '已采用' + piEvidence(profile) + (r.requiresSave ? '（待保存）' : '');
    return PI_MATCH[r.match] || (r.mode === 'manual' ? '手动校准' : r.mode === 'disabled' ? '调节已停用' : '未识别');
  }
  function piDocs(profile) {
    if (!profile) return '';
    const docs = (profile.docs || []).filter((u) => /^https:\/\//i.test(u));
    return '<span class="pi-reason-evidence">' + esc(piEvidence(profile)) + ' · ' + docs.map((u, i) => '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">参考文档' + (docs.length > 1 ? ' ' + (i + 1) : '') + '</a>').join(' · ') +
      (profile.checkedAt ? ' · 核对 ' + esc(String(profile.checkedAt).slice(0, 10)) : '') + '</span>';
  }
  function piSubagentCard() {
    if (!M.modelSourcesLoaded || !M.modelSources.length) return null;
    const piDef = (M.settings.agentDefaults || {}).pi || {};
    const roles = piDef.subagentRoles || {};
    const encodeModelVal = (srcId, modId) => (srcId && modId) ? (srcId + '::' + modId) : '';
    const modelOptionsHtml = (selectedSrc, selectedMod, inheritText) => {
      const currentVal = encodeModelVal(selectedSrc || piDef.sourceConnectionId, selectedMod);
      let opts = '<option value=""' + (!selectedMod ? ' selected' : '') + '>' + esc(inheritText) + '</option>';
      M.modelSources.forEach(s => {
        (s.models || []).forEach(m => {
          const val = encodeModelVal(s.id, m.id);
          const sel = selectedMod && ((selectedSrc ? val === currentVal : m.id === selectedMod));
          opts += '<option value="' + esc(val) + '"' + (sel ? ' selected' : '') + '>' + esc((s.name || s.id) + ' · ' + (m.name || m.id)) + '</option>';
        });
      });
      return opts;
    };
    const effortOptionsHtml = (selectedSrc, selectedMod, selectedEffort, inheritText) => {
      let allowed = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
      if (selectedMod) {
        const src = M.modelSources.find(s => (selectedSrc ? s.id === selectedSrc : (s.models || []).some(m => m.id === selectedMod)));
        const saved = src && (src.models || []).find(m => m.id === selectedMod);
        if (saved) {
          const lv = effortsOf(piModel(src, saved));
          if (lv && lv.length) allowed = lv;
        }
      }
      return '<option value=""' + (!selectedEffort ? ' selected' : '') + '>' + esc(inheritText) + '</option>' +
        allowed.map(lv => '<option value="' + esc(lv) + '"' + (selectedEffort === lv ? ' selected' : '') + '>' + esc(MH.effortLabel(lv)) + '</option>').join('');
    };
    const explore = roles.explore || {};
    const verify = roles.verify || {};
    const rows = [
      row('pi-sub-model', '默认子代理模型', '未指定时继承父会话模型与来源；仅允许选择已登记的模型来源',
        '<select class="input st-select" data-pi-subagent="default-model" aria-label="默认子代理模型">' +
        modelOptionsHtml(piDef.subagentSourceConnectionId, piDef.subagentModel, '跟随父会话模型') + '</select>'),
      row('pi-sub-effort', '默认子代理思考强度', '未指定时同模型原样继承父会话档位，不会静默降档',
        '<select class="input st-select" data-pi-subagent="default-effort" aria-label="默认子代理思考强度">' +
        effortOptionsHtml(piDef.subagentSourceConnectionId, piDef.subagentModel, piDef.subagentEffort, '跟随父会话档位') + '</select>'),
      row('pi-role-explore', '探索角色（explore）', '供广度代码检索与模块梳理子代理优先使用；留空跟随上方默认子代理设置',
        '<span class="st-inline-pair"><select class="input st-select" data-pi-subagent="role-explore-model" aria-label="探索角色模型">' +
        modelOptionsHtml(explore.sourceConnectionId, explore.model, '跟随默认子代理') + '</select>' +
        '<select class="input st-select" data-pi-subagent="role-explore-effort" aria-label="探索角色思考强度">' +
        effortOptionsHtml(explore.sourceConnectionId, explore.model || piDef.subagentModel, explore.effort, '自动/继承') + '</select></span>'),
      row('pi-role-verify', '核查角色（verify）', '供独立审查与边界验证子代理优先使用；留空跟随上方默认子代理设置',
        '<span class="st-inline-pair"><select class="input st-select" data-pi-subagent="role-verify-model" aria-label="核查角色模型">' +
        modelOptionsHtml(verify.sourceConnectionId, verify.model, '跟随默认子代理') + '</select>' +
        '<select class="input st-select" data-pi-subagent="role-verify-effort" aria-label="核查角色思考强度">' +
        effortOptionsHtml(verify.sourceConnectionId, verify.model || piDef.subagentModel, verify.effort, '自动/继承') + '</select></span>')
    ];
    return card('pi-subagents', {
      title: '受管子智能体与角色模型',
      action: (piDef.subagentModel || piDef.subagentEffort || explore.model || explore.effort || verify.model || verify.effort)
        ? btn('全部恢复继承', 'st-pi-subagent-reset', { cls: 'btn-plain' }) : null,
      rows,
      foot: 'Pi 子智能体由彗心宿主调度，固定为只读、深度 1、单轮最多 2 个并发子任务。子任务实际运行的模型与档位会写入子会话与主对话卡片。'
    });
  }
  function savePiSubagentSelect(el) {
    const kind = el.dataset.piSubagent;
    const raw = String(el.value || '');
    const parsePair = (v) => {
      if (!v) return { sourceId: null, model: null, revision: null };
      const idx = v.indexOf('::');
      const sourceId = idx > 0 ? v.slice(0, idx) : null;
      const model = idx > 0 ? v.slice(idx + 2) : v;
      const src = sourceId ? M.modelSource(sourceId) : null;
      return { sourceId, model, revision: src ? src.revision : null };
    };
    const piDef = (M.settings.agentDefaults || {}).pi || {};
    if (kind === 'default-model') {
      const p = parsePair(raw);
      patch({ agentDefaults: { pi: { subagentModel: p.model, subagentSourceConnectionId: p.sourceId, subagentSourceConnectionRevision: p.revision, ...(p.model ? {} : { subagentEffort: null }) } } });
    } else if (kind === 'default-effort') {
      patch({ agentDefaults: { pi: { subagentEffort: raw || null } } });
    } else if (kind === 'role-explore-model' || kind === 'role-verify-model') {
      const role = kind.includes('explore') ? 'explore' : 'verify';
      const cur = (piDef.subagentRoles && piDef.subagentRoles[role]) || {};
      const p = parsePair(raw);
      patch({ agentDefaults: { pi: { subagentRoles: { [role]: p.model ? { model: p.model, sourceConnectionId: p.sourceId, sourceConnectionRevision: p.revision, effort: cur.effort || null } : (cur.effort ? { model: null, effort: cur.effort } : null) } } } });
    } else if (kind === 'role-explore-effort' || kind === 'role-verify-effort') {
      const role = kind.includes('explore') ? 'explore' : 'verify';
      const cur = (piDef.subagentRoles && piDef.subagentRoles[role]) || {};
      const eff = raw || null;
      patch({ agentDefaults: { pi: { subagentRoles: { [role]: (cur.model || eff) ? { model: cur.model || null, sourceConnectionId: cur.sourceConnectionId || null, sourceConnectionRevision: cur.sourceConnectionRevision || null, effort: eff } : null } } } });
    }
  }
  A['st-pi-subagent-reset'] = () => {
    patch({ agentDefaults: { pi: { subagentModel: null, subagentEffort: null, subagentSourceConnectionId: null, subagentSourceConnectionRevision: null, subagentRoles: null } } })
      .then(() => MH.toast('已恢复继承父会话模型与档位'));
  };
  // A Pi model name is not an identity. Always save the picked source and
  // revision with the model, even when multiple sources offer the same name.
  function piDefaultModels() {
    return (M.modelSources || []).filter(s => s.enabled !== false).flatMap(source =>
      (source.models || []).filter(m => m.enabled !== false && !m.hidden).map(model => ({
        source, model, title: (source.name || source.id) + ' · ' + (model.name || model.id),
        selected: source.id === adv('pi', 'sourceConnectionId') && source.revision === adv('pi', 'sourceConnectionRevision') && model.id === adv('pi', 'model')
      })));
  }
  PICK.piModel = function () {
    const options = piDefaultModels();
    const items = [{ value: null, title: '不指定', checked: !adv('pi', 'model') }];
    for (const item of options) items.push({ value: item, title: item.title, checked: item.selected, keywords: item.model.id });
    return { label: 'Pi 默认模型', items, width: 360, onSelect(item) {
      if (item?.selected) return;
      const source = item?.source;
      if (source && M.modelSource(source.id)?.revision !== source.revision) return MH.toast('模型来源已更新，请重新选择');
      const prefs = MH.state && MH.state.compose && MH.state.compose.prefs;
      if (prefs && prefs.pi && typeof prefs.pi === 'object') {
        delete prefs.pi.model;
        delete prefs.pi.modelExplicit;
        delete prefs.pi.effort;
        delete prefs.pi.effortExplicit;
        delete prefs.pi.sourceConnectionId;
        delete prefs.pi.sourceConnectionRevision;
        if (typeof MH.save === 'function') MH.save();
      }
      Promise.resolve(patchAgent('pi', { model: item?.model.id || null, sourceConnectionId: source?.id || null,
        sourceConnectionRevision: source?.revision || null, effort: null })).then(() => {
        if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'agentModel', engine: 'pi', value: item?.model.id || null });
      }, () => {});
    } };
  };
  PICK.piEffort = function () {
    const selected = piDefaultModels().find(x => x.selected);
    const levels = selected ? effortsOf(piModel(selected.source, selected.model)) : [];
    const cur = adv('pi', 'effort');
    const items = [{ value: null, title: '模型默认', checked: !cur },
      ...levels.map(v => ({ value: v, title: MH.effortLabel(v), checked: cur === v }))];
    return { label: 'Pi 思考强度', items, onSelect(value) {
      if (value === cur || (value && !levels.includes(value))) return;
      if (value && !piDefaultModels().some(x => x.selected && x.source.id === selected.source.id &&
        x.source.revision === selected.source.revision && x.model.id === selected.model.id)) return MH.toast('默认模型已更新，请重新选择');
      const prefs = MH.state && MH.state.compose && MH.state.compose.prefs;
      if (prefs && prefs.pi && typeof prefs.pi === 'object') {
        delete prefs.pi.effort;
        delete prefs.pi.effortExplicit;
        if (typeof MH.save === 'function') MH.save();
      }
      Promise.resolve(patchAgent('pi', { effort: value })).then(() => {
        if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'agentEffort', engine: 'pi', value });
      }, () => {});
    } };
  };
  function piDefaultsCard() {
    const models = piDefaultModels(), selected = models.find(x => x.selected);
    const saved = adv('pi', 'model'), effort = adv('pi', 'effort'), mode = adv('pi', 'executionMode');
    const levels = selected ? effortsOf(piModel(selected.source, selected.model)) : [];
    return card('pi-defaults', { title: 'Pi 全局默认值', rows: [
      row('pi-model', '默认模型', saved && !selected ? '已保存的来源或模型已变更，请重新选择' : '模型和来源一起保存',
        picker('pi-model', 'piModel', esc(selected?.title || saved || '不指定'), { disabled: !models.length && !saved })),
      row('pi-effort', '思考强度', !selected ? '先选择默认模型' : levels.length ? '使用该模型支持的档位' : '此模型没有可选档位',
        picker('pi-effort', 'piEffort', effort ? esc(MH.effortLabel(effort)) : '模型默认', { disabled: !levels.length && !effort })),
      row('pi-mode', '默认权限', '仅提供 Pi 当前支持的权限',
        picker('pi-mode', 'mode', mode ? esc(MH.modeLabel(mode)) : '跟随全局', { data: ' data-scope="agent" data-id="pi"' }))
    ], foot: '用于新对话。对话中可另选模型、思考强度和权限，不会改写这里的默认值。' });
  }
  function piReasoningGroups() {
    const profiles = M.reasoningProfiles || [];
    const g = [head('Pi', '模型思考强度默认自动匹配，对话中直接选择档位；不合适时可在这里调整。', null, crumb('#/settings/agents', '智能体'), MH.tile('pi', 32))];
    g.push(piDefaultsCard(), piContextPolicyGroup());
    g.push({ key: 'pi-cache-policy', html: MH.cachePolicyUI ? MH.cachePolicyUI.render() : '<section class="st-group"><p role="alert">Pi 缓存设置未加载，请刷新页面。</p></section>' });
    const subCard = piSubagentCard();
    if (subCard) g.push(subCard);
    g.push(card('pi-reasoning', { title: '模型思考强度',
      action: btn('刷新', 'st-pi-reason-refresh', { cls: 'btn-plain', disabled: !!piLoading }) + '<a class="btn btn-plain" href="#/settings/model-sources">模型来源' + MH.icon('chevron-right', 'ic-sm') + '</a>',
      body: piError ? K.errorBlock('读取失败', piError, 'st-pi-reason-refresh') : !M.modelSourcesLoaded ? K.skeletonRows(2) :
        !M.modelSources.length ? K.empty('layers', '还没有模型来源', '先登记模型来源，再按模型配置思考强度；已保存的 API Key 会直接复用。', '<a class="btn btn-secondary" href="#/settings/model-sources">设置模型来源</a>') :
          '<div class="pi-reason-sources">' + M.modelSources.map((s) => '<section class="pi-reason-source" aria-label="' + esc(s.name || s.id) + '"><div class="pi-reason-source-head"><span>' + esc(s.name || s.id) + '</span><div class="pi-reason-actions"><span class="t-3">' + esc(s.api) + '</span>' + btn('批量调整', 'st-pi-reason-bulk', { data: ' data-source="' + esc(s.id) + '"', cls: 'btn-secondary', disabled: !s.models || !s.models.length || !M.modelCatalog('pi', s.id) || M.modelCatalog('pi', s.id).status !== 'ready' }) + '</div></div>' + (s.models || []).map((saved) => {
            const m = piModel(s, saved), r = m.reasoning || {}, profile = profiles.find((p) => p.id === r.profileId), ids = piReasoningCandidateIds(saved.id, r), candidate = ids.length === 1 ? profiles.find((p) => p.id === ids[0]) : null;
            const levels = effortsOf(m);
            const cat = M.modelCatalog('pi', s.id);
            const auto = cat && cat.autoReasoning;
            const ready = cat && cat.status === 'ready';
            const status = ready ? piStatus(m, profile) : cat && cat.status === 'error' ? '资料读取失败' : '正在读取';
            const suggestion = profile || candidate;
            const canAdopt = ready && suggestion && !['manual', 'disabled'].includes(r.match) && (r.requiresSave || (r.match === 'unknown' && !profile && candidate));
            const data = ' data-source="' + esc(s.id) + '" data-model="' + esc(saved.id) + '"';
            return '<div class="pi-reason-model" data-pi-reason-model="' + esc(saved.id) + '" data-pi-source="' + esc(s.id) + '"><div class="pi-reason-model-main"><div class="pi-reason-title"><span>' + esc(saved.name || saved.id) + '</span><span class="pill pill-outline">' + esc(status) + '</span></div><code class="pi-reason-id">' + esc(saved.id) + '</code>' +
              '<p class="pi-reason-detail">' + esc(auto && auto.status === 'deferred' ? '来源正在使用，自动匹配稍后可刷新；现有任务保持原配置' : auto && auto.status === 'error' ? '自动匹配未完成：' + auto.message : levels.length ? levels.map(MH.effortLabel).join(' · ') + (m.defaultEffort ? '；配置默认' + MH.effortLabel(m.defaultEffort) : '') : r.requiresSave ? '将按当前接口自动匹配；没有适用资料时使用模型默认' : '没有适用的可调档位，可按需手动调整') + '</p>' +
              (candidate && !profile && r.match === 'unknown' ? '<p class="pi-reason-detail">建议参考 ' + esc(candidate.name || candidate.modelId) + '；需确认当前来源的接口支持。</p>' : '') +
              piDocs(profile || candidate) + '</div><div class="pi-reason-actions">' +
              (canAdopt ? btn(suggestion.api === s.api && suggestion.adapterSupported !== false ? '采用建议' : '参考校准', 'st-pi-reason-edit', { data: data + ' data-profile="' + esc(suggestion.id) + '"', cls: 'btn-secondary' }) : '') +
              btn('校准', 'st-pi-reason-edit', { data, cls: 'btn-plain', disabled: !ready }) + '</div></div>';
          }).join('') + '</section>').join('') + '</div>',
      foot: '自动匹配使用当前接口与型号资料生成推荐档位，不额外调用模型。Pi SDK目录与官方资料分别标注；自动推荐不代表供应商已验证。手动调整、停用及已有会话的来源版本均保持原配置。' }));
    if (M.modelSourcesLoaded && M.modelSources.length) g.push(card('pi-preferences', { title: '对话显示', rows: [
      row('agstyle', '回复风格', '由智能体自己决定详略，或指定回复偏好', seg('agstyle', STYLE_OPTS, adv('pi', 'outputStyle') || 'default', 'st-style', ' data-id="pi"')),
      row('agthought', '显示思考摘要', '显示模型公开返回的思考摘要', sw('agthought', adv('pi', 'showThoughts') !== false, { action: 'st-agent-def', setting: 'showThoughts', data: ' data-id="pi"', described: true }))
    ] }));
    return g;
  }
  A['st-pi-reason-refresh'] = () => loadPiReasoning(true);
  function piReasoningDraft(source, values) {
    if (values.mode === 'disabled') return { mode: 'disabled' };
    if (values.mode === 'auto') {
      if (values.profileId) {
        const p = (M.reasoningProfiles || []).find((p) => p.id === values.profileId);
        if (!p || p.api !== source.api || p.adapterSupported === false) throw new Error('自动采用的资料必须与来源接口兼容且已支持；其他资料请使用手动校准。');
      }
      return { mode: 'auto', ...(values.profileId ? { profileId: values.profileId } : {}) };
    }
    if (values.mode !== 'manual' || !values.levels.length || !values.levels.includes(values.defaultEffort)) throw new Error('请至少选择一个档位，并选择其中一个作为默认值。');
    let protocol;
    if (source.api === 'openai-completions') {
      if (!values.thinkingFormat || !['true', 'false'].includes(values.supportsReasoningEffort)) throw new Error('请明确选择当前接口的思考格式与 reasoning_effort 支持情况。');
      protocol = { thinkingFormat: values.thinkingFormat, supportsReasoningEffort: values.supportsReasoningEffort === 'true' };
      if (!protocol.supportsReasoningEffort && values.levels.some((v) => !((protocol.thinkingFormat === 'openai' ? ['off'] : ['off', 'high']).includes(v)))) throw new Error('当前格式不发送 reasoning_effort；请只选择关闭或高档（openai 格式仅支持关闭）。');
      if (protocol.thinkingFormat === 'qwen-chat-template' && values.levels.some((v) => !['off', 'high'].includes(v))) throw new Error('Qwen 模板接口只支持关闭和高档。');
    } else if (source.api === 'anthropic-messages') {
      if (!['true', 'false'].includes(values.forceAdaptiveThinking)) throw new Error('请选择当前接口是否使用自适应思考。');
      protocol = { forceAdaptiveThinking: values.forceAdaptiveThinking === 'true' };
      if (!protocol.forceAdaptiveThinking && values.levels.some((v) => ['xhigh', 'max'].includes(v))) throw new Error('常规思考预算不支持很高或极高档，请调整档位或确认自适应思考。');
    } else if (source.api === 'openai-responses') protocol = {};
    else throw new Error('这个接口暂不支持手动校准。');
    return { mode: 'manual', api: source.api, levels: values.levels, defaultEffort: values.defaultEffort, protocol, ...(values.profileId ? { profileId: values.profileId } : {}) };
  }
  // Metadata only: a candidate is never evidence for a third-party request format.
  function piBulkReasoningPlan(source, values = {}) {
    const profiles = M.reasoningProfiles || [], catalog = M.modelCatalog('pi', source.id);
    const knownLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const changes = [], rows = [];
    for (const saved of source.models || []) {
      const model = piModel(source, saved), r = model.reasoning || {}, configured = saved.reasoning || {};
      const row = { modelId: saved.id, name: saved.name || saved.id, status: 'skip', reason: '' };
      rows.push(row);
      if (['manual', 'disabled'].includes(configured.mode) || ['manual', 'disabled'].includes(r.mode) || ['manual', 'disabled'].includes(r.match)) { row.reason = '保留已有手动校准或停用设置'; continue; }
      if (!catalog || catalog.status !== 'ready') { row.reason = '模型资料尚未读取完成'; continue; }
      if (r.active && !r.requiresSave && ['exact', 'selected', 'inferred'].includes(r.match)) { row.reason = '已采用配置，保留现有设置'; continue; }
      const ids = piReasoningCandidateIds(saved.id, r);
      if (!ids.length) { row.reason = '没有可采用的资料，请单项校准'; continue; }
      if (ids.length !== 1) { row.reason = '存在多个候选，请单项确认资料'; continue; }
      const profile = profiles.find(p => p.id === ids[0]);
      if (!profile) { row.reason = '参考资料已变化，请刷新后重试'; continue; }
      row.profileId = profile.id;
      if (!Array.isArray(profile.levels) || !profile.levels.length || new Set(profile.levels).size !== profile.levels.length || profile.levels.some(level => !knownLevels.includes(level)) || !profile.levels.includes(profile.defaultEffort)) { row.reason = '资料缺少有效档位或默认值，请单项校准'; continue; }
      row.levels = knownLevels.filter(level => profile.levels.includes(level)); row.defaultEffort = profile.defaultEffort;
      const compatible = profile.api === source.api && profile.adapterSupported !== false;
      let reasoning;
      try {
        if (compatible) reasoning = piReasoningDraft(source, { mode: 'auto', profileId: profile.id });
        else if (values.manualReferences) reasoning = piReasoningDraft(source, { ...values, mode: 'manual', profileId: profile.id, levels: row.levels, defaultEffort: row.defaultEffort });
        else { row.reason = '参考资料接口不同或未接通；需确认当前接口后手动采用档位'; continue; }
      } catch (e) { row.reason = e.message || '当前接口无法使用这些档位，请单项校准'; continue; }
      row.status = 'apply'; row.mode = reasoning.mode;
      row.reason = compatible ? '采用兼容接口建议；供应商尚未验证' : '按已确认的当前接口手动采用参考档位；供应商尚未验证';
      changes.push({ modelId: saved.id, reasoning });
    }
    return { changes, rows, skips: rows.filter(row => row.status === 'skip') };
  }
  A['st-pi-reason-bulk'] = function (el) {
    const original = M.modelSource(el.dataset.source);
    if (!original) { MH.toast('模型来源已变化，请刷新后重试'); return; }
    const source = JSON.parse(JSON.stringify(original)), revision = source.revision;
    let plan = piBulkReasoningPlan(source), saving = false, saved = false;
    const option = (value, title) => '<option value="' + esc(value) + '">' + esc(title) + '</option>';
    const select = (field, label, options) => '<label class="pi-reason-field"><span>' + label + '</span><select class="select" data-pb="' + field + '">' + options + '</select></label>';
    const fields = source.api === 'openai-completions' ?
      select('format', '当前接口的思考格式', option('', '请选择，不按模型名猜测') + ['openai', 'openrouter', 'deepseek', 'together', 'zai', 'qwen', 'qwen-chat-template', 'string-thinking'].map(value => option(value, value)).join('')) +
      select('supports', '当前接口是否支持 reasoning_effort', option('', '请选择') + option('true', '支持，发送档位参数') + option('false', '不支持该参数')) :
      source.api === 'anthropic-messages' ? select('adaptive', '当前接口的思考方式', option('', '请选择') + option('true', '使用自适应思考') + option('false', '使用常规思考预算')) :
      source.api === 'openai-responses' ? '<p class="pi-reason-intro">使用当前 Responses 接口的标准强度参数。</p>' : '<p class="pi-reason-intro">当前接口暂不支持手动批量校准。</p>';
    MH.modal({ title: '批量调整', desc: source.name || source.id, width: 720, className: 'pi-reason-modal pi-reason-bulk',
      body: '<p class="pi-reason-intro">批量保存当前来源的建议；保留手动校准、停用和已生效配置。此操作不调用模型，不代表供应商已验证。旧会话仍绑定原来源版本。</p>' +
        '<label class="pi-reason-detail"><input type="checkbox" data-pb-manual> 按当前接口批量采用参考档位</label><div data-pb-fields hidden><p class="pi-reason-intro">我已确认当前服务支持下面的参数。只借用资料中的档位和默认值，不复制其他接口的原生参数。</p>' + fields + '</div>' +
        '<p class="pi-reason-detail" data-pb-summary aria-live="polite"></p><div data-pb-preview></div><p class="pi-reason-detail" role="status" data-pb-result hidden></p><p class="pi-reason-error" role="alert" data-pb-error hidden></p>',
      foot: '<button class="btn btn-secondary" type="button" data-close>关闭</button><button class="btn btn-primary" type="button" data-pb-save>保存配置</button>',
      onMount(dlg) {
        const manual = dlg.querySelector('[data-pb-manual]'), fieldsEl = dlg.querySelector('[data-pb-fields]');
        const button = dlg.querySelector('[data-pb-save]'), error = dlg.querySelector('[data-pb-error]'), result = dlg.querySelector('[data-pb-result]');
        const field = key => { const node = dlg.querySelector('[data-pb="' + key + '"]'); return node ? node.value : ''; };
        const preview = (animate) => {
          if (saving || saved) return;
          revealToggle(fieldsEl, manual.checked, animate);
          plan = piBulkReasoningPlan(source, { manualReferences: manual.checked, thinkingFormat: field('format'), supportsReasoningEffort: field('supports'), forceAdaptiveThinking: field('adaptive') });
          dlg.querySelector('[data-pb-summary]').textContent = '将保存 ' + plan.changes.length + ' 项，跳过 ' + plan.skips.length + ' 项。';
          dlg.querySelector('[data-pb-preview]').innerHTML = plan.rows.map(row => '<div class="pi-reason-model" data-pb-model="' + esc(row.modelId) + '" data-pb-status="' + row.status + '"><div class="pi-reason-model-main"><div class="pi-reason-title"><span>' + esc(row.name) + '</span><span class="pill pill-outline">' + (row.status === 'apply' ? row.mode === 'manual' ? '将手动采用' : '将采用建议' : '跳过') + '</span></div><code class="pi-reason-id">' + esc(row.modelId) + '</code><p class="pi-reason-detail">' + esc(row.reason) + '</p>' + (row.levels ? '<p class="pi-reason-detail">参考档位：' + esc(row.levels.map(MH.effortLabel).join(' · ')) + '；默认：' + esc(MH.effortLabel(row.defaultEffort)) + '</p>' : '') + '</div></div>').join('');
          button.textContent = '保存 ' + plan.changes.length + ' 项配置'; button.disabled = !plan.changes.length;
          error.hidden = true;
        };
        manual.addEventListener('change', () => preview(true));
        dlg.querySelectorAll('[data-pb]').forEach(node => node.addEventListener('change', () => preview(true)));
        button.addEventListener('click', async () => {
          if (saving || saved || !plan.changes.length) return;
          // Save exactly the displayed plan and source revision, never silently re-plan.
          const changes = JSON.parse(JSON.stringify(plan.changes)), skipped = plan.skips.length;
          saving = true; error.hidden = true;
          dlg.querySelectorAll('[data-pb-save], [data-pb-manual], [data-pb]').forEach(node => { node.disabled = true; });
          try {
            await M.saveModelsReasoning(source.id, changes, revision);
            saved = true;
            if (dlg.isConnected) {
              dlg.querySelector('[data-pb-summary]').textContent = '已保存 ' + changes.length + ' 项配置，跳过 ' + skipped + ' 项。';
              dlg.querySelectorAll('[data-pb-status="apply"] .pill').forEach(node => { node.textContent = '已保存配置'; });
              result.textContent = '已保存 ' + changes.length + ' 项配置，跳过 ' + skipped + ' 项。供应商能力尚未验证；已有会话保留原来源版本。';
              result.hidden = false; button.textContent = '已保存';
            }
          } catch (e) {
            if (dlg.isConnected) { error.textContent = '保存或刷新未确认：' + (K.errText(e) || '请刷新来源后核对。') + ' 本次没有自动重试。'; error.hidden = false; }
          } finally {
            saving = false;
            if (dlg.isConnected && !saved) dlg.querySelectorAll('[data-pb-save], [data-pb-manual], [data-pb]').forEach(node => { node.disabled = false; });
          }
        });
        if (typeof dlg.addEventListener === 'function') dlg.addEventListener('keydown', (ev) => {
          if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter' && !button.disabled) { ev.preventDefault(); button.click(); }
        });
        preview(false);
      }
    });
  };
  A['st-pi-reason-edit'] = function (el) {
    const source = M.modelSource(el.dataset.source), saved = source && (source.models || []).find((m) => m.id === el.dataset.model);
    if (!saved) { MH.toast('模型来源已变化，请刷新后重试'); return; }
    const revision = source.revision, model = piModel(source, saved);
    const automatic = (model.reasoning || {}).match === 'inferred' && saved.reasoningSnapshot && saved.reasoningSnapshot.capability;
    // An adjustment starts from the source API's saved recommendation, not the
    // referenced vendor API. Saving remains an explicit manual override.
    const config = automatic ? { mode: 'manual', api: source.api, levels: automatic.levels, defaultEffort: automatic.defaultEffort,
      protocol: automatic.protocol, ...(automatic.profileId ? { profileId: automatic.profileId } : {}) } : saved.reasoning || { mode: 'auto' };
    const profiles = M.reasoningProfiles || [];
    const picked = el.dataset.profile || config.profileId || (model.reasoning || {}).profileId || '';
    const profile = profiles.find((p) => p.id === picked);
    const initialMode = el.dataset.profile ? profile && profile.api === source.api && profile.adapterSupported !== false ? 'auto' : 'manual' : config.mode;
    const initialLevels = config.levels || effortsOf(model) || [];
    const universe = [...new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'].concat(profiles.flatMap((p) => p.levels || []), initialLevels))];
    const option = (value, title, current) => '<option value="' + esc(value) + '"' + (value === current ? ' selected' : '') + '>' + esc(title) + '</option>';
    const select = (field, label, options) => '<label class="pi-reason-field"><span>' + label + '</span><select class="select" data-pr="' + field + '">' + options + '</select></label>';
    const proto = config.protocol || {};
    MH.modal({ title: '模型思考强度', desc: (source.name || source.id) + ' · ' + saved.id, width: 620, className: 'pi-reason-modal',
      body: '<p class="pi-reason-intro">复用当前来源与已保存的 API Key。校准只保存能力配置，不调用模型。</p>' +
        select('mode', '配置方式', option('auto', '自动匹配资料', initialMode) + option('manual', '手动校准当前接口', initialMode) + option('disabled', '停用思考强度调节', initialMode)) +
        '<div data-pr-reference>' + select('profile', '参考资料', option('', '按精确模型 ID 自动识别', picked) + profiles.map((p) => option(p.id, (p.name || p.modelId) + ' · ' + p.api + ' · ' + piEvidence(p), picked)).join('')) + '<div data-pr-docs></div></div>' +
        '<div data-pr-manual><p class="pi-reason-intro">当前接口：<strong>' + esc(source.api) + '</strong>。跨接口资料仅参考档位，格式须按当前服务手动确认。</p>' +
        '<fieldset class="pi-reason-levels"><legend>可用档位</legend>' + universe.map((v) => '<label><input type="checkbox" data-pr-level="' + esc(v) + '"' + (initialLevels.includes(v) ? ' checked' : '') + '> ' + esc(MH.effortLabel(v)) + '<span>' + esc(v) + '</span></label>').join('') + '</fieldset>' +
        select('default', '默认档位', option('', '请选择', config.defaultEffort || model.defaultEffort || '') + universe.map((v) => option(v, MH.effortLabel(v), config.defaultEffort || model.defaultEffort || '')).join('')) +
        (source.api === 'openai-completions' ? select('format', '思考格式', option('', '请选择当前接口格式', proto.thinkingFormat || '') + ['openai', 'openrouter', 'deepseek', 'together', 'zai', 'qwen', 'qwen-chat-template', 'string-thinking'].map((v) => option(v, v, proto.thinkingFormat || '')).join('')) + select('supports', '发送 reasoning_effort', option('', '请确认当前接口支持情况', String(proto.supportsReasoningEffort)) + option('true', '支持，发送档位参数', String(proto.supportsReasoningEffort)) + option('false', '不支持该参数', String(proto.supportsReasoningEffort))) :
          source.api === 'anthropic-messages' ? select('adaptive', '自适应思考', option('', '请选择当前接口方式', String(proto.forceAdaptiveThinking)) + option('true', '使用自适应思考', String(proto.forceAdaptiveThinking)) + option('false', '使用常规思考预算', String(proto.forceAdaptiveThinking))) : '<p class="pi-reason-intro">使用 Responses 接口的标准强度参数。</p>') +
        '</div><p class="pi-reason-error" role="alert" data-pr-error hidden></p>',
      foot: '<button class="btn btn-plain" type="button" data-pr-reset>恢复自动</button><button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-pr-save>保存校准</button>',
      onMount(dlg, close) {
        const $ = (key) => dlg.querySelector('[data-pr="' + key + '"]');
        const levels = () => [...dlg.querySelectorAll('[data-pr-level]:checked')].map((x) => x.dataset.prLevel);
        const applyProfileLevels = (p) => {
          if (!p) return;
          dlg.querySelectorAll('[data-pr-level]').forEach((x) => { x.checked = (p.levels || []).includes(x.dataset.prLevel); });
          $('default').value = p.defaultEffort || '';
        };
        const sync = (animate) => {
          revealToggle(dlg.querySelector('[data-pr-manual]'), $('mode').value === 'manual', animate);
          revealToggle(dlg.querySelector('[data-pr-reference]'), $('mode').value !== 'disabled', animate);
          const p = profiles.find((p) => p.id === $('profile').value);
          const crossApi = p && (p.api !== source.api || p.adapterSupported === false);
          dlg.querySelector('[data-pr-docs]').innerHTML = piDocs(p) + (crossApi ? '<p class="pi-reason-intro">' + ($('mode').value === 'manual' ? '跨接口参考资料已载入档位，请确认下方当前接口格式后保存。' : '参考资料接口不同，请使用手动校准。') + '</p>' : '');
          [...$('default').options].forEach((o) => { o.disabled = !!o.value && !levels().includes(o.value); });
        };
        $('mode').addEventListener('change', () => {
          if ($('mode').value === 'manual' && !levels().length) applyProfileLevels(profiles.find((p) => p.id === $('profile').value));
          sync(true);
        });
        $('profile').addEventListener('change', () => {
          const p = profiles.find((p) => p.id === $('profile').value);
          if (p && (p.api !== source.api || p.adapterSupported === false) && $('mode').value === 'auto') $('mode').value = 'manual';
          if (p && $('mode').value === 'manual') applyProfileLevels(p);
          sync(true);
        });
        dlg.querySelectorAll('[data-pr-level]').forEach((x) => x.addEventListener('change', () => sync(false)));
        const error = dlg.querySelector('[data-pr-error]');
        let saving = false;
        async function save(reset) {
          if (saving) return;
          let draft;
          try { draft = reset ? { mode: 'auto' } : piReasoningDraft(source, { mode: $('mode').value, profileId: $('profile').value,
            levels: levels(), defaultEffort: $('default').value, thinkingFormat: $('format') && $('format').value,
            supportsReasoningEffort: $('supports') && $('supports').value, forceAdaptiveThinking: $('adaptive') && $('adaptive').value }); }
          catch (e) { error.textContent = e.message; error.hidden = false; return; }
          saving = true; error.hidden = true;
          dlg.querySelectorAll('[data-pr-save], [data-pr-reset]').forEach((b) => { b.disabled = true; });
          try {
            await M.saveModelReasoning(source.id, saved.id, draft, revision);
            if (dlg.isConnected) { close(); MH.toast(reset ? '已恢复自动匹配' : '模型思考强度已保存'); }
          } catch (_) {
            if (dlg.isConnected) { error.textContent = '保存或刷新未确认。请刷新模型来源后核对；当前编辑仍保留。'; error.hidden = false; }
          } finally {
            saving = false;
            if (dlg.isConnected) dlg.querySelectorAll('[data-pr-save], [data-pr-reset]').forEach((b) => { b.disabled = false; });
          }
        }
        dlg.querySelector('[data-pr-save]').addEventListener('click', () => save(false));
        dlg.querySelector('[data-pr-reset]').addEventListener('click', () => save(true));
        if (typeof dlg.addEventListener === 'function') dlg.addEventListener('keydown', (ev) => {
          if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); save(false); }
        });
        if (el.dataset.profile && initialMode === 'manual' && profile) {
          dlg.querySelectorAll('[data-pr-level]').forEach((x) => { x.checked = profile.levels.includes(x.dataset.prLevel); });
          $('default').value = profile.defaultEffort || '';
        }
        sync(false);
      }
    });
  };

  const COMPACT_TOKEN_PRESETS = [100000, 150000, 200000, 300000];
  const COMPACT_RATIO_PRESETS = [30, 50, 70, 80];
  const COMPACT_MODE_OPTS = [{ value: 'native', label: '跟随原生' }, { value: 'custom', label: '手动设置' }];
  const COMPACT_UNIT_OPTS = [{ value: 'ratio', label: '窗口比例 %' }, { value: 'tokens', label: '固定 Token' }];
  const compactLastChoice = {};
  let compactLimits = null, compactError = '';
  async function loadCompactCapabilities() {
    compactError = '';
    try {
      const caps = await MH.api.get('/api/capabilities', { timeoutMs: 8000 });
      const c = caps?.agentDefaults?.autoCompactTokens;
      compactLimits = c?.supported && Array.isArray(c.engines) && c.engines.length > 0 && Number.isSafeInteger(c.min) && Number.isSafeInteger(c.max) ? c : null;
      if (!compactLimits) compactError = '当前后端未提供阈值设置，请更新重启后再试';
    } catch (err) {
      compactLimits = null;
      compactError = K.errText(err) || '未能读取自动压缩设置';
    }
    sched.run();
  }
  const loadCodexCompact = loadCompactCapabilities;
  A['st-compact-retry'] = loadCompactCapabilities;
  function compactRatioSupported() {
    return Boolean(compactLimits && compactLimits.ratioSupported === true);
  }
  function compactMinPct() {
    return Math.round(((compactLimits && typeof compactLimits.minRatio === 'number' ? compactLimits.minRatio : 0.1) * 1000)) / 10;
  }
  function compactMaxPct() {
    return Math.round(((compactLimits && typeof compactLimits.maxRatio === 'number' ? compactLimits.maxRatio : 0.95) * 1000)) / 10;
  }
  function formatCompactK(n) {
    if (!Number.isFinite(n) || n < 0) return '0';
    if (n >= 1000000) return (n / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(n));
  }
  function parseTokenShorthand(raw) {
    const text = String(raw == null ? '' : raw).trim().replace(/,/g, '');
    if (!text) return { empty: true, value: null };
    if (/^\d+$/.test(text)) return { empty: false, value: Number(text) };
    const m = /^(\d+(?:\.\d+)?)\s*([km])$/i.exec(text);
    if (!m) return { empty: false, value: NaN };
    const mult = m[2].toLowerCase() === 'm' ? 1000000 : 1000;
    const val = Math.round(Number(m[1]) * mult);
    return { empty: false, value: Number.isSafeInteger(val) ? val : NaN };
  }
  function parsePercentInput(raw) {
    const text = String(raw == null ? '' : raw).trim().replace(/%$/, '').trim();
    if (!text) return { empty: true, ratio: null, pct: null };
    if (!/^\d+(?:\.\d+)?$/.test(text)) return { empty: false, ratio: NaN, pct: NaN };
    const pct = Number(text);
    if (!Number.isFinite(pct)) return { empty: false, ratio: NaN, pct: NaN };
    return { empty: false, ratio: Math.round((pct / 100) * 1000) / 1000, pct: Math.round(pct * 10) / 10 };
  }
  function compactRatioHint(engineId, ratio) {
    if (!Number.isFinite(ratio) || ratio <= 0) return '输入 10–95 之间的百分比，清空即恢复跟随原生';
    const bigFirst = engineId === 'antigravity' || engineId === 'gemini';
    const w1m = '按 1M 窗口约 ' + formatCompactK(Math.floor(1048576 * ratio)) + ' tokens';
    const w200k = '按 200k 窗口约 ' + formatCompactK(Math.floor(200000 * ratio)) + ' tokens';
    return bigFirst ? (w1m + ' · ' + w200k) : (w200k + ' · ' + w1m);
  }
  function compactTokenHint(tokens) {
    if (!Number.isSafeInteger(tokens) || tokens <= 0) return '支持输入 200k 或具体整数；清空即恢复跟随原生';
    return '当前约 ' + formatCompactK(tokens) + ' tokens（' + tokens.toLocaleString('zh-CN') + '）· 支持输入如 200k，清空恢复跟随原生';
  }
  function compactSuggestedRatio(engineId) {
    const min = compactLimits && typeof compactLimits.minRatio === 'number' ? compactLimits.minRatio : 0.1;
    const max = compactLimits && typeof compactLimits.maxRatio === 'number' ? compactLimits.maxRatio : 0.95;
    const prev = compactLastChoice[engineId];
    if (prev && typeof prev.ratio === 'number' && prev.ratio >= min && prev.ratio <= max) return prev.ratio;
    const advRatio = compactLimits && compactLimits.defaultRatios && compactLimits.defaultRatios[engineId];
    if (typeof advRatio === 'number' && advRatio >= min && advRatio <= max) return advRatio;
    const fallback = engineId === 'antigravity' || engineId === 'gemini' ? 0.3 : 0.7;
    return Math.min(max, Math.max(min, fallback));
  }
  function compactSuggestedDefault(engineId) {
    const min = compactLimits ? compactLimits.min : 1024;
    const max = compactLimits ? compactLimits.max : 2000000;
    const prev = compactLastChoice[engineId];
    if (prev && Number.isSafeInteger(prev.tokens) && prev.tokens >= min && prev.tokens <= max) return prev.tokens;
    const advertised = compactLimits && compactLimits.defaults && compactLimits.defaults[engineId];
    if (Number.isSafeInteger(advertised) && advertised >= min && advertised <= max) return advertised;
    const fallback = engineId === 'antigravity' || engineId === 'gemini' ? 200000 : 150000;
    return Math.min(max, Math.max(min, fallback));
  }
  function syncCompactLivePreview(el) {
    const panel = el && el.closest && el.closest('.st-compact-panel');
    if (!panel) return;
    const engine = el.dataset.engine || '';
    const isRatio = el.dataset.num === 'agentCompactRatio';
    const hint = panel.querySelector('[data-compact-hint]');
    if (isRatio) {
      const parsed = parsePercentInput(el.value);
      const valid = !parsed.empty && Number.isFinite(parsed.ratio) && parsed.pct >= compactMinPct() && parsed.pct <= compactMaxPct();
      panel.querySelectorAll('[data-action="st-compact-preset"]').forEach((chip) => {
        chip.classList.toggle('is-on', valid && Number(chip.dataset.value) === parsed.pct);
      });
      if (hint) hint.textContent = parsed.empty ? '清空后回车或失焦将恢复「跟随原生」' : valid ? compactRatioHint(engine, parsed.ratio) : ('请输入 ' + compactMinPct() + '–' + compactMaxPct() + ' 之间的百分比');
    } else {
      const parsed = parseTokenShorthand(el.value);
      const min = compactLimits ? compactLimits.min : 1024;
      const max = compactLimits ? compactLimits.max : 2000000;
      const valid = !parsed.empty && Number.isSafeInteger(parsed.value) && parsed.value >= min && parsed.value <= max;
      panel.querySelectorAll('[data-action="st-compact-preset"]').forEach((chip) => {
        chip.classList.toggle('is-on', valid && Number(chip.dataset.value) === parsed.value);
      });
      if (hint) hint.textContent = parsed.empty ? '清空后回车或失焦将恢复「跟随原生」' : valid ? compactTokenHint(parsed.value) : ('请输入 ' + min + ' 至 ' + max + ' 的整数（或如 200k）');
    }
  }
  function compactRows(a) {
    if (!compactLimits) {
      return [row('agcompact', '上下文自动压缩', esc(compactError || '正在读取支持范围…'),
        compactError ? btn('重新读取', 'st-compact-retry', { cls: 'btn-plain' }) : '')];
    }
    if (!compactLimits.engines.includes(a.id)) {
      return [row('agcompact', '上下文自动压缩', '是否压缩和触发条件由智能体决定', valueText('跟随原生'))];
    }
    const savedTokens = adv(a.id, 'autoCompactTokens');
    const savedRatio = adv(a.id, 'autoCompactRatio');
    const hasTokens = Number.isSafeInteger(savedTokens) && savedTokens >= compactLimits.min && savedTokens <= compactLimits.max;
    const minRatio = typeof compactLimits.minRatio === 'number' ? compactLimits.minRatio : 0.1;
    const maxRatio = typeof compactLimits.maxRatio === 'number' ? compactLimits.maxRatio : 0.95;
    const hasRatio = compactRatioSupported() && typeof savedRatio === 'number' && Number.isFinite(savedRatio) && savedRatio >= minRatio && savedRatio <= maxRatio;
    const isCustom = hasRatio || hasTokens;
    const unitMode = hasRatio ? 'ratio' : 'tokens';
    if (hasRatio) compactLastChoice[a.id] = { ...(compactLastChoice[a.id] || {}), unit: 'ratio', ratio: savedRatio };
    else if (hasTokens) compactLastChoice[a.id] = { ...(compactLastChoice[a.id] || {}), unit: 'tokens', tokens: savedTokens };

    const label = a.name || (typeof MH.engineName === 'function' ? MH.engineName(a.id) : '') || a.id;
    const desc = !isCustom
      ? '跟随 ' + esc(label) + ' 原生策略，不额外触发压缩'
      : a.id === 'codex'
        ? '上下文达到下方设定阈值时，由 Codex 原生自动压缩'
        : '达到下方阈值后在下一轮发送前自动精简（支持原生 /compact 时优先压缩，否则自动轻会话交接并剥离旧图）';
    const modeRow = row('agcompact', '上下文自动压缩', desc,
      seg('agcompact', COMPACT_MODE_OPTS, isCustom ? 'custom' : 'native', 'st-compact-mode',
        ' data-id="' + esc(a.id) + '" data-engine="' + esc(a.id) + '"' + (a.enabled ? '' : ' disabled')));
    if (!isCustom) return [modeRow];

    const unitRowHtml = compactRatioSupported()
      ? '<div class="st-compact-subrow">' +
          '<span class="st-compact-sublabel" id="lb-agcompact-unit">触发方式</span>' +
          seg('agcompact-unit', COMPACT_UNIT_OPTS, unitMode, 'st-compact-unit',
            ' data-id="' + esc(a.id) + '" data-engine="' + esc(a.id) + '"' + (a.enabled ? '' : ' disabled')) +
        '</div>'
      : '';

    let thresholdCtrl = '';
    let hintText = '';
    if (unitMode === 'ratio') {
      const savedPct = Math.round(savedRatio * 1000) / 10;
      const presets = COMPACT_RATIO_PRESETS.filter(p => p >= compactMinPct() && p <= compactMaxPct());
      const presetHtml = '<div class="st-compact-presets" role="group" aria-label="快捷比例">' + presets.map(p =>
        '<button class="st-compact-chip' + (Math.abs(savedPct - p) < 0.05 ? ' is-on' : '') + '" type="button" data-action="st-compact-preset" data-unit="ratio" data-engine="' + esc(a.id) + '" data-value="' + p + '"' + (a.enabled ? '' : ' disabled') + '>' + p + '%</button>'
      ).join('') + '</div>';
      thresholdCtrl = '<div class="st-compact-threshold">' + presetHtml +
        '<span class="st-compact-input"><input class="input" type="text" inputmode="decimal" autocomplete="off" data-num="agentCompactRatio" data-engine="' + esc(a.id) + '" data-k="agentCompactRatio-' + esc(a.id) + '" aria-label="触发比例百分比" placeholder="如 30" value="' + esc(savedPct) + '"' + (a.enabled ? '' : ' disabled') + '><span>%</span></span></div>';
      hintText = compactRatioHint(a.id, savedRatio);
    } else {
      const presets = COMPACT_TOKEN_PRESETS.filter(n => n >= compactLimits.min && n <= compactLimits.max);
      const presetHtml = '<div class="st-compact-presets" role="group" aria-label="快捷阈值">' + presets.map(n =>
        '<button class="st-compact-chip' + (savedTokens === n ? ' is-on' : '') + '" type="button" data-action="st-compact-preset" data-unit="tokens" data-engine="' + esc(a.id) + '" data-value="' + n + '"' + (a.enabled ? '' : ' disabled') + '>' + Math.round(n / 1000) + 'k</button>'
      ).join('') + '</div>';
      thresholdCtrl = '<div class="st-compact-threshold">' + presetHtml +
        '<span class="st-compact-input is-wide"><input class="input" type="text" inputmode="text" autocomplete="off" data-num="agentCompact" data-engine="' + esc(a.id) + '" data-k="agentCompact-' + esc(a.id) + '" aria-label="触发阈值 tokens" placeholder="如 200k" value="' + esc(savedTokens) + '"' + (a.enabled ? '' : ' disabled') + '><span>tokens</span></span></div>';
      hintText = compactTokenHint(savedTokens);
    }

    const panelHtml = '<div class="st-compact-panel" data-compact-panel="' + esc(a.id) + '">' +
      unitRowHtml +
      '<div class="st-compact-subrow">' +
        '<span class="st-compact-sublabel">触发阈值</span>' +
        thresholdCtrl +
      '</div>' +
      '<p class="st-compact-hint" data-compact-hint>' + esc(hintText) + '</p>' +
    '</div>';
    return [modeRow, panelHtml];
  }
  function compactRow(a) {
    return compactRows(a).join('');
  }
  async function commitCompactPatch(engine, patch, checkFn, rollbackEl, rollbackVal) {
    const saved = await patchAgent(engine, patch).catch(() => null);
    const ok = Boolean(saved && checkFn(saved?.agentDefaults?.[engine] || {}));
    if (!ok) {
      if (rollbackEl && rollbackVal !== undefined) rollbackEl.value = rollbackVal;
      if (saved) MH.toast('后端未确认压缩阈值，请更新重启后再试');
      return false;
    }
    sched.run();
    return true;
  }
  async function saveAgentCompact(el, explicitEngine) {
    const engine = explicitEngine || (el && el.dataset && el.dataset.engine) || 'codex';
    if (!compactLimits || !compactLimits.engines.includes(engine) || (el && el.disabled)) return;
    const old = adv(engine, 'autoCompactTokens') ?? null;
    const parsed = parseTokenShorthand(el && el.value);
    if (!parsed.empty && (!Number.isSafeInteger(parsed.value) || parsed.value < compactLimits.min || parsed.value > compactLimits.max)) {
      if (el) el.value = old ?? '';
      MH.toast('请输入 ' + compactLimits.min + ' 至 ' + compactLimits.max + ' 的整数（或如 200k），清空恢复跟随原生');
      return;
    }
    const value = parsed.empty ? null : parsed.value;
    if (old === value && (value !== null || adv(engine, 'autoCompactRatio') == null)) return;
    if (value !== null) compactLastChoice[engine] = { ...(compactLastChoice[engine] || {}), unit: 'tokens', tokens: value };
    const patch = compactRatioSupported() ? { autoCompactTokens: value, autoCompactRatio: null } : { autoCompactTokens: value };
    await commitCompactPatch(engine, patch, d => (d.autoCompactTokens ?? null) === value && (d.autoCompactRatio ?? null) === null, el, old ?? '');
  }
  async function saveAgentCompactRatio(el, explicitEngine) {
    const engine = explicitEngine || (el && el.dataset && el.dataset.engine) || 'codex';
    if (!compactLimits || !compactRatioSupported() || !compactLimits.engines.includes(engine) || (el && el.disabled)) return;
    const oldRatio = adv(engine, 'autoCompactRatio') ?? null;
    const oldPctStr = oldRatio != null ? String(Math.round(oldRatio * 1000) / 10) : '';
    const parsed = parsePercentInput(el && el.value);
    if (!parsed.empty && (!Number.isFinite(parsed.ratio) || parsed.pct < compactMinPct() || parsed.pct > compactMaxPct())) {
      if (el) el.value = oldPctStr;
      MH.toast('请输入 ' + compactMinPct() + '% 至 ' + compactMaxPct() + '% 的数值，清空恢复跟随原生');
      return;
    }
    const ratio = parsed.empty ? null : parsed.ratio;
    if (oldRatio === ratio && (ratio !== null || adv(engine, 'autoCompactTokens') == null)) return;
    if (ratio !== null) compactLastChoice[engine] = { ...(compactLastChoice[engine] || {}), unit: 'ratio', ratio };
    await commitCompactPatch(engine, { autoCompactRatio: ratio, autoCompactTokens: null },
      d => (d.autoCompactRatio ?? null) === ratio && (d.autoCompactTokens ?? null) === null, el, oldPctStr);
  }
  function saveCodexCompact(el) {
    return saveAgentCompact(el, 'codex');
  }
  A['st-compact-mode'] = async (el) => {
    const engine = el && el.dataset && el.dataset.engine;
    const mode = el && el.dataset && el.dataset.value;
    if (!engine || !mode || !compactLimits || !compactLimits.engines.includes(engine) || el.disabled) return;
    if (K.pressSeg && typeof el.closest === 'function') K.pressSeg(el);
    const curTokens = adv(engine, 'autoCompactTokens') ?? null;
    const curRatio = adv(engine, 'autoCompactRatio') ?? null;
    if (mode === 'native') {
      if (curTokens !== null) compactLastChoice[engine] = { ...(compactLastChoice[engine] || {}), unit: 'tokens', tokens: curTokens };
      if (curRatio !== null) compactLastChoice[engine] = { ...(compactLastChoice[engine] || {}), unit: 'ratio', ratio: curRatio };
      if (curTokens === null && curRatio === null) return;
      const patch = compactRatioSupported() ? { autoCompactTokens: null, autoCompactRatio: null } : { autoCompactTokens: null };
      await commitCompactPatch(engine, patch, d => (d.autoCompactTokens ?? null) === null && (d.autoCompactRatio ?? null) === null);
      return;
    }
    if (curTokens !== null || curRatio !== null) return;
    const wantUnit = compactRatioSupported() && compactLastChoice[engine]?.unit !== 'tokens' ? 'ratio' : 'tokens';
    if (wantUnit === 'ratio') {
      const nextRatio = compactSuggestedRatio(engine);
      await commitCompactPatch(engine, { autoCompactRatio: nextRatio, autoCompactTokens: null },
        d => (d.autoCompactRatio ?? null) === nextRatio && (d.autoCompactTokens ?? null) === null);
    } else {
      const nextTokens = compactSuggestedDefault(engine);
      const patch = compactRatioSupported() ? { autoCompactTokens: nextTokens, autoCompactRatio: null } : { autoCompactTokens: nextTokens };
      await commitCompactPatch(engine, patch, d => (d.autoCompactTokens ?? null) === nextTokens && (d.autoCompactRatio ?? null) === null);
    }
  };
  A['st-compact-unit'] = async (el) => {
    const engine = el && el.dataset && el.dataset.engine;
    const unit = el && el.dataset && el.dataset.value;
    if (!engine || !unit || !compactLimits || !compactLimits.engines.includes(engine) || el.disabled) return;
    if (unit === 'ratio' && !compactRatioSupported()) return;
    if (K.pressSeg && typeof el.closest === 'function') K.pressSeg(el);
    if (unit === 'ratio') {
      if (adv(engine, 'autoCompactRatio') != null) return;
      const curTok = adv(engine, 'autoCompactTokens');
      if (curTok != null) compactLastChoice[engine] = { ...(compactLastChoice[engine] || {}), tokens: curTok };
      const nextRatio = compactSuggestedRatio(engine);
      await commitCompactPatch(engine, { autoCompactRatio: nextRatio, autoCompactTokens: null },
        d => (d.autoCompactRatio ?? null) === nextRatio && (d.autoCompactTokens ?? null) === null);
    } else {
      if (adv(engine, 'autoCompactTokens') != null) return;
      const curRatio = adv(engine, 'autoCompactRatio');
      if (curRatio != null) compactLastChoice[engine] = { ...(compactLastChoice[engine] || {}), ratio: curRatio };
      const nextTokens = compactSuggestedDefault(engine);
      const patch = compactRatioSupported() ? { autoCompactTokens: nextTokens, autoCompactRatio: null } : { autoCompactTokens: nextTokens };
      await commitCompactPatch(engine, patch, d => (d.autoCompactTokens ?? null) === nextTokens && (d.autoCompactRatio ?? null) === null);
    }
  };
  A['st-compact-preset'] = (el) => {
    const engine = el && el.dataset && el.dataset.engine;
    const value = el && el.dataset && el.dataset.value;
    const unit = el && el.dataset && el.dataset.unit;
    if (!engine || !value || el.disabled) return;
    if (unit === 'ratio') saveAgentCompactRatio({ value: String(value), dataset: { engine }, disabled: false }, engine);
    else saveAgentCompact({ value: String(value), dataset: { engine }, disabled: false }, engine);
  };
  function agentDetail(id) {
    if (id === 'pi') { const groups = piReasoningGroups(); groups.splice(1, 0, agentVersionCard(id)); return groups; }
    const cr = crumb('#/settings/agents', '智能体');
    if (!M.harnessesLoaded) {
      if (harnessErr) return [head(MH.engineName(id), '', recheckBtn(), cr, MH.tile(id, 32)), card('status', { body: K.errorBlock('读取本机智能体失败', harnessErr, 'st-harness-retry') })];
      return [head(MH.engineName(id), '正在检测本机智能体…', recheckBtn(), cr, MH.tile(id, 32)), card('status', { title: '状态', body: K.skeletonRows(2) })];
    }
    const h = harness(id);
    if (!h) {
      return [head(MH.engineName(id), '', null, cr, MH.tile(id, 32, 'is-offline')), card('status', { body: K.empty('bot', '没有找到这个智能体', '它不在本机可识别的智能体列表里。', '<a class="btn btn-secondary" href="#/settings/agents">返回智能体列表</a>') })];
    }
    const a = agentInfo(h);
    const st = agentState(a, false);
    const sub = esc([a.provider, a.version ? '版本 ' + a.version : a.versionText].filter(Boolean).join(' · '));
    const lead = a.found && st.badge ? MH.badgedTile(a.id, 32, st.badge, st.text) : MH.tile(a.id, 32, a.found && a.enabled ? '' : 'is-offline');
    const g = [head(a.name, sub, recheckBtn(), cr, lead)];
    g.push(agentVersionCard(id));
    const args = Array.isArray(a.args) ? a.args.join(' ') : '';
    const tech = [
      row('proto', '接入协议', null, valueText(esc(PROTOCOL[a.protocol] || a.protocol || '未知'))),
      row('cmdpath', '命令位置', a.command ? '<span class="st-path">' + esc(a.command) + '</span>' : '没有找到', a.command ? K.copyBtn(a.command, '复制路径') : ''),
      row('args', '启动参数', args ? '<span class="st-path">' + esc(args) + '</span>' : '没有', '')
    ];

    if (!a.found) {
      const inst = INST[a.id];
      const busyInstall = !!(a.installing || (inst && inst.running));
      const stateDesc = busyInstall
        ? '正在安装 ' + esc(a.name) + ' 的命令行工具，完成后会自动重新检测…'
        : a.installable
          ? '在 PATH 和常见安装位置都没有找到 ' + esc(a.name) + ' 的命令行工具。可以直接点右侧「安装」，或手动安装后点「重新检测」。'
          : '在 PATH 和常见安装位置都没有找到 ' + esc(a.name) + ' 的命令行工具。该智能体不支持在彗心内一键安装，请在官方渠道安装后点「重新检测」。';
      const stateCtrl = busyInstall
        ? '<span class="st-state"><span class="spinner spinner-sm"></span>安装中…</span>'
        : a.installable
          ? stateTag(a) + btn('安装', 'st-agent-install', { cls: 'btn-primary', icon: 'download', data: ' data-id="' + esc(a.id) + '"', k: 'install-' + a.id, aria: '安装 ' + a.name })
          : stateTag(a);
      const rows = [row('state', busyInstall ? '正在安装' : '没有安装', stateDesc, stateCtrl)];
      if (a.installCmd) {
        rows.push(row('installcmd', '安装命令', '也可以复制命令在终端手动安装，完成后点「重新检测」', K.cmd(a.installCmd, '复制安装命令')));
      }
      if (inst && inst.done && !inst.ok) {
        rows.push(row('installerr', '上次安装未完成', esc(inst.error || '安装命令未成功，可查看日志或手动在终端安装'),
          btn('查看日志', 'st-agent-install-log', { cls: 'btn-ghost', data: ' data-id="' + esc(a.id) + '"', k: 'instlog-' + a.id })));
      }
      g.push(card('status', { title: '状态', rows }));
    } else {
      const authDetail = a.auth && a.auth.detail ? String(a.auth.detail).trim() : '';
      const cred = agentCredParts(a);
      const needLogin = a.state === 'login' || a.state === 'error' || a.state === 'unknown';
      const loginDesc = a.state === 'ok' ? '' : a.state === 'login' ? '这台电脑上没有找到登录凭据' : a.state === 'error' ? '登录状态读取异常，重新登录通常可以解决' : '暂时无法确认登录状态';
      const stateHtml = authDetail ? stateTag(a, rechecking).replace('<span class="st-state', '<span data-tip="' + esc(authDetail) + '" tabindex="0" class="st-state') : stateTag(a, rechecking);
      const credCtrl = cred.email || cred.source
        ? '<div class="st-cred-chips">' +
          (cred.email ? '<span class="st-cred-chip is-acct">' + MH.icon('user', 'ic-xs') + esc(cred.email) + '</span>' : '') +
          (cred.source ? '<span class="st-cred-chip">' + MH.icon('key', 'ic-xs') + esc(cred.source) + '</span>' : '') +
          '</div>'
        : '<span class="st-state is-dim">' + esc(a.state === 'login' ? '未发现本机登录凭证' : '由命令行自行管理') + '</span>';
      const rows = [
        row('enabled', '启用', '停用后不会出现在智能体选择里，已有任务记录不受影响',
          sw('en-' + a.id, a.enabled, { action: 'st-agent-enable', setting: 'enabled', data: ' data-id="' + esc(a.id) + '"', aria: '启用 ' + a.name })),
        row('login', '登录状态', esc(loginDesc), stateHtml),
        row('cred', '账号与凭证', '只展示本机检测到的脱敏账号与凭证位置，不读取明文密钥', credCtrl)
      ];
      if (a.loginCmd && needLogin) rows.push(row('logincmd', '登录命令', '在终端运行这条命令登录，完成后点「重新检测」', K.cmd(a.loginCmd, '复制登录命令')));
      else if (a.loginCmd) tech.push(row('logincmd', '登录命令', '需要重新登录时在终端运行', K.cmd(a.loginCmd, '复制登录命令')));
      g.push(card('status', { title: '状态', rows, foot: '彗心只检查这台电脑上的凭证位置与登录态，不读取也不保存明文密钥。' }));
      if (a.id === 'antigravity' && MH.agyAccounts && typeof MH.agyAccounts.renderSettingsCard === 'function') {
        g.push({ key: 'agy-accounts', html: MH.agyAccounts.renderSettingsCard() });
      }
      if (QUOTA_ENGINES.has(a.id)) g.push(agentQuotaCard(a));

      const c = CAT[a.id];
      const busy = !!(c && c.status === 'loading');
      const model = adv(a.id, 'model'), effort = adv(a.id, 'effort'), mode = a.id === 'dsh' ? 'native' : adv(a.id, 'executionMode') ? M.normalizeExecutionMode(a.id, adv(a.id, 'executionMode')) : null;
      const style = adv(a.id, 'outputStyle') || 'default';
      const thoughts = adv(a.id, 'showThoughts') !== false;
      const dis = !a.enabled;
      g.push(card('defaults', {
        title: esc(a.name) + ' 全局默认值',
        rows: [
          row('agmodel', '默认模型', '在所有项目和空间中作为新对话的默认模型',
            picker('agmodel', 'model', model ? esc(modelName(a.id, model)) : '不指定', { data: ' data-scope="agent" data-engine="' + esc(a.id) + '"', busy, disabled: dis })),
          row('ageffort', '思考强度', '越高回复越慢、越深入',
            picker('ageffort', 'effort', effort ? esc(MH.effortLabel(effort)) : '默认', { data: ' data-scope="agent" data-engine="' + esc(a.id) + '"', busy, disabled: dis })),
          row('agsub', '子智能体模型', a.id === 'claude' ? 'Claude Code 支持单独配置；当前彗心后端尚未接入此设置' : '当前彗心后端尚未接入此设置',
            '<button class="st-picker" type="button" data-action="st-subagent" data-id="' + esc(a.id) + '" disabled aria-disabled="true" data-tip="当前彗心后端尚未接入此设置">尚未接入' + MH.icon('chevron-down', 'st-picker-chev') + '</button>'),
          row('agmode', '默认权限', mode ? esc(MH.MODE_INFO[mode].short || MH.MODE_INFO[mode].desc) : '跟随「通用」里的设置（' + esc(MH.modeLabel(M.normalizeExecutionMode(a.id, sv('executionMode')))) + '）',
            picker('agmode', 'mode', mode ? esc(MH.modeLabel(mode)) : '跟随全局', { icon: mode ? MH.icon(MH.MODE_INFO[mode].icon, 'st-picker-ic') : '', data: ' data-scope="agent" data-id="' + esc(a.id) + '"', disabled: dis })),
          ...compactRows(a),
          row('agstyle', '回复风格', style === 'concise' ? '只给结论和必要步骤' : style === 'detailed' ? '解释思路、取舍和验证方法' : '由智能体自己决定详略',
            seg('agstyle', STYLE_OPTS, style, 'st-style', ' data-id="' + esc(a.id) + '"')),
          row('agthought', '显示思考摘要', '执行时显示智能体公开返回的思考摘要',
            sw('agthought', thoughts, { action: 'st-agent-def', setting: 'showThoughts', data: ' data-id="' + esc(a.id) + '"', described: true }))
        ],
        foot: '对话中可另选模型、思考强度和权限，不会改写这里的默认值。团队成员已指定的配置和空间限制仍然有效。'
      }));

      g.push(card('models', {
        title: '可用模型',
        note: c && c.status === 'ready' && c.models.length ? c.models.length + ' 个' : '',
        action: '<button class="icon-btn icon-btn-sm" type="button" data-action="st-models-retry" data-id="' + esc(a.id) + '" data-k="mrefresh" data-tip="重新读取" aria-label="重新读取模型目录"' + (busy ? ' disabled' : '') + '>' + MH.icon('refresh') + '</button>',
        body: modelsBody(a),
        foot: c && c.status === 'ready' && c.models.length ? '模型列表来自 ' + esc(a.name) + ' 命令行。' : ''
      }));

      const chk = CHECK[a.id];
      g.push(card('caps', {
        title: '能力',
        action: btn(chk && chk.status === 'loading' ? '正在检查' : '检查连接', 'st-agent-check', { cls: 'btn-plain', data: ' data-id="' + esc(a.id) + '"', k: 'check', busy: chk && chk.status === 'loading', disabled: !a.enabled || (chk && chk.status === 'loading') }),
        body: capsBody(a)
      }));
    }

    g.push(techGroup('tech-' + a.id, tech, '接入协议、命令位置和启动参数' + (a.found && a.loginCmd && a.state === 'ok' ? '，以及登录命令' : '')));
    return g;
  }

  SECT.agents = {
    groups(sub) { return sub ? agentDetail(sub) : agentList(); },
    mount(c) {
      loadVersions(false);
      c.offs.push(MH.on('quota:updated', () => sched.run()));
      c.offs.push(MH.on('quota:error', () => sched.run()));
      c.offs.push(MH.on('agy-accounts:updated', () => sched.run()));
      if (c.host && MH.agyAccounts) {
        const onAgyClick = (e) => MH.agyAccounts.handleClick(e);
        c.host.addEventListener('click', onAgyClick);
        c.offs.push(() => c.host.removeEventListener('click', onAgyClick));
      }
      if (c.sub === 'antigravity' && MH.agyAccounts && typeof MH.agyAccounts.load === 'function') {
        MH.agyAccounts.load({ detect: true }).catch(() => {});
      }
      if (c.sub === 'pi') {
        if (MH.cachePolicyUI) c.offs.push(MH.cachePolicyUI.mount(c.host));
        loadPiContextPolicy();
        loadPiReasoning();
        c.offs.push(MH.on('modelSources', () => { loadPiCatalogs(); loadPiContextPolicy(); }));
        return;
      }
      ensureHarnesses();
      if (c.sub) loadCompactCapabilities();
      if (!c.sub || QUOTA_ENGINES.has(c.sub)) loadSettingsQuota(false, c.sub || undefined).catch(() => {});
      if (c.sub) {
        let done = false;
        const run = () => {
          const h = harness(c.sub);
          if (done || !h) return;
          done = true;
          if (h.found && (!CAT[c.sub] || CAT[c.sub].status === 'error')) loadCatalog(c.sub);
        };
        if (M.harnessesLoaded) run();
        else c.offs.push(MH.on('harnesses', run));
      }
    }
  };

  /* ---------------------------- 协作 ---------------------------- */
  /* 同时执行：后端按 maxConcurrentTasks（全局）和 maxConcurrentPerEngine（每个引擎）调度，范围 1 到 32。
     规则（与后端 tasks.js 一致）：同一个对话的回合按顺序；不同对话（含同一项目下的多个对话）可按并发上限同时执行；每个智能体的上限不会超过全局上限。 */
  const PAR_MAX = 32;
  const parN = (v) => { const n = Math.floor(Number(v)); return isFinite(n) && n >= 1 ? Math.min(PAR_MAX, n) : 1; };
  function parSteps(key, value, max) {
    let out = '';
    for (let n = 1; n <= PAR_MAX; n++) {
      const off = n > max;
      out += '<option value="' + n + '"' + (n === value ? ' selected' : '') + (off ? ' disabled' : '') + '>' + n + ' 个</option>';
    }
    return '<select class="input" data-parallel data-setting="' + key + '" data-k="' + key + '" aria-labelledby="lb-' + key + '" aria-describedby="ds-' + key + '">' + out + '</select>';
  }
  function parallelGroup() {
    const total = parN(sv('maxConcurrentTasks'));
    const per = Math.min(parN(sv('maxConcurrentPerEngine')), total);
    const running = M.activeTasks ? M.activeTasks().length : 0;
    const queued = M.queuedTasks ? M.queuedTasks().length : 0;
    const q = queued ? '，' + queued + ' 个在排队' : '';
    const live = running
      ? '<span class="st-live is-on"><i class="st-live-dot" aria-hidden="true"></i>现在有 ' + running + ' 个任务在执行' + q + '</span>'
      : '<span class="st-live">现在没有任务在执行' + q + '</span>';
    const rule = (ic, t) => '<li>' + MH.icon(ic) + '<span>' + t + '</span></li>';
    return card('parallel', {
      title: '同时执行', note: live,
      rows: [
        row('maxConcurrentTasks', '同时执行的任务', '所有智能体加起来，最多同时执行几个任务', parSteps('maxConcurrentTasks', total, PAR_MAX)),
        row('maxConcurrentPerEngine', '每个智能体', '例如所有 Codex 任务加起来最多同时执行几个，不会超过上面的总数', parSteps('maxConcurrentPerEngine', per, total)),
        '<div class="st-rule"><p>当前全局上限 ' + total + '，每个智能体上限 ' + per + '。提高并发上限可让同项目/跨项目的多个对话与受管子智能体真正并行执行（最高 32 个）；来源和账号限额仍生效。</p>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-action="st-parallel-adopt" data-preset="4"' + (total === 4 && per === 4 ? ' disabled' : '') + '>采用 4 个并发</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-action="st-parallel-adopt" data-preset="16"' + (total === 16 && per === 16 ? ' disabled' : '') + '>采用 16 个并发</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-action="st-parallel-adopt" data-preset="32"' + (total === 32 && per === 32 ? ' disabled' : '') + '>采用 32 个并发</button></div></div>',
        '<div class="st-rule"><ul class="st-rules" aria-label="排队规则">' +
          rule('list', '同一个对话里的回合始终按顺序执行。') +
          rule('layers', '不同对话（包括同一项目目录）可按并发上限同时执行。') +
          rule('gauge', '提高上限后会补充启动排队任务；降低上限不会中止已运行任务。更多并发会占用更多资源和额度。') + '</ul></div>'
      ]
    });
  }
  A['st-parallel-adopt'] = function (el) {
    if (el.disabled) return;
    const n = Math.max(1, Math.min(PAR_MAX, Math.floor(Number(el.dataset.preset) || 4)));
    el.disabled = true;
    return patch({ maxConcurrentTasks: n, maxConcurrentPerEngine: n }, null, { instant: true, failText: '没能保存同时执行的设置' })
      .then(() => MH.toast('已采用全局 ' + n + '、每个智能体 ' + n + '；来源与账号限额继续生效', { icon: 'check-circle' }), () => {})
      .finally(() => { if (el.isConnected) el.disabled = false; });
  };
  A['st-parallel'] = function (el) {
    const key = el.dataset.setting, n = Number(el.tagName === 'SELECT' ? el.value : el.dataset.value);
    if (key !== 'maxConcurrentTasks' && key !== 'maxConcurrentPerEngine') return;
    if (!Number.isInteger(n) || !(n >= 1 && n <= PAR_MAX)) return;
    const total = parN(sv('maxConcurrentTasks'));
    const per = parN(sv('maxConcurrentPerEngine'));
    if (key === 'maxConcurrentPerEngine' && n > total) return;
    if (n === (key === 'maxConcurrentTasks' ? total : Math.min(per, total))) return;
    const body = { [key]: n };
    // 调低全局上限时，每个智能体的上限一起调低（否则它不会生效，界面也会误导）
    if (key === 'maxConcurrentTasks' && per > n) body.maxConcurrentPerEngine = n;
    if (el.tagName !== 'SELECT') K.pressSeg(el);
    const okText = key === 'maxConcurrentTasks'
      ? '已改为最多同时执行 ' + n + ' 个任务' + (body.maxConcurrentPerEngine ? '，每个智能体最多 ' + n + ' 个' : '')
      : '已改为每个智能体最多同时执行 ' + n + ' 个任务';
    patch(body, null, { instant: true, failText: '没能保存同时执行的设置' })
      .then(() => MH.toast(okText, { icon: 'check-circle', duration: 2400 }), () => {});
  };

  function piTurnPolicyGroup() {
    const ms = sv('piTurnTimeoutMs') ?? 0;
    return card('pi-turn-policy', { title: 'Pi 任务时长', rows: [
      row('piTurnTimeoutMs', '单轮任务时长上限', '0 表示不限时；可设置至 86400 秒（24 小时）。只对之后开始的 Pi 任务生效。',
        '<span class="st-num"><input class="input st-num-input" type="number" min="0" max="86400" step="1" value="' + esc(ms / 1000) + '" data-runtime-policy="piTurnTimeoutMs" data-k="piTurnTimeoutMs" aria-labelledby="lb-piTurnTimeoutMs" aria-describedby="ds-piTurnTimeoutMs"><span class="st-num-unit">秒</span></span>')
    ], foot: '这是整轮任务上限，不是单次模型请求时限；设置非零值时，等待审批也计入。不限时仍可手动停止，命令超时和请求重试预算保持不变；超时不会自动重发任务。' });
  }
  function runtimePolicyGroup() {
    const ttl = sv('idleRuntimeTtlMs') ?? 600000, idle = sv('maxIdleRuntimes') ?? 4;
    const number = (key, value, max, unit, step) => '<span class="st-num"><input class="input st-num-input" type="number" inputmode="decimal" min="0" max="' + max + '" step="' + (step || 1) + '" value="' + esc(value) + '" data-runtime-policy="' + key + '" data-k="' + key + '" aria-labelledby="lb-' + key + '" aria-describedby="ds-' + key + '"><span class="st-num-unit">' + unit + '</span></span>';
    return card('runtime-policy', { title: '空闲执行环境', rows: [
      row('idleRuntimeTtlMs', '空闲保留时间', '0 表示任务结束后不保留空闲环境；最长 24 小时', number('idleRuntimeTtlMs', ttl / 1000, 86400, '秒', 0.001)),
      row('maxIdleRuntimes', '最多保留空闲环境', '0 表示不保留；超出数量时优先回收较早空闲的环境', number('maxIdleRuntimes', idle, 32, '个'))
    ], foot: '只回收执行环境，不删除聊天记录。正在运行或等待审批的任务不会被回收；下次执行时按引擎能力重新启动或恢复会话。' });
  }
  A['st-runtime-policy'] = function (el) {
    const key = el.dataset.runtimePolicy;
    if (!['piTurnTimeoutMs', 'idleRuntimeTtlMs', 'maxIdleRuntimes'].includes(key)) return;
    const factor = key === 'maxIdleRuntimes' ? 1 : 1000, max = factor === 1000 ? 86400000 : 32;
    const value = Number(el.value) * factor, previous = sv(key) ?? (key === 'piTurnTimeoutMs' ? 0 : factor === 1000 ? 60000 : 2);
    const label = key === 'piTurnTimeoutMs' ? 'Pi 任务时长设置' : '空闲环境设置';
    if (!String(el.value).trim() || !Number.isInteger(value) || value < 0 || value > max) { el.value = previous / factor; MH.toast('请输入 0 至 ' + max / factor + ' 之间的有效数值'); return; }
    if (value === previous) return;
    patch({ [key]: value }, null, { instant: true, failText: '未能保存' + label }).then(() => MH.toast(label + '已保存'), () => { el.value = (M.settings[key] ?? previous) / factor; });
  };
  function engineLimitsGroup() {
    const limits = sv('engineConcurrencyLimits') || {};
    const ids = [...new Set(M.agents().map(a => a.id).concat('pi', Object.keys(limits)))];
    return card('engine-limits', { title: '按智能体单独限制', rows: ids.map(id => {
      let opts = '<option value="">跟随默认</option>';
      for (let n = 1; n <= PAR_MAX; n++) opts += '<option value="' + n + '"' + (limits[id] === n ? ' selected' : '') + '>' + n + ' 个</option>';
      return row(esc('engine-limit-' + id), esc(MH.engineName(id)), '', '<select class="input" data-engine-limit="' + esc(id) + '" data-k="engine-limit-' + esc(id) + '" aria-labelledby="lb-engine-limit-' + esc(id) + '">' + opts + '</select>');
    }), foot: '可以给某个智能体单独设上限，仍不会超过上面的总数。设置上限不代表这个智能体已经安装或可用。' });
  }
  A['st-engine-limit'] = function (el) {
    const id = el.dataset.engineLimit, raw = el.value, n = Number(raw);
    if (!id || (raw !== '' && (!Number.isInteger(n) || n < 1 || n > PAR_MAX))) return;
    const limits = { ...(sv('engineConcurrencyLimits') || {}) };
    if (raw === '') delete limits[id]; else limits[id] = n;
    patch({ engineConcurrencyLimits: limits }, null, { instant: true, failText: '未能保存上限' }).catch(() => { el.value = String(M.settings.engineConcurrencyLimits?.[id] || ''); });
  };

  SECT.collab = {
    groups() {
      const teams = M.teams();
      return [
        head('协作', '多个智能体怎样同时工作、怎样接力，以及对话命令怎样调用。', null, null, secIcon('collab')),
        parallelGroup(),
        piTurnPolicyGroup(),
        runtimePolicyGroup(),
        engineLimitsGroup(),
        card('context', {
          title: '上下文接力',
          rows: [
            row('shareContext', '共享上下文', '换智能体接手时，带上其他智能体的回复和摘要', sw('shareContext', sv('shareContext') !== false, { described: true })),
            row('ctxmax', '转交上限', '历史超过这个长度时，省略较早的内容并注明省略了哪些',
              '<span class="st-saved" data-saved="ctxmax" aria-hidden="true">已保存</span><span class="st-num"><input class="input st-num-input" type="number" inputmode="numeric" min="1024" max="1000000" step="1000" value="' + esc(sv('contextMaxChars')) + '" data-num="contextMaxChars" data-k="ctxmax" aria-labelledby="lb-ctxmax" aria-describedby="ds-ctxmax"><span class="st-num-unit">字</span></span>')
          ],
          foot: '关闭共享后只发送你明确提供的内容；已经进入某个智能体原生会话的历史不会被删除。'
        }),
        card('process', {
          title: '执行过程',
          rows: [row('autoCollapse', '完成后收起执行过程', '任务结束后收起思考、命令和文件改动，只留下结果', sw('autoCollapse', sv('autoCollapse') !== false, { described: true }))]
        }),
        card('slash', {
          title: '对话命令',
          rows: [
            row('slashShortcut', '输入 / 打开命令菜单', '列出 /team 等命令、已安装的 Skill 和已连接的 MCP', sw('slashShortcut', sv('slashShortcut') !== false, { described: true })),
            row('teamProposalHint', '让智能体提议团队', '告诉智能体可以在对话里提议协作团队，显示为可编辑的团队卡片', sw('teamProposalHint', sv('teamProposalHint') === true, { described: true }))
          ]
        }),
        card('teams', {
          title: '协作团队',
          cardCls: 'st-navcard',
          body: '<a class="st-link-row" href="#/teams" data-k="teams-link">' + MH.tile('team', 32) +
            '<span class="st-link-main"><span class="st-link-title">管理协作团队</span><span class="st-link-desc">' +
            esc((teams.length ? teams.length + ' 个团队 · ' : '') + '把几个智能体编成固定的接力流程，例如规划、实现、测试、审查') + '</span></span>' +
            MH.icon('chevron-right', 'st-link-chev') + '</a>'
        })
      ];
    }
  };

  /* ---------------------------- 项目 ---------------------------- */
  const PALL = { status: 'idle', list: [], error: null };
  function loadAllProjects() {
    if (PALL.status === 'idle') PALL.status = 'loading';
    return MH.api.get('/api/projects').then((r) => { PALL.list = r.projects || []; PALL.status = 'ready'; PALL.error = null; },
      (e) => { PALL.status = 'error'; PALL.error = (e && e.message) || '读取项目失败'; }).finally(() => sched.run());
  }
  function projectById(id) { return M.projects.find((p) => p.id === id) || PALL.list.find((p) => p.id === id) || null; }
  function isDefaultProject(p) { const d = sv('defaultProject'); return !!d && M.normPath(d) === M.normPath(p.path); }
  function projectTasks(p) { return M.sessions.filter((s) => !s.archived && M.normPath(s.project) === M.normPath(p.path)).length; }

  function gitSummary(path, long) {
    const g = M.gitOf(path);
    if (!g) return { html: '<span class="st-git is-loading"><span class="spinner spinner-sm"></span>' + (long ? '正在读取 Git 信息' : '') + '</span>', text: '' };
    if (g.error && !g.isRepo) return { html: '<span class="st-git is-dim" title="' + esc(g.error) + '">' + esc(long ? 'Git 信息不可用：' + g.error : 'Git 不可用') + '</span>' };
    if (!g.isRepo) return { html: '<span class="st-git is-dim">不是 Git 仓库</span>' };
    const branch = g.branch || (g.detached ? '分离的 HEAD' : '未知分支');
    const parts = [];
    if (g.dirty) parts.push((g.changedFiles || 0) + ' 处改动');
    else if (g.dirty === false && long) parts.push('没有未提交的改动');
    if (long && g.ahead) parts.push('领先 ' + g.ahead);
    if (long && g.behind) parts.push('落后 ' + g.behind);
    return {
      html: '<span class="st-git" title="' + esc('分支 ' + branch + (g.upstream ? '，跟踪 ' + g.upstream : '')) + '">' + MH.icon('branch', 'ic-sm') +
        '<span class="st-git-branch">' + esc(branch) + '</span>' + (parts.length ? '<span class="st-git-meta' + (g.dirty ? ' is-dirty' : '') + '">' + esc(parts.join(' · ')) + '</span>' : '') + '</span>'
    };
  }
  function projectRow(p) {
    const href = '#/settings/projects/' + enc(p.id);
    return '<div class="st-proj">' +
      '<a class="st-proj-link" href="' + href + '" data-k="pr-' + esc(p.id) + '"><span class="st-proj-ic">' + MH.icon('folder') + '</span>' +
      '<span class="st-proj-text"><span class="st-proj-name">' + esc(pjv(p.id, 'label') || MH.basename(p.path)) + (isDefaultProject(p) ? '<span class="pill">默认</span>' : '') + '</span>' +
      '<span class="st-proj-path" title="' + esc(p.path) + '">' + esc(p.path) + '</span></span></a>' +
      gitSummary(p.path).html +
      '<button class="icon-btn icon-btn-sm" type="button" data-action="st-proj-menu" data-id="' + esc(p.id) + '" data-k="pm-' + esc(p.id) + '" aria-haspopup="menu" aria-label="' + esc((p.label || '项目') + ' 的更多操作') + '">' + MH.icon('more') + '</button>' +
      '<a class="st-chev" href="' + href + '" tabindex="-1" aria-hidden="true">' + MH.icon('chevron-right') + '</a></div>';
  }
  function archivedRow(p) {
    return '<div class="st-proj is-archived"><div class="st-proj-link is-static"><span class="st-proj-ic">' + MH.icon('archive') + '</span>' +
      '<span class="st-proj-text"><span class="st-proj-name">' + esc(p.label || MH.basename(p.path)) + '</span><span class="st-proj-path" title="' + esc(p.path) + '">' + esc(p.path) + '</span></span></div>' +
      btn('恢复', 'st-proj-restore', { cls: 'btn-plain', data: ' data-id="' + esc(p.id) + '"', k: 'rs-' + p.id, icon: 'undo' }) + '</div>';
  }
  function projectList() {
    const g = [head('项目', '智能体只在这些文件夹里读写文件。在这里改名、设默认项目，或归档不用的项目。', btn('新建项目', 'new-project', { cls: 'btn-plain', icon: 'folder-plus', k: 'proj-add' }), null, secIcon('projects'))];
    g.push(card('trash-link', {
      title: '回收站',
      rows: [
        row('trash-open', '已移除的项目与自动清理', '移除的项目可随时恢复；旧版归档项目保留在下方，不会自动清理',
          '<a class="btn btn-secondary" href="#/trash">打开回收站与自动清理设置</a>')
      ]
    }));
    const ps = M.projects.slice().sort((a, b) => String(a.label || '').localeCompare(String(b.label || ''), 'zh-CN'));
    if (!ps.length) {
      g.push(card('list', { body: K.empty('folder', '还没有项目', '新建项目时选择一个本地文件夹，智能体只会在这个文件夹里工作。', btn('新建项目', 'new-project', { cls: 'btn-primary', icon: 'folder-plus' })) }));
    } else {
      g.push(card('list', { title: '正在使用', note: ps.length + ' 个', body: '<div class="st-projs">' + ps.map(projectRow).join('') + '</div>', foot: '点一个项目查看 Git 状态、改名，或设置在这个项目里默认交给哪个智能体。' }));
    }
    const archived = PALL.list.filter((p) => p.archived && !p.trashedAt && !p.purgedAt);
    if (archived.length) {
      g.push(card('archived', { title: '已归档', note: archived.length + ' 个', body: '<div class="st-projs">' + archived.map(archivedRow).join('') + '</div>', foot: '归档的项目不出现在项目列表和新任务里，恢复后照常使用。' }));
    } else if (PALL.status === 'error') {
      g.push(card('archived', { title: '已归档', body: K.errorBlock('读取已归档的项目失败', PALL.error, 'st-proj-reload') }));
    }
    return g;
  }
  function projectDetail(id) {
    const cr = crumb('#/settings/projects', '项目');
    const p = projectById(id);
    if (!p) {
      if (PALL.status !== 'ready') return [head('项目', '', null, cr), card('info', { body: K.skeletonRows(3) })];
      return [head('项目', '', null, cr), card('info', { body: K.empty('folder', '没有找到这个项目', '它可能已被删除。', '<a class="btn btn-secondary" href="#/settings/projects">返回项目列表</a>') })];
    }
    const label = pjv(id, 'label') || MH.basename(p.path);
    const g = [head(label, esc(p.path), p.archived ? null : btn('用它新建任务', 'st-proj-newtask', { cls: 'btn-plain', icon: 'compose', data: ' data-id="' + esc(id) + '"', k: 'newtask' }), cr,
      K.symTile(p.archived ? 'gray' : 'run', p.archived ? 'archive' : 'folder', 32))];
    const git = M.gitOf(p.path);
    const last = git && git.lastCommit ? '最近提交：' + git.lastCommit.subject + ' · ' + MH.ago(git.lastCommit.at) : '';
    const n = projectTasks(p);
    g.push(card('info', {
      title: '基本信息',
      rows: [
        row('pname', '名称', '只用于在彗心里显示，不改动文件夹',
          '<span class="st-saved" data-saved="pname" aria-hidden="true">已保存</span><input class="input st-name-input" type="text" maxlength="80" value="' + esc(label) + '" data-proj-label data-id="' + esc(id) + '" data-k="pname" aria-labelledby="lb-pname" spellcheck="false">'),
        row('ppath', '位置', '<span class="st-path">' + esc(p.path) + '</span>', K.copyBtn(p.path, '复制路径')),
        row('pgit', 'Git', esc(last), gitSummary(p.path, true).html),
        row('ptasks', '任务', n ? '在侧栏的项目分组里查看' : '还没有在这个项目里发起过任务', valueText(n + ' 个')),
        row('pdef', '默认项目', '新建任务时默认在这个项目里进行', sw('pdef', isDefaultProject(p), { action: 'st-proj-default', data: ' data-id="' + esc(id) + '"', described: true, disabled: p.archived }))
      ]
    }));
    const engine = pjv(id, 'engine'), mode = engine === 'dsh' ? 'native' : pjv(id, 'executionMode') ? M.normalizeExecutionMode(engine, pjv(id, 'executionMode')) : null;
    const rows = [
      row('pengine', '默认智能体', engine ? '在这个项目里新建任务时默认交给它' : '跟随「通用」里的默认智能体',
        picker('pengine', 'engine', engine ? esc(MH.engineName(engine)) : '跟随全局', { icon: engine ? MH.tile(engine, 16) : '', data: ' data-scope="project" data-id="' + esc(id) + '"' })),
      row('pmode', '执行模式', !engine ? '先选择这个项目的默认智能体' : mode ? esc(MH.MODE_INFO[mode].desc) : '跟随全局设置（' + esc(MH.modeLabel(M.normalizeExecutionMode(engine, sv('executionMode')))) + '）',
        picker('pmode', 'mode', mode ? esc(MH.modeLabel(mode)) : '跟随全局', { icon: mode ? MH.icon(MH.MODE_INFO[mode].icon, 'st-picker-ic') : '', data: ' data-scope="project" data-id="' + esc(id) + '"', disabled: !engine }))
    ];
    const pm = (p.defaults || {}).model, pe = (p.defaults || {}).effort;
    if (pm || pe) rows.push(row('pmodel', '模型与强度', '在其他界面设置过，这里只显示', valueText(esc([pm ? modelName(engine, pm) : '', pe ? MH.effortLabel(pe) : ''].filter(Boolean).join(' · ')))));
    g.push(card('defaults', {
      title: '这个项目的默认设置', rows,
      foot: '把任务交给上面的智能体时使用这里的执行模式；单个智能体自己的默认设置优先于这里。'
    }));
    g.push(card('archive', {
      title: p.archived ? '已归档' : '归档',
      rows: [p.archived
        ? row('parch', '恢复项目', '恢复后重新出现在项目列表和新任务里', btn('恢复', 'st-proj-restore', { cls: 'btn-plain', data: ' data-id="' + esc(id) + '"', k: 'restore', icon: 'undo' }))
        : row('parch', '归档项目', '从项目列表和新任务里隐藏。任务记录和项目文件都保留，可以随时恢复', btn('归档…', 'st-proj-archive', { cls: 'btn-plain st-btn-danger', data: ' data-id="' + esc(id) + '"', k: 'archive' }))]
    }));
    return g;
  }
  function renameProject(p) {
    MH.modal({
      title: '重命名项目', width: 440,
      body: '<div class="field"><label class="field-label" for="st-rn">项目名称</label><input class="input" id="st-rn" value="' + esc(p.label || '') + '" maxlength="80" autofocus spellcheck="false"></div>' +
        '<div class="field-error" id="st-rn-error" role="alert" hidden></div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button><button class="btn btn-primary" type="button" data-ok>保存</button>',
      onMount: (dlg, close) => {
        const input = dlg.querySelector('#st-rn'), save = dlg.querySelector('[data-ok]'), errEl = dlg.querySelector('#st-rn-error');
        let saving = false;
        input.select();
        const fail = (msg) => { errEl.textContent = msg; errEl.hidden = false; input.setAttribute('aria-invalid', 'true'); input.focus(); };
        input.addEventListener('input', () => { errEl.hidden = true; input.removeAttribute('aria-invalid'); });
        const ok = async () => {
          if (saving) return;
          const v = input.value.trim().slice(0, 80);
          if (!v) return fail('请填写项目名称');
          if (v === (p.label || '').trim()) { close(); return; }
          saving = true; save.disabled = true; input.disabled = true; errEl.hidden = true;
          try {
            await patchProj(p.id, { label: v }, { ['pj:' + p.id + ':label']: v });
            close();
          } catch (err) {
            saving = false; save.disabled = false; input.disabled = false;
            fail(K.errText(err) || '重命名失败，请稍后重试');
          }
        };
        save.addEventListener('click', ok);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ok(); } });
      }
    });
  }
  function archiveProject(p) {
    const n = projectTasks(p);
    const def = isDefaultProject(p);
    K.confirm({
      title: '归档「' + (p.label || MH.basename(p.path)) + '」？', danger: true, ok: '归档',
      desc: '项目不再出现在项目列表和新任务里。' + (n ? '它的 ' + n + ' 个任务和' : '') + '项目文件都会保留，可以随时在「设置 › 项目」里恢复。' + (def ? '它目前是默认项目，归档后会取消默认。' : ''),
      onOk: () => {
        patchProj(p.id, { archived: true }).then(() => {
          if (ctx && ctx.id === 'projects' && ctx.sub === p.id) MH.go('#/settings/projects', { replace: true });
        }, () => {});
      }
    });
  }
  function newTaskIn(p) {
    MH.state.compose = MH.state.compose || {};
    MH.state.compose.project = p.path;
    MH.state.compose.projectExplicit = true;
    if (p.defaults && p.defaults.engine) {
      delete MH.state.compose.target;
      delete MH.state.compose.targetExplicit;
    }
    MH.save();
    A['new-task']();
    setTimeout(() => MH.emit('compose:project', p.path), 40);
  }
  A['st-proj-add'] = function () { A['new-project'](); };
  A['st-proj-reload'] = function () { loadAllProjects(); };
  A['st-proj-newtask'] = function (el) { const p = projectById(el.dataset.id); if (p) newTaskIn(p); };
  A['st-proj-archive'] = function (el) { const p = projectById(el.dataset.id); if (p) archiveProject(p); };
  A['st-proj-restore'] = function (el) {
    const id = el.dataset.id;
    el.disabled = true;
    patchProj(id, { archived: false }).catch(() => {}).finally(() => { if (el.isConnected) el.disabled = false; });
  };
  A['st-proj-default'] = function (el) {
    const p = projectById(el.dataset.id);
    if (!p) return;
    const next = el.getAttribute('aria-checked') !== 'true';
    el.setAttribute('aria-checked', String(next));
    Promise.resolve(patch({ defaultProject: next ? p.path : null })).then(() => {
      if (MH.state && MH.state.compose) {
        delete MH.state.compose.project;
        delete MH.state.compose.projectExplicit;
        if (!MH.state.compose.targetExplicit) delete MH.state.compose.target;
        if (typeof MH.save === 'function') MH.save();
      }
      if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'defaultProject', value: next ? p.path : null });
    }, () => {});
  };
  A['st-proj-menu'] = function (el) {
    const p = projectById(el.dataset.id);
    if (!p) return;
    const def = isDefaultProject(p);
    MH.menu.open(el, {
      width: 220, align: 'end', label: '项目操作',
      items: [
        { id: 'new', title: '用它新建任务', icon: MH.icon('compose') },
        { id: 'rename', title: '重命名…', icon: MH.icon('pencil') },
        { id: 'default', title: def ? '取消默认项目' : '设为默认项目', icon: MH.icon('star') },
        { id: 'open', title: '项目设置', icon: MH.icon('gear') },
        { type: 'sep' },
        { id: 'archive', title: '归档…', icon: MH.icon('archive'), danger: true }
      ],
      onSelect: (it) => {
        if (it.id === 'new') newTaskIn(p);
        else if (it.id === 'rename') renameProject(p);
        else if (it.id === 'default') Promise.resolve(patch({ defaultProject: def ? null : p.path })).then(() => {
          if (MH.state && MH.state.compose) {
            delete MH.state.compose.project;
            delete MH.state.compose.projectExplicit;
            if (!MH.state.compose.targetExplicit) delete MH.state.compose.target;
            if (typeof MH.save === 'function') MH.save();
          }
          if (typeof MH.emit === 'function') MH.emit('prefs:global-defaults', { field: 'defaultProject', value: def ? null : p.path });
        }, () => {});
        else if (it.id === 'open') MH.go('#/settings/projects/' + enc(p.id));
        else if (it.id === 'archive') archiveProject(p);
      }
    });
  };
  SECT.projects = {
    groups(sub) { return sub ? projectDetail(sub) : projectList(); },
    mount(c) {
      loadAllProjects();
      if (c.sub) { const p = projectById(c.sub); if (p) M.loadGit(p.path); else c.offs.push(MH.on('projects', () => { const q = projectById(c.sub); if (q) M.loadGit(q.path); })); }
      else M.projects.forEach((p) => M.loadGit(p.path));
    }
  };

  /* ---------------------------- 文件 ---------------------------- */
  SECT.files = {
    groups() {
      const extra = sv('gitignoreExtra') || '';
      const groups = [
        head('文件', '管理存储空间与数据目录位置、改动产物快照、引用忽略规则，以及打开项目外文件时的行为。', null, null, secIcon('files')),
      ];
      if (MH.storageSettings && typeof MH.storageSettings.cardHtml === 'function') {
        groups.push({ key: 'storage-settings', html: MH.storageSettings.cardHtml() });
      }
      groups.push(
        card('artifacts', {
          title: '任务产物',
          rows: [row('autoCollectArtifacts', '自动采集改动的文件', '每轮执行前后对项目做一次快照，保存新增和修改的文件，方便查看和下载。关闭后执行记录和 Diff 照常保留',
            sw('autoCollectArtifacts', sv('autoCollectArtifacts') !== false, { described: true }))],
          foot: '大项目只保存一部分：每轮最多查看 2000 个文件，单个文件超过 4 MB 的不保存，每轮合计不超过 12 MB。依赖、构建缓存和快捷方式会跳过。'
        }),
        card('external', {
          title: '项目外文件',
          rows: [
            row(
              'confirmExternalFileOpen',
              '打开项目外文件前弹出确认',
              '关闭时，点击消息中项目目录外的图片、视频、文档等安全文件会直接用系统默认应用打开；可执行程序或未知类型始终只允许在文件夹中显示并确认。',
              sw('confirmExternalFileOpen', sv('confirmExternalFileOpen') === true, { described: true })
            )
          ]
        }),
        card('search', {
          title: '文件检索',
          rows: [
            row('respectGitignore', '遵循 .gitignore', '用 @ 引用文件时，跳过项目根目录 .gitignore 里忽略的文件', sw('respectGitignore', sv('respectGitignore') !== false, { described: true })),
            '<div class="st-row is-stack"><div class="st-row-main"><div class="st-row-label" id="lb-ignore">额外忽略规则</div>' +
            '<div class="st-row-desc" id="ds-ignore">每行一条，写法与 .gitignore 相同，和项目里的 .gitignore 一起用于文件检索</div></div>' +
            '<div class="st-row-wide"><textarea class="textarea input-mono st-ignore" rows="5" maxlength="4000" spellcheck="false" data-text="gitignoreExtra" data-k="ignore" aria-labelledby="lb-ignore" aria-describedby="ds-ignore" placeholder="dist/&#10;*.log&#10;coverage/">' + esc(extra) + '</textarea>' +
            '<div class="st-row-under"><span class="st-saved" data-saved="ignore" aria-hidden="true">已保存</span><span class="st-count tnum">' + extra.length + ' / 4000</span></div></div></div>'
          ]
        })
      );
      return groups;
    },
    mount() {
      if (MH.storageSettings && typeof MH.storageSettings.ensureLoaded === 'function') {
        MH.storageSettings.ensureLoaded();
      }
    }
  };

  /* ---------------------------- 环境 ---------------------------- */
  const ENV = { status: 'idle', data: null, error: null };
  const HEALTH = { status: 'idle', data: null, error: null };
  const PROXY = { status: 'idle', data: null, error: null };
  const VER = M.cliVersions || { status: 'idle', rows: null, error: null, at: null };
  const UPD = M.cliUpdateStates || (M.cliUpdateStates = {});
  function cliVersion(id) { return typeof M.cliVersionOf === 'function' ? M.cliVersionOf(id) : null; }
  function cliCheckIssue(r) {
    if (VER.status === 'error' && !(r && r.checkStale)) return typeof M.cliCheckDiagnostic === 'function'
      ? M.cliCheckDiagnostic({error: true, checkStale: true, checkErrorCode: VER.failure && VER.failure.code, checkHttpStatus: VER.failure && VER.failure.httpStatus})
      : {message: '版本检查失败，保留上次结果；可重新检查', retryable: true};
    return typeof M.cliCheckDiagnostic === 'function' ? M.cliCheckDiagnostic(r) : r && (r.error || r.checkStale) ? {message: '无法查询最新版本，可重新检查', retryable: true} : null;
  }
  function cliCanUpdate(r) { return !!(r && r.updateAvailable && r.latest && !cliCheckIssue(r)); }
  function cliMaintenanceOperation(r, u) {
    const operation = r && r.operation != null ? r.operation : u && u.operation;
    // Older backends exposed cleanup only for the update map; install cleanup
    // is routed here only after an explicit install operation was reported.
    return operation == null ? 'update' : ['install', 'update'].includes(operation) ? operation : null;
  }
  function cliUpdateCount() { return (M.agents ? M.agents() : []).filter(a => cliCanUpdate(a.versionInfo)).length; }
  function versionCheckButton() { return '<button class="btn btn-secondary" type="button" data-action="st-ver-check" data-k="vercheck"' + (VER.status === 'loading' ? ' disabled' : '') + '>' + (VER.status === 'loading' ? '正在检查版本' : VER.status === 'error' || (VER.rows || []).some(r => r.error || r.checkErrorCode) ? '重新检查版本' : '检查更新') + '</button>'; }
  function agentVersionCard(id) {
    const r = cliVersion(id), c = M.connection(id) || {}, h = harness(id) || {};
    const installed = r ? r.installed : c.versionText || h.versionText || '';
    const issue = cliCheckIssue(r);
    return card('agent-version-' + id, { title: '版本与更新', action: versionCheckButton(),
      body: '<div class="st-cli" data-agent-version="' + esc(id) + '"><span class="st-cli-text"><span class="st-cli-name">' + esc(MH.engineName(id)) + '</span><span class="st-cli-sub">' + esc(installed || '本机版本未知') + '</span></span><span class="st-cli-status">' + (r ? cliStatus(r) : '<span class="st-state is-dim">' + (id === 'pi' ? '嵌入 SDK 随彗心更新' : '更新来源待确认') + '</span>') + '</span></div>',
      foot: VER.status === 'error' ? '版本检查失败：' + (issue && issue.message || '最新版本未确认') + '；保留上次结果，可重新检查。' : '自动检查本机版本和公开发布信息。检测不启动模型，更新需你确认。' });
  }
  function updateChanged() { sched.run(); MH.emit('cliVersions'); }
  function loadEnv() {
    if (ENV.status !== 'ready') ENV.status = 'loading';
    MH.api.get('/api/environment').then((r) => { ENV.data = r; ENV.status = 'ready'; }, (e) => { ENV.status = 'error'; ENV.error = e.message; }).finally(() => sched.run());
  }
  function loadHealth() {
    if (HEALTH.status !== 'ready') HEALTH.status = 'loading';
    MH.api.get('/api/health').then((r) => { HEALTH.data = r; HEALTH.status = 'ready'; }, (e) => { HEALTH.status = 'error'; HEALTH.error = e.message; }).finally(() => sched.run());
  }
  function loadProxy(force) {
    if (force || PROXY.status !== 'ready') PROXY.status = 'loading';
    if (force) sched.run();
    MH.api.get('/api/environment/proxy' + (force ? '?force=1' : ''))
      .then((r) => { PROXY.data = r; PROXY.status = 'ready'; PROXY.error = null; }, (e) => { PROXY.status = 'error'; PROXY.error = e.message; })
      .finally(() => sched.run());
  }
  function loadVersions(force) {
    if (typeof M.refreshCliVersions === 'function') { M.refreshCliVersions(!!force).catch(() => {}).finally(() => { sched.run(); MH.refreshShell(); }); return; }
    if (VER.status === 'loading') return;
    VER.status = 'loading';
    VER.error = null;
    sched.run();
    MH.api.get('/api/cli/version-check' + (force ? '?force=1' : '')).then((r) => {
      VER.rows = r.rows || [];
      VER.status = 'ready';
      VER.at = new Date().toISOString();
    }, (e) => { VER.status = 'error'; VER.error = (e && e.message) || '检查失败'; }).finally(() => { sched.run(); MH.refreshShell(); });
  }
  A['st-ver-check'] = function () { loadVersions(true); };
  A['st-env-retry'] = function () { loadEnv(); loadHealth(); loadProxy(true); };
  A['st-proxy-refresh'] = function () { loadProxy(true); };

  function cliStatus(r) {
    const u = UPD[r.id];
    const cleanupCleared = u && u.cleaned && u.operation === cliMaintenanceOperation(r, u) && (r.checkStale || VER.status === 'error' || VER.status === 'loading');
    if (u && u.running) {
      return '<span class="st-upd"><span class="spinner spinner-sm"></span><span class="st-upd-text">' + esc(u.cleanupOnly ? '正在清理' : u.percent != null ? '正在更新 ' + u.percent + '%' : '正在更新') + '</span>' +
        (u.line ? '<span class="st-upd-line" title="' + esc(u.line) + '">' + esc(u.line) + '</span>' : '') + '</span>';
    }
    if (!cleanupCleared && (r.needsCleanup || u && u.needsCleanup)) {
      const operation = cliMaintenanceOperation(r, u);
      return '<span class="st-state is-wait">' + (operation === 'install' ? '安装清理未确认' : operation ? '清理未确认' : '清理来源未确认') + '</span>' +
        (operation ? btn('重试清理', 'st-cli-update', { cls: 'btn-tint', data: ' data-id="' + esc(r.id) + '"', k: 'up-' + r.id, aria: '重试清理 ' + MH.engineName(r.id) }) : btn('重新检查版本', 'st-ver-check', {cls: 'btn-ghost'}));
    }
    if (u && u.cleaned) return '<span class="st-state is-dim">' + (u.operation === 'install' ? '清理完成；如需安装，请另行发起安装' : '清理完成，可重新更新') + '</span>' + (u.operation !== 'install' && cliCanUpdate(r) && r.updateSupported ? btn('更新…', 'st-cli-update', { cls: 'btn-tint', data: ' data-id="' + esc(r.id) + '"', k: 'up-' + r.id, aria: '更新 ' + MH.engineName(r.id) }) : '');
    if (u && u.done && u.ok && !r.updateAvailable && !r.error) return '<span class="st-state is-ok">' + MH.icon('check-circle', 'st-state-ic') + esc(u.after ? '已更新到 ' + (K.ver(u.after) || u.after) : '已更新') + '</span>';
    if (r.updating) return '<span class="st-state"><span class="spinner spinner-sm"></span>' + (r.operation === 'install' ? '正在安装' : '正在更新') + '</span>';
    if (!r.found) return '<span class="st-state is-dim"><i class="st-dot is-hollow"></i>未安装</span>';
    const name = MH.engineName(r.id);
    const referenceName = r.versionChannel === 'rc-reference' ? 'RC 版参考' : '稳定版参考';
    const failed = u && u.done && !u.ok ? '<button class="btn btn-ghost btn-sm st-upd-log" type="button" data-action="st-cli-log" data-id="' + esc(r.id) + '">' + MH.icon('alert-circle') + (u.cleanupOnly ? '上次清理未确认' : '上次更新失败') + '</button>' +
      (u.diagnostic ? '<span class="st-state is-dim">' + esc(u.diagnostic.message) + '</span>' : '') : '';
    const issue = cliCheckIssue(r);
    if (r.checkState === 'unsupported') return failed + '<span class="st-state is-dim">不支持检查更新</span>';
    if (issue) return failed + '<span class="st-state is-dim" tabindex="0">' + MH.icon('alert-circle', 'st-state-ic') + esc(issue.message) + '</span>';
    if (cliCanUpdate(r)) {
      return failed + '<span class="st-state is-new">' + esc((r.channelVerified === false ? referenceName + ' ' : '可更新到 ') + r.latest) + '</span>' +
        (r.updateSupported === true ? btn('更新…', 'st-cli-update', { cls: 'btn-tint', data: ' data-id="' + esc(r.id) + '"', k: 'up-' + r.id, aria: '更新 ' + name, disabled: VER.status === 'loading' }) : '<span class="st-state is-dim">' + esc(r.updateReason || '请通过原安装渠道更新') + '</span>');
    }
    if (r.checkState === 'unknown') return failed + '<span class="st-state is-dim">' + esc(r.updateReason || '最新版本尚未确认') + '</span>';
    if (!r.latest) return failed + '<span class="st-state is-dim">不支持检查更新</span>';
    if (!r.installedVer) return failed + '<span class="st-state is-dim">最新 ' + esc(r.latest) + ' · 本机版本未知</span>';
    if (['stable_reference_current', 'channel_reference_current'].includes(r.checkState) || r.channelVerified === false) return failed + '<span class="st-state is-dim">已达到' + referenceName + '</span>';
    if (r.checkState !== 'up_to_date') return failed + '<span class="st-state is-dim">最新版本尚未确认</span>';
    return failed + '<span class="st-state is-ok"><i class="st-dot"></i>已是最新</span>';
  }
  A['st-cli-update'] = function (el) {
    const r = cliVersion(el.dataset.id);
    if (!r) return;
    if (UPD[r.id] && UPD[r.id].running) return;
    if (!(UPD[r.id] && UPD[r.id].cleaned && UPD[r.id].operation === cliMaintenanceOperation(r, UPD[r.id]) && (r.checkStale || VER.status === 'error' || VER.status === 'loading')) && (r.needsCleanup || UPD[r.id] && UPD[r.id].needsCleanup)) {
      const operation = cliMaintenanceOperation(r, UPD[r.id]);
      if (!operation) { MH.toast('无法确认待清理操作来源，请先重新检查版本'); return; }
      K.confirm({ title: '重试' + (operation === 'install' ? '安装' : '更新') + '清理 ' + MH.engineName(r.id) + '？', ok: '重试清理',
        desc: '只重试上次' + (operation === 'install' ? '安装' : '更新') + '进程的资源清理；本次不会重新安装。完成后如需安装或更新，必须另行发起。', onOk: () => runUpdate({...r, operation}, true) });
      return;
    }
    if (!r.found || !cliCanUpdate(r) || r.updateSupported !== true) { const issue = cliCheckIssue(r); MH.toast(issue && issue.message || r.updateReason || '当前没有已确认的可更新版本，请先重新检测。'); return; }
    if (M.tasks && M.tasks.some(task => ['queued', 'running', 'stopping'].includes(task.status) && ((task.input && (task.input.engine || task.input.engineId)) || task.engine || task.engineId) === r.id)) { MH.toast('该智能体还有任务，结束后再更新。'); return; }
    if ((M.sessions || []).some(session => session.engine === r.id && session.busy)) { MH.toast('该智能体还有任务，结束后再更新。'); return; }
    const name = MH.engineName(r.id);
    const local = K.ver(r.installed) || '当前版本';
    K.confirm({
      title: '更新 ' + name + '？', ok: '开始更新',
      desc: '会在这台电脑上运行 ' + name + ' 的已核定更新渠道，把版本从 ' + local + ' 更新到 ' + r.latest + '。' + (r.channelVerified === false ? '该目标是' + (r.versionChannel === 'rc-reference' ? 'RC 版参考' : '稳定版参考') + '，当前安装渠道尚未完全确认。' : ''),
      body: '<ul class="st-confirm-list">' +
        '<li>需要联网，通常要一到几分钟。</li>' +
        '<li>开始前会检查该智能体是否还有任务；在用时不会更新，请结束任务后再试。</li>' +
        '<li>完成后自动重新检测版本；失败时可以查看完整日志。</li></ul>',
      onOk: () => runUpdate(r)
    });
  };
  function runUpdate(r, cleanupOnly) {
    const id = r.id, name = MH.engineName(id);
    const operation = cleanupOnly ? cliMaintenanceOperation(r, UPD[id]) : 'update';
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(id || '') || !operation) { MH.toast('无法确认待清理操作来源，请先重新检查版本'); return; }
    if (!cleanupOnly) {
      const current = cliVersion(id);
      if (!current || !cliCanUpdate(current) || current.latest !== r.latest || current.connectionCommand !== r.connectionCommand) { MH.toast('版本或接入绑定已变化，请重新检查后再更新'); return; }
    }
    UPD[id] = { running: true, operation, cleanupOnly: !!cleanupOnly, percent: null, line: '' };
    updateChanged();
    let polling = true;
    const poll = () => {
      if (!polling) return;
      MH.api.get('/api/cli/update-status?id=' + enc(id)).then((s) => {
        if (!polling || !UPD[id] || !UPD[id].running) return;
        if (s && s.running) { UPD[id].percent = s.percent; UPD[id].line = s.line || ''; updateChanged(); }
      }, () => {}).finally(() => { if (polling) setTimeout(poll, 1000); });
    };
    setTimeout(poll, 800);
    const endpoint = cleanupOnly && operation === 'install' ? '/api/harnesses/' + enc(id) + '/install' : '/api/cli/update';
    const body = cleanupOnly && operation === 'install' ? {cleanupOnly: true} : cleanupOnly ? {id, cleanupOnly: true} : {id};
    MH.api.post(endpoint, body).then((res) => {
      const confirmed = !cleanupOnly && (typeof M.cliUpdateConfirmed === 'function' ? M.cliUpdateConfirmed(res) : !!(res && res.ok === true && res.verified === true && res.versionVerified !== false && res.matchesConnection !== false && res.targetVersion && res.after));
      const cleaned = !!(cleanupOnly && res && res.cleanupOnly === true && res.cleaned !== false && res.needsCleanup === false && (operation === 'install' ? (res.cleaned === true && res.retryInstallRequired === true) : res.retryUpdateRequired === true));
      const diagnostic = !confirmed && !cleaned ? typeof M.cliUpdateDiagnostic === 'function' ? M.cliUpdateDiagnostic(res) : {message: '更新未确认'} : null;
      UPD[id] = { done: true, operation, cleanupOnly: !!cleanupOnly, ok: confirmed, cleaned, needsCleanup: !!(res && res.needsCleanup), after: res && res.after || '',
        log: res && typeof res.log === 'string' ? res.log.slice(-8000) : diagnostic && diagnostic.message || '', exitCode: diagnostic ? diagnostic.exitCode : res && res.exitCode, diagnostic };
      if (cleaned) MH.toast(operation === 'install' ? '安装清理完成；如需安装 ' + name + '，请另行发起安装' : '清理完成，可重新更新 ' + name);
      else if (!confirmed) MH.toast(name + '：' + diagnostic.message, { icon: 'alert-circle', action: { label: '查看日志', run: () => showLog(id) } });
    }, (e) => {
      const diagnostic = typeof M.cliUpdateDiagnostic === 'function' ? M.cliUpdateDiagnostic(e) : {message: '更新请求失败，可重试检查'};
      UPD[id] = { done: true, operation, cleanupOnly: !!cleanupOnly, ok: false, needsCleanup: !!cleanupOnly, diagnostic, exitCode: diagnostic.exitCode, log: diagnostic.message };
      MH.toast(name + '：' + diagnostic.message);
    }).finally(() => {
      polling = false;
      updateChanged();
      loadVersions(true);
    });
  }
  function showLog(id) {
    const u = UPD[id];
    if (!u) return;
    MH.modal({
      title: MH.engineName(id) + (u.operation === 'install' ? ' 安装清理日志' : ' 更新日志'), desc: u.exitCode != null ? '退出码 ' + u.exitCode : '', width: 680,
      body: '<pre class="st-log">' + esc(u.log || '没有输出') + '</pre>',
      foot: '<button class="btn btn-secondary" type="button" data-copy-log>复制日志</button><button class="btn btn-primary" type="button" data-close>关闭</button>',
      onMount: (dlg) => {
        dlg.querySelector('[data-copy-log]').addEventListener('click', () => K.copy(u.log || '').then((ok) => { if (!ok) MH.toast('复制失败'); }));
      }
    });
  }
  A['st-cli-log'] = function (el) { showLog(el.dataset.id); };

  function formatProxyRow() {
    const refreshBtn = btn(PROXY.status === 'loading' ? '检测中' : '重新检测', 'st-proxy-refresh', {
      cls: 'btn-plain', k: 'proxy-refresh', disabled: PROXY.status === 'loading'
    });
    if (PROXY.status === 'error' && !PROXY.data) {
      return row('proxy', '系统代理', '检测失败：' + esc(PROXY.error || '未知错误'), refreshBtn);
    }
    if (!PROXY.data) {
      return row('proxy', '系统代理', '正在检测本机代理配置…', '<span class="st-state is-dim">检测中</span>');
    }
    const p = PROXY.data;
    const endpoints = [];
    if (p.httpsProxy && p.httpProxy && p.httpsProxy === p.httpProxy) {
      endpoints.push(p.httpsProxy);
    } else {
      if (p.httpsProxy) endpoints.push('HTTPS ' + p.httpsProxy);
      if (p.httpProxy) endpoints.push('HTTP ' + p.httpProxy);
    }
    if (p.allProxy) endpoints.push('ALL ' + p.allProxy);
    const bypassNote = p.noProxyCount > 0 ? ' · ' + p.noProxyCount + ' 条直连规则' : '';
    let desc = '';
    let badge = '';
    if (p.disabledByEnv || p.source === 'disabled') {
      desc = '已通过环境变量关闭自动代理继承（HUIXIN_DISABLE_SYSTEM_PROXY=1 或兼容的旧设置）';
      badge = '<span class="st-state is-dim"><i class="st-dot is-hollow"></i>已禁用</span>';
    } else if (p.enabled) {
      const origin = p.source === 'windows' ? 'Windows 系统代理' : '环境变量';
      desc = origin + (endpoints.length ? ' · ' + endpoints.join(' / ') : '') + bypassNote;
      badge = '<span class="st-state is-ok"><i class="st-dot"></i>已启用</span>';
    } else {
      desc = '未检测到系统或环境变量代理，请求将直连网络';
      badge = '<span class="st-state is-dim"><i class="st-dot is-hollow"></i>直连</span>';
    }
    return row('proxy', '系统代理', esc(desc), badge + refreshBtn);
  }

  SECT.environment = {
    groups() {
      const g = [head('环境', '这台电脑上的系统、Node.js 和本机服务诊断。', null, null, secIcon('environment'))];
      let runtime;
      if (ENV.status === 'error' && !ENV.data) runtime = K.errorBlock('读取运行环境失败', ENV.error, 'st-env-retry');
      else if (!ENV.data) runtime = K.skeletonRows(3);
      else {
        const e = ENV.data, h = HEALTH.data;
        const calls = h ? !h.noModelCalls : !M.noModelCalls;
        runtime = [
          row('os', '操作系统', null, valueText(esc([K.PLATFORM[e.platform] || e.platform, e.arch].filter(Boolean).join(' · ')))),
          row('node', 'Node.js', '本机服务用的 Node.js 版本', valueText(esc(String(e.nodeVersion || '未知').replace(/^v(?=\d)/, '')))),
          row('server', '本机服务', h && h.listen ? esc(location.protocol + '//' + h.listen) : '',
            '<span class="st-state ' + (M.online ? 'is-ok' : 'is-err') + '"><i class="st-dot"></i>' + (M.online ? '已连接' : '未连接') + '</span>'),
          row('calls', '模型调用', calls ? '可以真正派发任务给智能体' : '本机服务处于仅界面模式：可以浏览和编辑，派发任务会被拒绝',
            '<span class="st-state ' + (calls ? 'is-ok' : 'is-dim') + '"><i class="st-dot' + (calls ? '' : ' is-hollow') + '"></i>' + (calls ? '已启用' : '已停用') + '</span>'),
          formatProxyRow()
        ].join('');
      }
      g.push(card('runtime', { title: '运行环境', body: runtime }));
      return g;
    },
    mount() {
      loadEnv();
      loadHealth();
      loadProxy(false);
    }
  };

  /* ---------------------------- 快捷键 ---------------------------- */
  const ALT = MH.isMac ? '⌥' : 'Alt';
  function krow(k, label, keys, desc) {
    const html = Array.isArray(keys) ? MH.kbd(keys) : keys;
    return row(k, esc(label), desc || '', '<span class="st-keys">' + html + '</span>');
  }
  SECT.shortcuts = {
    groups() {
      const sk = sv('sendKey') || 'enter';
      const send = sk === 'enter' ? ['Enter'] : sk === 'cmd-enter' ? ['⌘', 'Enter'] : ['Ctrl', 'Enter'];
      const newline = sk === 'enter' ? ['Shift', 'Enter'] : ['Enter'];
      const sideKeys = MH.kbd(['Ctrl', 'B']) + '<span class="st-keys-to">或</span>' + MH.kbd(['Ctrl', '\\']);
      const voiceSnap = MH.voiceInput && typeof MH.voiceInput.getSnapshot === 'function' ? MH.voiceInput.getSnapshot() : null;
      const voiceCfg = (voiceSnap && voiceSnap.config) || (M.settings && M.settings.voiceInput) || {};
      const voiceEnabled = voiceCfg.enabled !== false;
      const voiceShortcutRaw = typeof voiceCfg.shortcut === 'string' ? voiceCfg.shortcut.trim() : 'Alt+V';
      const voiceKeys = !voiceEnabled || !voiceShortcutRaw
        ? valueText(!voiceEnabled ? '语音输入已关闭' : '未启用快捷键')
        : voiceShortcutRaw.split('+').map((part) => {
            const p = part.trim();
            if (!p) return '';
            const lo = p.toLowerCase();
            if (lo === 'alt' || lo === 'option') return ALT;
            if (lo === 'ctrl' || lo === 'control') return 'Ctrl';
            if (lo === 'shift') return 'Shift';
            if (lo === 'meta' || lo === 'cmd' || lo === 'command') return MH.isMac ? '⌘' : 'Win';
            return p.length === 1 ? p.toUpperCase() : p;
          }).filter(Boolean);
      return [
        head('快捷键', '常用操作的键盘快捷键。在输入框里也能用的会单独说明。', null, null, secIcon('shortcuts')),
        card('global', {
          title: '全局与导航',
          rows: [
            krow('k-pal', '搜索任务、项目、提示词和命令', ['Ctrl', 'K']),
            krow('k-new', '新建任务', ['Ctrl', 'N']),
            krow('k-side', '显示或隐藏侧栏', sideKeys),
            krow('k-prio', '打开 / 关闭通知中心', ['Ctrl', ALT, 'U'], '查看个人与全部团队的待审批、已完成与运行中任务'),
            krow('k-set', '打开设置', ['Ctrl', ',']),
            krow('k-back', '后退', MH.isMac ? ['⌘', '['] : [ALT, '←'], '鼠标侧键也可以后退和前进'),
            krow('k-fwd', '前进', MH.isMac ? ['⌘', ']'] : [ALT, '→'])
          ]
        }),
        card('task', {
          title: '当前任务',
          rows: [
            krow('k-ren', '重命名当前任务', ['Ctrl', ALT, 'R']),
            krow('k-pin', '置顶 / 取消置顶任务', ['Ctrl', ALT, 'P']),
            krow('k-arch', '归档当前任务', ['Ctrl', 'Shift', 'A'])
          ]
        }),
        card('composer', {
          title: '输入框',
          rows: [
            krow('k-send', '发送或加入队列', send, '可以在 <a href="#/settings/general">通用 › 输入</a> 里修改'),
            krow('k-nl', '换行', newline),
            krow('k-upload', '上传文件', ['Ctrl', 'U'], '音视频、文档等单个最多 512 MB，视觉图片 4 MB，每次最多 12 个、合计 1 GB'),
            krow('k-at', '引用项目文件或 @ 团队成员', ['@']),
            krow('k-slash', '命令、提示词、Skill 与 MCP', ['/'], sv('slashShortcut') === false ? '已在 <a href="#/settings/collab">协作</a> 里关闭' : ''),
            krow('k-voice', '开始 / 结束语音输入', voiceKeys, '可在 <a href="#/settings/voice">语音输入</a> 里修改快捷键与触发方式；录音时按 Esc 取消并还原'),
            krow('k-stop', '取消提交等待或停止当前任务', ['Esc'], '输入框为空且无待审批时停止正在执行的任务')
          ]
        }),
        card('lists', {
          title: '菜单、表单与列表',
          rows: [
            krow('k-ud', '上下选择', ['↑', '↓']),
            krow('k-open', '打开所选项', ['Enter']),
            krow('k-save', '保存表单', ['Ctrl', 'S'], '适用于提示词、定时任务、团队与模型来源编辑'),
            krow('k-esc', '关闭菜单、面板或对话框', ['Esc'])
          ]
        })
      ];
    },
    mount(c) {
      if (MH.voiceInput && typeof MH.voiceInput.getSnapshot === 'function' && !MH.voiceInput.getSnapshot().loaded && typeof MH.voiceInput.loadConfig === 'function') {
        MH.voiceInput.loadConfig(false).catch(() => {});
      }
      c.offs.push(MH.on('voice-config', () => sched.run()));
    }
  };

  /* ---------------------------- 关于 ---------------------------- */
  const FONTS = [
    { id: 'geist', name: 'Geist 与 Geist Mono', file: 'fonts/Geist-OFL.txt', use: '界面文字与代码' },
    { id: 'noto', name: 'Noto Sans SC', file: 'fonts/NotoSansSC-OFL.txt', use: '中文文字（使用本机已安装的字体）' }
  ];
  const LIC = {};
  function loadLicenses() {
    FONTS.forEach((f) => {
      if (LIC[f.id]) return;
      LIC[f.id] = { status: 'loading', text: '' };
      fetch(f.file, { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error('读取失败（' + r.status + '）'); return r.text(); })
        .then((t) => { LIC[f.id] = { status: 'ready', text: t }; }, (e) => { LIC[f.id] = { status: 'error', error: e.message }; })
        .finally(() => sched.run());
    });
  }
  function licenseLine(id) {
    const l = LIC[id];
    if (!l || l.status === 'loading') return '<span class="skeleton st-inline-skel"></span>';
    if (l.status === 'error') return '许可文件读取失败：' + esc(l.error);
    return esc(/SIL Open Font License,? Version 1\.1/i.test(l.text) ? 'SIL Open Font License 1.1' : '开源许可');
  }
  A['st-license'] = function (el) {
    const f = FONTS.find((x) => x.id === el.dataset.id);
    const l = f && LIC[f.id];
    if (!f || !l || l.status !== 'ready') return;
    MH.modal({ title: f.name + ' 字体许可', desc: f.file, width: 640, body: '<pre class="st-log st-license">' + esc(l.text) + '</pre>', foot: '<button class="btn btn-primary" type="button" data-close>关闭</button>' });
  };
  SECT.about = {
    groups() {
      const h = HEALTH.data;
      const addr = h && h.listen ? location.protocol + '//' + h.listen : location.origin;
      const verText = (MH.releaseUpdates && typeof MH.releaseUpdates.currentVersion === 'function')
        ? 'v' + String(MH.releaseUpdates.currentVersion()).replace(/^v/i, '')
        : 'v0.6.0';
      const groups = [
        head('关于', '版本更新、本机服务的连接情况和开源许可。', null, null, secIcon('about')),
        {
          key: 'brand',
          html: '<section class="st-group" data-g="brand"><div class="st-card st-about"><span class="st-about-mark">' + MH.brandMark(22) + '</span>' +
            '<div class="st-about-text"><div class="st-about-name">彗心 · Huixin</div><div class="st-about-desc">多智能体协作与插件工作台</div></div><div class="st-about-ver">' + esc(verText) + '</div></div></section>'
        }
      ];
      if (MH.releaseUpdates && typeof MH.releaseUpdates.aboutCardHtml === 'function') {
        groups.push({ key: 'release-updates', html: MH.releaseUpdates.aboutCardHtml() });
      }
      groups.push(
        card('service', {
          title: '本机服务',
          rows: [
            row('addr', '地址', '前端连接的彗心本机服务', '<span class="st-value mono">' + esc(addr) + '</span>' + K.copyBtn(addr, '复制地址')),
            row('conn', '连接状态', null, '<span class="st-state ' + (M.online ? 'is-ok' : 'is-err') + '"><i class="st-dot"></i>' + (M.online ? '已连接' : '未连接') + '</span>'),
            row('mcalls', '模型调用', h && h.noModelCalls ? '仅界面模式：可以浏览和编辑，不会真的调用模型' : '', '<span class="st-state ' + (h && h.noModelCalls ? 'is-dim' : 'is-ok') + '"><i class="st-dot' + (h && h.noModelCalls ? ' is-hollow' : '') + '"></i>' + (h ? (h.noModelCalls ? '已停用' : '已启用') : '读取中') + '</span>')
          ]
        }),
        card('fonts', {
          title: '开源许可',
          rows: FONTS.map((f) => row('f-' + f.id, esc(f.name), esc(f.use) + ' · ' + licenseLine(f.id),
            btn('查看许可', 'st-license', { cls: 'btn-plain', data: ' data-id="' + f.id + '"', k: 'lic-' + f.id, disabled: !(LIC[f.id] && LIC[f.id].status === 'ready') }))),
          foot: '各智能体的名称与图标归各自的所有者所有。'
        })
      );
      return groups;
    },
    mount() {
      loadHealth();
      loadLicenses();
      if (MH.releaseUpdates && typeof MH.releaseUpdates.ensureLoaded === 'function') {
        MH.releaseUpdates.ensureLoaded();
      }
    }
  };
})();
