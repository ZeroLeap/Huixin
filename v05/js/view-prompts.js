/* 彗心 v05 · 提示词：列表 #/prompts，编辑页 #/prompts/:id 与 #/prompts/new。
   字段与后端一致：{ id, name, cmd: '/x', agent, desc, vars: ['{selection}'], prompt, model }。
   变量用单花括号，识别规则与输入舱的 Tab 跳转一致（MH.library.VAR_RE）；保存时 vars 跟正文同步。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const enc = encodeURIComponent;
  const lib = () => MH.library;
  const NAME_MAX = 80, DESC_MAX = 240, CMD_MAX = 64;

  /* ================= 小工具 ================= */
  function hl(text, q) {
    const s = String(text || '');
    if (!q) return esc(s);
    const low = s.toLowerCase();
    let out = '', i = 0, j;
    while ((j = low.indexOf(q, i)) !== -1) { out += esc(s.slice(i, j)) + '<mark>' + esc(s.slice(j, j + q.length)) + '</mark>'; i = j + q.length; }
    return out + esc(s.slice(i));
  }
  /** 只在正文里命中时，给一段上下文 */
  function snippet(p, q) {
    if (!q) return '';
    const inHead = [p.name, p.cmd, p.desc].some((x) => String(x || '').toLowerCase().includes(q));
    if (inHead) return '';
    const body = String(p.prompt || '');
    const i = body.toLowerCase().indexOf(q);
    if (i < 0) return '';
    const a = Math.max(0, i - 22), b = Math.min(body.length, i + q.length + 56);
    const part = body.slice(a, b).replace(/\s+/g, ' ');
    return '<div class="pmt-snip"><span class="pmt-snip-k">正文</span>' + (a > 0 ? '…' : '') + hl(part, q) + (b < body.length ? '…' : '') + '</div>';
  }
  const varsOf = (t) => lib().varsOf(t);
  /** 页头的系统设置式图标块（与设置页同一套 36px 规格） */
  const symTile = (tone, icon) => (MH.stKit && MH.stKit.symTile ? MH.stKit.symTile(tone, icon, 36) : MH.sym('gray', 36, icon));
  function freeCmd(base) {
    const root = String(base || '/prompt').replace(/-\d+$/, '');
    let n = 2;
    while (M.prompts.some((x) => x.cmd === root + '-' + n)) n += 1;
    return (root + '-' + n).slice(0, CMD_MAX);
  }
  function errMsg(err) { return (err && err.message) || '操作失败，请重试'; }

  /* ================= 列表 ================= */
  const pl = { root: null, q: '', agent: '*', offs: [], flash: null };

  function filtered() {
    const q = pl.q.trim().toLowerCase();
    return M.prompts.filter((p) => {
      if (pl.agent === '' && p.agent) return false;
      if (pl.agent && pl.agent !== '*' && p.agent !== pl.agent) return false;
      if (!q) return true;
      return [p.name, p.cmd, p.desc, p.prompt].some((x) => String(x || '').toLowerCase().includes(q));
    });
  }
  /** 一行只讲一个提示词：图块、名称和指令、一行说明；右侧平时是“交给谁 · 几个变量”的小字，悬停或聚焦时换成「使用」和更多操作 */
  function rowHtml(p, q) {
    const id = esc(p.id);
    const title = p.name || p.title || p.cmd || p.shortcut || '未命名提示词';
    const cmd = p.cmd || (p.shortcut ? '/' + String(p.shortcut).replace(/^\/+/, '') : '/');
    const desc = p.desc || (p.text && !p.prompt ? String(p.text).slice(0, 120) : '');
    const vars = varsOf(p.prompt || p.text).length ? varsOf(p.prompt || p.text) : (p.vars || []);
    const a = p.agent ? lib().agentInfo(p.agent) : null;
    const off = !!p.agent && (!a || a.state === 'missing');
    const lead = p.agent ? MH.tile(p.agent, 28, off ? 'is-offline' : '') : '<span class="pmt-lead-none" aria-hidden="true">' + MH.icon('slash') + '</span>';
    const draft = lib().drafts.has('pmt:' + p.id) ? '<span class="lib-dirty">未保存</span>' : '';
    const meta = [p.agent ? '交给 ' + MH.engineName(p.agent) + (off ? '（没有安装）' : '') : '沿用当前智能体'];
    if (vars.length) meta.push(vars.length + ' 个变量');
    return '<div class="pmt-row' + (pl.flash === p.id ? ' is-flash' : '') + '" role="listitem" data-id="' + id + '">' +
      '<a class="pmt-link" href="#/prompts/' + enc(p.id) + '" aria-label="编辑「' + esc(title) + '」" data-focus-key="open-' + id + '"></a>' +
      '<div class="pmt-lead">' + lead + '</div>' +
      '<div class="pmt-main"><div class="pmt-name"><span class="ellipsis">' + hl(title, q) + '</span>' +
      '<span class="pmt-cmdline">' + (q ? hl(cmd, q) : esc(cmd)) + '</span>' + draft + '</div>' +
      (desc ? '<div class="pmt-desc">' + hl(desc, q) + '</div>' : '') + snippet(p, q) + '</div>' +
      '<div class="pmt-side"><span class="pmt-meta">' + esc(meta.join(' · ')) + '</span>' +
      '<div class="pmt-acts">' +
      '<button class="icon-btn icon-btn-sm pmt-copy" type="button" data-action="pmt-copy" data-id="' + id + '" data-tip="复制正文" aria-label="复制「' + esc(title) + '」的正文" data-focus-key="copy-' + id + '">' + MH.icon('copy') + '</button>' +
      '<button class="btn btn-tint pmt-use" type="button" data-action="pmt-use" data-id="' + id + '" data-focus-key="use-' + id + '">使用</button>' +
      '<button class="icon-btn icon-btn-sm" type="button" data-action="pmt-row-more" data-id="' + id + '" aria-label="「' + esc(title) + '」的更多操作" aria-haspopup="menu" data-focus-key="more-' + id + '">' + MH.icon('more') + '</button>' +
      '</div></div></div>';
  }
  function bodyHtml() {
    if (!M.prompts.length) {
      return '<div class="mh-empty lib-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('slash') + '</div>' +
        '<div class="mh-empty-title">还没有提示词</div>' +
        '<div class="mh-empty-desc">把常用的要求与变量模板存成快捷指令，在任意输入框输入 / 就能即时调用。</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-primary btn-sm" type="button" data-action="pmt-new">' + MH.icon('plus') + '新建提示词</button></div>' +
        '<div class="lib-quickstarts" role="group" aria-label="快速套用常用提示词模板">' +
          '<button class="lib-qs-chip" type="button" data-action="pmt-quick" data-preset="review">' + MH.icon('sparkles') + '<span>/review 代码审查</span></button>' +
          '<button class="lib-qs-chip" type="button" data-action="pmt-quick" data-preset="explain">' + MH.icon('sparkles') + '<span>/explain 原理解读</span></button>' +
          '<button class="lib-qs-chip" type="button" data-action="pmt-quick" data-preset="commit">' + MH.icon('sparkles') + '<span>/commit 提交信息</span></button>' +
        '</div></div>';
    }
    const items = filtered();
    if (!items.length) {
      const what = pl.q.trim() ? '「' + esc(pl.q.trim()) + '」' : '';
      return '<div class="mh-empty lib-empty is-compact"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('search') + '</div>' +
        '<div class="mh-empty-title">没有找到' + (what ? what + '相关的' : '符合条件的') + '提示词</div>' +
        '<div class="mh-empty-desc">换个关键词，或者清除筛选。</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-secondary btn-sm" type="button" data-action="pmt-clear">清除筛选</button></div></div>';
    }
    const q = pl.q.trim().toLowerCase();
    return '<div class="pmt-list" role="list" aria-label="提示词">' + items.map((p) => rowHtml(p, q)).join('') + '</div>';
  }
  function filterLabel() {
    if (pl.agent === '*') return MH.icon('filter', 'ic-sm') + '<span>全部智能体</span>';
    if (pl.agent === '') return MH.icon('circle-dashed', 'ic-sm') + '<span>不指定智能体</span>';
    return MH.tile(pl.agent, 16) + '<span>' + esc(MH.engineName(pl.agent)) + '</span>';
  }
  function countHtml() {
    const n = filtered().length, all = M.prompts.length;
    return n === all ? all + ' 个提示词' : n + ' / ' + all;
  }
  function barHtml() {
    return '<div class="pmt-bar">' +
      '<div class="search-field pmt-search">' + MH.icon('search') +
      '<input class="input" type="text" data-f="q" placeholder="搜索名称、指令、说明或正文" value="' + esc(pl.q) + '" aria-label="搜索提示词" autocomplete="off" spellcheck="false" data-focus-key="q">' +
      '<button class="icon-btn icon-btn-xs pmt-search-x" type="button" data-action="pmt-clear-q" aria-label="清除搜索"' + (pl.q ? '' : ' hidden') + '>' + MH.icon('x', 'ic-sm') + '</button></div>' +
      '<button class="lib-filter' + (pl.agent !== '*' ? ' is-on' : '') + '" type="button" data-action="pmt-filter" aria-haspopup="menu" aria-expanded="false" data-focus-key="filter">' + filterLabel() + MH.icon('chevron-down', 'lib-filter-chev') + '</button>' +
      '<span class="pmt-count tnum" aria-live="polite">' + countHtml() + '</span></div>';
  }
  function renderList() {
    return '<div class="lib-root" data-page="prompts"><div class="page-scroll"><div class="page-wrap">' +
      '<header class="page-head lib-phead"><div class="lib-phead-main">' + symTile('ink', 'slash') +
      '<div class="page-head-main"><h1 class="page-h1">提示词</h1><p class="page-sub">把常用的要求存起来，在输入框里输入 / 就能调用。</p></div></div>' +
      '<div class="page-actions"><button class="btn btn-primary" type="button" data-action="pmt-new">' + MH.icon('plus') + '新建提示词</button></div></header>' +
      '<div class="pmt-bar-slot">' + (M.prompts.length ? barHtml() : '') + '</div>' +
      '<div class="pmt-body">' + bodyHtml() + '</div>' +
      '</div></div></div>';
  }
  function refreshList(opts) {
    if (!pl.root) return;
    const slot = pl.root.querySelector('.pmt-bar-slot');
    if (slot) {
      if (!M.prompts.length) lib().setHtml(slot, '');
      else if (!slot.querySelector('.pmt-bar') || (opts && opts.bar)) lib().setHtml(slot, barHtml());
      else {
        const c = slot.querySelector('.pmt-count');
        if (c) c.textContent = countHtml();
        const f = slot.querySelector('.lib-filter');
        if (f) { f.innerHTML = filterLabel() + MH.icon('chevron-down', 'lib-filter-chev'); f.classList.toggle('is-on', pl.agent !== '*'); }
        const x = slot.querySelector('.pmt-search-x');
        if (x) x.hidden = !pl.q;
      }
    }
    lib().setHtml(pl.root.querySelector('.pmt-body'), bodyHtml());
  }

  /* ---------- 列表操作（编辑页也用） ---------- */
  function usePrompt(id) {
    if (!M.prompt(id)) return;
    MH.state.compose.prompt = id;
    MH.save();
    MH.actions['new-task']();
  }
  async function duplicate(id, opts) {
    const p = M.prompt(id);
    if (!p) return;
    const body = { name: (p.name + ' 副本').slice(0, NAME_MAX), cmd: freeCmd(p.cmd), agent: p.agent || null, model: p.model || null, desc: p.desc || '', prompt: p.prompt || '', vars: varsOf(p.prompt) };
    try {
      const rec = await M.createPrompt(body);
      if (opts && opts.open) { MH.go('#/prompts/' + rec.id); MH.toast('已复制为 ' + rec.cmd, { icon: 'check-circle' }); return; }
      pl.flash = rec.id;
      refreshList();
      setTimeout(() => { pl.flash = null; }, 1200);
      MH.toast('已复制为 ' + rec.cmd, { icon: 'check-circle', action: { label: '编辑', run: () => MH.go('#/prompts/' + rec.id) } });
    } catch (err) { MH.toast(errMsg(err)); }
  }
  function remove(id, after) {
    const p = M.prompt(id);
    if (!p) return;
    MH.confirm({
      title: '删除「' + p.name + '」？', desc: '删除后，在输入框输入 ' + (p.cmd || '/') + ' 不会再出现它。此操作不能撤销。', ok: '删除', danger: true,
      onOk: async () => {
        pe.deleting = id;
        try {
          await M.deletePrompt(id);
          lib().drafts.delete('pmt:' + id);
          MH.toast('已删除 ' + (p.cmd || p.name), { icon: 'check-circle' });
          if (after) after();
        } catch (err) { MH.toast(errMsg(err)); }
        setTimeout(() => { if (pe.deleting === id) pe.deleting = null; }, 400);
      }
    });
  }

  function copyPromptBody(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(() => true, () => false);
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Promise.resolve(ok);
    } catch (_) {
      return Promise.resolve(false);
    }
  }
  const PMT_PRESETS = {
    review: { name: '代码审查', cmd: 'review', desc: '检查正确性、边界条件与潜在回归', prompt: '请对以下改动做严格代码审查，重点关注正确性、边界条件、性能与安全性，并按严重程度列出可执行建议：\n\n{selection}' },
    explain: { name: '原理解读', cmd: 'explain', desc: '梳理核心实现逻辑与数据流', prompt: '请用简洁清晰的结构讲解以下模块的设计意图、关键数据流与核心边界条件：\n\n{target}' },
    commit: { name: '生成提交信息', cmd: 'commit', desc: '基于当前改动起草规范 Commit Message', prompt: '请查看当前 git diff，用中文起草一条简洁、准确的 Conventional Commit 提交信息（含标题与要点）。' }
  };
  const A = MH.actions;
  A['pmt-new'] = () => MH.go('#/prompts/new');
  A['pmt-quick'] = (el) => {
    const preset = PMT_PRESETS[el && el.dataset && el.dataset.preset];
    if (preset) {
      const d = Object.assign(blank(), preset);
      lib().drafts.set('pmt:new', { d, saved: blank(), dirty: true, tried: false, touchedCmd: false });
    }
    MH.go('#/prompts/new');
  };
  A['pmt-use'] = (el) => usePrompt(el.dataset.id);
  A['pmt-copy'] = async (el) => {
    const p = M.prompt(el.dataset.id);
    if (!p) return;
    const ok = await copyPromptBody(p.prompt || '');
    if (!ok) { MH.toast('复制失败，请手动复制'); return; }
    if (!el.classList.contains('is-copied')) el.dataset.origAria = el.getAttribute('aria-label') || '复制正文';
    el.classList.add('is-copied');
    el.innerHTML = MH.icon('check');
    el.setAttribute('aria-label', '已复制');
    el.setAttribute('data-tip', '已复制');
    clearTimeout(el._pmtCopyT);
    el._pmtCopyT = setTimeout(() => {
      el.classList.remove('is-copied');
      el.innerHTML = MH.icon('copy');
      el.setAttribute('aria-label', el.dataset.origAria || '复制正文');
      el.setAttribute('data-tip', '复制正文');
    }, 1600);
    MH.toast('已复制提示词正文', { icon: 'check-circle' });
  };
  A['pmt-edit'] = (el) => MH.go('#/prompts/' + el.dataset.id);
  A['pmt-dup'] = (el) => duplicate(el.dataset.id);
  A['pmt-del'] = (el) => remove(el.dataset.id);
  /** 卡片上的更多操作：编辑、复制、删除收进一个菜单，卡片上只留「使用」 */
  A['pmt-row-more'] = function (el) {
    const id = el.dataset.id;
    if (!M.prompt(id)) return;
    MH.menu.open(el, {
      items: [
        { id: 'edit', title: '编辑', icon: MH.icon('pencil') },
        { id: 'dup', title: '复制', icon: MH.icon('copy'), desc: '生成一份副本' },
        { type: 'sep' },
        { id: 'del', title: '删除', icon: MH.icon('trash'), danger: true }
      ],
      align: 'end', width: 200, label: '提示词操作',
      onSelect: (it) => {
        if (it.id === 'edit') MH.go('#/prompts/' + id);
        else if (it.id === 'dup') duplicate(id);
        else if (it.id === 'del') remove(id);
      }
    });
  };
  A['pmt-clear'] = function () {
    pl.q = '';
    pl.agent = '*';
    refreshList({ bar: true });
    const i = pl.root && pl.root.querySelector('[data-f="q"]');
    if (i) i.focus();
  };
  A['pmt-clear-q'] = function () {
    pl.q = '';
    const i = pl.root && pl.root.querySelector('[data-f="q"]');
    if (i) { i.value = ''; i.focus(); }
    refreshList();
  };
  A['pmt-filter'] = function (el) {
    const counts = {};
    let none = 0;
    M.prompts.forEach((p) => { if (p.agent) counts[p.agent] = (counts[p.agent] || 0) + 1; else none += 1; });
    const ids = Object.keys(counts);
    const items = [{ id: '*', title: '全部智能体', icon: MH.icon('filter'), checked: pl.agent === '*', meta: '<span class="tnum t-3">' + M.prompts.length + '</span>' }];
    if (none) items.push({ id: '', title: '不指定智能体', desc: '调用时沿用输入框里选好的智能体', icon: '<span class="lib-mi-none">' + MH.icon('circle-dashed') + '</span>', checked: pl.agent === '', meta: '<span class="tnum t-3">' + none + '</span>' });
    if (ids.length) items.push({ type: 'label', title: '偏好的智能体' });
    ids.forEach((a) => items.push({ id: a, title: MH.engineName(a), icon: MH.tile(a, 20), checked: pl.agent === a, meta: '<span class="tnum t-3">' + counts[a] + '</span>' }));
    MH.menu.open(el, {
      items, width: 260, label: '按智能体筛选',
      onSelect: (it) => { pl.agent = it.id; refreshList(); }
    });
  };

  /* ================= 编辑页 ================= */
  const pe = { root: null, id: null, isNew: false, d: null, saved: null, errors: {}, tried: false, touchedCmd: false, saving: false, offs: [], unSticky: null, jump: {} };

  const blank = () => ({ name: '', cmd: '', agent: null, model: null, desc: '', prompt: '' });
  function fromRec(p) {
    return { name: p.name || '', cmd: String(p.cmd || '').replace(/^\/+/, ''), agent: p.agent || null, model: p.model || null, desc: p.desc || '', prompt: p.prompt || '' };
  }
  function bodyOf(d) {
    return { name: d.name.trim(), cmd: '/' + d.cmd.trim(), agent: d.agent || null, model: d.agent ? d.model || null : null, desc: d.desc.trim(), prompt: d.prompt, vars: varsOf(d.prompt) };
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const isDirty = () => !!pe.d && !same(bodyOf(pe.d), bodyOf(pe.saved));

  function cmdError(d) {
    const cmd = d.cmd.trim();
    if (!cmd) return '填写指令，例如 review';
    if (/\s/.test(cmd)) return '指令不能包含空格';
    if (cmd.length + 1 > CMD_MAX) return '指令不能超过 ' + (CMD_MAX - 1) + ' 个字符';
    const other = M.prompts.find((p) => p.cmd === '/' + cmd && p.id !== pe.id);
    if (other) return '/' + cmd + ' 已被「' + other.name + '」使用';
    return '';
  }
  function validate(d) {
    const e = {};
    if (!d.name.trim()) e.name = '填写一个名称';
    else if (d.name.trim().length > NAME_MAX) e.name = '名称不能超过 ' + NAME_MAX + ' 字';
    const c = cmdError(d);
    if (c) e.cmd = c;
    if (d.desc.length > DESC_MAX) e.desc = '说明不能超过 ' + DESC_MAX + ' 字';
    if (!d.prompt.trim()) e.prompt = '写下提示词正文';
    return e;
  }
  /** 当前要显示的错误：提交过一次后全部实时显示；指令在输入后就实时检查 */
  function visibleErrors() {
    if (pe.tried) return Object.assign(validate(pe.d), pe.errors._ ? { _: pe.errors._ } : {}, pe.errors.server || {});
    const e = {};
    if (pe.touchedCmd && pe.d.cmd.trim()) { const c = cmdError(pe.d); if (c) e.cmd = c; }
    return Object.assign(e, pe.errors._ ? { _: pe.errors._ } : {}, pe.errors.server || {});
  }
  function errField(msg) {
    const m = String(msg || '');
    if (/^cmd|快捷指令|指令/.test(m)) return 'cmd';
    if (/名称/.test(m)) return 'name';
    return null;
  }

  /* ---------- 渲染 ---------- */
  function errHtml(key, e) {
    const msg = e[key];
    return '<div class="lib-err" data-err="' + key + '" role="alert"' + (msg ? '' : ' hidden') + '>' + (msg ? MH.icon('alert-circle', 'ic-xs') + esc(msg) : '') + '</div>';
  }
  function pick(action, inner, opts) {
    opts = opts || {};
    return '<button class="lib-pick' + (opts.cls ? ' ' + opts.cls : '') + '" type="button" data-action="' + action + '" aria-haspopup="menu" data-focus-key="' + action + '"' +
      (opts.id ? ' id="' + opts.id + '"' : '') + (opts.label ? ' aria-label="' + esc(opts.label) + '"' : '') + (opts.disabled ? ' disabled' : '') + (opts.tip ? ' data-tip="' + esc(opts.tip) + '"' : '') + '>' +
      '<span class="lib-pick-in">' + inner + '</span>' + MH.icon('chevrons-ud', 'lib-pick-chev') + '</button>';
  }
  function agentPickHtml() {
    const d = pe.d;
    if (!d.agent) return pick('pmt-agent', '<span class="lib-pick-ph">' + MH.icon('circle-dashed') + '不指定</span>', { id: 'pmt-f-agent', label: '偏好的智能体：不指定' });
    const a = lib().agentInfo(d.agent);
    const st = !a ? '<span class="lib-state is-err">没有启用</span>' : a.state === 'login' ? '<span class="lib-state is-wait"><span class="dot dot-wait"></span>需要登录</span>' : a.state === 'missing' ? '<span class="lib-state is-err"><span class="dot dot-err"></span>未安装</span>' : '';
    return pick('pmt-agent', MH.tile(d.agent, 20, !a || a.state === 'missing' ? 'is-offline' : '') + '<span class="lib-pick-main"><span class="lib-pick-t">' + esc(MH.engineName(d.agent)) + '</span></span>' + st, { id: 'pmt-f-agent', label: '偏好的智能体：' + MH.engineName(d.agent) });
  }
  function modelPickHtml() {
    const d = pe.d;
    if (!d.agent) return pick('pmt-model', '<span class="lib-pick-ph">默认模型</span>', { disabled: true, tip: '先选择偏好的智能体', label: '偏好的模型' });
    const cat = lib().catalog(d.agent);
    const loading = cat && cat.status === 'loading';
    const inner = d.model ? '<span class="lib-pick-t">' + esc(lib().modelName(d.agent, d.model)) + '</span>'
      : '<span class="lib-pick-ph">默认模型' + (cat && cat.currentModel ? '<span class="t-4"> · ' + esc(lib().modelName(d.agent, cat.currentModel)) + '</span>' : '') + '</span>';
    return pick('pmt-model', inner + (loading ? '<span class="spinner spinner-sm"></span>' : ''), { label: '偏好的模型' });
  }
  function varsHtml() {
    const vars = varsOf(pe.d.prompt);
    const counts = {};
    String(pe.d.prompt).replace(lib().VAR_RE, (m) => { counts[m] = (counts[m] || 0) + 1; return m; });
    const left = vars.length
      ? '<span class="pmt-vars-k">变量</span>' + vars.map((v) => '<button class="pmt-vtok" type="button" data-action="pmt-var-jump" data-var="' + esc(v) + '" data-tip="在正文里选中" data-focus-key="vj-' + esc(v) + '">' + esc(v) + (counts[v] > 1 ? '<span class="pmt-vtok-n">×' + counts[v] + '</span>' : '') + '</button>').join('')
      : '<span class="pmt-vars-k">没有变量</span><span class="t-3">用 {名称} 留空，调用时按 Tab 跳过去填写</span>';
    return '<div class="pmt-vars-l">' + left + '</div><span class="lib-count tnum">' + pe.d.prompt.length + ' 字</span>';
  }
  function hlHtml(text) {
    // 末尾补一个空格，让最后的换行也占位，和输入框高度一致
    return lib().markVars(text, 'pmt-hl-var') + ' ';
  }
  function formHtml(e) {
    const d = pe.d;
    // 三组，一组只讲一件事：叫什么、写什么、交给谁
    return '<div class="lib-form">' +
      '<section class="lib-sect" aria-labelledby="pmt-s-basic"><div class="lib-sect-head"><h2 class="lib-sect-title" id="pmt-s-basic">名称与指令</h2></div><div class="lib-sect-body">' +
      '<div class="field"><label class="field-label" for="pmt-f-name">名称</label>' +
      '<input class="input" id="pmt-f-name" data-f="name" maxlength="' + NAME_MAX + '" placeholder="例如：代码审查" value="' + esc(d.name) + '" autocomplete="off" data-focus-key="name">' + errHtml('name', e) + '</div>' +
      '<div class="field"><label class="field-label" for="pmt-f-cmd">指令</label>' +
      '<div class="pmt-cmd-field"><span class="pmt-cmd-slash" aria-hidden="true">/</span>' +
      '<input class="input" id="pmt-f-cmd" data-f="cmd" maxlength="' + (CMD_MAX - 1) + '" placeholder="review" value="' + esc(d.cmd) + '" autocomplete="off" spellcheck="false" aria-describedby="pmt-cmd-hint" data-focus-key="cmd"></div>' +
      '<span class="field-hint" id="pmt-cmd-hint" data-hint="cmd">' + cmdHint() + '</span>' + errHtml('cmd', e) + '</div>' +
      '<div class="field"><label class="field-label" for="pmt-f-desc">说明</label>' +
      '<input class="input" id="pmt-f-desc" data-f="desc" maxlength="' + DESC_MAX + '" placeholder="一句话说明用途，显示在 / 菜单里" value="' + esc(d.desc) + '" autocomplete="off" data-focus-key="desc">' + errHtml('desc', e) + '</div>' +
      '</div></section>' +
      '<section class="lib-sect pmt-body-sect"><div class="lib-sect-head"><label class="lib-sect-title" for="pmt-f-prompt">正文</label>' +
      '<button class="quiet-btn" type="button" data-action="pmt-insert-var" aria-haspopup="menu" data-focus-key="insvar">' + MH.icon('plus', 'ic-sm') + '插入变量</button></div>' +
      '<div class="lib-sect-body">' +
      '<div class="pmt-editor"><div class="pmt-hl" aria-hidden="true">' + hlHtml(d.prompt) + '</div>' +
      '<textarea class="pmt-ta" id="pmt-f-prompt" data-f="prompt" spellcheck="false" placeholder="写下要智能体做的事。需要每次填写的地方用 {变量} 留空，例如：审查 {file} 里的改动，先结论后证据。" aria-describedby="pmt-vars" data-focus-key="prompt">' + esc(d.prompt) + '</textarea></div>' +
      '<div class="pmt-vars-row" id="pmt-vars">' + varsHtml() + '</div>' + errHtml('prompt', e) +
      '</div></section>' +
      '<section class="lib-sect" aria-labelledby="pmt-s-agent"><div class="lib-sect-head"><h2 class="lib-sect-title" id="pmt-s-agent">交给谁</h2></div><div class="lib-sect-body">' +
      '<div class="lib-grid2">' +
      '<div class="field"><span class="field-label">偏好的智能体</span><div data-body="agent">' + agentPickHtml() + '</div></div>' +
      '<div class="field"><span class="field-label">偏好的模型</span><div data-body="model">' + modelPickHtml() + '</div></div>' +
      '</div>' +
      '<p class="field-hint lib-hint-tight">调用时自动切换到这个智能体和模型' + (M.settings.promptAutoAgent === false ? '（设置里已关闭自动切换）' : '') + '；不指定就沿用输入框当前的选择。</p>' +
      '</div></section>' +
      '</div>';
  }
  function cmdHint() {
    const c = pe.d.cmd.trim();
    if (!c) return '在输入框里输入 / 加这个指令就能调用';
    return '在输入框里输入 <b class="lib-strong">/' + esc(c) + '</b> 调用';
  }
  function previewHtml() {
    const d = pe.d;
    const b = bodyOf(d);
    const name = b.name || '未命名提示词';
    const cmd = d.cmd.trim() ? '/' + d.cmd.trim() : '/';
    const q = d.cmd.trim().toLowerCase();
    const others = q ? M.prompts.filter((p) => p.id !== pe.id && (String(p.cmd || '') + ' ' + p.name + ' ' + (p.desc || '')).toLowerCase().includes(q)).slice(0, 3) : M.prompts.filter((p) => p.id !== pe.id).slice(0, 2);
    const mi = (p, active) => '<div class="pmt-pv-mi' + (active ? ' is-active' : '') + '">' + (p.agent ? MH.tile(p.agent, 20) : '<span class="pmt-pv-ic">' + MH.icon('slash') + '</span>') +
      '<span class="pmt-pv-mi-main"><span class="pmt-pv-mi-t">' + esc(p.name) + '</span>' + (p.desc ? '<span class="pmt-pv-mi-d">' + esc(p.desc) + '</span>' : '') + '</span>' +
      '<span class="pmt-pv-mi-cmd">' + esc(p.cmd || '/') + '</span></div>';
    const menu = '<div class="pmt-pv-menu"><div class="pmt-pv-label">提示词</div>' + mi({ name, desc: b.desc, agent: b.agent, cmd }, true) + others.map((p) => mi(p, false)).join('') + '</div>';
    const typed = '<div class="pmt-pv-typed"><span>' + esc(cmd) + '</span><span class="pmt-caret" aria-hidden="true"></span></div>';

    const autoAgent = M.settings.promptAutoAgent !== false;
    const autoFill = M.settings.promptAutoFill !== false;
    const vars = varsOf(d.prompt);
    const agentPill = b.agent && autoAgent
      ? '<span class="pmt-pv-pill">' + MH.tile(b.agent, 16) + esc(MH.engineName(b.agent)) + '</span>' + (b.model ? '<span class="pmt-pv-pill">' + esc(lib().modelName(b.agent, b.model)) + '</span>' : '')
      : '<span class="pmt-pv-pill is-dim">' + MH.icon('bot', 'ic-sm') + '当前智能体</span>';
    const text = d.prompt.trim() ? lib().markVars(d.prompt, 'pmt-pv-var', autoFill) : '<span class="pmt-pv-ph">正文会出现在这里</span>';
    const cmp = '<div class="pmt-pv-cmp"><div class="pmt-pv-text">' + text + '</div><div class="pmt-pv-bar">' + agentPill + '<span class="grow"></span><span class="pmt-pv-send" aria-hidden="true">' + MH.icon('arrow-up') + '</span></div></div>';
    const steps = [];
    steps.push('替换掉输入的 <b class="lib-strong">' + esc(cmd) + '</b>，插入正文');
    if (b.agent) steps.push(autoAgent ? '切换到 ' + esc(MH.engineName(b.agent)) + (b.model ? ' · ' + esc(lib().modelName(b.agent, b.model)) : '') : '不切换智能体（设置里已关闭）');
    if (vars.length) steps.push(autoFill ? '选中第一个变量，按 ' + MH.kbd(['Tab']) + ' 跳到下一个' : '不自动选中变量（设置里已关闭）');
    return '<div class="pmt-pv">' +
      '<div class="pmt-pv-sect"><div class="pmt-pv-h">在 / 菜单里</div>' + typed + menu + '</div>' +
      '<div class="pmt-pv-sect"><div class="pmt-pv-h">选中后插入输入框</div>' + cmp +
      '<ol class="pmt-pv-steps">' + steps.map((s) => '<li><span>' + s + '</span></li>').join('') + '</ol></div>' +
      '</div>';
  }
  function headHtml() {
    const d = pe.d;
    const rec = pe.isNew ? null : M.prompt(pe.id);
    const dirty = isDirty();
    const e = visibleErrors();
    const title = pe.isNew ? (d.name.trim() || '新建提示词') : (rec ? rec.name : d.name);
    const cmd = pe.isNew ? (d.cmd.trim() ? '/' + d.cmd.trim() : '') : (rec ? rec.cmd : '');
    let sub;
    const cmdSub = cmd ? '<span class="lib-sub-cmd">' + esc(cmd) + '</span><span class="dot-sep"></span>' : '';
    if (pe.isNew) sub = cmdSub + '保存后，在输入框里输入 / 就能调用';
    else sub = rec ? cmdSub + (rec.updatedAt && !/^1970/.test(rec.updatedAt) ? '上次修改 ' + esc(MH.ago(rec.updatedAt)) : '内置示例') + (dirty ? '<span class="dot-sep"></span>有未保存的修改' : '') : '';
    let actions;
    if (pe.isNew) {
      actions = '<button class="btn btn-ghost" type="button" data-action="pmt-cancel">取消</button>' +
        '<button class="btn btn-primary" type="button" data-action="pmt-save" data-tip="创建" data-kbd="Ctrl S"' + (pe.saving ? ' disabled' : '') + '>' + (pe.saving ? '<span class="spinner"></span>' : MH.icon('check')) + '创建</button>';
    } else {
      actions = '<button class="btn btn-secondary" type="button" data-action="pmt-use-current"' + (dirty ? ' data-tip="先保存，再在新任务里使用"' : '') + '>' + MH.icon('corner-down-left') + '使用</button>' +
        (dirty ? '<button class="btn btn-ghost" type="button" data-action="pmt-discard">放弃修改</button>' : '') +
        '<button class="btn btn-primary" type="button" data-action="pmt-save" data-tip="保存修改" data-kbd="Ctrl S"' + (!dirty || pe.saving ? ' disabled' : '') + '>' + (pe.saving ? '<span class="spinner"></span>' : '') + '保存</button>' +
        '<button class="icon-btn" type="button" data-action="pmt-more" aria-label="更多操作" aria-haspopup="menu">' + MH.icon('more') + '</button>';
    }
    return '<div class="lib-head-in"><a class="lib-back" href="#/prompts">' + MH.icon('chevron-left') + '提示词</a>' +
      '<div class="lib-head-row"><div class="page-head-main"><h1 class="page-h1 lib-title"><span class="ellipsis">' + esc(title) + '</span>' + (dirty && !pe.isNew ? '<span class="lib-dirty">未保存</span>' : '') + '</h1>' +
      '<p class="page-sub">' + sub + '</p></div><div class="page-actions">' + actions + '</div></div>' +
      (e._ ? '<div class="lib-head-err" role="alert">' + MH.icon('alert-circle', 'ic-sm') + esc(e._) + '</div>' : '') + '</div>';
  }
  function renderEditor(params) {
    const id = params.id;
    pe.isNew = id === 'new';
    pe.id = pe.isNew ? null : id;
    pe.saving = false;
    const rec = pe.isNew ? null : M.prompt(id);
    if (!pe.isNew && !rec) {
      return '<div class="lib-root" data-page="prompt"><div class="page-scroll"><div class="page-wrap is-narrow"><div class="mh-empty lib-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('slash') + '</div>' +
        '<div class="mh-empty-title">找不到这个提示词</div><div class="mh-empty-desc">它可能已经被删除了。</div>' +
        '<div class="mh-empty-actions"><a class="btn btn-secondary btn-sm" href="#/prompts">' + MH.icon('chevron-left', 'ic-sm') + '返回提示词</a></div></div></div></div></div>';
    }
    const key = 'pmt:' + (pe.isNew ? 'new' : id);
    const kept = lib().drafts.get(key);
    if (kept && kept.d) { pe.d = kept.d; pe.saved = kept.saved; pe.tried = !!kept.tried; pe.touchedCmd = !!kept.touchedCmd; }
    else { pe.d = rec ? fromRec(rec) : blank(); pe.saved = JSON.parse(JSON.stringify(pe.d)); pe.tried = false; pe.touchedCmd = false; }
    pe.errors = {};
    pe.jump = {};
    return '<div class="lib-root" data-page="prompt"><div class="page-scroll">' +
      '<header class="lib-head">' + headHtml() + '</header>' +
      '<div class="page-wrap lib-wrap"><div class="lib-edit is-pmt">' +
      '<div class="lib-edit-main">' + formHtml(visibleErrors()) + '</div>' +
      '<aside class="lib-edit-aside" aria-label="预览"><div class="pmt-pv-slot">' + previewHtml() + '</div></aside>' +
      '</div></div></div></div>';
  }

  function keyOf() { return 'pmt:' + (pe.isNew ? 'new' : pe.id); }
  function remember() {
    if (!pe.d) return;
    if (isDirty()) lib().drafts.set(keyOf(), { d: pe.d, saved: pe.saved, dirty: true, tried: pe.tried, touchedCmd: pe.touchedCmd });
    else lib().drafts.delete(keyOf());
  }
  function part(key, html) { lib().setHtml(pe.root && pe.root.querySelector('[data-body="' + key + '"]'), html); }
  function refreshHead() { lib().setHtml(pe.root && pe.root.querySelector('.lib-head'), headHtml()); }
  function refreshPreview() { lib().setHtml(pe.root && pe.root.querySelector('.pmt-pv-slot'), previewHtml()); }
  function showErrors() {
    if (!pe.root) return;
    const e = visibleErrors();
    MH.$$('[data-err]', pe.root).forEach((el) => {
      const msg = e[el.dataset.err];
      el.hidden = !msg;
      el.innerHTML = msg ? MH.icon('alert-circle', 'ic-xs') + esc(msg) : '';
    });
    [['name', '#pmt-f-name'], ['cmd', '#pmt-f-cmd'], ['desc', '#pmt-f-desc'], ['prompt', '#pmt-f-prompt']].forEach(([k, sel]) => {
      const el = pe.root.querySelector(sel);
      if (!el) return;
      if (e[k]) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
    });
    const h = pe.root.querySelector('[data-hint="cmd"]');
    if (h) { h.innerHTML = cmdHint(); h.hidden = !!e.cmd; }
  }
  function changed(opts) {
    opts = opts || {};
    if (opts.field && pe.errors.server) delete pe.errors.server[opts.field];
    if (opts.field) delete pe.errors._;
    showErrors();
    refreshHead();
    refreshPreview();
    remember();
  }
  function syncEditor() {
    const ta = pe.root && pe.root.querySelector('.pmt-ta');
    const hlEl = pe.root && pe.root.querySelector('.pmt-hl');
    if (!ta || !hlEl) return;
    hlEl.innerHTML = hlHtml(ta.value);
    ta.style.height = 'auto';
    ta.style.height = Math.max(ta.scrollHeight, 280) + 'px';
    hlEl.scrollTop = ta.scrollTop;
  }
  function refreshForm() {
    const main = pe.root && pe.root.querySelector('.lib-edit-main');
    if (!main) return;
    main._libHtml = null;
    lib().setHtml(main, formHtml(visibleErrors()));
    syncEditor();
  }

  async function save(then) {
    if (!pe.d || pe.saving) return false;
    pe.tried = true;
    pe.errors = {};
    const e = validate(pe.d);
    if (Object.keys(e).length) {
      showErrors();
      refreshHead();
      const first = ['name', 'cmd', 'desc', 'prompt'].find((k) => e[k]);
      const el = first && pe.root.querySelector('#pmt-f-' + first);
      if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.focus({ preventScroll: true }); }
      remember();
      return false;
    }
    const body = bodyOf(pe.d);
    pe.saving = true;
    refreshHead();
    try {
      if (pe.isNew) {
        const rec = await M.createPrompt(body);
        lib().drafts.delete('pmt:new');
        pe.d = null;
        MH.toast('已创建 ' + rec.cmd, { icon: 'check-circle' });
        MH.go('#/prompts/' + rec.id, { replace: true });
        return true;
      }
      await M.updatePrompt(pe.id, body);
      lib().drafts.delete(keyOf());
      const rec = M.prompt(pe.id);
      pe.d = rec ? fromRec(rec) : pe.d;
      pe.saved = JSON.parse(JSON.stringify(pe.d));
      pe.tried = false;
      pe.touchedCmd = false;
      pe.saving = false;
      refreshForm();
      refreshHead();
      refreshPreview();
      MH.tabs.render();
      if (rec) document.title = rec.name + ' · 彗心';
      if (!then) MH.toast('已保存', { icon: 'check-circle' });
      return true;
    } catch (err) {
      pe.saving = false;
      const f = errField(err.message);
      if (f) pe.errors.server = { [f]: err.message }; else pe.errors._ = errMsg(err);
      showErrors();
      refreshHead();
      remember();
      return false;
    } finally {
      if (pe.d) pe.saving = false;
    }
  }
  function discard() {
    const rec = M.prompt(pe.id);
    if (!rec) return;
    lib().drafts.delete(keyOf());
    pe.d = fromRec(rec);
    pe.saved = JSON.parse(JSON.stringify(pe.d));
    pe.tried = false;
    pe.touchedCmd = false;
    pe.errors = {};
    refreshForm();
    refreshHead();
    refreshPreview();
  }

  /* ---------- 编辑页操作 ---------- */
  A['pmt-save'] = () => save();
  A['pmt-discard'] = () => discard();
  A['pmt-cancel'] = function () {
    lib().drafts.delete('pmt:new');
    pe.d = null;
    const c = MH.tabs.current();
    if (c && c.back.length) MH.tabs.back(); else MH.go('#/prompts', { replace: true });
  };
  A['pmt-use-current'] = async function () {
    if (isDirty()) { const ok = await save(true); if (!ok) return; }
    usePrompt(pe.id);
  };
  A['pmt-more'] = function (el) {
    const id = pe.id;
    MH.menu.open(el, {
      items: [
        { id: 'dup', title: '复制', icon: MH.icon('copy'), desc: '生成一份副本并打开' },
        { type: 'sep' },
        { id: 'del', title: '删除', icon: MH.icon('trash'), danger: true }
      ],
      align: 'end', width: 220, label: '提示词操作',
      onSelect: (it) => {
        if (it.id === 'dup') duplicate(id, { open: true });
        else if (it.id === 'del') remove(id, () => MH.go('#/prompts', { replace: true }));
      }
    });
  };
  function openAgentMenu(el, reopen) {
    const d = pe.d;
    MH.menu.open(el, {
      items: lib().agentItems(d.agent, { none: { title: '不指定', desc: '沿用输入框里当前选好的智能体' } }), width: 320, label: '偏好的智能体', reopen,
      onSelect: (it) => {
        const v = it.id || null;
        if (v === d.agent) return;
        d.agent = v;
        d.model = null;
        if (v) M.loadModels(v);
        part('agent', agentPickHtml());
        part('model', modelPickHtml());
        changed();
      }
    });
  }
  A['pmt-agent'] = (el) => openAgentMenu(el);
  function openModelMenu(el, reopen) {
    const d = pe.d;
    if (!d.agent) return;
    M.loadModels(d.agent);
    MH.menu.open(el, {
      items: lib().modelItems(d.agent, d.model), width: 340, label: '偏好的模型', reopen, search: ((lib().catalog(d.agent) || {}).models || []).length > 8, placeholder: '搜索模型',
      onSelect: (it) => { d.model = it.id || null; part('model', modelPickHtml()); changed(); }
    });
  }
  A['pmt-model'] = (el) => openModelMenu(el);
  A['pmt-insert-var'] = function (el) {
    const items = [
      { id: '{selection}', title: '{selection}', desc: '要处理的代码或文字' },
      { id: '{file}', title: '{file}', desc: '文件路径' },
      { id: '{goal}', title: '{goal}', desc: '这次要达成的目标' },
      { id: '{context}', title: '{context}', desc: '补充背景或约束' },
      { type: 'sep' },
      { id: '__custom', title: '自定义变量…', desc: '插入 {变量名}，再改成自己的名字', icon: MH.icon('pencil') }
    ];
    MH.menu.open(el, { items, width: 260, align: 'end', label: '插入变量', onSelect: (it) => insertVar(it.id === '__custom' ? '{变量名}' : it.id, it.id === '__custom') });
  };
  function insertVar(token, selectInner) {
    const ta = pe.root.querySelector('.pmt-ta');
    if (!ta) return;
    const had = document.activeElement === ta || pe.lastSel;
    let s = ta.selectionStart, e = ta.selectionEnd;
    if (!had) { s = e = ta.value.length; }
    else if (pe.lastSel && document.activeElement !== ta) { s = pe.lastSel[0]; e = pe.lastSel[1]; }
    ta.value = ta.value.slice(0, s) + token + ta.value.slice(e);
    ta.focus();
    if (selectInner) ta.setSelectionRange(s + 1, s + token.length - 1); else ta.setSelectionRange(s + token.length, s + token.length);
    pe.d.prompt = ta.value;
    syncEditor();
    lib().setHtml(pe.root.querySelector('#pmt-vars'), varsHtml());
    changed({ field: 'prompt' });
  }
  A['pmt-var-jump'] = function (el) {
    const v = el.dataset.var;
    const ta = pe.root.querySelector('.pmt-ta');
    if (!ta || !v) return;
    const text = ta.value;
    const all = [];
    let i = -1;
    while ((i = text.indexOf(v, i + 1)) !== -1) all.push(i);
    if (!all.length) return;
    const n = (pe.jump[v] = ((pe.jump[v] == null ? -1 : pe.jump[v]) + 1) % all.length);
    ta.focus();
    ta.setSelectionRange(all[n], all[n] + v.length);
    // 让选中处滚进视野
    const lines = text.slice(0, all[n]).split('\n').length;
    const lh = parseFloat(getComputedStyle(ta).lineHeight) || 22;
    const sc = pe.root.querySelector('.page-scroll');
    const r = ta.getBoundingClientRect();
    const y = r.top + lines * lh;
    if (sc && (y < 120 || y > window.innerHeight - 60)) sc.scrollBy({ top: y - window.innerHeight / 2, behavior: 'smooth' });
  };

  function onInput(e) {
    const t = e.target, f = t.dataset && t.dataset.f;
    if (!f) return;
    if (pl.root && f === 'q') {
      pl.q = t.value;
      refreshList();
      return;
    }
    if (!pe.d) return;
    const d = pe.d;
    if (f === 'name') { d.name = t.value; changed({ field: 'name' }); }
    else if (f === 'cmd') {
      if (/^\/+/.test(t.value)) { const pos = t.selectionStart; const n = t.value.length; t.value = t.value.replace(/^\/+/, ''); const cut = n - t.value.length; t.setSelectionRange(Math.max(0, pos - cut), Math.max(0, pos - cut)); }
      d.cmd = t.value;
      pe.touchedCmd = true;
      changed({ field: 'cmd' });
    } else if (f === 'desc') { d.desc = t.value; changed({ field: 'desc' }); }
    else if (f === 'prompt') {
      d.prompt = t.value;
      syncEditor();
      lib().setHtml(pe.root.querySelector('#pmt-vars'), varsHtml());
      changed({ field: 'prompt' });
    }
  }
  function onKey(e) {
    const t = e.target;
    if (pl.root && t.dataset && t.dataset.f === 'q' && e.key === 'Escape' && t.value) { e.preventDefault(); A['pmt-clear-q'](); return; }
    if (pe.root && e.key === 'Enter' && !e.isComposing && t.dataset && t.dataset.f) {
      const next = t.dataset.f === 'name' ? '#pmt-f-cmd' : t.dataset.f === 'cmd' ? '#pmt-f-desc' : t.dataset.f === 'desc' ? '#pmt-f-prompt' : null;
      if (next) { const el = pe.root.querySelector(next); if (el) { e.preventDefault(); el.focus(); } }
    }
  }
  function onSel(e) {
    if (e.target && e.target.classList && e.target.classList.contains('pmt-ta')) pe.lastSel = [e.target.selectionStart, e.target.selectionEnd];
  }
  function onScroll(e) {
    if (e.target && e.target.classList && e.target.classList.contains('pmt-ta')) {
      const h = pe.root && pe.root.querySelector('.pmt-hl');
      if (h) h.scrollTop = e.target.scrollTop;
    }
  }
  function onSaveKey(e) {
    if (!pe.root || document.querySelector('.modal') || (MH.menu && MH.menu.isOpen && MH.menu.isOpen()) || (MH.palette && MH.palette.isOpen && MH.palette.isOpen())) return;
    if ((MH.isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      if (pe.isNew || isDirty()) save();
      return;
    }
    if (e.key === 'Escape' && !e.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (isDirty() && typeof MH.confirm === 'function') {
        MH.confirm({
          title: '返回提示词库？',
          desc: '你有尚未保存的修改。返回列表会暂存当前草稿，下次进入可继续编辑。',
          ok: '返回列表',
          onOk: () => MH.go('#/prompts')
        });
      } else {
        MH.go('#/prompts');
      }
    }
  }

  function agentsChanged() {
    if (!pe.d) return;
    part('agent', agentPickHtml());
    lib().reopenMenu(pe.root, 'pmt-agent', openAgentMenu);
  }

  /* ================= 视图 ================= */
  let mounted = null;
  function rerender() {
    if (!mounted) return;
    const m = mounted;
    view.unmount();
    m.host.innerHTML = view.render(m.params);
    view.mount(m.host, m.params);
  }
  const view = {
    title(params) {
      if (!params || !params.id) return '提示词';
      if (params.id === 'new') return '新建提示词';
      const p = M.prompt(params.id);
      return p ? p.name : '提示词';
    },
    render(params) { return params && params.id ? renderEditor(params) : renderList(); },
    mount(host, params) {
      mounted = { host, params: Object.assign({}, params) };
      const root = host.querySelector('.lib-root');
      root.addEventListener('input', onInput);
      root.addEventListener('keydown', onKey);
      if (params && params.id) {
        pe.root = root;
        pl.root = null;
        if (pe.d) {
          root.addEventListener('select', onSel, true);
          root.addEventListener('keyup', onSel, true);
          root.addEventListener('mouseup', onSel, true);
          root.addEventListener('scroll', onScroll, true);
          document.addEventListener('keydown', onSaveKey);
          pe.unSticky = lib().stickyHead(root);
          syncEditor();
          if (pe.d.agent) M.loadModels(pe.d.agent);
          if (pe.isNew && !pe.d.name) setTimeout(() => { const n = root.querySelector('#pmt-f-name'); if (n && document.activeElement === document.body) n.focus({ preventScroll: true }); }, 60);
        }
        pe.lastSel = null;
        pe.offs = [
          MH.on('prompts', () => {
            if (pe.saving) return;
            if (!pe.d) { if (!pe.isNew && M.prompt(pe.id)) rerender(); return; }
            if (!pe.isNew && !M.prompt(pe.id)) { if (pe.deleting !== pe.id) rerender(); return; }
            if (!pe.isNew && !isDirty()) {
              const fresh = fromRec(M.prompt(pe.id));
              if (!same(bodyOf(fresh), bodyOf(pe.saved))) { pe.d = fresh; pe.saved = JSON.parse(JSON.stringify(fresh)); refreshForm(); }
            }
            showErrors();
            refreshHead();
            refreshPreview();
          }),
          MH.on('models', (engine) => {
            if (!pe.d || engine !== pe.d.agent) return;
            part('model', modelPickHtml());
            refreshPreview();
            lib().reopenMenu(pe.root, 'pmt-model', openModelMenu);
          }),
          MH.on('connections', agentsChanged),
          MH.on('harnesses', agentsChanged),
          MH.on('settings', () => { if (pe.d) refreshPreview(); })
        ];
        // 字体载入后行高可能变化，重新量一次正文高度
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (pe.root === root) syncEditor(); });
      } else {
        pl.root = root;
        pe.root = null;
        pl.offs = ['prompts', 'connections', 'harnesses'].map((ev) => MH.on(ev, () => refreshList()));
      }
    },
    unmount() {
      if (pe.root) {
        remember();
        document.removeEventListener('keydown', onSaveKey);
        if (pe.unSticky) pe.unSticky();
        pe.unSticky = null;
      }
      pe.offs.forEach((f) => f());
      pl.offs.forEach((f) => f());
      pe.offs = [];
      pl.offs = [];
      pe.root = null;
      pe.d = null;
      pl.root = null;
      mounted = null;
    },
    update() {}
  };
  MH.views.prompts = view;
})();
