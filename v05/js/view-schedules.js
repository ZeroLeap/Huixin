/* 彗心 v05 · 定时任务：列表 #/schedules，编辑页 #/schedules/:id 与 #/schedules/new。
   时间写法与“下次运行”的推算和后端 app/lib/schedules.js 保持一致：daily / weekdays / weekly / interval，
   按本机时区计算，不支持 cron。共享的小工具挂在 MH.library 上，提示词页也会用到。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const enc = encodeURIComponent;
  const L = (MH.library = MH.library || {});

  /* ================= 共享：时间 ================= */
  const pad2 = (n) => String(n).padStart(2, '0');
  const DOW = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const DOW_CN = ['日', '一', '二', '三', '四', '五', '六'];
  const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
  const MIN_EVERY = 10, MAX_EVERY = 43200, PROMPT_MAX = 20000, NAME_MAX = 80;

  function parseTime(raw) {
    const m = String(raw == null ? '' : raw).trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = +m[1], mi = +m[2];
    if (h > 23 || mi > 59) return null;
    return pad2(h) + ':' + pad2(mi);
  }
  /** 宽松解析输入框里的时间：930、9:30、09.30、9 都算 */
  function looseTime(raw) {
    const s = String(raw || '').trim().replace(/[：.．]/g, ':');
    if (!s) return null;
    if (/^\d{1,2}$/.test(s)) return parseTime(s + ':00');
    if (/^\d{3,4}$/.test(s)) return parseTime(s.slice(0, s.length - 2) + ':' + s.slice(-2));
    return parseTime(s);
  }

  /** 与后端 computeNextRun 相同：严格晚于 fromMs 的下一次（本机时区） */
  function computeNextRun(spec, fromMs) {
    if (!spec || !isFinite(fromMs)) return null;
    if (spec.kind === 'interval') {
      const every = Number(spec.everyMinutes);
      return isFinite(every) && every > 0 ? fromMs + every * 60e3 : null;
    }
    const time = parseTime(spec.time);
    if (!time) return null;
    const hm = time.split(':').map(Number);
    const from = new Date(fromMs);
    for (let off = 0; off <= 8; off += 1) {
      const c = new Date(from.getFullYear(), from.getMonth(), from.getDate() + off, hm[0], hm[1], 0, 0);
      const ms = c.getTime();
      if (ms <= fromMs) continue;
      const dow = c.getDay();
      if (spec.kind === 'weekdays' && (dow === 0 || dow === 6)) continue;
      if (spec.kind === 'weekly' && !(Array.isArray(spec.days) && spec.days.includes(dow))) continue;
      return ms;
    }
    return null;
  }
  /** 从第一次开始连续推算 n 次（间隔型保持节奏） */
  function upcoming(spec, firstMs, n) {
    const out = [];
    let cur = firstMs;
    while (cur != null && isFinite(cur) && out.length < n) { out.push(cur); cur = computeNextRun(spec, cur); }
    return out;
  }

  function dayDiff(a, b) {
    const x = new Date(a.getFullYear(), a.getMonth(), a.getDate());
    const y = new Date(b.getFullYear(), b.getMonth(), b.getDate());
    return Math.round((x - y) / 864e5);
  }
  const hhmm = (d) => pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  /** 绝对时间：今天 14:00 / 明天 09:30 / 周三 09:30 / 10月20日 09:30 */
  function whenLabel(ms, opts) {
    if (ms == null || !isFinite(ms)) return '';
    const d = new Date(ms), now = new Date();
    const diff = dayDiff(d, now);
    let day;
    if (diff === 0) day = '今天';
    else if (diff === 1) day = '明天';
    else if (diff === 2) day = '后天';
    else if (diff === -1) day = '昨天';
    else if (diff > 2 && diff < 7) day = DOW[d.getDay()];
    else day = (d.getFullYear() !== now.getFullYear() ? d.getFullYear() + '年' : '') + (d.getMonth() + 1) + '月' + d.getDate() + '日';
    if (opts && opts.week && (diff < 0 || diff > 2) && !(diff > 2 && diff < 7)) day += ' ' + DOW[d.getDay()];
    return day + ' ' + hhmm(d);
  }
  /** 相对未来：即将 / 12 分钟后 / 2 小时 5 分后 / 3 天后 */
  function untilLabel(ms) {
    if (ms == null || !isFinite(ms)) return '';
    const d = ms - Date.now();
    if (d <= 45e3) return '即将运行';
    const m = Math.round(d / 60e3);
    if (m < 60) return m + ' 分钟后';
    const h = Math.floor(m / 60), r = m % 60;
    if (h < 6) return h + ' 小时' + (r ? ' ' + r + ' 分' : '') + '后';
    if (h < 48) return h + ' 小时后';
    return Math.round(d / 864e5) + ' 天后';
  }
  /** 时间写法转成一句话：每个工作日 09:30、每周一、三 08:00、每 30 分钟 */
  function specText(spec) {
    if (!spec) return '';
    if (spec.kind === 'interval') {
      const n = Number(spec.everyMinutes) || 0;
      if (n >= 2880 && n % 1440 === 0) return '每 ' + n / 1440 + ' 天';
      if (n && n % 60 === 0) return n === 60 ? '每小时' : '每 ' + n / 60 + ' 小时';
      return '每 ' + n + ' 分钟';
    }
    const t = parseTime(spec.time) || spec.time || '';
    if (spec.kind === 'daily') return '每天 ' + t;
    if (spec.kind === 'weekdays') return '每个工作日 ' + t;
    const days = WEEK_ORDER.filter((d) => (spec.days || []).includes(d));
    if (days.length === 7) return '每天 ' + t;
    if (days.join() === '1,2,3,4,5') return '每个工作日 ' + t;
    if (days.join() === '6,0') return '每个周末 ' + t;
    if (!days.length) return '每周 ' + t;
    return '每周' + days.map((d) => DOW_CN[d]).join('、') + ' ' + t;
  }

  /* ================= 共享：提示词变量（与输入舱的 Tab 跳转规则一致） ================= */
  const VAR_RE = /\{[^{}\n]{1,40}\}/g;
  function varsOf(text) {
    const out = [];
    String(text || '').replace(VAR_RE, (m) => { if (!out.includes(m)) out.push(m); return m; });
    return out;
  }
  /** 转义并把 {变量} 包起来；activeFirst 时第一个变量带选中样式 */
  function markVars(text, cls, activeFirst) {
    let first = true;
    return esc(text).replace(/\{[^{}\n]{1,40}\}/g, (m) => {
      const on = activeFirst && first;
      first = false;
      return '<span class="' + cls + (on ? ' is-active' : '') + '">' + m + '</span>';
    });
  }

  /* ================= 共享：智能体与模型 ================= */
  function agentInfo(id) { return M.agents().find((a) => a.id === id) || null; }
  function agentNote(a) {
    if (!a) return '没有启用这个智能体';
    if (a.state === 'ok') { const v = String(a.version || '').match(/\d+\.\d+(?:\.\d+)?/); return v ? '版本 ' + v[0] : '已就绪'; }
    if (a.state === 'login') return '需要登录';
    if (a.state === 'missing') return '没有安装';
    return '正在检测';
  }
  function defaultEngine() {
    const list = M.agents();
    const ok = list.filter((a) => a.state === 'ok');
    const pref = M.settings.defaultEngine;
    return (ok.find((a) => a.id === pref) || ok[0] || list.find((a) => a.id === pref) || list[0] || { id: pref || 'codex' }).id;
  }
  /** 智能体下拉项：图块 + 官方名称 + 一行状态说明；未安装的不可选 */
  function agentItems(selected, opts) {
    opts = opts || {};
    const items = [];
    if (opts.none) items.push({ id: '', title: opts.none.title, desc: opts.none.desc, icon: '<span class="lib-mi-none">' + MH.icon('circle-dashed') + '</span>', checked: !selected });
    if (opts.none) items.push({ type: 'sep' });
    const list = M.agents();
    list.forEach((a) => items.push({
      id: a.id, title: a.name, keywords: a.id,
      desc: a.state === 'login' ? '需要登录' + (opts.loginNote || '') : a.state === 'missing' ? '没有安装，装好后在设置里重新检测' : agentNote(a),
      icon: MH.tile(a.id, 20, a.state === 'missing' ? 'is-offline' : ''),
      meta: a.state === 'login' ? '<span class="status-text is-wait">需登录</span>' : a.state === 'missing' ? '<span class="t-4">未安装</span>' : '',
      checked: selected === a.id,
      disabled: a.state === 'missing' && selected !== a.id
    }));
    if (selected && !list.some((a) => a.id === selected)) items.push({ id: selected, title: MH.engineName(selected), desc: '这个智能体已停用或不存在', icon: MH.tile(selected, 20, 'is-offline'), checked: true });
    if (!list.length) items.push({ type: 'html', html: '<div class="menu-empty">还没有启用的智能体 · <a class="link-btn" href="#/settings/agents">去设置</a></div>' });
    return items;
  }
  function catalog(engine) { return engine ? M.models[engine] || null : null; }
  function catalogError(cat) {
    const e = cat && cat.error;
    if (!e) return '';
    return typeof e === 'string' ? e : (e.message || e.code || '读取失败');
  }
  function modelName(engine, id) {
    if (!id) return '';
    const cat = catalog(engine);
    const m = cat && cat.models && cat.models.find((x) => x.id === id || x.model === id);
    return (m && (m.name || m.id)) || id;
  }
  /** 模型下拉项；返回 items 数组 */
  function modelItems(engine, selected) {
    const cat = catalog(engine);
    const cur = cat && cat.currentModel ? modelName(engine, cat.currentModel) : '';
    const items = [{ id: '', title: '默认模型', desc: '跟随 ' + MH.engineName(engine) + ' 自己的设置' + (cur ? '，当前是 ' + cur : ''), checked: !selected }];
    if (!cat || cat.status === 'loading') {
      items.push({ type: 'html', html: '<div class="menu-empty lib-menu-loading"><span class="spinner spinner-sm"></span>正在读取模型列表…</div>' });
    } else if (!cat.models.length) {
      items.push({ type: 'html', html: '<div class="menu-empty">' + esc(catalogError(cat) ? '读不到模型列表：' + catalogError(cat) : '这个智能体没有提供可选模型') + '</div>' });
    } else {
      items.push({ type: 'sep' });
      cat.models.forEach((m) => items.push({ id: m.id, title: m.name || m.id, desc: m.description || '', keywords: m.id, checked: selected === m.id, meta: m.isDefault ? '<span class="t-4">推荐</span>' : '' }));
    }
    if (selected && !(cat && cat.models && cat.models.some((m) => m.id === selected))) items.push({ id: selected, title: selected, desc: '已保存的模型', checked: true });
    return items;
  }
  function effortsOf(engine, modelId) {
    const cat = catalog(engine);
    if (!cat || cat.status !== 'ready' || !cat.models.length) return [];
    const m = cat.models.find((x) => x.id === modelId) || cat.models.find((x) => x.id === cat.currentModel) || cat.models.find((x) => x.isDefault) || cat.models[0];
    const list = (m && (m.supportedEfforts || []).map((e) => (typeof e === 'string' ? e : e.id))) || (m && m.efforts) || [];
    return list.filter(Boolean);
  }

  /* ================= 共享：草稿与页面头 ================= */
  /** 编辑中的草稿：切换标签页或离开页面后回来仍在（只在本次打开期间保留） */
  const drafts = new Map();
  window.addEventListener('beforeunload', (e) => {
    let dirty = false;
    drafts.forEach((d) => { if (d && d.dirty) dirty = true; });
    if (dirty) { e.preventDefault(); e.returnValue = ''; }
  });
  /** 滚动后给吸顶页头加分隔线 */
  function stickyHead(root) {
    const sc = root.querySelector('.page-scroll');
    const head = root.querySelector('.lib-head');
    if (!sc || !head) return () => {};
    const on = () => head.classList.toggle('is-stuck', sc.scrollTop > 4);
    sc.addEventListener('scroll', on, { passive: true });
    on();
    // 右栏吸顶位置跟随页头实际高度（页头里出现错误提示时会变高）
    const size = () => root.style.setProperty('--lib-head-h', Math.ceil(head.getBoundingClientRect().height) + 'px');
    size();
    const ro = window.ResizeObserver ? new ResizeObserver(size) : null;
    if (ro) ro.observe(head);
    return () => { sc.removeEventListener('scroll', on); if (ro) ro.disconnect(); };
  }
  /** 打开着的下拉菜单在数据更新后用新内容重开（例如智能体检测完成、模型列表读完） */
  function reopenMenu(root, action, open) {
    const anchor = MH.menu.isOpen() && MH.menu.anchor();
    if (!root || !anchor || !anchor.dataset || anchor.dataset.action !== action) return;
    const fresh = root.querySelector('[data-action="' + action + '"]');
    if (fresh) open(fresh, true);
  }
  /** 局部重绘时保留焦点（按 data-focus-key 找回） */
  function keepFocus(container, fn) {
    const ae = document.activeElement;
    const key = ae && container.contains(ae) ? ae.getAttribute('data-focus-key') : null;
    fn();
    if (key) {
      const el = container.querySelector('[data-focus-key="' + CSS.escape(key) + '"]');
      if (el) el.focus({ preventScroll: true });
    }
  }
  function errMsg(err) { return (err && err.message) || '操作失败，请重试'; }
  /** 内容没变就不动 DOM，避免轮询时闪烁、提示框失去锚点 */
  function setHtml(el, html) {
    if (!el || el._libHtml === html) return false;
    keepFocus(el, () => { el.innerHTML = html; });
    el._libHtml = html;
    return true;
  }

  Object.assign(L, {
    parseTime, looseTime, computeNextRun, upcoming, whenLabel, untilLabel, specText,
    VAR_RE, varsOf, markVars, agentInfo, agentNote, agentItems, defaultEngine, catalog, catalogError, modelName, modelItems, effortsOf,
    drafts, stickyHead, reopenMenu, keepFocus, errMsg, setHtml
  });

  /* ================= 定时任务：数据 ================= */
  let loadedOnce = false;
  MH.on('schedules', () => { loadedOnce = true; });
  const schedule = (id) => (M.schedules || []).find((s) => s.id === id) || null;
  const teamOf = (id) => M.teams().find((t) => t.id === id) || null;
  const nextMs = (s) => { const t = Date.parse((s && s.nextRunAt) || ''); return isFinite(t) ? t : null; };
  const firstLine = (t) => String(t || '').trim().split('\n').find((x) => x.trim()) || '';

  const RUN = {
    running: { label: '运行中', tone: 'run' },
    paused: { label: '已暂停', tone: 'wait', icon: 'pause' },
    completed: { label: '已完成', tone: 'ok', icon: 'check' },
    failed: { label: '失败', tone: 'err', icon: 'alert-circle' },
    cancelled: { label: '已取消', tone: '', icon: 'x' },
    interrupted: { label: '已中断', tone: 'wait', icon: 'alert-triangle' },
    skipped: { label: '已跳过', tone: 'outline', icon: 'skip' }
  };
  function runIcon(run) {
    const k = run.status;
    const cls = 'sch-run-ic is-' + (RUN[k] ? RUN[k].tone || 'dim' : 'dim');
    if (k === 'running') return '<span class="' + cls + '"><span class="spinner"></span></span>';
    const ic = { completed: 'check-circle', failed: 'x-circle', skipped: 'circle-dashed', paused: 'pause', interrupted: 'alert-circle', cancelled: 'x-circle' }[k] || 'circle';
    return '<span class="' + cls + '">' + MH.icon(ic) + '</span>';
  }
  function spent(ms) { return !isFinite(ms) ? '' : ms < 1000 ? '不到 1 秒' : MH.duration(ms); }
  function sessionLink(run, label) {
    const s = run && run.sessionId ? M.session(run.sessionId) : null;
    return s ? '<a class="sch-task-link" href="#/task/' + enc(s.id) + '" data-focus-key="task-' + esc(run.id) + '">' + esc(label || '查看任务') + MH.icon('arrow-up-right', 'ic-xs') + '</a>' : '';
  }

  /** 执行者一句话（图块 + 名称 + 模型 · 强度 · 权限） */
  function targetBits(t, size) {
    t = t || {};
    if (t.type === 'team') {
      const team = teamOf(t.teamId);
      if (!team) return { tile: MH.tile('team', size, 'is-offline'), name: '团队已删除', sub: '', missing: true };
      const stack = '<span class="tile-stack sch-stack">' + team.steps.slice(0, 4).map((x) => MH.tile(x.engine, 16)).join('') + (team.steps.length > 4 ? '<span class="more">+' + (team.steps.length - 4) + '</span>' : '') + '</span>';
      return { tile: MH.tile('team', size), name: team.name, sub: team.steps.length + ' 步', stack, team };
    }
    const a = agentInfo(t.engine);
    const bits = [];
    if (t.model) bits.push(modelName(t.engine, t.model));
    if (t.effort) bits.push(MH.effortLabel(t.effort) + '强度');
    if (t.executionMode) bits.push(MH.modeLabel(t.executionMode));
    return { tile: MH.tile(t.engine, size, a && a.state === 'missing' ? 'is-offline' : ''), name: MH.engineName(t.engine), sub: bits.join(' · '), agent: a };
  }

  /* ================= 列表页 ================= */
  const list = { root: null, offs: [], timer: null, fast: null, busy: new Set(), multiProj: false };
  const sys = { status: null, loading: false, busy: false, error: '' };

  function modeShort(mode) {
    if (mode === 'project') return '需审批';
    if (mode === 'read-only') return '仅查看';
    return '自主执行';
  }
  function modeEdLabel(mode) {
    if (mode === 'project') return '修改前等我批准';
    if (mode === 'read-only') return '仅查看（不改文件）';
    return '自主执行（推荐）';
  }
  function modeEdIcon(mode) {
    if (mode === 'project') return 'hand';
    if (mode === 'read-only') return 'eye';
    return 'zap';
  }

  async function refreshSystemStatus() {
    if (M.schedulesSupported === false) return;
    sys.loading = true;
    try {
      sys.status = await MH.api.get('/api/schedules/system-status');
      sys.error = '';
    } catch (err) {
      sys.error = errMsg(err);
    } finally {
      sys.loading = false;
      if (list.root) setHtml(list.root.querySelector('.sch-sys-slot'), sysBarHtml());
    }
  }

  function sysBarHtml() {
    if (M.schedulesSupported === false) return '';
    const st = sys.status;
    if (!st) {
      if (sys.error) return '';
      return '<div class="sch-sys-bar is-loading"><span class="sch-sys-ic">' + MH.icon('server') + '</span><div class="sch-sys-main"><div class="sch-sys-title">Windows 后台定时托管</div><div class="sch-sys-desc">正在检查系统级任务计划状态…</div></div></div>';
    }
    if (!st.supported) {
      return '<div class="sch-sys-bar"><span class="sch-sys-ic">' + MH.icon('server') + '</span><div class="sch-sys-main"><div class="sch-sys-title">后台定时服务<span class="sch-sys-pill">进程内调度</span></div><div class="sch-sys-desc">当前系统使用彗心内置后台计时器调度，保持服务运行即可按时执行。</div></div></div>';
    }
    if (st.noModelCalls) {
      return '<div class="sch-sys-bar is-preview"><span class="sch-sys-ic">' + MH.icon('server') + '</span>' +
        '<div class="sch-sys-main"><div class="sch-sys-title">Windows 后台定时托管<span class="sch-sys-pill">仅界面预览</span></div>' +
        '<div class="sch-sys-desc">正常启动彗心后可一键同步到 Windows 任务计划程序（无需管理员权限）；关闭软件后也能静默无弹窗按时运行，默认自主执行不卡审批。</div></div>' +
        '<div class="sch-sys-acts"><button class="btn btn-secondary btn-sm" type="button" disabled data-tip="当前为 --no-model-calls 预览模式，不会写入真实 Windows 任务计划">正常模式可同步</button></div></div>';
    }
    // A failed uninstall clears auto-sync but Windows may still have tasks.
    const warning = st.lastError || (!st.enabled && st.registeredCount > 0 ? 'Windows 中仍有任务，关闭彗心后也可能运行。' : '');
    if (st.enabled || warning) {
      const cnt = Number(st.registeredCount || 0);
      const want = Number(st.enabledScheduleCount || 0);
      const pill = warning ? '请检查托管状态' : cnt > 0 ? '已托管 ' + cnt + ' 个' : (want > 0 ? '待同步 ' + want + ' 个' : '已开启 · 0 个启用任务');
      const note = warning ? '<div class="sch-sys-err">' + esc(warning) + '</div>'
        : '<div class="sch-sys-desc">已接入 Windows 任务计划程序。关闭彗心后，启用的任务仍会按时运行。</div>';
      return '<div class="sch-sys-bar' + (warning ? '' : ' is-on') + '"><span class="sch-sys-ic">' + MH.icon(warning ? 'alert-triangle' : 'shield-check') + '</span>' +
        '<div class="sch-sys-main"><div class="sch-sys-title">Windows 后台定时托管<span class="sch-sys-pill ' + (warning ? 'is-warn' : 'is-ok') + '">' + esc(pill) + '</span></div>' + note + '</div>' +
        '<div class="sch-sys-acts">' +
        '<button class="btn btn-secondary btn-sm" type="button" data-action="sch-sys-sync"' + (sys.busy ? ' disabled' : '') + '>' + (sys.busy ? '<span class="spinner spinner-sm"></span>' : MH.icon('refresh', 'ic-sm')) + '重新同步</button>' +
        '<button class="btn btn-ghost btn-sm" type="button" data-action="sch-sys-uninstall"' + (sys.busy ? ' disabled' : '') + '>停用托管</button>' +
        '</div></div>';
    }
    return '<div class="sch-sys-bar"><span class="sch-sys-ic">' + MH.icon('server') + '</span>' +
      '<div class="sch-sys-main"><div class="sch-sys-title">Windows 后台定时托管<span class="sch-sys-pill is-warn">未开启 · 关软件会停跑</span></div>' +
      '<div class="sch-sys-desc">一键同步到 Windows 任务计划程序（无需管理员权限，无黑窗弹窗）。开启后即使关闭彗心或重启电脑，到点仍会自动执行。</div></div>' +
      '<div class="sch-sys-acts"><button class="btn btn-primary btn-sm" type="button" data-action="sch-sys-sync"' + (sys.busy ? ' disabled' : '') + '>' + (sys.busy ? '<span class="spinner spinner-sm"></span>' : MH.icon('zap', 'ic-sm')) + '开启系统托管</button></div></div>';
  }
  /** 页头的系统设置式图标块（与设置页同一套 36px 规格） */
  const symTile = (tone, icon) => (MH.stKit && MH.stKit.symTile ? MH.stKit.symTile(tone, icon, 36) : MH.sym('gray', 36, icon));
  /** 上次运行的结果画在图块右下角（形状各不相同）：失败感叹号、运行中转圈、暂停或中断双竖线；完成和跳过不加角标 */
  const RUN_BADGE = { failed: 'err', running: 'run', paused: 'pause', interrupted: 'pause' };
  function leadTile(s, t) {
    const last = s.lastRun;
    const kind = last && !t.missing ? RUN_BADGE[last.status] || '' : '';
    const label = kind ? '上次运行' + ((RUN[last.status] || {}).label || '') : '';
    return '<span class="tile-wrap">' + t.tile + (kind ? '<span class="tile-badge is-' + kind + '" role="img" aria-label="' + esc(label) + '">' + (kind === 'run' ? '' : MH.statusGlyph(kind)) + '</span>' : '') + '</span>';
  }

  /** 一行只讲一个定时任务：名称、什么时候交给谁、下次运行；上次运行只在失败或正在运行时出现 */
  function cardHtml(s) {
    const t = targetBits(s.target, 28);
    const last = s.lastRun;
    const failed = last && last.status === 'failed';
    const live = last && (last.status === 'running' || last.status === 'paused');
    const nm = nextMs(s);
    const id = esc(s.id);
    const team = s.target && s.target.type === 'team';
    const effMode = !team ? ((s.target && s.target.executionMode) || 'full') : null;
    const modeBadge = effMode
      ? '<span class="sch-pill' + (effMode === 'full' ? ' is-auto' : effMode === 'project' ? ' is-ask' : '') + '">' + esc(modeShort(effMode)) + '</span>'
      : '';
    const catchBadge = s.catchUp ? '<span class="sch-pill">错时补跑</span>' : '';
    const meta = '<span class="sch-when">' + esc(specText(s.schedule)) + '</span>' +
      '<span class="sch-dot" aria-hidden="true"></span><span class="sch-who">' + esc(t.name) + (team && !t.missing ? '<span class="sch-who-k">团队</span>' : '') + '</span>' +
      modeBadge + catchBadge +
      (list.multiProj ? '<span class="sch-dot" aria-hidden="true"></span><span class="sch-proj" title="' + esc(s.project) + '">' + esc(M.projectLabel(s.project)) + '</span>' : '');
    const next = !s.enabled
      ? '<span class="sch-v is-dim">已停用</span><span class="sch-s">可以手动运行</span>'
      : nm ? '<span class="sch-v tnum">' + esc(whenLabel(nm)) + '</span><span class="sch-s" data-until="' + nm + '">下次 · ' + esc(untilLabel(nm)) + '</span>'
        : '<span class="sch-v is-dim">正在计算</span><span class="sch-s">下次运行时间</span>';
    const warn = t.missing ? '<div class="sch-fail is-warn" role="note">' + MH.icon('alert-triangle') + '<span class="sch-fail-text">使用的团队已被删除，到点会运行失败</span>' +
      '<a class="sch-fail-act" href="#/schedules/' + enc(s.id) + '">更换执行者</a></div>' : '';
    const fail = failed ? '<div class="sch-fail" role="note">' + MH.icon('alert-circle') +
      '<span class="sch-fail-text"><b>上次运行失败</b>' + esc(last.error || '没有给出原因') + '<span class="sch-fail-at"> · ' + esc(MH.ago(last.at)) + '</span></span>' +
      '<button class="btn btn-plain sch-rerun" type="button" data-action="sch-run" data-id="' + id + '" data-focus-key="rerun-' + id + '">重新运行</button></div>' : '';
    const running = !failed && live ? '<div class="sch-live">' + esc((RUN[last.status] || {}).label || '运行中') + ' · ' + esc(MH.ago(last.at)) + '开始' +
      (sessionLink(last) ? '<span class="sch-dot" aria-hidden="true"></span>' + sessionLink(last) : '') + '</div>' : '';
    return '<article class="sch-card' + (s.enabled ? '' : ' is-off') + (failed ? ' is-failed' : '') + '" data-id="' + id + '">' +
      '<a class="sch-link" href="#/schedules/' + enc(s.id) + '" aria-label="编辑「' + esc(s.name) + '」" data-focus-key="open-' + id + '"></a>' +
      '<div class="sch-lead">' + leadTile(s, t) + '</div>' +
      '<div class="sch-main"><div class="sch-name">' + esc(s.name) + '</div><div class="sch-meta">' + meta + '</div>' + warn + fail + running + '</div>' +
      '<div class="sch-col sch-next">' + next + '</div>' +
      '<div class="sch-ctrl">' +
      '<button class="switch" type="button" role="switch" aria-checked="' + !!s.enabled + '" data-action="sch-toggle" data-id="' + id + '" data-focus-key="sw-' + id + '"' +
      ' aria-label="' + (s.enabled ? '停用' : '启用') + '「' + esc(s.name) + '」" data-tip="' + (s.enabled ? '已启用，点击停用' : '已停用，点击启用') + '"' + (list.busy.has(s.id) ? ' disabled' : '') + '></button>' +
      '<button class="icon-btn icon-btn-sm" type="button" data-action="sch-more" data-id="' + id + '" aria-label="「' + esc(s.name) + '」的更多操作" aria-haspopup="menu" data-focus-key="more-' + id + '">' + MH.icon('more') + '</button>' +
      '</div></article>';
  }

  function overviewHtml(all) {
    const on = all.filter((s) => s.enabled);
    const next = on.filter((s) => nextMs(s)).sort((a, b) => nextMs(a) - nextMs(b))[0];
    const failed = all.filter((s) => s.lastRun && s.lastRun.status === 'failed');
    const running = all.filter((s) => s.lastRun && s.lastRun.status === 'running');
    const cell1 = next
      ? '<a class="sch-ov-cell" href="#/schedules/' + enc(next.id) + '"><span class="sch-ov-k">下一次运行</span><span class="sch-ov-v tnum">' + esc(whenLabel(nextMs(next))) + '</span>' +
        '<span class="sch-ov-s"><span class="ellipsis">' + esc(next.name) + '</span><span data-until="' + nextMs(next) + '">' + esc(untilLabel(nextMs(next))) + '</span></span></a>'
      : '<div class="sch-ov-cell"><span class="sch-ov-k">下一次运行</span><span class="sch-ov-v is-dim">没有安排</span><span class="sch-ov-s">启用一个定时任务后显示</span></div>';
    const cell2 = '<div class="sch-ov-cell"><span class="sch-ov-k">已启用</span><span class="sch-ov-v tnum">' + on.length + '<small> / ' + all.length + '</small></span>' +
      '<span class="sch-ov-s">' + (running.length ? '<span class="sch-ov-live"><span class="spinner spinner-sm"></span>' + running.length + ' 个正在运行</span>' : on.length === all.length ? '全部在按时运行' : (all.length - on.length) + ' 个已停用') + '</span></div>';
    const cell3 = failed.length
      ? '<button class="sch-ov-cell is-err" type="button" data-action="sch-goto-failed"><span class="sch-ov-k">需要处理</span><span class="sch-ov-v tnum">' + MH.icon('alert-circle') + failed.length + '<small> 个</small></span><span class="sch-ov-s">上次运行失败，点击查看</span></button>'
      : '<div class="sch-ov-cell"><span class="sch-ov-k">需要处理</span><span class="sch-ov-v is-ok">' + MH.icon('check-circle') + '没有</span><span class="sch-ov-s">最近一次运行都没有失败</span></div>';
    return '<div class="sch-overview">' + cell1 + cell2 + cell3 + '</div>';
  }

  function listBodyHtml() {
    if (M.schedulesSupported === false) {
      return '<div class="mh-empty lib-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('clock-repeat') + '</div>' +
        '<div class="mh-empty-title">当前后端没有定时任务功能</div>' +
        '<div class="mh-empty-desc">当前版本的彗心本机服务暂不支持定时任务，更新后再试。</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-secondary btn-sm" type="button" data-action="sch-reload">' + MH.icon('refresh', 'ic-sm') + '重新检查</button></div></div>';
    }
    if (M.schedulesError && !(M.schedules || []).length) {
      return '<div class="mh-empty lib-empty" role="alert"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('clock-repeat') + '</div>' +
        '<div class="mh-empty-title">读不到定时任务</div><div class="mh-empty-desc">' + MH.esc(M.schedulesError) + '</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-secondary btn-sm" type="button" data-action="sch-reload">' + MH.icon('refresh', 'ic-sm') + '重试</button></div></div>';
    }
    if (!loadedOnce) {
      if (!M.online) {
        return '<div class="mh-empty lib-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('plug') + '</div>' +
          '<div class="mh-empty-title">读不到定时任务</div><div class="mh-empty-desc">本机服务没有连上。恢复连接后会自动刷新。</div>' +
          '<div class="mh-empty-actions"><button class="btn btn-secondary btn-sm" type="button" data-action="sch-reload">' + MH.icon('refresh', 'ic-sm') + '重试</button></div></div>';
      }
      return '<div class="sch-skel">' + [0, 1, 2].map(() => '<div class="sch-skel-card"><span class="skeleton" style="width:32px;height:32px;border-radius:9px"></span><span class="grow"><span class="skeleton" style="display:block;width:38%;height:13px"></span><span class="skeleton" style="display:block;width:62%;height:11px;margin-top:9px"></span></span><span class="skeleton" style="width:120px;height:12px"></span></div>').join('') + '</div>';
    }
    const all = (M.schedules || []).slice();
    if (!all.length) {
      return '<div class="mh-empty lib-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('clock-repeat') + '</div>' +
        '<div class="mh-empty-title">还没有定时任务</div>' +
        '<div class="mh-empty-desc">让智能体按时做重复的事，比如每个工作日早上复盘提交、定时跑回归测试或巡检依赖更新。</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-primary btn-sm" type="button" data-action="sch-new">' + MH.icon('plus') + '新建定时任务</button></div>' +
        '<div class="lib-quickstarts" role="group" aria-label="快速套用常见定时任务">' +
          '<button class="lib-qs-chip" type="button" data-action="sch-quick" data-preset="commit">' + MH.icon('sparkles') + '<span>每日提交复盘</span></button>' +
          '<button class="lib-qs-chip" type="button" data-action="sch-quick" data-preset="test">' + MH.icon('sparkles') + '<span>定时测试回归</span></button>' +
          '<button class="lib-qs-chip" type="button" data-action="sch-quick" data-preset="deps">' + MH.icon('sparkles') + '<span>依赖与安全巡检</span></button>' +
        '</div></div>';
    }
    const failedFirst = (a, b) => ((b.lastRun && b.lastRun.status === 'failed') - (a.lastRun && a.lastRun.status === 'failed'));
    const on = all.filter((s) => s.enabled).sort((a, b) => failedFirst(a, b) || ((nextMs(a) || Infinity) - (nextMs(b) || Infinity)));
    const off = all.filter((s) => !s.enabled).sort((a, b) => failedFirst(a, b) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    list.multiProj = new Set(all.map((s) => M.normPath(s.project || ''))).size > 1;
    let html = overviewHtml(all);
    if (on.length) {
      html += '<section class="sect"><div class="sect-head"><h2 class="sect-title">已启用<span class="count">' + on.length + '</span></h2><span class="sect-note">按下次运行时间排序，失败的排在前面</span></div>' +
        '<div class="sch-list">' + on.map(cardHtml).join('') + '</div></section>';
    }
    if (off.length) {
      html += '<section class="sect"><div class="sect-head"><h2 class="sect-title">已停用<span class="count">' + off.length + '</span></h2><span class="sect-note">不会按时运行，可以手动运行</span></div>' +
        '<div class="sch-list">' + off.map(cardHtml).join('') + '</div></section>';
    }
    return html;
  }

  function noModelNotice() {
    if (!M.noModelCalls) return '';
    return '<div class="lib-notice" role="note">' + MH.icon('eye') + '<div class="grow"><b>仅界面模式</b><span>到点和立即运行都只会记为「已跳过」，不会真的派发给智能体。</span></div></div>';
  }

  function renderList() {
    return '<div class="lib-root" data-page="schedules"><div class="page-scroll"><div class="page-wrap">' +
      '<header class="page-head lib-phead"><div class="lib-phead-main">' + symTile('mod-schedules', 'clock-repeat') +
      '<div class="page-head-main"><h1 class="page-h1">定时任务</h1><p class="page-sub">到点自动把任务交给智能体或协作团队，默认无人值守自主执行，不卡人工审批。</p></div></div>' +
      '<div class="page-actions"><button class="btn btn-primary" type="button" data-action="sch-new">' + MH.icon('plus') + '新建定时任务</button></div></header>' +
      '<div class="lib-notice-slot">' + noModelNotice() + '</div>' +
      '<div class="sch-sys-slot">' + sysBarHtml() + '</div>' +
      '<div class="sch-body">' + listBodyHtml() + '</div>' +
      '</div></div></div>';
  }
  function refreshList() {
    if (!list.root) return;
    setHtml(list.root.querySelector('.sch-body'), listBodyHtml());
    setHtml(list.root.querySelector('.lib-notice-slot'), noModelNotice());
    setHtml(list.root.querySelector('.sch-sys-slot'), sysBarHtml());
    armFast();
  }
  /** 只刷新“几分钟后”这类相对时间 */
  function tickRel(root) {
    if (!root) return;
    MH.$$('[data-until]', root).forEach((el) => {
      const ms = +el.dataset.until;
      const txt = untilLabel(ms);
      el.textContent = el.closest('.sch-next') ? '下次 · ' + txt : txt;
    });
  }
  /** 有运行中的记录时更快地刷新，及时显示结果 */
  function armFast() {
    clearTimeout(list.fast);
    const running = (M.schedules || []).some((s) => s.lastRun && (s.lastRun.status === 'running' || s.lastRun.status === 'paused'));
    if (running && (list.root || ed.root)) list.fast = setTimeout(() => { if (!document.hidden) M.refreshSchedules(); armFast(); }, 5000);
  }
  function startTimers(root) {
    clearInterval(list.timer);
    list.timer = setInterval(() => {
      if (document.hidden) return;
      tickRel(root);
      // 到点后刷新一次，拿到新的“下次运行”和运行记录
      const due = (M.schedules || []).some((s) => s.enabled && nextMs(s) && nextMs(s) <= Date.now() - 5000);
      if (due) M.refreshSchedules();
    }, 20e3);
  }

  /* ---------- 列表与编辑页共用的操作 ---------- */
  async function toggle(id, el) {
    const s = schedule(id);
    if (!s || list.busy.has(id)) return;
    const want = !s.enabled;
    list.busy.add(id);
    if (el) { el.setAttribute('aria-checked', String(want)); el.disabled = true; }
    try {
      await MH.api.patch('/api/schedules/' + enc(id), { enabled: want });
      await M.refreshSchedules();
      refreshSystemStatus();
      MH.toast(want ? '已启用「' + s.name + '」' : '已停用「' + s.name + '」', { icon: want ? 'check-circle' : 'pause' });
    } catch (err) {
      if (el) el.setAttribute('aria-checked', String(!want));
      MH.toast(errMsg(err));
    } finally {
      list.busy.delete(id);
      if (el && el.isConnected) el.disabled = false;
      refreshList();
      if (ed.root) refreshEditorLive();
    }
  }
  async function runNow(id) {
    const s = schedule(id);
    if (!s || list.busy.has('run:' + id)) return;
    list.busy.add('run:' + id);
    MH.hideTip();
    try {
      const r = await MH.api.post('/api/schedules/' + enc(id) + '/run', {});
      const run = (r && r.run) || {};
      await M.refreshSchedules();
      if (run.sessionId) { try { await M.refreshSessions(); } catch (e) { /* 列表稍后自动刷新 */ } }
      if (run.status === 'skipped') MH.toast('没有派发：' + (run.error || '本次已跳过'), { icon: 'info', duration: 5200 });
      else if (run.status === 'failed') MH.toast('运行失败：' + (run.error || '派发时出错'), { icon: 'alert-circle', duration: 5200 });
      else {
        const sid = run.sessionId;
        MH.toast('已派发「' + s.name + '」', { icon: 'check-circle', action: sid && M.session(sid) ? { label: '查看', run: () => MH.go('#/task/' + sid) } : null });
        M.kick();
      }
    } catch (err) {
      MH.toast(errMsg(err), { icon: 'alert-circle', duration: 5200 });
    } finally {
      list.busy.delete('run:' + id);
      refreshList();
      if (ed.root) refreshEditorLive();
    }
  }
  async function duplicate(id) {
    const s = schedule(id);
    if (!s) return;
    const t = s.target || {};
    const body = {
      name: (s.name + ' 副本').slice(0, NAME_MAX), project: s.project, prompt: s.prompt, schedule: s.schedule, sessionMode: s.sessionMode || 'new', enabled: false,
      catchUp: s.catchUp === true,
      target: t.type === 'team' ? { type: 'team', teamId: t.teamId } : { type: 'agent', engine: t.engine, model: t.model || null, effort: t.effort || null, executionMode: t.executionMode || 'full' }
    };
    try {
      const rec = await MH.api.post('/api/schedules', body);
      await M.refreshSchedules();
      MH.toast('已复制为「' + rec.name + '」，副本默认停用', { icon: 'check-circle', action: { label: '编辑', run: () => MH.go('#/schedules/' + rec.id) } });
    } catch (err) { MH.toast(errMsg(err)); }
  }
  function remove(id, after) {
    const s = schedule(id);
    if (!s) return;
    MH.confirm({
      title: '删除「' + s.name + '」？', desc: '删除后不会再按时运行。已经创建的任务和对话不受影响。此操作不能撤销。', ok: '删除', danger: true,
      onOk: async () => {
        ed.deleting = id;
        try {
          await MH.api.del('/api/schedules/' + enc(id));
          drafts.delete('sch:' + id);
          await M.refreshSchedules();
          refreshSystemStatus();
          MH.toast('已删除定时任务', { icon: 'check-circle' });
          if (after) after();
        } catch (err) { MH.toast(errMsg(err)); }
        setTimeout(() => { if (ed.deleting === id) ed.deleting = null; }, 400);
      }
    });
  }
  function moreMenu(anchor, id, opts) {
    const s = schedule(id);
    if (!s) return;
    opts = opts || {};
    const items = [
      { id: 'run', title: '立即运行', icon: MH.icon('play'), desc: M.noModelCalls ? '仅界面模式下只会记为已跳过' : '不影响下次按时运行' },
      opts.editing ? null : { id: 'edit', title: '编辑', icon: MH.icon('pencil') },
      { id: 'dup', title: '复制', icon: MH.icon('copy'), desc: '副本默认停用' },
      { type: 'sep' },
      { id: 'del', title: '删除', icon: MH.icon('trash'), danger: true }
    ].filter(Boolean);
    MH.menu.open(anchor, {
      items, align: 'end', width: 220, label: '定时任务操作',
      onSelect: (it) => {
        if (it.id === 'run') runNow(id);
        else if (it.id === 'edit') MH.go('#/schedules/' + id);
        else if (it.id === 'dup') duplicate(id);
        else if (it.id === 'del') remove(id, opts.afterDelete);
      }
    });
  }

  async function syncSystem() {
    if (sys.busy) return;
    sys.busy = true;
    if (list.root) setHtml(list.root.querySelector('.sch-sys-slot'), sysBarHtml());
    try {
      const r = await MH.api.post('/api/schedules/system-sync', {});
      if (r && r.status) sys.status = r.status;
      else await refreshSystemStatus();
      if (!r || r.ok !== true || (sys.status && sys.status.lastError)) {
        const msg = (r && ((r.errors && r.errors[0]) || r.error)) || (sys.status && sys.status.lastError) || '请检查系统权限';
        MH.toast('系统同步未完成：' + msg, { icon: 'alert-triangle', duration: 5200 });
      } else {
        const n = (r && typeof r.synced === 'number') ? r.synced : (sys.status ? sys.status.registeredCount : 0);
        MH.toast('已同步 ' + n + ' 个定时任务到 Windows 任务计划程序', { icon: 'check-circle' });
      }
    } catch (err) {
      MH.toast(errMsg(err), { icon: 'alert-circle', duration: 5200 });
    } finally {
      sys.busy = false;
      if (list.root) setHtml(list.root.querySelector('.sch-sys-slot'), sysBarHtml());
    }
  }
  async function uninstallSystem() {
    if (sys.busy) return;
    sys.busy = true;
    if (list.root) setHtml(list.root.querySelector('.sch-sys-slot'), sysBarHtml());
    try {
      const r = await MH.api.post('/api/schedules/system-uninstall', {});
      if (r && r.status) sys.status = r.status;
      else await refreshSystemStatus();
      if (!r || r.ok !== true || (sys.status && (sys.status.lastError || sys.status.registeredCount > 0))) {
        const msg = (r && ((r.errors && r.errors[0]) || r.error)) || (sys.status && sys.status.lastError) || '请检查 Windows 中的任务是否已移除';
        MH.toast('停用托管未确认：' + msg, { icon: 'alert-triangle', duration: 5200 });
      } else {
        MH.toast('已停用 Windows 后台托管（定时任务仍保留，仅在彗心运行时触发）', { icon: 'check-circle' });
      }
    } catch (err) {
      MH.toast(errMsg(err), { icon: 'alert-circle', duration: 5200 });
    } finally {
      sys.busy = false;
      if (list.root) setHtml(list.root.querySelector('.sch-sys-slot'), sysBarHtml());
    }
  }

  const SCH_PRESETS = {
    commit: { name: '工作日提交复盘', kind: 'weekdays', hour: 9, minute: 30, prompt: '汇总昨天以来的 git 提交变更，检查是否存在遗漏的测试或潜在回归，输出简明清单。' },
    test: { name: '每日测试回归巡检', kind: 'daily', hour: 8, minute: 30, prompt: '运行项目核心测试套件，若有失败用例请定位根因并整理修复建议。' },
    deps: { name: '每周依赖与安全巡检', kind: 'weekly', days: [1], hour: 10, minute: 0, prompt: '检查项目依赖版本与已知安全告警，列出建议升级的包和潜在破坏性变更。' }
  };
  const A = MH.actions;
  A['sch-new'] = () => MH.go('#/schedules/new');
  A['sch-quick'] = (el) => {
    const preset = SCH_PRESETS[el && el.dataset && el.dataset.preset];
    if (preset) {
      const base = blankDraft();
      const d = Object.assign(blankDraft(), preset);
      drafts.set('sch:new', { d, saved: base, dirty: true, tried: false });
    }
    MH.go('#/schedules/new');
  };
  A['sch-reload'] = () => { M.refreshSchedules(); refreshSystemStatus(); };
  A['sch-sys-sync'] = () => syncSystem();
  A['sch-sys-uninstall'] = () => uninstallSystem();
  A['sch-toggle'] = (el) => toggle(el.dataset.id, el);
  A['sch-run'] = (el) => runNow(el.dataset.id);
  A['sch-more'] = (el, e) => { e.preventDefault(); moreMenu(el, el.dataset.id, { editing: !!ed.root, afterDelete: ed.root ? () => MH.go('#/schedules', { replace: true }) : null }); };
  A['sch-goto-failed'] = function () {
    const card = list.root && list.root.querySelector('.sch-card.is-failed');
    if (!card) return;
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    card.classList.remove('is-flash'); void card.offsetWidth; card.classList.add('is-flash');
    const btn = card.querySelector('.sch-fail .btn');
    if (btn) btn.focus({ preventScroll: true });
  };

  /* ================= 编辑页 ================= */
  const ed = { root: null, id: null, isNew: false, d: null, saved: null, errors: {}, tried: false, saving: false, offs: [], unSticky: null, hint: null };

  function projectChoices() {
    return M.projectGroups().map((g) => ({ path: g.path, label: g.label, registered: !!g.project }));
  }
  function blankDraft() {
    const groups = projectChoices();
    const has = (p) => p && groups.some((g) => M.normPath(g.path) === M.normPath(p));
    const pref = MH.state.compose && MH.state.compose.project;
    const project = has(pref) ? pref : has(M.settings.defaultProject) ? M.settings.defaultProject : (groups[0] && groups[0].path) || '';
    const team = M.teams()[0];
    const d0 = {
      name: '', project, kind: 'agent', engine: defaultEngine(), model: null, effort: null, mode: 'full', teamId: team ? team.id : null,
      sched: 'weekdays', time: '09:00', days: [new Date().getDay()], every: 1, unit: 'hour',
      prompt: '', sessionMode: 'new', sessionId: null, enabled: true, catchUp: true
    };
    // 从任务标题栏「添加定时任务…」或输入舱 /schedule 过来：预填内容与时间节奏（权限若未指定仍保持自主执行）
    if (MH.schedulePrefill) {
      const p = MH.schedulePrefill;
      MH.schedulePrefill = null;
      if (p.schedule && typeof p.schedule === 'object') {
        const sp = p.schedule;
        if (sp.kind === 'daily' || sp.kind === 'weekdays' || sp.kind === 'weekly' || sp.kind === 'interval') d0.sched = sp.kind;
        if (sp.time) {
          const parsed = parseTime(sp.time) || looseTime(sp.time);
          if (parsed) d0.time = parsed;
        }
        if (sp.kind === 'weekly' && Array.isArray(sp.days) && sp.days.length) {
          const validDays = [...new Set(sp.days.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))];
          if (validDays.length) d0.days = validDays;
        }
        if (sp.kind === 'interval') {
          const mins = Math.max(MIN_EVERY, Math.min(MAX_EVERY, Math.round(Number(sp.everyMinutes) || 60)));
          if (mins % 60 === 0) { d0.every = mins / 60; d0.unit = 'hour'; }
          else { d0.every = mins; d0.unit = 'min'; }
        }
      }
      Object.keys(p).forEach((k) => {
        if (k === 'schedule') return;
        if (p[k] !== undefined && p[k] !== null) {
          if (k === 'project' && !p[k]) return;
          d0[k] = p[k];
        }
      });
    }
    return d0;
  }
  function draftFrom(s) {
    const d = blankDraft();
    const t = s.target || {};
    const sp = s.schedule || {};
    d.name = s.name || '';
    d.project = s.project || '';
    if (t.type === 'team') { d.kind = 'team'; d.teamId = t.teamId; }
    else { d.kind = 'agent'; d.engine = t.engine || d.engine; d.model = t.model || null; d.effort = t.effort || null; d.mode = t.executionMode || 'full'; }
    d.sched = sp.kind || 'daily';
    if (sp.time) d.time = sp.time;
    if (Array.isArray(sp.days) && sp.days.length && sp.kind === 'weekly') d.days = sp.days.slice();
    if (sp.kind === 'interval') {
      const n = Number(sp.everyMinutes) || 60;
      if (n % 60 === 0) { d.every = n / 60; d.unit = 'hour'; } else { d.every = n; d.unit = 'min'; }
    }
    d.prompt = s.prompt || '';
    d.sessionMode = s.sessionMode || 'new';
    d.sessionId = s.sessionId || null;
    d.enabled = s.enabled !== false;
    d.catchUp = s.catchUp === true;
    return d;
  }
  function specOf(d) {
    if (d.sched === 'interval') return { kind: 'interval', everyMinutes: everyMinutes(d) };
    if (d.sched === 'weekly') return { kind: 'weekly', time: parseTime(d.time) || d.time, days: d.days.slice().sort((a, b) => a - b) };
    return { kind: d.sched, time: parseTime(d.time) || d.time };
  }
  function everyMinutes(d) { const n = Number(d.every); return d.unit === 'hour' ? n * 60 : n; }
  function bodyOf(d) {
    const target = d.kind === 'team' ? { type: 'team', teamId: d.teamId } : { type: 'agent', engine: d.engine, model: d.model || null, effort: d.effort || null, executionMode: d.mode || 'full' };
    const body = { name: d.name.trim(), project: d.project, target, prompt: d.prompt.trim(), schedule: specOf(d), sessionMode: d.sessionMode, catchUp: !!d.catchUp };
    body.sessionId = d.sessionMode === 'reuse' ? d.sessionId || null : null;
    return body;
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function isDirty() {
    if (!ed.d) return false;
    if (ed.isNew) return !same(bodyOf(ed.d), bodyOf(ed.saved)) || ed.d.enabled !== ed.saved.enabled;
    return !same(bodyOf(ed.d), bodyOf(ed.saved));
  }

  function validate(d) {
    const e = {};
    if (d.name.trim().length > NAME_MAX) e.name = '名称不能超过 ' + NAME_MAX + ' 字';
    if (!d.project) e.project = '选择智能体工作的项目';
    if (d.kind === 'agent' && !d.engine) e.target = '选择一个智能体';
    if (d.kind === 'team') {
      if (!d.teamId) e.target = M.teams().length ? '选择一个协作团队' : '还没有协作团队，先去创建一个';
      else if (!teamOf(d.teamId)) e.target = '这个团队已被删除，换一个';
    }
    if (d.sched === 'interval') {
      const n = everyMinutes(d);
      if (!Number.isInteger(n) || n <= 0) e.when = '填写一个整数间隔';
      else if (n < MIN_EVERY) e.when = '间隔最短 10 分钟';
      else if (n > MAX_EVERY) e.when = '间隔最长 30 天';
    } else {
      if (!parseTime(d.time)) e.when = '填写 24 小时制时间，例如 09:30';
      else if (d.sched === 'weekly' && !d.days.length) e.when = '至少选择一天';
    }
    if (!d.prompt.trim()) e.prompt = '写下到点后要做的事';
    else if (d.prompt.length > PROMPT_MAX) e.prompt = '不能超过 ' + PROMPT_MAX + ' 字';
    return e;
  }
  /** 后端返回的原因归到对应字段，不能归类的显示在页头 */
  function errField(msg) {
    const m = String(msg || '');
    if (/^project|项目路径/.test(m)) return 'project';
    if (/^target|Agent 不可用|团队不存在/.test(m)) return 'target';
    if (/^prompt/.test(m)) return 'prompt';
    if (/^schedule|weekly/.test(m)) return 'when';
    if (/^session/.test(m)) return 'session';
    return null;
  }

  /** 首次运行时间：已保存且未改时间的用后端给的 nextRunAt，否则从现在推算 */
  function previewRuns() {
    const d = ed.d;
    const spec = specOf(d);
    const e = validate(d);
    if (e.when) return { error: e.when };
    const rec = ed.isNew ? null : schedule(ed.id);
    const enabled = ed.isNew ? d.enabled : rec && rec.enabled;
    let first = null, fromBackend = false;
    if (rec && rec.enabled && same(spec, specOf(ed.saved)) && nextMs(rec)) { first = nextMs(rec); fromBackend = true; }
    else first = computeNextRun(spec, Date.now());
    return { runs: upcoming(spec, first, 3), enabled, fromBackend, interval: spec.kind === 'interval' };
  }

  /* ---------- 渲染 ---------- */
  function fieldErr(key) {
    const msg = ed.errors[key];
    return '<div class="lib-err" data-err="' + key + '" role="alert"' + (msg ? '' : ' hidden') + '>' + (msg ? MH.icon('alert-circle', 'ic-xs') + esc(msg) : '') + '</div>';
  }
  function pick(action, inner, opts) {
    opts = opts || {};
    return '<button class="lib-pick' + (opts.cls ? ' ' + opts.cls : '') + '" type="button" data-action="' + action + '" aria-haspopup="menu" data-focus-key="' + action + '"' +
      (opts.id ? ' id="' + opts.id + '"' : '') + (opts.label ? ' aria-label="' + esc(opts.label) + '"' : '') + (opts.disabled ? ' disabled' : '') + (opts.tip ? ' data-tip="' + esc(opts.tip) + '"' : '') + '>' +
      '<span class="lib-pick-in">' + inner + '</span>' + MH.icon('chevrons-ud', 'lib-pick-chev') + '</button>';
  }
  function seg(action, value, options, label) {
    return '<div class="segmented lib-seg" role="group" aria-label="' + esc(label) + '" data-glide="pill" data-glide-key="lib-seg-' + esc(action) + '">' + options.map((o) =>
      '<button type="button" data-action="' + action + '" data-value="' + o[0] + '" aria-pressed="' + (o[0] === value) + '" data-focus-key="' + action + '-' + o[0] + '">' + (o[2] || '') + esc(o[1]) + '</button>').join('') + '</div>';
  }

  function projectPickHtml() {
    const d = ed.d;
    if (!d.project) return pick('sch-ed-project', '<span class="lib-pick-ph">' + MH.icon('folder') + '选择项目</span>', { id: 'sch-f-project' });
    const g = projectChoices().find((x) => M.normPath(x.path) === M.normPath(d.project));
    return pick('sch-ed-project', MH.icon('folder', 'lib-pick-ic') + '<span class="lib-pick-main"><span class="lib-pick-t">' + esc(g ? g.label : MH.basename(d.project)) + '</span><span class="lib-pick-d">' + esc(d.project) + '</span></span>', { id: 'sch-f-project' });
  }
  function targetHtml() {
    const d = ed.d;
    let html = seg('sch-ed-kind', d.kind, [['agent', '单个智能体', MH.icon('bot', 'ic-sm')], ['team', '协作团队', MH.icon('users', 'ic-sm')]], '执行者类型');
    if (d.kind === 'agent') {
      const a = agentInfo(d.engine);
      const st = a ? (a.state === 'ok' ? '<span class="lib-state is-ok"><span class="dot dot-ok"></span>' + esc(agentNote(a)) + '</span>' : a.state === 'login' ? '<span class="lib-state is-wait"><span class="dot dot-wait"></span>需要登录</span>' : a.state === 'missing' ? '<span class="lib-state is-err"><span class="dot dot-err"></span>没有安装</span>' : '<span class="lib-state"><span class="spinner spinner-sm"></span>正在检测</span>') : '<span class="lib-state is-err">没有启用</span>';
      html += '<div class="lib-row">' + pick('sch-ed-agent', MH.tile(d.engine, 24, a && a.state === 'missing' ? 'is-offline' : '') + '<span class="lib-pick-main"><span class="lib-pick-t">' + esc(MH.engineName(d.engine)) + '</span></span>' + st, { id: 'sch-f-target', cls: 'is-lg', label: '智能体：' + MH.engineName(d.engine) }) + '</div>';
      const cat = catalog(d.engine);
      const modelLabel = d.model ? esc(modelName(d.engine, d.model)) : '<span class="t-3">默认</span>' + (cat && cat.currentModel ? '<span class="t-4"> · ' + esc(modelName(d.engine, cat.currentModel)) + '</span>' : '');
      const efforts = effortsOf(d.engine, d.model);
      const effortLabel = d.effort ? esc(MH.effortLabel(d.effort)) : '<span class="t-3">默认</span>';
      const mode = d.mode || 'full';
      const modeLabel = esc(modeEdLabel(mode));
      html += '<div class="lib-grid3">' +
        '<div class="field"><span class="field-label" id="sch-l-model">模型</span>' + pick('sch-ed-model', modelLabel + (cat && cat.status === 'loading' ? '<span class="spinner spinner-sm"></span>' : ''), { label: '模型' }) + '</div>' +
        '<div class="field"><span class="field-label">推理强度</span>' + pick('sch-ed-effort', effortLabel, { label: '推理强度', disabled: !efforts.length && !d.effort, tip: !efforts.length && !d.effort ? (cat && cat.status === 'loading' ? '正在读取模型列表' : '这个模型没有可调的推理强度') : '' }) + '</div>' +
        '<div class="field"><span class="field-label">执行权限</span>' + pick('sch-ed-mode', MH.icon(modeEdIcon(mode), 'lib-pick-ic') + modeLabel, { label: '执行权限' }) + '</div>' +
        '</div>';
      if (mode === 'full') html += '<p class="field-hint lib-hint-ok">' + MH.icon('shield-check', 'ic-xs') + '无人值守推荐模式：到点直接自主执行、跳过逐项审批弹窗，工作范围限定在所选项目目录内。</p>';
      else if (mode === 'project') html += '<p class="field-hint lib-hint-wait">' + MH.icon('alert-triangle', 'ic-xs') + '注意：定时运行时若无人盯着，遇到写文件或执行命令会暂停等待手动批准。建议改用「自主执行（推荐）」。</p>';
      else html += '<p class="field-hint lib-hint-wait">' + MH.icon('info', 'ic-xs') + '仅查看模式无法写入文件或执行修改命令；如需自动干活请切换为「自主执行（推荐）」。</p>';
    } else {
      const teams = M.teams();
      const team = teamOf(d.teamId);
      if (!teams.length) {
        html += '<div class="lib-inline-empty">' + MH.icon('users') + '<span class="grow">还没有协作团队。团队把多个智能体排成一条流水线，按顺序接力完成。</span><a class="btn btn-secondary btn-sm" href="#/teams">去创建团队</a></div>';
      } else {
        const inner = team
          ? MH.tile('team', 24) + '<span class="lib-pick-main"><span class="lib-pick-t">' + esc(team.name) + '</span><span class="lib-pick-d">' + esc(team.steps.map((s) => (s.role ? s.role + ' ' : '') + MH.engineName(s.engine)).join(' → ')) + '</span></span>'
          : '<span class="lib-pick-ph">' + MH.icon('users') + (d.teamId ? '团队已被删除，重新选择' : '选择团队') + '</span>';
        html += '<div class="lib-row">' + pick('sch-ed-team', inner, { id: 'sch-f-target', cls: 'is-lg', label: '协作团队' }) + '</div>';
        if (team) {
          html += '<ol class="sch-steps" aria-label="团队步骤">' + team.steps.map((s, i) =>
            '<li class="sch-step">' + MH.tile(s.engine, 20) + '<span class="sch-step-n tnum">' + (i + 1) + '</span><span class="sch-step-t">' + esc(s.role || MH.engineName(s.engine)) + '</span>' +
            '<span class="sch-step-d">' + esc(MH.engineName(s.engine) + ' · ' + MH.modeLabel(s.executionMode)) + '</span></li>').join('') + '</ol>' +
            '<p class="field-hint">每次运行会在任务里建一条团队工作流并自动开始；模型、强度和权限按团队里每一步的设置。</p>';
        }
      }
    }
    return html + fieldErr('target');
  }
  function whenHtml() {
    const d = ed.d;
    let html = seg('sch-ed-sched', d.sched, [['daily', '每天'], ['weekdays', '工作日'], ['weekly', '每周'], ['interval', '间隔']], '重复方式');
    if (d.sched === 'interval') {
      html += '<div class="lib-row sch-every"><span class="sch-every-k">每</span>' +
        '<input class="input sch-every-n tnum" id="sch-f-when" type="number" inputmode="numeric" min="1" step="1" data-f="every" value="' + esc(d.every) + '" aria-label="间隔数值" data-focus-key="every">' +
        '<select class="select sch-every-u" data-f="unit" aria-label="间隔单位" data-focus-key="unit"><option value="min"' + (d.unit === 'min' ? ' selected' : '') + '>分钟</option><option value="hour"' + (d.unit === 'hour' ? ' selected' : '') + '>小时</option></select>' +
        '<span class="sch-every-k">运行一次</span></div>' +
        '<p class="field-hint">最短 10 分钟，最长 30 天。第一次在保存后一个间隔运行，之后保持这个节奏。</p>';
    } else {
      if (d.sched === 'weekly') {
        html += '<div class="sch-days" role="group" aria-label="星期">' + WEEK_ORDER.map((n) =>
          '<button class="sch-day" type="button" data-action="sch-ed-day" data-day="' + n + '" aria-pressed="' + d.days.includes(n) + '" aria-label="' + DOW[n] + '" data-focus-key="day-' + n + '">' + DOW_CN[n] + '</button>').join('') + '</div>';
      }
      html += '<div class="lib-row sch-time-row"><label class="sch-every-k" for="sch-f-when">时间</label>' +
        '<div class="sch-time">' + MH.icon('clock', 'sch-time-ic') + '<input class="input tnum" id="sch-f-when" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="5" placeholder="09:00" data-f="time" value="' + esc(d.time) + '" aria-describedby="sch-time-hint" data-focus-key="time">' +
        '<button class="icon-btn icon-btn-xs" type="button" data-action="sch-ed-times" aria-label="选择常用时间" aria-haspopup="menu">' + MH.icon('chevron-down', 'ic-sm') + '</button></div>' +
        '<span class="field-hint" id="sch-time-hint">24 小时制，按本机时间。↑↓ 调整 5 分钟</span></div>';
    }
    const catchRow = '<div class="lib-switch-row sch-catchup-row">' +
      '<span class="grow"><span class="lib-choice-t">电脑休眠或关机错过时自动补跑</span>' +
      '<span class="lib-choice-d">若到点时电脑未开机，24 小时内恢复唤醒或开启服务后自动补跑一次（内置去重，不会重复触发）。</span></span>' +
      '<button class="switch" type="button" role="switch" aria-checked="' + !!d.catchUp + '" data-action="sch-ed-catchup" aria-label="电脑休眠或关机错过时自动补跑" data-focus-key="catchup"></button></div>';
    return html + '<div class="sch-inline-pv" data-body="inline-pv">' + inlinePreviewHtml() + '</div>' + catchRow + fieldErr('when');
  }
  /** 单栏布局时显示在“什么时候”里的一行预览（双栏时右栏有完整列表） */
  function inlinePreviewHtml() {
    const pv = previewRuns();
    if (pv.error || !pv.runs.length) return '';
    return '<span class="sch-inline-k">' + MH.icon('calendar', 'ic-xs') + (pv.enabled ? '接下来' : '启用后') + '</span>' +
      pv.runs.map((ms, i) => '<span class="sch-inline-t tnum' + (i === 0 ? ' is-first' : '') + '">' + esc(whenLabel(ms)) + '</span>').join('<span class="sch-dot" aria-hidden="true"></span>');
  }
  function promptMetaHtml() {
    const d = ed.d;
    const vars = varsOf(d.prompt);
    const n = d.prompt.length;
    let left = '';
    if (vars.length) left = '<span class="lib-hint-wait">' + MH.icon('alert-triangle', 'ic-xs') + '定时运行不会替换变量，' + vars.map((v) => '<span class="var">' + esc(v) + '</span>').join(' ') + ' 会原样发送</span>';
    else if (ed.hint) left = ed.hint;
    else left = '<span>到点后，这段文字会作为任务发给' + (d.kind === 'team' ? '团队的每一步' : '智能体') + '</span>';
    return '<div class="lib-meta-l">' + left + '</div><span class="lib-count tnum' + (n > PROMPT_MAX ? ' is-over' : '') + '">' + n + ' / ' + PROMPT_MAX + '</span>';
  }
  function sessionHtml() {
    const d = ed.d;
    let html = '<div class="lib-choice" role="radiogroup" aria-label="任务记录">' +
      choice('new', '每次新建任务', '每次运行新建一个任务，标题是「' + (d.name.trim() || '定时任务') + ' 日期 时间」。') +
      choice('reuse', '接着同一个任务', '所有运行发到同一个任务里，智能体能看到之前每次的结果。') + '</div>';
    if (d.sessionMode === 'reuse') {
      const s = d.sessionId ? M.session(d.sessionId) : null;
      const inner = s ? MH.tile(M.sessionEngine(s), 20) + '<span class="lib-pick-main"><span class="lib-pick-t">' + esc(s.title || '新任务') + '</span><span class="lib-pick-d">' + esc(M.projectLabel(s.project) + ' · ' + MH.ago(s.updatedAt)) + '</span></span>'
        : '<span class="lib-pick-ph">' + MH.icon('message-plus') + '第一次运行时新建，之后一直用它</span>';
      html += '<div class="field lib-sub-field"><span class="field-label">使用的任务</span>' + pick('sch-ed-reuse', inner, { label: '使用的任务' }) + '</div>';
    }
    return html + fieldErr('session');
    function choice(v, t, desc) {
      const on = d.sessionMode === v;
      return '<button class="lib-choice-item" type="button" role="radio" aria-checked="' + on + '" data-action="sch-ed-session" data-value="' + v + '" data-focus-key="session-' + v + '">' +
        '<span class="lib-radio" aria-hidden="true"></span><span class="lib-choice-main"><span class="lib-choice-t">' + esc(t) + '</span><span class="lib-choice-d">' + esc(desc) + '</span></span></button>';
    }
  }
  function sect(key, title, note, body) {
    return '<section class="lib-sect" data-sect="' + key + '"><div class="lib-sect-head"><h2 class="lib-sect-title">' + esc(title) + '</h2>' + (note ? '<span class="lib-sect-note">' + note + '</span>' : '') + '</div>' +
      '<div class="lib-sect-body" data-body="' + key + '">' + body + '</div></section>';
  }
  function formHtml() {
    const d = ed.d;
    return '<div class="lib-form">' +
      sect('basic', '基本信息', '', '<div class="field"><label class="field-label" for="sch-f-name">名称</label>' +
        '<input class="input" id="sch-f-name" data-f="name" maxlength="' + NAME_MAX + '" placeholder="例如：每日巡检" value="' + esc(d.name) + '" autocomplete="off" data-focus-key="name">' + fieldErr('name') + '</div>' +
        '<div class="field"><span class="field-label">项目</span><div data-body="project">' + projectPickHtml() + '</div><span class="field-hint">智能体只会在这个文件夹里读写文件。</span>' + fieldErr('project') + '</div>') +
      sect('target', '交给谁', '', targetHtml()) +
      sect('when', '什么时候', '', whenHtml()) +
      sect('prompt', '做什么', '<button class="quiet-btn" type="button" data-action="sch-ed-library" aria-haspopup="menu" data-focus-key="library">' + MH.icon('library', 'ic-sm') + '从提示词库插入</button>',
        '<textarea class="textarea lib-textarea" id="sch-f-prompt" data-f="prompt" rows="7" placeholder="例如：检查昨天合并的提交，列出可能的回归问题，先结论后证据。" aria-describedby="sch-prompt-meta" data-focus-key="prompt">' + esc(d.prompt) + '</textarea>' +
        '<div class="lib-meta" id="sch-prompt-meta">' + promptMetaHtml() + '</div>' + fieldErr('prompt')) +
      sect('session', '任务记录', '', sessionHtml()) +
      (ed.isNew ? sect('enable', '启用', '', '<div class="lib-switch-row"><span class="grow"><span class="lib-choice-t">创建后立即启用</span><span class="lib-choice-d">关闭后先保存为停用，需要时再打开或手动运行。</span></span>' +
        '<button class="switch" type="button" role="switch" aria-checked="' + d.enabled + '" data-action="sch-ed-enabled" aria-label="创建后立即启用" data-focus-key="enabled"></button></div>') : '') +
      '</div>';
  }
  function asideHtml() {
    const pv = previewRuns();
    let next;
    if (pv.error) next = '<div class="sch-pv-empty">' + MH.icon('clock') + '<span>' + esc(pv.error) + '</span></div>';
    else if (!pv.runs.length) next = '<div class="sch-pv-empty">' + MH.icon('clock') + '<span>推算不出下次运行时间</span></div>';
    else {
      next = '<ol class="sch-pv-list">' + pv.runs.map((ms, i) =>
        '<li class="sch-pv-row' + (i === 0 ? ' is-first' : '') + '"><span class="sch-pv-dot" aria-hidden="true"></span><span class="sch-pv-t tnum">' + esc(whenLabel(ms, { week: true })) + '</span>' +
        '<span class="sch-pv-r" data-until="' + ms + '">' + esc(untilLabel(ms)) + '</span></li>').join('') + '</ol>';
      if (!pv.enabled) next = '<p class="sch-pv-note is-off">' + MH.icon('pause', 'ic-xs') + (ed.isNew ? '创建后先停用；启用时从那一刻重新推算' : '已停用，启用后按下面的节奏运行') + '</p>' + next;
    }
    const foot = '<p class="sch-pv-foot">按本机时间推算' + (pv.interval && !pv.fromBackend ? '，从保存时开始计时' : '') + '。' +
      (ed.d.catchUp ? '已开启错时补跑；配合列表页「Windows 后台定时托管」，关闭软件也能按时执行。' : '未开启错时补跑；建议在列表页开启「Windows 后台定时托管」以防关闭软件漏跑。') + '</p>';
    let html = '<div class="sch-aside-card"><div class="sch-aside-head"><h3>接下来</h3><span class="t-3">' + esc(specText(specOf(ed.d))) + '</span></div>' + next + foot + '</div>';
    if (!ed.isNew) {
      const rec = schedule(ed.id);
      const runs = (rec && rec.runs) || [];
      html += '<div class="sch-aside-card"><div class="sch-aside-head"><h3>运行记录</h3><span class="t-3">' + (runs.length ? '最近 ' + runs.length + ' 次' : '') + '</span></div>' +
        (runs.length ? '<ol class="sch-runs">' + runs.map((r) =>
          '<li class="sch-run">' + runIcon(r) + '<div class="sch-run-main"><div class="sch-run-top"><span class="sch-run-t tnum">' + esc(whenLabel(Date.parse(r.at))) + '</span>' +
          '<span class="sch-run-s">' + esc((RUN[r.status] || { label: r.status }).label) + ' · ' + (r.trigger === 'manual' ? '手动' : '按时') +
          (r.finishedAt && r.at && r.status === 'completed' ? ' · 用时 ' + esc(spent(Date.parse(r.finishedAt) - Date.parse(r.at))) : '') + '</span></div>' +
          (r.error ? '<div class="sch-run-err' + (r.status === 'failed' ? ' is-err' : '') + '">' + esc(r.error) + '</div>' : '') +
          (sessionLink(r) ? '<div class="sch-run-link">' + sessionLink(r) + '</div>' : '') + '</div></li>').join('') + '</ol>'
          : '<div class="sch-pv-empty">' + MH.icon('history') + '<span>还没有运行过。可以先点「立即运行」试一次。</span></div>') + '</div>';
    } else {
      html += '<div class="sch-aside-card is-quiet"><div class="sch-aside-head"><h3>到点会发生什么</h3></div><ol class="sch-how">' +
        '<li>在所选项目里' + (ed.d.sessionMode === 'reuse' ? '找到同一个任务' : '新建一个任务') + '</li>' +
        '<li>' + (ed.d.kind === 'team' ? '把「做什么」发给团队，按步骤接力执行' : (ed.d.mode === 'project' ? '把「做什么」发给所选智能体（遇写操作会暂停等批准）' : '以「自主执行」模式发给所选智能体，不卡审批弹窗')) + '</li>' +
        '<li>结果会实时保存在侧栏对话列表里（关闭软件时由系统托管静默执行）</li></ol></div>';
    }
    return html;
  }
  function headHtml() {
    const d = ed.d;
    const rec = ed.isNew ? null : schedule(ed.id);
    const dirty = isDirty();
    const title = ed.isNew ? (d.name.trim() || '新建定时任务') : (rec ? rec.name : d.name);
    let sub;
    if (ed.isNew) sub = '设定好时间，到点自动在项目里派发任务';
    else if (!rec) sub = '';
    else {
      const nm = nextMs(rec);
      sub = esc(specText(rec.schedule)) + '<span class="dot-sep"></span>' + (rec.enabled ? (nm ? '下次 ' + esc(whenLabel(nm)) : '正在计算下次运行') : '已停用');
    }
    const saveLabel = ed.isNew ? '创建' : '保存';
    let actions = '';
    if (ed.isNew) {
      actions = '<button class="btn btn-ghost" type="button" data-action="sch-ed-cancel">取消</button>' +
        '<button class="btn btn-primary" type="button" data-action="sch-ed-save" data-tip="' + saveLabel + '" data-kbd="Ctrl S"' + (ed.saving ? ' disabled' : '') + '>' + (ed.saving ? '<span class="spinner"></span>' : MH.icon('check')) + saveLabel + '</button>';
    } else if (rec) {
      actions = '<label class="lib-head-switch"><span>' + (rec.enabled ? '已启用' : '已停用') + '</span><button class="switch" type="button" role="switch" aria-checked="' + !!rec.enabled + '" data-action="sch-toggle" data-id="' + esc(rec.id) + '" aria-label="' + (rec.enabled ? '停用' : '启用') + '这个定时任务"' + (list.busy.has(rec.id) ? ' disabled' : '') + '></button></label>' +
        '<button class="btn btn-secondary" type="button" data-action="sch-run" data-id="' + esc(rec.id) + '"' + (dirty ? ' data-tip="运行的是已保存的设置"' : '') + (list.busy.has('run:' + rec.id) ? ' disabled' : '') + '>' + (list.busy.has('run:' + rec.id) ? '<span class="spinner"></span>' : MH.icon('play')) + '立即运行</button>' +
        (dirty ? '<button class="btn btn-ghost" type="button" data-action="sch-ed-discard">放弃修改</button>' : '') +
        '<button class="btn btn-primary" type="button" data-action="sch-ed-save" data-tip="保存修改" data-kbd="Ctrl S"' + (!dirty || ed.saving ? ' disabled' : '') + '>' + (ed.saving ? '<span class="spinner"></span>' : '') + '保存</button>' +
        '<button class="icon-btn" type="button" data-action="sch-more" data-id="' + esc(rec.id) + '" aria-label="更多操作" aria-haspopup="menu">' + MH.icon('more') + '</button>';
    }
    return '<div class="lib-head-in"><a class="lib-back" href="#/schedules">' + MH.icon('chevron-left') + '定时任务</a>' +
      '<div class="lib-head-row"><div class="page-head-main"><h1 class="page-h1 lib-title">' + esc(title) + (dirty && !ed.isNew ? '<span class="lib-dirty" title="有未保存的修改">未保存</span>' : '') + '</h1>' +
      '<p class="page-sub">' + sub + '</p></div><div class="page-actions">' + actions + '</div></div>' +
      (ed.errors._ ? '<div class="lib-head-err" role="alert">' + MH.icon('alert-circle', 'ic-sm') + esc(ed.errors._) + '</div>' : '') + '</div>';
  }

  function renderEditor(params) {
    const id = params.id;
    ed.isNew = id === 'new';
    ed.id = ed.isNew ? null : id;
    const rec = ed.isNew ? null : schedule(id);
    ed.wasError = false;
    if (!ed.isNew && !rec) {
      // 读取失败时不能说「找不到」：显示后端原因和重试（与列表页一致）
      if (M.schedulesError && M.schedulesSupported !== false) {
        ed.skeleton = false; ed.wasError = true;
        return '<div class="lib-root" data-page="schedule"><div class="page-scroll"><div class="page-wrap is-narrow sch-center"><div class="mh-empty lib-empty" role="alert"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('clock-repeat') + '</div>' +
          '<div class="mh-empty-title">读不到这个定时任务</div><div class="mh-empty-desc">' + MH.esc(M.schedulesError) + '</div>' +
          '<div class="mh-empty-actions"><button class="btn btn-secondary btn-sm" type="button" data-action="sch-reload">' + MH.icon('refresh', 'ic-sm') + '重试</button>' +
          '<a class="btn btn-secondary btn-sm" href="#/schedules">' + MH.icon('chevron-left', 'ic-sm') + '返回定时任务</a></div></div></div></div></div>';
      }
      if (!loadedOnce && M.schedulesSupported !== false) {
        ed.skeleton = true;
        return '<div class="lib-root" data-page="schedule"><div class="page-scroll"><div class="page-wrap"><div class="sch-skel">' +
          '<span class="skeleton" style="display:block;width:220px;height:22px;margin-bottom:10px"></span><span class="skeleton" style="display:block;width:320px;height:13px;margin-bottom:28px"></span>' +
          '<span class="skeleton" style="display:block;height:180px;border-radius:14px"></span></div></div></div></div>';
      }
      return '<div class="lib-root" data-page="schedule"><div class="page-scroll"><div class="page-wrap is-narrow sch-center"><div class="mh-empty lib-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('clock-repeat') + '</div>' +
        '<div class="mh-empty-title">' + (M.schedulesSupported === false ? '当前后端没有定时任务功能' : '找不到这个定时任务') + '</div><div class="mh-empty-desc">' + (M.schedulesSupported === false ? '当前版本的彗心本机服务暂不支持定时任务。' : '它可能已经被删除了。') + '</div>' +
        '<div class="mh-empty-actions"><a class="btn btn-secondary btn-sm" href="#/schedules">' + MH.icon('chevron-left', 'ic-sm') + '返回定时任务</a></div></div></div></div></div>';
    }
    const key = 'sch:' + (ed.isNew ? 'new' : id);
    const hasPrefill = ed.isNew && !!MH.schedulePrefill;
    if (hasPrefill) drafts.delete(key);
    const kept = hasPrefill ? null : drafts.get(key);
    if (kept && kept.d) { ed.d = kept.d; ed.saved = kept.saved; }
    else { ed.d = rec ? draftFrom(rec) : blankDraft(); ed.saved = JSON.parse(JSON.stringify(ed.d)); }
    ed.d.days = ed.d.days || [];
    ed.errors = {};
    ed.tried = !!(kept && kept.tried);
    if (ed.tried) ed.errors = validate(ed.d);
    ed.hint = null;
    return '<div class="lib-root" data-page="schedule"><div class="page-scroll">' +
      '<header class="lib-head">' + headHtml() + '</header>' +
      '<div class="page-wrap lib-wrap"><div class="lib-edit">' +
      '<div class="lib-edit-main">' + formHtml() + '</div>' +
      '<aside class="lib-edit-aside" aria-label="预览">' + asideHtml() + '</aside>' +
      '</div></div></div></div>';
  }

  function keyOf() { return 'sch:' + (ed.isNew ? 'new' : ed.id); }
  function remember() {
    if (!ed.d) return;
    const dirty = isDirty();
    if (dirty) drafts.set(keyOf(), { d: ed.d, saved: ed.saved, dirty: true, tried: ed.tried });
    else drafts.delete(keyOf());
  }
  function part(key, html, animate) {
    const box = ed.root && ed.root.querySelector('[data-body="' + key + '"]');
    if (!box) return;
    const sectEl = animate ? box.closest('.lib-sect') : null;
    const reduced = !!(MH.motion && typeof MH.motion.reduced === 'function' && MH.motion.reduced());
    const h0 = sectEl && !reduced && typeof sectEl.getBoundingClientRect === 'function' ? sectEl.getBoundingClientRect().height : 0;
    setHtml(box, html);
    if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(box);
    if (sectEl && h0 && !reduced && MH.motion && MH.motion.height) {
      MH.motion.height(sectEl, h0, { spring: 'snappy', duration: 280 });
      const sub = box.querySelector('.sch-days, .sch-every, .lib-sub-field, .sch-steps, .lib-inline-empty');
      if (sub && MH.motion.reveal) MH.motion.reveal(sub);
    }
  }
  function refreshHead() {
    setHtml(ed.root && ed.root.querySelector('.lib-head'), headHtml());
  }
  function refreshAside() {
    setHtml(ed.root && ed.root.querySelector('.lib-edit-aside'), asideHtml());
    if (ed.d) part('inline-pv', inlinePreviewHtml());
  }
  function refreshForm() {
    const main = ed.root && ed.root.querySelector('.lib-edit-main');
    if (main) { main._libHtml = null; setHtml(main, formHtml()); }
  }
  function refreshMeta() {
    const m = ed.root && ed.root.querySelector('#sch-prompt-meta');
    if (m) m.innerHTML = promptMetaHtml();
  }
  function showErrors() {
    if (!ed.root) return;
    MH.$$('[data-err]', ed.root).forEach((el) => {
      const k = el.dataset.err, msg = ed.errors[k];
      el.hidden = !msg;
      el.innerHTML = msg ? MH.icon('alert-circle', 'ic-xs') + esc(msg) : '';
    });
    const map = { name: '#sch-f-name', project: '#sch-f-project', target: '#sch-f-target', when: '#sch-f-when', prompt: '#sch-f-prompt' };
    Object.keys(map).forEach((k) => {
      const el = ed.root.querySelector(map[k]);
      if (!el) return;
      if (ed.errors[k]) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
    });
  }
  /** 草稿变化后：校验（提交过一次之后才实时校验）、页头、预览、草稿保留 */
  function changed(opts) {
    opts = opts || {};
    if (ed.tried) { const server = ed.errors._; ed.errors = validate(ed.d); if (server && !opts.clearServer) ed.errors._ = server; }
    if (opts.clearServer) delete ed.errors._;
    showErrors();
    refreshHead();
    if (opts.aside !== false) refreshAside();
    remember();
  }
  /** 后端数据更新时：页头、预览、运行记录；表单没改过时同步最新值 */
  function refreshEditorLive() {
    if (!ed.root) return;
    if (!ed.isNew) {
      const rec = schedule(ed.id);
      if (!rec) { if (loadedOnce && ed.deleting !== ed.id) rerender(); return; }
      if (ed.wasError) { ed.wasError = false; rerender(); return; }
      if (!isDirty()) {
        const fresh = draftFrom(rec);
        if (!same(bodyOf(fresh), bodyOf(ed.saved))) {
          ed.saved = JSON.parse(JSON.stringify(fresh));
          ed.d = fresh;
          refreshForm();
        } else ed.saved.enabled = rec.enabled;
      }
    }
    refreshHead();
    refreshAside();
  }

  async function save() {
    if (!ed.d || ed.saving) return;
    ed.tried = true;
    ed.errors = validate(ed.d);
    if (Object.keys(ed.errors).length) {
      showErrors();
      refreshHead();
      const firstKey = ['name', 'project', 'target', 'when', 'prompt', 'session'].find((k) => ed.errors[k]);
      const el = firstKey && ed.root.querySelector({ name: '#sch-f-name', project: '#sch-f-project', target: '#sch-f-target', when: '#sch-f-when', prompt: '#sch-f-prompt' }[firstKey] || '[data-err="' + firstKey + '"]');
      if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); if (el.focus) el.focus({ preventScroll: true }); }
      return;
    }
    const body = bodyOf(ed.d);
    ed.saving = true;
    refreshHead();
    try {
      if (ed.isNew) {
        body.enabled = ed.d.enabled;
        const rec = await MH.api.post('/api/schedules', body);
        drafts.delete('sch:new');
        ed.d = null;
        await M.refreshSchedules();
        MH.toast('已创建「' + rec.name + '」', { icon: 'check-circle' });
        MH.go('#/schedules/' + rec.id, { replace: true });
        return;
      }
      // 只发改过的字段：避免项目目录被移走后连带改不了别的
      const base = bodyOf(ed.saved), patch = {};
      Object.keys(body).forEach((k) => { if (!same(body[k], base[k])) patch[k] = body[k]; });
      if (patch.sessionMode && !patch.sessionId && body.sessionMode === 'reuse') patch.sessionId = body.sessionId;
      await MH.api.patch('/api/schedules/' + enc(ed.id), patch);
      drafts.delete(keyOf());
      await M.refreshSchedules();
      const rec = schedule(ed.id);
      if (rec) { ed.d = draftFrom(rec); ed.saved = JSON.parse(JSON.stringify(ed.d)); }
      ed.saving = false;
      ed.tried = false;
      ed.errors = {};
      refreshForm();
      refreshHead();
      refreshAside();
      MH.tabs.render();
      if (rec) document.title = rec.name + ' · 彗心';
      MH.toast('已保存', { icon: 'check-circle' });
    } catch (err) {
      ed.saving = false;
      const f = errField(err.message);
      if (f) ed.errors[f] = err.message; else ed.errors._ = errMsg(err);
      showErrors();
      refreshHead();
      remember();
    } finally {
      if (ed.d) ed.saving = false;
    }
  }
  function discard() {
    const rec = schedule(ed.id);
    if (!rec) return;
    drafts.delete(keyOf());
    ed.d = draftFrom(rec);
    ed.saved = JSON.parse(JSON.stringify(ed.d));
    ed.tried = false;
    ed.errors = {};
    refreshForm();
    refreshHead();
    refreshAside();
  }

  /* ---------- 编辑页操作 ---------- */
  A['sch-ed-save'] = () => save();
  A['sch-ed-discard'] = () => discard();
  A['sch-ed-cancel'] = function () {
    drafts.delete('sch:new');
    ed.d = null;
    const c = MH.tabs.current();
    if (c && c.back.length) MH.tabs.back(); else MH.go('#/schedules', { replace: true });
  };
  A['sch-ed-project'] = function (el) {
    const d = ed.d;
    const groups = projectChoices();
    const items = groups.map((g) => ({ id: g.path, title: g.label, desc: g.path, icon: MH.icon('folder'), checked: M.normPath(g.path) === M.normPath(d.project), keywords: g.path }));
    if (!items.length) items.push({ type: 'html', html: '<div class="menu-empty">还没有项目</div>' });
    items.push({ type: 'sep' }, { id: '__add', title: '新建项目…', icon: MH.icon('folder-plus'), desc: '选择本地文件夹' });
    MH.menu.open(el, {
      items, width: 380, label: '选择项目', search: groups.length > 6, placeholder: '搜索项目',
      onSelect: (it) => {
        if (it.id === '__add') { MH.actions['new-project'](); return; }
        if (M.normPath(it.id) === M.normPath(d.project)) return;
        d.project = it.id;
        if (d.sessionId) { const s = M.session(d.sessionId); if (!s || M.normPath(s.project) !== M.normPath(d.project)) d.sessionId = null; }
        part('project', projectPickHtml());
        part('session', sessionHtml());
        changed();
      }
    });
  };
  A['sch-ed-kind'] = function (el) {
    const v = el.dataset.value;
    if (ed.d.kind === v) return;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(el);
    ed.d.kind = v;
    if (v === 'team' && !teamOf(ed.d.teamId) && M.teams()[0]) ed.d.teamId = M.teams()[0].id;
    part('target', targetHtml(), true);
    refreshMeta();
    changed();
    if (v === 'agent') M.loadModels(ed.d.engine, ed.d.project);
  };
  function openAgentMenu(el, reopen) {
    const d = ed.d;
    MH.menu.open(el, {
      items: agentItems(d.engine, { loginNote: '，到点运行可能失败' }), width: 320, label: '选择智能体', reopen,
      onSelect: (it) => {
        if (!it.id || it.id === d.engine) return;
        d.engine = it.id;
        d.model = null;
        d.effort = null;
        M.loadModels(d.engine, d.project);
        part('target', targetHtml());
        changed();
      }
    });
  }
  A['sch-ed-agent'] = (el) => openAgentMenu(el);
  function openModelMenu(el, reopen) {
    const d = ed.d;
    M.loadModels(d.engine, d.project);
    MH.menu.open(el, {
      items: modelItems(d.engine, d.model), width: 340, label: '选择模型', reopen, search: ((catalog(d.engine) || {}).models || []).length > 8, placeholder: '搜索模型',
      onSelect: (it) => {
        const v = it.id || null;
        if (v === d.model) return;
        d.model = v;
        if (d.effort && !effortsOf(d.engine, d.model).includes(d.effort)) d.effort = null;
        part('target', targetHtml());
        changed();
      }
    });
  }
  A['sch-ed-model'] = (el) => openModelMenu(el);
  A['sch-ed-effort'] = function (el) {
    const d = ed.d;
    const list = effortsOf(d.engine, d.model);
    const items = [{ id: '', title: '默认', desc: '跟随模型自己的默认强度', checked: !d.effort }, { type: 'sep' }].concat(list.map((x) => ({ id: x, title: MH.effortLabel(x), meta: '<span class="mono t-4">' + esc(x) + '</span>', checked: d.effort === x })));
    if (d.effort && !list.includes(d.effort)) items.push({ id: d.effort, title: MH.effortLabel(d.effort), desc: '已保存的强度', checked: true });
    MH.menu.open(el, { items, width: 240, label: '推理强度', onSelect: (it) => { d.effort = it.id || null; part('target', targetHtml()); changed(); } });
  };
  A['sch-ed-mode'] = function (el) {
    const d = ed.d;
    const cur = d.mode || 'full';
    const items = [
      { id: 'full', title: '自主执行（推荐）', desc: '无人值守到点直接干活，跳过逐项审批弹窗，工作范围限定在项目目录内。', icon: MH.icon('zap'), checked: cur === 'full' },
      { id: 'project', title: '修改前等我批准', desc: '遇到写文件或命令会暂停等待手动批准；仅适合你在电脑前盯着的定时任务。', icon: MH.icon('hand'), checked: cur === 'project' }
    ];
    if (cur === 'read-only') {
      items.push({ type: 'sep' }, { id: 'read-only', title: '仅查看（旧记录）', desc: '只读不改文件；建议切换为「自主执行（推荐）」。', icon: MH.icon('eye'), checked: true });
    }
    MH.menu.open(el, { items, width: 340, label: '执行权限', onSelect: (it) => { d.mode = it.id || 'full'; part('target', targetHtml()); changed(); } });
  };
  A['sch-ed-team'] = function (el) {
    const d = ed.d;
    const items = M.teams().map((t) => ({
      id: t.id, title: t.name, icon: MH.tile('team', 20), checked: d.teamId === t.id,
      desc: t.steps.map((s) => (s.role ? s.role + ' ' : '') + MH.engineName(s.engine)).join(' → '),
      meta: '<span class="tile-stack">' + t.steps.slice(0, 3).map((s) => MH.tile(s.engine, 16)).join('') + '</span>'
    }));
    items.push({ type: 'sep' }, { id: '__teams', title: '管理协作团队', icon: MH.icon('users') });
    MH.menu.open(el, {
      items, width: 360, label: '选择团队',
      onSelect: (it) => {
        if (it.id === '__teams') { MH.go('#/teams'); return; }
        d.teamId = it.id;
        part('target', targetHtml(), true);
        changed();
      }
    });
  };
  A['sch-ed-sched'] = function (el) {
    const d = ed.d, v = el.dataset.value;
    if (d.sched === v) return;
    if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(el);
    d.sched = v;
    if (v === 'weekly' && !d.days.length) d.days = [new Date().getDay()];
    if (v !== 'interval' && !parseTime(d.time)) d.time = '09:00';
    part('when', whenHtml(), true);
    changed();
  };
  A['sch-ed-day'] = function (el) {
    const d = ed.d, n = +el.dataset.day;
    d.days = d.days.includes(n) ? d.days.filter((x) => x !== n) : d.days.concat(n);
    el.setAttribute('aria-pressed', String(d.days.includes(n)));
    changed();
  };
  A['sch-ed-times'] = function (el) {
    const d = ed.d;
    const cur = parseTime(d.time);
    const items = [];
    for (let h = 0; h < 24; h += 1) ['00', '30'].forEach((m) => { const t = pad2(h) + ':' + m; items.push({ id: t, title: t, checked: t === cur }); });
    if (cur && !items.some((x) => x.id === cur)) items.unshift({ id: cur, title: cur, checked: true });
    MH.menu.open(el, {
      items, width: 140, label: '常用时间', className: 'lib-time-menu',
      onSelect: (it) => {
        d.time = it.id;
        const input = ed.root.querySelector('[data-f="time"]');
        if (input) input.value = it.id;
        changed();
      }
    });
  };
  A['sch-ed-session'] = function (el) {
    const v = el.dataset.value;
    if (ed.d.sessionMode === v) return;
    ed.d.sessionMode = v;
    part('session', sessionHtml(), true);
    changed();
  };
  A['sch-ed-reuse'] = function (el) {
    const d = ed.d;
    const pool = M.sessions.filter((s) => !s.archived && M.normPath(s.project) === M.normPath(d.project)).slice(0, 30);
    const items = [{ id: '', title: '第一次运行时新建', desc: '之后每次都发到那个任务里', icon: MH.icon('message-plus'), checked: !d.sessionId }];
    if (pool.length) items.push({ type: 'label', title: M.projectLabel(d.project) + ' 里的任务' });
    pool.forEach((s) => items.push({ id: s.id, title: s.title || '新任务', desc: M.sessionStatus(s).label + ' · ' + MH.ago(s.updatedAt), icon: MH.tile(M.sessionEngine(s), 20), checked: d.sessionId === s.id }));
    MH.menu.open(el, { items, width: 340, label: '使用的任务', search: pool.length > 8, placeholder: '搜索任务', onSelect: (it) => { d.sessionId = it.id || null; part('session', sessionHtml()); changed(); } });
  };
  A['sch-ed-enabled'] = function (el) {
    ed.d.enabled = !ed.d.enabled;
    el.setAttribute('aria-checked', String(ed.d.enabled));
    changed();
  };
  A['sch-ed-catchup'] = function (el) {
    ed.d.catchUp = !ed.d.catchUp;
    el.setAttribute('aria-checked', String(ed.d.catchUp));
    changed();
  };
  A['sch-ed-library'] = function (el) {
    const items = M.prompts.map((p) => ({
      id: p.id, title: p.name, desc: p.desc || firstLine(p.prompt), keywords: (p.cmd || '') + ' ' + (p.prompt || ''),
      icon: p.agent ? MH.tile(p.agent, 20) : MH.icon('slash'), meta: '<span class="mono t-3">' + esc(p.cmd || '') + '</span>'
    }));
    if (!items.length) items.push({ type: 'html', html: '<div class="menu-empty">提示词库还是空的 · <a class="link-btn" href="#/prompts/new">新建提示词</a></div>' });
    MH.menu.open(el, {
      items, width: 400, label: '从提示词库插入', search: true, placeholder: '搜索提示词', align: 'end',
      onSelect: (it) => insertPrompt(M.prompt(it.id))
    });
  };
  function insertPrompt(p) {
    if (!p) return;
    const ta = ed.root.querySelector('#sch-f-prompt');
    const body = String(p.prompt || '');
    if (!ta) return;
    const v = ta.value;
    let start = ta.selectionStart, end = ta.selectionEnd;
    if (document.activeElement !== ta) { start = end = v.length; }
    const before = v.slice(0, start), after = v.slice(end);
    const glue = before && !/\n\s*$/.test(before) ? '\n\n' : '';
    ta.value = before + glue + body + after;
    ed.d.prompt = ta.value;
    ta.focus();
    const at = (before + glue).length;
    const m = body.match(/\{[^{}\n]{1,40}\}/);
    if (m) ta.setSelectionRange(at + m.index, at + m.index + m[0].length);
    else ta.setSelectionRange(at + body.length, at + body.length);
    ed.hint = null;
    if (ed.d.kind === 'agent' && p.agent && p.agent !== ed.d.engine && M.agents().some((a) => a.id === p.agent)) {
      ed.hint = '<span>「' + esc(p.name) + '」偏好 ' + esc(MH.engineName(p.agent)) + '</span><button class="link-btn" type="button" data-action="sch-ed-use-agent" data-agent="' + esc(p.agent) + '" data-model="' + esc(p.model || '') + '">改用 ' + esc(MH.engineName(p.agent)) + '</button>';
    }
    refreshMeta();
    changed();
  }
  A['sch-ed-use-agent'] = function (el) {
    ed.d.engine = el.dataset.agent;
    ed.d.model = el.dataset.model || null;
    ed.d.effort = null;
    ed.hint = null;
    M.loadModels(ed.d.engine, ed.d.project);
    part('target', targetHtml());
    refreshMeta();
    changed();
  };

  function onInput(e) {
    const f = e.target.dataset && e.target.dataset.f;
    if (!f || !ed.d) return;
    const d = ed.d;
    if (f === 'name') { d.name = e.target.value; const sess = ed.root.querySelector('[data-body="session"] .lib-choice-item[data-value="new"] .lib-choice-d'); if (sess) sess.textContent = '每次运行新建一个任务，标题是「' + (d.name.trim() || '定时任务') + ' 日期 时间」。'; changed({ aside: false }); }
    else if (f === 'prompt') { d.prompt = e.target.value; ed.hint = null; refreshMeta(); changed({ aside: false }); }
    else if (f === 'time') { d.time = e.target.value; changed(); }
    else if (f === 'every') { d.every = e.target.value === '' ? '' : Number(e.target.value); changed(); }
    else if (f === 'unit') { d.unit = e.target.value; changed(); }
  }
  function onChange(e) {
    const f = e.target.dataset && e.target.dataset.f;
    if (f === 'unit') { ed.d.unit = e.target.value; changed(); }
  }
  function onBlur(e) {
    const f = e.target.dataset && e.target.dataset.f;
    if (f === 'time') {
      const t = looseTime(e.target.value);
      if (t) { e.target.value = t; ed.d.time = t; changed(); }
    }
  }
  function onKey(e) {
    const t = e.target;
    if (t.dataset && t.dataset.f === 'time' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const cur = looseTime(t.value) || '09:00';
      const parts = cur.split(':').map(Number);
      let mins = parts[0] * 60 + parts[1] + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 60 : 5);
      if (!e.shiftKey) mins = Math.round(mins / 5) * 5;
      mins = (mins + 1440) % 1440;
      t.value = pad2(Math.floor(mins / 60)) + ':' + pad2(mins % 60);
      ed.d.time = t.value;
      changed();
    }
    if (t.dataset && t.dataset.f === 'name' && e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      const promptEl = ed.root && ed.root.querySelector('#sch-f-prompt');
      if (promptEl) promptEl.focus();
      return;
    }
    if (t.dataset && t.dataset.f === 'time' && e.key === 'Enter') { e.preventDefault(); onBlur(e); }
  }
  function onSaveKey(e) {
    if (!ed.root || document.querySelector('.modal') || (MH.menu && MH.menu.isOpen && MH.menu.isOpen()) || (MH.palette && MH.palette.isOpen && MH.palette.isOpen())) return;
    if ((MH.isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      if (ed.isNew || isDirty()) save();
      return;
    }
    if (e.key === 'Escape' && !e.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (isDirty() && typeof MH.confirm === 'function') {
        MH.confirm({
          title: '返回定时任务列表？',
          desc: '你有尚未保存的修改。返回列表会暂存当前草稿，下次进入可继续编辑。',
          ok: '返回列表',
          onOk: () => MH.go('#/schedules')
        });
      } else {
        MH.go('#/schedules');
      }
    }
  }

  /* ================= 视图 ================= */
  let mounted = null; // { host, params }
  /** 同一路由内重画整页（记录从“加载中”变成可编辑、或被别处删除时） */
  function rerender() {
    if (!mounted) return;
    const m = mounted;
    view.unmount();
    m.host.innerHTML = view.render(m.params);
    view.mount(m.host, m.params, { quiet: true });
  }

  function mountEditor(root, opts) {
    ed.root = root;
    if (ed.d) {
      root.addEventListener('input', onInput);
      root.addEventListener('change', onChange);
      root.addEventListener('focusout', onBlur);
      root.addEventListener('keydown', onKey);
      document.addEventListener('keydown', onSaveKey);
      ed.unSticky = stickyHead(root);
      if (ed.d.kind === 'agent' && ed.d.engine) M.loadModels(ed.d.engine, ed.d.project);
      if (ed.isNew && !ed.d.name) setTimeout(() => { const n = root.querySelector('#sch-f-name'); if (n && document.activeElement === document.body) n.focus({ preventScroll: true }); }, 60);
    }
    const tgt = () => { if (!ed.d) return; part('target', targetHtml()); reopenMenu(ed.root, 'sch-ed-agent', openAgentMenu); };
    ed.offs = [
      MH.on('schedules', () => {
        if (!ed.d) { if (schedule(ed.id) || ed.skeleton || ed.wasError) rerender(); return; }
        refreshEditorLive();
        armFast();
      }),
      MH.on('models', (engine) => {
        if (!ed.root || !ed.d || ed.d.kind !== 'agent' || engine !== ed.d.engine) return;
        part('target', targetHtml());
        reopenMenu(ed.root, 'sch-ed-model', openModelMenu);
      }),
      MH.on('connections', tgt),
      MH.on('harnesses', tgt),
      MH.on('settings', tgt),
      MH.on('projects', () => { if (ed.d) part('project', projectPickHtml()); }),
      MH.on('sessions', () => { if (!ed.d) return; if (ed.d.sessionMode === 'reuse') part('session', sessionHtml()); refreshAside(); })
    ];
    startTimers(root);
    armFast();
    if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(root, { instant: true });
    if (!opts.quiet) M.refreshSchedules();
  }
  function mountList(root, opts) {
    list.root = root;
    list.offs = ['schedules', 'connections', 'harnesses', 'settings', 'sessions', 'projects'].map((e) => MH.on(e, refreshList))
      .concat([MH.on('online', () => { M.refreshSchedules(); refreshSystemStatus(); refreshList(); })]);
    startTimers(root);
    armFast();
    if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(root, { instant: true });
    if (!opts.quiet) M.refreshSchedules();
    refreshSystemStatus();
  }

  const view = {
    title(params) {
      if (!params || !params.id) return '定时任务';
      if (params.id === 'new') return '新建定时任务';
      const s = schedule(params.id);
      return s ? s.name : '定时任务';
    },
    render(params) {
      ed.saving = false;
      ed.skeleton = false;
      return params && params.id ? renderEditor(params) : renderList();
    },
    mount(host, params, opts) {
      mounted = { host, params: Object.assign({}, params) };
      const root = host.querySelector('.lib-root');
      if (params && params.id) mountEditor(root, opts || {}); else mountList(root, opts || {});
    },
    unmount() {
      if (ed.root) {
        remember();
        ed.root.removeEventListener('input', onInput);
        ed.root.removeEventListener('change', onChange);
        ed.root.removeEventListener('focusout', onBlur);
        ed.root.removeEventListener('keydown', onKey);
        document.removeEventListener('keydown', onSaveKey);
        if (ed.unSticky) ed.unSticky();
        ed.unSticky = null;
      }
      ed.offs.forEach((f) => f());
      list.offs.forEach((f) => f());
      ed.offs = [];
      list.offs = [];
      clearInterval(list.timer);
      clearTimeout(list.fast);
      list.timer = null;
      list.fast = null;
      ed.root = null;
      ed.d = null;
      list.root = null;
      mounted = null;
    },
    update() { M.refreshSchedules(); }
  };
  MH.views.schedules = view;
})();
