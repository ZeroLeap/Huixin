/* Session-owned workbench documents. Each mounted view owns its requests and timers. */
(function () {
  'use strict';
  const MH = window.MH, M = MH.model, api = MH.api, esc = MH.esc;
  const url = sid => '/api/sessions/' + encodeURIComponent(sid);
  const panels = new Map(), drafts = new Map(), sshBindings = new Map();
  let current;
  const meta = {
    new: ['新标签页', 'plus'], pages: ['文档', 'file-text'], page: ['页面', 'file-text'],
    terminals: ['终端', 'terminal'], term: ['终端', 'terminal'], side: ['侧边聊天', 'message'],
    'ssh-terminal': ['SSH 终端', 'terminal'], 'ssh-files': ['远程文件', 'folder'],
  };
  const canvasTemplates = [
    { id: 'todo', title: '待办事项清单', icon: 'plan', desc: '可勾选任务清单', content: '- [ ] ' },
    { id: 'project', title: '项目跟踪表', icon: 'layers', desc: '里程碑与责任矩阵', content: '| 事项 | 负责人 | 进度 | 截止日期 |\n| --- | --- | --- | --- |\n|  |  |  |  |' },
    { id: 'weekly', title: '周报', icon: 'calendar', desc: '进展、计划与协助', content: '## 本周进展\n\n\n## 下周计划\n\n\n## 需要协助\n' },
    { id: 'feedback', title: '反馈跟踪表', icon: 'message', desc: '问题收集与跟进记录', content: '| 反馈 | 提交人 | 处理状态 | 跟进记录 |\n| --- | --- | --- | --- |\n|  |  |  |  |' },
  ];
  const templateMeta = {
    blank: { icon: 'file-plus', desc: '从空白画布自由起草' },
    todo: { icon: 'plan', desc: '可勾选任务清单' },
    project: { icon: 'layers', desc: '里程碑与负责人表格' },
    weekly: { icon: 'calendar', desc: '本周进展与下周计划' },
    feedback: { icon: 'message', desc: '问题状态与跟进记录' },
  };
  function reducedMotion() {
    const mode = document.documentElement.dataset.motion;
    if (mode === 'reduced') return true;
    if (mode === 'full') return false;
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }
  function fadeRemove(el) {
    if (!el || !el.isConnected) return;
    if (reducedMotion()) { el.remove(); return; }
    el.classList.add('is-leaving');
    let done = false;
    const finish = () => { if (done) return; done = true; el.remove(); };
    el.addEventListener('transitionend', finish, { once: true });
    setTimeout(finish, 260);
  }
  function valid(doc) {
    return /^w:(new|pages|terminals|ssh-terminal|ssh-files|(?:page|term|side):[a-zA-Z0-9_-]{1,160})$/.test(doc);
  }
  function label(sid, doc) {
    const [name, icon] = meta[doc.split(':')[1]] || meta.new;
    return {label: panels.get(sid + '/' + doc) || name, icon};
  }
  function open(sid, doc) { MH.panel.open(sid, 'workspace', {workspaceDoc:doc}); }
  function unmount() {
    if (!current) return;
    const scope = current;
    current = null;
    clearTimeout(scope.timer);
    scope.controller.abort();
    scope.dispose?.();
  }
  function refresh() {
    if (!current) return;
    const {host, session, doc} = current;
    unmount();
    mount(host, session, doc);
  }
  const button = (action, text, data = '', extraCls = '') =>
    '<button type="button" class="btn btn-secondary btn-sm' + (extraCls ? ' ' + extraCls : '') + '" data-pw="' + action + '" ' + data + '>' + esc(text) + '</button>';
  const launchCard = (action, title, desc, icon, tone, idx) =>
    '<button type="button" class="pw-card" data-pw="' + action + '" data-tone="' + tone + '" style="--i:' + idx + '">' +
    '<span class="pw-card-ic">' + MH.icon(icon) + '</span>' +
    '<span class="pw-card-body"><strong>' + esc(title) + '</strong><span class="pw-card-desc">' + esc(desc) + '</span></span>' +
    MH.icon('arrow-up-right', 'pw-card-go') + '</button>';
  function statusState(text, failed) {
    if (failed) return 'error';
    if (!text) return '';
    if (/已保存|已发送/.test(text)) return 'ok';
    if (/尚未保存|核对|合并/.test(text)) return 'dirty';
    if (/正在|恢复|加载|退出/.test(text)) return 'busy';
    return 'info';
  }
  function status(scope, text, failed) {
    if (scope !== current) return;
    const el = scope.host.querySelector('.pw-status');
    if (!el) return;
    const next = text || '';
    const state = statusState(next, failed);
    el.textContent = next;
    el.classList.toggle('has-error', Boolean(failed));
    if (state) el.dataset.state = state;
    else delete el.dataset.state;
    if (state === 'ok' && !reducedMotion()) {
      el.classList.remove('is-pulse');
      void el.offsetWidth;
      el.classList.add('is-pulse');
    }
  }
  function show(scope, html, viewClass = '') {
    if (scope !== current) return false;
    const cls = 'pw-view' + (viewClass ? ' ' + viewClass : '');
    scope.host.innerHTML = '<section class="' + cls + '">' + html + '<div class="pw-status" role="status" aria-live="polite"></div></section>';
    return true;
  }
  function skeletonHtml(lines = 3) {
    return '<div class="pw-skel" aria-busy="true" aria-label="正在加载">' +
      Array.from({ length: lines }, (_, i) => '<span class="skeleton pw-skel-row" style="--w:' + [78, 56, 68, 44][i % 4] + '%"></span>').join('') +
      '</div>';
  }
  const options = scope => ({signal:scope.controller.signal});
  const get = (scope, path) => api.get(path, options(scope));
  function repeat(scope, fn, delay) {
    if (scope !== current) return;
    scope.timer = setTimeout(() => run(scope, fn), delay);
  }
  async function run(scope, fn) {
    try { await fn(); }
    catch (err) { status(scope, err.message || '操作失败', true); }
  }
  function send(session, text, attachments = []) {
    if (M.noModelCalls) throw new Error('当前实例未启用模型调用');
    const engine = M.sessionEngine?.(session) || session.engine;
    return M.send(session.id, {text, engine, attachments, keepDraft:true});
  }
  function looksLikeUrl(value) {
    return /^https?:\/\//i.test(value) || /^(localhost|127\.0\.0\.1)(:\d+)?(?:\/|$)/i.test(value)
      || /^(?:[A-Za-z0-9-]+\.)+(?:com|io|org|net|dev|cn|app|edu|gov)(?::\d+)?(?:\/|$)/i.test(value);
  }
  function splitFilePath(file) {
    const clean = String(file || '').replace(/\\/g, '/');
    const idx = clean.lastIndexOf('/');
    return idx >= 0 ? { dir: clean.slice(0, idx + 1), name: clean.slice(idx + 1) } : { dir: '', name: clean };
  }
  // Search the same guarded directory pages as the project tree. Cache only
  // during this launcher visit; explicit open still verifies current bytes.
  function fileSearch(scope) {
    const host = scope.host, input = host.querySelector('[data-pw-search] input');
    const searchBox = host.querySelector('.pw-search');
    const list = host.querySelector('.pw-results'), cache = new Map();
    const urlHintWrap = host.querySelector('.pw-url-hint-wrap');
    const urlHintBtn = host.querySelector('[data-pw="open-url"]');
    const urlHintVal = host.querySelector('.pw-url-hint-val');
    let controller, timer, hideTimer = 0, results = [], cursor = -1;
    function syncUrlHint(value) {
      if (!urlHintWrap || !urlHintBtn || !urlHintVal) return;
      const isUrl = Boolean(value && looksLikeUrl(value));
      urlHintWrap.classList.toggle('is-open', isUrl);
      urlHintWrap.setAttribute('aria-hidden', String(!isUrl));
      urlHintBtn.tabIndex = isUrl ? 0 : -1;
      if (isUrl) {
        urlHintBtn.dataset.url = value;
        urlHintVal.textContent = value;
      }
    }
    function clear(immediate) {
      clearTimeout(timer); clearTimeout(hideTimer); hideTimer = 0; controller?.abort(); results = []; cursor = -1;
      list.classList.remove('has-results');
      input.setAttribute('aria-expanded','false');
      input.removeAttribute('aria-activedescendant');
      const reduced = immediate === true || !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
      if (!reduced && list.childElementCount > 0) {
        list.classList.add('is-leaving');
        hideTimer = setTimeout(() => {
          hideTimer = 0;
          list.classList.remove('is-leaving');
          list.replaceChildren();
        }, 165);
      } else {
        list.classList.remove('is-leaving');
        list.replaceChildren();
      }
    }
    scope.dispose = () => clear(true);
    function paint() {
      clearTimeout(hideTimer); hideTimer = 0;
      list.classList.remove('is-leaving');
      list.innerHTML = results.map((file, i) => {
        const sp = splitFilePath(file);
        const ic = typeof MH.fileBadge === 'function' ? MH.fileBadge(file, 'pw-res-ic') : MH.icon('file-text', 'pw-res-ic');
        return '<button type="button" role="option" id="pw-file-' + i + '" aria-selected="' + (i === cursor) + '" data-pw="search-file" data-file="' + esc(file) + '">' +
          ic +
          '<span class="pw-res-path">' + (sp.dir ? '<span class="pw-res-dir">' + esc(sp.dir) + '</span>' : '') + '<span class="pw-res-name">' + esc(sp.name) + '</span></span>' +
          '<span class="pw-res-kbd" aria-hidden="true">↵</span></button>';
      }).join('');
      const has = !!results.length;
      list.classList.toggle('has-results', has);
      input.setAttribute('aria-expanded', String(has));
      if (cursor < 0) input.removeAttribute('aria-activedescendant');
      else input.setAttribute('aria-activedescendant','pw-file-' + cursor);
    }
    async function scan(value, signal) {
      const needle = value.toLocaleLowerCase().replace(/\\/g,'/');
      const todo = [{dir:'',offset:0}], seen = new Set();
      let pages = 0, visited = 0;
      const started = performance.now();
      while (todo.length && pages < 32 && visited < 2200 && performance.now() - started < 1400 && results.length < 10) {
        const {dir,offset,revision} = todo.shift(), key = dir + '\0' + offset;
        if (seen.has(key)) continue;
        seen.add(key);
        let data = cache.get(key);
        if (!data) {
          const query = api.qs({path:dir,offset,revision,limit:100});
          data = await api.get(url(scope.sid) + '/project-tree' + query,{signal});
          if (signal.aborted || current !== scope) return;
          if (!Array.isArray(data?.entries)) throw Error('项目文件列表格式无效');
          if (cache.size < 64) cache.set(key,data);
        }
        pages++;
        const beforeLen = results.length;
        for (const entry of data.entries) {
          visited++;
          if (entry.kind === 'directory') {
            if (!/^(node_modules|dist|build|vendor|coverage|target|\.venv|__pycache__)$/i.test(entry.name)) todo.push({dir:entry.path,offset:0});
          } else if (entry.kind === 'file' && entry.path.toLocaleLowerCase().includes(needle) && results.length < 10) results.push(entry.path);
        }
        if (data.hasMore && data.nextOffset > offset) todo.push({dir,offset:data.nextOffset,revision:data.revision});
        if (results.length !== beforeLen) paint();
      }
      if (signal.aborted || current !== scope) return;
      const partial = todo.length > 0 || results.length >= 10;
      status(scope,partial ? '已显示限定搜索范围内的结果，可输入更完整的路径' : results.length ? '' : '项目内未找到匹配文件');
    }
    input.oninput = () => {
      clear(); status(scope,'');
      const value = input.value.trim();
      searchBox?.classList.toggle('has-value', Boolean(value));
      syncUrlHint(value);
      if (!value || looksLikeUrl(value)) return;
      controller = new AbortController();
      const {signal} = controller;
      timer = setTimeout(() => scan(value,signal).catch(err => {
        if (!signal.aborted) status(scope,err.message,true);
      }),220);
    };
    input.onkeydown = e => {
      if (e.isComposing) return;
      if (e.key === 'Escape') { clear(); syncUrlHint(''); return; }
      if (!results.length || !['ArrowDown','ArrowUp'].includes(e.key)) return;
      e.preventDefault();
      cursor = e.key === 'ArrowDown' ? (cursor+1) % results.length : (cursor <= 0 ? results.length-1 : cursor-1);
      paint(); list.children[cursor]?.scrollIntoView({block:'nearest'});
    };
    return () => results[cursor] || null;
  }
  function knownPagesFor(sid) {
    const prefix = sid + '/w:page:';
    const items = [];
    for (const [key, title] of panels.entries()) {
      if (key.startsWith(prefix)) items.push({ doc: key.slice(sid.length + 1), title });
    }
    return items.slice(-6).reverse();
  }
  function startView(scope) {
    const actions = [
      ['side-new', '侧边聊天', '并行开小窗提问，不打断主线', 'message', 'blue'],
      ['changes', '变更', '逐文件审阅 Diff 与快照撤销', 'git-diff', 'green'],
      ['terminals', '终端', '本地与 SSH 会话，一键发报错', 'terminal', 'amber'],
      ['pages', '新建页面', '协同文档画布与结构化模板', 'file-text', 'violet'],
    ];
    const quickLinks = [
      ['browser', '浏览器', 'globe'],
      ['tree', '项目文件', 'folder'],
      ['files', '产物', 'layers'],
      ['preview', '预览', 'eye'],
      ['plan', '计划与队列', 'list'],
      ['agents', '子智能体', 'users'],
    ];
    const recentPages = knownPagesFor(scope.sid);
    show(scope,
      '<div class="pw-launch">' +
        '<header class="pw-launch-head">' +
          '<h2>新标签页</h2>' +
          '<p class="pw-launch-sub">检索工作区文件、直达本地预览网址，或开启并行协作工具</p>' +
        '</header>' +
        '<form class="pw-omni" data-pw-search>' +
          '<label class="pw-search">' +
            '<span class="pw-search-ic">' + MH.icon('search') + '</span>' +
            '<input role="combobox" aria-controls="pw-file-results" aria-expanded="false" aria-autocomplete="list" aria-label="搜索项目文件或输入网址" placeholder="搜索项目文件或输入网址…" autocomplete="off" spellcheck="false">' +
            '<button class="icon-btn icon-btn-sm pw-search-go" aria-label="打开">' + MH.icon('arrow-right') + '</button>' +
          '</label>' +
          '<div class="pw-url-hint-wrap" aria-hidden="true"><div class="pw-url-hint-inner">' +
            '<button type="button" class="pw-url-hint" data-pw="open-url" tabindex="-1">' +
              MH.icon('globe', 'ic-sm') +
              '<span class="pw-url-hint-text">在内置浏览器中打开 <strong class="pw-url-hint-val"></strong></span>' +
              '<span class="pw-res-kbd">↵</span>' +
            '</button>' +
          '</div></div>' +
          '<div class="pw-results" role="listbox" id="pw-file-results" aria-label="匹配的项目文件"></div>' +
        '</form>' +
        '<div class="pw-section">' +
          '<div class="pw-section-label">启动工具</div>' +
          '<div class="pw-cards">' + actions.map((args, idx) => launchCard(args[0], args[1], args[2], args[3], args[4], idx)).join('') + '</div>' +
        '</div>' +
        (recentPages.length
          ? '<div class="pw-section pw-recent-sec">' +
              '<div class="pw-section-label">最近页面</div>' +
              '<div class="pw-recent">' + recentPages.map(p =>
                '<button type="button" class="pw-recent-chip" data-pw="open-doc" data-doc="' + esc(p.doc) + '">' +
                  MH.icon('file-text', 'ic-xs') + '<span>' + esc(p.title) + '</span>' +
                '</button>'
              ).join('') + '</div>' +
            '</div>'
          : '') +
        '<div class="pw-section pw-links-sec">' +
          '<div class="pw-section-label">其他工作区</div>' +
          '<nav class="pw-links" aria-label="其他工作区">' +
            quickLinks.map(([key, title, ic]) =>
              '<button type="button" class="btn btn-secondary btn-sm pw-link-pill" data-pw="builtin" data-tab="' + key + '">' +
                MH.icon(ic, 'ic-xs') + '<span>' + esc(title) + '</span>' +
              '</button>'
            ).join('') +
          '</nav>' +
        '</div>' +
      '</div>',
      'is-launch'
    );
    const selection = fileSearch(scope);
    scope.host.querySelector('form').onsubmit = e => {
      e.preventDefault();
      const file = selection(), value = file || e.currentTarget.querySelector('input').value.trim();
      if (!value) return;
      if (!file && looksLikeUrl(value)) {
        MH.panel.open(scope.sid, 'browser', {url:value});
      } else {
        MH.panel.openFile({ownerSessionId:scope.sid, project:scope.session.project, path:value, resolve:file ? null : 'basename'}, {panelSessionId:scope.sid});
      }
    };
  }
  async function pageList(s) {
    show(s, '<div class="pw-hub"><header class="pw-hub-head"><h2>页面</h2><p class="pw-hub-sub">正在读取对话中的文档与模板…</p></header>' + skeletonHtml(3) + '</div>', 'is-pages');
    const data = await get(s, s.base + '/pages');
    if (s !== current) return;
    const tplHtml = data.templates.map((t, idx) => {
      const m = templateMeta[t.id] || { icon: 'file-text', desc: '结构化协同文档' };
      return '<button type="button" class="pw-tpl-chip" data-pw="create-page" data-template="' + esc(t.id) + '" style="--i:' + idx + '">' +
        '<span class="pw-tpl-ic">' + MH.icon(m.icon, 'ic-sm') + '</span>' +
        '<span class="pw-tpl-main"><strong>' + esc(t.title) + '</strong><span>' + esc(m.desc) + '</span></span>' +
      '</button>';
    }).join('');
    const listHtml = data.pages.length
      ? '<div class="pw-section">' +
          '<div class="pw-section-head"><h3>对话中的页面</h3><span class="pw-count tnum">' + data.pages.length + '</span></div>' +
          '<div class="pw-list">' + data.pages.map(p => {
            panels.set(s.sid + '/w:page:' + p.id, p.title);
            const ago = p.updatedAt && MH.ago ? MH.ago(p.updatedAt) : '';
            const rev = Number.isFinite(p.revision) ? 'v' + p.revision : '';
            const metaText = [rev, ago].filter(Boolean).join(' · ');
            return '<button type="button" class="pw-list-row" data-pw="open-doc" data-doc="w:page:' + esc(p.id) + '">' +
              '<span class="pw-list-ic">' + MH.icon('file-text', 'ic-sm') + '</span>' +
              '<span class="pw-list-title">' + esc(p.title) + '</span>' +
              (metaText ? '<span class="pw-list-meta tnum">' + esc(metaText) + '</span>' : '') +
              MH.icon('chevron-right', 'pw-list-go') +
            '</button>';
          }).join('') + '</div>' +
        '</div>'
      : '<div class="pw-empty-card">' +
          '<span class="pw-empty-ic">' + MH.icon('file-text') + '</span>' +
          '<strong>还没有协同页面</strong>' +
          '<p>点上方任一模板即可创建，内容会随当前对话安全存档。</p>' +
        '</div>';
    show(s,
      '<div class="pw-hub">' +
        '<header class="pw-hub-head">' +
          '<h2>新建页面</h2>' +
          '<p class="pw-hub-sub">选择模板快速起草文档、清单或跟踪表，随时保存并与对话同步</p>' +
        '</header>' +
        '<div class="pw-chips">' + tplHtml + '</div>' +
        listHtml +
      '</div>',
      'is-pages'
    );
  }
  async function editor(s) {
    show(s, '<div class="pw-editor is-loading">' + skeletonHtml(4) + '</div>', 'is-editor');
    const server = await get(s, s.base + '/pages/' + s.id);
    if (current !== s) return;
    const local = drafts.get(s.key);
    const entry = local?.dirty ? local : {title:server.title, content:server.content, revision:server.revision, dirty:false};
    drafts.set(s.key, entry);
    panels.set(s.key, server.title);
    const initiallyBlank = !String(entry.content || '').trim();
    const fmtBtn = (prefix, text, icon) =>
      '<button type="button" class="btn btn-ghost btn-xs pw-fmt-btn" data-pw="format" data-prefix="' + esc(prefix) + '">' +
        MH.icon(icon, 'ic-xs') + '<span>' + esc(text) + '</span>' +
      '</button>';
    const tplChips = canvasTemplates.map(t =>
      '<button type="button" class="pw-doc-tpl-chip" data-pw="apply-template" data-template="' + esc(t.id) + '">' +
        MH.icon(t.icon, 'ic-xs') + '<span>' + esc(t.title) + '</span>' +
      '</button>'
    ).join('');
    show(s,
      '<div class="pw-editor">' +
        '<div class="pw-tools pw-ed-tools">' +
          '<button type="button" class="icon-btn icon-btn-xs pw-back-btn" data-pw="pages" aria-label="返回页面列表" title="全部页面">' + MH.icon('chevron-left', 'ic-sm') + '</button>' +
          '<span class="pw-tools-sep" aria-hidden="true"></span>' +
          '<div class="pw-fmt-group" role="toolbar" aria-label="格式工具">' +
            fmtBtn('## ', '标题', 'hash') +
            fmtBtn('- [ ] ', '待办', 'plan') +
            fmtBtn('- ', '列表', 'list') +
            fmtBtn('> ', '引用', 'quote') +
          '</div>' +
          '<button type="button" class="btn btn-ghost btn-xs pw-tpl-toggle" data-pw="toggle-templates" aria-expanded="' + initiallyBlank + '" title="插入常用文档模板">' +
            MH.icon('sparkles', 'ic-xs') + '<span>模板</span>' +
          '</button>' +
          '<span class="pw-ed-spacer"></span>' +
          '<span class="pw-ed-count tnum" aria-label="字数统计"></span>' +
          '<button type="button" class="btn btn-ghost btn-xs pw-del-btn" data-pw="delete-page" aria-label="删除页面" title="删除此页面">' +
            MH.icon('trash', 'ic-xs') + '<span>删除页面</span>' +
          '</button>' +
          '<button type="button" class="btn btn-primary btn-sm pw-save-btn" data-pw="save" title="保存页面 (Ctrl+S)">' +
            MH.icon('check', 'ic-xs') + '<span>保存</span>' +
          '</button>' +
        '</div>' +
        '<div class="pw-canvas-sheet">' +
          '<input class="pw-title" aria-label="页面标题" placeholder="无标题页面" maxlength="160">' +
          '<div class="pw-doc-tpl-wrap' + (initiallyBlank ? ' is-open' : '') + '">' +
            '<div class="pw-doc-tpl-inner">' +
              '<div class="pw-doc-tpl-row" role="group" aria-label="快速套用模板">' +
                '<span class="pw-doc-tpl-label">快速套用</span>' + tplChips +
              '</div>' +
            '</div>' +
          '</div>' +
          '<textarea class="pw-paper" aria-label="页面正文" placeholder="开始书写，或点上方模板快速填充结构化内容…" spellcheck="false"></textarea>' +
        '</div>' +
      '</div>',
      'is-editor'
    );
    const title = s.host.querySelector('.pw-title'), area = s.host.querySelector('.pw-paper');
    const countEl = s.host.querySelector('.pw-ed-count');
    const tplWrap = s.host.querySelector('.pw-doc-tpl-wrap');
    const tplToggle = s.host.querySelector('[data-pw="toggle-templates"]');
    title.value = entry.title; area.value = entry.content;
    const syncCount = () => {
      if (!countEl) return;
      const len = area.value.replace(/\s+/g, '').length;
      countEl.textContent = len + ' 字';
    };
    syncCount();
    const track = () => {
      entry.title = title.value;
      entry.content = area.value;
      entry.dirty = true;
      syncCount();
      status(s, '尚未保存');
      if (area.value.trim().length > 0 && tplWrap?.classList.contains('is-open') && !tplWrap.dataset.pinned) {
        tplWrap.classList.remove('is-open');
        tplToggle?.setAttribute('aria-expanded', 'false');
      }
    };
    area.oninput = title.oninput = track;
    area.onkeydown = e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); s.host.querySelector('[data-pw=save]').click(); } };
    title.onkeydown = e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); s.host.querySelector('[data-pw=save]').click(); }
      else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); area.focus(); }
    };
    s.toggleTemplates = () => {
      if (!tplWrap) return;
      const next = !tplWrap.classList.contains('is-open');
      tplWrap.classList.toggle('is-open', next);
      tplWrap.dataset.pinned = next ? '1' : '';
      tplToggle?.setAttribute('aria-expanded', String(next));
    };
    s.applyTemplate = tplId => {
      const tpl = canvasTemplates.find(t => t.id === tplId);
      if (!tpl) return;
      const hasBody = Boolean(area.value.trim());
      area.value = hasBody ? (area.value.replace(/\s+$/, '') + '\n\n' + tpl.content) : tpl.content;
      if (!title.value.trim() || title.value.trim() === '新建页面') title.value = tpl.title;
      if (tplWrap) { tplWrap.classList.remove('is-open'); tplWrap.dataset.pinned = ''; }
      tplToggle?.setAttribute('aria-expanded', 'false');
      track();
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    };
    s.save = async () => {
      status(s, '正在保存…');
      const saved = await api.put(s.base + '/pages/' + s.id, {title:entry.title, content:entry.content, expectedRevision:entry.revision});
      entry.revision = saved.revision;
      entry.dirty = saved.content !== entry.content || saved.title !== entry.title.trim();
      panels.set(s.key, saved.title);
      status(s,entry.dirty ? '后续编辑尚未保存' : '已保存');
      if (s === current) MH.panel.sync();
    };
    s.deletePage = btn => {
      const pageTitle = (entry.title || server.title || '此页面').trim() || '此页面';
      const execute = async () => {
        if (s !== current) return;
        if (btn) btn.disabled = true;
        status(s, '正在删除…');
        try {
          await api.del(s.base + '/pages/' + encodeURIComponent(s.id), { expectedRevision: entry.revision });
          drafts.delete(s.key);
          panels.delete(s.key);
          MH.toast('页面已删除', { icon: 'check-circle' });
          if (s === current) {
            const docId = s.doc, sid = s.sid;
            open(sid, 'w:pages');
            await MH.actions?.['pn-doc-x']?.({ dataset: { doc: docId } });
          }
        } catch (err) {
          if (err.status === 409 && current === s) {
            MH.toast('页面已被其他窗口修改，请核对后再删除', { icon: 'info' });
            refresh();
          } else {
            throw err;
          }
        } finally {
          if (btn && btn.isConnected) btn.disabled = false;
        }
      };
      const desc = entry.dirty
        ? '删除「' + pageTitle + '」及其尚未保存的编辑？此操作不可撤销。'
        : '删除「' + pageTitle + '」后将从当前对话移除，此操作不可撤销。';
      if (typeof MH.confirm === 'function') {
        MH.confirm({
          title: '删除页面？',
          desc,
          ok: '删除页面',
          danger: true,
          onOk: () => run(s, execute),
        });
      } else if (window.confirm('删除页面？\n' + desc)) {
        return execute();
      }
    };
    // A conflicting remote revision is displayed alongside the local draft. The
    // user explicitly adopts that revision before attempting a merged save.
    if (server.revision !== entry.revision) {
      const details = document.createElement('details');
      details.className = 'pw-conflict'; details.open = true;
      details.innerHTML =
        '<summary>' + MH.icon('alert-triangle', 'ic-sm') + '<span>其他窗口已修改此页</span><span class="pw-conflict-badge tnum">远端 v' + esc(String(server.revision)) + '</span></summary>' +
        '<div class="pw-conflict-body"><p class="pw-conflict-desc">下方为最新远端版本，请核对并合并到当前正文后再保存。</p><pre></pre>' +
        '<div class="pw-conflict-actions">' + button('use-base', '已核对，使用此版本合并', '', 'pw-conflict-btn') + '</div></div>';
      details.querySelector('pre').textContent = server.title + '\n\n' + server.content;
      s.host.querySelector('.pw-tools').after(details);
      s.useBase = () => { entry.revision = server.revision; fadeRemove(details); status(s,'请编辑合并后的正文并保存'); };
    } else status(s,entry.dirty ? '尚未保存' : '已保存');
  }
  async function terminals(s) {
    show(s, '<div class="pw-hub"><header class="pw-hub-head"><h2>终端</h2><p class="pw-hub-sub">正在读取终端列表…</p></header>' + skeletonHtml(3) + '</div>', 'is-terminals');
    const eligible = MH.sshUi?.supportsSession(M.session(s.sid));
    const [data, remote] = await Promise.all([get(s, s.base + '/terminals'), eligible
      ? get(s, url(s.sid) + '/ssh').catch(error => ({ error })) : {}]);
    if (s !== current) return;
    if (remote.binding) sshBindings.set(s.sid, remote.binding);
    else sshBindings.delete(s.sid);
    const sshMeta = remote.binding
      ? esc(remote.binding.host || remote.binding.label || remote.binding.connectionId || '已绑定远程主机')
      : '';
    const launchers =
      '<button type="button" class="pw-tpl-chip pw-term-chip" data-pw="start-term" data-profile="shell" style="--i:0">' +
        '<span class="pw-tpl-ic is-term">' + MH.icon('terminal', 'ic-sm') + '</span>' +
        '<span class="pw-tpl-main"><strong>本地终端</strong><span>在当前项目目录启动交互式 Shell</span></span>' +
      '</button>' +
      '<button type="button" class="pw-tpl-chip pw-term-chip" data-pw="start-term" data-profile="antigravity" style="--i:1">' +
        '<span class="pw-tpl-ic is-cli">' + (typeof MH.glyph === 'function' ? MH.glyph('antigravity') : MH.icon('sparkles', 'ic-sm')) + '</span>' +
        '<span class="pw-tpl-main"><strong>Antigravity CLI</strong><span>启动命令行代理交互会话</span></span>' +
      '</button>' +
      (remote.binding
        ? '<button type="button" class="pw-tpl-chip pw-term-chip" data-pw="open-doc" data-doc="w:ssh-terminal" style="--i:2">' +
            '<span class="pw-tpl-ic is-ssh">' + MH.icon('server', 'ic-sm') + '</span>' +
            '<span class="pw-tpl-main"><strong>SSH 终端</strong><span>' + sshMeta + '</span></span>' +
          '</button>'
        : '');
    const listHtml = data.terminals.length
      ? '<div class="pw-section">' +
          '<div class="pw-section-head"><h3>活动会话</h3><span class="pw-count tnum">' + data.terminals.length + '</span></div>' +
          '<div class="pw-list">' + data.terminals.map((t, i) => {
            const title = (t.profile === 'antigravity' ? 'Antigravity CLI' : '本地终端') + ' · ' + (i + 1);
            const exited = Boolean(t.exitStatus);
            const brandIc = t.profile === 'antigravity' && typeof MH.glyph === 'function'
              ? '<span class="pw-term-brand" aria-hidden="true">' + MH.glyph('antigravity') + '</span>'
              : '';
            return '<button type="button" class="pw-list-row" data-pw="open-doc" data-doc="w:term:' + esc(t.terminalId) + '">' +
              '<span class="pw-term-dot' + (exited ? ' is-exited' : ' is-live') + '" aria-hidden="true"></span>' +
              brandIc +
              '<span class="pw-list-title">' + esc(title) + '</span>' +
              '<span class="pw-list-meta tnum">' + (exited ? '已退出' : '运行中') + '</span>' +
              MH.icon('chevron-right', 'pw-list-go') +
            '</button>';
          }).join('') + '</div>' +
        '</div>'
      : '<div class="pw-empty-card mh-empty is-compact">' +
          '<span class="pw-empty-ic mh-empty-ic">' + MH.icon('terminal') + '</span>' +
          '<strong class="mh-empty-title">暂无运行中的终端</strong>' +
          '<p class="mh-empty-desc">点击上方选项新建终端会话，运行时可一键将报错日志发送给 Agent 分析。</p>' +
        '</div>';
    show(s,
      '<div class="pw-hub">' +
        '<header class="pw-hub-head">' +
          '<h2>终端</h2>' +
          (remote.error && MH.sshUi.bindingOf(s.sid) ? '<p class="pw-hub-sub" role="status">无法读取已绑定主机。可继续使用本地终端。</p>' : '') +
        '</header>' +
        '<div class="pw-chips">' + launchers + '</div>' +
        listHtml +
      '</div>',
      'is-terminals'
    );
  }
  async function terminal(s) {
    const endpoint = s.base + '/terminals/' + s.id;
    const sshBinding = sshBindings.get(s.sid);
    const sshSwitch = sshBinding
      ? '<button type="button" class="pw-seg-btn" data-pw="open-doc" data-doc="w:ssh-terminal" aria-pressed="false">' +
          MH.icon('server', 'ic-xs') + '<span>SSH</span>' +
        '</button>'
      : '';
    show(s,
      '<div class="pw-term-wrap">' +
        '<div class="pw-tools pw-term-bar">' +
          '<div class="pw-seg" role="group" aria-label="终端会话模式">' +
            '<button type="button" class="pw-seg-btn" data-pw="term-list" aria-pressed="true">' +
              '<span class="pw-term-dot is-live" aria-hidden="true"></span><span>本地终端</span>' +
            '</button>' +
            sshSwitch +
          '</div>' +
          '<button type="button" class="btn btn-ghost btn-xs pw-term-switch" data-pw="term-list">' +
            MH.icon('list', 'ic-xs') + '<span>切换终端</span>' +
          '</button>' +
          '<span class="pw-ed-spacer"></span>' +
          '<button type="button" class="btn btn-tint btn-sm pw-err-btn" data-pw="error-agent">' +
            MH.icon('bug', 'ic-xs') + '<span>把报错发给 Agent</span>' +
          '</button>' +
        '</div>' +
        '<div class="pw-term-shell">' +
          '<div class="pw-term-chrome">' +
            '<span class="pw-term-lights" aria-hidden="true"><i></i><i></i><i></i></span>' +
            '<span class="pw-term-chrome-label">Interactive Session</span>' +
            '<span class="pw-term-dims tnum"></span>' +
          '</div>' +
          '<pre class="pw-screen" tabindex="0" aria-label="交互终端"></pre>' +
        '</div>' +
        '<form class="pw-command">' +
          '<span class="pw-cmd-prompt" aria-hidden="true">$</span>' +
          '<input class="input pw-cmd-input" aria-label="终端输入" placeholder="输入命令，按回车执行…">' +
          '<button class="btn btn-secondary btn-sm pw-cmd-send">' + MH.icon('corner-down-left', 'ic-xs') + '<span>发送</span></button>' +
        '</form>' +
      '</div>',
      'is-term'
    );
    const screen = s.host.querySelector('.pw-screen'), form = s.host.querySelector('form');
    const dot = s.host.querySelector('.pw-term-dot');
    const dimsEl = s.host.querySelector('.pw-term-dims');
    const shell = s.host.querySelector('.pw-term-shell');
    let lastOutput, lastDimsLabel = '', lastFinished = null, cols = 100, rows = 30, mode = null, finished = false;
    let writes = Promise.resolve();
    const write = data => {
      const promise = writes.then(async () => {
        if (s !== current || finished) return;
        return api.post(endpoint, data);
      });
      writes = promise.catch(e => status(s,e.message,true));
      return promise;
    };
    screen.onkeydown = e => {
      if (mode !== 'pty' || e.isComposing || e.metaKey || (e.ctrlKey && e.shiftKey)) return;
      const value = MH.panelVT?.key(e);
      if (value) { e.preventDefault(); write({input:value}).catch(() => {}); }
    };
    screen.onpaste = e => { const input = e.clipboardData?.getData('text/plain'); if (mode === 'pty' && input) { e.preventDefault(); write({input}).catch(() => {}); } };
    form.onsubmit = e => {
      e.preventDefault(); const field = form.querySelector('input'), before = field.value;
      run(s, async () => { await write({input:before + (mode === 'pty' ? '\r' : '\n')}); if (field.value === before) field.value = ''; });
    };
    const poll = async () => {
      if (s !== current) return;
      if (document.hidden) { repeat(s, poll, 2500); return; }
      const rec = await get(s, endpoint);
      if (s !== current) return;
      mode = rec.interactive;
      const output = rec.output || '';
      const sw = screen.clientWidth, sh = screen.clientHeight;
      if (mode === 'pty') {
        const wantCols = Math.max(10,Math.min(240,Math.floor((sw - 24) / 7.82)));
        const wantRows = Math.max(4,Math.min(100,Math.floor((sh - 24) / 19)));
        if (sw > 0 && (cols !== wantCols || rows !== wantRows) && !rec.exitStatus) {
          await write({cols:wantCols, rows:wantRows});
          cols = wantCols; rows = wantRows; lastOutput = null;
        }
      }
      if (s !== current) return;
      const dimsLabel = mode === 'pty' ? ('PTY · ' + cols + '×' + rows) : '流式终端';
      const outputChanged = output !== lastOutput;
      const atEnd = outputChanged ? (screen.scrollHeight - screen.scrollTop - sh < 30) : false;
      if (dimsEl && dimsLabel !== lastDimsLabel) { dimsEl.textContent = dimsLabel; lastDimsLabel = dimsLabel; }
      if (outputChanged) {
        screen.textContent = mode === 'pty' && MH.panelVT ? MH.panelVT.screen(output,{cols,rows}) : output;
        if (atEnd) screen.scrollTop = screen.scrollHeight;
        lastOutput = output;
      }
      finished = Boolean(rec.exitStatus);
      if (finished !== lastFinished) {
        lastFinished = finished;
        dot?.classList.toggle('is-live', !finished);
        dot?.classList.toggle('is-exited', finished);
        shell?.classList.toggle('is-exited', finished);
      }
      if (finished) {
        form.querySelector('input').disabled = true;
        form.querySelector('button').disabled = true;
        status(s,'进程已退出 · ' + (rec.exitStatus.exitCode ?? rec.exitStatus.signal ?? '未知'));
      } else repeat(s,poll,mode === 'pty' ? 350 : 900);
    };
    const onVis = () => { if (!document.hidden && s === current && !finished) { clearTimeout(s.timer); poll().catch(() => {}); } };
    document.addEventListener('visibilitychange', onVis, { signal: s.controller.signal });
    await poll();
  }
  async function side(s) {
    const sendKeyNow = () => (M && M.settings && M.settings.sendKey) || 'enter';
    const sendHintText = () => {
      const k = sendKeyNow();
      return k === 'enter' ? 'Enter 发送 · Shift+Enter 换行'
        : k === 'cmd-enter' ? '⌘+Enter 发送 · Enter 换行'
          : 'Ctrl+Enter 发送 · Enter 换行';
    };
    const sendPlaceholder = () => {
      const k = sendKeyNow();
      return k === 'enter' ? '在副对话中提问…（Enter 发送，Shift+Enter 换行）'
        : k === 'cmd-enter' ? '在副对话中提问…（⌘+Enter 发送，Enter 换行）'
          : '在副对话中提问…（Ctrl+Enter 发送，Enter 换行）';
    };
    show(s,
      '<div class="pw-side">' +
        '<header class="pw-side-head">' +
          '<div class="pw-side-head-main">' +
            '<h2>侧边聊天</h2>' +
            '<span class="pw-side-badge">独立副线程 · 不影响主线草稿</span>' +
          '</div>' +
          '<span class="pw-side-engine" aria-live="polite"></span>' +
        '</header>' +
        '<div class="pw-transcript" aria-live="polite"></div>' +
        '<form class="pw-side-form">' +
          '<textarea class="input pw-side-input" aria-label="侧边消息" placeholder="' + esc(sendPlaceholder()) + '" rows="2"></textarea>' +
          '<div class="pw-side-foot">' +
            '<span class="pw-side-hint">' + esc(sendHintText()) + '</span>' +
            '<button class="btn btn-primary btn-sm pw-side-send">' + MH.icon('arrow-up', 'ic-xs') + '<span>发送</span></button>' +
          '</div>' +
        '</form>' +
      '</div>',
      'is-side'
    );
    const transcript = s.host.querySelector('.pw-transcript'), form = s.host.querySelector('form'), input = form.querySelector('textarea');
    const hintEl = form.querySelector('.pw-side-hint');
    const engineBadge = s.host.querySelector('.pw-side-engine');
    const syncSendHint = () => {
      if (s !== current) return;
      input.placeholder = sendPlaceholder();
      if (hintEl) hintEl.textContent = sendHintText();
    };
    if (typeof MH.on === 'function') {
      const offSettings = MH.on('settings', syncSendHint);
      if (typeof offSettings === 'function') s.controller.signal.addEventListener('abort', offSettings, { once: true });
    }
    let child, renderedCount = 0, lastEngine = '', lastStructSig = '', lastTailText = '';
    input.onkeydown = e => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      const k = sendKeyNow();
      const mod = e.ctrlKey || e.metaKey;
      const shouldSend = k === 'enter' ? (!e.shiftKey && !mod) : mod;
      if (shouldSend) {
        e.preventDefault();
        form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true }));
      }
    };
    form.onsubmit = e => {
      e.preventDefault();
      const text = input.value.trim(); if (!child || !text || form.querySelector('button').disabled) return;
      form.querySelector('button').disabled = true;
      status(s, '正在发送…');
      run(s,async () => { try { await send(child,text); if (input.value.trim() === text) input.value = ''; status(s,'已发送'); }
        finally { form.querySelector('button').disabled = false; } });
    };
    function display(next) {
      if (s !== current) return;
      if (!next || next.id !== s.id || next.parentSessionId !== s.sid) {
        child = null; lastStructSig = ''; lastTailText = ''; s.lastTranscript = ''; transcript.replaceChildren(); status(s,'副对话归属已变化',true); return;
      }
      child = next;
      if (engineBadge && child.engine && child.engine !== lastEngine) {
        lastEngine = child.engine;
        const engName = MH.engineName ? MH.engineName(child.engine) : child.engine;
        engineBadge.innerHTML = (MH.tile ? MH.tile(child.engine, 16) : '') + '<span>' + esc(engName) + '</span>';
      }
      const rawMsgs = child.messages || [];
      const msgs = [];
      for (let i = Math.max(0, rawMsgs.length - 120); i < rawMsgs.length; i++) {
        const m = rawMsgs[i];
        if (m && (m.role === 'agent' || m.role === 'user')) msgs.push(m);
      }
      if (msgs.length > 80) msgs.splice(0, msgs.length - 80);
      // Fast in-place patch when only the trailing streaming message text grows.
      if (msgs.length > 0) {
        const tail = msgs[msgs.length - 1];
        if (tail.role === 'agent' && tail.status === 'streaming') {
          let structSig = String(msgs.length);
          for (let i = 0; i < msgs.length; i++) {
            const m = msgs[i];
            structSig += '\x1f' + (m.id || i) + ':' + m.role + ':' + (m.status || '') + ':' + (m.engine || '') + (i < msgs.length - 1 ? ':' + ((m.text || m.error || '').length) : '');
          }
          const body = tail.text || tail.error || '…';
          if (structSig === lastStructSig && transcript.lastElementChild && transcript.lastElementChild.classList.contains('is-streaming')) {
            if (body !== lastTailText) {
              const p = transcript.lastElementChild.querySelector('p');
              if (p) {
                const sticky = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 48;
                p.textContent = body;
                lastTailText = body;
                if (sticky) transcript.scrollTop = transcript.scrollHeight;
                return;
              }
            } else {
              return;
            }
          }
          lastStructSig = structSig;
          lastTailText = body;
        } else {
          lastStructSig = '';
          lastTailText = '';
        }
      } else {
        lastStructSig = '';
        lastTailText = '';
      }
      const html = msgs.length
        ? msgs.map((m, i) => {
            const isUser = m.role === 'user';
            const streaming = !isUser && m.status === 'streaming';
            const who = isUser ? '你' : MH.engineName(m.engine || child.engine);
            const body = m.text || m.error || (streaming ? '…' : '');
            const isFresh = i >= renderedCount;
            return '<article class="pw-msg ' + (isUser ? 'is-user' : 'is-agent') + (streaming ? ' is-streaming' : '') + (isFresh ? ' is-fresh' : '') + '">' +
              '<header class="pw-msg-head">' +
                (!isUser && MH.tile ? MH.tile(m.engine || child.engine, 16) : '') +
                '<strong>' + esc(who) + '</strong>' +
                (streaming ? '<span class="pw-msg-live">生成中</span>' : '') +
              '</header>' +
              '<p>' + esc(body) + '</p>' +
            '</article>';
          }).join('')
        : '<div class="pw-side-empty mh-empty is-compact">' +
            '<span class="pw-empty-ic mh-empty-ic">' + MH.icon('message') + '</span>' +
            '<strong class="mh-empty-title">随时旁问，不打断主线</strong>' +
            '<p class="mh-empty-desc">在这里查资料、问概念或验证思路，主对话与输入草稿保持原样。</p>' +
          '</div>';
      if (s.lastTranscript !== html) {
        const sticky = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 48;
        transcript.innerHTML = html;
        s.lastTranscript = html;
        renderedCount = msgs.length;
        if (sticky) transcript.scrollTop = transcript.scrollHeight;
      }
    }
    display(await get(s,url(s.id)));
    if (s !== current || !child) return;
    let resync;
    s.dispose = api.stream(url(s.id) + '/events?patch=1',{
      session: event => display(event?.session),
      'session-patch': event => {
        if (s !== current || !child) return;
        const next = M.applySessionPatch(child,event);
        if (next) return display(next);
        if (!resync && Number(event?.rev) > Number(child.rev)) {
          resync = get(s,url(s.id)).then(value => {
            if (!child || Number(value.rev) >= Number(child.rev)) display(value);
          }).catch(err => status(s,err.message,true)).finally(() => {resync = null;});
        }
      },
      onOpen: () => status(s,''),
      onError: () => status(s,'连接中断，正在恢复副对话'),
    });
  }
  async function mountSsh(s) {
    if (!MH.sshUi?.supportsSession(M.session(s.sid))) throw new Error('请在个人对话中打开 SSH');
    const data = await get(s,url(s.sid) + '/ssh');
    if (current !== s) return;
    const saved = sshBindings.get(s.sid);
    if (!data.binding || (saved && saved.id !== data.binding.id)) throw new Error('SSH 绑定已变化，请从对话状态条重新打开');
    if (!MH.sshUi) throw new Error('SSH 界面未加载');
    sshBindings.set(s.sid, data.binding);
    const body = document.createElement('div'); body.className = 'pw-ssh'; s.host.replaceChildren(body);
    s.dispose = MH.sshUi.mountPanel(body,{sessionId:s.sid,binding:data.binding,tab:s.kind === 'ssh-files' ? 'files' : 'terminal'});
  }
  function reviewError(s) {
    const screen = s.host.querySelector('.pw-screen'), selection = window.getSelection();
    const selected = selection && screen.contains(selection.anchorNode) ? String(selection) : '';
    const text = (selected || screen.textContent.trim().split('\n').slice(-16).join('\n')).slice(-4000);
    if (!text) return MH.toast('终端暂无输出');
    const lines = text.split('\n').length;
    MH.modal({
      title: '把报错发给 Agent',
      desc: (selected ? '已选取你在终端中划选的片段' : '已自动截取最近 ' + lines + ' 行终端输出') + '，发送前可编辑删减敏感信息。',
      width: 560,
      className: 'pw-err-modal',
      body: '<div class="pw-err-meta"><span class="pill">来源 · 交互终端</span><span class="pw-err-stat tnum">' + lines + ' 行 · ' + text.length + ' 字符</span></div>' +
        '<textarea class="input pw-error-review" aria-label="发送的终端输出" spellcheck="false"></textarea>',
      foot: '<button type="button" class="btn btn-secondary" data-close>取消</button>' +
        '<button type="button" class="btn btn-primary" data-pw="submit-error">' + MH.icon('send', 'ic-xs') + '<span>发送到主对话</span></button>',
      onMount(dialog, close) {
        const input = dialog.querySelector('textarea'), btn = dialog.querySelector('button[data-pw]');
        const stat = dialog.querySelector('.pw-err-stat');
        input.value = text;
        input.oninput = () => {
          if (!stat) return;
          const v = input.value;
          stat.textContent = (v ? v.split('\n').length : 0) + ' 行 · ' + v.length + ' 字符';
        };
        btn.onclick = async () => {
          if (!input.value.trim()) return;
          btn.disabled = true;
          try { await send(s.session,'请分析这段终端输出：\n\n' + input.value); close(); MH.toast('已发送到主对话', { icon: 'check-circle' }); }
          catch (err) { btn.disabled = false; MH.toast(err.message); }
        };
      }
    });
  }
  async function action(s, el) {
    const name = el.dataset.pw;
    if (name === 'search-file') return MH.panel.openFile({ownerSessionId:s.sid,project:s.session.project,path:el.dataset.file},{panelSessionId:s.sid});
    if (name === 'open-url') { const target = el.dataset.url; if (target) return MH.panel.open(s.sid, 'browser', {url:target}); return; }
    if (name === 'open-doc') return open(s.sid,el.dataset.doc);
    if (name === 'builtin' || name === 'changes') return MH.panel.open(s.sid,el.dataset.tab || 'changes');
    if (name === 'term-list') return open(s.sid,'w:terminals');
    if (name === 'pages' || name === 'terminals') return open(s.sid,'w:' + name);
    if (name === 'error-agent') return reviewError(s);
    if (name === 'toggle-templates') return s.toggleTemplates?.();
    if (name === 'apply-template') return s.applyTemplate?.(el.dataset.template);
    if (name === 'format') {
      const area = s.host.querySelector('textarea'), start = area.selectionStart, end = area.selectionEnd;
      area.setRangeText(el.dataset.prefix + area.value.slice(start,end),start,end,'end'); area.oninput(); area.focus(); return;
    }
    if (name === 'use-base') return s.useBase?.();
    if (name === 'delete-page') return s.deletePage?.(el);
    el.disabled = true;
    try {
      if (name === 'create-page') {
        const p = await api.post(s.base + '/pages',{template:el.dataset.template});
        panels.set(s.sid + '/w:page:' + p.id,p.title);
        if (s === current) open(s.sid,'w:page:' + p.id);
      } else if (name === 'start-term') {
        const t = await api.post(s.base + '/terminals',{profile:el.dataset.profile});
        if (s === current) open(s.sid,'w:term:' + t.terminalId);
      } else if (name === 'save') {
        try { await s.save(); } catch (err) { if (err.status === 409 && current === s) refresh(); else throw err; }
      } else if (name === 'side-new') {
        const parent = s.session, engine = M.sessionEngine?.(parent) || parent.engine;
        const bind = parent.piBinding || parent;
        const child = await M.createSession({parentSessionId:s.sid,panelSideChatOf:s.sid,project:parent.project,engine,title:'侧边聊天',
          executionMode:parent.executionMode || 'read-only', ...(parent.model ? {model:parent.model} : {}),
          ...(engine === 'pi' ? {sourceConnectionId:bind.sourceConnectionId,sourceConnectionRevision:bind.sourceConnectionRevision} : {})});
        if (s === current) open(s.sid,'w:side:' + child.id);
      }
    } finally { el.disabled = false; }
  }
  function mount(host, session, doc) {
    if (current?.host === host && current.sid === session.id && current.doc === doc) return;
    unmount();
    const [,kind,id] = doc.split(':');
    const s = current = {host, session, sid:session.id, doc, kind, id, key:session.id + '/' + doc, base:url(session.id) + '/panel',
      controller:new AbortController()};
    show(s,'');
    s.host.addEventListener('click', e => {
      const el = e.target.closest('[data-pw]');
      if (el && s.host.contains(el) && !el.disabled) run(s,() => action(s,el));
    }, {signal:s.controller.signal});
    const views = {new:startView,pages:pageList,page:editor,terminals,term:terminal,side,'ssh-terminal':mountSsh,'ssh-files':mountSsh};
    if (views[kind]) run(s,() => views[kind](s));
  }
  async function beforeClose(sid, doc) {
    const key = sid + '/' + doc, entry = drafts.get(key);
    if (entry?.dirty && !window.confirm('放弃此页尚未保存的编辑？')) return false;
    if (doc.startsWith('w:term:')) {
      try { await api.del(url(sid) + '/panel/terminals/' + encodeURIComponent(doc.slice(7))); }
      catch (err) { if (err.status !== 404) { MH.toast(err.message); return false; } }
    }
    drafts.delete(key); panels.delete(key); return true;
  }
  function browserTools(data, busy, picking, elementCount = 0, elementsOpen = false) {
    const disabled = busy ? ' disabled' : '';
    const vp = data.viewport || 'desktop';
    return '<div class="pw-tools pw-br-tools">' +
      '<div class="pw-br-row">' +
        '<div class="pw-seg pw-br-vp" role="group" aria-label="视口宽度">' +
          '<button type="button" class="pw-seg-btn" data-action="pw-viewport" data-mode="desktop" aria-pressed="' + (vp === 'desktop') + '"' + disabled + '>' +
            MH.icon('monitor', 'ic-xs') + '<span>桌面</span>' +
          '</button>' +
          '<button type="button" class="pw-seg-btn" data-action="pw-viewport" data-mode="mobile" aria-pressed="' + (vp === 'mobile') + '"' + disabled + '>' +
            MH.icon('phone', 'ic-xs') + '<span>390px</span>' +
          '</button>' +
        '</div>' +
        '<button type="button" class="btn btn-plain btn-sm pw-br-pick" data-action="pw-pick" aria-pressed="' + Boolean(picking) + '"' + disabled + '>' +
          MH.icon('target', 'ic-xs') + '<span>选取元素</span>' +
        '</button>' +
        (elementCount > 0 ? '<button type="button" class="btn btn-plain btn-sm pw-br-els' + (elementsOpen ? ' is-active' : '') + '" data-action="pn-br-toggle-elements" aria-pressed="' + Boolean(elementsOpen) + '"' + disabled + '>' +
          MH.icon('list', 'ic-xs') + '<span>页面元素 (' + elementCount + ')</span>' +
        '</button>' : '') +
        '<button type="button" class="btn btn-tint btn-sm pw-br-shot" data-action="pw-shot"' + disabled + '>' +
          MH.icon('image', 'ic-xs') + '<span>截图发给 Agent</span>' +
        '</button>' +
      '</div>' +
      '<div class="pw-br-pick-banner" role="status" aria-live="polite">' +
        '<div class="pw-br-pick-banner-in">' +
          '<span class="pw-pick-halo" aria-hidden="true"></span>' +
          '<span>元素选取已开启 · 点击下方页面画面捕获对应选择器</span>' +
        '</div>' +
      '</div>' +
    '</div>';
  }
  MH.actions['pw-shot'] = async el => {
    const owner = el.closest('.br'), sid = owner && owner.dataset.browserSid;
    if (!sid) return;
    const image = owner.querySelector('.br-managed-frame');
    const isNative = owner.classList.contains('is-native');
    if (!image && !isNative) return MH.toast('当前页面尚无画面');
    if (M.noModelCalls) return MH.toast('当前实例未启用模型调用');
    const session = M.session(sid); if (!session) return;
    el.disabled = true;
    el.classList.add('is-sending');
    const labelSpan = el.querySelector('span');
    const origText = labelSpan ? labelSpan.textContent : '';
    if (labelSpan) labelSpan.textContent = '正在截图…';
    try {
      let blob;
      if (image) {
        if (!image.complete || !image.naturalWidth) await image.decode();
        if (!image.naturalWidth || !image.naturalHeight) throw new Error('画面加载失败，请刷新后重试');
        const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
        canvas.getContext('2d').drawImage(image,0,0);
        blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
      } else {
        const gen = owner.dataset.generation || '';
        const res = await fetch('/api/sessions/' + encodeURIComponent(sid) + '/browser/frame?generation=' + encodeURIComponent(gen) + '&rev=' + Date.now());
        if (!res.ok) throw new Error('无法截取当前原生页面画面');
        blob = await res.blob();
      }
      if (!blob || !blob.size) throw new Error('截图编码失败');
      const receipt = await M.upload(sid,new File([blob],'浏览器截图.png',{type:'image/png'}));
      await send(session,'请查看当前页面截图。',[receipt.id]);
      MH.toast('截图已发送到主对话', { icon: 'check-circle' });
      if (el.isConnected) {
        el.classList.remove('is-sending');
        el.classList.add('is-sent');
        if (labelSpan) labelSpan.textContent = '已发送';
        setTimeout(() => {
          if (el.isConnected) {
            el.classList.remove('is-sent');
            if (labelSpan && origText) labelSpan.textContent = origText;
          }
        }, 1600);
      }
    } catch (err) {
      el.classList.remove('is-sending');
      if (labelSpan && origText) labelSpan.textContent = origText;
      MH.toast(err.message || '截图发送失败');
    }
    finally {
      el.classList.remove('is-sending');
      el.disabled = false;
      if (!el.classList.contains('is-sent') && labelSpan && origText) labelSpan.textContent = origText;
    }
  };
  MH.on('ssh:panel',({sessionId,binding,tab}) => {
    if (!sessionId || !binding) return;
    sshBindings.set(sessionId,binding);
    if (current?.kind.startsWith('ssh-')) unmount();
    open(sessionId,tab === 'files' ? 'w:ssh-files' : 'w:ssh-terminal');
  });
  MH.panelWorkspace = {valid,label,mount,unmount,refresh,beforeClose,browserTools};
})();
